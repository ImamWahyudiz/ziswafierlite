// Landing page: a working example of the classifier, the contact form, and the menu.

import { registerDicts, initLangToggle, onLangChange, getLang, t } from './i18n/core.js';
import { LANDING_DICT } from './i18n/landing_dict.js';
import { DEFAULT_MASTER_DATA } from './config/default_presets.js';
import { classifySingle } from './engine/classifier.js';
import { getSystemCodes } from './store/master_store.js';
import { fundStyles, moneyInByFund, needsReview } from './view/funds.js';

// ─── Theme Toggle ──────────────────────────────────────────────────────────────

function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const icon = document.getElementById('theme-icon');
    if (icon) {
        icon.className = theme === 'dark' ? 'fa-solid fa-moon' : 'fa-solid fa-sun';
    }
}

function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('ziswaf_theme'); } catch {}
    const current = saved || document.documentElement.getAttribute('data-theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    applyTheme(current);

    const btn = document.getElementById('btn-theme-toggle');
    if (btn) {
        btn.onclick = (e) => {
            e.preventDefault();
            const cur = document.documentElement.getAttribute('data-theme') || 'dark';
            const next = cur === 'dark' ? 'light' : 'dark';
            applyTheme(next);
            try { localStorage.setItem('ziswaf_theme', next); } catch {}
        };
    }
}

// ─── Genuine Contact Form (Direct Email Mailto) ───────────────────────────────

function initContactForm() {
    const form = document.getElementById('contact-form');
    if (!form) return;

    form.addEventListener('submit', (e) => {
        e.preventDefault();
        const name = (document.getElementById('contact-name')?.value || '').trim();
        const email = (document.getElementById('contact-email')?.value || '').trim();
        const org = (document.getElementById('contact-org')?.value || '').trim();
        const message = (document.getElementById('contact-message')?.value || '').trim();

        if (!name || !email || !message) {
            showToast(t('contact.toast_required'), 'error');
            return;
        }

        const subject = encodeURIComponent(t('contact.mail_subject', { org: org ? org + ' - ' : '', name }));
        const body = encodeURIComponent(
            t('contact.mail_body', { name, email, org: org || '-', message })
        );

        showToast(t('contact.toast_opening'), 'info');
        window.location.href = `mailto:indahtrihartini14@gmail.com?subject=${subject}&body=${body}`;
    });
}

// ─── Toast ─────────────────────────────────────────────────────────────────────

function showToast(message, type = 'info') {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    root.appendChild(toast);
    setTimeout(() => { toast.classList.add('fadeout'); setTimeout(() => toast.remove(), 300); }, 4000);
}

// ─── Mobile Navigation ─────────────────────────────────────────────────────────

function initMobileMenu() {
    const btn = document.getElementById('btn-mobile-menu');
    const menu = document.getElementById('navbar-menu');
    const icon = document.getElementById('menu-icon');
    const setOpen = (open) => {
        menu.classList.toggle('is-active', open);
        btn.setAttribute('aria-expanded', String(open));
        icon.className = open ? 'fa-solid fa-xmark' : 'fa-solid fa-bars';
    };
    btn.addEventListener('click', () => setOpen(!menu.classList.contains('is-active')));
    document.addEventListener('click', (e) => {
        if (e.target.closest('.nav-link') || !e.target.closest('#navbar-menu, #btn-mobile-menu')) setOpen(false);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
}

// ─── Working Example ───────────────────────────────────────────────────────────

const EXAMPLES = [
    ['BIFAST CR 0231 RAHMA DEWANTI zakat maal bulan ini', 1250000],
    ['QRIS 99812 GOPAY sodaqoh subuh', 50000],
    ['TRSF E-BANKING CR 2805 BUDI C wakaf sumur', 750000],
    ['BI-FAST Dr Lestari fidyah ibu', 450000],
    ['TRF DARI BCA ANDRI PRATAMA', 500000],
    ['TRF KE PLN biaya listrik kantor', -812500]
];

async function initDemo() {
    const master = structuredClone(DEFAULT_MASTER_DATA);
    master.settings = { ...master.settings, aiMode: 'OFF' };
    const { unauth } = getSystemCodes(master);
    const styles = fundStyles(master.coaList);
    const classify = (rawLabel, rawAmount, id) => classifySingle({ rawLabel, rawAmount, id }, master, {});
    const rows = [];
    let typed = null;

    const cell = (className, ...content) => {
        const td = document.createElement('td');
        td.className = className;
        td.append(...content);
        return td;
    };
    const span = (className, text = '') => Object.assign(document.createElement('span'), { className, textContent: text });

    function render() {
        const shown = typed ? [typed, ...rows] : rows;
        const locale = getLang() === 'id' ? 'id-ID' : 'en-US';
        document.getElementById('demo-rows').replaceChildren(...shown.map((row) => {
            const review = needsReview(row, unauth);
            const tr = document.createElement('tr');
            if (row === typed) tr.className = 'is-new';
            const amount = `${row.rawAmount < 0 ? '-' : ''}Rp ${Math.abs(row.rawAmount).toLocaleString('id-ID')}`;
            tr.append(
                cell('demo-label', row.rawLabel),
                cell('num', amount),
                cell('demo-account', span(`fund-swatch ${review ? 'fund-review' : styles.get(Number(row.assignedCoa))?.css || 'fund-other'}`),
                    span('', review ? t('demo.review') : `${row.assignedCoa} ${row.assignedCoaName}`)),
                cell('demo-by', review ? t('demo.wait') : t(`demo.by_${row.matchedLayer}`))
            );
            return tr;
        }));
        document.getElementById('demo-band').replaceChildren(...moneyInByFund(shown, master.coaList, unauth).map((fund) => {
            const part = span(fund.css);
            part.style.flexGrow = fund.total;
            part.title = `${fund.css === 'fund-review' ? t('demo.review') : fund.group}: Rp ${fund.total.toLocaleString(locale)}`;
            return part;
        }));
    }

    document.getElementById('demo-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = document.getElementById('demo-input');
        const text = input.value.trim();
        if (!text) { input.focus(); return; }
        typed = await classify(text, 250000, 'typed');
        render();
        document.getElementById('demo-result').textContent = document.querySelector('#demo-rows .demo-account').textContent;
    });
    for (const [i, [label, amount]] of EXAMPLES.entries()) rows.push(await classify(label, amount, `example-${i}`));
    render();
    onLangChange(render);
}

// ─── Initialize ────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
    registerDicts(LANDING_DICT);
    initLangToggle();
    initTheme();
    initMobileMenu();
    initContactForm();
    initDemo().catch(() => {
        const row = document.getElementById('demo-rows').insertRow();
        const cell = row.insertCell();
        cell.colSpan = 4;
        cell.textContent = t('demo.failed');
    });
});
