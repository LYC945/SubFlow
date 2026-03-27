/**
 * AudioPlayer — Unified audio playback controller.
 * Manages the single <audio> element + bottom-bar seek controls.
 * Used by both file mode and realtime history playback.
 *
 * Design:
 * - Only one source plays at a time (load() stops any previous)
 * - Can be locked (e.g. during recording) to prevent playback
 * - Emits timeupdate/ended callbacks for lyrics sync
 */
export class AudioPlayer {
  constructor() {
    this._audio    = document.getElementById('audio-player');
    this._playBtn  = document.getElementById('play-btn');
    this._seekTrack = document.getElementById('seek-track');
    this._seekPlayed = document.getElementById('seek-played');
    this._seekThumb  = document.getElementById('seek-thumb');
    this._timeDisplay = document.getElementById('time-display');
    this._controls = document.getElementById('player-controls');
    this._bottomBar = document.getElementById('bottom-bar');
    this._mainContent = document.querySelector('.main-content');

    this._seeking   = false;
    this._locked    = false;   // true when recording — blocks playback
    this._sourceId  = null;    // current source identifier (prevents cross-talk)
    this._fallbackDuration = 0; // used when audio.duration is Infinity (WebM)
    this._onTimeUpdate = null; // callback(currentTime, duration)
    this._onEnded      = null; // callback()
    this._onPlay       = null; // callback()
    this._onPause      = null; // callback()
    this._abortCtrl    = null; // AbortController for event listeners

    this._wireControls();
  }

  /** Lock the player (e.g. during recording). Stops any playback. */
  lock() {
    this._locked = true;
    this.stop();
    this.hide();
  }

  /** Unlock the player. */
  unlock() {
    this._locked = false;
  }

  get isLocked() { return this._locked; }
  get isPlaying() { return this._audio && !this._audio.paused; }
  get currentTime() { return this._audio?.currentTime || 0; }
  get duration() { return this._getDuration(); }
  get sourceId() { return this._sourceId; }

  /**
   * Load a new audio source and show controls.
   * @param {string} url — audio URL (object URL or API path)
   * @param {string} sourceId — unique identifier to prevent cross-source interference
   * @param {object} opts — { fallbackDuration?: number } for WebM without metadata
   */
  load(url, sourceId, opts = {}) {
    if (this._locked) return;

    // Stop previous source
    this.stop();

    // Clean up previous listeners
    if (this._abortCtrl) this._abortCtrl.abort();
    this._abortCtrl = new AbortController();
    const signal = this._abortCtrl.signal;

    this._sourceId = sourceId;
    this._fallbackDuration = opts.fallbackDuration || 0;
    this._audio.src = url;
    this._audio.load();

    this._audio.addEventListener('timeupdate', () => this._handleTimeUpdate(), { signal });
    this._audio.addEventListener('ended', () => this._handleEnded(), { signal });
    this._audio.addEventListener('play', () => {
      this._playBtn?.classList.add('playing');
      if (this._onPlay) this._onPlay();
    }, { signal });
    this._audio.addEventListener('pause', () => {
      this._playBtn?.classList.remove('playing');
      if (this._onPause) this._onPause();
    }, { signal });

    this.show();
  }

  /** Stop playback and reset. */
  stop() {
    if (this._audio) {
      this._audio.pause();
      this._audio.currentTime = 0;
    }
    this._playBtn?.classList.remove('playing');
    this._updateSeekBar(0);
    this._updateTimeDisplay(0, 0);
  }

  /** Unload completely — stop + hide + clear source. */
  unload() {
    this.stop();
    if (this._abortCtrl) this._abortCtrl.abort();
    this._abortCtrl = null;
    this._sourceId = null;
    if (this._audio) this._audio.removeAttribute('src');
    this.hide();
  }

  show() {
    if (this._controls) this._controls.style.display = 'flex';
    if (this._bottomBar) this._bottomBar.style.display = '';
    this._mainContent?.classList.add('has-player');
  }
  hide() {
    if (this._controls) this._controls.style.display = 'none';
    if (this._bottomBar) this._bottomBar.style.display = 'none';
    this._mainContent?.classList.remove('has-player');
  }

