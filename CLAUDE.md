# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Pure client-side static site (HTML + vanilla JS + CSS, native ES modules). No package.json, bundler, or transpiler. UI strings are Bahasa Indonesia. Read `AGENTS.md` for deployment, CSP, and localStorage-key gotchas (but see "Stale docs" below).

## Commands

```bash
node serve.mjs                 # dev server, port 5174 (auto-increments); /app serves app.html
node test/run_tests.js         # the only CI gate (Node 20); custom ok(name, fn) runner, node:assert, serial
node docs/audit-repro.mjs      # 22 defect repros from the audit; exits 1 if any regress
node docs/audit-datasets.mjs   # aggregate stats over test_data/test/Input 1-4.xlsx, AI OFF, no raw labels printed
node --check js/app.js         # quick syntax check (no linter exists)
node docs/audit-sender-coverage.mjs      # sender-extraction rate + masked miss shapes (local datasets only)
node test/browser/e2e_learned.mjs        # manual browser E2E; needs `node serve.mjs` + Chromium on --remote-debugging-port=9333
```

There is no single-test flag: add an `await ok("name", () => {...})` block to `test/run_tests.js` and temporarily comment out others, or probe with a throwaway `.mjs` that imports `js/engine/classifier.js` and `js/config/default_presets.js` directly.

Engine modules rely on `globalThis.XLSX`; `test/run_tests.js` loads the vendored SheetJS via `createRequire` before importing anything. Keep that order.

`test/` also holds many one-off scripts (`apply_*`, `fix_*`, `restore_balance.js`, `test_*.mjs`). Most are not regression tests: several **mutate `test_data/ziswaf-config.json`**, some need live AI keys, and some use hardcoded `C:/Users/Wahyu/...` paths. Only `run_tests.js` is trustworthy. `sample/` and `test_data/ziswaf-config.json` are gitignored/local.

## Architecture: classification is one shared resolver

`js/engine/classifier.js` exports `classifyDeterministic(tx, master)`, used by both `classifySingle` and `classifyBatch` (and by upload and 5-layer rescan in `app.js`). It returns a result with `matchedLayer`; an empty `matchedLayer` means "eligible for AI". It works in two steps: `evidence.js` collects what every layer sees without deciding, then one arbiter in `classifier.js` picks the account. Accounts that lost are kept in `result.alternatives`.

Text on both sides (label and master keywords) goes through `lexicon.js` `canonicalize`: spelling variants, words the bank cut in two ("Y Atim"), glued words ("infaqsedekah"). Only general Indonesian belongs in the lexicon, never program names.

Arbiter order, strongest kind of evidence first:

