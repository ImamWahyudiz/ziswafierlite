import { canonicalize, isNoteWord } from "./lexicon.js";

/**
 * Engine-level Indonesian Islamic spelling normalization (institution-agnostic).
 * Canonicalizes common orthographic variants so keyword matching is robust
 * across different institutions and mutation formats.
 * Safe: these are 1:1 linguistic mappings, not dataset-specific terms.
 */
export function normalizeForMatch(text) {
  return String(text || '')
    .toUpperCase()
    .replace(/'/g, '').replace(/’/g, '')
    .replace(/\bWAQAF\b/g, 'WAKAF')
    .replace(/\bWAQF\b/g, 'WAKAF')
    .replace(/\bWAAKAF\b/g, 'WAKAF')
    .replace(/\bWAKF\b/g, 'WAKAF')
    .replace(/\bMESJID\b/gi, 'MASJID')
    .replace(/\bMASJIT\b/gi, 'MASJID')
    .replace(/ALQURAN/g, 'AL QURAN')
    .replace(/AL-QURAN\b/g, 'AL QURAN')
    .replace(/\bQUR'?AN\b/g, 'QURAN')
    // Ensure "AL QURAN" matches "ALQURAN" keywords (remove space)
    // Use \b to avoid matching "AL" inside words like "PENGHAFAL"
    .replace(/\bAL QURAN/g, 'ALQURAN')
    // Jumat variants → JUMAT
    .replace(/JUM'AT\b/g, 'JUMAT')
    .replace(/JUMAT\b/g, 'JUMAT')
    .replace(/JUM'AT/g, 'JUMAT')
    // Donation word variants → canonical
    .replace(/\bSEDQOH\b/g, 'SHODAQOH')
    .replace(/\bSODAQOH\b/g, 'SHODAQOH')
    .replace(/\bSHADAQAH\b/g, 'SHODAQOH')
    .replace(/\bSADAQAH\b/g, 'SHODAQOH')
    .replace(/\bSADAQOH\b/g, 'SHODAQOH')
    .replace(/\bINFQ\b/g, 'INFAQ')
    .replace(/\bINFAK\b/g, 'INFAQ')
    .replace(/\bFIDYA\b/g, 'FIDYAH')
    .replace(/\bKURBAN\b/g, 'QURBAN')
    .replace(/\bZAKAH\b/g, 'ZAKAT')
    .replace(/\bQURBAN\b/g, 'QURBAN')
    .replace(/\bIFTAR\b/g, 'IFTOR')
    .replace(/\bIFTHAR\b/g, 'IFTOR')
    .replace(/\bFITROH\b/g, 'FITRAH')
    // PEMB abbreviation → PEMBANGUNAN
    .replace(/\bPEMB\b/g, 'PEMBANGUNAN')
    .toLowerCase();  // return lowercase for consistent substring matching
}

/** Keeps only the leading name tokens; null when the text starts with a note word. */
function cutDonationNote(name) {
  const tokens = String(name || '').trim().split(/\s+/).filter(Boolean);
  const cut = tokens.findIndex(isNoteWord);
  if (cut === -1) return tokens.join(' ');
  return cut === 0 ? null : tokens.slice(0, cut).join(' ');
}

export function cleanTransactionText(rawLabel, companyAliases) {
  let workingLabel = String(rawLabel || '');
  
  const BANKISH = /^(?:bank[\w\s.]*|bca|bni|bri|mandiri|bsi|btn|danamon|cimb\s*niaga|cimb|permata|mega|ocbc|nisp|panin|uob|maybank|jenius|seabank|jago|nobu|hsbc|citibank|alfa ?bank|line bank|dana|gopay|ovo|shopeepay|linkaja|sakuku|paytren)$/i;

  const nameFromNotes = (notes) => {
    const segs = notes.replace(/dana\d{8}[a-z0-9]+/gi, '').split('-').map((s) => s.trim()).filter(Boolean);
    let i = 0;
    // Skip bank/e-wallet names and pure reference numbers ("Trf Dari - 123456 - NAME").
    while (i < segs.length - 1 && (BANKISH.test(segs[i]) || /^\d+$/.test(segs[i]))) i++;
    return segs[i] || '';
  };

  // First matching pattern wins. Order matters. Add new bank formats here, one entry each.
  const NAME = "([A-Za-z][\\w\\s.,'-]{1,60})";
  const SENDER_PATTERNS = [
    // "BIFAST - Trf Dari - {bank?} - {name} - {notes}"
    { re: /^bifast\s*-\s*trf\s*dari\s*-\s*([^-]+?)\s*-\s*(.+)$/i, extract: (m) => nameFromNotes(m[2]) },
    // "Trf Dari - {rest}"
    { re: /^trf\s*dari\s*-\s*(.+)$/i, extract: (m) => nameFromNotes(m[1]) },
    // "{prefix} - Trf Dari - {rest}"  e.g. "100426 - Trf Dari - Amelia"
    { re: /^.+?\s*-\s*trf\s*dari\s*-\s*(.+)$/i, extract: (m) => nameFromNotes(m[1]) },
    // "{prefix} {amount} {Name}" e.g. "0102/Ftscy/Ws95271 50000.00 Rio Kurnia Setyawa"
    { re: new RegExp('\\d+\\.\\d{2}\\s+' + NAME + '$'), extract: (m) => m[1].trim() },
    // "{MM/DD} {TRX-CODE} {Name}"  e.g. "02/07 Zn2W1 Abdul Ridwan" (BCA format)
    { re: new RegExp('^\\d{2}\\/\\d{2}\\s+\\S+\\s+' + NAME + '$'), extract: (m) => m[1].trim() },
    // "BI-FAST CR TRANSFER DR {ref} {Name}" and "SWITCHING CR TRF|TRANSFER DR {ref} {Name}"
    { re: new RegExp('^(?:bi-?fast|switching)\\s+cr\\s+(?:transfer|trf)\\s+(?:dr\\s+)?\\d+\\s+' + NAME + '$', 'i'), extract: (m) => m[1].trim() }
  ];

  let extractedSenderName = null;
  for (const pattern of SENDER_PATTERNS) {
    const match = workingLabel.match(pattern.re);
    if (match) { extractedSenderName = pattern.extract(match); break; }
  }
  const senderField = extractedSenderName;
  // "{memo} - Trf Dari - ..." : the text before the marker is the donor's own memo.
  const memo = (workingLabel.match(/^(.+?)\s*-\s*trf\s*dari\s*-/i)?.[1] || '').trim();
  const memoText = /^(?:bi-?fast|\d+)$/i.test(memo) ? '' : memo;

  // Longest alias first, whole words only: "YIC" must not be cut out of a longer word.
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let companyAliasMatched = false;
  const aliases = (companyAliases || []).map((alias) => String(alias || '').trim()).filter((alias) => /[a-z0-9]/i.test(alias)).sort((a, b) => b.length - a.length);
  for (const alias of aliases) {
    const stripped = workingLabel.replace(new RegExp(`(^|[^a-z0-9])${alias.split(/[^a-z0-9]+/i).filter(Boolean).map(escapeRe).join('[^a-z0-9]+')}(?=$|[^a-z0-9])`, 'gi'), '$1 ');
    if (stripped !== workingLabel) companyAliasMatched = true;
    workingLabel = stripped;
  }
  // The bank also cuts long texts: "... Rumah Wakaf Rim" still names "Rumah Wakaf Rimba", not a wakaf gift.
  const labelWords = workingLabel.trim().split(/\s+/);
  // Two words are enough only when they name a fund, because then a wrong reading moves money. An alias that
  // itself opens with a donation word ("Wakaf Produktif ...") cannot be told apart from a purpose.
  // "pembangunan rumah wakaf" states no other fund, so there the two words are the purpose.
  const statesFund = (words) => /(?:^| )(?:infaq|infak|sedekah|zakat|wakaf)(?= |$)/.test(canonicalize(words.join(' ')));
  const namesFund = (words) => /(?:^| )(?:zakat|wakaf)(?= |$)/.test(canonicalize(words.join(' ')));
  const endsWithCutAlias = (full, count) => !isNoteWord(full[0]) && labelWords.length > count
    && (count >= 3 || (count === 2 && full.length > 2 && namesFund(full.slice(0, 2)) && statesFund(labelWords.slice(0, -2))))
    && labelWords.slice(-count).every((word, i) => i < count - 1 ? word.toLowerCase() === full[i] : full[i].startsWith(word.toLowerCase()));
  for (const alias of companyAliasMatched ? [] : aliases) {
    const full = alias.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const count = full.findIndex((_, i) => endsWithCutAlias(full, i + 1)) + 1;
    if (!count) continue;
    workingLabel = labelWords.slice(0, -count).join(' ');
    companyAliasMatched = true;
    break;
  }
  
  workingLabel = workingLabel.replace(
    /^bifast\s*-\s*trf\s*dari\s*-\s*(?:bank\s+[a-z0-9\s]+?|dana|gopay|ovo|shopeepay|linkaja)\s*-/i,
    ''
  );
  workingLabel = workingLabel.replace(
    /^trf\s*dari\s*-\s*(?:bank\s+[a-z0-9\s]+?|dana|gopay|ovo|shopeepay|linkaja)\s*-/i,
    ''
  );
  workingLabel = workingLabel.replace(
    /^bifast\s*-\s*trf\s*dari\s*-\s*/i,
    ''
  );
  workingLabel = workingLabel.replace(
    /^trf\s*dari\s*-\s*/i,
    ''
  );
  workingLabel = workingLabel.replace(
    /^trf\s*ke\s*-\s*/i,
    ''
  );
  workingLabel = workingLabel.replace(
    /^\d+\.\d{2}\s+/,
    ''
  );
  workingLabel = workingLabel.replace(
    /^qr\s+\d+\s+[a-z0-9]+\s+/i,
    ''
  );
  workingLabel = workingLabel.replace(
    /^qr\s+\d+\s+/i,
    ''
  );
  workingLabel = workingLabel.replace(
    /^qr\s+/i,
    ''
  );
  
  workingLabel = workingLabel.replace(/dana\d{8}[a-z0-9]+/gi, '');
  workingLabel = workingLabel.replace(/qris\d+/gi, '');
  workingLabel = workingLabel.replace(/ref\s*:\s*[a-z0-9]+/gi, '');
  
  workingLabel = workingLabel.replace(/\s+/g, ' ').trim();
  
  if (extractedSenderName) {
    extractedSenderName = extractedSenderName.replace(/dana\d{8}[a-z0-9]+/gi, '');
    extractedSenderName = cutDonationNote(extractedSenderName);
  }
  
  if (extractedSenderName) {
    if (extractedSenderName.length < 3 || /^\d+$/.test(extractedSenderName)) {
      extractedSenderName = null;
    }
  }
  
  // True only when the bank format itself proves the row holds a sender name and nothing else.
  const nameOnly = Boolean(extractedSenderName) && !memoText && !companyAliasMatched && /trf\s*dari\s*-/i.test(String(rawLabel || ''))
    && extractedSenderName === senderField.trim().replace(/\s+/g, ' ')
    && String(rawLabel).trim().toLowerCase().endsWith(extractedSenderName.toLowerCase())
    && /^[a-z\s.,']+$/i.test(extractedSenderName)
    && extractedSenderName.split(' ').length <= 4 && extractedSenderName.split(' ').every((token) => token.length <= 14);

  return { cleanedLabel: workingLabel, extractedSenderName, companyAliasMatched, memoText, nameOnly };
}

/**
 * Sanitizes generic user input text:
 * - Strips HTML tags, script blocks, and dangerous control characters
 * - Collapses consecutive spaces
 * - Trims and enforces maximum length
 */
export function sanitizeInputText(text, maxLen = 120) {
  if (text === null || text === undefined) return '';
  let str = String(text);
  // Remove script/style tags and contents
  str = str.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
  str = str.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '');
  // Remove all HTML tags
  str = str.replace(/<[^>]+>/g, '');
  // Remove control characters (except common spacing)
  str = str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  // Collapse whitespace
  str = str.replace(/\s+/g, ' ').trim();
  if (maxLen && str.length > maxLen) {
    str = str.slice(0, maxLen).trim();
  }
  return str;
}

/**
 * Sanitizes identifier/slug string (e.g. program ID):
 * - Keeps alphanumeric, dashes, and underscores
 */
export function sanitizeSlug(text, maxLen = 50) {
  if (!text) return '';
  let str = String(text).trim().toLowerCase();
  str = str.replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
  if (maxLen && str.length > maxLen) {
    str = str.slice(0, maxLen).replace(/^[-_]+|[-_]+$/g, '');
  }
  return str;
}

/**
 * Sanitizes phone numbers:
 * - Keeps digits and optional leading '+'
 */
export function sanitizePhone(phone, maxLen = 25) {
  if (!phone) return '';
  let str = String(phone).trim();
  const hasPlus = str.startsWith('+');
  str = str.replace(/\D/g, '');
  if (!str) return '';
  if (hasPlus) str = '+' + str;
  if (maxLen && str.length > maxLen) {
    str = str.slice(0, maxLen);
  }
  return str;
}

// Digits with optional dots, dashes or spaces, and optionally " - account name" behind them.
const COA_CODE_RE = /^\s*(\d(?:[\d.\s-]*\d)?)(?:\s+[-–]\s+\D.*)?\s*$/;

/**
 * Sanitizes account/COA code:
 * - Returns positive integer or null if invalid. Letters are refused: dropping them would make
 *   "ZKT-01" and "INF-01" the same account.
 */
export function sanitizeCoaCode(code) {
  const written = String(code ?? '').match(COA_CODE_RE)?.[1];
  if (!written) return null;
  const num = parseInt(written.replace(/\D/g, ''), 10);
  return num > 0 && num <= 999999999999 ? num : null;
}

/** The code as the institution writes it ("4.1.01.001", "0101"); '' when plain digits already say it all. */
export function writtenCoaCode(code) {
  const written = String(code ?? '').match(COA_CODE_RE)?.[1] || '';
  return written && written !== String(sanitizeCoaCode(written)) ? written : '';
}

/**
 * Why a tail code cannot be used, or '' when it can. Short or all-zero codes match ordinary amounts.
 */
export function tailCodeProblem(tailCode) {
  const value = String(tailCode ?? '');
  if (!value) return '';
  if (!/^\d+$/.test(value)) return `Kode ekor '${value}' harus berupa angka.`;
  if (value.length < 3) return `Kode ekor '${value}' minimal 3 angka. Di Excel, format kolomnya sebagai teks agar angka nol di depan tidak hilang.`;
  return /^0+$/.test(value) ? `Kode ekor '${value}' cocok dengan nominal biasa; pakai angka lain.` : '';
}

