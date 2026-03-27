/**
 * Real-time mode controller.
 * Captures mic audio from the browser via WebAudio API,
 * streams PCM to the server via WebSocket, receives transcription results.
 */
import { SubFlowWS } from './ws.js?v=16';
import { LyricsRenderer } from './lyrics.js?v=16';
import { VocabPanel } from './vocab-panel.js?v=16';
import { DictPopup } from './dict-popup.js?v=16';

const TARGET_SAMPLE_RATE = 16000;

export class RealtimeController {
  constructor() {
    this._ws         = null;
    this._lyrics     = null;
    this._vocab      = null;
    this._active     = false;
    this._hasPartial = false;
    this._totalTimeSent = 0;
    this._recordingStartOffset = 0;

    // Mic state
    this._micStream  = null;   // MediaStream
    this._audioCtx   = null;   // AudioContext
    this._workletNode = null;  // AudioWorkletNode
    this._micOn      = false;

    // Recording state
    this._recorder      = null;   // MediaRecorder
    this._recordChunks  = [];     // recorded Blob chunks
    this._recordState   = 'idle'; // 'idle' | 'recording' | 'paused'
    this._paused        = false;  // pause flag for PCM sending
  }

  mount({ lyricsContainer, vocabPanel }) {
    this._lyrics = new LyricsRenderer(lyricsContainer);
    this._vocab  = new VocabPanel(vocabPanel);
    this._dictPopup = new DictPopup();

    // Double-click a word → show dictionary popup
    this._lyrics.onWordDblClick((el, word) => this._dictPopup.show(el, word));

    // Active line changes → sync vocab panel highlight
    this._lyrics.onActiveChange((idx, segId) => {
      if (segId != null && this._vocab) this._vocab.highlightSegment(segId);
    });

    // Click a vocab card → jump to that subtitle line
    this._vocab.onJumpToSegment((segId) => {
      const idx = this._lyrics.lines.findIndex(l => l.id === segId);
      if (idx !== -1) this._lyrics.setActive(idx);
    });
  }

  /**
   * Get segments for saving to history.
   * @param {boolean} includePartials — if true, include partial (unconfirmed) lines too
   * @param {boolean} onlyRecorded — if true, only return segments from the current recording, with times shifted to 0
   */
  getSegments(includePartials = false, onlyRecorded = false) {
    if (!this._lyrics) return [];
    return this._lyrics.lines
      .filter(l => includePartials || !l.el.classList.contains('partial'))
      .filter(l => !onlyRecorded || !l._beforeRecord)
      .map(l => {
        const text = l.el.querySelector('.line-text')?.textContent || '';
        if (!text.trim()) return null;  // skip empty lines
        
        let segStart = l.start;
        let segEnd = l.end;
        let words = l.words || [];

        if (onlyRecorded) {
          segStart = Math.max(0, (segStart || 0) - this._recordingStartOffset);
          segEnd   = Math.max(0, (segEnd || 0) - this._recordingStartOffset);
          words = words.map(w => ({
            ...w,
            start: Math.max(0, (w.start || 0) - this._recordingStartOffset),
            end: Math.max(0, (w.end || 0) - this._recordingStartOffset)
          }));
        }

        const seg = { id: l.id, start: segStart, end: segEnd, text, words };
        const transEl = l.el.querySelector('.line-translation');
        if (transEl) seg.translation = transEl.textContent;
        return seg;
      })
      .filter(Boolean);
  }

  start() {
    if (this._active) return;
    this._active = true;
    this._hasPartial = false;
    this._totalTimeSent = 0;
    this._connectWS();
  }

  stop() {
    this._active = false;
    this._stopMic();
    this._ws?.close();
    this._ws = null;
    this._setStatus('idle', 'Stopped');
    document.querySelector('.pulse-dot')?.classList.remove('active');
  }

  /** Toggle mic on/off. Returns new mic state. */
  async toggleMic() {
    if (this._micOn) {
      this._stopMic();
      return false;
    } else {
      await this._startMic();
      return this._micOn;
    }
  }

  /** Start mic with a specific device ID (from enumerateDevices). */
  async selectDevice(deviceId) {
    const wasOn = this._micOn;
    if (wasOn) this._stopMic();
    this._preferredDeviceId = deviceId;
    if (wasOn) await this._startMic();
  }

  // ── Mic capture ──────────────────────────────────────────────────────

  async _startMic(deviceId) {
    const id = deviceId || this._preferredDeviceId;
    try {
      const constraints = {
        audio: {
          sampleRate: { ideal: TARGET_SAMPLE_RATE },
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          ...(id ? { deviceId: { exact: id } } : {}),
        },
      };
      this._micStream = await navigator.mediaDevices.getUserMedia(constraints);

      // Use default sample rate (hardware native, e.g. 48kHz on mobile).
      // Forcing 16kHz can cause MediaStreamSource to produce silence on some devices.
      // The AudioWorklet handles downsampling to 16kHz.
      this._audioCtx = new AudioContext();
      if (this._audioCtx.state === 'suspended') {
        await this._audioCtx.resume();
      }
      const source = this._audioCtx.createMediaStreamSource(this._micStream);

      await this._audioCtx.audioWorklet.addModule('/js/mic-worklet.js?v=16');
      this._workletNode = new AudioWorkletNode(this._audioCtx, 'mic-processor');

      this._workletNode.port.onmessage = (e) => {
        if (e.data.type === 'audio') {
          this._sendAudio(e.data.samples);
        }
      };

      source.connect(this._workletNode);
      // Do NOT connect to destination — we don't want to play the mic back

      this._micOn = true;
      this._setStatus('listening', 'Listening…');
      document.querySelector('.pulse-dot')?.classList.add('active');
      console.log('[SubFlow] Mic started, sampleRate:', this._audioCtx.sampleRate);
    } catch (err) {
      console.error('[SubFlow] Mic error:', err);
      this._setStatus('error', 'Mic access denied');
      this._micOn = false;
    }
  }

