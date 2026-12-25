/**
 * Token-level Indonesian ZISWAF vocabulary: maps spelling variants to one canonical form, repairs
 * words that the bank cut in two ("Is Yarat", "Y Atim") and words donors glued together
 * ("Infaqsedekah"). Institution-agnostic: only general language belongs here, never program names.
 * Labels and master keywords go through the same function, so both sides always meet in one spelling.
 */
const VARIANTS = {
  sedekah: 'sedekah sedeqah sedakah sedekahh sdkh sdqh sdq shodaqoh shodaqah shodaqo shodakoh shadaqah shadaqoh shadakah sodaqoh sodaqah sodakoh sodakah sadaqah sadaqoh sadakoh sadakah sedqoh sedakoh sedekoh',
  infaq: 'infaq infak infq infaqq infaaq insfak insfaq inpaq inpak infa',
  donasi: 'donasi donas domasi donassi',
  zakat: 'zakat zakah zkt zakatt zakt zakta',
  wakaf: 'wakaf waqaf waqf wakf waakaf wkf wafaf wakap wakaaf',
  fidyah: 'fidyah fidiah fidya pidyah',
  qurban: 'qurban kurban',
  quran: 'quran qran alquran alqur qurann alqurann alqurqn',
  penghafal: 'penghafal penghapal pengafal menghafal menghapal tahfidz tahfiz tafidz tafiz tahfizh tahfid tanfizh tahfidh',
  yatim: 'yatim yatiim yatimm yaatim ytim ytm',
  dhuafa: 'dhuafa duafa dhuafah duafah dhuafaa',
  masjid: 'masjid mesjid masjit mesjit msjid',
  pembangunan: 'pembangunan pemb pembngunan pembangunaan',
  jumat: 'jumat jumaat jumatt',
  subuh: 'subuh shubuh sbuh sbh subuhh',
  iftor: 'iftor iftar ifthar ifthor',
  fitrah: 'fitrah fitroh fitraah',
  berkah: 'berkah barokah barakah barrokah berkahh barokahh berkaah',
  semoga: 'semoga smoga semog semuga',
  bismillah: 'bismillah',
  doa: 'doa doakan doanya doain',
  untuk: 'untuk utk unt tuk untk utuk',
  bermanfaat: 'bermanfaat manfaat bermampaat bermanfat',
  isyarat: 'isyarat iisyarat',
  aamiin: 'aamiin aamin aminn aaminn aamiinn'
};

const CANONICAL = new Map();
for (const [word, variants] of Object.entries(VARIANTS)) for (const variant of variants.split(' ')) CANONICAL.set(variant, word);

// Glued words may only be cut after a word that is not also the start of a personal name.
const GLUE_HEADS = ['sedekah', 'infaq', 'infak', 'shodaqoh', 'sodaqoh', 'wakaf', 'waqaf', 'zakat', 'donasi', 'program', 'santri'];
const MIN_JOINED_LENGTH = 4;

/** Words that open a donor's note. "amal" and "fitrah" are left out: both are personal names. */
const NOTE_WORDS = new Set(['sedekah', 'infaq', 'zakat', 'wakaf', 'donasi', 'qurban', 'fidyah', 'sumbangan', 'transfer', 'trf',
  'untuk', 'buat', 'bismillah', 'semoga', 'penghafal']);

const canonicalToken = token => CANONICAL.get(token) || (/^bis+mil+a/.test(token) || /^bismil+ah/.test(token) ? 'bismillah' : token);

/** True for words of general donation language, as opposed to words taken from one master's keywords. */
export const isGeneralWord = word => CANONICAL.has(word) || word === 'penghafalquran';

export const isNoteWord = word => NOTE_WORDS.has(canonicalToken(String(word).toLowerCase().replace(/[^a-z]/g, '')));

/** Vocabulary of one master: general words plus every word its own keywords use. */
export function buildVocabulary(programs) {
  const words = new Set(CANONICAL.keys());
  for (const program of programs || []) {
    for (const keyword of [...(program.keywords || []), ...(program.hiddenKeywords || [])]) {
      for (const token of rawTokens(keyword)) if (token.length >= MIN_JOINED_LENGTH && !/^\d/.test(token)) words.add(token);
    }
  }
  return words;
}

function rawTokens(text) {
  return String(text || '').toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}

/** Rejoins a word cut by a stray space, only when the joined form is known and the pieces are not both words. */
function joinSplitWords(tokens, vocabulary) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const next = tokens[i + 1];
    const joined = next ? tokens[i] + next : '';
    if (joined.length >= MIN_JOINED_LENGTH && /^[a-z]+$/.test(joined)
      && (vocabulary.has(joined) || /^bis+mil+ahir?r/.test(joined))
      && !(vocabulary.has(tokens[i]) && vocabulary.has(next))) {
      out.push(joined);
      i++;
    } else out.push(tokens[i]);
  }
  return out;
}

function splitGluedWord(token, vocabulary) {
  if (token.length < 9 || CANONICAL.has(token) || !/^[a-z]+$/.test(token)) return [token];
  for (const head of GLUE_HEADS) {
    if (token.startsWith(head) && token.length - head.length >= 3) return [head, ...splitGluedWord(token.slice(head.length), vocabulary)];
  }
  if (vocabulary.has(token)) return [token];
  for (let cut = 5; cut <= token.length - 5; cut++) {
    const [head, tail] = [token.slice(0, cut), token.slice(cut)];
    if (vocabulary.has(head) && vocabulary.has(tail)) return [head, tail];
  }
  return [token];
}

// Also a common personal name, so it only means "one who memorises" directly before "quran".
const HAFIZ_RE = /^hafi(?:dz|z|d)h?$/;

// "smg" is also the usual short form of Semarang, so it needs a wish behind it.
const AFTER_SEMOGA_RE = /^(?:allah|berkah|bermanfaat|menjadi|mnjadi|sehat|lancar|selalu|diterima)$/;

/**
 * Canonical space-separated form used for all matching. " - " separates bank fields, so words are
 * never joined or read together across it.
 * "penghafal (al) quran" becomes one token: it names people, so it must not look like a Quran purchase.
 */
export function canonicalize(text, vocabulary = CANONICAL) {
  return String(text || '').split(/\s+-\s+/).map(field => canonicalizeField(field, vocabulary)).filter(Boolean).join(' ');
}

function canonicalizeField(text, vocabulary) {
  const tokens = joinSplitWords(rawTokens(String(text || '').replace(/\ba l (?=qur)/gi, 'al ')), vocabulary).flatMap(token => splitGluedWord(token, vocabulary)).map(canonicalToken);
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    let token = tokens[i];
    const next = tokens[i + 1];
    if (token === 'al' && next === 'quran') continue;
    // Short fund-type words are only trusted next to a zakat word; "Fitra" and "Mall" stand alone as names.
    if (out.at(-1) === 'zakat' || out.at(-1) === 'z') {
      if (/^(?:fitra|ftrah|ftra)$/.test(token) || (out.at(-1) === 'zakat' && /^(?:fitri|fitr|fitir)$/.test(token))) token = 'fitrah';
      else if (/^(?:mal|mall|maal|maall)$/.test(token)) token = 'maal';
    }
    if (token === 'smg' && AFTER_SEMOGA_RE.test(next || '')) token = 'semoga';
    if (token === 'quran' && (out.at(-1) === 'penghafal' || HAFIZ_RE.test(out.at(-1) || ''))) { out[out.length - 1] = 'penghafalquran'; continue; }
    out.push(token);
  }
  return out.join(' ');
}
