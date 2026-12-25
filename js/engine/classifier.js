/**
 * Deterministic ZISWAF transaction resolver with optional AI fallback.
 * Every layer reports its evidence first (evidence.js); one arbiter then picks the account, and the
 * accounts that lost are kept in `alternatives` so a reviewer can see where layers disagreed.
 * Single and batch classification intentionally share the same resolver.
 */
import { cleanTransactionText } from "./sanitizer.js";
import { canonicalize, isGeneralWord } from "./lexicon.js";
import { classifySemanticBatchClient } from "./ai_matcher.js";
import { findDonors, findFundSignals, findKeywordHits, accountKind, fundOfCoa, isOtherAccount, prepareMaster, readLabel } from "./evidence.js";

export { editDistanceAtMostOne } from "./evidence.js";

const EXPLICIT_EXPENSE_RE = /(?:^|[^a-z0-9])(?:biaya\s+admin(?:istrasi)?|admin\s+bank|bank\s+charge|fee\s+transfer|beban\s+bank)(?=$|[^a-z0-9])/i;
const NO_MATCH_REASON = 'Tidak ditemukan aturan deterministik; transaksi perlu ditinjau manual.';

/** Every layer a row can end in; counters and filters iterate over this list. */
export const CLASSIFICATION_LAYERS = ['EXPENSE', 'LEARNED', 'CAMPAIGN_TAIL', 'KEYWORD', 'DONATUR_TETAP', 'ORG_ALIAS',
  'DONASI_UMUM', 'AI_SEMANTIC', 'UNAUTHORIZED_FALLBACK', 'MANUAL_OVERRIDE'];

const AI_CONCURRENCY = 4;

const round4 = value => Math.round(value * 10000) / 10000;

function accountName(master, code) {
  return master.coaList.find(coa => Number(coa.code) === Number(code))?.name || '';
}

function baseResult(tx, sanitized) {
  return {
    ...tx,
    transactionDate: tx.transactionDate || tx.rawDate,
    cleanedLabel: sanitized.cleanedLabel,
    extractedSenderName: sanitized.extractedSenderName,
    companyAliasMatched: sanitized.companyAliasMatched,
    assignedCoa: 0,
    assignedCoaName: '',
    assignedProgramId: null,
    matchedLayer: '',
    confidence: 0,
    reasoning: '',
    evidence: null,
    matchedDonorId: null,
    alternatives: null,
    isExpense: false,
    isOverridden: false
  };
}

function assign(result, master, { coa, program = null, layer, confidence, reasoning, evidence = null, isExpense = false }) {
  result.assignedCoa = coa;
  result.assignedCoaName = accountName(master, coa);
  result.assignedProgramId = program?.id || null;
  result.matchedLayer = layer;
  result.confidence = round4(confidence);
  result.reasoning = reasoning;
  result.evidence = evidence;
  result.isExpense = isExpense;
  return result;
}

function quarantine(result, master, reasoning, evidence = null) {
  return assign(result, master, {
    coa: master.settings.defaultUnauthorizedCoa,
    layer: 'UNAUTHORIZED_FALLBACK',
    confidence: 0,
    reasoning,
    evidence
  });
}

const programNames = items => items.map(item => item.program.name).join(', ');
const FUND_LABEL = { ZAKAT: 'zakat', WAKAF: 'wakaf', EXPENSE: 'beban' };

/** A program account is allowed only when its fund equals the fund the donor wrote ('' = none written). */
function statedFund(signals) {
  if (signals.zakat && signals.wakaf) return 'MIXED';
  return signals.zakat ? 'ZAKAT' : signals.wakaf ? 'WAKAF' : '';
}

/**
 * The institution's own "type not stated" account of a fund: a program booked to the account that
 * sibling programs name as their parent. Null when there is none or more than one.
 */