  _stopMic() {
    this._workletNode?.disconnect();
    this._workletNode = null;
    this._micStream?.getTracks().forEach(t => t.stop());
    this._micStream = null;
    if (this._audioCtx && this._audioCtx.state !== 'closed') {
      this._audioCtx.close();
    }
    this._audioCtx = null;
    this._micOn = false;
    document.querySelector('.pulse-dot')?.classList.remove('active');
  }

  _sendAudio(float32Array) {
    if (this._paused) return;
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    // Send raw PCM float32 as binary
    this._ws._ws.send(float32Array.buffer);
    this._totalTimeSent += float32Array.length / TARGET_SAMPLE_RATE;
  }

  // ── Recording ────────────────────────────────────────────────────────

  /** Start recording audio via MediaRecorder. Mic must be on. */
  startRecording() {
    if (!this._micStream || !this._micOn) return false;
    if (this._recordState !== 'idle') return false;

    this._recordChunks = [];
    this._recordingStartOffset = this._totalTimeSent;
    // Mark existing lyrics as before-record so we don't save them in the recording session
    if (this._lyrics) {
      this._lyrics.lines.forEach(l => { l._beforeRecord = true; });
    }

    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus' : 'audio/webm';
    this._recorder = new MediaRecorder(this._micStream, { mimeType });
    this._recorder.ondataavailable = (e) => {
      if (e.data.size > 0) this._recordChunks.push(e.data);
    };
    this._recorder.start(1000); // collect chunks every 1s
    this._recordState = 'recording';
    this._paused = false;
    console.log('[SubFlow] Recording started');
    return true;
  }

  /** Pause recording + pause ASR streaming. */
  pauseRecording() {
    if (this._recordState !== 'recording') return;
    this._recorder?.pause();
    this._paused = true;
    this._recordState = 'paused';
    console.log('[SubFlow] Recording paused');
  }

  /** Resume recording + resume ASR streaming. */
  resumeRecording() {
    if (this._recordState !== 'paused') return;
    this._recorder?.resume();
    this._paused = false;
    this._recordState = 'recording';
    console.log('[SubFlow] Recording resumed');
  }

  /** Stop recording and return the audio Blob. */
  stopRecording() {
    return new Promise((resolve) => {
      if (this._recordState === 'idle' || !this._recorder) {
        resolve(null);
        return;
      }
      this._recorder.onstop = () => {
        const blob = new Blob(this._recordChunks, { type: this._recorder.mimeType });
        this._recordChunks = [];
        this._recordState = 'idle';
        this._paused = false;
        console.log('[SubFlow] Recording stopped, blob size:', blob.size);
        resolve(blob);
      };
      this._recorder.stop();
    });
  }

  get recordState() { return this._recordState; }

  // ── WebSocket ────────────────────────────────────────────────────────

  _connectWS() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url   = `${proto}//${location.host}/ws/realtime`;

    this._ws = new SubFlowWS(url, {
      onOpen:    ()  => this._onOpen(),
      onMessage: (d) => this._onMessage(d),
      onClose:   ()  => this._onClose(),
      onError:   ()  => this._setStatus('error', 'Connection error'),
    });

    this._ws.connect();
    this._setStatus('connecting', 'Connecting…');
  }

  async _onOpen() {
    // WS connected — update status, but don't auto-start mic.
    // Mic requires a user gesture (click) for getUserMedia permission.
    this._setStatus('ready', 'Ready — click 🎙 to start');
  }

  _onClose() {
    if (this._active) {
      this._setStatus('reconnecting', 'Reconnecting…');
      document.querySelector('.pulse-dot')?.classList.remove('active');
    }
  }

  _onMessage(msg) {
    if (!msg || msg.type !== 'realtime') return;

    if (msg.event === 'segment') {
      const seg = msg.data;
      if (seg.replaces != null) {
        this._lyrics.replaceLine(seg.replaces, seg);
      } else if (this._hasPartial) {
        this._lyrics.confirmLastPartial(seg);
        this._hasPartial = false;
      } else {
        this._lyrics.addLine(seg, false);
      }
      if (this._vocab) this._vocab.processSegment(seg);
    }

    if (msg.event === 'partial') {
      const text = msg.data?.text;
      if (!text) return;
      const partialSeg = { id: Date.now(), text, start: null, end: null, is_partial: true };
      if (this._hasPartial) {
        this._lyrics.addLine(partialSeg, true);
      } else {
        this._lyrics.addLine(partialSeg, false);
        this._hasPartial = true;
      }
    }

    if (msg.event === 'refined') {
      const data = msg.data;
      if (data.replaces && data.replaces.length > 0) {
        this._lyrics.replaceLines(data.replaces, data);
        if (this._vocab) this._vocab.processSegment(data);
      }
    }

    if (msg.event === 'translation') {
      const data = msg.data;
      if (data.segId != null && data.translation) {
        this._lyrics.updateTranslation(data.segId, data.translation);
      }
    }

    if (msg.event === 'status') {
      const state = msg.data?.state;
      if (state === 'listening') this._setStatus('listening', 'Listening…');
    }

    if (msg.event === 'error') {
      const errMsg = msg.data?.message || 'Audio error';
      this._setStatus('error', errMsg);
      console.error('[SubFlow] Real-time error:', errMsg);
    }
  }

  _setStatus(state, text) {
    const statusEl = document.getElementById('status-text');
    const dot      = document.querySelector('.pulse-dot');
    if (statusEl) statusEl.textContent = text;
    if (dot) {
      dot.classList.toggle('active', state === 'listening');
    }
  }
}
