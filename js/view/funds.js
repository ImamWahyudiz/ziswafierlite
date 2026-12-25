// One colour per fund, wherever money or an account is shown. Money without a sure account is
// kept apart from every fund: it is drawn hatched, not in the colour of the quarantine account.
import { categoryGroup } from "../engine/evidence.js";

export const REVIEW = Symbol('needs review'); // no category can carry this name
const OTHER = 'Lainnya';
const FIXED_SLOTS = [['Zakat', 1], ['Infak / Sedekah', 2], ['Wakaf', 3], [OTHER, 'other']];
const LAST_SLOT = 6;

/** Rows the user still has to decide on. */
export const needsReview = (row, unauthCode) =>
  row.matchedLayer === 'UNAUTHORIZED_FALLBACK' || Number(row.assignedCoa) === Number(unauthCode);

/** Map of account code to its fund group and CSS class. Custom categories take the free colours in COA order. */
export function fundStyles(coaList = []) {
  const slots = new Map(FIXED_SLOTS);
  let next = 4;
  const styles = new Map();
  for (const coa of coaList) {
    const group = categoryGroup(coa);
    if (group && !slots.has(group)) slots.set(group, next <= LAST_SLOT ? next++ : 'other');
    styles.set(Number(coa.code), group ? { group, css: `fund-${slots.get(group)}` } : { group: null, css: 'fund-expense' });
  }
  return styles;
}

/** Money in per fund, in a fixed order with undecided money last. The parts add up to all money in. */
export function moneyInByFund(rows, coaList, unauthCode) {
  const styles = fundStyles(coaList);
  const parts = new Map();
  for (const row of rows) {
    if (row.isExpense || !(row.rawAmount > 0)) continue;
    const style = styles.get(Number(row.assignedCoa));
    const part = needsReview(row, unauthCode) ? { group: REVIEW, css: 'fund-review' }
      : style?.group ? style : { group: OTHER, css: 'fund-other' };
    const seen = parts.get(part.group) || { ...part, total: 0 };
    seen.total += row.rawAmount;
    parts.set(part.group, seen);
  }
  const rank = part => part.group === REVIEW ? 'z' : part.css;
  return [...parts.values()].sort((a, b) => rank(a).localeCompare(rank(b)) || String(a.group).localeCompare(String(b.group)));
}

/** Programs that received the most money, each in the colour of its account's fund. */
export function largestPrograms(rows, programs, coaList, unauthCode, count = 5) {
  const styles = fundStyles(coaList);
  const totals = new Map();
  for (const row of rows) {
    if (row.isExpense || !(row.rawAmount > 0) || !row.assignedProgramId || needsReview(row, unauthCode)) continue;
    totals.set(row.assignedProgramId, (totals.get(row.assignedProgramId) || 0) + row.rawAmount);
  }
  return programs.filter(program => totals.has(program.id))
    .map(program => ({ name: program.name, total: totals.get(program.id), css: styles.get(Number(program.coaCode))?.css || 'fund-other' }))
    .sort((a, b) => b.total - a.total).slice(0, count);
}