  /** Toggle play/pause. */
  togglePlay() {
    if (this._locked || !this._audio) return;
    if (this._audio.paused) {
      this._audio.play();
    } else {
      this._audio.pause();
    }
  }

  /** Seek to a specific time in seconds. */
  seekTo(time) {
    if (this._locked || !this._audio) return;
    this._audio.currentTime = time;
    if (this._audio.paused) {
      this._audio.play();
    }
  }

  /** Register timeupdate callback: cb(currentTime, duration). */
  onTimeUpdate(cb) { this._onTimeUpdate = cb; }
  /** Register ended callback. */
  onEnded(cb) { this._onEnded = cb; }
  /** Register play callback. */
  onPlay(cb) { this._onPlay = cb; }
  /** Register pause callback. */
  onPause(cb) { this._onPause = cb; }

  // ── Internal ──────────────────────────────────────────────────────────

  _wireControls() {
    // Play button
    this._playBtn?.addEventListener('click', () => this.togglePlay());

    // Seek track click
    this._seekTrack?.addEventListener('click', (e) => {
      if (this._locked) return;
      const rect = this._seekTrack.getBoundingClientRect();
      const pct = (e.clientX - rect.left) / rect.width;
      if (this._audio) this._audio.currentTime = pct * (this._getDuration());
    });

    // Seek track drag
    let dragging = false;
    this._seekTrack?.addEventListener('mousedown', () => {
      if (this._locked) return;
      dragging = true;
      this._seeking = true;
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging || !this._seekTrack) return;
      const rect = this._seekTrack.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      this._updateSeekBar(pct);
    });
    document.addEventListener('mouseup', (e) => {
      if (!dragging || !this._seekTrack) return;
      dragging = false;
      this._seeking = false;
      const rect = this._seekTrack.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      if (this._audio) this._audio.currentTime = pct * (this._getDuration());
    });

    // Touch support for seek track
    this._seekTrack?.addEventListener('touchstart', (e) => {
      if (this._locked) return;
      dragging = true;
      this._seeking = true;
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      if (!dragging || !this._seekTrack) return;
      const touch = e.touches[0];
      const rect = this._seekTrack.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
      this._updateSeekBar(pct);
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
      if (!dragging || !this._seekTrack) return;
      dragging = false;
      this._seeking = false;
      const touch = e.changedTouches[0];
      const rect = this._seekTrack.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
      if (this._audio) this._audio.currentTime = pct * (this._getDuration());
    });
  }

  /** Get effective duration — use audio.duration if finite, else fallback. */
  _getDuration() {
    const d = this._audio?.duration;
    return (d && Number.isFinite(d) && d > 0) ? d : this._fallbackDuration;
  }

  _handleTimeUpdate() {
    if (this._seeking) return;
    const dur = this._getDuration();
    const pct = dur > 0 ? this._audio.currentTime / dur : 0;
    this._updateSeekBar(pct);
    this._updateTimeDisplay(this._audio.currentTime, dur);
    if (this._onTimeUpdate) {
      this._onTimeUpdate(this._audio.currentTime, dur);
    }
  }

  _handleEnded() {
    this._playBtn?.classList.remove('playing');
    if (this._onEnded) this._onEnded();
  }

  _updateSeekBar(pct) {
    if (this._seekPlayed) this._seekPlayed.style.width = `${pct * 100}%`;
    if (this._seekThumb) this._seekThumb.style.left = `${pct * 100}%`;
  }

  _updateTimeDisplay(current, total) {
    if (this._timeDisplay) {
      this._timeDisplay.textContent = `${this._fmt(current)} / ${this._fmt(total)}`;
    }
  }

  _fmt(secs) {
    if (!Number.isFinite(secs) || secs < 0) return '0:00';
    const s = Math.floor(secs);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
}
