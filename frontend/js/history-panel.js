/**
 * HistoryPanel — Left sidebar showing past transcription sessions.
 * Persists via server API (data/history/*.json).
 */

export class HistoryPanel {
  constructor(panelEl) {
    this._panel = panelEl;
    this._list = panelEl?.querySelector('#history-list');
    this._entries = [];       // metadata from server
    this._pendingJobs = [];   // background transcription jobs
    this._onSelect = null;    // callback(entry)
    this._loadFromServer();
  }

  trackJob(jobId, filename) {
    const job = { id: jobId, filename, pct: 0, msg: 'Queued', mode: 'file', error: false };
    this._pendingJobs.unshift(job);
    this._render();

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url   = `${proto}//${location.host}/ws/file/${jobId}`;

    const ws = new WebSocket(url);
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'progress') {
        job.pct = msg.percent;
        job.msg = msg.message;
        this._render();
      } else if (msg.type === 'transcript') {
        this._pendingJobs = this._pendingJobs.filter(j => j.id !== jobId);
        this._loadFromServer(); // this will refresh and show the new file
        ws.close();
      } else if (msg.type === 'error') {
        job.msg = 'Error: ' + msg.message;
        job.error = true;
        this._render();
        ws.close();
      }
    };
    ws.onerror = () => {
      job.msg = 'Connection error';
      job.error = true;
      this._render();
    };
  }

  /** Register callback for selecting a history entry: cb(fullSession). */
  onSelect(cb) { this._onSelect = cb; }

  /**
   * Save a session via API.
   * @param {'realtime'|'file'} mode
   * @param {object} opts — { filename?, segments, duration? }
   */
  async addEntry(mode, opts = {}) {
    try {
      const res = await fetch('/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          segments: opts.segments || [],
          filename: opts.filename || null,
          duration: opts.duration || null,
        }),
      });
      if (res.ok) {
        // Refresh list from server
        await this._loadFromServer();
      }
    } catch (err) {
      console.warn('[SubFlow] History save failed:', err);
    }
  }

  /**
   * Save a session with an audio file via multipart upload.
   * @param {'realtime'|'file'} mode
   * @param {Blob} audioBlob — recorded audio
   * @param {object} opts — { segments, duration? }
   */
  async addEntryWithAudio(mode, audioBlob, opts = {}) {
    try {
      const fd = new FormData();
      const ext = audioBlob.type.includes('webm') ? '.webm' : '.ogg';
      fd.append('audio', audioBlob, `recording${ext}`);
      fd.append('mode', mode);
      fd.append('segments_json', JSON.stringify(opts.segments || []));
      fd.append('duration', String(opts.duration || 0));

      const res = await fetch('/api/history/upload', { method: 'POST', body: fd });
      if (res.ok) {
        await this._loadFromServer();
      }
    } catch (err) {
      console.warn('[SubFlow] History upload failed:', err);
    }
  }

  /** Remove a single entry by id. */
  async removeEntry(id) {
    try {
      await fetch(`/api/history/${id}`, { method: 'DELETE' });
      this._entries = this._entries.filter(e => e.id !== id);
      this._render();
    } catch (err) {
      console.warn('[SubFlow] History delete failed:', err);
    }
  }

  // ── Server communication ────────────────────────────────────────────

  async _loadFromServer() {
    try {
      const res = await fetch('/api/history');
      const data = await res.json();
      this._entries = data.sessions || [];
      this._render();
    } catch (err) {
      console.warn('[SubFlow] History load failed:', err);
    }
  }

  async _loadFull(id) {
    try {
      const res = await fetch(`/api/history/${id}`);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  // ── Rendering ────────────────────────────────────────────────────────

  _render() {
    // All entries in one list, sorted by created_at descending (newest first)
    const sorted = [...this._entries].sort((a, b) =>
      new Date(b.created_at) - new Date(a.created_at)
    );
    this._renderList(this._list, sorted, this._pendingJobs);
  }

  _renderList(container, entries, pendingJobs = []) {
    if (!container) return;
    container.innerHTML = '';

    if (entries.length === 0 && pendingJobs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = 'No sessions yet';
      container.appendChild(empty);
      return;
    }

    // Render pending jobs first
    for (const job of pendingJobs) {
      const el = document.createElement('div');
      el.className = 'history-item pending';
      el.style.borderLeft = job.error ? '3px solid var(--c1)' : '3px solid var(--accent)';

      const title = document.createElement('div');
      title.className = 'history-item-title';
      title.textContent = job.filename;

      const progress = document.createElement('div');
      progress.className = 'history-item-preview';
      progress.style.color = job.error ? 'var(--c1)' : 'var(--accent)';
      progress.textContent = `[${Math.round(job.pct)}%] ${job.msg}`;

      el.appendChild(title);
      el.appendChild(progress);
      container.appendChild(el);
    }

    for (const entry of entries) {
      const el = document.createElement('div');
      el.className = 'history-item';
      el.dataset.id = entry.id;

      const title = document.createElement('div');
      title.className = 'history-item-title';
      title.textContent = entry.filename || this._fmtDate(entry.created_at);

      const meta = document.createElement('div');
      meta.className = 'history-item-meta';
      const parts = [];
      if (entry.filename) parts.push(this._fmtDate(entry.created_at));
      if (entry.duration) parts.push(this._fmtDuration(entry.duration));
      parts.push(`${entry.segment_count} seg`);
      meta.textContent = parts.join(' · ');

      const preview = document.createElement('div');
      preview.className = 'history-item-preview';
      preview.textContent = entry.preview || '…';

      el.appendChild(title);
      el.appendChild(meta);
      el.appendChild(preview);

      // Click to load full session
      el.addEventListener('click', async () => {
        if (!this._onSelect) return;
        el.classList.add('loading');
        const full = await this._loadFull(entry.id);
        el.classList.remove('loading');
        if (full && this._onSelect) this._onSelect(full);
      });

      // Delete button
      const delBtn = document.createElement('button');
      delBtn.className = 'history-item-del';
      delBtn.title = 'Remove';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.removeEntry(entry.id);
      });
      el.appendChild(delBtn);

      container.appendChild(el);
    }
  }

  _fmtDate(iso) {
    const d = new Date(iso);
    const now = new Date();
    const isToday = d.toDateString() === now.toDateString();
    if (isToday) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) +
           ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  _fmtDuration(secs) {
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
}
