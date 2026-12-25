/**
 * Finds master-data settings that cannot work as the institution expects. Keywords are not judged by
 * rules of their own: each one is run through the real classifier and must land in its own program's account.
 */
import { classifyDeterministic } from "./classifier.js";
import { accountKind, categoryGroup, fundOfAccount, prepareMaster } from "./evidence.js";
import { tailCodeProblem } from "./sanitizer.js";
import { canonicalize } from "./lexicon.js";

const GENERIC_ALIAS_RE = /^(?:yayasan|lembaga|lazis|laz|masjid|mesjid|pondok|pesantren|panti|bank)$/i;
const FUND_NAME = { ZAKAT: 'zakat', WAKAF: 'wakaf', EXPENSE: 'beban' };

/** Findings that can put money in the wrong place or leave a program without a destination. */
export const CRITICAL_ISSUES = new Set(['equal_system_accounts', 'restricted_quarantine', 'expense_is_receipt', 'restricted_baseline', 'fund_not_recognised', 'program_without_account', 'unknown_account', 'weak_tail_code']);

/**
 * `keywords: false` skips the per-keyword classification, for a quick check after every edit.
 * @returns {{type: string, item: string, value: string, detail: string}[]}
 */
export function auditMaster(master, { keywords = true } = {}) {
  const issues = [];
  const add = (type, item, value, detail) => issues.push({ type, item, value: String(value), detail });
  const programs = master.programs || [];
  const donors = master.donors || [];
  const prepared = prepareMaster(master);
  // Only the text is under test, so donors and tail codes are left out.
  const textOnly = { ...master, donors: [], programs: programs.map(program => ({ ...program, tailCode: '' })) };
  const accounts = new Set((master.coaList || []).map(coa => Number(coa.code)));
  const accountOf = code => (master.coaList || []).find(coa => Number(coa.code) === Number(code));
  const settings = master.settings || {};

  if (new Set([settings.defaultUnauthorizedCoa, settings.defaultBaselineCoa, settings.expenseCoa].map(Number)).size < 3) {
    add('equal_system_accounts', 'settings', settings.defaultUnauthorizedCoa, 'Akun karantina, baseline, dan beban harus berbeda. Atur ulang di Akun Default Sistem.');
  }
  const quarantineKind = accountKind(accountOf(settings.defaultUnauthorizedCoa));
  if (quarantineKind) {
    add('restricted_quarantine', 'defaultUnauthorizedCoa', settings.defaultUnauthorizedCoa,
      `Akun karantina adalah akun ${FUND_NAME[quarantineKind]}, jadi dana yang belum jelas tercatat di sana.`);
  }
  const expense = accountOf(settings.expenseCoa);
  if (expense && (fundOfAccount(expense) || categoryGroup(expense) === 'Infak / Sedekah')) {
    add('expense_is_receipt', 'expenseCoa', settings.expenseCoa, 'Akun beban adalah akun penerimaan, jadi uang keluar tercatat sebagai penerimaan.');
  }
  const baselineFund = accountKind(accountOf(settings.defaultBaselineCoa));
  if (baselineFund) {
    add('restricted_baseline', 'defaultBaselineCoa', settings.defaultBaselineCoa,
      `Akun umum adalah akun ${FUND_NAME[baselineFund]}, jadi infaq dan donasi umum masuk karantina.`);
  }

  for (const program of programs) {
    if (!accounts.has(Number(program.coaCode))) add('unknown_account', program.name, program.coaCode, 'Akun program tidak ada di daftar COA.');
    else if (Number(program.coaCode) === Number(settings.defaultUnauthorizedCoa)) {
      add('program_without_account', program.name, program.coaCode, 'Program menunjuk akun karantina; pilih akun tujuannya.');
      continue; // its keywords cannot land anywhere yet
    }
    // The program speaks of zakat or wakaf, yet its account does not say so: the fund rule cannot protect it.
    const name = canonicalize(program.name).split(' ');
    const words = name.includes('sedekah') || name.includes('infaq') ? name : [...name, ...canonicalize((program.keywords || []).join(' ')).split(' ')];
    const spoken = words.includes('zakat') ? 'ZAKAT' : words.includes('wakaf') ? 'WAKAF' : '';
    if (spoken && accounts.has(Number(program.coaCode)) && !fundOfAccount(accountOf(program.coaCode))) {
      add('fund_not_recognised', program.name, program.coaCode, `Kategori akun ini tidak menyebut ${FUND_NAME[spoken]}, sehingga dananya bisa tercampur. Isi kategori dengan kata ${FUND_NAME[spoken]}.`);
    }
    const seen = new Map();
    for (const keyword of keywords ? [...(program.keywords || []), ...(program.hiddenKeywords || [])] : []) {
      const form = canonicalize(keyword, prepared.vocabulary);
      if (seen.has(form)) {
        add('duplicate_keyword', program.name, keyword, `Sama dengan '${seen.get(form)}' setelah ejaan diseragamkan.`);
        continue;
      }
      seen.set(form, keyword);
      const result = classifyDeterministic({ id: 'audit', rawLabel: keyword, rawAmount: 1 }, textOnly, { prepared });
      if (Number(result.assignedCoa) !== Number(program.coaCode)) {
        add(result.evidence?.type === 'restricted_keyword_without_signal' ? 'needs_fund_word' : 'dead_keyword', program.name, keyword, result.reasoning || 'Kata kunci tidak pernah terbaca.');
      }
    }
    const isParent = programs.some(other => Number(other.parentCoaCode) === Number(program.coaCode));
    if (keywords && !seen.size && !program.tailCode && !isParent && !donors.some(donor => donor.defaultProgramId === program.id)) {
      add('unreachable_program', program.name, program.id, 'Tidak punya kata kunci, kode ekor, maupun donatur.');
    }
    if (tailCodeProblem(program.tailCode)) add('weak_tail_code', program.name, program.tailCode, tailCodeProblem(program.tailCode));
  }

  const names = new Map();
  for (const donor of donors) {
    const name = String(donor.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!name.includes(' ')) add('single_word_donor', donor.name, donor.id, 'Nama satu kata hanya dipakai bila pengirim persis sama.');
    if (names.has(name)) add('duplicate_donor', donor.name, donor.id, `Nama sama dengan donatur ${names.get(name)}.`);
    names.set(name, donor.id);
  }
  for (const alias of master.companyAliases || []) {
    if (GENERIC_ALIAS_RE.test(String(alias).trim())) add('generic_alias', alias, alias, 'Kata umum; lembaga lain dengan kata ini ikut dianggap lembaga sendiri.');
  }
  for (const key of ['defaultUnauthorizedCoa', 'defaultBaselineCoa', 'expenseCoa']) {
    if (!accounts.has(Number(master.settings?.[key]))) add('unknown_account', key, master.settings?.[key], 'Akun sistem tidak ada di daftar COA.');
  }
  return issues;
}
