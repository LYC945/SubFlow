/**
 * LyricsRenderer — Apple-Music-style smooth scrolling subtitle engine.
 *
 * Usage:
 *   const r = new LyricsRenderer(document.getElementById('lyrics-container'));
 *   r.addLine({ id: 0, start: 0, end: 3.2, text: "Hello world", words: [...] });
 *   r.setActive(0);
 *   r.setActiveByTime(1.5);  // file mode: pass audio.currentTime
 */
export class LyricsRenderer {
  constructor(container) {
    this.container = container;
    this.wrapper   = container.querySelector('.lyrics-scroll-wrapper');
    this.lines     = [];        // [{ el, id, start, end, words }]
    this.activeIdx = -1;
    this._rafId    = null;
    this._pendingActive = null; // queued setActive call for rAF batching
    this._onSeek   = null;      // callback(time) for file-mode click-to-seek
    this._onWordClick = null;   // callback(spanEl, word) for dictionary lookup
    this._onActiveChange = null; // callback(index, segmentId)
    this._activeWordSpan = null; // currently highlighted word span
    this._userScrolled = false;  // true when user scrolls manually
    this._scrollTimer  = null;   // debounce for resetting _userScrolled
    this._backBtn      = null;   // "back to current" button

    this._initScrollTracking();
    this._initBackButton();
  }

  /** Register a seek callback for file mode. */
  onSeek(cb) { this._onSeek = cb; }

  /** Register a word double-click callback for dictionary lookup. */
  onWordDblClick(cb) { this._onWordClick = cb; }

  /** Register a callback fired when the active line changes. */
  onActiveChange(cb) { this._onActiveChange = cb; }

  /** Clear all lines (e.g. when starting a new session). */
  clear() {
    this.wrapper.innerHTML = '';
    this.lines = [];
    this.activeIdx = -1;
    this._activeWordSpan = null;
    this._userScrolled = false;
    this.container.scrollTop = 0;
  }

