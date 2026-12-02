// ═══════════════════════════════════════════════════════════════════════════════
// Landing Page — Interactivity, Editions Toggle, Genuine Contact Action
// ═══════════════════════════════════════════════════════════════════════════════

import { registerDicts, initLangToggle, onLangChange, t } from './i18n/core.js';
import { LANDING_DICT } from './i18n/landing_dict.js';

// ─── Scroll Animations (IntersectionObserver) ──────────────────────────────────

function initScrollAnimations() {
    const observer = new IntersectionObserver(
        (entries) => {
            entries.forEach((entry) => {
                if (entry.isIntersecting) {
                    entry.target.classList.add('visible');
                    observer.unobserve(entry.target);
                }
            });
        },
        { threshold: 0.1, rootMargin: '0px 0px -40px 0px' }
    );

    document.querySelectorAll('[data-animate]').forEach((el) => {
        observer.observe(el);
    });
}

// ─── Theme Toggle ──────────────────────────────────────────────────────────────

function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const icon = document.getElementById('theme-icon');
    if (icon) {
        icon.className = theme === 'dark' ? 'fa-solid fa-moon' : 'fa-solid fa-sun';
    }
    try { localStorage.setItem('ziswaf_theme', theme); } catch (e) {}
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
            applyTheme(cur === 'dark' ? 'light' : 'dark');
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
    const t = document.createElement('div');
    t.className = `toast toast-${type}`;
    t.textContent = message;
    root.appendChild(t);
    setTimeout(() => { t.classList.add('fadeout'); setTimeout(() => t.remove(), 300); }, 4000);
}

// ─── Mobile Navigation ─────────────────────────────────────────────────────────

function initMobileMenu() {
    const btn = document.getElementById('btn-mobile-menu');
    const menu = document.getElementById('navbar-menu');
    const icon = document.getElementById('menu-icon');
    if (!btn || !menu) return;

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isActive = menu.classList.toggle('is-active');
        if (icon) {
            icon.className = isActive ? 'fa-solid fa-xmark' : 'fa-solid fa-bars';
        }
    });

    // Close menu when clicking a link
    menu.querySelectorAll('.nav-link').forEach((link) => {
        link.addEventListener('click', () => {
            menu.classList.remove('is-active');
            if (icon) icon.className = 'fa-solid fa-bars';
        });
    });

    // Close menu when clicking outside
    document.addEventListener('click', (e) => {
        if (!menu.contains(e.target) && !btn.contains(e.target)) {
            menu.classList.remove('is-active');
            if (icon) icon.className = 'fa-solid fa-bars';
        }
    });
}

// ─── Edition Toggle (Demo vs Full) ─────────────────────────────────────────────

function initEditionToggle() {
    const btnDemo = document.getElementById('btn-toggle-demo');
    const btnFull = document.getElementById('btn-toggle-full');
    const cardDemo = document.getElementById('card-demo');
    const cardFull = document.getElementById('card-full');
    const hintText = document.getElementById('edition-hint-text');
    const hintBar = document.getElementById('edition-hint-bar');
    const table = document.getElementById('matrix-table');

    if (!btnDemo || !btnFull || !cardDemo || !cardFull) return;

    let activeEdition = 'demo';

    function setEdition(mode) {
        activeEdition = mode === 'full' ? 'full' : 'demo';
        if (activeEdition === 'full') {
            btnFull.classList.add('active');
            btnFull.setAttribute('aria-selected', 'true');
            btnDemo.classList.remove('active');
            btnDemo.setAttribute('aria-selected', 'false');

            cardFull.classList.add('is-highlighted');
            cardDemo.classList.remove('is-highlighted');

            if (hintText && hintBar) {
                hintBar.innerHTML = `<i class="fa-solid fa-shield-halved text-accent"></i> <span id="edition-hint-text">${t('editions.hint_full')}</span>`;
            }

            if (table) {
                table.classList.add('show-full-only');
                table.classList.remove('show-demo-only');
                table.querySelectorAll('.col-demo').forEach(el => el.classList.remove('highlighted-col'));
                table.querySelectorAll('.col-full').forEach(el => el.classList.add('highlighted-col-full'));
            }
        } else {
            btnDemo.classList.add('active');
            btnDemo.setAttribute('aria-selected', 'true');
            btnFull.classList.remove('active');
            btnFull.setAttribute('aria-selected', 'false');

            cardDemo.classList.add('is-highlighted');
            cardFull.classList.remove('is-highlighted');

            if (hintText && hintBar) {
                hintBar.innerHTML = `<i class="fa-solid fa-circle-check text-emerald"></i> <span id="edition-hint-text">${t('editions.hint_demo')}</span>`;
            }

            if (table) {
                table.classList.add('show-demo-only');
                table.classList.remove('show-full-only');
                table.querySelectorAll('.col-full').forEach(el => el.classList.remove('highlighted-col-full'));
                table.querySelectorAll('.col-demo').forEach(el => el.classList.add('highlighted-col'));
            }
        }
    }

    btnDemo.addEventListener('click', () => setEdition('demo'));
    btnFull.addEventListener('click', () => setEdition('full'));
    onLangChange(() => setEdition(activeEdition));

    // Initialize: check hash on load or default to demo
    if (window.location.hash === '#editions-full') {
        setEdition('full');
    } else {
        setEdition('demo');
    }
}

// ─── Initialize ────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
    registerDicts(LANDING_DICT);
    initLangToggle();
    initTheme();
    initMobileMenu();
    initScrollAnimations();
    initEditionToggle();
    initContactForm();
});