1. Zero/non-numeric amount -> quarantine (`invalid_amount`); then `EXPENSE`: negative amount or explicit bank-fee phrase (NOT the bare word "biaya")
2. `CAMPAIGN_TAIL` conflicts -> quarantine. `LEARNED` (exact label the user corrected; caller passes `options.lookupLearned`) wins unless a tail code points to another account (`learned_tail_conflict`)
3. `CAMPAIGN_TAIL`: a contradicting keyword only lowers confidence to 0.8 (`evidence.contradictedByKeywordProgramId`); the tail still wins (approved order)
4. Fund rule: a label that writes zakat or wakaf may only reach accounts of that fund, and those accounts need that word. The same rule is applied to AI answers
5. `KEYWORD`, when at least one hit belongs to a program with its own account: score = `priority*10000 + 1000 if not the baseline account + keyword length`. A hit inside a longer hit is dropped; equal claims on different accounts -> quarantine
6. Written zakat/wakaf without a usable program: donor default of that fund, else the program booked to the siblings' `parentCoaCode` (`fund_umbrella`), else quarantine
7. `DONATUR_TETAP`: full name (or the bank's cut-off form of it). One shared word is only a hint and ends in quarantine (`donor_partial`) when nothing else decides
8. `KEYWORD` for general programs, `ORG_ALIAS`, `DONASI_UMUM`
9. A label holding only a person's name -> quarantine (`name_only`), without an AI request
10. Optional AI (`ai_matcher.js`), then quarantine to `settings.defaultUnauthorizedCoa` (layer `UNAUTHORIZED_FALLBACK`)

Words that are also names ("fitrah", "amal", "hafiz") count only outside the sender name. When a label could be either, or joins two funds ("zakat dan infaq"), it goes to quarantine.

Custom masters: categories are free text, so ask `fundOfAccount(coa)` / `categoryGroup(coa)` in `evidence.js` for the fund, never compare `category` yourself. A zakat/wakaf baseline account takes no unrestricted gifts (`restricted_baseline`). Programs or donors on the quarantine account have no destination yet (`no_account_assigned`). `coa.code` is the numeric key; `coa.displayCode` keeps notation such as `4.1.01.001` for the UI and export.

If nothing matches exactly, single-word keywords of 6+ chars tolerate one typo (confidence 0.8, `evidence.fuzzy`), never inside the sender name. `js/engine/config_audit.js` (`node docs/audit-config.mjs <config.json>`) runs every keyword through this resolver and lists the ones that cannot reach their own program.

An empty `matchedLayer` from `classifyDeterministic` means "no rule" (AI-eligible); `classifySingle/Batch` turn it into quarantine. `test/classifier_eval.js` + `test/fixtures/classifier_cases.json` hold labelled cases: add one when you change resolver behaviour. `docs/audit-sender-coverage.mjs` reports sender-extraction rate on the local datasets.

Sender names are cut at the first donation note word (`cutDonationNote` in `sanitizer.js`). `classifyBatch` sends AI-eligible rows through a 4-worker pool, one request per distinct cleaned label.

Every result carries structured `evidence` (`tail_code`, `donor`, `keyword`, `*_conflict`, `ai`, ...). Keep fail-closed behaviour: anything ambiguous goes to quarantine, never to an array-order pick.

AI contract (`ai_matcher.js`): providers are only Gemini, OpenAI, Ollama; one label per request; model returns `program_id` (enum of master programs) or null, never a COA — the app derives the COA from the master. Responses are strictly validated; cache key is a fingerprint of provider/model/programs/system accounts/aliases; only `accepted_candidate`/`no_match` are cached. Name-only rows are never sent; for other rows the cleaned label goes out as is, so it can still contain the sender's name.

Master import: merge overwrites only non-blank fields; replace parks leftover programs/donors on quarantine and reports them in `warnings`; wrong references inside the file reject the whole import. Renumbering an account fires `onAccountChanged`, which `app.js` uses to update session rows and learned corrections.

Data flow: `excel_adapter.parseBankStatement` -> `classifyBatch(rows, master)` -> `session_store` (rows, filters, merge/dedupe by date+amount+normalized-label fingerprint, 10,000-row cap) -> `app.js` UI -> `excel_adapter` SIAK export. `master_store.js` owns COA/programs/donors/aliases/settings, validates relations (orphan COA, duplicate ids/tail codes), and commits candidate state to localStorage before swapping in-memory state. Status of a row (unauthorized/expense) must come from `matchedLayer`/`isExpense`, not hardcoded COA numbers. COA names have one canonical field (`assignedCoaName`).

`js/app.js` (~3,200 lines) is the single UI controller; there is no component split.

## Docs

- `README.md` still uses the conceptual "5-Layer" naming; the order above is what runs.
- `docs/AUDIT-REPO-2026-09-27.md` is the audit + stage log (Stages 1-5 done; Stage 6 = golden accuracy/live-AI verification still open).
- `docs/superpowers/plans/2026-11-03-classifier-hardening.md` is the classifier hardening plan with its execution log (Tasks 1-8 and follow-ups done; what remains needs a verified answer key and live API keys).