function umbrellaProgram(prepared, fund) {
  const inFund = prepared.programs.filter(item => item.fund === fund);
  const parents = new Set(inFund.map(item => Number(item.program.parentCoaCode)).filter(Boolean));
  const found = inFund.filter(item => parents.has(Number(item.program.coaCode)));
  return found.length === 1 ? found[0].program : null;
}

/** Runs every deterministic layer. A blank matchedLayer means the row is eligible for AI. */
export function classifyDeterministic(tx, master, options = {}) {
  const prepared = options.prepared || prepareMaster(master);
  const sanitized = cleanTransactionText(tx.rawLabel, master.companyAliases || []);
  const result = baseResult(tx, sanitized);
  const programs = master.programs || [];
  const baseline = master.settings.defaultBaselineCoa;
  const rawText = canonicalize(tx.rawLabel);
  const amount = Number(tx.rawAmount) || 0;

  if (amount === 0) {
    return quarantine(result, master, 'Nominal transaksi tidak valid atau nol; perlu ditinjau manual.', {
      type: 'invalid_amount', value: tx.rawAmount ?? null
    });
  }
  if (amount < 0 || EXPLICIT_EXPENSE_RE.test(rawText)) {
    return assign(result, master, {
      coa: master.settings.expenseCoa,
      layer: 'EXPENSE',
      confidence: 1,
      reasoning: amount < 0 ? 'Nominal transaksi negatif (uang keluar).' : 'Keterangan memuat biaya administrasi bank yang eksplisit.',
      evidence: { type: amount < 0 ? 'negative_amount' : 'explicit_bank_fee', value: amount < 0 ? amount : rawText },
      isExpense: true
    });
  }

  // --- Collect: no layer decides here. ---
  const donors = findDonors(result.extractedSenderName, result.cleanedLabel, master.donors, prepared.vocabulary);
  const label = readLabel(result.cleanedLabel, donors.nameInLabel, prepared.vocabulary, donors.strong.length > 0);
  const signals = findFundSignals(label);
  const fund = statedFund(signals);

  const learnedEntry = options.lookupLearned?.(result.cleanedLabel);
  const learnedAccount = learnedEntry && master.coaList.find(coa => Number(coa.code) === Number(learnedEntry.coa));
  const learned = learnedAccount && !(learnedEntry.account && isOtherAccount(learnedEntry.account, learnedAccount))
    && (!learnedEntry.programId || programs.some(item => item.id === learnedEntry.programId)) ? learnedEntry : null;

  const amountDigits = String(Math.trunc(Math.abs(amount)));
  const tails = programs.filter(program => program.tailCode
    && amountDigits.length >= String(program.tailCode).length
    && amountDigits.endsWith(String(program.tailCode)));

  const hits = findKeywordHits(label, prepared, fund);
  const allowed = hits.filter(hit => hit.fund === fund);
  const specific = allowed.filter(hit => hit.specific);
  const generic = allowed.filter(hit => !hit.specific);
  const blocked = hits.filter(hit => hit.specific && hit.fund !== fund);

  const donorTarget = donor => {
    const program = programs.find(item => item.id === donor.defaultProgramId) || null;
    return { donor, program, coa: program?.coaCode || donor.defaultCoa || baseline };
  };
  const strongDonors = donors.strong.map(donorTarget);
  const donorAgrees = new Set(strongDonors.map(item => Number(item.coa))).size === 1;
  if (strongDonors.length === 1) result.matchedDonorId = strongDonors[0].donor.id;
  const donorProgram = new Set(strongDonors.map(item => item.program?.id)).size === 1 ? strongDonors[0].program : null;
  const donorFund = donorAgrees ? fundOfCoa(master, strongDonors[0].coa) : '';
  // A standing donor default never overrides a fund the donor wrote down for this transfer.
  const donorFits = donorAgrees && (fund ? donorFund === fund : !(donorFund && signals.infaq));

  const alias = result.companyAliasMatched;

  const candidates = [
    ...(learned ? [{ layer: 'LEARNED', coa: learned.coa, programId: learned.programId || null }] : []),
    ...tails.map(program => ({ layer: 'CAMPAIGN_TAIL', coa: program.coaCode, programId: program.id })),
    ...hits.filter(hit => hit.specific).map(hit => ({ layer: 'KEYWORD', coa: hit.program.coaCode, programId: hit.program.id, value: hit.keyword })),
    ...(donorAgrees ? [{ layer: 'DONATUR_TETAP', coa: strongDonors[0].coa, programId: donorProgram?.id || null }] : [])
  ];
  const withAlternatives = decided => {
    const seen = new Set([Number(decided.assignedCoa)]);
    const others = candidates.filter(item => !seen.has(Number(item.coa)) && seen.add(Number(item.coa)));
    if (others.length) decided.alternatives = others;
    return decided;
  };
  const hold = (reasoning, evidence) => withAlternatives(quarantine(result, master, reasoning, evidence));
  // A program or donor parked on the quarantine account has no destination yet.
  const decide = decision => Number(decision.coa) === Number(master.settings.defaultUnauthorizedCoa)
    ? hold(`${decision.reasoning} Akun tujuannya belum diatur.`, { type: 'no_account_assigned', value: { layer: decision.layer, programId: decision.program?.id || null } })
    : withAlternatives(assign(result, master, decision));

  // --- Arbitrate: strongest kind of evidence first. ---
  if (tails.length > 1) {
    return hold(`Kode ekor nominal cocok dengan beberapa program: ${tails.map(p => p.name).join(', ')}.`, {
      type: 'tail_conflict', value: tails.map(p => p.id)
    });
  }
  if (learned) {
    if (tails.length && Number(tails[0].coaCode) !== Number(learned.coa)) {
      return hold(`Koreksi manual sebelumnya dan kode unik '${tails[0].tailCode}' menunjuk akun yang berbeda.`, {
        type: 'learned_tail_conflict', value: { key: learned.key, programId: tails[0].id }
      });
    }
    return decide({
      coa: learned.coa, program: programs.find(item => item.id === learned.programId) || null,
      layer: 'LEARNED', confidence: 0.97,
      reasoning: `Sesuai koreksi manual sebelumnya untuk keterangan yang sama (${learned.count}x).`,
      evidence: { type: 'learned', value: { key: learned.key, count: learned.count } }
    });
  }
  if (tails.length === 1) {
    // The approved order keeps the tail code decisive; a contradicting keyword only lowers confidence
    // and is recorded so reviewers can filter these rows.
    const program = tails[0];
    const keywordHit = hits.find(hit => hit.specific && !hit.fuzzy);
    const otherProgram = Boolean(keywordHit && Number(keywordHit.program.coaCode) !== Number(program.coaCode));
    const otherFund = Boolean(fund && fundOfCoa(master, program.coaCode) !== fund);
    const contradicted = otherProgram || otherFund;
    return decide({
      coa: program.coaCode, program, layer: 'CAMPAIGN_TAIL',
      confidence: contradicted ? 0.8 : keywordHit ? 0.97 : 0.95,
      reasoning: `Nominal berakhiran kode unik '${program.tailCode}' untuk program ${program.name}.`
        + (otherProgram ? ` Peringatan: kata kunci '${keywordHit.keyword}' mengarah ke program ${keywordHit.program.name}; mohon periksa.`
          : otherFund ? ' Peringatan: jenis dana yang tertulis di keterangan berbeda dari program ini; mohon periksa.' : ''),
      evidence: {
        type: 'tail_code', value: program.tailCode,
        ...(otherProgram ? { contradictedByKeywordProgramId: keywordHit.program.id } : {}),
        ...(otherFund ? { contradictedByFund: fund } : {})
      }
    });
  }
  if (fund === 'MIXED') {
    return hold('Keterangan menyebut zakat dan wakaf sekaligus; dana perlu dipisah manual.', {
      type: 'fund_category_conflict', value: { signal: 'zakat+wakaf' }
    });
  }

  if (signals.joined) {
    return hold('Keterangan menyebut infaq dan dana terikat sekaligus; dana perlu dipisah manual.', {
      type: 'fund_category_conflict', value: { signal: `${FUND_LABEL[fund]}+infaq` }
    });
  }
  if (!fund && label.unclearFitrah) {
    return hold("Kata 'fitrah' bisa berarti zakat fitrah atau nama orang; pastikan dulu.", { type: 'unclear_fund_word', value: 'fitrah' });
  }

  const useKeyword = ranked => {
    const [best, ...rest] = ranked;
    // Two programs claiming the very same words, or scoring the same, give no reason to prefer either.
    const tied = rest.filter(hit => Number(hit.program.coaCode) !== Number(best.program.coaCode)
      && (hit.score === best.score || (hit.priority === best.priority && hit.keyword === best.keyword)));
    if (tied.length) {
      return hold(`Kata kunci memiliki skor sama pada beberapa program: ${programNames([best, ...tied])}.`, {
        type: 'keyword_conflict', value: [best, ...tied].map(hit => ({ programId: hit.program.id, keyword: hit.keyword, score: hit.score }))
      });
    }
    const { program, keyword, score, fuzzy } = best;
    const rival = [...rest, ...blocked].find(hit => hit.specific && !hit.fuzzy && Number(hit.program.coaCode) !== Number(program.coaCode));
    return decide({
      coa: program.coaCode, program, layer: 'KEYWORD', confidence: fuzzy || rival ? 0.8 : 0.9,
      reasoning: (fuzzy
        ? `Keterangan mirip kata kunci '${keyword}' (selisih satu huruf) pada program ${program.name}.`
        : `Keterangan cocok dengan kata kunci '${keyword}' pada program ${program.name}.`)
        + (rival ? ` Peringatan: kata kunci '${rival.keyword}' juga cocok dengan program ${rival.program.name}; mohon periksa.` : ''),
      evidence: fuzzy ? { type: 'keyword', value: keyword, score, fuzzy: true } : { type: 'keyword', value: keyword, score }
    });
  };
  const useDonor = () => decide({
    coa: strongDonors[0].coa, program: donorProgram, layer: 'DONATUR_TETAP', confidence: 0.9,
    reasoning: `Pengirim cocok dengan donatur terdaftar: ${strongDonors[0].donor.name}.`,
    evidence: { type: 'donor', value: strongDonors[0].donor.id }
  });

  if (specific.length) return useKeyword(allowed);

  if (fund === 'ZAKAT' && signals.infaq) {
    return hold('Keterangan menyebut zakat dan infaq sekaligus tanpa jenis zakat; dana perlu dipisah manual.', {
      type: 'fund_category_conflict', value: { signal: 'zakat+infaq' }
    });
  }
  if (fund) {
    if (donorFits) return useDonor();
    if (generic.length) return useKeyword(generic);
    const umbrella = umbrellaProgram(prepared, fund);
    if (umbrella) {
      return decide({
        coa: umbrella.coaCode, program: umbrella, layer: 'KEYWORD', confidence: 0.8,
        reasoning: `Keterangan menyebut ${FUND_LABEL[fund]} tanpa jenis; dicatat ke program induk ${umbrella.name}.`,
        evidence: { type: 'fund_umbrella', value: FUND_LABEL[fund] }
      });
    }
    return blocked.length
      ? hold(`Keterangan menyebut ${FUND_LABEL[fund]} tetapi program '${blocked[0].program.name}' bukan akun ${FUND_LABEL[fund]}.`, {
        type: 'fund_category_conflict', value: { signal: FUND_LABEL[fund], programId: blocked[0].program.id }
      })
      : hold('Transaksi zakat/wakaf tidak memiliki tujuan program yang cukup spesifik.', {
        type: 'restricted_fund_without_program', value: label.text
      });
  }
  if (blocked.length) {
    const { program, keyword, fund: category } = blocked[0];
    return hold(`Kata kunci '${keyword}' mengarah ke dana ${FUND_LABEL[category]} terikat, tetapi keterangan tidak menyebut jenis dana tersebut.`, {
      type: 'restricted_keyword_without_signal', value: { programId: program.id, keyword, category }
    });
  }

  if (donorFits) return useDonor();
  if (strongDonors.length > 1 && !donorAgrees) {
    return hold(`Nama pengirim cocok dengan beberapa donatur: ${donors.strong.map(item => item.name).join(', ')}.`, {
      type: 'donor_conflict', value: donors.strong.map(item => item.id)
    });
  }
  if (generic.length) return useKeyword(generic);
  // The general account can itself be a zakat, wakaf or expense account; gifts without a stated fund may not go there.
  const baselineFund = accountKind(master.coaList.find(coa => Number(coa.code) === Number(baseline)));
  if (baselineFund && (alias || signals.donation)) {
    return hold(`Akun umum (baseline) adalah akun ${FUND_LABEL[baselineFund]}, sedangkan keterangan tidak menyebut ${FUND_LABEL[baselineFund]}.`, {
      type: 'restricted_baseline', value: baselineFund
    });
  }
  if (alias) {
    return decide({
      coa: baseline, layer: 'ORG_ALIAS', confidence: 0.9,
      reasoning: 'Keterangan memuat alias lembaga tanpa program khusus; dialokasikan ke akun baseline.',
      evidence: { type: 'organization_alias', value: true }
    });
  }
  if (signals.donation) {
    return decide({
      coa: baseline, layer: 'DONASI_UMUM', confidence: 0.8,
      reasoning: 'Keterangan memuat istilah donasi umum tanpa program khusus.',
      evidence: { type: 'generic_donation', value: label.text }
    });
  }
  if (donors.weak.length) {
    return hold(donors.weak.length > 1
      ? `Nama pengirim cocok dengan beberapa donatur: ${donors.weak.map(item => item.name).join(', ')}.`
      : `Nama pengirim hanya mirip sebagian dengan donatur ${donors.weak[0].name}; pastikan orangnya sama.`, {
      type: donors.weak.length > 1 ? 'donor_conflict' : 'donor_partial', value: donors.weak.map(item => item.id)
    });
  }
  // Nothing but a person's name: no classifier can know the purpose, and names stay out of AI requests.
  if (sanitized.nameOnly && !label.words.some(isGeneralWord)) {
    return hold('Keterangan hanya berisi nama pengirim tanpa tujuan donasi.', { type: 'name_only', value: result.extractedSenderName });
  }
  return result;
}

