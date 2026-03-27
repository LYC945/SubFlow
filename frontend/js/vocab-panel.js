/**
 * VocabPanel — Keyword cards with CEFR badges, dual dictionaries,
 * click-to-jump, double-click-to-favorite.
 */

const CEFR_LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const CEFR_CLASS  = { A1: 'a1', A2: 'a2', B1: 'b1', B2: 'b2', C1: 'c1', C2: 'c2' };
const FAVORITES_KEY = 'subflow_favorites';

export class VocabPanel {
  constructor(panelEl) {
    this._panel    = panelEl;
    this._body     = panelEl?.querySelector('#panel-body');
    this._subtitle = panelEl?.querySelector('#panel-subtitle');
    this._cards    = new Map();  // word → { el, defEn, defZh, segmentId, level, levelIdx }
    this._allVocab = new Map();  // word → { word, level, levelIdx, defEn, defZh, segmentId }
    this._threshold = 2;         // index into CEFR_LEVELS (B1)
    this._dictionary = 'en';     // 'en' or 'zh'
    this._userScrolled = false;
    this._scrollBtn = null;
    this._onJump = null;         // callback(segmentId)
    this._favorites = this._loadFavorites();
    this._clickTimer = null;     // for click vs dblclick disambiguation

    this._initScrollTracking();
  }

  setThreshold(levelIndex) {
    const newThreshold = Math.max(0, Math.min(5, levelIndex));
    if (newThreshold === this._threshold) return;
    this._threshold = newThreshold;
    const lvl = CEFR_LEVELS[this._threshold];
    if (this._subtitle) this._subtitle.textContent = `above ${lvl}`;
    this._rebuildCards();
  }

  /** Set dictionary language ('en' or 'zh'). Updates all existing cards. */
  setDictionary(lang) {
    this._dictionary = lang;
    for (const [, info] of this._cards) {
      const defEl = info.el.querySelector('.kw-def');
      if (defEl) {
        const def = lang === 'zh' ? (info.defZh || info.defEn) : info.defEn;
        defEl.textContent = def;
      }
    }
  }

  /** Register callback for click-to-jump: cb(segmentId). */
  onJumpToSegment(cb) { this._onJump = cb; }

  /**
   * Add a keyword card.
   * Always stores in _allVocab; only renders if above threshold.
   */
  addWord(word, level, defEn, defZh, segmentId) {
    const levelIdx = CEFR_LEVELS.indexOf(level);

    // Store all vocab regardless of threshold
    if (!this._allVocab.has(word)) {
      this._allVocab.set(word, { word, level, levelIdx, defEn, defZh, segmentId });
    }

    // Only render if above threshold and not already shown
    if (levelIdx < this._threshold) return;
    if (this._cards.has(word)) return;

    this._renderCard(word, level, levelIdx, defEn, defZh, segmentId, true);
  }

  /**
   * Highlight and scroll to cards matching the active segment.
   */
  highlightSegment(segmentId) {
    let first = null;
    for (const [, info] of this._cards) {
      const match = info.segmentId === segmentId;
      info.el.classList.toggle('segment-active', match);
      if (match && !first) first = info.el;
    }
    // Always scroll to the active card during playback (ignore _userScrolled)
    if (first && this._body) {
      requestAnimationFrame(() => {
        first.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }
  }

  // ── Rebuild on threshold change ────────────────────────────────────

  _rebuildCards() {
    // Remove all current cards from DOM
    for (const [, info] of this._cards) info.el.remove();
    this._cards.clear();
    this._clearPlaceholders();

    // Re-render from _allVocab with new threshold
    let count = 0;
    for (const [word, v] of this._allVocab) {
      if (v.levelIdx >= this._threshold) {
        this._renderCard(word, v.level, v.levelIdx, v.defEn, v.defZh, v.segmentId, false);
        count++;
      }
    }

    if (count === 0 && this._body) {
      const empty = document.createElement('div');
      empty.className = 'panel-empty';
      empty.textContent = 'Keywords will appear here';
      this._body.appendChild(empty);
    }
  }

  _renderCard(word, level, levelIdx, defEn, defZh, segmentId, animate) {
    const def = this._dictionary === 'zh' ? (defZh || defEn) : defEn;
    const card = this._createCard(word, level, def);
    card.dataset.segmentId = segmentId ?? '';

    if (this._favorites.has(word)) {
      card.classList.add('favorited');
    }

    // Click → jump to segment
    card.addEventListener('click', () => {
      if (this._clickTimer) return;
      this._clickTimer = setTimeout(() => {
        this._clickTimer = null;
        const segId = parseInt(card.dataset.segmentId);
        if (this._onJump && !isNaN(segId)) this._onJump(segId);
      }, 250);
    });

    // Double-click → toggle favorite
    card.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (this._clickTimer) {
        clearTimeout(this._clickTimer);
        this._clickTimer = null;
      }
      this._toggleFavorite(word, card);
    });

    this._clearPlaceholders();
    this._body?.appendChild(card);
    this._cards.set(word, { el: card, defEn, defZh, segmentId, level, levelIdx });

    if (animate) {
      card.classList.add('new', 'highlight');
      card.addEventListener('animationend', () => card.classList.remove('new'), { once: true });
      setTimeout(() => {
        card.classList.remove('highlight');
        card.classList.add('highlight-out');
      }, 600);
      setTimeout(() => card.classList.remove('highlight-out'), 1800);
      this._scrollToCard(card);
    }
  }

