/**
 * Evidence collectors. Each function looks at one signal and reports what it saw; none of them
 * decides an account. The arbiter in classifier.js compares the reports, so layers cannot hide each other.
 */
import { buildVocabulary, canonicalize, isGeneralWord } from "./lexicon.js";

const HONORIFIC_RE = /^\s*(?:bapak|bpk|pak|ibu|bu|dr\.?|drs\.?|prof\.?|hj?\.?|ustaz(?:ah)?|ust\.?|kh\.?|mrs?\.?|miss|ms\.?)\s+/i;
const FUZZY_MIN_LENGTH = 6;
const DEFAULT_PRIORITY = 5;
// Everyday words one letter away from a common program keyword.
const NOT_A_TYPO = new Set(['rencana', 'terbuka', 'dibuka', 'korban', 'bangun', 'makanan', 'santri', 'santun']);
// Fund or donation words that are also personal names: ignored inside the sender-name part of a label.
const ALSO_A_NAME = new Set(['fitrah', 'fitri', 'fitr', 'maal', 'mal', 'amal', 'berkah', 'iqro']);
// A bare "fitrah" is only a fund word when it stands alone or beside one of these.
const BEFORE_FITRAH_RE = /^(?:qr|bayar|beras|uang|untuk|titip|maal|fidyah|\d+)$/;
const AFTER_FITRAH_RE = /^(?:jiwa|orang|keluarga|\d+)$/;

// Words that open a memo, never a name.
const MEMO_WORDS = new Set(['program', 'paket', 'bantu', 'bantuan', 'peduli', 'dana', 'iuran', 'patungan', 'titip', 'titipan', 'dari']);

const DONATION_WORD_RE = /(?:^| )(?:donasi|sedekah|infaq|amal|sumbangan|bantuan|bismillah|alhamdulillah|hamba allah|semoga|doa|penghafalquran)(?= |$)/;
const INFAQ_WORD_RE = /(?:^| )(?:sedekah|infaq)(?= |$)/;

// One typo touches at most two neighbouring letters, so in a word of six or more either end survives.
const endsOf = word => [`^${word.slice(0, 2)}`, `${word.slice(-2)}$`];

/** Everything about a master that does not depend on the row; batches build it once. */
export function prepareMaster(master) {
  const programs = master.programs || [];
  const vocabulary = buildVocabulary(programs);
  const baseline = Number(master.settings?.defaultBaselineCoa);
  const items = programs.map(program => ({
    program,
    fund: fundOfCoa(master, program.coaCode),
    specific: Number(program.coaCode) !== baseline,
    priority: Number.isFinite(Number(program.priority ?? NaN)) ? Number(program.priority) : DEFAULT_PRIORITY,
    keywords: [...new Set([...(program.keywords || []), ...(program.hiddenKeywords || [])]
      .map(keyword => canonicalize(keyword, vocabulary)).filter(Boolean))]
  }));
  const keywordWords = new Set();
  // Keywords by first word, so a row only looks at the few that can start at one of its words.
  const keywordIndex = new Map();
  const fuzzyIndex = new Map();
  const addTo = (index, key, value) => index.has(key) ? index.get(key).push(value) : index.set(key, [value]);
  for (const item of items) {
    item.words = new Set(item.keywords.flatMap(keyword => keyword.split(' ')));
    for (const keyword of item.keywords) {
      const parts = keyword.split(' ');
      if (parts.length === 1 && keyword.length >= FUZZY_MIN_LENGTH) endsOf(keyword).forEach(key => addTo(fuzzyIndex, key, { item, keyword }));
      parts.forEach(part => keywordWords.add(part));
      addTo(keywordIndex, parts[0], { item, keyword, parts });
    }
  }
  return { vocabulary, keywordWords, keywordIndex, fuzzyIndex, programs: items };
}

const EXPENSE_RE = /^(?:dana )?(?:beban|biaya|pengeluaran|penyaluran|pendistribusian|expenses?)(?= |$)/;
const NOT_THIS_FUND_RE = /(?:^| )(?:non|bukan|selain|luar|tanpa)(?: dana)? (?:zakat|wakaf)(?:(?: dan| atau| maupun)? (?:zakat|wakaf))*(?= |$)/g;
const canonicalField = value => canonicalize(String(value || '').replace(/\s+-\s+/g, ' '));