function aiEnabled(settings) {
  const mode = String(settings.aiMode || '').toUpperCase();
  return mode !== 'OFF' && mode !== 'DISABLED' && mode !== '';
}

function aiContext(master) {
  return {
    companyAliases: master.companyAliases || [],
    orgName: master.settings.orgName || 'Yayasan / Lembaga Amil Zakat',
    defaultBaselineCoa: master.settings.defaultBaselineCoa,
    defaultUnauthorizedCoa: master.settings.defaultUnauthorizedCoa
  };
}

function applyAiResult(result, aiResult, master) {
  const threshold = Number(master.settings.confidenceThreshold) || 0.8;
  if (aiResult && aiResult.confidence >= threshold && aiResult.coa) {
    const program = (master.programs || []).find(item => item.id === aiResult.programId) || null;
    const coa = program?.coaCode || aiResult.coa;
    // The same fund rule as the deterministic layers: AI may not move money between funds.
    const fund = statedFund(findFundSignals(readLabel(result.cleanedLabel, result.extractedSenderName)));
    if (fundOfCoa(master, coa) !== fund) {
      return quarantine(result, master, `Rekomendasi AI (${program?.name || 'infak umum'}) ditolak: jenis dananya tidak tertulis di keterangan transaksi.`, {
        type: 'ai_rejected',
        value: { status: 'fund_category_conflict', provider: aiResult.provider, model: aiResult.model, programId: aiResult.programId || null }
      });
    }
    if (Number(coa) === Number(master.settings.defaultUnauthorizedCoa)) {
      return quarantine(result, master, `AI memilih ${program?.name || 'akun karantina'}, tetapi akun tujuannya belum diatur.`, {
        type: 'no_account_assigned', value: { layer: 'AI_SEMANTIC', programId: program?.id || null }
      });
    }
    return assign(result, master, {
      coa, program, layer: 'AI_SEMANTIC', confidence: aiResult.confidence,
      reasoning: aiResult.reason || `Rekomendasi AI semantik (${master.settings.aiMode}).`,
      evidence: {
        type: 'ai',
        value: {
          provider: aiResult.provider || master.settings.aiMode,
          model: aiResult.model || master.settings.aiModelName || null,
          fingerprint: aiResult.fingerprint || null,
          status: aiResult.status || 'accepted_candidate',
          programId: aiResult.programId || null
        }
      }
    });
  }
  return quarantine(
    result,
    master,
    aiResult?.reason || 'Tidak ditemukan aturan deterministik atau rekomendasi AI yang cukup yakin.',
    aiResult ? { type: 'ai_rejected', value: { status: aiResult.status || 'no_match', provider: aiResult.provider, model: aiResult.model } } : null
  );
}

