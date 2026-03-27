/**
 * SubFlow — App entry point.
 * Initialises settings, wires up mode tabs, and coordinates controllers.
 */
import { Settings }            from './settings.js?v=16';
import { RealtimeController }  from './realtime.js?v=16';
import { FilePlayerController } from './fileplayer.js?v=16';
import { HistoryPanel }        from './history-panel.js?v=16';
import { AudioPlayer }         from './audio-player.js?v=16';

// ── Global state ─────────────────────────────────────────────────────────────
const settings   = new Settings();
const realtime   = new RealtimeController();
const filePlayer = new FilePlayerController();
const histPanel  = new HistoryPanel(document.getElementById('history-panel'));
const player     = new AudioPlayer();

let currentMode = 'realtime';  // 'realtime' | 'file'
let _realtimeSegsSaved = false; // guard against duplicate history saves

// Inject shared player into controllers
filePlayer.setPlayer(player);

// ── DOM refs ──────────────────────────────────────────────────────────────────
const lyricsContainer  = document.getElementById('lyrics-container');
const vocabPanel       = document.getElementById('vocab-panel');
const realtimeOverlay  = document.getElementById('realtime-overlay');
const uploadOverlay    = document.getElementById('upload-overlay');
const progressOverlay  = document.getElementById('progress-overlay');
const playerControls   = document.getElementById('player-controls');
const tabBtns          = document.querySelectorAll('.tab-btn');

// ── Bootstrap ─────────────────────────────────────────────────────────────────
function init() {
  settings.bindUI();

  // Mount controllers
  realtime.mount({ lyricsContainer, vocabPanel });
  filePlayer.mount({ lyricsContainer, vocabPanel });

  // Wire mode tabs
  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (mode !== currentMode) switchMode(mode);
    });
  });

  // Wire mic controls
  _wireMicControls();

  // Wire recording controls
  _wireRecordControls();

  // Start in real-time mode by default
  switchMode('realtime');

  // Wire file drop zone and picker
  _wireFileInput();

  // Pass difficulty changes to VocabPanel
  settings.on('difficulty', (val) => {
    realtime._vocab?.setThreshold(val);
    filePlayer._vocab?.setThreshold(val);
  });

  // Pass dictionary changes to VocabPanel
  settings.on('dictionary', (val) => {
    realtime._vocab?.setDictionary(val);
    filePlayer._vocab?.setDictionary(val);
  });
  // Apply initial dictionary setting
  const initDict = settings.get('dictionary');
  realtime._vocab?.setDictionary(initDict);
  filePlayer._vocab?.setDictionary(initDict);

  // Wire history panel toggle
  _wireHistoryToggle();

  // Wire vocab panel toggle (mobile)
  _wireVocabToggle();

  // File transcripts are auto-saved by the backend now.
  // But we still refresh the history list when a new transcript loads.
  filePlayer.onTranscriptLoaded(() => {
    // Give server a moment to save, then refresh list
    setTimeout(() => histPanel._loadFromServer(), 1000);
  });

  // History panel: click entry → load and display that session
  histPanel.onSelect((session) => {
    _loadHistorySession(session);
  });
}

function _loadHistorySession(session) {
  // If recording is active, stop player interaction but allow viewing
  if (realtime.recordState !== 'idle') {
    // Don't load playback during recording — just block
    console.warn('[SubFlow] Cannot play history during recording');
    return;
  }

  // Stop any current playback
  player.unload();

  // Use realtime lyrics for realtime sessions, file lyrics for file sessions
  // For simplicity, always use file mode's lyrics/vocab rendering via switchMode
  // Skip saving realtime segments here — switchMode('file') handles it
  if (currentMode !== 'file') {
    switchMode('file');
  }

  // Hide upload overlay, show lyrics
  if (uploadOverlay)   uploadOverlay.style.display = 'none';
  if (progressOverlay) progressOverlay.style.display = 'none';

  // Build transcript data
  const data = {
    type: session.mode,
    duration: session.duration || 0,
    segments: session.segments || [],
  };

  // Render lyrics + vocab (clear was already called by switchMode)
  filePlayer._lyrics?.clear();
  for (const seg of data.segments) {
    filePlayer._lyrics?.addLine(seg, false);
  }
  // Reset activeIdx so setActiveByTime(0) won't skip the first segment
  if (filePlayer._lyrics) filePlayer._lyrics.activeIdx = -1;
  if (data.segments.length > 0) {
    filePlayer._lyrics?.setActive(0);
  }
  if (filePlayer._vocab) {
    filePlayer._vocab.clear();
    filePlayer._vocab.processTranscript(data);
  }

  // Load audio if available
  if (session.audio_file) {
    const audioUrl = `/api/history/${session.id}/audio`;
    filePlayer._setupAudio(audioUrl, `history-${session.id}`, {
      fallbackDuration: session.duration || 0,
    });
  } else {
    player.hide();
  }
}