/** Funds a category or account name mentions: any of 'ZAKAT', 'WAKAF', 'INFAQ'. "Non Zakat" is not zakat. */
function fundsMentioned(text) {
  const words = text.replace(NOT_THIS_FUND_RE, ' ').split(' ');
  const funds = new Set();
  if (words.some(word => word === 'zakat' || word === 'fitrah')) funds.add('ZAKAT');
  if (words.includes('wakaf')) funds.add('WAKAF');
  if (words.some(word => word === 'infaq' || word === 'sedekah')) funds.add('INFAQ');
  return funds;
}

function isExpenseAccount(coa) {
  const [category, name] = [canonicalField(coa?.category), canonicalField(coa?.name)];
  if (EXPENSE_RE.test(category)) return true;
  // "Biaya Pendidikan Dhuafa" under an infaq category is a program people give to, not an expense.
  return EXPENSE_RE.test(name) && !(/^biaya(?= |$)/.test(name) && fundsMentioned(category).size > 0);
}

/** True when a name alone settles the fund, unrestricted infaq included. */
export const namesOneFund = name => fundsMentioned(canonicalField(name)).size === 1;

/**
 * 'ZAKAT', 'WAKAF' or '' (unrestricted/infaq). Institutions word their categories freely ("Dana Zakat",
 * "Waqf"), so the category decides when it names one fund, and the account name when it names none.
 */
export function fundOfAccount(coa) {
  if (!coa || isExpenseAccount(coa)) return '';
  const category = fundsMentioned(canonicalField(coa.category));
  const name = canonicalField(coa.name);
  if (category.size === 1 && !category.has('INFAQ')) return [...category][0];
  const receipt = name.match(/^penerimaan (?:dana )?(zakat|wakaf)(?= |$)/)?.[1];
  const named = fundsMentioned(name);
  if (named.size !== 1 || named.has('INFAQ')) return '';
  return category.has('INFAQ') && category.size === 1 ? (receipt || '').toUpperCase() : [...named][0];
}

/** The fund, 'EXPENSE', or '' for unrestricted receipts. */
export const accountKind = coa => isExpenseAccount(coa) ? 'EXPENSE' : fundOfAccount(coa);

/** The number now stands for something else: name and kind both changed. A new name alone is a rename. */
export const isOtherAccount = (before, after) => String(before.name).toLowerCase() !== String(after.name).toLowerCase()
  && accountKind(before) !== accountKind(after);

export function fundOfCoa(master, code) {
  return fundOfAccount((master.coaList || []).find(item => Number(item.code) === Number(code)));
}

/** Chart group of an account; null for expense accounts, which are not receipts. */
export function categoryGroup(coa) {
  if (isExpenseAccount(coa)) return null;
  const fund = fundOfAccount(coa);
  if (fund) return fund === 'ZAKAT' ? 'Zakat' : 'Wakaf';
  return fundsMentioned(canonicalField(coa?.category)).has('INFAQ') ? 'Infak / Sedekah' : String(coa?.category || '').trim() || 'Lainnya';
}

/**
 * Canonical label with name-like words blanked out where a person's name stands.
 * `registered` means the name is a known donor's: then none of its words can be a keyword hit.
 */