  /**
   * Add a subtitle line.
   * @param {object} seg  — { id, start, end, text, words?, is_partial? }
   * @param {boolean} replace — if true, replace the last line (partial update)
   */
  addLine(seg, replace = false) {
    if (replace && this.lines.length > 0) {
      const last = this.lines[this.lines.length - 1];
      const textSpan = last.el.querySelector('.line-text');

      // Count existing word spans to know which words are new
      const prevCount = textSpan.querySelectorAll('.word').length;
      const words = (seg.text || '').trim().split(/\s+/).filter(Boolean);

      textSpan.innerHTML = '';
      words.forEach((w, i) => {
        if (i > 0) textSpan.appendChild(document.createTextNode(' '));
        const span = document.createElement('span');
        span.className = i >= prevCount ? 'word word-new' : 'word';
        span.textContent = w;
        textSpan.appendChild(span);
      });

      last.el.classList.toggle('partial', !!seg.is_partial);
      last.start = seg.start ?? last.start;
      last.end   = seg.end   ?? last.end;
      this._scrollToActive();
      return;
    }

    const el = document.createElement('div');
    el.className = 'lyrics-line';
    el.dataset.id = seg.id;

    // Play button (seek to this line's timestamp)
    const playBtn = document.createElement('button');
    playBtn.className = 'line-play-btn';
    playBtn.innerHTML = '▶';
    playBtn.title = 'Play from here';
    playBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this._onSeek && seg.start != null) {
        this._onSeek(seg.start);
      }
    });
    el.appendChild(playBtn);

    const textSpan = document.createElement('span');
    textSpan.className = 'line-text';

    if (seg.is_partial) {
      // Partials: simple text, no word spans
      textSpan.textContent = seg.text;
      el.classList.add('partial');
    } else {
      // Confirmed: render word-level spans with staggered entrance
      this._renderWords(textSpan, el, seg);
      const wordSpans = textSpan.querySelectorAll('.word');
      wordSpans.forEach((span, i) => {
        span.classList.add('word-new');
        span.style.animationDelay = `${i * 35}ms`;
      });
      setTimeout(() => {
        wordSpans.forEach(span => {
          span.classList.remove('word-new');
          span.style.animationDelay = '';
        });
      }, wordSpans.length * 35 + 400);
    }

    el.appendChild(textSpan);

    // Render translation if present (from refined or history)
    if (seg.translation) {
      const transEl = document.createElement('span');
      transEl.className = 'line-translation';
      transEl.textContent = seg.translation;
      el.appendChild(transEl);
      el.classList.add('refined');
    }

    this.wrapper.appendChild(el);
    this.lines.push({
      el, id: seg.id, start: seg.start, end: seg.end,
      words: (seg.words && seg.words.length > 0) ? seg.words : [],
    });

    this._scheduleSetActive(this.lines.length - 1);
  }

  /**
   * Render individual word spans inside a line-text container.
   * If seg.words has timestamps, uses those; otherwise splits seg.text.
   */
  _renderWords(textSpan, lineEl, seg) {
    const words = seg.words && seg.words.length > 0 ? seg.words : null;

    if (words) {
      lineEl.classList.add('has-word-timestamps');
      words.forEach((w, i) => {
        if (i > 0) textSpan.appendChild(document.createTextNode(' '));
        const span = document.createElement('span');
        span.className = 'word';
        span.textContent = w.word;
        span.dataset.start = w.start;
        span.dataset.end = w.end;
        span.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          if (this._onWordClick) this._onWordClick(span, this._cleanWord(w.word));
        });
        textSpan.appendChild(span);
      });
    } else {
      // No word timestamps — split text on whitespace
      const parts = (seg.text || '').split(/\s+/).filter(Boolean);
      parts.forEach((p, i) => {
        if (i > 0) textSpan.appendChild(document.createTextNode(' '));
        const span = document.createElement('span');
        span.className = 'word';
        span.textContent = p;
        span.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          if (this._onWordClick) this._onWordClick(span, this._cleanWord(p));
        });
        textSpan.appendChild(span);
      });
    }
  }

  /** Re-render word spans for an existing line (used by confirm/replace). */
  _rerenderWords(lineEl, seg) {
    const textSpan = lineEl.querySelector('.line-text');
    if (!textSpan) return;
    textSpan.innerHTML = '';
    lineEl.classList.remove('has-word-timestamps');
    this._renderWords(textSpan, lineEl, seg);
  }

  /** Strip punctuation from a word for dictionary lookup. */
  _cleanWord(w) {
    return w.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '').toLowerCase();
  }

  /**
   * Activate a line by index.
   * Uses rAF batching so rapid calls don't thrash layout.
   */
  setActive(index) {
    this._pendingActive = index;
    if (!this._rafId) {
      this._rafId = requestAnimationFrame(() => {
        this._rafId = null;
        this._applyActive(this._pendingActive);
      });
    }
  }

  _scheduleSetActive(index) { this.setActive(index); }

  /**
   * Update distance classes (active/near/far) without triggering scroll.
   * Used after DOM mutations (e.g. replaceLines) to avoid spurious scroll jumps.
   */
  _reapplyClassesQuiet(index) {
    if (index < 0 || index >= this.lines.length) return;
    this.activeIdx = index;
    this.lines.forEach((line, i) => {
      const d = Math.abs(i - index);
      const isPartial = line.el.classList.contains('partial');
      const hasTs     = line.el.classList.contains('has-word-timestamps');
      const isRefined = line.el.classList.contains('refined');
      line.el.className = 'lyrics-line';
      if (isPartial) line.el.classList.add('partial');
      if (hasTs)     line.el.classList.add('has-word-timestamps');
      if (isRefined) line.el.classList.add('refined');
      if      (i === index) line.el.classList.add('active');
      else if (d === 1)     line.el.classList.add('near');
      else if (d === 2)     line.el.classList.add('far');
    });
  }

  _applyActive(index) {
    if (index === this.activeIdx || index < 0 || index >= this.lines.length) return;

    const prev = this.activeIdx;
    this.activeIdx = index;

    // Clear word highlights from previous line
    if (prev >= 0 && prev < this.lines.length) {
      this.lines[prev].el.querySelectorAll('.word').forEach(w => {
        w.classList.remove('word-past', 'word-active', 'word-future');
      });
    }
    this._activeWordSpan = null;

    this.lines.forEach((line, i) => {
      const d = Math.abs(i - index);
      const isPartial = line.el.classList.contains('partial');
      const hasTs = line.el.classList.contains('has-word-timestamps');
      const isRefined = line.el.classList.contains('refined');
      line.el.className = 'lyrics-line';
      if (isPartial) line.el.classList.add('partial');
      if (hasTs) line.el.classList.add('has-word-timestamps');
      if (isRefined) line.el.classList.add('refined');
      if      (i === index) line.el.classList.add('active');
      else if (d === 1)     line.el.classList.add('near');
      else if (d === 2)     line.el.classList.add('far');
    });

    this._scrollToActive();

    if (this._onActiveChange) {
      this._onActiveChange(index, this.lines[index]?.id);
    }
  }

  _scrollToActive() {
    if (this._userScrolled) return;

    const activeEl = this.lines[this.activeIdx]?.el;
    if (!activeEl) return;

    const containerH = this.container.clientHeight;
    const lineTop    = activeEl.offsetTop;
    const lineH      = activeEl.offsetHeight;
    const targetScroll = lineTop - containerH / 2 + lineH / 2;

    this.container.scrollTo({ top: targetScroll, behavior: 'smooth' });
  }

  /** Track manual scrolling — pause auto-scroll when user scrolls, resume after 4s idle. */
  _initScrollTracking() {
    let programmatic = false;
    const origScrollTo = this.container.scrollTo.bind(this.container);
    this.container.scrollTo = (...args) => {
      programmatic = true;
      origScrollTo(...args);
      requestAnimationFrame(() => { programmatic = false; });
    };

    this.container.addEventListener('scroll', () => {
      if (programmatic) return;
      this._userScrolled = true;
      this.container.classList.add('user-scrolling');
      this._updateBackButton();
      clearTimeout(this._scrollTimer);
      this._scrollTimer = setTimeout(() => {
        this._userScrolled = false;
        this.container.classList.remove('user-scrolling');
        this._hideBackButton();
        this._scrollToActive();
      }, 4000);
    }, { passive: true });
  }

  /** Create "back to current" floating button. */
  _initBackButton() {
    this._backBtn = document.createElement('button');
    this._backBtn.className = 'lyrics-back-btn';
    this._backBtn.textContent = '↓ Current';
    this._backBtn.addEventListener('click', () => {
      this._userScrolled = false;
      this.container.classList.remove('user-scrolling');
      clearTimeout(this._scrollTimer);
      this._hideBackButton();
      this._scrollToActive();
    });
    // Place inside the subtitle-section (parent of container)
    this.container.parentElement?.appendChild(this._backBtn);
  }

  /** Show/hide back button based on whether active line is visible. */
  _updateBackButton() {
    if (!this._backBtn || this.activeIdx < 0) return;
    const activeEl = this.lines[this.activeIdx]?.el;
    if (!activeEl) return;

    const cRect = this.container.getBoundingClientRect();
    const aRect = activeEl.getBoundingClientRect();
    const visible = aRect.bottom > cRect.top && aRect.top < cRect.bottom;

    if (!visible) {
      // Show arrow direction hint
      const above = aRect.bottom <= cRect.top;
      this._backBtn.textContent = above ? '\u2191 Current' : '\u2193 Current';
      this._backBtn.classList.add('visible');
    } else {
      this._backBtn.classList.remove('visible');
    }
  }

  _hideBackButton() {
    this._backBtn?.classList.remove('visible');
  }

  /**
   * File mode: find and activate the segment that covers `time`.
   * Called from audio timeupdate (debounced externally).
   */
  setActiveByTime(time) {
    let best = -1;
    for (let i = 0; i < this.lines.length; i++) {
      if (this.lines[i].start <= time) best = i;
      else break;
    }
    if (best !== -1 && best !== this.activeIdx) {
      this.setActive(best);
    }
  }

  /**
   * Highlight the word being spoken at `time` on the active line.
   * Creates a left-to-right frosted-glass reveal:
   *   past words = clear, current = clear + scaled, future = blurred.
   * Only effective when word timestamps are available.
   */
  setActiveWord(time) {
    const line = this.lines[this.activeIdx];
    if (!line || !line.words || line.words.length === 0) return;

    const wordSpans = line.el.querySelectorAll('.word');
    let activeIdx = -1;

    // Find the word being spoken
    for (let i = 0; i < line.words.length; i++) {
      const w = line.words[i];
      if (w.start <= time && time < w.end) {
        activeIdx = i;
        break;
      }
      // If we're past this word's end, it's spoken
      if (w.end <= time) activeIdx = i;
    }

    const newSpan = activeIdx >= 0 ? wordSpans[activeIdx] : null;
    // No change — avoid unnecessary DOM writes
    if (newSpan === this._activeWordSpan) return;

    // Classify all words: past, active, future
    for (let i = 0; i < wordSpans.length; i++) {
      const span = wordSpans[i];
      span.classList.remove('word-past', 'word-active', 'word-future');
      if (i < activeIdx) {
        span.classList.add('word-past');
      } else if (i === activeIdx) {
        span.classList.add('word-active');
      } else {
        span.classList.add('word-future');
      }
    }

    this._activeWordSpan = newSpan;
  }

  /** Promote the last partial line to a confirmed segment. */
  confirmLastPartial(seg) {
    if (this.lines.length === 0) return;
    const last = this.lines[this.lines.length - 1];
    if (last.el.classList.contains('partial')) {
      last.el.classList.remove('partial');
      this._rerenderWords(last.el, seg);
      last.id       = seg.id;
      last.el.dataset.id = seg.id;
      last.start = seg.start;
      last.end   = seg.end;
      last.words = (seg.words && seg.words.length > 0) ? seg.words : [];
      this._scheduleSetActive(this.lines.length - 1);
    }
  }

  /**
   * Replace an existing line by segment id (overlap correction).
   * Updates text in-place; if the segment can't be found, appends as new.
   */
  replaceLine(oldId, seg) {
    const idx = this.lines.findIndex(l => l.id === oldId);
    if (idx !== -1) {
      const line = this.lines[idx];
      this._rerenderWords(line.el, seg);
      line.id    = seg.id;
      line.start = seg.start;
      line.end   = seg.end;
      line.words = (seg.words && seg.words.length > 0) ? seg.words : [];
      this._scheduleSetActive(this.lines.length - 1);
    } else {
      this.addLine(seg, false);
    }
  }

  /**
   * Replace multiple lines (by segment IDs) with a single refined line.
   * Used by two-pass refinement: merges fast segments into one accurate segment.
   * @param {number[]} oldIds — segment IDs to replace
   * @param {object} seg — { text, translation?, start, end, ... }
   */
  replaceLines(oldIds, seg) {
    const idSet = new Set(oldIds);
    const indices = [];
    for (let i = 0; i < this.lines.length; i++) {
      if (idSet.has(this.lines[i].id)) indices.push(i);
    }

    if (indices.length === 0) {
      this.addLine(seg, false);
      return;
    }

    // Keep the first matched line, remove the rest
    const keepIdx = indices[0];
    const keepLine = this.lines[keepIdx];

    // Remove subsequent matched lines (reverse order to preserve indices)
    for (let i = indices.length - 1; i > 0; i--) {
      const rmIdx = indices[i];
      this.lines[rmIdx].el.remove();
      this.lines.splice(rmIdx, 1);
    }

    // Update the kept line with refined content
    this._rerenderWords(keepLine.el, seg);
    keepLine.id    = oldIds[0];
    keepLine.start = seg.start;
    keepLine.end   = seg.end;
    keepLine.words = (seg.words && seg.words.length > 0) ? seg.words : [];

    // Update or clear translation (clear stale translation from fast pass)
    const existingTrans = keepLine.el.querySelector('.line-translation');
    if (seg.translation) {
      const transEl = existingTrans || document.createElement('span');
      if (!existingTrans) {
        transEl.className = 'line-translation';
        keepLine.el.appendChild(transEl);
      }
      transEl.textContent = seg.translation;
    } else if (existingTrans) {
      existingTrans.remove();
    }

    // Blur-to-clear animation on the corrected line — no scroll jump.
    keepLine.el.classList.add('refined');
    keepLine.el.addEventListener('animationend', () => {
      keepLine.el.classList.remove('refined');
    }, { once: true });

    // Re-apply distance classes without scrolling so the newest line stays focused.
    this._reapplyClassesQuiet(this.lines.length - 1);
  }

  /**
   * Update translation for an existing line (async translation delivery).
   * @param {number} segId — segment ID to update
   * @param {string} text — translated text
   */
  updateTranslation(segId, text) {
    const line = this.lines.find(l => l.id === segId);
    if (!line) return;
    let transEl = line.el.querySelector('.line-translation');
    if (!transEl) {
      transEl = document.createElement('span');
      transEl.className = 'line-translation';
      line.el.appendChild(transEl);
    }
    transEl.textContent = text;
  }
}
