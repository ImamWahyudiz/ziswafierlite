// ═══════════════════════════════════════════════════════════════════════════════
// i18n Core — Zero-dependency Bilingual Localization (EN default / ID)
// ═══════════════════════════════════════════════════════════════════════════════

export const LANG_STORAGE_KEY = 'ziswaf_lang';
export const DEFAULT_LANG = 'en';
export const SUPPORTED_LANGS = ['en', 'id'];

const _dicts = { en: {}, id: {} };
const _listeners = new Set();
let _currentLang = null;

function safeReadLang() {
    try {
        if (typeof localStorage === 'undefined') return null;
        const val = localStorage.getItem(LANG_STORAGE_KEY);
        return SUPPORTED_LANGS.includes(val) ? val : null;
    } catch {
        return null;
    }
}

function safeWriteLang(lang) {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(LANG_STORAGE_KEY, lang);
        }
    } catch {
        // Ignore storage errors when localStorage is blocked
    }
}

export function registerDicts(dict) {
    if (!dict || typeof dict !== 'object') return;
    if (dict.en && typeof dict.en === 'object') {
        Object.assign(_dicts.en, dict.en);
    }
    if (dict.id && typeof dict.id === 'object') {
        Object.assign(_dicts.id, dict.id);
    }
}

export function getLang() {
    if (_currentLang && SUPPORTED_LANGS.includes(_currentLang)) {
        return _currentLang;
    }
    const saved = safeReadLang();
    _currentLang = saved || DEFAULT_LANG;
    return _currentLang;
}

export function t(key, params = {}) {
    const lang = getLang();
    const template = _dicts[lang]?.[key] ?? _dicts[DEFAULT_LANG]?.[key] ?? key;
    if (!params || typeof template !== 'string') return template;
    return template.replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
    ));
}

export function applyTranslations(root = typeof document !== 'undefined' ? document : null) {
    if (!root) return;
    const lang = getLang();

    root.querySelectorAll('[data-i18n]').forEach((el) => {
        const key = el.getAttribute('data-i18n');
        if (key) el.textContent = t(key);
    });

    root.querySelectorAll('[data-i18n-html]').forEach((el) => {
        const key = el.getAttribute('data-i18n-html');
        if (key) el.innerHTML = t(key);
    });

    root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
        const key = el.getAttribute('data-i18n-placeholder');
        if (key) el.placeholder = t(key);
    });

    root.querySelectorAll('[data-i18n-title]').forEach((el) => {
        const key = el.getAttribute('data-i18n-title');
        if (key) el.title = t(key);
    });

    root.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
        const key = el.getAttribute('data-i18n-aria-label');
        if (key) el.setAttribute('aria-label', t(key));
    });

    if (typeof document !== 'undefined' && root === document) {
        if (_dicts[lang]?.['meta.title']) {
            document.title = _dicts[lang]['meta.title'];
        }
        if (_dicts[lang]?.['meta.description']) {
            const descMeta = document.querySelector('meta[name="description"]');
            if (descMeta) descMeta.setAttribute('content', _dicts[lang]['meta.description']);
        }
        document.documentElement.lang = lang;
        document.documentElement.setAttribute('data-lang', lang);
    }

    const labelEl = root.querySelector('#lang-label');
    if (labelEl) {
        labelEl.textContent = lang.toUpperCase();
    }
    const toggleBtn = root.querySelector('#btn-lang-toggle');
    if (toggleBtn) {
        const label = lang === 'en' ? 'Switch to Bahasa Indonesia' : 'Switch to English';
        toggleBtn.title = label;
        toggleBtn.setAttribute('aria-label', label);
    }
}

export function setLang(lang) {
    const next = SUPPORTED_LANGS.includes(lang) ? lang : DEFAULT_LANG;
    _currentLang = next;
    safeWriteLang(next);

    if (typeof document !== 'undefined') {
        document.documentElement.lang = next;
        document.documentElement.setAttribute('data-lang', next);
        applyTranslations(document);
    }

    _listeners.forEach((fn) => {
        try {
            fn(next);
        } catch (err) {
            console.error('i18n listener error:', err);
        }
    });
    return next;
}

export function toggleLang() {
    return setLang(getLang() === 'en' ? 'id' : 'en');
}

export function onLangChange(fn) {
    if (typeof fn !== 'function') return () => {};
    _listeners.add(fn);
    return () => _listeners.delete(fn);
}

export function initLangToggle() {
    const lang = getLang();
    if (typeof document !== 'undefined') {
        document.documentElement.lang = lang;
        document.documentElement.setAttribute('data-lang', lang);
        const btn = document.getElementById('btn-lang-toggle');
        if (btn && !btn.dataset.i18nBound) {
            btn.dataset.i18nBound = '1';
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                toggleLang();
            });
        }
        applyTranslations(document);
    }
}