export function readLabel(cleanedLabel, senderName, vocabulary, registered = false) {
  const tokens = canonicalize(cleanedLabel, vocabulary).split(' ').filter(Boolean);
  const sender = canonicalize(senderName, vocabulary).split(' ').filter(Boolean);
  const nameIndexes = new Set();
  const start = sender.length ? tokens.findIndex((_, i) => sender.every((word, j) => tokens[i + j] === word)) : -1;
  if (start !== -1) sender.forEach((_, j) => nameIndexes.add(start + j));
  const afterName = i => nameIndexes.size > 0 && i > Math.max(...nameIndexes);
  const isFundWordHere = i => tokens[i - 1] === 'zakat' || (tokens[i - 1] === 'z' && !nameIndexes.has(i - 1));
  const words = tokens.map((token, i) => {
    if (isFundWordHere(i)) return token;
    if (token === 'amal' && /^(?:kebaikan|jariyah|jariah|sholeh|saleh|ibadah)$/.test(tokens[i + 1] || '')) return token;
    const calledFitrah = token === 'fitrah' && BEFORE_FITRAH_RE.test(tokens[i - 1] || '')
      && nameIndexes.has(i) === nameIndexes.has(i - 1);
    if (ALSO_A_NAME.has(token) && nameIndexes.has(i) && !calledFitrah) return '_';
    if (token === 'fitrah' && tokens.length > 1 && !calledFitrah && !AFTER_FITRAH_RE.test(tokens[i + 1] || '') && !afterName(i)) return '_';
    return token;
  });
  // "fitrah" that is neither clearly a fund nor inside a known name: a general account would be a guess.
  const unclearFitrah = words.some((word, i) => word === '_' && tokens[i] === 'fitrah' && !nameIndexes.has(i));
  return { text: words.join(' '), words, nameIndexes, registered, unclearFitrah };
}

/** Which restricted fund the donor names in writing. */
export function findFundSignals(label) {
  const has = re => re.test(label.text);
  const signals = {
    zakat: has(/(?:^| )(?:zakat|zkt|fitrah|maal)(?= |$)/),
    wakaf: has(/(?:^| )wakaf(?= |$)/),
    infaq: has(INFAQ_WORD_RE),
    donation: has(DONATION_WORD_RE)
  };
  // "zakat dan infaq": one amount for two funds.
  signals.joined = signals.infaq && (signals.zakat || signals.wakaf)
    && has(/(?:^| )(?:zakat|fitrah|maal|wakaf|infaq|sedekah) dan(?= |$)|(?:^| )dan (?:zakat|fitrah|maal|wakaf|infaq|sedekah)(?= |$)/);
  return signals;
}

/**
 * Best keyword hit per program, strongest first. A hit lying inside a longer hit of an equally or higher
 * ranked program is dropped: "sedekah jumat" explains the word "jumat", so "jumat" is not separate evidence.
 * Only programs of the fund the donor stated can explain words away; the others may not be used at all.
 */
export function findKeywordHits(label, prepared, fund) {
  const hits = [];
  // A registered donor's name is only a name. Banks also put memo and name in one field ("Paket Gizi
  // Santri Anggie"), so for an unknown sender a one-word keyword needs a second word from a memo or from the
  // same program beside it; "Fajar Nugroho" and "Cahaya Putri" have none.
  const nameWords = [...label.nameIndexes].map(i => label.words[i]);
  const supported = (word, item) => isGeneralWord(word)
    || nameWords.some(other => other !== word && (isGeneralWord(other) || MEMO_WORDS.has(other) || item.words.has(other)));
  label.words.forEach((word, start) => {
    for (const { item, keyword, parts } of prepared.keywordIndex.get(word) || []) {
      if (!parts.every((part, j) => label.words[start + j] === part)) continue;
      const insideName = parts.every((_, j) => label.nameIndexes.has(start + j));
      if (insideName && (label.registered || (parts.length === 1 && !supported(word, item)))) continue;
      hits.push({ ...item, keyword, start, end: start + parts.length });
    }
  });
  const explained = hit => hits.some(other => other.program.id !== hit.program.id && other.fund === fund
    && (hit.fund !== fund || other.priority >= hit.priority)
    && other.start <= hit.start && other.end >= hit.end && other.end - other.start > hit.end - hit.start);
  const best = new Map();
  for (const hit of hits) {
    if (explained(hit)) continue;
    const known = best.get(hit.program.id);
    if (!known || hit.keyword.length > known.keyword.length) best.set(hit.program.id, hit);
  }
  const found = [...best.values()];
  if (!found.some(hit => hit.specific)) found.push(...findFuzzyHits(label, prepared, found.length > 0));
  return found.map(rank).sort(byScore);
}

// Priority is the institution's explicit choice, so it outranks specificity; length only breaks ties.
const rank = hit => ({ ...hit, score: hit.priority * 10000 + (hit.specific ? 1000 : 0) + hit.keyword.length });
const byScore = (a, b) => b.score - a.score || String(a.program.id).localeCompare(String(b.program.id));

