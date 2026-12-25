import {
  getMaster, updateMaster, resetToDefaults, subscribe as subscribeMaster, isMasterStoragePersistent,
  exportConfigToJson, importConfigFromJson, previewConfigImport, hasConfigBackup, restoreLastConfigBackup, importMasterFromExcel, previewMasterImport, onAccountChanged, getUnreadableConfig, getSystemCodes, updateSystemAccounts,
  addCoa, updateCoa, deleteCoa, batchDeleteCoa,
  addProgram, updateProgram, deleteProgram, batchDeletePrograms,
  addDonor, updateDonor, deleteDonor, batchDeleteDonors,
  addAlias, deleteAlias, batchDeleteAliases
} from "./store/master_store.js";
import { sanitizeInputText, sanitizeSlug, sanitizePhone, sanitizeCoaCode } from "./engine/sanitizer.js";
import { classifyBatch, CLASSIFICATION_LAYERS } from "./engine/classifier.js";
import { isOtherAccount } from "./engine/evidence.js";
import { fundStyles, moneyInByFund, largestPrograms, needsReview, REVIEW } from "./view/funds.js";
import { auditMaster, CRITICAL_ISSUES } from "./engine/config_audit.js";
import { learnFromCorrection, lookupLearned, clearLearned, getLearnedCount, remapLearnedAccount, forgetLearnedAccount } from "./store/learned_store.js";
import { testAIConnection, clearAiCache, resolveAiModel } from "./engine/ai_matcher.js";
import { parseBankStatement, exportOdooExcel, exportOdooCsv } from "./services/excel_adapter.js";
import {
  getRows, getRowCount, setRows, mergeRows, previewMergeRows, updateRow, bulkUpdateRows, bulkPatchRows, remapAccount, deleteRows, restoreRows, isSessionStoragePersistent,
  getFilteredSorted, getPagedRows, getStats, getFilter, setFilter, getSortState, setSort, getRowsByPeriod,
  getPage, setPage, MAX_SESSION_ROWS
} from "./store/session_store.js";
import { registerDicts, initLangToggle, onLangChange, t, getLang } from "./i18n/core.js";
import { APP_DICT } from "./i18n/app_dict.js";

// ─── Utils ────────────────────────────────────────────────────────────────────

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtRp(amount) {
  if (amount === undefined || amount === null) return 'Rp\u00A00';
  const num = Number(amount);
  const isNegative = num < 0;
  const absVal = Math.abs(num);
  const formatted = absVal.toLocaleString('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  return isNegative ? `-Rp\u00A0${formatted}` : `Rp\u00A0${formatted}`;
}

/** Account code in the institution's own notation; accepts a COA entry or a code. */
function codeText(coa, coaList = getMaster().coaList) {
  const entry = typeof coa === 'object' ? coa : coaList.find(c => c.code === Number(coa));
  return String(entry?.displayCode || entry?.code || coa || '');
}

// Renumbering or renaming an account must not leave loaded rows and learned corrections behind.
// When a number is handed to another fund, corrections for it are dropped and rows keep their old name,
// so the export asks before using them.
onAccountChanged(change => {
  if (change.reused) { forgetLearnedAccount(change.from); return; }
  remapLearnedAccount(change);
  try { remapAccount(change); }
  catch (error) { showToast(error.message, 'error'); }
});

function normPhone(raw) {
  let p = String(raw ?? '').replace(/\D/g, '');
  if (p.startsWith('0')) p = '62' + p.slice(1);
  else if (!p.startsWith('62') && p.length > 8) p = '62' + p;
  return p;
}

function safeStorageGet(key, fallback = null) {
  try { return localStorage.getItem(key) ?? fallback; }
  catch { return fallback; }
}

function safeStorageSet(key, value, { silent = false } = {}) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    if (!silent) showToast(t('sys.storage_unavailable'), 'error');
    return false;
  }
}

function showToast(msg, type = 'info') {
  const root = document.getElementById('toast-root');
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.textContent = msg;
  root.appendChild(t);
  setTimeout(() => { t.classList.add('fadeout'); setTimeout(() => t.remove(), 300); }, 3500);
}

const _modalReturnFocus = new WeakMap();

function getFocusable(container) {
  return [...container.querySelectorAll('button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.closest('.hidden'));
}

function openModal(id) {
  const m = document.getElementById(id);
  if (m) {
    _modalReturnFocus.set(m, document.activeElement);
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    const title = m.querySelector('.modal-head h2');
    if (title) {
      if (!title.id) title.id = `${id}-title`;
      m.setAttribute('aria-labelledby', title.id);
    }
    m.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    const focusTarget = getFocusable(m)[0] || m.querySelector('.modal-card');
    if (focusTarget) {
      if (!focusTarget.hasAttribute('tabindex') && focusTarget.classList.contains('modal-card')) focusTarget.tabIndex = -1;
      requestAnimationFrame(() => focusTarget.focus());
    }
  }
}

function closeModal(id) {
  const m = document.getElementById(id);
  if (m) {
    m.classList.add('hidden');
    if (!document.querySelector('.modal-overlay:not(.hidden)')) {
      document.body.style.overflow = '';
    }
    const returnTarget = _modalReturnFocus.get(m);
    if (returnTarget?.isConnected) returnTarget.focus();
    _modalReturnFocus.delete(m);
  }
}

document.addEventListener('click', e => {
  const btn = e.target.closest('[data-close]');
  if (btn) closeModal(btn.dataset.close);
  // Do not close modals on backdrop overlay click or scroll to prevent accidental loss of user input
});

document.querySelectorAll('.modal-close').forEach(button => {
  if (!button.getAttribute('aria-label')) button.setAttribute('aria-label', 'Tutup dialog');
});

document.addEventListener('keydown', event => {
  const modal = [...document.querySelectorAll('.modal-overlay:not(.hidden)')].at(-1);
  if (!modal) return;
  if (event.key === 'Escape' && modal.id !== 'modal-rescan-progress') {
    event.preventDefault();
    closeModal(modal.id);
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = getFocusable(modal);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

// ─── JS Tooltip ───────────────────────────────────────────────────────────────

const _ttEl = document.getElementById('js-tooltip');
document.addEventListener('mouseover', e => {
  if (!_ttEl) return;
  const el = e.target.closest('[data-tooltip]');
  if (!el) { _ttEl.style.display = 'none'; return; }
  const text = el.dataset.tooltip;
  if (!text || !text.trim()) { _ttEl.style.display = 'none'; return; }
  _ttEl.textContent = text;
  _ttEl.style.display = 'block';
});
document.addEventListener('mousemove', e => {
  if (!_ttEl || _ttEl.style.display === 'none') return;
  const gap = 12;
  let x = e.clientX + gap;
  let y = e.clientY - _ttEl.offsetHeight - gap;
  if (x + _ttEl.offsetWidth > window.innerWidth - 12) x = window.innerWidth - _ttEl.offsetWidth - 12;
  if (x < 12) x = 12;
  if (y < 12) y = e.clientY + gap + 10;
  _ttEl.style.left = x + 'px';
  _ttEl.style.top = y + 'px';
});
document.addEventListener('mouseout', e => {
  if (!_ttEl) return;
  if (!e.target.closest('[data-tooltip]')) _ttEl.style.display = 'none';
});

const PAGES = ['config', 'upload', 'dashboard'];
let _completedUpload = false;

// ─── Scroll & Position Persistence ───────────────────────────────────────────
let _isRestoringScroll = false;
window.addEventListener('scroll', () => {
  if (!_isRestoringScroll) {
    try { sessionStorage.setItem('ziswaf_scroll_y', String(window.scrollY)); } catch (e) {}
  }
}, { passive: true });

function preserveScroll(fn) {
  const currentY = window.scrollY;
  fn();
  requestAnimationFrame(() => {
    window.scrollTo({ top: currentY, behavior: 'instant' });
  });
}

function restoreSavedScroll() {
  try {
    const saved = sessionStorage.getItem('ziswaf_scroll_y');
    if (saved !== null) {
      const y = parseInt(saved, 10);
      if (!isNaN(y)) {
        _isRestoringScroll = true;
        window.scrollTo({ top: y, behavior: 'instant' });
        setTimeout(() => { _isRestoringScroll = false; }, 100);
      }
    }
  } catch (e) {}
}

function navigateTo(page, keepScroll = false) {
  PAGES.forEach(p => {
    document.getElementById(`page-${p}`)?.classList.toggle('hidden', p !== page);
    const step = document.getElementById(`step-${p}`);
    step?.classList.toggle('active', p === page);
    if (p === page) step?.setAttribute('aria-current', 'page'); else step?.removeAttribute('aria-current');
  });
  const earlyStyle = document.getElementById('early-page-style');
  if (earlyStyle) earlyStyle.remove();
  try { localStorage.setItem('ziswaf_active_page', page); } catch (e) {}
  const currentY = window.scrollY;
  if (!keepScroll) window.scrollTo({ top: 0, behavior: 'instant' });
  if (page === 'config') { renderConfigPage(); revealActiveSubtab(); }
  if (page === 'upload') renderUploadPage();
  if (page === 'dashboard') renderDashboard();
  if (keepScroll) {
    requestAnimationFrame(() => {
      window.scrollTo({ top: currentY, behavior: 'instant' });
    });
  }
}

document.getElementById('stepper').addEventListener('click', e => {
  const btn = e.target.closest('.step-btn');
  if (!btn) return;
  navigateTo(btn.dataset.page);
});

document.getElementById('btn-goto-upload').addEventListener('click', () => navigateTo('upload'));
document.getElementById('btn-goto-dashboard').addEventListener('click', () => openDashboard('ALL'));
document.getElementById('btn-review-now').addEventListener('click', () => openDashboard('UNAUTHORIZED'));
document.getElementById('btn-upload-another').addEventListener('click', () => {
  resetUploadUI();
});

// A file input inside a label is not reachable by keyboard; the label is.
document.querySelectorAll('label.btn').forEach(label => label.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); label.click(); }
}));

// ─── Tutorial buttons (per config tab) ─────────────────────────────────────────
document.querySelectorAll('[data-tutorial]').forEach((btn) => {
  btn.addEventListener('click', () => openTutorial(btn.getAttribute('data-tutorial')));
});

// ─── Theme ────────────────────────────────────────────────────────────────────

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.getElementById('theme-icon').className = theme === 'dark' ? 'fa-solid fa-moon' : 'fa-solid fa-sun';
  try { localStorage.setItem('ziswaf_theme', theme); } catch (e) {}
}

document.getElementById('btn-theme-toggle').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
});

try {
  const currentTheme = document.documentElement.getAttribute('data-theme') || safeStorageGet('ziswaf_theme', 'light');
  applyTheme(currentTheme);
} catch (e) {}

// ─── CONFIG PAGE ──────────────────────────────────────────────────────────────

const SUBTABS = ['coa', 'program', 'donor', 'alias', 'ai', 'backup'];

// On a phone the tab row scrolls sideways: bring the chosen tab fully into view.
function revealActiveSubtab() {
  const bar = document.getElementById('config-subtabs');
  const tabBox = bar.querySelector('.subtab.active').getBoundingClientRect(), barBox = bar.getBoundingClientRect();
  if (tabBox.right > barBox.right - 24) bar.scrollLeft += tabBox.right - barBox.right + 24;
  else if (tabBox.left < barBox.left + 24) bar.scrollLeft -= barBox.left + 24 - tabBox.left;
}

function switchSubtab(tab) {
  if (!SUBTABS.includes(tab)) tab = 'coa';
  document.querySelectorAll('.subtab').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
    b.setAttribute('aria-current', String(b.dataset.tab === tab));
  });
  document.querySelectorAll('.subtab-panel').forEach(p => p.classList.toggle('active', p.id === `panel-${tab}`));
  revealActiveSubtab();
  try { localStorage.setItem('ziswaf_active_subtab', tab); } catch (e) {}
}

document.getElementById('config-subtabs').addEventListener('click', e => {
  const btn = e.target.closest('.subtab');
  if (!btn) return;
  const currentY = window.scrollY;
  switchSubtab(btn.dataset.tab);
  requestAnimationFrame(() => {
    window.scrollTo({ top: currentY, behavior: 'instant' });
  });
});

function renderConfigPage() {
  const currentY = window.scrollY;
  const m = getMaster();
  const retain = (selection, validKeys) => {
    for (const key of selection) if (!validKeys.has(key)) selection.delete(key);
  };
  retain(_selectedCoa, new Set(m.coaList.map(item => String(item.code))));
  retain(_selectedPrograms, new Set(m.programs.map(item => item.id)));
  retain(_selectedDonors, new Set(m.donors.map(item => item.id)));
  retain(_selectedAliases, new Set((m.companyAliases || []).map(item => item.toLocaleLowerCase('id-ID'))));
  document.getElementById('count-coa').textContent = m.coaList.length;
  document.getElementById('count-program').textContent = m.programs.length;
  document.getElementById('count-donor').textContent = m.donors.length;
  document.getElementById('count-alias').textContent = (m.companyAliases || []).length;
  renderCoaTable(m);
  renderProgramTable(m);
  renderDonorTable(m);
  renderAliasList(m);
  renderAiSettings(m);
  renderSystemCoaSettings(m);
  const restoreBackupButton = document.getElementById('btn-restore-auto-backup');
  if (restoreBackupButton) restoreBackupButton.disabled = !hasConfigBackup();
  requestAnimationFrame(() => {
    window.scrollTo({ top: currentY, behavior: 'instant' });
  });
}

// ─── Master Data State & Selection ───────────────────────────────────────────
let _selectedCoa = new Set();
let _selectedPrograms = new Set();
let _selectedDonors = new Set();
let _selectedAliases = new Set();

function updateCoaSelectionUI() {
  const m = getMaster();
  const count = _selectedCoa.size;
  const statusEl = document.getElementById('coa-selection-status');
  const badgeEl = document.getElementById('coa-selected-badge');
  const selectAllCb = document.getElementById('coa-select-all');

  if (statusEl && badgeEl) {
    if (count > 0) {
      statusEl.classList.remove('hidden');
      badgeEl.textContent = t('coa.selected_badge', { count });
    } else {
      statusEl.classList.add('hidden');
    }
  }
  if (selectAllCb) {
    selectAllCb.checked = count > 0 && count === m.coaList.length;
    selectAllCb.indeterminate = count > 0 && count < m.coaList.length;
  }
}

function updateProgramSelectionUI() {
  const m = getMaster();
  const count = _selectedPrograms.size;
  const statusEl = document.getElementById('program-selection-status');
  const badgeEl = document.getElementById('program-selected-badge');
  const selectAllCb = document.getElementById('program-select-all');

  if (statusEl && badgeEl) {
    if (count > 0) {
      statusEl.classList.remove('hidden');
      badgeEl.textContent = t('prog.selected_badge', { count });
    } else {
      statusEl.classList.add('hidden');
    }
  }
  if (selectAllCb) {
    selectAllCb.checked = count > 0 && count === m.programs.length;
    selectAllCb.indeterminate = count > 0 && count < m.programs.length;
  }
}

function updateDonorSelectionUI() {
  const m = getMaster();
  const count = _selectedDonors.size;
  const statusEl = document.getElementById('donor-selection-status');
  const badgeEl = document.getElementById('donor-selected-badge');
  const selectAllCb = document.getElementById('donor-select-all');

  if (statusEl && badgeEl) {
    if (count > 0) {
      statusEl.classList.remove('hidden');
      badgeEl.textContent = t('donor.selected_badge', { count });
    } else {
      statusEl.classList.add('hidden');
    }
  }
  if (selectAllCb) {
    selectAllCb.checked = count > 0 && count === m.donors.length;
    selectAllCb.indeterminate = count > 0 && count < m.donors.length;
  }
}

function updateAliasSelectionUI() {
  const count = _selectedAliases.size;
  const statusEl = document.getElementById('alias-selection-status');
  const badgeEl = document.getElementById('alias-selected-badge');

  if (statusEl && badgeEl) {
    if (count > 0) {
      statusEl.classList.remove('hidden');
      badgeEl.textContent = t('alias.selected_badge', { count });
    } else {
      statusEl.classList.add('hidden');
    }
  }
}