// ── Mode switching ─────────────────────────────────────────────────────────────
function switchMode(mode) {
  currentMode = mode;

  // Update tab active state
  tabBtns.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });

  if (mode === 'realtime') {
    // Stop file player if running
    filePlayer._ws?.close();

    // Stop any playback
    player.unload();

    // Show real-time overlay, hide file overlays
    if (realtimeOverlay)  realtimeOverlay.style.display  = 'flex';
    if (uploadOverlay)    uploadOverlay.style.display    = 'none';
    if (progressOverlay)  progressOverlay.style.display  = 'none';

    // Clear lyrics and keywords
    realtime._lyrics?.clear();
    realtime._vocab?.clear();
    filePlayer._vocab?.clear();

    // Reset mic + recording UI to idle state
    _resetMicUI();
    _resetRecordUI();

    // Start ASR
    realtime.start();
  }

  if (mode === 'file') {
    // Save realtime session to history via API (if any segments)
    // Skip if already saved by stopBtn handler (with audio)
    if (!_realtimeSegsSaved) {
      const rtSegs = realtime.getSegments();
      if (rtSegs.length > 0) {
        histPanel.addEntry('realtime', { segments: rtSegs });
      }
    }
    _realtimeSegsSaved = false;

    // Stop real-time ASR (stops mic + WS)
    realtime.stop();

    // Reset mic + recording UI to off state
    _resetMicUI();
    _resetRecordUI();

    // Hide real-time overlay, show upload zone
    if (realtimeOverlay) realtimeOverlay.style.display = 'none';
    if (uploadOverlay)   uploadOverlay.style.display   = 'flex';
    if (progressOverlay) progressOverlay.style.display = 'none';

    // Don't unload player — history session may have just loaded audio
    // player.hide() only if no source is loaded
    if (!player.sourceId) player.hide();

    // Clear lyrics and keywords
    filePlayer._lyrics?.clear();
    filePlayer._vocab?.clear();
  }
}

// ── Mic controls wiring ───────────────────────────────────────────────────────
function _wireMicControls() {
  const micBtn    = document.getElementById('mic-toggle');
  const micIcon   = document.getElementById('mic-icon');
  const micSelect = document.getElementById('mic-device-select');

  // Toggle mic on/off (user gesture — safe to request mic permission)
  micBtn?.addEventListener('click', async () => {
    const isOn = await realtime.toggleMic();
    micBtn.classList.toggle('active', isOn);
    micBtn.classList.toggle('muted', !isOn);
    micIcon.textContent = isOn ? '🎙' : '🔇';
    // After first mic grant, populate device list
    if (isOn) _loadBrowserMics(micSelect);
  });

  // Try to enumerate mics without requesting permission (works if already granted)
  _loadBrowserMics(micSelect, false);

  // Switch mic device
  micSelect?.addEventListener('change', () => {
    const deviceId = micSelect.value;
    realtime.selectDevice(deviceId || undefined);
  });
}

async function _loadBrowserMics(select, requestPermission = false) {
  if (!select) return;
  try {
    if (requestPermission) {
      // Only call getUserMedia when triggered by user gesture
      await navigator.mediaDevices.getUserMedia({ audio: true })
        .then(s => s.getTracks().forEach(t => t.stop()));
    }

    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter(d => d.kind === 'audioinput');
    // If no permission yet, labels will be empty — keep default option
    if (mics.length === 0 || (mics.length > 0 && !mics[0].label)) {
      select.innerHTML = '<option value="">Default mic</option>';
      return;
    }
    select.innerHTML = '';
    for (const mic of mics) {
      const opt   = document.createElement('option');
      opt.value   = mic.deviceId;
      opt.text    = mic.label || `Mic ${mic.deviceId.slice(0, 8)}`;
      select.appendChild(opt);
    }
  } catch (err) {
    console.warn('[SubFlow] Cannot enumerate mics:', err);
    select.innerHTML = '<option value="">Default mic</option>';
  }
}

