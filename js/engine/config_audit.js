/**
 * Finds master-data settings that cannot work as the institution expects. Keywords are not judged by
 * rules of their own: each one is run through the real classifier and must land in its own program's account.
 */
import { classifyDeterministic } from "./classifier.js";
import { prepareMaster } from "./evidence.js";
import { canonicalize } from "./lexicon.js";

const GENERIC_ALIAS_RE = /^(?:yayasan|lembaga|lazis|laz|masjid|mesjid|pondok|pesantren|panti|bank)$/i;


/** @returns {{type: string, item: string, value: string, detail: string}[]} */
export function auditMaster(master) {
  const issues = [];
  const add = (type, item, value, detail) => issues.push({ type, item, value: String(value), detail });
  const programs = master.programs || [];
  const donors = master.donors || [];
  const prepared = prepareMaster(master);
  // Only the text is under test, so donors and tail codes are left out.
  const textOnly = { ...master, donors: [], programs: programs.map(program => ({ ...program, tailCode: '' })) };
  const accounts = new Set((master.coaList || []).map(coa => Number(coa.code)));

  for (const program of programs) {
    if (!accounts.has(Number(program.coaCode))) add('unknown_account', program.name, program.coaCode, 'Akun program tidak ada di daftar COA.');
    const seen = new Map();
    for (const keyword of [...(program.keywords || []), ...(program.hiddenKeywords || [])]) {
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
    if (!seen.size && !program.tailCode && !isParent && !donors.some(donor => donor.defaultProgramId === program.id)) {
      add('unreachable_program', program.name, program.id, 'Tidak punya kata kunci, kode ekor, maupun donatur.');
    }
    if (program.tailCode && (String(program.tailCode).length < 3 || /^0+$/.test(String(program.tailCode)))) {
      add('weak_tail_code', program.name, program.tailCode, 'Kode ekor terlalu umum; nominal biasa akan ikut cocok.');
    }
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