export async function classifySingle(tx, master, options = {}) {
  const deterministic = classifyDeterministic(tx, master, options);
  if (deterministic.matchedLayer) return deterministic;
  if (!aiEnabled(master.settings) || !deterministic.cleanedLabel.trim()) {
    return quarantine(deterministic, master, NO_MATCH_REASON);
  }
  try {
    const [aiResult] = await classifySemanticBatchClient([deterministic], master.programs || [], master.settings, false, aiContext(master));
    return applyAiResult(deterministic, aiResult, master);
  } catch (error) {
    return quarantine(deterministic, master, `Gagal menghubungi AI: ${error.message}`);
  }
}

export async function classifyBatch(rows, master, onProgress, options = {}) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const prepared = prepareMaster(master);
  const results = rows.map(row => classifyDeterministic(row, master, { ...options, prepared }));
  const pending = [];
  const layerCounts = {};
  let completed = 0;
  const report = result => {
    layerCounts[result.matchedLayer] = (layerCounts[result.matchedLayer] || 0) + 1;
    completed += 1;
    if (onProgress) onProgress(completed, rows.length, result, { ...layerCounts });
  };
  results.forEach((result, index) => result.matchedLayer ? report(result) : pending.push(index));
  if (!pending.length) return results;

  if (!aiEnabled(master.settings)) {
    for (const index of pending) {
      results[index] = quarantine(results[index], master, NO_MATCH_REASON);
      report(results[index]);
    }
    return results;
  }

  // One provider request per distinct cleaned label, run by a small worker pool. Each request is
  // independent, so results are written back by row index and do not depend on completion order.
  const groups = new Map();
  for (const index of pending) {
    const key = String(results[index].cleanedLabel || '').trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(index);
  }
  const queue = [...groups.values()];
  let nextGroup = 0;
  const worker = async () => {
    while (nextGroup < queue.length) {
      const indices = queue[nextGroup++];
      try {
        const [aiResult] = await classifySemanticBatchClient([results[indices[0]]], master.programs || [], master.settings, false, aiContext(master));
        for (const index of indices) {
          results[index] = applyAiResult(results[index], aiResult, master);
          report(results[index]);
        }
      } catch (error) {
        for (const index of indices) {
          results[index] = quarantine(results[index], master, `Gagal menghubungi AI: ${error.message}`);
          report(results[index]);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AI_CONCURRENCY, queue.length) }, worker));
  return results;
}