// ─── COA ──────────────────────────────────────────────────────────────────────
function renderCoaTable(m) {
  const sys = getSystemCodes(m);
  const roles = new Map([[sys.unauth, 'syscoa.unauth_title'], [sys.umum, 'syscoa.umum_title'], [sys.expense, 'syscoa.expense_title']]);
  const funds = fundStyles(m.coaList);
  document.getElementById('tbody-coa').innerHTML = m.coaList.map((c, i) => {
    const role = roles.get(c.code);
    const selectionKey = String(c.code);
    const fund = funds.get(Number(c.code));
    const isChecked = _selectedCoa.has(selectionKey);
    return `<tr>
      <td><input type="checkbox" class="coa-row-checkbox" data-key="${esc(selectionKey)}" aria-label="${esc(t('common.select_all'))} ${esc(codeText(c))}" ${isChecked ? 'checked' : ''}></td>
      <td>${esc(codeText(c))}</td>
      <td>${esc(c.name)}${role ? ` <span class="tag">${esc(t(role))}</span>` : ''}</td>
      <td><span class="fund-label" title="${esc(fund.group || t('syscoa.expense_title'))}"><span class="fund-swatch ${c.code === sys.unauth ? 'fund-review' : fund.css}"></span>${esc(c.category || 'UMUM')}</span></td>
      <td class="row-actions">
        <button class="btn-icon-sm" data-action="edit-coa" data-idx="${i}" title="${esc(t('common.edit'))}" aria-label="${esc(t('common.edit'))} ${esc(c.name)}"><i class="fa-solid fa-pen"></i></button>
        <button class="btn-icon-sm text-danger" data-action="del-coa" data-idx="${i}" title="${esc(role ? t('coa.locked') : t('common.delete'))}" aria-label="${esc(t('common.delete'))} ${esc(c.name)}"${role ? ' disabled' : ''}><i class="fa-solid fa-trash"></i></button>
      </td>
    </tr>`;
  }).join('') || `<tr><td colspan="5" class="empty-state">${esc(t('coa.empty'))}</td></tr>`;

  updateCoaSelectionUI();
}

document.getElementById('coa-select-all')?.addEventListener('change', e => {
  const m = getMaster();
  if (e.target.checked) {
    m.coaList.forEach(c => _selectedCoa.add(String(c.code)));
  } else {
    _selectedCoa.clear();
  }
  document.querySelectorAll('.coa-row-checkbox').forEach(cb => {
    cb.checked = e.target.checked;
  });
  updateCoaSelectionUI();
});

document.getElementById('tbody-coa')?.addEventListener('change', e => {
  const cb = e.target.closest('.coa-row-checkbox');
  if (!cb) return;
  const key = cb.dataset.key;
  if (cb.checked) {
    _selectedCoa.add(key);
  } else {
    _selectedCoa.delete(key);
  }
  updateCoaSelectionUI();
});

