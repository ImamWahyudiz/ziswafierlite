/**
 * Memory of the user's manual COA corrections, keyed by normalized transaction label.
 * Exact-key reuse only (explainable and deterministic); conflicting corrections disable an entry.
 * Persists to localStorage when available, otherwise lives in memory for the page lifetime.
 */
import { normalizeForMatch } from "../engine/sanitizer.js";
import { isOtherAccount } from "../engine/evidence.js";

const STORAGE_KEY = "ziswaf_learned_v1";
const MAX_ENTRIES = 2000;
const MIN_TOKENS = 2;

let entries = load();

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function load() {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function persist() {
  try { storage()?.setItem(STORAGE_KEY, JSON.stringify(entries)); } catch { /* memory-only fallback */ }
}

/** Lowercase canonical label without digits/punctuation; "" when too generic to learn from. */
export function normalizeLearnKey(label) {
  const tokens = normalizeForMatch(label)
    .replace(/\d+/g, " ")
    .replace(/[^a-z]+/g, " ")
    .split(" ")
    .filter(token => token.length >= 2);
  return tokens.length >= MIN_TOKENS ? tokens.join(" ") : "";
}

/** `account` is the COA entry at the time of the correction, so a reused number can be recognised later. */
export function learnFromCorrection(label, programId, coa, account = null) {
  const key = normalizeLearnKey(label);
  const code = Number(coa);
  if (!key || !Number.isFinite(code) || code <= 0) return;
  // Once the number belongs to another account, the old correction no longer counts.
  const outdated = entries[key]?.account && account && entries[key].coa === code && isOtherAccount(entries[key].account, account);
  if (outdated) delete entries[key];
  const existing = entries[key];
  if (existing) {
    if (existing.coa === code && (existing.programId || null) === (programId || null)) existing.count += 1;
    else existing.conflict = true;
  } else {
    if (Object.keys(entries).length >= MAX_ENTRIES) return;
    entries[key] = { coa: code, programId: programId || null, count: 1, conflict: false,
      ...(account ? { account: { name: account.name, category: account.category } } : {}) };
  }
  persist();
}

/** Returns { key, coa, programId, count } or null (unknown, too generic, or conflicting). */
export function lookupLearned(label) {
  const key = normalizeLearnKey(label);
  const entry = key ? entries[key] : null;
  if (!entry || entry.conflict) return null;
  return { key, coa: entry.coa, programId: entry.programId, count: entry.count, account: entry.account || null };
}

/** Keeps corrections pointing at the right account after the institution renumbers it. */
export function remapLearnedAccount({ from, to, name }) {
  for (const entry of Object.values(entries)) {
    if (entry.coa !== from) continue;
    entry.coa = to;
    if (entry.account) entry.account.name = name;
  }
  persist();
}

/** Drops corrections for an account whose number now belongs to another fund. */
export function forgetLearnedAccount(code) {
  entries = Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry.coa !== code));
  persist();
}

export function clearLearned() {
  entries = {};
  try { storage()?.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}

export function getLearnedCount() {
  return Object.keys(entries).length;
}
