/**
 * Settings manager.
 * Persists preferences to localStorage and wires up UI controls.
 */

const CEFR_LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];

const DEFAULTS = {
  difficulty: 2,       // index into CEFR_LEVELS (B1)
  theme:      'dark',
  dictionary: 'en',    // 'en' or 'zh'
  translate:  true,    // show translations
};

export class Settings {
  constructor() {
    this._prefs = { ...DEFAULTS };
    this._listeners = {};
    this._load();
  }

  get(key) { return this._prefs[key]; }

  set(key, value) {
    this._prefs[key] = value;
    this._save();
    this._listeners[key]?.forEach(cb => cb(value));
  }

  on(key, cb) {
    (this._listeners[key] ??= []).push(cb);
  }

  _load() {
    try {
      const saved = JSON.parse(localStorage.getItem('subflow_prefs') || '{}');
      Object.assign(this._prefs, saved);
    } catch {}
  }

  _save() {
    try { localStorage.setItem('subflow_prefs', JSON.stringify(this._prefs)); } catch {}
  }

  /** Wire up all settings UI elements. */
  bindUI() {
    // ── Difficulty slider (settings drawer) ─────────────────────────────
    const slider = document.getElementById('difficulty-slider');
    const diffValEl = document.getElementById('difficulty-value');

    const updateDiff = (val) => {
      if (slider) slider.value = val;
      if (diffValEl) diffValEl.textContent = CEFR_LEVELS[val];
    };

    if (slider) {
      slider.value = this._prefs.difficulty;
      slider.addEventListener('input', () => {
        const v = parseInt(slider.value, 10);
        this.set('difficulty', v);
        updateDiff(v);
      });
    }
    updateDiff(this._prefs.difficulty);

    // ── Theme toggle ──────────────────────────────────────────────────────
    const themeBtn = document.getElementById('theme-toggle');
    const applyTheme = (t) => document.documentElement.setAttribute('data-theme', t);

    applyTheme(this._prefs.theme);
    themeBtn?.addEventListener('click', () => {
      const next = this._prefs.theme === 'dark' ? 'light' : 'dark';
      this.set('theme', next);
      applyTheme(next);
    });

    // ── Dictionary selector ────────────────────────────────────────────────
    const dictSel = document.getElementById('dictionary-select');
    if (dictSel) {
      dictSel.value = this._prefs.dictionary;
      dictSel.addEventListener('change', () => this.set('dictionary', dictSel.value));
    }

    // ── Settings drawer toggle ────────────────────────────────────────────
    const settingsBtn = document.getElementById('settings-toggle');
    const drawer      = document.getElementById('settings-drawer');
    settingsBtn?.addEventListener('click', () => {
      drawer?.classList.toggle('open');
    });
    // Close drawer when clicking outside
    document.addEventListener('click', (e) => {
      if (!drawer?.contains(e.target) && e.target !== settingsBtn) {
        drawer?.classList.remove('open');
      }
    });

    // ── Translate toggle ────────────────────────────────────────────────
    const translateBtn = document.getElementById('translate-toggle-btn');
    const lyricsContainer = document.getElementById('lyrics-container');
    const applyTranslate = (on) => {
      translateBtn?.classList.toggle('active', on);
      lyricsContainer?.classList.toggle('hide-translations', !on);
    };
    applyTranslate(this._prefs.translate);
    translateBtn?.addEventListener('click', () => {
      const next = !this._prefs.translate;
      this.set('translate', next);
      applyTranslate(next);
    });
  }

}