  // ── Favorites ────────────────────────────────────────────────────────

  _loadFavorites() {
    try {
      return new Set(JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]'));
    } catch {
      return new Set();
    }
  }

  _saveFavorites() {
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify([...this._favorites]));
    } catch {}
  }

  _toggleFavorite(word, card) {
    if (this._favorites.has(word)) {
      this._favorites.delete(word);
      card.classList.remove('favorited');
    } else {
      this._favorites.add(word);
      card.classList.add('favorited');
    }
    this._saveFavorites();
  }

  // ── Placeholders & clear ─────────────────────────────────────────────

  _clearPlaceholders() {
    if (!this._body) return;
    this._body.querySelectorAll('.placeholder-card').forEach(el => el.remove());
    this._body.querySelectorAll('.panel-empty').forEach(el => el.remove());
  }

  clear() {
    for (const [, info] of this._cards) info.el.remove();
    this._cards.clear();
    this._allVocab.clear();
    this._clearPlaceholders();
    if (this._body) {
      const empty = document.createElement('div');
      empty.className = 'panel-empty';
      empty.textContent = 'Keywords will appear here';
      this._body.appendChild(empty);
    }
  }

  // ── Scroll tracking ──────────────────────────────────────────────────

  _initScrollTracking() {
    if (!this._body) return;

    this._body.addEventListener('scroll', () => {
      const atBottom = this._isAtBottom();
      this._userScrolled = !atBottom;
      if (this._scrollBtn) {
        this._scrollBtn.classList.toggle('visible', this._userScrolled);
      }
    });

    this._scrollBtn = document.createElement('button');
    this._scrollBtn.className = 'vocab-scroll-btn';
    this._scrollBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>';
    this._scrollBtn.title = 'Jump to latest';
    this._scrollBtn.addEventListener('click', () => {
      this._userScrolled = false;
      this._scrollBtn.classList.remove('visible');
      this._body.scrollTo({ top: this._body.scrollHeight, behavior: 'smooth' });
    });
    this._panel?.appendChild(this._scrollBtn);
  }

  _isAtBottom() {
    if (!this._body) return true;
    return this._body.scrollHeight - this._body.scrollTop - this._body.clientHeight < 40;
  }

  _scrollToCard(card) {
    if (!this._body || this._userScrolled) return;
    requestAnimationFrame(() => {
      card.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
  }

  // ── Card creation ────────────────────────────────────────────────────

  _createCard(word, level, def) {
    const card = document.createElement('div');
    card.className = 'keyword-card';

    const wordRow = document.createElement('div');
    wordRow.className = 'kw-word';
    wordRow.textContent = word + ' ';

    const badge = document.createElement('span');
    badge.className = `cefr-badge ${CEFR_CLASS[level] || ''}`;
    badge.textContent = level;
    wordRow.appendChild(badge);

    const defEl = document.createElement('div');
    defEl.className = 'kw-def';
    defEl.textContent = def;

    card.appendChild(wordRow);
    card.appendChild(defEl);
    return card;
  }

  // ── Segment processing ───────────────────────────────────────────────

  processSegment(seg) {
    const vocab = seg.vocab || seg.data?.vocab;
    if (!vocab || vocab.length === 0) return;
    const segId = seg.id ?? seg.data?.id;
    for (const v of vocab) {
      this.addWord(v.word, v.level, v.definition || '', v.definition_zh || '', segId);
    }
  }

  processTranscript(data) {
    const segments = data.segments || [];
    for (const seg of segments) {
      this.processSegment(seg);
    }
  }
}