/** One typo in a long single-word keyword. Names are skipped, and general words never get this benefit twice. */
function findFuzzyHits(label, { fuzzyIndex, vocabulary, keywordWords }, specificOnly) {
  const words = label.words.filter((word, i) => word.length >= FUZZY_MIN_LENGTH && !label.nameIndexes.has(i)
    && !vocabulary.has(word) && !keywordWords.has(word) && !NOT_A_TYPO.has(word));
  if (!words.length) return [];
  const best = new Map();
  for (const word of words) {
    for (const { item, keyword } of endsOf(word).flatMap(key => fuzzyIndex.get(key) || [])) {
      if ((specificOnly && !item.specific) || !editDistanceAtMostOne(word, keyword)) continue;
      if (!best.has(item) || keyword.length > best.get(item).length) best.set(item, keyword);
    }
  }
  return [...best].map(([item, keyword]) => ({ ...item, keyword, fuzzy: true }));
}

/** True when a and b differ by at most one insertion, deletion, substitution or adjacent swap. */
export function editDistanceAtMostOne(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true; // substitution
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2); // swap
  }
  const [longer, shorter] = a.length > b.length ? [a, b] : [b, a];
  return longer.slice(i + 1) === shorter.slice(i); // insertion/deletion
}

function nameTokens(name) {
  let value = String(name || '').trim();
  let previous;
  do { previous = value; value = value.replace(HONORIFIC_RE, '').trim(); } while (value !== previous);
  return value.toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}

/** 2 = the same person as far as the text can tell, 1 = shares a name only, 0 = unrelated. */
function donorStrength(sender, donor, vocabulary) {
  if (!sender.length || !donor.length) return 0;
  if (sender.join(' ') === donor.join(' ')) return 2;
  const [short, long] = sender.length <= donor.length ? [sender, donor] : [donor, sender];
  const startsSame = short.every((word, i) => long[i] === word);
  // Two shared words followed by more: a memo ("... zakat maal") keeps the match, more name breaks it.
  // "ut" is "untuk" cut off by the bank and "a n" is "atas nama".
  const rest = sender.slice(donor.length).join(' ');
  const memoFollows = () => /^(?:ut|an|a n)(?: |$)/.test(rest) || canonicalize(rest, vocabulary).split(' ').some(word => vocabulary.has(word) && !/^(?:berkah|ramadhan|amal)$/.test(word));
  if (startsSame && short.length >= 2 && (short === sender || short.length >= 3 || memoFollows())) return 2;
  // Banks cut long names mid-word: "Abdul Karim Naj" for "Abdul Karim Najib".
  const last = sender.length - 1;
  if (last >= 2 && sender.length <= donor.length && sender[last].length >= 3 && donor[last].startsWith(sender[last])
    && sender.slice(0, last).every((word, i) => donor[i] === word)) return 2;
  const contained = short.every(word => long.includes(word));
  return contained && short.some(word => word.length >= 4) ? 1 : 0;
}

/**
 * Registered donors matching the sender; when the bank gives no sender, a full name opening the label.
 * `nameInLabel` is the part of the label taken up by that name, so words behind it still count as memo.
 */
export function findDonors(senderName, cleanedLabel, donors, vocabulary) {
  const sender = nameTokens(senderName);
  const label = nameTokens(cleanedLabel);
  const matches = (donors || []).map(donor => {
    const name = nameTokens(donor.name);
    if (sender.length) return { donor, strength: donorStrength(sender, name, vocabulary), exact: sender.join(' ') === name.join(' ') };
    const starts = name.length > 0 && label.length >= name.length && name.every((word, i) => label[i] === word);
    return { donor, strength: starts && (name.length >= 2 || label.length === 1) ? 2 : 0, exact: false };
  }).filter(match => match.strength > 0);
  const exact = matches.filter(match => match.exact);
  const strong = exact.length ? exact : matches.filter(match => match.strength === 2);
  const known = strong.length ? nameTokens(strong[0].donor.name) : [];
  return {
    strong: strong.map(match => match.donor),
    weak: strong.length ? [] : matches.map(match => match.donor),
    nameInLabel: known.length && (!sender.length || known.length < sender.length) ? known.join(' ') : senderName
  };
}
