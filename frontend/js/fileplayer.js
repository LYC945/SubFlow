/**
 * File mode controller.
 * Handles upload → transcription polling → synced playback.
 * Uses shared AudioPlayer for playback (no longer manages its own audio).
 */
import { SubFlowWS } from './ws.js?v=16';
import { LyricsRenderer } from './lyrics.js?v=16';
import { VocabPanel } from './vocab-panel.js?v=16';
import { DictPopup } from './dict-popup.js?v=16';

export class FilePlayerController {
  constructor() {
    this._ws       = null;
    this._lyrics   = null;
    this._vocab    = null;
    this._jobId    = null;
    this._duration = 0;
    this._player   = null;    // shared AudioPlayer reference
    this._timeupdateThrottle = 0;
  }

  mount({ lyricsContainer, vocabPanel }) {
    this._lyrics = new LyricsRenderer(lyricsContainer);
    this._vocab  = new VocabPanel(vocabPanel);
    this._dictPopup = new DictPopup();

    // Register seek callback so clicking a subtitle seeks the audio
    this._lyrics.onSeek((time) => this._player?.seekTo(time));

    // Double-click a word → show dictionary popup
    this._lyrics.onWordDblClick((el, word) => this._dictPopup.show(el, word));

    // Active line changes → sync vocab panel highlight
    this._lyrics.onActiveChange((idx, segId) => {
      if (segId != null && this._vocab) this._vocab.highlightSegment(segId);
    });

    // Click a vocab card → jump to that subtitle line + seek audio
    this._vocab.onJumpToSegment((segId) => {
      const idx = this._lyrics.lines.findIndex(l => l.id === segId);
      if (idx !== -1) {
        this._lyrics.setActive(idx);
        const line = this._lyrics.lines[idx];
        if (line.start != null) this._player?.seekTo(line.start);
      }
    });
  }

  /** Inject the shared AudioPlayer instance. */
  setPlayer(player) {
    this._player = player;
  }

  /** Called when user selects a file (from drop zone or picker). */
  async uploadFile(file) {
    this._lastFilename = file.name;
    this._showProgress(0, 'Uploading…');

    const form = new FormData();
    form.append('file', file);

    let res;
    try {
      res = await fetch('/api/transcribe', { method: 'POST', body: form });
    } catch (err) {
      this._showError('Upload failed: ' + err.message);
      return;
    }

    if (!res.ok) {
      this._showError('Server error: ' + res.status);
      return;
    }

    const { job_id } = await res.json();
    this._jobId = job_id;

    // Create an object URL for local playback
    const audioUrl = URL.createObjectURL(file);
    this._setupAudio(audioUrl, `file-${job_id}`);

    // Connect to progress WebSocket
    this._connectFileWS(job_id);
  }

  _connectFileWS(jobId) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url   = `${proto}//${location.host}/ws/file/${jobId}`;

    this._ws = new SubFlowWS(url, {
      onMessage: (d) => this._onFileMessage(d),
    }, { maxRetries: 3 });

    this._ws.connect();
  }

  _onFileMessage(msg) {
    if (!msg) return;
    console.log('[SubFlow] File WS msg:', msg.type, msg);

    if (msg.type === 'progress') {
      this._showProgress(msg.percent, msg.message);
    }

    if (msg.type === 'transcript') {
      this._loadTranscript(msg.data);
    }

    if (msg.type === 'error') {
      this._showError(msg.message || 'Transcription failed');
    }
  }

  /** Register a callback for when transcript is loaded: cb(data). */
  onTranscriptLoaded(cb) { this._onTranscriptLoaded = cb; }

  _loadTranscript(data) {
    this._duration = data.duration;
    this._lyrics.clear();

    // Render all lines at once
    for (const seg of data.segments) {
      this._lyrics.addLine(seg, false);
    }

    // Activate first line
    if (data.segments.length > 0) {
      this._lyrics.setActive(0);
    }

    this._hideProgress();
    this._player?.show();

    // Process vocab for all segments
    if (this._vocab) this._vocab.processTranscript(data);

    // Notify listeners (e.g. history panel)
    if (this._onTranscriptLoaded) this._onTranscriptLoaded(data);
  }

  // ── Audio ─────────────────────────────────────────────────────────────

  /**
   * Set up audio playback via the shared player.
   * @param {string} url — audio URL
   * @param {string} sourceId — optional source identifier
   * @param {object} opts — passed to player.load (e.g. { fallbackDuration })
   */
  _setupAudio(url, sourceId, opts = {}) {
    if (!this._player) return;

    sourceId = sourceId || `file-${Date.now()}`;
    this._player.load(url, sourceId, opts);

    // Wire lyrics sync via timeupdate
    this._player.onTimeUpdate((currentTime, duration) => {
      // Word-level highlight: every timeupdate
      this._lyrics.setActiveWord(currentTime);

      // Segment-level sync: throttled to ~4/sec
      const now = performance.now();
      if (now - this._timeupdateThrottle >= 250) {
        this._timeupdateThrottle = now;
        this._lyrics.setActiveByTime(currentTime);
      }
    });
  }

  // ── UI helpers ────────────────────────────────────────────────────────

  _showProgress(pct, msg) {
    const overlay = document.getElementById('progress-overlay');
    const fill    = document.getElementById('progress-bar-fill');
    const label   = document.getElementById('progress-label');
    const pctEl   = document.getElementById('progress-pct');
    const upload  = document.getElementById('upload-overlay');

    if (upload)  upload.style.display  = 'none';
    if (overlay) overlay.style.display = 'flex';
    if (fill)    fill.style.width      = `${Math.min(100, pct)}%`;
    if (label)   label.textContent     = msg || 'Transcribing…';
    if (pctEl)   pctEl.textContent     = `${Math.round(pct)}%`;
  }

  _hideProgress() {
    const overlay = document.getElementById('progress-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  _showError(msg) {
    const label = document.getElementById('progress-label');
    if (label) label.textContent = `Error: ${msg}`;
    const fill = document.getElementById('progress-bar-fill');
    if (fill) fill.style.background = 'var(--c1)';
  }
}