// ── Recording controls wiring ─────────────────────────────────────────────────
let _recordTimerInterval = null;
let _recordStartTime = 0;
let _recordElapsed = 0; // accumulated ms (handles pause)

function _wireRecordControls() {
  const toggleBtn = document.getElementById('record-toggle');
  const stopBtn   = document.getElementById('record-stop');
  const timerEl   = document.getElementById('record-timer');
  if (!toggleBtn) return;

  toggleBtn.addEventListener('click', async () => {
    const state = realtime.recordState;

    if (state === 'idle') {
      // Must have mic on first
      if (!realtime._micOn) {
        const isOn = await realtime.toggleMic();
        if (!isOn) return;
        const micBtn  = document.getElementById('mic-toggle');
        const micIcon = document.getElementById('mic-icon');
        micBtn?.classList.add('active');
        micBtn?.classList.remove('muted');
        if (micIcon) micIcon.textContent = '🎙';
        _loadBrowserMics(document.getElementById('mic-device-select'), false);
      }

      // Lock player during recording
      player.lock();

      const ok = realtime.startRecording();
      if (!ok) {
        player.unlock();
        return;
      }
      toggleBtn.textContent = '⏸';
      toggleBtn.title = '暂停录制';
      toggleBtn.classList.add('recording');
      stopBtn.style.display = '';
      timerEl.style.display = '';
      _recordElapsed = 0;
      _recordStartTime = Date.now();
      _recordTimerInterval = setInterval(() => _updateRecordTimer(timerEl), 500);
      _updateRecordTimer(timerEl);

    } else if (state === 'recording') {
      realtime.pauseRecording();
      toggleBtn.textContent = '⏺';
      toggleBtn.title = '继续录制';
      toggleBtn.classList.remove('recording');
      toggleBtn.classList.add('paused');
      _recordElapsed += Date.now() - _recordStartTime;
      clearInterval(_recordTimerInterval);

    } else if (state === 'paused') {
      realtime.resumeRecording();
      toggleBtn.textContent = '⏸';
      toggleBtn.title = '暂停录制';
      toggleBtn.classList.remove('paused');
      toggleBtn.classList.add('recording');
      _recordStartTime = Date.now();
      _recordTimerInterval = setInterval(() => _updateRecordTimer(timerEl), 500);
    }
  });

  stopBtn.addEventListener('click', async () => {
    clearInterval(_recordTimerInterval);
    _recordElapsed += (realtime.recordState === 'recording') ? Date.now() - _recordStartTime : 0;
    const durationSec = _recordElapsed / 1000;

    const blob = await realtime.stopRecording();
    toggleBtn.textContent = '⏺';
    toggleBtn.title = '开始录制';
    toggleBtn.classList.remove('recording', 'paused');
    stopBtn.style.display = 'none';
    timerEl.style.display = 'none';

    // Unlock player after recording stops
    player.unlock();

    if (!blob || blob.size === 0) return;

    // Prevent switchMode('file') from trying to save the realtime segments
    _realtimeSegsSaved = true;

    // Don't clear lyrics/vocab — let real-time transcription continue uninterrupted.
    // The file upload below runs silently in the background.

    const form = new FormData();
    const ext = blob.type.includes('webm') ? '.webm' : '.ogg';
    const ds = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }).replace(':', '');
    const filename = `Live_${ds}${ext}`;
    form.append('file', blob, filename);

    try {
      const res = await fetch('/api/transcribe', { method: 'POST', body: form });
      if (res.ok) {
        const { job_id } = await res.json();
        histPanel.trackJob(job_id, `Live ${ds}`);
      }
    } catch (err) {
      console.error('[SubFlow] File transcription upload failed', err);
    }
  });
}

function _updateRecordTimer(timerEl) {
  const total = _recordElapsed + (realtime.recordState === 'recording' ? Date.now() - _recordStartTime : 0);
  const secs = Math.floor(total / 1000);
  
  if (secs >= 900 && realtime.recordState === 'recording') {
    const stopBtn = document.getElementById('record-stop');
    if (stopBtn) stopBtn.click();
    return;
  }

  const m = Math.floor(secs / 60);
  const s = secs % 60;
  timerEl.textContent = `${m}:${String(s).padStart(2, '0')}`;
}