document.getElementById('btn-batch-delete-coa')?.addEventListener('click', () => {
  if (_selectedCoa.size === 0) return;
  const count = _selectedCoa.size;
  if (!confirm(t('coa.confirm_batch_del', { count }))) return;
  try {
    const current = getMaster().coaList;
    const indices = current.map((item, index) => _selectedCoa.has(String(item.code)) ? index : -1).filter(index => index >= 0);
    const deleted = batchDeleteCoa(indices);
    _selectedCoa.clear();
    renderConfigPage();
    showToast(t('coa.toast_batch_del', { count: deleted }), 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('btn-add-coa').addEventListener('click', () => {
  document.getElementById('coa-edit-idx').value = '';
  document.getElementById('coa-code').value = '';
  document.getElementById('coa-name').value = '';
  document.getElementById('coa-category').value = '';
  document.getElementById('modal-coa-title').textContent = t('coa.modal_add');
  openModal('modal-coa');
});

document.getElementById('tbody-coa').addEventListener('click', e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const idx = parseInt(btn.dataset.idx);
  const m = getMaster();
  if (btn.dataset.action === 'edit-coa') {
    const c = m.coaList[idx];
    document.getElementById('coa-edit-idx').value = idx;
    document.getElementById('coa-code').value = codeText(c);
    document.getElementById('coa-name').value = c.name;
    document.getElementById('coa-category').value = c.category || '';
    document.getElementById('modal-coa-title').textContent = t('coa.modal_edit');
    openModal('modal-coa');
  } else if (btn.dataset.action === 'del-coa') {
    const c = m.coaList[idx];
    const sys = getSystemCodes(m);
    if ([sys.unauth, sys.umum, sys.expense].includes(c.code)) {
      showToast(t('coa.err_mapped', { code: c.code }), 'error');
      return;
    }
    if (confirm(t('coa.confirm_del', { code: c.code, name: c.name }))) {
      try {
        deleteCoa(idx);
        _selectedCoa.delete(String(c.code));
        renderConfigPage();
        showToast(t('coa.toast_del'), 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  }
});

document.getElementById('btn-save-coa').addEventListener('click', () => {
  const code = document.getElementById('coa-code').value.trim();
  const name = sanitizeInputText(document.getElementById('coa-name').value, 120);
  const category = sanitizeInputText(document.getElementById('coa-category').value, 50) || 'UMUM';
  if (!sanitizeCoaCode(code) || !name) { showToast(t('coa.err_required'), 'error'); return; }

  const idx = document.getElementById('coa-edit-idx').value;
  try {
    if (idx === '') {
      addCoa({ code, name, category });
    } else {
      const previous = getMaster().coaList[parseInt(idx, 10)];
      updateCoa(parseInt(idx, 10), { code, name, category });
      const m = getMaster();
      const users = m.programs.filter(p => p.coaCode === sanitizeCoaCode(code)).length + m.donors.filter(d => !d.defaultProgramId && d.defaultCoa === sanitizeCoaCode(code)).length;
      if (users && isOtherAccount(previous, { name, category })) showToast(t('coa.meaning_changed', { count: users }), 'error');
    }
    closeModal('modal-coa');
    renderConfigPage();
    showToast(t('coa.toast_saved'), 'success');
    warnAboutConfig();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ─── PROGRAM ──────────────────────────────────────────────────────────────────
function renderProgramTable(m) {
  document.getElementById('tbody-program').innerHTML = m.programs.map((p, i) => {
    const isChecked = _selectedPrograms.has(p.id);
    const hiddenCount = (p.hiddenKeywords || []).length;
    const hiddenBadge = hiddenCount > 0 ? ' <span class="tag" title="' + esc(t('prog.more_variants', { count: hiddenCount })) + '">+' + hiddenCount + '</span>' : '';
    return `<tr>
      <td><input type="checkbox" class="program-row-checkbox" data-key="${esc(p.id)}" aria-label="Pilih program ${esc(p.name)}" ${isChecked ? 'checked' : ''}></td>
      <td><code>${esc(p.id)}</code></td>
      <td>${esc(p.name)}</td>
      <td data-label="${esc(t('prog.col_coa'))}"><code>${esc(codeText(p.coaCode, m.coaList))}</code></td>
      <td data-label="${esc(t('prog.col_tail'))}"><code>${esc(p.tailCode || '-')}</code></td>
      <td class="text-xs text-muted">${esc((p.keywords || []).slice(0, 3).join(', '))}${hiddenBadge}</td>
      <td class="row-actions">
        <button class="btn-icon-sm" data-action="edit-prog" data-idx="${i}" title="${esc(t('common.edit'))}" aria-label="${esc(t('common.edit'))}"><i class="fa-solid fa-pen"></i></button>
        <button class="btn-icon-sm text-danger" data-action="del-prog" data-idx="${i}" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))}"><i class="fa-solid fa-trash"></i></button>
      </td>
    </tr>`;
  }).join('') || `<tr><td colspan="7" class="empty-state">${esc(t('prog.empty'))}</td></tr>`;

  updateProgramSelectionUI();
}

document.getElementById('program-select-all')?.addEventListener('change', e => {
  const m = getMaster();
  if (e.target.checked) {
    m.programs.forEach(p => _selectedPrograms.add(p.id));
  } else {
    _selectedPrograms.clear();
  }
  document.querySelectorAll('.program-row-checkbox').forEach(cb => {
    cb.checked = e.target.checked;
  });
  updateProgramSelectionUI();
});

document.getElementById('tbody-program')?.addEventListener('change', e => {
  const cb = e.target.closest('.program-row-checkbox');
  if (!cb) return;
  const key = cb.dataset.key;
  if (cb.checked) {
    _selectedPrograms.add(key);
  } else {
    _selectedPrograms.delete(key);
  }
  updateProgramSelectionUI();
});

document.getElementById('btn-batch-delete-program')?.addEventListener('click', () => {
  if (_selectedPrograms.size === 0) return;
  const count = _selectedPrograms.size;
  if (!confirm(t('prog.confirm_batch_del', { count }))) return;
  try {
    const current = getMaster().programs;
    const indices = current.map((item, index) => _selectedPrograms.has(item.id) ? index : -1).filter(index => index >= 0);
    const deleted = batchDeletePrograms(indices);
    _selectedPrograms.clear();
    renderConfigPage();
    showToast(t('prog.toast_batch_del', { count: deleted }), 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

function populateProgramCoaSelect(selectedCoa = '', selectedParentCoa = '') {
  const m = getMaster();
  const defaultCoa = selectedCoa || (m.coaList[0] ? m.coaList[0].code : '');
  setupGenericDropdown({
    wrapperId: 'wrapper-program-coa',
    triggerId: 'trigger-program-coa',
    menuId: 'menu-program-coa',
    listId: 'list-program-coa',
    searchId: 'search-program-coa',
    textId: 'text-program-coa',
    hiddenInputId: 'program-coa',
    currentValue: defaultCoa,
    placeholder: t('syscoa.select_ph'),
    emptyText: t('common.no_matching_coa'),
    getItems: () => m.coaList.map(c => ({ value: c.code, label: c.name, badge: codeText(c) }))
  });

  setupGenericDropdown({
    wrapperId: 'wrapper-program-parent-coa',
    triggerId: 'trigger-program-parent-coa',
    menuId: 'menu-program-parent-coa',
    listId: 'list-program-parent-coa',
    searchId: 'search-program-parent-coa',
    textId: 'text-program-parent-coa',
    hiddenInputId: 'program-parent-coa',
    currentValue: selectedParentCoa || '',
    placeholder: t('prog.parent_ph'),
    emptyText: t('common.no_matching_coa'),
    getItems: () => [
      { value: '', label: t('prog.parent_ph') },
      ...m.coaList.map(c => ({ value: c.code, label: c.name, badge: codeText(c) }))
    ]
  });
}

document.getElementById('btn-add-program').addEventListener('click', () => {
  document.getElementById('program-edit-idx').value = '';
  ['program-id','program-name','program-tail','program-keywords','program-desc'].forEach(id => document.getElementById(id).value = '');
  populateProgramCoaSelect('', '');
  document.getElementById('modal-program-title').textContent = t('prog.modal_add');
  openModal('modal-program');
});

document.getElementById('tbody-program').addEventListener('click', e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const idx = parseInt(btn.dataset.idx);
  const m = getMaster();
  if (btn.dataset.action === 'edit-prog') {
    const p = m.programs[idx];
    document.getElementById('program-edit-idx').value = idx;
    document.getElementById('program-id').value = p.id;
    document.getElementById('program-name').value = p.name;
    document.getElementById('program-tail').value = p.tailCode || '';
    document.getElementById('program-keywords').value = (p.keywords || []).join(';');
    document.getElementById('program-desc').value = p.description || '';
    populateProgramCoaSelect(p.coaCode, p.parentCoaCode || '');
    document.getElementById('modal-program-title').textContent = t('prog.modal_edit');
    openModal('modal-program');
  } else if (btn.dataset.action === 'del-prog') {
    if (confirm(t('prog.confirm_del', { name: m.programs[idx].name }))) {
      deleteProgram(idx);
      _selectedPrograms.delete(m.programs[idx].id);
      renderConfigPage();
      showToast(t('prog.toast_del'), 'success');
    }
  }
});

document.getElementById('btn-analyze-keywords')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-analyze-keywords');
  const master = getMaster();
  const settings = master.settings;
  if (settings.aiMode !== 'LOCAL_OLLAMA' && !settings.aiApiKey) {
    showToast(t('prog.kw_need_key'), 'error', 4500);
    const aiSubtab = document.querySelector('.subtab[data-tab="ai"]');
    if (aiSubtab) aiSubtab.click();
    return;
  }

  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> <span>${esc(t('upload.processing'))}</span>`;
  }
  showToast(t('prog.kw_analyzing'), 'info', 4000);

  try {
    const { generateKeywordSuggestions } = await import('./engine/keyword_generator.js');
    const suggestions = await generateKeywordSuggestions(master, settings);
    showToast(t('prog.kw_done'), 'success', 3000);
    showKeywordReviewModal(master, suggestions);
  } catch (err) {
    console.error('Error keyword analysis AI:', err);
    showToast(t('prog.kw_fail', { msg: err.message }), 'error', 6000);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
});

// Apply keyword suggestions button
let _keywordSuggestionsMemory = null;
document.getElementById('btn-apply-keyword-suggestions')?.addEventListener('click', async () => {
  const master = getMaster();
  let suggestions = _keywordSuggestionsMemory || {};
  if (!_keywordSuggestionsMemory) {
    try { suggestions = JSON.parse(safeStorageGet('ziswaf_keyword_suggestions', '{}')); }
    catch { suggestions = {}; }
  }
  if (!suggestions.variants || suggestions.variants.length === 0) {
    showToast(t('prog.kw_none'), 'error');
    return;
  }
  for (const v of suggestions.variants || []) {
    const prog = master.programs.find(p => p.id === v.program_id);
    if (!prog) continue;
    if (!prog.hiddenKeywords) prog.hiddenKeywords = [];
    for (const variant of v.variants || []) {
      if (!prog.hiddenKeywords.includes(variant) && !prog.keywords.includes(variant)) {
        prog.hiddenKeywords.push(variant);
      }
    }
  }
  updateMaster({ programs: master.programs });
  closeModal('modal-keyword-review');
  renderConfigPage();
  showToast(t('prog.kw_applied'), 'success');
});

document.getElementById('btn-save-program').addEventListener('click', () => {
  const id = sanitizeSlug(document.getElementById('program-id').value, 50);
  const name = sanitizeInputText(document.getElementById('program-name').value, 120);
  if (!id || !name) { showToast(t('prog.err_required'), 'error'); return; }
  const coaCode = sanitizeCoaCode(document.getElementById('program-coa').value) || 0;
  const tailCode = sanitizeInputText(document.getElementById('program-tail').value, 10);
  const keywords = document.getElementById('program-keywords').value.split(/[;,]/).map(k => sanitizeInputText(k, 50)).filter(Boolean);
  const parentCoaCode = sanitizeCoaCode(document.getElementById('program-parent-coa').value) || null;
  const description = sanitizeInputText(document.getElementById('program-desc').value, 500);
  const idx = document.getElementById('program-edit-idx').value;

  try {
    if (idx === '') {
      addProgram({ id, name, coaCode, tailCode, keywords, description, parentCoaCode, hiddenKeywords: [] });
    } else {
      updateProgram(parseInt(idx, 10), { id, name, coaCode, tailCode, keywords, description, parentCoaCode });
    }
    closeModal('modal-program');
    renderConfigPage();
    showToast(t('prog.toast_saved'), 'success');
    warnAboutConfig();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ─── DONATUR ──────────────────────────────────────────────────────────────────
function showKeywordReviewModal(master, suggestions) {
  const content = document.getElementById('keyword-review-content');
  _keywordSuggestionsMemory = suggestions || {};
  safeStorageSet('ziswaf_keyword_suggestions', JSON.stringify(_keywordSuggestionsMemory), { silent: true });
  
  let html = '';
  
  // Collisions
  if (suggestions.collisions && suggestions.collisions.length > 0) {
    html += '<div class="review-section">';
    html += '<div class="review-section-title">' + esc(t('review.collisions', { count: suggestions.collisions.length })) + '</div>';
    for (const c of suggestions.collisions) {
      html += '<div class="review-item">' +
        '<div class="d-flex align-items-center gap-2 mb-1 flex-wrap">' +
          '<code>' + esc(c.keyword) + '</code>' +
          '<span class="text-xs text-muted">' + esc(t('review.in_program')) + ' <b>' + esc((c.programs||[]).join(', ')) + '</b></span>' +
        '</div>' +
        '<div class="text-muted text-xs">' + esc(c.suggestion || '') + '</div>' +
      '</div>';
    }
    html += '</div>';
  }
  
  // Missing
  if (suggestions.missing && suggestions.missing.length > 0) {
    html += '<div class="review-section">';
    html += '<div class="review-section-title">' + esc(t('review.missing', { count: suggestions.missing.length })) + '</div>';
    for (const m of suggestions.missing) {
      const prog = master.programs.find(p => p.id === m.program_id);
      html += '<div class="review-item">' +
        '<div class="d-flex align-items-center gap-2 mb-1 flex-wrap">' +
          '<code>' + esc(m.suggested_keyword) + '</code>' +
          '<span class="text-xs text-muted">' + esc(t('review.for_program')) + ' <b>' + esc(prog ? prog.name : m.program_id) + '</b></span>' +
        '</div>' +
        '<div class="text-muted text-xs">' + esc(m.reason || '') + '</div>' +
      '</div>';
    }
    html += '</div>';
  }
  
  // Variants
  if (suggestions.variants && suggestions.variants.length > 0) {
    html += '<div class="review-section">';
    html += '<div class="review-section-title">' + esc(t('review.variants', { count: suggestions.variants.length })) + '</div>';
    for (const v of suggestions.variants) {
      const prog = master.programs.find(p => p.id === v.program_id);
      const variantTags = (v.variants||[]).map(x => '<span class="tag">' + esc(x) + '</span>').join('');
      html += '<div class="review-item">' +
        '<div class="mb-1">' +
          '<b>' + esc(prog ? prog.name : v.program_id) + '</b>: <code>' + esc(v.keyword) + '</code>' +
        '</div>' +
        '<div class="variant-badge-list">' +
          '<span class="variant-label">' + esc(t('review.variants_label')) + '</span>' +
          variantTags +
        '</div>' +
      '</div>';
    }
    html += '</div>';
  }
  
  // Hierarchy fixes
  if (suggestions.hierarchy_fixes && suggestions.hierarchy_fixes.length > 0) {
    html += '<div class="review-section">';
    html += '<div class="review-section-title">' + esc(t('review.hierarchy', { count: suggestions.hierarchy_fixes.length })) + '</div>';
    for (const h of suggestions.hierarchy_fixes) {
      html += '<div class="review-item">' +
        '<div class="mb-1">Program <b>' + esc(h.program_id) + '</b>: keyword <code>' + esc(h.keyword) + '</code> — <b>' + esc(h.action) + '</b></div>' +
        '<div class="text-muted text-xs">' + esc(h.reason || '') + '</div>' +
      '</div>';
    }
    html += '</div>';
  }
  
  if (!html) {
    html = '<div class="text-center py-4 text-muted">' +
      '<span class="fw-semibold">' + esc(t('review.none')) + '</span>' +
      '<p class="text-xs mt-1">' + esc(t('review.none_sub')) + '</p>' +
    '</div>';
  }
  
  content.innerHTML = html;
  openModal('modal-keyword-review');
}

// ─── DONATUR ──────────────────────────────────────────────────────────────────
function renderDonorTable(m) {
  document.getElementById('tbody-donor').innerHTML = m.donors.map((d, i) => {
    const prog = m.programs.find(p => p.id === d.defaultProgramId);
    const isChecked = _selectedDonors.has(d.id);
    return `<tr>
      <td><input type="checkbox" class="donor-row-checkbox" data-key="${esc(d.id)}" aria-label="Pilih donatur ${esc(d.name)}" ${isChecked ? 'checked' : ''}></td>
      <td>${esc(d.name)}</td>
      <td data-label="${esc(t('donor.col_phone'))}">${esc(d.phone || '-')}</td>
      <td class="text-xs" data-label="${esc(t('donor.col_prog'))}">${esc(prog ? prog.name : 'Umum')}</td>
      <td class="row-actions">
        <button class="btn-icon-sm" data-action="edit-donor" data-idx="${i}" title="${esc(t('common.edit'))}" aria-label="${esc(t('common.edit'))}"><i class="fa-solid fa-pen"></i></button>
        <button class="btn-icon-sm text-danger" data-action="del-donor" data-idx="${i}" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))}"><i class="fa-solid fa-trash"></i></button>
      </td>
    </tr>`;
  }).join('') || `<tr><td colspan="5" class="empty-state">${esc(t('donor.empty'))}</td></tr>`;

  updateDonorSelectionUI();
}

document.getElementById('donor-select-all')?.addEventListener('change', e => {
  const m = getMaster();
  if (e.target.checked) {
    m.donors.forEach(d => _selectedDonors.add(d.id));
  } else {
    _selectedDonors.clear();
  }
  document.querySelectorAll('.donor-row-checkbox').forEach(cb => {
    cb.checked = e.target.checked;
  });
  updateDonorSelectionUI();
});

document.getElementById('tbody-donor')?.addEventListener('change', e => {
  const cb = e.target.closest('.donor-row-checkbox');
  if (!cb) return;
  const key = cb.dataset.key;
  if (cb.checked) {
    _selectedDonors.add(key);
  } else {
    _selectedDonors.delete(key);
  }
  updateDonorSelectionUI();
});

document.getElementById('btn-batch-delete-donor')?.addEventListener('click', () => {
  if (_selectedDonors.size === 0) return;
  const count = _selectedDonors.size;
  if (!confirm(t('donor.confirm_batch_del', { count }))) return;
  try {
    const current = getMaster().donors;
    const indices = current.map((item, index) => _selectedDonors.has(item.id) ? index : -1).filter(index => index >= 0);
    const deleted = batchDeleteDonors(indices);
    _selectedDonors.clear();
    renderConfigPage();
    showToast(t('donor.toast_batch_del', { count: deleted }), 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

function populateDonorProgramSelect(selectedId = '') {
  const m = getMaster();
  setupGenericDropdown({
    wrapperId: 'wrapper-donor-program',
    triggerId: 'trigger-donor-program',
    menuId: 'menu-donor-program',
    listId: 'list-donor-program',
    searchId: 'search-donor-program',
    textId: 'text-donor-program',
    hiddenInputId: 'donor-program',
    currentValue: selectedId || '',
    placeholder: t('donor.prog_ph'),
    emptyText: t('common.no_matching_coa'),
    getItems: () => [
      { value: '', label: t('donor.prog_ph') },
      ...m.programs.map(p => ({
        value: p.id,
        label: p.name,
        badge: p.tailCode ? t('layer.CAMPAIGN_TAIL') + ' ' + p.tailCode : ''
      }))
    ]
  });
}

document.getElementById('btn-add-donor').addEventListener('click', () => {
  document.getElementById('donor-edit-idx').value = '';
  document.getElementById('donor-name').value = '';
  document.getElementById('donor-phone').value = '';
  populateDonorProgramSelect('');
  document.getElementById('modal-donor-title').textContent = t('donor.modal_add');
  openModal('modal-donor');
});

document.getElementById('tbody-donor').addEventListener('click', e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const idx = parseInt(btn.dataset.idx);
  const m = getMaster();
  if (btn.dataset.action === 'edit-donor') {
    const d = m.donors[idx];
    document.getElementById('donor-edit-idx').value = idx;
    document.getElementById('donor-name').value = d.name;
    document.getElementById('donor-phone').value = d.phone || '';
    populateDonorProgramSelect(d.defaultProgramId || '');
    document.getElementById('modal-donor-title').textContent = t('donor.modal_edit');
    openModal('modal-donor');
  } else if (btn.dataset.action === 'del-donor') {
    if (confirm(t('donor.confirm_del', { name: m.donors[idx].name }))) {
      deleteDonor(idx);
        _selectedDonors.delete(m.donors[idx].id);
      renderConfigPage();
      showToast(t('donor.toast_del'), 'success');
    }
  }
});

document.getElementById('btn-save-donor').addEventListener('click', () => {
  const name = sanitizeInputText(document.getElementById('donor-name').value, 100);
  if (!name) { showToast(t('donor.err_required'), 'error'); return; }
  const phone = sanitizePhone(document.getElementById('donor-phone').value, 25);
  const defaultProgramId = sanitizeSlug(document.getElementById('donor-program').value, 50);
  const idx = document.getElementById('donor-edit-idx').value;

  try {
    if (idx === '') {
      addDonor({ name, phone, defaultProgramId });
    } else {
      updateDonor(parseInt(idx, 10), { name, phone, defaultProgramId });
    }
    closeModal('modal-donor');
    renderConfigPage();
    showToast(t('donor.toast_saved'), 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ─── ALIAS ────────────────────────────────────────────────────────────────────
function renderAliasList(m) {
  const list = m.companyAliases || [];
  document.getElementById('alias-list').innerHTML = list.map((a, i) => {
    const selectionKey = a.toLocaleLowerCase('id-ID');
    const isChecked = _selectedAliases.has(selectionKey);
    return `
    <div class="alias-item">
      <input type="checkbox" class="alias-row-checkbox" data-key="${esc(selectionKey)}" aria-label="${esc(t('common.select_all'))} ${esc(a)}" ${isChecked ? 'checked' : ''}>
      <span>${esc(a)}</span>
      <button class="btn-icon-sm text-danger" data-action="del-alias" data-idx="${i}" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))} ${esc(a)}"><i class="fa-solid fa-xmark"></i></button>
    </div>`;
  }).join('') || `<div class="text-muted text-xs p-3">${esc(t('alias.empty'))}</div>`;

  updateAliasSelectionUI();
}

document.getElementById('alias-list')?.addEventListener('change', e => {
  const cb = e.target.closest('.alias-row-checkbox');
  if (!cb) return;
  const key = cb.dataset.key;
  if (cb.checked) {
    _selectedAliases.add(key);
  } else {
    _selectedAliases.delete(key);
  }
  updateAliasSelectionUI();
});

document.getElementById('btn-batch-delete-alias')?.addEventListener('click', () => {
  if (_selectedAliases.size === 0) return;
  const count = _selectedAliases.size;
  if (!confirm(t('alias.confirm_batch_del', { count }))) return;
  try {
    const current = getMaster().companyAliases || [];
    const indices = current.map((item, index) => _selectedAliases.has(item.toLocaleLowerCase('id-ID')) ? index : -1).filter(index => index >= 0);
    const deleted = batchDeleteAliases(indices);
    _selectedAliases.clear();
    renderConfigPage();
    showToast(t('alias.toast_batch_del', { count: deleted }), 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('btn-add-alias').addEventListener('click', () => {
  const val = prompt(t('alias.prompt'));
  if (!val) return;
  const clean = sanitizeInputText(val, 100);
  if (!clean) return;
  try {
    addAlias(clean);
    renderConfigPage();
    showToast(t('alias.toast_added', { name: clean }), 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('alias-list').addEventListener('click', e => {
  const btn = e.target.closest('[data-action="del-alias"]');
  if (!btn) return;
  const idx = parseInt(btn.dataset.idx);
  const aliasKey = (getMaster().companyAliases[idx] || '').toLocaleLowerCase('id-ID');
  try {
    deleteAlias(idx);
    _selectedAliases.delete(aliasKey);
    renderConfigPage();
    showToast(t('alias.toast_del'), 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ─── AI Settings ──────────────────────────────────────────────────────────────
function renderAiSettings(m) {
  const s = m.settings || {};
  const currentMode = s.aiMode || 'OFF';
  const summary = document.getElementById('ai-config-summary');
  if (summary) {
    const ready = currentMode === 'OFF' || currentMode === 'LOCAL_OLLAMA' || Boolean(s.aiApiKey);
    const model = resolveAiModel(s);
    const threshold = Number(s.confidenceThreshold ?? 0.8).toFixed(2);
    if (currentMode === 'OFF') {
      summary.innerHTML = t('ai.summary_off');
    } else if (ready) {
      summary.innerHTML = t('ai.summary_ready', { provider: esc(currentMode), model: esc(model), threshold });
    } else {
      summary.innerHTML = t('ai.summary_missing_key', { provider: esc(currentMode) });
    }
  }
  document.getElementById('ai-mode').value = currentMode;
  document.getElementById('ai-model-name').value = s.aiModelName || '';
  document.getElementById('ai-api-key').value = s.aiApiKey || '';
  document.getElementById('ollama-endpoint').value = s.ollamaEndpoint || 'http://localhost:11434/api/chat';
  document.getElementById('confidence-threshold').value = s.confidenceThreshold ?? 0.80;
  document.getElementById('org-name').value = s.orgName || '';

  setupGenericDropdown({
    wrapperId: 'wrapper-ai-mode',
    triggerId: 'trigger-ai-mode',
    menuId: 'menu-ai-mode',
    listId: 'list-ai-mode',
    textId: 'text-ai-mode',
    hiddenInputId: 'ai-mode',
    currentValue: currentMode,
    getItems: () => [
      { value: 'OFF', label: t('ai.off_label') },
      { value: 'GEMINI', label: 'GEMINI (Google AI)', badge: 'Google' },
      { value: 'OPENAI', label: 'OPENAI (GPT)', badge: 'OpenAI' },
      { value: 'LOCAL_OLLAMA', label: 'LOCAL OLLAMA', badge: 'Local' }
    ],
    onSelect: (mode) => {
      toggleAiFields(mode);
    }
  });

  toggleAiFields(currentMode);
}

function toggleAiFields(mode) {
  const isOff = mode === 'OFF';
  const isOllama = mode === 'LOCAL_OLLAMA';
  const modelEl = document.getElementById('ai-model-name');
  
  document.getElementById('group-ai-model').classList.toggle('hidden', isOff);
  document.getElementById('group-api-key').classList.toggle('hidden', isOff || isOllama);
  document.getElementById('group-ollama-endpoint').classList.toggle('hidden', !isOllama);

  if (modelEl) {
    if (mode === 'GEMINI') {
      modelEl.placeholder = 'gemini-3.5-flash-lite';
    } else if (mode === 'OPENAI') {
      modelEl.placeholder = 'gpt-5.6-luna';
    } else if (mode === 'LOCAL_OLLAMA') {
      modelEl.placeholder = 'qwen2.5:3b-instruct';
    }
  }
}

document.getElementById('ai-mode').addEventListener('change', e => toggleAiFields(e.target.value));

document.getElementById('btn-save-ai').addEventListener('click', () => {
  const aiMode = document.getElementById('ai-mode').value;
  const aiModelName = sanitizeInputText(document.getElementById('ai-model-name').value, 80);
  const aiApiKey = document.getElementById('ai-api-key').value.trim();
  const ollamaEndpoint = sanitizeInputText(document.getElementById('ollama-endpoint').value, 200);
  const confidenceThreshold = Math.min(1, Math.max(0.80, parseFloat(document.getElementById('confidence-threshold').value) || 0.80));
  const orgName = sanitizeInputText(document.getElementById('org-name').value, 120);
  updateMaster({ settings: { ...getMaster().settings, aiMode, aiModelName, aiApiKey, ollamaEndpoint, confidenceThreshold, orgName } });
  clearAiCache();
  showToast(t('ai.toast_saved'), 'success');
});

document.getElementById('btn-test-ai')?.addEventListener('click', async () => {
  const aiMode = document.getElementById('ai-mode').value;
  const aiModelName = document.getElementById('ai-model-name').value.trim();
  const aiApiKey = document.getElementById('ai-api-key').value.trim();
  const ollamaEndpoint = document.getElementById('ollama-endpoint').value.trim();
  
  if (aiMode === 'OFF') {
    showToast(t('ai.toast_pick_provider'), 'error');
    return;
  }

  const btn = document.getElementById('btn-test-ai');
  const originalHtml = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${esc(t('upload.processing'))}`;
  
  try {
    const res = await testAIConnection({ aiMode, aiModelName, aiApiKey, ollamaEndpoint });
    showToast(t('ai.toast_test_ok', {
      provider: res.provider,
      model: res.model,
      latency: res.latency,
      result: `${res.programId || 'OK'} (COA ${res.coa})`
    }), 'success', 5000);
  } catch (err) {
    showToast(t('ai.toast_test_fail', { msg: err.message }), 'error', 6000);
  } finally {
    btn.disabled = false;
    btn.innerHTML = originalHtml;
  }
});

// ─── System COA Settings (Scrollable Dropdown) ────────────────────────────────
// ─── Reusable Custom Dropdown Component ───────────────────────────────────────
function setupGenericDropdown(cfg) {
  const {
    wrapperId,
    triggerId,
    menuId,
    listId,
    searchId,
    textId,
    hiddenInputId,
    getItems,
    currentValue,
    placeholder = t('common.choose'),
    emptyText = t('common.no_match'),
    onSelect
  } = cfg;

  const wrapper = document.getElementById(wrapperId);
  const trigger = document.getElementById(triggerId);
  const menu = document.getElementById(menuId);
  const listEl = document.getElementById(listId);
  const searchInput = searchId ? document.getElementById(searchId) : null;
  const textEl = document.getElementById(textId);
  const hiddenInput = hiddenInputId ? document.getElementById(hiddenInputId) : null;

  if (!trigger || !listEl || !menu || !wrapper) return;

  const items = getItems ? getItems() : [];
  const val = currentValue !== undefined ? currentValue : (hiddenInput ? hiddenInput.value : '');

  if (hiddenInput && currentValue !== undefined) {
    hiddenInput.value = val;
  }

  const activeItem = items.find(it => String(it.value) === String(val));
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-controls', listId);
  trigger.setAttribute('aria-expanded', menu.classList.contains('hidden') ? 'false' : 'true');
  listEl.setAttribute('role', 'listbox');
  if (searchInput) searchInput.setAttribute('aria-label', 'Cari pilihan');
  if (textEl) {
    if (activeItem) {
      textEl.innerHTML = activeItem.badge
        ? `<span class="coa-dropdown-badge">${esc(activeItem.badge)}</span> ${esc(activeItem.label)}`
        : esc(activeItem.label);
    } else {
      textEl.innerHTML = `<span class="text-muted">${esc(placeholder)}</span>`;
    }
  }

  function renderList(query = '') {
    const q = query.toLowerCase().trim();
    const currentVal = hiddenInput ? hiddenInput.value : val;
    const filtered = items.filter(it => {
      if (!q) return true;
      const matchLabel = (it.label || '').toLowerCase().includes(q);
      const matchBadge = (it.badge != null ? String(it.badge) : '').toLowerCase().includes(q);
      const matchSub = (it.sublabel || '').toLowerCase().includes(q);
      return matchLabel || matchBadge || matchSub;
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="coa-dropdown-empty">${esc(emptyText)}</div>`;
      return;
    }

    listEl.innerHTML = filtered.map(it => {
      const isSelected = String(it.value) === String(currentVal);
      return `<div class="coa-dropdown-item ${isSelected ? 'selected' : ''}" role="option" tabindex="-1" aria-selected="${isSelected}" data-value="${esc(it.value)}">
        <span class="item-label">${esc(it.label)}</span>
        ${it.badge ? `<span class="coa-dropdown-badge">${esc(it.badge)}</span>` : ''}
      </div>`;
    }).join('');
  }

  wrapper._dropdownState = { items, val, renderList, trigger, menu, listEl, searchInput, textEl, hiddenInput, placeholder, onSelect };
  renderList();

  if (!trigger.dataset.bound) {
    trigger.dataset.bound = 'true';

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const state = wrapper._dropdownState;
      const { menu, listEl, searchInput } = state;
      const isOpen = !menu.classList.contains('hidden');
      document.querySelectorAll('.coa-dropdown-menu:not(.hidden)').forEach(m => m.classList.add('hidden'));
      document.querySelectorAll('.coa-dropdown-fixed-menu:not(.hidden)').forEach(m => m.classList.add('hidden'));
      document.querySelectorAll('.coa-dropdown-wrapper.open').forEach(w => w.classList.remove('open'));
      document.querySelectorAll('.sys-coa-item.has-dropdown-open').forEach(i => i.classList.remove('has-dropdown-open'));

      if (!isOpen) {
        menu.classList.remove('hidden');
        trigger.setAttribute('aria-expanded', 'true');
        wrapper.classList.add('open');
        const parentItem = wrapper.closest('.sys-coa-item');
        if (parentItem) parentItem.classList.add('has-dropdown-open');

        // Smart Dropup detection
        const trigRect = trigger.getBoundingClientRect();
        const spaceBelow = window.innerHeight - trigRect.bottom;
        const spaceAbove = trigRect.top;
        const estimatedHeight = 260;

        if (spaceBelow < estimatedHeight && spaceAbove > spaceBelow) {
          menu.classList.add('dropup');
          const maxListH = Math.min(220, Math.max(120, Math.floor(spaceAbove - 70)));
          listEl.style.maxHeight = maxListH + 'px';
        } else {
          menu.classList.remove('dropup');
          const maxListH = Math.min(220, Math.max(120, Math.floor(spaceBelow - 70)));
          listEl.style.maxHeight = maxListH + 'px';
        }

        state.renderList('');
        if (searchInput) {
          searchInput.value = '';
          setTimeout(() => searchInput.focus(), 50);
        } else {
          setTimeout(() => listEl.querySelector('[aria-selected="true"]')?.focus() || listEl.querySelector('[role="option"]')?.focus(), 0);
        }
      } else {
        menu.classList.add('hidden');
        wrapper.classList.remove('open');
        trigger.setAttribute('aria-expanded', 'false');
        menu.classList.remove('dropup');
        listEl.style.maxHeight = '';
      }
    });

    trigger.addEventListener('keydown', event => {
      if (['ArrowDown', 'Enter', ' '].includes(event.key) && wrapper._dropdownState.menu.classList.contains('hidden')) {
        event.preventDefault();
        trigger.click();
      }
    });

    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        wrapper._dropdownState.renderList(e.target.value);
      });
      searchInput.addEventListener('click', (e) => e.stopPropagation());
    }

    listEl.addEventListener('click', (e) => {
      const itemEl = e.target.closest('.coa-dropdown-item');
      if (!itemEl) return;
      const state = wrapper._dropdownState;
      const { items, hiddenInput, textEl, menu, placeholder, onSelect } = state;
      const selectedValue = itemEl.dataset.value;
      const selectedItem = items.find(it => String(it.value) === String(selectedValue));

      if (hiddenInput) {
        hiddenInput.value = selectedValue;
        hiddenInput.dispatchEvent(new Event('change', { bubbles: true }));
      }

      if (textEl) {
        if (selectedItem) {
          textEl.innerHTML = selectedItem.badge
            ? `<span class="coa-dropdown-badge">${esc(selectedItem.badge)}</span> ${esc(selectedItem.label)}`
            : esc(selectedItem.label);
        } else {
          textEl.innerHTML = `<span class="text-muted">${esc(placeholder)}</span>`;
        }
      }

      menu.classList.add('hidden');
      wrapper.classList.remove('open');
      trigger.setAttribute('aria-expanded', 'false');
      const parentItem = wrapper.closest('.sys-coa-item');
      if (parentItem) parentItem.classList.remove('has-dropdown-open');

      if (typeof onSelect === 'function') {
        onSelect(selectedValue, selectedItem);
      }
      trigger.focus();
    });

    listEl.addEventListener('keydown', event => {
      const options = [...listEl.querySelectorAll('[role="option"]')];
      if (!options.length) return;
      const current = Math.max(0, options.indexOf(document.activeElement));
      let next = current;
      if (event.key === 'ArrowDown') next = Math.min(options.length - 1, current + 1);
      else if (event.key === 'ArrowUp') next = Math.max(0, current - 1);
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = options.length - 1;
      else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        document.activeElement?.click();
        return;
      } else if (event.key === 'Escape') {
        event.preventDefault();
        wrapper._dropdownState.menu.classList.add('hidden');
        wrapper.classList.remove('open');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.focus();
        return;
      } else return;
      event.preventDefault();
      options[next].focus();
    });
  }
}

function initOrUpdateSysCoaDropdown(key, currentCode, defaultName, coaList) {
  const activeCoa = coaList.find(c => String(c.code) === String(currentCode));
  const activeName = activeCoa ? activeCoa.name : defaultName;
  const nameInput = document.getElementById(`sys-coa-${key}-name`);
  if (nameInput) nameInput.value = activeName || '';

  setupGenericDropdown({
    wrapperId: `wrapper-sys-coa-${key}`,
    triggerId: `trigger-sys-coa-${key}`,
    menuId: `menu-sys-coa-${key}`,
    listId: `list-sys-coa-${key}`,
    searchId: `search-sys-coa-${key}`,
    textId: `text-sys-coa-${key}`,
    hiddenInputId: `sys-coa-${key}-code`,
    currentValue: currentCode,
    placeholder: t('syscoa.select_ph'),
    emptyText: t('common.no_matching_coa'),
    getItems: () => coaList.map(c => ({ value: c.code, label: c.name, badge: codeText(c) })),
    onSelect: (code, item) => {
      if (nameInput && item) nameInput.value = item.label;
    }
  });
}

// Global click & Escape handler for all COA dropdowns
document.addEventListener('click', (e) => {
  if (!e.target.closest('.coa-dropdown-wrapper')) {
    document.querySelectorAll('.coa-dropdown-menu:not(.hidden)').forEach(m => {
      m.classList.add('hidden');
      m.closest('.coa-dropdown-wrapper')?.querySelector('.coa-dropdown-trigger')?.setAttribute('aria-expanded', 'false');
    });
    document.querySelectorAll('.coa-dropdown-wrapper.open').forEach(w => w.classList.remove('open'));
    document.querySelectorAll('.sys-coa-item.has-dropdown-open').forEach(i => i.classList.remove('has-dropdown-open'));
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.coa-dropdown-menu:not(.hidden)').forEach(m => {
      m.classList.add('hidden');
      m.closest('.coa-dropdown-wrapper')?.querySelector('.coa-dropdown-trigger')?.setAttribute('aria-expanded', 'false');
    });
    document.querySelectorAll('.coa-dropdown-wrapper.open').forEach(w => w.classList.remove('open'));
    document.querySelectorAll('.sys-coa-item.has-dropdown-open').forEach(i => i.classList.remove('has-dropdown-open'));
  }
});

function renderSystemCoaSettings(m) {
  const sys = getSystemCodes(m);
  initOrUpdateSysCoaDropdown('unauth', sys.unauth, sys.unauthName, m.coaList);
  initOrUpdateSysCoaDropdown('umum', sys.umum, sys.umumName, m.coaList);
  initOrUpdateSysCoaDropdown('expense', sys.expense, sys.expenseName, m.coaList);
}

function handleSaveSystemCoa() {
  const unauthCode = document.getElementById('sys-coa-unauth-code')?.value;
  const unauthName = document.getElementById('sys-coa-unauth-name')?.value;
  const umumCode = document.getElementById('sys-coa-umum-code')?.value;
  const umumName = document.getElementById('sys-coa-umum-name')?.value;
  const expenseCode = document.getElementById('sys-coa-expense-code')?.value;
  const expenseName = document.getElementById('sys-coa-expense-name')?.value;

  try {
    updateSystemAccounts({
      unauthCode,
      unauthName,
      umumCode,
      umumName,
      expenseCode,
      expenseName
    });
    renderConfigPage();
    showToast(t('sys.toast_saved'), 'success');
    warnAboutConfig();
  } catch (err) {
    showToast(t('sys.toast_fail', { msg: err.message }), 'error');
  }
}

document.getElementById('btn-save-sys-coa')?.addEventListener('click', handleSaveSystemCoa);

// ─── Backup / Restore & Unified Importer ──────────────────────────────────────
document.getElementById('btn-export-json').addEventListener('click', () => {
  const json = exportConfigToJson();
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = 'ziswaf-config.json'; a.click();
  URL.revokeObjectURL(url);
  showToast(t('backup.toast_exported'), 'success');
});

document.getElementById('btn-clear-learned')?.addEventListener('click', () => {
  const count = getLearnedCount();
  if (!count) { showToast(t('backup.learned_empty'), 'info'); return; }
  if (!confirm(t('backup.confirm_clear_learned', { count }))) return;
  clearLearned();
  showToast(t('backup.learned_cleared'), 'success');
});

document.getElementById('btn-restore-auto-backup')?.addEventListener('click', () => {
  if (!confirm(t('backup.confirm_restore'))) return;
  try {
    restoreLastConfigBackup();
    renderConfigPage();
    showToast(t('backup.toast_restored'), 'success');
    warnAboutConfig();
  } catch (error) {
    showToast(t('backup.toast_restore_fail', { msg: error.message }), 'error');
  }
});

// Template Download Handlers
['coa', 'program', 'donor'].forEach(entity => {
  document.getElementById(`btn-download-template-${entity}`)?.addEventListener('click', () => {
    const XLSX = globalThis.XLSX;
    if (!XLSX) { showToast('SheetJS belum dimuat', 'error'); return; }
    let data = [];
    let sheetName = 'Template';
    const systemCodes = getSystemCodes(getMaster());
    if (entity === 'coa') {
      sheetName = 'COA';
      data = [
        { 'NO AKUN': systemCodes.umum, 'NAMA AKUN': systemCodes.umumName, 'KATEGORI': 'INFAK / SEDEKAH' },
        { 'NO AKUN': 40202101, 'NAMA AKUN': 'Penerimaan Infak Program Pendidikan', 'KATEGORI': 'INFAK / SEDEKAH' },
        { 'NO AKUN': 40100102, 'NAMA AKUN': 'Penerimaan Zakat Fitrah', 'KATEGORI': 'ZAKAT' }
      ];
    } else if (entity === 'program') {
      sheetName = 'Program';
      data = [
        { 'ID': 'prog-001', 'NAMA PROGRAM': 'Sedekah Subuh', 'COA': 40202101, 'KODE EKOR': '101', 'PARENT COA': '', 'KEYWORDS': 'sedekah;subuh', 'DESKRIPSI': 'Program rutin sedekah subuh' },
        { 'ID': 'prog-002', 'NAMA PROGRAM': 'Zakat Fitrah', 'COA': 40100102, 'KODE EKOR': '999', 'PARENT COA': '', 'KEYWORDS': 'zakat;fitrah', 'DESKRIPSI': 'Zakat fitrah Ramadan' }
      ];
    } else if (entity === 'donor') {
      sheetName = 'Donatur';
      data = [
        { 'NAMA': 'Ahmad Hidayat', 'NO HP': '08123456789', 'PROGRAM DEFAULT': 'prog-001' },
        { 'NAMA': 'Siti Nurhaliza', 'NO HP': '08129876543', 'PROGRAM DEFAULT': '' }
      ];
    }
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    XLSX.writeFile(wb, `template-${entity}.xlsx`);
    showToast(`Template ${entity.toUpperCase()} diunduh`, 'success');
  });
});

let _pendingMasterImport = null;

function initiateMasterImport(type, payload, fileName, targetEntity = null) {
  _pendingMasterImport = { type, payload, fileName, targetEntity };
  const promptEl = document.getElementById('master-import-prompt-text');
  if (promptEl) {
    const targetLabel = targetEntity === 'coa' ? 'Master COA' : targetEntity === 'program' ? 'Master Program' : targetEntity === 'donor' ? 'Master Donatur' : 'Master Data';
    let previewText = '';
    // A mode the file cannot be used for is switched off, with the reason shown.
    const attempt = preview => { try { return { value: preview() }; } catch (error) { return { error: error.message }; } };
    const setMode = (mode, enabled) => { document.getElementById(`btn-master-import-${mode}`).disabled = !enabled; };
    const refused = (label, message) => `${label}: <span class="text-rose">${esc(message)}</span><br>`;
    setMode('merge', true);
    setMode('replace', true);
    if (type === 'excel') {
      const line = (label, mode) => {
        const { value, error } = attempt(() => previewMasterImport(payload, mode, targetEntity));
        setMode(mode, !error);
        if (error) return refused(label, error);
        const notes = [...value.warnings, ...(value.errors.length ? [`${value.errors.length} baris dilewati: ${value.errors.slice(0, 3).join(' ')}`] : [])];
        return `${label}: ${value.coaCount} COA, ${value.programCount} program, ${value.donorCount} donatur.${notes.map(note => `<br><span class="text-rose">${esc(note)}</span>`).join('')}<br>`;
      };
      previewText = `<br><br><b>Pratinjau tervalidasi:</b><br>${line('Timpa', 'replace')}${line('Gabung', 'merge')}`
        + `<small>Backup konfigurasi aktif dibuat otomatis sebelum impor.</small>`;
    }
    if (type === 'json') {
      const replaceAttempt = attempt(() => previewConfigImport(payload, 'replace'));
      const mergeAttempt = attempt(() => previewConfigImport(payload, 'merge'));
      setMode('replace', !replaceAttempt.error);
      setMode('merge', !mergeAttempt.error);
      const [replacePreview, mergePreview] = [replaceAttempt.value, mergeAttempt.value];
      const formatChanges = preview => {
        const totals = Object.values(preview.changes).reduce((sum, item) => ({
          added: sum.added + item.added,
          updated: sum.updated + item.updated,
          removed: sum.removed + item.removed
        }), { added: 0, updated: 0, removed: 0 });
        return `+${totals.added} baru, ~${totals.updated} berubah, −${totals.removed} dihapus`;
      };
      previewText = `<br><br><b>Pratinjau tervalidasi:</b><br>`
        + (replacePreview ? `Timpa: ${replacePreview.coaCount} COA, ${replacePreview.programCount} program, ${replacePreview.donorCount} donatur <span class="text-muted">(${formatChanges(replacePreview)})</span>.<br>` : refused('Timpa', replaceAttempt.error))
        + (mergePreview ? `Gabung: ${mergePreview.coaCount} COA, ${mergePreview.programCount} program, ${mergePreview.donorCount} donatur <span class="text-muted">(${formatChanges(mergePreview)})</span>.${mergePreview.warnings.map(note => `<br><span class="text-rose">${esc(note)}</span>`).join('')}<br>` : refused('Gabung', mergeAttempt.error))
        + `<small>Backup konfigurasi aktif dibuat otomatis sebelum commit. Kredensial AI di dalam JSON ikut diimpor dan dipulihkan.</small>`;
    }
    promptEl.innerHTML = `Berkas <b>${esc(fileName)}</b> siap diimpor ke <b>${targetLabel}</b>.${previewText}<br><br>Pilih metode impor:`;
  }
  openModal('modal-master-import-mode');
}

document.getElementById('btn-master-import-merge')?.addEventListener('click', () => {
  executePendingMasterImport('merge');
});

document.getElementById('btn-master-import-replace')?.addEventListener('click', () => {
  executePendingMasterImport('replace');
});

function executePendingMasterImport(mode) {
  if (!_pendingMasterImport) return;
  const { type, payload, fileName, targetEntity } = _pendingMasterImport;
  closeModal('modal-master-import-mode');
  _pendingMasterImport = null;

  try {
    if (type === 'json') {
      const { warnings } = importConfigFromJson(payload, mode);
      renderConfigPage();
      reportImport(`Config JSON berhasil ${mode === 'replace' ? 'ditimpa' : 'digabungkan'}.`, warnings);
    } else if (type === 'excel') {
      const res = importMasterFromExcel(payload, mode, targetEntity);
      renderConfigPage();
      reportImport(res.message, res.warnings, res.errors.length > 0);
    }
  } catch (err) {
    showToast(t('common.import_failed', { msg: err.message }), 'error');
  }
}

// ─── CONFIGURATION CHECK ─────────────────────────────────────────────────────
/** Problems first, then the harmless remarks, one line each. */
function openConfigCheck(notes, issues) {
  const row = (title, detail, critical) => `<li class="mb-3"><b class="${critical ? 'text-rose' : ''}">${esc(title)}</b><br><span class="text-muted text-xs">${esc(detail)}</span></li>`;
  const sorted = [...issues].sort((a, b) => CRITICAL_ISSUES.has(b.type) - CRITICAL_ISSUES.has(a.type));
  const critical = issues.filter(issue => CRITICAL_ISSUES.has(issue.type)).length;
  document.getElementById('config-check-body').innerHTML = notes.map(note => `<p>${esc(note)}</p>`).join('')
    + `<p class="fw-semibold">${esc(issues.length ? t('audit.summary', { critical, other: issues.length - critical }) : t('audit.clean'))}</p>`
    + `<ul class="issue-list">${sorted.map(issue => row(`${t(`audit.${issue.type}`)}: ${issue.item}${issue.value && issue.value !== issue.item ? ` (${issue.value})` : ''}`, issue.detail, CRITICAL_ISSUES.has(issue.type))).join('')}</ul>`;
  openModal('modal-config-check');
}

const criticalIssues = () => auditMaster(getMaster(), { keywords: false }).filter(issue => CRITICAL_ISSUES.has(issue.type));

function warnAboutConfig() {
  const issues = criticalIssues();
  if (issues.length) showToast(t('audit.toast', { count: issues.length }), 'error');
}

/** A plain success is a toast; anything the user has to act on stays on screen. */
function reportImport(message, warnings = [], keepOpen = false) {
  const issues = criticalIssues();
  if (!warnings.length && !issues.length && !keepOpen) showToast(message, 'success');
  else openConfigCheck([message, ...warnings], issues);
}

document.getElementById('btn-check-config')?.addEventListener('click', () => openConfigCheck([], auditMaster(getMaster())));

const unreadableButton = document.getElementById('btn-download-unreadable');
if (unreadableButton && getUnreadableConfig()) {
  document.getElementById('unreadable-config').classList.remove('hidden');
  unreadableButton.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([getUnreadableConfig()], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = 'ziswaf-config-unreadable.json'; a.click();
    URL.revokeObjectURL(url);
  });
  showToast(t('backup.unreadable_lbl'), 'error');
}

function handleMasterFileSelect(file, targetEntity = null) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const wb = globalThis.XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
      initiateMasterImport('excel', wb, file.name, targetEntity);
    } catch (err) {
      showToast(t('common.read_failed', { msg: err.message }), 'error');
    }
  };
  reader.readAsArrayBuffer(file);
}

['coa', 'program', 'donor'].forEach(entity => {
  document.getElementById(`input-import-${entity}`)?.addEventListener('change', e => {
    if (e.target.files[0]) handleMasterFileSelect(e.target.files[0], entity);
    e.target.value = '';
  });
});

document.getElementById('input-import-json')?.addEventListener('change', async e => {
  if (!e.target.files.length) return;
  const file = e.target.files[0];
  try {
    const text = await file.text();
    JSON.parse(text); // validate basic json
    initiateMasterImport('json', text, file.name);
  } catch (err) {
    showToast(t('common.read_failed', { msg: err.message }), 'error');
  }
  e.target.value = '';
});

document.getElementById('btn-reset-defaults').addEventListener('click', () => {
  if (!confirm(t('backup.confirm_reset'))) return;
  resetToDefaults();
  renderConfigPage();
  showToast(t('backup.toast_reset'), 'success');
});

// ─── UPLOAD PAGE ──────────────────────────────────────────────────────────────

let _pendingFile = null;
let _pendingParsedRows = null;
let _uploadResult = null; // wording key and numbers of the last finished upload

function setupDropzone() {
  const dz = document.getElementById('dropzone');
  const fi = document.getElementById('file-input');
  document.getElementById('btn-browse').addEventListener('click', e => { e.stopPropagation(); fi.click(); });
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('dragover'); if (e.dataTransfer.files[0]) handleFileSelected(e.dataTransfer.files[0]); });
  fi.addEventListener('change', e => { if (e.target.files[0]) handleFileSelected(e.target.files[0]); e.target.value = ''; });
}

async function handleFileSelected(file) {
  if (getRowCount() > 0) {
    try {
      const parsed = await parseBankStatement(new Uint8Array(await file.arrayBuffer()), file.name);
      if (!parsed?.length) throw new Error(t('upload.no_data'));
      if (parsed.length > MAX_SESSION_ROWS) throw new Error(t('upload.too_many_rows', { max: MAX_SESSION_ROWS.toLocaleString(), count: parsed.length }));
      const preview = previewMergeRows(parsed);
      _pendingFile = file;
      _pendingParsedRows = parsed;
      const promptEl = document.getElementById('rm-prompt-text');
      if (promptEl) promptEl.innerHTML = t('modal.rm_prompt', { count: getRowCount() });
      document.getElementById('rm-file-name').textContent = file.name;
      document.getElementById('rm-incoming-count').textContent = preview.incoming.toLocaleString();
      document.getElementById('rm-new-count').textContent = preview.added.toLocaleString();
      document.getElementById('rm-duplicate-count').textContent = preview.duplicates.toLocaleString();
      document.getElementById('rm-projected-count').textContent = preview.projectedTotal.toLocaleString();
      openModal('modal-replace-merge');
    } catch (error) {
      _pendingFile = null;
      _pendingParsedRows = null;
      showToast(error.message, 'error');
    }
  } else {
    processFile(file, false);
  }
}

document.getElementById('btn-replace-file').addEventListener('click', () => {
  closeModal('modal-replace-merge');
  if (_pendingFile) processFile(_pendingFile, false, _pendingParsedRows);
  _pendingFile = null;
  _pendingParsedRows = null;
});
document.getElementById('btn-merge-file').addEventListener('click', () => {
  closeModal('modal-replace-merge');
  if (_pendingFile) processFile(_pendingFile, true, _pendingParsedRows);
  _pendingFile = null;
  _pendingParsedRows = null;
});

function getLayerLabel(layer) {
  const key = `layer.${layer}`;
  const val = t(key);
  return val === key ? (layer || '-') : val;
}

// Remember a manual single-row COA pick so the same label is reused next time (see learned_store.js).
// Parking a row in Unauthorized/Beban is not a classification lesson, so it is not learned.
function learnFromRowCorrection(rowId, newCoa, master) {
  const sys = getSystemCodes(master);
  if (newCoa === sys.unauth || newCoa === sys.expense) return;
  const row = getRows().find(r => r.id === rowId);
  if (row) learnFromCorrection(row.cleanedLabel || row.rawLabel, null, newCoa, master.coaList.find(c => c.code === newCoa));
}

function openTutorial(key) {
  const titleKey = `tut.${key}_title`;
  const htmlKey = `tut.${key}_html`;
  const title = t(titleKey);
  const html = t(htmlKey);
  if (title === titleKey || html === htmlKey) return;
  const currentSystemCodes = getSystemCodes(getMaster());
  const currentHtml = html
    .replaceAll('{{expense}}', String(currentSystemCodes.expense))
    .replaceAll('{{umum}}', String(currentSystemCodes.umum))
    .replaceAll('{{unauth}}', String(currentSystemCodes.unauth));
  document.getElementById('tutorial-title').textContent = title;
  document.getElementById('tutorial-body').innerHTML = currentHtml;
  openModal('modal-tutorial');
}

async function processFile(file, merge, preparedRows = null) {
  const dz = document.getElementById('dropzone');
  const ps = document.getElementById('progress-section');
  const pd = document.getElementById('upload-done');

  dz.classList.add('hidden');
  ps.classList.remove('hidden');
  pd.classList.add('hidden');
  document.getElementById('upload-expects').classList.add('hidden');

  const fill = document.getElementById('progress-fill');
  const label = document.getElementById('progress-label');
  const pct = document.getElementById('progress-pct');
  const progressBar = document.getElementById('upload-progress-bar');

  try {
    const parsed = preparedRows ? [...preparedRows] : await parseBankStatement(new Uint8Array(await file.arrayBuffer()), file.name);
    if (!parsed?.length) { showToast(t('upload.no_data'), 'error'); resetUploadUI(); return; }

    if (parsed.length > MAX_SESSION_ROWS) {
      showToast(t('upload.too_many_rows', { max: MAX_SESSION_ROWS.toLocaleString(), count: parsed.length }), 'error');
      resetUploadUI(); return;
    }

    parsed.sort((a, b) => b.rawAmount - a.rawAmount);
    const master = getMaster();

    const classified = await classifyBatch(parsed, master, (current, total, _item, counts) => {
      const p = Math.round((current / total) * 100);
      fill.style.width = p + '%';
      pct.textContent = p + '%';
      label.textContent = t('rescan.progress', { done: current, total });
      progressBar?.setAttribute('aria-valuenow', String(p));
      if (counts) {
        Object.keys(counts).forEach(k => {
          const el = document.getElementById(`lc-${k}`);
          if (el) el.textContent = counts[k];
        });
      }
    }, { lookupLearned });

    // Update final layer counters for both progress & done screen
    const finalCounts = Object.fromEntries(CLASSIFICATION_LAYERS.map(layer => [layer, 0]));
    classified.forEach(row => {
      if (row?.matchedLayer && finalCounts[row.matchedLayer] !== undefined) {
        finalCounts[row.matchedLayer]++;
      }
    });
    Object.keys(finalCounts).forEach(k => {
      const el1 = document.getElementById(`lc-${k}`);
      const el2 = document.getElementById(`done-lc-${k}`);
      if (el1) el1.textContent = finalCounts[k];
      if (el2) {
        el2.textContent = finalCounts[k];
        el2.parentElement.hidden = finalCounts[k] === 0;
      }
    });

    let added = classified.length;
    let skipped = 0;
    if (merge) {
      added = mergeRows(classified);
      skipped = classified.length - added;
    } else {
      setRows(classified);
    }
    _selectedIds.clear();
    _isGlobalSelected = false;
    _undoSnapshot = null;

    ps.classList.add('hidden');
    pd.classList.remove('hidden');
    _uploadResult = merge ? ['upload.toast_done_merge', { added, total: getRowCount() }] : ['upload.toast_done_replace', { count: classified.length }];
    renderUploadPage();

  } catch (err) {
    showToast(err.message, 'error');
    resetUploadUI();
  }
}

/** Drawn again on every visit and language change, because rows can be reviewed in between. */
function renderUploadPage() {
  const master = getMaster();
  document.getElementById('upload-ai-note').classList.toggle('hidden', !['GEMINI', 'OPENAI'].includes(master.settings.aiMode));
  if (!_uploadResult) return;
  if (!getRowCount()) { resetUploadUI(); return; }
  const { unauth } = getSystemCodes(master);
  const open = getRows().filter(row => needsReview(row, unauth)).length;
  document.getElementById('done-text').textContent = t(..._uploadResult);
  document.getElementById('done-review').textContent = open ? reviewText('review_title', open) : t('dash.review_none');
  const btnReview = document.getElementById('btn-review-now');
  btnReview.textContent = reviewText('review_btn', open);
  btnReview.classList.toggle('hidden', !open);
  document.getElementById('btn-goto-dashboard').classList.toggle('btn-primary', !open);
}

function resetUploadUI() {
  _uploadResult = null;
  document.getElementById('upload-expects').classList.remove('hidden');
  document.getElementById('dropzone').classList.remove('hidden');
  document.getElementById('progress-section').classList.add('hidden');
  document.getElementById('upload-done').classList.add('hidden');
  document.getElementById('progress-fill').style.width = '0%';
  document.getElementById('upload-progress-bar')?.setAttribute('aria-valuenow', '0');
}

// ─── DASHBOARD ────────────────────────────────────────────────────────────────

let _periodFilter = 'ALL';
let _dateFrom = null, _dateTo = null;

function setupReportPeriodDropdown(currentVal = 'ALL') {
  _periodFilter = currentVal;
  setupGenericDropdown({
    wrapperId: 'wrapper-report-period',
    triggerId: 'trigger-report-period',
    menuId: 'menu-report-period',
    listId: 'list-report-period',
    textId: 'text-report-period',
    hiddenInputId: 'report-period-select',
    currentValue: currentVal,
    getItems: () => [
      { value: 'ALL', label: t('filter.all_time') },
      { value: 'THIS_MONTH', label: t('filter.this_month') },
      { value: 'LAST_MONTH', label: t('filter.last_month') },
      { value: 'THIS_YEAR', label: getLang() === 'id' ? 'Tahun Ini' : 'This Year' },
      { value: 'CUSTOM', label: t('filter.custom') }
    ],
    onSelect: (val) => {
      _periodFilter = val;
      const customRow = document.getElementById('custom-date-row');
      if (customRow) customRow.classList.toggle('hidden', _periodFilter !== 'CUSTOM');
      _selectedIds.clear();
      _isGlobalSelected = false;
      if (_periodFilter !== 'CUSTOM') {
        _dateFrom = null;
        _dateTo = null;
        setFilter({ periodFilter: _periodFilter, dateFrom: null, dateTo: null });
      }
    }
  });
}

function setupReportCategoryDropdown(currentVal = 'ALL') {
  setupGenericDropdown({
    wrapperId: 'wrapper-report-category',
    triggerId: 'trigger-report-category',
    menuId: 'menu-report-category',
    listId: 'list-report-category',
    searchId: 'search-report-category',
    textId: 'text-report-category',
    hiddenInputId: 'report-category-select',
    currentValue: currentVal,
    placeholder: t('filter.all_cat'),
    emptyText: t('common.none'),
    getItems: () => {
      const sys = getSystemCodes(getMaster());
      return [
      { value: 'ALL', label: t('filter.all_cat') },
      { value: 'UNAUTHORIZED', label: t('layer.UNAUTHORIZED_FALLBACK'), badge: String(sys.unauth) },
      { value: 'KEYWORD', label: t('layer.KEYWORD') },
      { value: 'DONATUR_TETAP', label: t('layer.DONATUR_TETAP') },
      { value: 'CAMPAIGN_TAIL', label: t('layer.CAMPAIGN_TAIL') },
      { value: 'EXPENSE', label: t('layer.EXPENSE'), badge: String(sys.expense) },
      { value: 'ORG_ALIAS', label: t('layer.ORG_ALIAS') },
      { value: 'DONASI_UMUM', label: t('layer.DONASI_UMUM') },
      { value: 'LEARNED', label: t('layer.LEARNED') },
      { value: 'AI_SEMANTIC', label: t('layer.AI_SEMANTIC') },
      { value: 'MANUAL_OVERRIDE', label: t('layer.MANUAL_OVERRIDE') }
    ];
    },
    onSelect: (val) => {
      _selectedIds.clear();
      _isGlobalSelected = false;
      preserveScroll(() => {
        setFilter({ filterCategory: val });
      });
    }
  });
}

function setupSearchScopeControl(initialScope = 'ALL') {
  const wrapper = document.getElementById('wrapper-search-scope');
  const trigger = document.getElementById('trigger-search-scope');
  const menu = document.getElementById('menu-search-scope');
  const labelEl = document.getElementById('label-search-scope');
  const hiddenInput = document.getElementById('report-search-scope');
  const searchInput = document.getElementById('report-search-input');
  const clearBtn = document.getElementById('btn-clear-search');
  const countEl = document.getElementById('search-result-count');
  if (!trigger || !menu || !hiddenInput) return;

  const SCOPE_CONFIG = {
    ALL: { label: t('filter.scope_all_short'), placeholder: t('filter.search_ph'), isFiltered: false, title: t('filter.scope_all') },
    COA: { label: t('filter.scope_coa'), placeholder: t('filter.scope_coa') + '...', isFiltered: true, title: t('filter.scope_coa') },
    COA_NAME: { label: t('filter.scope_coa_name'), placeholder: t('filter.scope_coa_name') + '...', isFiltered: true, title: t('filter.scope_coa_name') },
    LABEL: { label: t('filter.scope_label'), placeholder: t('filter.scope_label') + '...', isFiltered: true, title: t('filter.scope_label') }
  };

  function updateScopeUI(scope) {
    const cfg = SCOPE_CONFIG[scope] || SCOPE_CONFIG.ALL;
    hiddenInput.value = scope;
    if (labelEl) labelEl.textContent = cfg.label;
    if (searchInput) searchInput.placeholder = cfg.placeholder;
    trigger.title = cfg.title;
    trigger.classList.toggle('is-filtered', cfg.isFiltered);

    menu.querySelectorAll('.search-scope-item').forEach(item => {
      item.classList.toggle('selected', item.dataset.scope === scope);
    });
  }

  updateScopeUI(initialScope);

  if (!trigger.dataset.bound) {
    trigger.dataset.bound = 'true';

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = !menu.classList.contains('hidden');
      document.querySelectorAll('.coa-dropdown-menu:not(.hidden)').forEach(m => m.classList.add('hidden'));
      document.querySelectorAll('.coa-dropdown-wrapper.open').forEach(w => w.classList.remove('open'));
      if (!isOpen) {
        menu.classList.remove('hidden');
        wrapper.classList.add('open');
      } else {
        menu.classList.add('hidden');
        wrapper.classList.remove('open');
      }
    });

    menu.addEventListener('click', (e) => {
      const item = e.target.closest('.search-scope-item');
      if (!item) return;
      const scope = item.dataset.scope || 'ALL';
      updateScopeUI(scope);
      menu.classList.add('hidden');
      wrapper.classList.remove('open');

      _selectedIds.clear();
      _isGlobalSelected = false;
      preserveScroll(() => {
        setFilter({ searchScope: scope });
        if (searchInput && searchInput.value) {
          const { total } = getPagedRows();
          if (countEl) {
            countEl.textContent = t('filter.results', { count: total });
            countEl.classList.remove('hidden');
          }
        }
      });
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#wrapper-search-scope')) {
        menu.classList.add('hidden');
        wrapper.classList.remove('open');
      }
    });
  }

  // Clear button & counter management
  if (searchInput) {
    function updateSearchUI() {
      const val = searchInput.value.trim();
      if (clearBtn) clearBtn.classList.toggle('hidden', !val);
      if (countEl) {
        if (val) {
          const { total } = getPagedRows();
          countEl.textContent = t('filter.results', { count: total });
          countEl.classList.remove('hidden');
        } else {
          countEl.textContent = '';
          countEl.classList.add('hidden');
        }
      }
    }

    if (!searchInput.dataset.boundUnified) {
      searchInput.dataset.boundUnified = 'true';

      if (clearBtn) {
        clearBtn.addEventListener('click', () => {
          searchInput.value = '';
          updateSearchUI();
          _selectedIds.clear();
          _isGlobalSelected = false;
          preserveScroll(() => {
            setFilter({ searchTerm: '' });
          });
          searchInput.focus();
        });
      }
    }
  }
}

document.getElementById('btn-apply-date').addEventListener('click', () => {
  _dateFrom = document.getElementById('date-from').value;
  _dateTo = document.getElementById('date-to').value;
  _selectedIds.clear();
  _isGlobalSelected = false;
  setFilter({ periodFilter: 'CUSTOM', dateFrom: _dateFrom, dateTo: _dateTo });
});

// ─── SEARCH DEBOUNCE ──────────────────────────────────────────────────────────

let _searchDebounce = null;
document.getElementById('report-search-input').addEventListener('input', e => {
  const val = e.target.value;
  const clearBtn = document.getElementById('btn-clear-search');
  if (clearBtn) clearBtn.classList.toggle('hidden', !val);

  if (_searchDebounce) clearTimeout(_searchDebounce);
  _searchDebounce = setTimeout(() => {
    _selectedIds.clear();
    _isGlobalSelected = false;
    preserveScroll(() => {
      setFilter({ searchTerm: val });
      const { total } = getPagedRows();
      const countEl = document.getElementById('search-result-count');
      if (countEl) {
        if (val) {
          countEl.textContent = t('filter.results', { count: total });
          countEl.classList.remove('hidden');
        } else {
          countEl.textContent = '';
          countEl.classList.add('hidden');
        }
      }
    });
  }, 250);
});

/** The same count reads differently for one row. */
const reviewText = (key, count) => t(`dash.${key}${count === 1 ? '_one' : ''}`, { count: count.toLocaleString('id-ID') });

/** The counts on the review button ignore the search, so the search is cleared with it. */
function setReviewFilter(category, patch = {}) {
  document.getElementById('report-search-input').value = '';
  document.getElementById('search-result-count').classList.add('hidden');
  document.getElementById('btn-clear-search').classList.add('hidden');
  setupReportCategoryDropdown(category);
  _selectedIds.clear();
  _isGlobalSelected = false;
  setFilter({ filterCategory: category, searchTerm: '', ...patch });
}

/** Opens the dashboard on every row, or only on those to review, without filters left from before. */
function openDashboard(category) {
  setupReportPeriodDropdown('ALL');
  document.getElementById('custom-date-row').classList.add('hidden');
  setReviewFilter(category, { periodFilter: 'ALL', dateFrom: null, dateTo: null });
  navigateTo('dashboard');
}

document.getElementById('btn-review-toggle').addEventListener('click', e => {
  if (e.currentTarget.dataset.next === 'EXPORT') {
    document.getElementById('btn-export-xlsx').click();
    return;
  }
  setReviewFilter(e.currentTarget.dataset.next);
  requestAnimationFrame(() => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById('transactions-card').scrollIntoView({ block: 'start', behavior: calm ? 'instant' : 'smooth' });
  });
});

function renderDashboard() {
  const currentY = window.scrollY;
  const allRows = getRows();

  const emptyState = document.getElementById('dashboard-empty-state');
  const dashContent = document.getElementById('dashboard-content');
  if (allRows.length === 0) {
    if (emptyState) emptyState.classList.remove('hidden');
    if (dashContent) dashContent.classList.add('hidden');
    return;
  }
  if (emptyState) emptyState.classList.add('hidden');
  if (dashContent) dashContent.classList.remove('hidden');

  const periodRows = getRowsByPeriod();

  const inflow = periodRows.filter(r => !r.isExpense && r.rawAmount > 0).reduce((s, r) => s + r.rawAmount, 0);
  const expense = periodRows.filter(r => r.isExpense || r.rawAmount < 0).reduce((s, r) => s + Math.abs(r.rawAmount), 0);
  const net = inflow - expense;
  const master = getMaster();
  const sys = getSystemCodes(master);
  const open = periodRows.filter(r => needsReview(r, sys.unauth)).length;
  const total = periodRows.length;

  document.getElementById('stat-inflow').textContent = fmtRp(inflow);
  document.getElementById('stat-expense').textContent = fmtRp(expense);
  document.getElementById('stat-net').textContent = fmtRp(net);

  const isReviewing = getFilter().filterCategory === 'UNAUTHORIZED';
  document.getElementById('review-title').textContent = !total ? t('dash.period_empty') : open ? reviewText('review_title', open) : t('dash.review_none');
  document.getElementById('review-subtitle').textContent = t(!total ? 'dash.period_empty_sub' : open ? 'dash.review_sub' : 'dash.review_none_sub',
    { done: (total - open).toLocaleString('id-ID'), total: total.toLocaleString('id-ID') });
  const toggle = document.getElementById('btn-review-toggle');
  toggle.dataset.next = isReviewing ? 'ALL' : open ? 'UNAUTHORIZED' : 'EXPORT';
  toggle.textContent = isReviewing ? t('dash.show_all') : open ? reviewText('review_btn', open) : t('filter.export_xlsx');
  toggle.classList.toggle('btn-primary', !isReviewing);
  toggle.classList.toggle('hidden', !total);
  document.getElementById('btn-rescan-unauthorized').classList.toggle('hidden', !isReviewing || !open);

  renderSummary(periodRows, master, sys);
  renderTable();
  requestAnimationFrame(() => {
    window.scrollTo({ top: currentY, behavior: 'instant' });
  });
}

// ─── MONEY SUMMARY ────────────────────────────────────────────────────────────

function renderSummary(rows, master, sys) {
  const funds = moneyInByFund(rows, master.coaList, sys.unauth);
  const total = funds.reduce((sum, fund) => sum + fund.total, 0);
  const name = fund => fund.group === REVIEW ? t('layer.UNAUTHORIZED_FALLBACK') : fund.group;
  const share = fund => `${(fund.total / total * 100).toLocaleString(getLang() === 'id' ? 'id-ID' : 'en-US', { maximumFractionDigits: 1 })}%`;
  const describe = fund => `${name(fund)}: ${fmtRp(fund.total)} (${share(fund)})`;
  const empty = `<li class="text-muted">${esc(t('chart.no_data'))}</li>`;

  const band = document.getElementById('fund-band');
  band.classList.toggle('hidden', !funds.length);
  band.setAttribute('aria-label', funds.map(describe).join('; '));
  band.innerHTML = funds.map(fund => `<span class="${fund.css}" style="flex-grow:${fund.total}" data-tooltip="${esc(describe(fund))}"></span>`).join('');
  document.getElementById('fund-list').innerHTML = funds.map(fund => `<li>
      <span class="fund-swatch ${fund.css}"></span><span>${esc(name(fund))}</span><span>${fmtRp(fund.total)}</span><span class="share">${share(fund)}</span>
    </li>`).join('') || empty;

  const programs = largestPrograms(rows, master.programs, master.coaList, sys.unauth);
  document.getElementById('program-list').innerHTML = programs.map(program => `<li>
      <div class="program-line"><span title="${esc(program.name)}">${esc(program.name)}</span><span>${fmtRp(program.total)}</span></div>
      <div class="program-bar ${program.css}" style="width:${(program.total / programs[0].total * 100).toFixed(1)}%"></div>
    </li>`).join('') || empty;
}

// ─── TABLE ────────────────────────────────────────────────────────────────────

let _selectedIds = new Set();
let _isGlobalSelected = false;
let _tableMode = safeStorageGet('ziswaf_demo_table_mode', 'compact');

function applyTableMode() {
  const table = document.getElementById('transactions-table');
  const textEl = document.getElementById('toggle-mode-text');
  if (!table) return;
  if (_tableMode === 'compact') {
    table.classList.add('table-compact-mode');
    table.classList.remove('table-detail-mode');
    if (textEl) textEl.textContent = t('table.mode_compact');
  } else {
    table.classList.remove('table-compact-mode');
    table.classList.add('table-detail-mode');
    if (textEl) textEl.textContent = t('table.mode_detail');
  }
}

document.getElementById('btn-toggle-table-mode')?.addEventListener('click', () => {
  _tableMode = _tableMode === 'compact' ? 'detailed' : 'compact';
  safeStorageSet('ziswaf_demo_table_mode', _tableMode);
  applyTableMode();
  renderTable();
});

function renderTable() {
  const { rows, total, totalPages, page, start, end } = getPagedRows();
  const master = getMaster();
  const { sortKey, sortDir } = getSortState();

  updateSortIcons(sortKey, sortDir);

  const tbody = document.getElementById('transactions-tbody');
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">${esc(total === 0 && getRowCount() === 0 ? t('table.empty') : t('table.empty_filtered'))}</td></tr>`;
  } else {
    const sys = getSystemCodes(master);
    const funds = fundStyles(master.coaList);
    tbody.innerHTML = rows.map((row, i) => {
      const prog = master.programs.find(p => p.id === row.assignedProgramId);
      const isReview = needsReview(row, sys.unauth);
      const isOut = row.isExpense || row.rawAmount < 0;
      const accountName = row.assignedCoaName || master.coaList.find(c => c.code === row.assignedCoa)?.name || '';
      const rawText = (row.rawLabel || row.cleanedLabel || '-').trim();
      const reason = row.reasoning || '-';
      const aiEvidence = ['ai', 'ai_rejected'].includes(row.evidence?.type) ? row.evidence.value : null;
      const rationaleTooltip = t('table.tooltip_layer', {
        layer: getLayerLabel(row.matchedLayer),
        conf: row.confidence != null ? (row.confidence * 100).toFixed(0) + '%' : '-',
        reason,
        details: aiEvidence ? `\nProvider AI: ${aiEvidence.provider || '-'}\nModel AI: ${aiEvidence.model || '-'}\nStatus AI: ${aiEvidence.status || '-'}` : ''
      });
      const swatch = isReview ? 'fund-review' : funds.get(Number(row.assignedCoa))?.css || 'fund-other';
      const confidence = row.matchedLayer === 'AI_SEMANTIC' && row.confidence != null ? ` ${(row.confidence * 100).toFixed(0)}%` : '';
      const layer = isReview ? t('layer.UNAUTHORIZED_FALLBACK') : getLayerLabel(row.matchedLayer) + confidence;

      return `<tr class="${_selectedIds.has(row.id) ? 'row-selected' : ''}">
          <td><input type="checkbox" class="row-checkbox" data-id="${esc(row.id)}" aria-label="${esc(rawText)}" ${_selectedIds.has(row.id) ? 'checked' : ''}></td>
          <td class="num text-muted">${start + i}</td>
          <td class="nowrap">${esc(row.transactionDate || '-')}</td>
          <td>${esc(rawText)}</td>
          <td class="num ${isOut ? 'cell-out' : ''}">${fmtRp(isOut ? -Math.abs(row.rawAmount) : row.rawAmount)}</td>
          <td data-tooltip="${esc(`${codeText(row.assignedCoa, master.coaList)} ${accountName}${prog ? `\nProgram: ${prog.name}` : ''}`)}">
            <button type="button" class="coa-table-btn" data-id="${esc(row.id)}" data-coa="${row.assignedCoa}" aria-label="${esc(t('table.change_account'))}: ${esc(accountName)}">
              <span class="fund-swatch ${swatch}"></span>
              ${isReview ? `<span class="coa-table-name">${esc(t('syscoa.select_ph'))}</span>` : `<span class="coa-dropdown-badge">${esc(codeText(row.assignedCoa, master.coaList))}</span>
              <span class="coa-table-name">${esc(accountName)}</span>`}
              <i class="fa-solid fa-chevron-down coa-chevron"></i>
            </button>
            ${prog ? `<div class="cell-program">${esc(prog.name)}</div>` : ''}
          </td>
          <td data-tooltip="${esc(rationaleTooltip)}">
            <div class="${isReview ? 'cell-review' : 'cell-layer'}">${esc(layer)}</div>
            <div class="cell-reason">${esc(reason)}</div>
          </td>
        </tr>`;
    }).join('');
  }

  renderPagination(page, totalPages, total, start, end);
  initAllStickyScrollbars();
  document.getElementById('reporting-top-pagination-info').textContent =
    total ? t('table.page_info', { start, end, total: total.toLocaleString() }) : '';

  const allPageSelected = rows.length > 0 && rows.every(r => _selectedIds.has(r.id));
  document.getElementById('report-select-all').checked = allPageSelected;

  document.querySelectorAll('.row-checkbox').forEach(cb => cb.addEventListener('change', onRowCheckbox));

  applyTableMode();
  updateSelectionBanner();
  updateGlobalSelectionBanner();
}

function updateSortIcons(key, dir) {
  ['date','amount','label','coa'].forEach(k => {
    const el = document.getElementById(`sort-icon-${k}`);
    if (!el) return;
    el.closest('th').setAttribute('aria-sort', k !== key ? 'none' : dir === 'asc' ? 'ascending' : 'descending');
    if (k === key) {
      el.className = `fa-solid ${dir === 'asc' ? 'fa-sort-up' : 'fa-sort-down'} sort-icon active`;
    } else {
      el.className = 'fa-solid fa-sort sort-icon';
    }
  });
}

document.getElementById('transactions-table').addEventListener('click', e => {
  const th = e.target.closest('.th-sort')?.closest('th');
  if (th) {
    preserveScroll(() => {
      setSort(th.dataset.sort);
      renderTable();
    });
  }
});

function updateGlobalSelectionBanner() {
  const banner = document.getElementById('global-selection-banner');
  if (!banner) return;
  const { rows } = getPagedRows();
  const filtered = getFilteredSorted();
  const totalCount = filtered.length;
  const allPageSelected = rows.length > 0 && rows.every(r => _selectedIds.has(r.id));

  if (allPageSelected && totalCount > rows.length) {
    banner.classList.remove('hidden');
    
    const isChecked = _isGlobalSelected ? 'checked' : '';
    const countFormatted = totalCount.toLocaleString('id-ID');

    banner.innerHTML = `
      <div class="d-flex align-items-center gap-2">
        <input type="checkbox" id="cb-global-select-scope" class="global-scope-checkbox" ${isChecked}>
        <label for="cb-global-select-scope" class="global-scope-label">
          ${esc(t(_isGlobalSelected ? 'bulk.all_selected' : 'bulk.select_all_filtered', { count: countFormatted }))}
        </label>
      </div>
    `;

    const cbGlobal = banner.querySelector('#cb-global-select-scope');
    if (cbGlobal) {
      cbGlobal.addEventListener('change', e => {
        _isGlobalSelected = e.target.checked;
        const currentFiltered = getFilteredSorted();
        _selectedIds.clear();
        if (_isGlobalSelected) {
          currentFiltered.forEach(r => _selectedIds.add(r.id));
        } else {
          rows.forEach(r => _selectedIds.add(r.id));
        }
        updateSelectionBanner();
        updateGlobalSelectionBanner();
        renderTable();
      });
    }
  } else {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    if (!allPageSelected && _selectedIds.size === 0) {
      _isGlobalSelected = false;
    }
  }
}

document.getElementById('report-select-all').addEventListener('change', e => {
  const { rows } = getPagedRows();
  if (e.target.checked) {
    rows.forEach(r => _selectedIds.add(r.id));
  } else {
    rows.forEach(r => _selectedIds.delete(r.id));
    _isGlobalSelected = false;
  }
  updateSelectionBanner();
  updateGlobalSelectionBanner();
  renderTable();
});

function onRowCheckbox(e) {
  const id = e.target.dataset.id;
  e.target.checked ? _selectedIds.add(id) : _selectedIds.delete(id);
  _isGlobalSelected = false;
  e.target.closest('tr').classList.toggle('row-selected', e.target.checked);
  const { rows } = getPagedRows();
  document.getElementById('report-select-all').checked = rows.length > 0 && rows.every(r => _selectedIds.has(r.id));
  updateSelectionBanner();
  updateGlobalSelectionBanner();
}

let _activeTableCoaBtn = null;

function initGlobalCoaPicker() {
  const picker = document.getElementById('global-coa-picker');
  const searchInput = document.getElementById('search-global-coa-picker');
  const listEl = document.getElementById('list-global-coa-picker');
  if (!picker || !listEl) return;

  function renderList(query = '') {
    const m = getMaster();
    const q = query.trim().toLowerCase();
    const filtered = m.coaList.filter(c => {
      if (!q) return true;
      return String(c.code).includes(q) || codeText(c).includes(q) || (c.name || '').toLowerCase().includes(q);
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="coa-dropdown-empty">${esc(t('common.no_matching_coa'))}</div>`;
      return;
    }

    const currentCoa = _activeTableCoaBtn?.dataset.coa;
    const funds = fundStyles(m.coaList);
    listEl.innerHTML = filtered.map(c => {
      const isSelected = String(c.code) === String(currentCoa);
      return `<div class="coa-dropdown-item ${isSelected ? 'selected' : ''}" data-code="${c.code}">
        <span class="fund-swatch ${funds.get(Number(c.code)).css}"></span>
        <span class="item-label">${esc(c.name)}</span>
        <span class="coa-dropdown-badge">${esc(codeText(c))}</span>
      </div>`;
    }).join('');
  }

  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      renderList(e.target.value);
    });
    searchInput.addEventListener('click', (e) => e.stopPropagation());
  }

  listEl.addEventListener('click', (e) => {
    const item = e.target.closest('.coa-dropdown-item');
    if (!item || !_activeTableCoaBtn) return;
    const newCoa = parseInt(item.dataset.code, 10);
    const rowId = _activeTableCoaBtn.dataset.id;
    const master = getMaster();
    const coaEntry = master.coaList.find(c => c.code === newCoa);

    preserveScroll(() => {
      learnFromRowCorrection(rowId, newCoa, master);
      updateRow(rowId, {
        assignedCoa: newCoa,
        assignedCoaName: coaEntry?.name || String(newCoa),
        newName: coaEntry?.name || String(newCoa),
        assignedProgramId: null,
        matchedLayer: 'MANUAL_OVERRIDE',
        isOverridden: true,
        confidence: 1.0,
        reasoning: 'Override manual',
        isExpense: newCoa === getSystemCodes(master).expense
      });
      renderDashboard();
    });

    picker.classList.add('hidden');
    _activeTableCoaBtn = null;
  });

  // Global button click delegation
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.coa-table-btn');
    if (btn) {
      e.stopPropagation();
      document.querySelectorAll('.coa-dropdown-menu:not(.hidden)').forEach(m => m.classList.add('hidden'));
      document.querySelectorAll('.coa-dropdown-wrapper.open').forEach(w => w.classList.remove('open'));
      document.querySelectorAll('.sys-coa-item.has-dropdown-open').forEach(i => i.classList.remove('has-dropdown-open'));

      if (_activeTableCoaBtn === btn && !picker.classList.contains('hidden')) {
        picker.classList.add('hidden');
        _activeTableCoaBtn = null;
        return;
      }

      _activeTableCoaBtn = btn;
      const rect = btn.getBoundingClientRect();
      picker.classList.remove('hidden');

      const pickerHeight = 270;
      const pickerWidth = Math.min(Math.max(380, rect.width), window.innerWidth - 20);
      let top = rect.bottom + 4;
      let left = rect.left;

      if (left + pickerWidth > window.innerWidth - 10) {
        left = window.innerWidth - pickerWidth - 10;
      }
      if (left < 10) left = 10;

      if (top + pickerHeight > window.innerHeight && rect.top > pickerHeight) {
        top = rect.top - pickerHeight - 4;
      }

      picker.style.top = `${top}px`;
      picker.style.left = `${left}px`;
      picker.style.width = `${pickerWidth}px`;

      if (searchInput) {
        searchInput.value = '';
        setTimeout(() => searchInput.focus(), 50);
      }
      renderList('');
      return;
    }

    if (!e.target.closest('#global-coa-picker')) {
      picker.classList.add('hidden');
      _activeTableCoaBtn = null;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !picker.classList.contains('hidden')) {
      picker.classList.add('hidden');
      _activeTableCoaBtn = null;
    }
  });
}

function onCoaChange(e) {
  const id = e.target.dataset.id;
  const newCoa = parseInt(e.target.value);
  const master = getMaster();
  const coaEntry = master.coaList.find(c => c.code === newCoa);
  preserveScroll(() => {
    learnFromRowCorrection(id, newCoa, master);
    updateRow(id, {
      assignedCoa: newCoa,
      assignedCoaName: coaEntry?.name || String(newCoa),
      newName: coaEntry?.name || String(newCoa),
      assignedProgramId: null,
      matchedLayer: 'MANUAL_OVERRIDE',
      isOverridden: true,
      confidence: 1.0,
      reasoning: 'Override manual',
      isExpense: newCoa === getSystemCodes(master).expense
    });
    renderDashboard();
  });
}

function updateSelectionBanner() {
  const banner = document.getElementById('selection-banner');
  const badge = document.getElementById('selected-count-badge');
  const btnBulkGeneral = document.getElementById('btn-bulk-general');
  const btnBulkRescan = document.getElementById('btn-bulk-rescan');
  const activeFiltered = getFilteredSorted();
  const activeFilteredIdSet = new Set(activeFiltered.map(r => r.id));
  const validCount = _isGlobalSelected
    ? activeFiltered.length
    : [..._selectedIds].filter(id => activeFilteredIdSet.has(id)).length;

  if (validCount > 0) {
    banner.classList.remove('hidden');
    badge.textContent = t('bulk.selected_count', { count: validCount.toLocaleString() });

    // Tombol "Infak Umum" & "Rescan 5-Layer" hanya muncul saat memfilter UNAUTHORIZED
    const filter = getFilter();
    const isUnauthorized = filter.filterCategory === 'UNAUTHORIZED';
    if (btnBulkGeneral) {
      btnBulkGeneral.classList.toggle('hidden', !isUnauthorized);
    }
    if (btnBulkRescan) {
      btnBulkRescan.classList.toggle('hidden', !isUnauthorized);
    }
  } else {
    banner.classList.add('hidden');
  }
}

// ─── BULK ACTIONS ─────────────────────────────────────────────────────────────

let _undoSnapshot = null;
let _undoTimer = null;

function showUndoToast(msg) {
  if (_undoTimer) clearTimeout(_undoTimer);
  const root = document.getElementById('toast-root');
  const old = document.getElementById('toast-undo');
  if (old) old.remove();
  const toast = document.createElement('div');
  toast.className = 'toast toast-info toast-undo';
  toast.id = 'toast-undo';
  toast.innerHTML = `${msg} <button class="btn-undo-inline" id="btn-undo-bulk">${esc(t('bulk.undo'))}</button>`;
  root.appendChild(toast);
  document.getElementById('btn-undo-bulk').addEventListener('click', () => {
    if (_undoSnapshot) {
      if (_undoSnapshot.isDelete) {
        restoreRows(_undoSnapshot.deletedRows);
      } else {
        const patchMap = new Map(_undoSnapshot.patches.map(p => [p.id, p]));
        bulkPatchRows(patchMap);
      }
    }
    if (_undoTimer) clearTimeout(_undoTimer);
    toast.remove();
    renderDashboard();
    showToast(t('bulk.undone'), 'info');
    _undoSnapshot = null;
  });
  _undoTimer = setTimeout(() => { toast.classList.add('fadeout'); setTimeout(() => toast.remove(), 300); _undoSnapshot = null; }, 8000);
}

async function execute5LayerRescan(targetIds = null) {
  const master = getMaster();
  const sys = getSystemCodes(master);
  const activeFiltered = getFilteredSorted();

  // Guardrail: Rescan must ONLY target transactions that are currently Unauthorized
  // and must NEVER touch manually overridden transactions (isOverridden: true)
  const isEligibleUnauthorized = (r) => {
    if (r.isOverridden || r.matchedLayer === 'MANUAL_OVERRIDE') return false;
    return Number(r.assignedCoa) === Number(sys.unauth) || r.matchedLayer === 'UNAUTHORIZED_FALLBACK';
  };

  let targetRows = [];
  if (targetIds && targetIds.length > 0) {
    targetRows = getRows().filter(r => targetIds.includes(r.id) && isEligibleUnauthorized(r));
  } else {
    // Scan all currently filtered rows that are eligible Unauthorized
    targetRows = activeFiltered.filter(isEligibleUnauthorized);
  }

  if (!targetRows.length) {
    showToast(t('rescan.only_unauth'), 'info');
    return;
  }

  const btnToolbar = document.getElementById('btn-rescan-unauthorized');
  const btnBulk = document.getElementById('btn-bulk-rescan');
  const origToolbarHtml = btnToolbar ? btnToolbar.innerHTML : '';
  const origBulkHtml = btnBulk ? btnBulk.innerHTML : '';

  if (btnToolbar) {
    btnToolbar.disabled = true;
    btnToolbar.innerHTML = t('upload.processing');
  }
  if (btnBulk) {
    btnBulk.disabled = true;
    btnBulk.innerHTML = t('upload.processing');
  }

  // Show Live Rescan Progress Modal
  const modalProgress = document.getElementById('modal-rescan-progress');
  const rescanFill = document.getElementById('rescan-progress-fill');
  const rescanLabel = document.getElementById('rescan-progress-label');
  const rescanPct = document.getElementById('rescan-progress-pct');
  const rescanProgressBar = document.getElementById('rescan-progress-bar');

  if (modalProgress) {
    modalProgress.classList.remove('hidden');
    if (rescanFill) rescanFill.style.width = '0%';
    if (rescanPct) rescanPct.textContent = '0%';
    if (rescanLabel) rescanLabel.textContent = t('rescan.progress', { done: 0, total: targetRows.length });
    rescanProgressBar?.setAttribute('aria-valuenow', '0');
    CLASSIFICATION_LAYERS.forEach(k => {
      const el = document.getElementById(`rescan-lc-${k}`);
      if (el) el.textContent = '0';
    });
  }

  try {
    // Snapshot for Undo before rescanning
    const snapshotIds = targetRows.map(r => r.id);
    const snapshotPatches = targetRows.map(r => ({ ...r }));
    _undoSnapshot = { isDelete: false, ids: snapshotIds, patches: snapshotPatches };

    // Run 5-Layer Classifier on the target rows with live progress updates!
    const newlyClassified = await classifyBatch(targetRows, master, (current, total, item, counts) => {
      const p = Math.round((current / total) * 100);
      if (rescanFill) rescanFill.style.width = p + '%';
      if (rescanPct) rescanPct.textContent = p + '%';
      if (rescanLabel) rescanLabel.textContent = t('rescan.progress', { done: current, total });
      rescanProgressBar?.setAttribute('aria-valuenow', String(p));
      if (counts) {
        Object.keys(counts).forEach(k => {
          const el = document.getElementById(`rescan-lc-${k}`);
          if (el) el.textContent = counts[k];
        });
      }
    }, { lookupLearned });

    // Brief delay to let amil see 100% completion
    await new Promise(resolve => setTimeout(resolve, 350));

    // Build patch map for bulkPatchRows
    const patchMap = new Map();
    let promotedCount = 0;

    newlyClassified.forEach(item => {
      const isStillUnauth = Number(item.assignedCoa) === Number(sys.unauth) || item.matchedLayer === 'UNAUTHORIZED_FALLBACK';
      if (!isStillUnauth) {
        promotedCount++;
      }
      patchMap.set(item.id, {
        assignedCoa: item.assignedCoa,
        assignedCoaName: item.assignedCoaName,
        newName: item.assignedCoaName,
        assignedProgramId: item.assignedProgramId,
        matchedLayer: item.matchedLayer,
        confidence: item.confidence,
        reasoning: item.reasoning,
        evidence: item.evidence,
        matchedDonorId: item.matchedDonorId,
        alternatives: item.alternatives,
        isExpense: item.isExpense,
        isOverridden: false
      });
    });

    bulkPatchRows(patchMap);

    _selectedIds.clear();
    _isGlobalSelected = false;
    renderDashboard();

    if (promotedCount > 0) {
      showUndoToast(t('rescan.done_promoted', { promoted: promotedCount, total: targetRows.length }));
    } else {
      showToast(t('rescan.done_none', { total: targetRows.length }), 'info');
    }
  } catch (err) {
    showToast(t('rescan.fail', { msg: err.message }), 'error');
  } finally {
    if (modalProgress) {
      modalProgress.classList.add('hidden');
    }
    if (btnToolbar) {
      btnToolbar.disabled = false;
      btnToolbar.innerHTML = origToolbarHtml;
    }
    if (btnBulk) {
      btnBulk.disabled = false;
      btnBulk.innerHTML = origBulkHtml;
    }
  }
}

document.getElementById('btn-rescan-unauthorized')?.addEventListener('click', () => {
  execute5LayerRescan();
});

document.getElementById('btn-bulk-rescan')?.addEventListener('click', () => {
  const activeFiltered = getFilteredSorted();
  const activeFilteredIdSet = new Set(activeFiltered.map(r => r.id));
  const ids = _isGlobalSelected
    ? activeFiltered.map(r => r.id)
    : [..._selectedIds].filter(id => activeFilteredIdSet.has(id));
  execute5LayerRescan(ids);
});

document.getElementById('btn-bulk-general').addEventListener('click', () => {
  const master = getMaster();
  const sys = getSystemCodes(master);
  const coa = master.coaList.find(c => c.code === sys.umum);
  const activeFiltered = getFilteredSorted();
  const activeFilteredIdSet = new Set(activeFiltered.map(r => r.id));
  const ids = _isGlobalSelected
    ? activeFiltered.map(r => r.id)
    : [..._selectedIds].filter(id => activeFilteredIdSet.has(id));
  if (!ids.length) return;
  _undoSnapshot = { isDelete: false, ids, patches: getRows().filter(r => ids.includes(r.id)).map(r => ({ ...r })) };
  bulkUpdateRows(ids, { assignedCoa: sys.umum, assignedCoaName: coa?.name || 'Infak Umum', newName: coa?.name || 'Infak Umum', assignedProgramId: null, matchedLayer: 'MANUAL_OVERRIDE', isOverridden: true, confidence: 1.0, reasoning: 'Bulk set Infak Umum', isExpense: false });
  _selectedIds.clear();
  _isGlobalSelected = false;
  renderDashboard();
  showUndoToast(t('bulk.toast_general', { count: ids.length }));
});

document.getElementById('btn-bulk-delete').addEventListener('click', () => {
  const activeFiltered = getFilteredSorted();
  const activeFilteredIdSet = new Set(activeFiltered.map(r => r.id));
  const ids = _isGlobalSelected
    ? activeFiltered.map(r => r.id)
    : [..._selectedIds].filter(id => activeFilteredIdSet.has(id));
  if (!ids.length) return;

  if (!confirm(t('bulk.confirm_delete', { count: ids.length }))) {
    return;
  }

  const deletedRows = getRows().filter(r => ids.includes(r.id)).map(r => ({ ...r }));
  _undoSnapshot = { isDelete: true, deletedRows };
  deleteRows(ids);
  _selectedIds.clear();
  _isGlobalSelected = false;
  renderDashboard();
  showUndoToast(t('bulk.toast_deleted', { count: ids.length }));
});

// ─── PAGINATION ───────────────────────────────────────────────────────────────

function renderPagination(page, totalPages, total, start, end) {
  const container = document.getElementById('reporting-pagination-container');
  if (totalPages <= 1) { container.innerHTML = ''; return; }

  const pages = [];
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) pages.push(i);
  } else {
    pages.push(1);
    if (page > 3) pages.push('…');
    for (let i = Math.max(2, page - 1); i <= Math.min(totalPages - 1, page + 1); i++) pages.push(i);
    if (page < totalPages - 2) pages.push('…');
    pages.push(totalPages);
  }

  container.innerHTML = `<div class="pagination-bar">
    <button class="page-btn" data-p="${page - 1}" ${page === 1 ? 'disabled' : ''} aria-label="${esc(t('table.prev'))}"><i class="fa-solid fa-chevron-left"></i></button>
    ${pages.map(p => p === '…'
      ? `<span class="page-ellipsis">…</span>`
      : `<button class="page-btn ${p === page ? 'active' : ''}" data-p="${p}"${p === page ? ' aria-current="page"' : ''}>${p}</button>`
    ).join('')}
    <button class="page-btn" data-p="${page + 1}" ${page === totalPages ? 'disabled' : ''} aria-label="${esc(t('table.next'))}"><i class="fa-solid fa-chevron-right"></i></button>
  </div>`;

  container.querySelectorAll('[data-p]').forEach(btn => {
    btn.addEventListener('click', () => {
      preserveScroll(() => {
        setPage(parseInt(btn.dataset.p));
        renderTable();
      });
    });
  });
}

// ─── EXPORT ───────────────────────────────────────────────────────────────────

/** After the COA is replaced, rows may still name accounts that are gone. */
function confirmMissingAccounts(rows, coaList) {
  const accounts = new Map(coaList.map(c => [c.code, c]));
  const count = rows.filter(r => {
    const account = accounts.get(Number(r.assignedCoa));
    // Renames reach the rows, so another name means the number was handed to another account by an import.
    return !account || (r.assignedCoaName && r.assignedCoaName.toLowerCase() !== account.name.toLowerCase());
  }).length;
  return !count || confirm(t('export.missing_accounts', { count }));
}

document.getElementById('btn-export-xlsx').addEventListener('click', () => {
  const activeFiltered = getFilteredSorted();
  const activeFilteredIdSet = new Set(activeFiltered.map(r => r.id));
  const rows = _selectedIds.size > 0
    ? activeFiltered.filter(r => _selectedIds.has(r.id))
    : activeFiltered;
  if (!rows.length) { showToast(t('export.no_data'), 'error'); return; }
  try {
    const { coaList } = getMaster();
    if (!confirmMissingAccounts(rows, coaList)) return;
    const bytes = exportOdooExcel(rows, coaList);
    const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = `jurnal-ziswaf-${new Date().toISOString().slice(0,10)}.xlsx`; a.click();
    URL.revokeObjectURL(url);
    showToast(t('export.xlsx_ok', { count: rows.length }), 'success');
  } catch (err) { showToast(t('export.fail', { msg: err.message }), 'error'); }
});

document.getElementById('btn-export-csv2').addEventListener('click', () => {
  const activeFiltered = getFilteredSorted();
  const activeFilteredIdSet = new Set(activeFiltered.map(r => r.id));
  const rows = _selectedIds.size > 0
    ? activeFiltered.filter(r => _selectedIds.has(r.id))
    : activeFiltered;
  if (!rows.length) { showToast(t('export.no_data'), 'error'); return; }
  try {
    const { coaList } = getMaster();
    if (!confirmMissingAccounts(rows, coaList)) return;
    const csv = exportOdooCsv(rows, coaList);
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = `jurnal-ziswaf-${new Date().toISOString().slice(0,10)}.csv`; a.click();
    URL.revokeObjectURL(url);
    showToast(t('export.csv_ok', { count: rows.length }), 'success');
  } catch (err) { showToast(t('export.fail', { msg: err.message }), 'error'); }
});

// ─── Subscribe session store ──────────────────────────────────────────────────

import { subscribe as subscribeSession } from "./store/session_store.js";
subscribeSession(() => {
  if (!document.getElementById('page-dashboard').classList.contains('hidden')) {
    renderDashboard();
  }
});

// ─── STICKY HORIZONTAL SCROLLBAR ─────────────────────────────────────────────

export class StickyHorizontalScrollbar {
  constructor(targetContainer) {
    if (!targetContainer) return;
    this.target = targetContainer;
    this.bar = document.createElement("div");
    this.dummy = document.createElement("div");
    this.isSyncing = false;
    this._boundUpdate = this.update.bind(this);

    this.init();
  }

  init() {
    this.bar.className = "floating-table-scrollbar";
    this.dummy.className = "floating-table-scrollbar-dummy";
    this.bar.appendChild(this.dummy);
    document.body.appendChild(this.bar);

    this.bar.addEventListener("scroll", () => {
      if (this.isSyncing) return;
      this.isSyncing = true;
      this.target.scrollLeft = this.bar.scrollLeft;
      this.isSyncing = false;
    }, { passive: true });

    this.target.addEventListener("scroll", () => {
      if (this.isSyncing) return;
      this.isSyncing = true;
      this.bar.scrollLeft = this.target.scrollLeft;
      this.isSyncing = false;
    }, { passive: true });

    window.addEventListener("scroll", this._boundUpdate, { passive: true });
    window.addEventListener("resize", this._boundUpdate, { passive: true });

    if (window.ResizeObserver) {
      this.ro = new ResizeObserver(this._boundUpdate);
      this.ro.observe(this.target);
      const tbl = this.target.querySelector("table");
      if (tbl) this.ro.observe(tbl);
    }

    requestAnimationFrame(this._boundUpdate);
  }

  update() {
    if (!this.target || !document.body.contains(this.target)) {
      this.bar.style.display = "none";
      return;
    }

    const targetRect = this.target.getBoundingClientRect();
    const hasHorizontalOverflow = this.target.scrollWidth > (this.target.clientWidth + 2);
    const isPartiallyVisible = targetRect.bottom > 80 && targetRect.top < (window.innerHeight - 20);
    const isNativeScrollbarVisible = targetRect.bottom <= (window.innerHeight + 6);

    if (!hasHorizontalOverflow || !isPartiallyVisible || isNativeScrollbarVisible) {
      this.bar.style.display = "none";
      return;
    }

    this.bar.style.display = "block";
    this.bar.style.position = "fixed";
    this.bar.style.left = `${targetRect.left}px`;
    this.bar.style.width = `${targetRect.width}px`;
    this.bar.style.bottom = "0px";
    this.bar.style.zIndex = "45";

    this.dummy.style.width = `${this.target.scrollWidth}px`;
    this.dummy.style.height = "1px";

    if (!this.isSyncing) {
      this.isSyncing = true;
      this.bar.scrollLeft = this.target.scrollLeft;
      this.isSyncing = false;
    }
  }

  destroy() {
    window.removeEventListener("scroll", this._boundUpdate);
    window.removeEventListener("resize", this._boundUpdate);
    if (this.ro) this.ro.disconnect();
    if (this.bar && this.bar.parentNode) {
      this.bar.parentNode.removeChild(this.bar);
    }
  }
}

export function initAllStickyScrollbars() {
  document.querySelectorAll(".table-responsive").forEach(el => {
    if (!el._stickyScrollbar) {
      el._stickyScrollbar = new StickyHorizontalScrollbar(el);
    } else {
      el._stickyScrollbar.update();
    }
  });
}

// ─── INIT ─────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  registerDicts(APP_DICT);
  initLangToggle();
  setupDropzone();

  if (!isMasterStoragePersistent() || !isSessionStoragePersistent()) {
    showToast(t('sys.storage_unavailable'), 'warning');
  }

  onLangChange(() => {
    const f = getFilter();
    setupReportCategoryDropdown(f.filterCategory || 'ALL');
    setupReportPeriodDropdown(f.periodFilter || 'ALL');
    setupSearchScopeControl(f.searchScope || 'ALL');
    renderConfigPage();
    renderUploadPage();
    applyTableMode();
    if (!document.getElementById('page-dashboard').classList.contains('hidden')) {
      renderDashboard();
    }
  });

  // 1. Restore Filter Controls DOM values from persistent session state
  const curFilter = getFilter();
  setupReportCategoryDropdown(curFilter.filterCategory || 'ALL');
  setupReportPeriodDropdown(curFilter.periodFilter || 'ALL');
  setupSearchScopeControl(curFilter.searchScope || 'ALL');
  initGlobalCoaPicker();

  const searchInput = document.getElementById('report-search-input');
  if (searchInput && curFilter.searchTerm) {
    searchInput.value = curFilter.searchTerm;
    const countEl = document.getElementById('search-result-count');
    if (countEl) {
      countEl.textContent = t('filter.results', { count: getPagedRows().total });
      countEl.classList.remove('hidden');
    }
    const clearBtn = document.getElementById('btn-clear-search');
    if (clearBtn) clearBtn.classList.remove('hidden');
  }

  const customRow = document.getElementById('custom-date-row');
  if (customRow) customRow.classList.toggle('hidden', curFilter.periodFilter !== 'CUSTOM');

  // 2. Restore active page & subtab
  let savedPage = null;
  try { savedPage = localStorage.getItem('ziswaf_active_page'); } catch (e) {}
  if (!savedPage || !PAGES.includes(savedPage)) {
    savedPage = getRowCount() > 0 ? 'dashboard' : 'config';
  }
  navigateTo(savedPage, true);

  let savedSubtab = null;
  try { savedSubtab = localStorage.getItem('ziswaf_active_subtab'); } catch (e) {}
  if (savedSubtab && SUBTABS.includes(savedSubtab)) {
    switchSubtab(savedSubtab);
  }

  initAllStickyScrollbars();

  // 3. Restore window scroll position
  requestAnimationFrame(() => {
    restoreSavedScroll();
  });
});
