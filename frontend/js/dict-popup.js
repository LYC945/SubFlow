/**
 * DictPopup — floating dictionary popup triggered by clicking a word in subtitles.
 * Fetches full definitions from /api/lookup and displays near the clicked word.
 */
export class DictPopup {
  constructor() {
    this._el = null;
    this._visible = false;
    this._abortCtrl = null;
    this._boundDismiss = (e) => this._onOutsideClick(e);
    this._boundKeydown = (e) => { if (e.key === 'Escape') this.dismiss(); };
  }

  /** Show popup near wordEl with dictionary data for `word`. */
  async show(wordEl, word) {
    if (!word) return;
    this._ensureEl();

    // Cancel any in-flight request
    if (this._abortCtrl) this._abortCtrl.abort();
    this._abortCtrl = new AbortController();

    // Position and show loading state
    this._position(wordEl);
    this._el.innerHTML = '<div class="dict-loading">Looking up\u2026</div>';
    this._setVisible(true);

    try {
      const res = await fetch(`/api/lookup?word=${encodeURIComponent(word)}`, {
        signal: this._abortCtrl.signal,
      });
      if (!res.ok) {
        this._el.innerHTML = '<div class="dict-loading">Not found</div>';
        return;
      }
      const data = await res.json();
      this._render(data);
    } catch (err) {
      if (err.name === 'AbortError') return;
      this._el.innerHTML = '<div class="dict-loading">Lookup failed</div>';
    }
  }

  dismiss() {
    if (!this._visible) return;
    if (this._abortCtrl) { this._abortCtrl.abort(); this._abortCtrl = null; }
    this._setVisible(false);
  }

  _ensureEl() {
    if (this._el) return;
    this._el = document.createElement('div');
    this._el.className = 'dict-popup';
    document.body.appendChild(this._el);
  }

  _setVisible(show) {
    this._visible = show;
    if (show) {
      this._el.classList.add('visible');
      // Delay listener to avoid immediate dismiss from the same click
      setTimeout(() => {
        document.addEventListener('click', this._boundDismiss, true);
        document.addEventListener('keydown', this._boundKeydown);
      }, 0);
    } else {
      this._el.classList.remove('visible');
      document.removeEventListener('click', this._boundDismiss, true);
      document.removeEventListener('keydown', this._boundKeydown);
    }
  }

  _onOutsideClick(e) {
    if (this._el && !this._el.contains(e.target)) {
      this.dismiss();
    }
  }

  _position(wordEl) {
    const rect = wordEl.getBoundingClientRect();
    const popW = 300;
    const popH = 280; // estimate

    // Horizontal: center on word, clamp to viewport
    let left = rect.left + rect.width / 2 - popW / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - popW - 8));

    // Vertical: prefer below, flip above if not enough space
    let top = rect.bottom + 8;
    if (top + popH > window.innerHeight - 8) {
      top = rect.top - popH - 8;
    }

    this._el.style.left = `${left}px`;
    this._el.style.top = `${top}px`;
  }

  _render(data) {
    let html = `<div class="dict-word">${this._esc(data.word)}</div>`;

    for (const entry of data.entries) {
      html += `<div class="dict-pos">${this._esc(entry.pos)}</div>`;
      html += `<div class="dict-def">${this._esc(entry.definition)}</div>`;
      for (const ex of (entry.examples || [])) {
        html += `<div class="dict-example">"${this._esc(ex)}"</div>`;
      }
    }

    if (data.definition_zh) {
      html += `<div class="dict-zh">${this._esc(data.definition_zh)}</div>`;
    }

    this._el.innerHTML = html;
  }

  _esc(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
  }
}