// ── Reset helpers ─────────────────────────────────────────────────────────────
function _resetMicUI() {
  const micBtn  = document.getElementById('mic-toggle');
  const micIcon = document.getElementById('mic-icon');
  if (micBtn) {
    micBtn.classList.remove('active', 'muted');
    if (micIcon) micIcon.textContent = '🎙';
  }
}

function _resetRecordUI() {
  const toggleBtn = document.getElementById('record-toggle');
  const stopBtn   = document.getElementById('record-stop');
  const timerEl   = document.getElementById('record-timer');
  clearInterval(_recordTimerInterval);
  _recordElapsed = 0;
  if (toggleBtn) {
    toggleBtn.textContent = '⏺';
    toggleBtn.title = '开始录制';
    toggleBtn.classList.remove('recording', 'paused');
  }
  if (stopBtn) stopBtn.style.display = 'none';
  if (timerEl) timerEl.style.display = 'none';
  player.unlock();
}

// ── File input wiring ──────────────────────────────────────────────────────────
function _wireFileInput() {
  const dropZone  = document.getElementById('drop-zone');
  const fileInput = document.getElementById('file-input');

  // Drag-and-drop
  dropZone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone?.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone?.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) _handleFile(file);
  });

  // File picker
  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) _handleFile(file);
    fileInput.value = '';  // reset so same file can be re-selected
  });
}

function _handleFile(file) {
  const allowed = [
    'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/flac',
    'audio/mp4', 'audio/aac', 'audio/webm',
    'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime',
  ];
  if (!allowed.includes(file.type) && !file.name.match(/\.(mp3|wav|ogg|flac|m4a|aac|webm|mp4|mov|mkv)$/i)) {
    alert('Unsupported file type. Please upload an audio or video file.');
    return;
  }
  filePlayer.uploadFile(file);
}

// ── History panel toggle ────────────────────────────────────────────────────────
function _wireHistoryToggle() {
  const panel    = document.getElementById('history-panel');
  const toggle   = document.getElementById('history-toggle');
  const backdrop = document.getElementById('history-backdrop');
  if (!panel || !toggle) return;

  const isMobile = () => window.innerWidth <= 768;

  // Restore collapsed state (desktop only)
  const collapsed = localStorage.getItem('subflow_history_collapsed') === '1';
  if (collapsed && !isMobile()) {
    panel.classList.add('collapsed');
    toggle.textContent = '▸';
  }

  toggle.addEventListener('click', () => {
    if (isMobile()) {
      const isOpen = panel.classList.toggle('mobile-open');
      toggle.classList.toggle('shifted', isOpen);
      toggle.textContent = isOpen ? '✕' : '☰';
      backdrop?.classList.toggle('visible', isOpen);
    } else {
      const isCollapsed = panel.classList.toggle('collapsed');
      toggle.textContent = isCollapsed ? '▸' : '◂';
      localStorage.setItem('subflow_history_collapsed', isCollapsed ? '1' : '0');
    }
  });

  // Close on backdrop click (mobile)
  backdrop?.addEventListener('click', () => {
    panel.classList.remove('mobile-open');
    toggle.classList.remove('shifted');
    toggle.textContent = '☰';
    backdrop.classList.remove('visible');
  });

  // Set initial mobile state
  if (isMobile()) {
    toggle.textContent = '☰';
  }
}

// ── Vocab panel toggle (mobile) ─────────────────────────────────────────────────
function _wireVocabToggle() {
  const vocabPanel = document.getElementById('vocab-panel');
  const toggleBtn  = document.getElementById('vocab-toggle-btn');
  if (!vocabPanel || !toggleBtn) return;

  toggleBtn.addEventListener('click', () => {
    const isOpen = vocabPanel.classList.toggle('open');
    toggleBtn.classList.toggle('open', isOpen);
    toggleBtn.textContent = isOpen ? 'Keywords ▾' : 'Keywords ▴';
  });

  // Also toggle via panel header tap on mobile
  const panelHeader = vocabPanel.querySelector('.panel-header');
  panelHeader?.addEventListener('click', () => {
    if (window.innerWidth > 768) return;
    const isOpen = vocabPanel.classList.toggle('open');
    toggleBtn.classList.toggle('open', isOpen);
    toggleBtn.textContent = isOpen ? 'Keywords ▾' : 'Keywords ▴';
  });
}

// ── Start ──────────────────────────────────────────────────────────────────────
init();
