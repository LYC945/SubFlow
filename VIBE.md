# SubFlow — Vibe Coding Doc

> Phase 1: ASR pipeline + subtitle UI. Phase 2: NLP vocab + CEFR. Phase 3: systemd deployment. Phase 4: Two-pass refinement + translation.
> Last updated: 2026-03-24

---

## Tech Stack

| Layer    | Tech                                        |
| -------- | ------------------------------------------- |
| Backend  | FastAPI + Uvicorn, Python 3.13              |
| ASR (fast)    | NeMo Parakeet CTC 0.6B — low-latency first pass |
| ASR (refine)  | faster-whisper medium — high-accuracy second pass |
| Translation   | deep-translator (Google) EN→ZH             |
| NLP      | spaCy (en_core_web_sm) + cefrpy (CEFR)     |
| Dict     | NLTK WordNet + ECDICT (中英)                |
| Audio    | sounddevice (PortAudio), asyncio queue      |
| Frontend | Vanilla HTML5 + ES6 Modules + CSS3          |
| GPU      | NVIDIA RTX 2060 6GB, CUDA 12               |
| Deploy   | systemd service, Tailscale network          |

No build step. No framework. No bundler.

---

## Project Structure

```
myasr/
├── server/
│   ├── main.py            # FastAPI app, routes, WebSocket handlers
│   ├── config.py           # Pydantic Settings (.env support)
│   ├── models.py           # Pydantic data models
│   ├── audio_capture.py    # AudioStream (sounddevice → asyncio queue)
│   ├── asr_realtime.py     # Two-pass transcription loop (parakeet fast + whisper refine)
│   ├── asr_file.py         # File transcription (thread pool, dispatch)
│   ├── asr_whisperx.py     # WhisperX engine: batched inference + forced alignment
│   ├── translate.py        # EN→ZH translation (deep-translator / Google)
│   ├── nlp.py              # spaCy + cefrpy CEFR word classification
│   ├── dictionary.py       # WordNet definition lookup
│   └── dict_zh.py          # ECDICT Chinese definitions
├── frontend/
│   ├── index.html          # SPA shell
│   ├── css/
│   │   ├── main.css        # Layout, topbar, bottom bar, themes
│   │   ├── panel.css       # Vocab panel
│   │   └── lyrics.css      # Apple Music subtitle scroller
│   └── js/
│       ├── app.js          # Entry, mode switching
│       ├── ws.js           # WebSocket client, auto-reconnect
│       ├── realtime.js     # Real-time controller + recording (MediaRecorder)
│       ├── fileplayer.js   # File upload/playback controller
│       ├── lyrics.js       # Subtitle renderer (with translation display)
│       ├── vocab-panel.js  # Vocab panel (CEFR keywords + definitions)
│       ├── history-panel.js # History panel (left sidebar)
│       ├── dict-popup.js   # Dictionary popup
│       └── settings.js     # Settings, localStorage, theme
├── tests/
│   ├── test_backend.py     # pytest: REST + WebSocket integration
│   └── test_e2e.py         # Manual E2E script
├── scripts/
│   ├── setup.sh
│   ├── download_models.sh
│   ├── start.sh            # Startup with LD_PRELOAD for NeMo
│   └── subflow.service     # systemd unit file
├── data/                   # Output dir
├── requirements.txt
└── VIBE.md                 # ← You are here
```

---

## API Surface

### REST

| Method | Path                       | Purpose                              |
| ------ | -------------------------- | ------------------------------------ |
| GET    | `/`                        | Serve index.html                     |
| GET    | `/api/audio-devices`       | List input devices (+ loopback)      |
| POST   | `/api/audio-source`        | Set active device `{device_index}`   |
| POST   | `/api/transcribe`          | Upload file → returns `{job_id}`     |
| GET    | `/api/lookup?word=X`       | Full dictionary entry (WordNet + ZH) |
| GET    | `/api/history`             | List all sessions (metadata)         |
| GET    | `/api/history/{sid}`       | Load full session by ID              |
| POST   | `/api/history`             | Save session (text only)             |
| POST   | `/api/history/upload`      | Save session with audio file (multipart) |
| GET    | `/api/history/{sid}/audio` | Stream session audio file            |
| DELETE | `/api/history/{sid}`       | Delete session                       |

### WebSocket

| Path                  | Direction | Purpose                                          |
| --------------------- | --------- | ------------------------------------------------ |
| `/ws/realtime`        | ← Server | `status`, `segment`, `partial`, `refined`, `ping` |
| `/ws/realtime`        | → Client | `{"action": "stop"}`                              |
| `/ws/file/{job_id}`   | ← Server | `progress`, `transcript`, `error`                 |

---

## Core Architecture

### Real-time Pipeline (Two-Pass)

```
Browser mic → getUserMedia + AudioWorklet (resamples to 16kHz)
           → binary PCM float32 via WebSocket
           → server audio queue (per-client)
           ┌──────────────────────────────────────────────┐
           │  Pass 1 — Fast (Parakeet CTC)                │
           │  rolling buffer (5s window)                   │
           │  → partial at ~2.5s (greedy)                  │
           │  → confirmed segment at 5s                    │
           │  → immediately sent to frontend               │
           └──────────┬───────────────────────────────────┘
                      │ accumulate segments + audio
                      │ silence detection at buffer tail
                      ▼
           ┌──────────────────────────────────────────────┐
           │  Pass 2 — Refine (faster-whisper, async)     │
           │  trigger: ≥3 segs + silence OR ≥6 segs       │
           │  → whisper beam_size=5, vad_filter=True       │
           │  → EN→ZH translation (Google)                 │
           │  → send 'refined' event (replaces fast segs)  │
           └──────────────────────────────────────────────┘
```

- **Browser capture**: AudioWorklet with linear resampling to 16kHz
- **Per-client**: each WS connection gets its own audio queue + transcription task
- **Pass 1 (Parakeet)**: fast CTC transcription every 5s, partial at 2.5s
- **Pass 2 (Whisper)**: async refinement triggered by silence detection at sentence boundaries
- **Silence detection**: RMS of last 0.3s of audio buffer < threshold → speaker paused → sentence boundary
- **Translation**: after refinement, Google Translate EN→ZH on the refined text
- **Frontend**: refined segments replace multiple fast segments in-place, with translation below
- **Recording**: browser-side MediaRecorder (webm/opus) in parallel, supports pause/resume, saved to history with audio

### Recording Feature

```
Browser mic → MediaStream ──┬── AudioWorklet → PCM → WebSocket (ASR)
                            └── MediaRecorder → webm/opus Blob
                                               ↓ (on stop)
                                         FormData upload → /api/history/upload
                                               ↓
                                         data/history/{id}.webm + {id}.json
```

- **Start/Pause/Stop** buttons in realtime overlay
- MediaRecorder runs from the same MediaStream (no extra mic permission)
- Pause also stops PCM streaming to server (pauses transcription)
- Stop → upload audio blob + segments to server → saved to history
- History entries with audio support playback via file mode player

### File Pipeline

```
Upload → /tmp/subflow_{job_id}{ext}
       → background task: faster-whisper with word_timestamps=True
       → progress updates via WS (0.5s interval)
       → final transcript with word-level timing
       → job kept in memory 5min for playback sync
```

### Model Management

- **Two models loaded at startup**: Parakeet (fast) + faster-whisper (refine)
- Singleton pattern with async double-checked locking for each
- Startup: pre-load both models + translator warmup
- CUDA → float16, fallback → CPU/int8
- Pre-loads nvidia cuBLAS via ctypes
- Refine model is independent — loaded via `get_refine_model()`, skipped if `REFINE_ENABLED=false`

---

## Frontend Architecture

### Mode Switching

Two modes: **Real-time** and **File**. Tab-based switching in topbar.

- Real-time: connects WS, shows pulse-dot status overlay
- File: shows upload zone (drag-drop), player controls after upload

### Lyrics Renderer (Apple Music Style)

- Distance-based styling from active line:
  - Active: opacity 1, scale 1.04
  - ±1: opacity 0.5, scale 0.98
  - ±2: opacity 0.3, blur 0.5px
  - Rest: opacity 0.15, blur 1.5px
- Native `overflow-y: auto` scrolling (hidden scrollbar) — user can scroll manually
- Auto-scroll pauses on manual scroll, resumes after 4s idle
- Per-line play button (▶) on hover left side — replaces old click-to-seek on entire line
- Edge fade via CSS mask gradient
- `setActiveByTime(t)`: binary search for file playback sync

### Settings (localStorage)

```
{ difficulty: 0-5, theme: "dark"|"light", model: "small", deviceIdx: null }
```

- Difficulty slider → CEFR level (A1–C2) → vocab filter threshold
- Theme toggle → `data-theme` attribute on `<html>`
- Audio source selector → POST `/api/audio-source`

### Theming

- CSS Variables: `--bg`, `--text-primary`, `--accent` (#4ecdc4 teal)
- Dark default, light via toggle
- CEFR badges: A1=green, A2=blue, B1=yellow, B2=orange, C1=red, C2=purple

---

## Config Reference

Key settings in `server/config.py` (overridable via `.env`):

```
# Fast ASR (Pass 1)
ASR_ENGINE           = "parakeet"   # "parakeet" | "whisper" | "whisperx"
PARAKEET_MODEL       = "nvidia/parakeet-ctc-0.6b"
PARAKEET_DEVICE      = "cuda"       # "cuda" or "cpu" (GPU显存不够时用cpu)

# Whisper (used as refine model and standalone)
WHISPER_MODEL        = "medium"
WHISPER_DEVICE       = "cuda"
WHISPER_COMPUTE_TYPE = "float16"

# WhisperX (file mode)
WHISPERX_MODEL       = "medium"     # tiny/base/small/medium/large-v2/large-v3
WHISPERX_BATCH_SIZE  = 16           # batch size for file transcription
WHISPERX_COMPUTE_TYPE = "float16"

# Two-pass refinement (Pass 2)
REFINE_ENABLED       = true         # enable/disable refinement pass
REFINE_MODEL         = "medium"     # faster-whisper model for refinement
REFINE_DEVICE        = "cuda"
REFINE_COMPUTE_TYPE  = "float16"
REFINE_AFTER_SEGMENTS = 3           # min fast segments before triggering refine
REFINE_MAX_SEGMENTS  = 6            # force refine after this many (even without silence)
REFINE_SILENCE_TAIL  = 0.3          # seconds of tail audio to check for silence
REFINE_SILENCE_THRESHOLD = 0.012    # RMS threshold for silence detection

# Translation
TRANSLATE_ENABLED    = true         # enable EN→ZH translation after refinement
TRANSLATE_PROVIDER   = "google"     # via deep-translator

# Audio
AUDIO_SAMPLE_RATE    = 16000
CHUNK_DURATION       = 0.5          # seconds per audio chunk
BUFFER_DURATION      = 5.0          # seconds before transcription
VAD_THRESHOLD        = 0.3
VAD_MIN_SILENCE_MS   = 500
HOST                 = "0.0.0.0"
PORT                 = 8000
```

### ASR Engine Comparison

| 指标 | parakeet (default) | whisper | **whisperx** |
|------|-------------------|---------|--------------|
| 实时速度 | 最快 | 中 | 中（同 whisper） |
| 文件转写速度 | 快 | 1x | **2–4x 更快**（批处理） |
| 词级时间戳 | 无 | ±200–500ms | **±20ms**（强制对齐） |
| 幻听过滤 | 无 | 黑名单 | VAD 预过滤 + 黑名单 |
| VRAM | ~2GB | ~3GB | ~3GB + ~300MB (align) |
| 推荐场景 | 实时对话 | 通用 | **文件转写 + 精确字幕** |

WhisperX 的词级时间戳精度来自 wav2vec2 强制对齐（首次文件转写时懒加载，~100MB），
适合需要精确逐词高亮的场景。实时模式下 WhisperX 不做对齐，性能与 whisper 相当。

---

## Deployment

### systemd service

```bash
# Install
sudo cp scripts/subflow.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now subflow

# Manage
sudo systemctl status subflow       # check status
sudo systemctl restart subflow      # restart after code changes
journalctl -u subflow -f            # tail logs

# Stop
sudo systemctl stop subflow
```

### Tailscale access

Server binds `0.0.0.0:8000`. Access via Tailscale HTTPS (MagicDNS):
```
https://odc1xxxm.tailc68d5c.ts.net/
```

> **⚠️ HTTPS is required** — `getUserMedia()` (mic capture) only works on secure origins. Direct IP (`http://100.76.49.4:8000`) has no TLS cert and will fail to open the mic.

### LD_PRELOAD note

NeMo/Parakeet requires a newer libstdc++ than system default.
`scripts/start.sh` auto-detects and sets `LD_PRELOAD` from miniforge3.

---

## Testing

### pytest (需要 server 运行在 localhost:8000)

```bash
python -m pytest tests/test_backend.py -v
```

9 个测试:
1. GET `/` 返回 HTML
2. CSS 静态文件
3. JS 静态文件
4. `/api/audio-devices` 返回设备列表
5. `/api/audio-source` 无效设备返回 404
6. `/api/transcribe` 上传返回 job_id
7. WS `/ws/file/{job_id}` 收到 transcript
8. WS `/ws/realtime` 连接成功（无麦则 skip）
9. Whisper 模型加载

### E2E 手动测试

```bash
python tests/test_e2e.py
```

列出设备 → 文件全流程 → 实时连接

---

## Key Design Decisions

1. **Thread-safe audio**: sounddevice callback → `run_coroutine_threadsafe` → asyncio queue
2. **Two-pass ASR**: fast Parakeet for instant feedback → async Whisper refinement for accuracy. User sees text immediately, it gets silently upgraded.
3. **Silence-based segmentation**: refinement triggered at natural sentence boundaries (speaker pauses), not arbitrary time windows. Ensures complete semantic coverage for translation.
4. **Lightweight partial + no overlap**: 5s buffer, greedy partial at 2.5s for quick feedback, full-quality confirmed at 5s; no overlap between buffers
5. **Per-client transcription**: each WS connection gets its own audio queue + transcription task
6. **Dual singleton models**: Parakeet and Whisper loaded independently, both with async double-checked locking
7. **No build step**: ES6 modules native in browser, zero tooling overhead
8. **Job memory store**: in-memory dict, 5min TTL, enables playback sync
9. **Three-layer silence filter**: RMS energy gate → `no_speech_threshold` → hallucination blacklist (VAD disabled for realtime — too aggressive on laptop mic)
10. **Browser-side recording**: MediaRecorder from same MediaStream as ASR input — no extra permissions, parallel capture, pause syncs both recording and transcription

---

## NLP + Vocabulary Pipeline (Phase 2)

### Flow

```
Segment text → spaCy tokenize + POS tag
            → cefrpy CEFR level (A1–C2) per token
            → filter: content words only (nouns/verbs/adj/adv)
            → filter: above user's difficulty threshold
            → deduplicate by lemma
            → WordNet definition lookup
            → attach vocab[] to segment JSON
            → frontend VocabPanel renders keyword cards
```

### Segment JSON (with vocab)

```json
{
  "id": 5,
  "text": "The ephemeral nature of happiness is ubiquitous",
  "start": 12.0,
  "end": 15.0,
  "is_partial": false,
  "vocab": [
    {"word": "ephemeral", "lemma": "ephemeral", "level": "C2", "definition": "lasting a very short time"},
    {"word": "ubiquitous", "lemma": "ubiquitous", "level": "C2", "definition": "being present everywhere at once"}
  ]
}
```

### CEFR Mapping

cefrpy returns float 1.0–6.0: `1=A1, 2=A2, 3=B1, 4=B2, 5=C1, 6=C2`

### Threshold

Default threshold = B1 (index 2). Words at A1/A2 are skipped.
User adjustable via difficulty slider (stored in localStorage).

## Future Hooks

- `/ws/file/{job_id}` ready for `{"action": "seek", "time": 12.5}`
- Model hot-swap UI ready, backend needs async reload
- Word timestamps already returned (file mode)
- Translation provider swappable via `TRANSLATE_PROVIDER` config (currently only Google)
- Refinement model configurable independently from fast model
- Translation can be disabled per-session via future settings toggle

---

## Changelog

### 2026-03-25 — Parakeet CTC → TDT upgrade + sentence boundary fix

**Problem:** Previous optimization (buffer 5s→3s, aggressive silence detection) caused sentences to be split mid-phrase. 3s buffer too short for normal speech, resulting in fragmented/incorrect transcription.

**Solution: Model upgrade + config revert**
1. **Parakeet CTC → TDT (`parakeet-tdt-0.6b-v2`)** — TDT (Token-and-Duration Transducer) outputs text with automatic punctuation and capitalization. Sentence boundaries are now detectable from punctuation (`.`, `?`, `!`) instead of relying on fixed time windows.
2. **Word-level timestamps** — TDT provides per-word start/end times, enabling word-by-word highlighting in real-time mode (previously Whisper-only in file mode).
3. **Punctuation-based refinement trigger** — `_has_sentence_end()` checks if TDT output ends with sentence punctuation, used alongside silence detection to trigger refinement at natural sentence boundaries.
4. **Config reverted**: buffer 3s→4s, silence tail 0.15→0.3s, threshold 0.008→0.012, refine segments 2→3 min / 4→6 max.
5. **Model loading**: `EncDecCTCModelBPE` → `nemo_asr.models.ASRModel` (generic loader handles TDT).

**Modified files:** `server/config.py`, `server/asr_realtime.py`

---

### 2026-03-25 — Fast speech transcription optimization

**Problem:** Fast speech was poorly transcribed by Parakeet CTC (Pass 1), and the incorrect text was then discarded by the refinement mechanism, causing content loss.

**Root causes & fixes:**
1. **Refinement `vad_filter=True` → `False`** — Silero VAD was incorrectly discarding fast speech audio during refinement, causing segments to vanish
2. **Removed duplicate text skip** — When Parakeet produced identical text for consecutive buffers, the segment ID wasn't registered, breaking refinement's `replaces` list. Now all segments are sent to frontend regardless of duplication
3. **`no_speech_prob` threshold 0.7 → 0.5** — Reduced false positives in both Pass 1 and refinement
4. **Buffer 5s → 3s** — Shorter window reduces mid-sentence truncation on fast speech
5. **Refine trigger: 3 → 2 segments, max 6 → 4** — Faster refinement cycle (6-8s instead of 15-30s)
6. **Silence detection: tail 0.3 → 0.15s, threshold 0.012 → 0.008** — Detects shorter pauses typical of fast speakers

**Modified files:** `server/config.py`, `server/asr_realtime.py`

---

### 2026-03-24 — Two-pass refinement + translation

**Architecture change:** Real-time ASR now uses a two-pass pipeline.

**Pass 1 (fast, Parakeet):** Unchanged 5s rolling buffer → immediate display.

**Pass 2 (refine, faster-whisper):** Accumulates audio across multiple fast segments, detects sentence boundaries via silence detection (RMS of last 0.3s), then asynchronously re-transcribes with whisper (beam_size=5, vad_filter=True) for higher accuracy. Refined text replaces the fast segments in the frontend.

**Silence detection for audio segmentation:**
- After each Parakeet segment, check if the tail 0.3s of audio has RMS below threshold (0.012)
- Silence = speaker paused = natural sentence/phrase boundary
- Trigger refinement when: `≥3 segments AND silence detected` OR `≥6 segments` (forced)
- This ensures refinement covers complete semantic units, not truncated sentences

**Translation (EN→ZH):** After refinement, text is translated via Google Translate (deep-translator). Translation displayed below the refined subtitle line in muted/smaller font.

**New frontend event `refined`:**
```json
{
  "type": "realtime",
  "event": "refined",
  "data": {
    "replaces": [3, 4, 5],
    "text": "The refined English text covering full sentence.",
    "translation": "覆盖完整句意的中文翻译。",
    "start": 10.0,
    "end": 25.0,
    "vocab": [...]
  }
}
```

**New/modified files:**
- `server/asr_realtime.py` — rewritten: dual model loading (`get_model()` + `get_refine_model()`), silence detection (`_detect_silence()`), refinement accumulator, async `_trigger_refinement()` with translation
- `server/translate.py` — **new**: EN→ZH translation module (deep-translator + Google)
- `server/config.py` — added `REFINE_*` and `TRANSLATE_*` settings
- `server/main.py` — `send_refined` callback, pre-load refine model + translator at startup
- `frontend/js/realtime.js` — handles `refined` event
- `frontend/js/lyrics.js` — `replaceLines()` method: merges multiple fast segments into one refined line with translation display
- `frontend/css/lyrics.css` — `.line-translation` styling, `.refined` class

**Dependencies:** `deep-translator>=1.11.0` added to `requirements.txt`.

---

### 2026-03-24 — Recording with real-time transcription

**New feature:** Record audio during real-time transcription, with start/pause/stop controls. Recordings saved to history with audio for later playback.

**Recording flow:**
1. Click ⏺ to start recording (auto-enables mic if needed)
2. Browser MediaRecorder captures webm/opus from same MediaStream
3. PCM streaming to server continues in parallel (real-time ASR works normally)
4. Click ⏸ to pause recording + ASR streaming; click again to resume
5. Click ⏹ to stop — audio blob + transcript segments uploaded to `/api/history/upload`
6. Session appears in history panel with audio playback support

**New API endpoint:** `POST /api/history/upload` — accepts multipart form: audio file + segments JSON + duration. Uses existing `save_session()` to persist.

**New/modified files:**
- `frontend/index.html` — record controls (⏺/⏸/⏹ buttons + timer)
- `frontend/js/realtime.js` — `startRecording()`, `pauseRecording()`, `resumeRecording()`, `stopRecording()` using MediaRecorder API; `_paused` flag stops PCM sending
- `frontend/js/app.js` — `_wireRecordControls()`: manages record state machine, timer, upload on stop
- `frontend/js/history-panel.js` — `addEntryWithAudio()`: FormData upload with audio blob
- `frontend/css/main.css` — `.record-btn` (red pulse animation), `.record-stop-btn`, `.record-timer` styles
- `server/main.py` — `POST /api/history/upload` endpoint

---

### 2026-03-23 — WhisperX engine added

Added `ASR_ENGINE=whisperx` as a third engine option for experimental evaluation.

**New file:** `server/asr_whisperx.py` — fully self-contained WhisperX module:
- `get_model()` — async singleton loader, CUDA float16 → CPU int8 fallback
- `_transcribe_buffer()` — real-time transcription (batch_size=1, no alignment)
- `_transcribe_file()` — batched inference + forced wav2vec2 alignment

**Minimal dispatch additions** (existing engine logic unchanged):
- `server/asr_realtime.py` — `get_model()` + `_transcribe_buffer()` each gain a `whisperx` branch
- `server/asr_file.py` — `_transcribe_file_sync()` gains a `whisperx` branch

**Config additions** (`server/config.py`):
- `WHISPERX_MODEL` (default: "medium")
- `WHISPERX_BATCH_SIZE` (default: 16)
- `WHISPERX_COMPUTE_TYPE` (default: "float16")

**Dependencies:** `whisperx` added to `requirements.txt`.

To switch: set `ASR_ENGINE=whisperx` in `.env`, then `pip install whisperx`.

---

### 2026-03-22 — v10: readable scroll mode + back-to-current button

**Changes:**

1. **Readable scroll mode** — When user scrolls manually, all lyrics lines become readable: opacity raised to 0.7, blur removed, scale reset to 1. Active line stays at full opacity. Frosted-glass word effects also disabled during manual scroll. After 4 seconds idle, visual effects restore and auto-scroll resumes.

2. **Back-to-current button** — When the active (playing) line scrolls out of the visible area, a floating pill button appears at the bottom center: "↑ Current" or "↓ Current" (direction-aware). Clicking it instantly scrolls back to the active line and restores auto-scroll. Button auto-hides when the active line is visible or auto-scroll resumes.

**Modified:**
- `frontend/css/lyrics.css` — `.user-scrolling` overrides for readable lines, `.lyrics-back-btn` floating button styles
- `frontend/js/lyrics.js` — `_initBackButton()`, `_updateBackButton()`, `_hideBackButton()`, `user-scrolling` class toggle in scroll handler
- Cache bust `v=9` → `v=10` across all files

### 2026-03-22 — v9: scrollable lyrics, per-line play button, keywords scoping

**Changes:**

1. **Lyrics now support manual scrolling** — Container switched from `overflow: hidden` + CSS `translateY` to native `overflow-y: auto` with hidden scrollbar. Users can freely scroll up/down through the transcript. Auto-scroll to active line pauses when user scrolls manually, and resumes after 4 seconds of idle.

2. **Per-line play button replaces click-to-seek** — Removed the click-to-seek handler from the entire lyrics line (was conflicting with double-click word lookup). Added a `▶` play button on the left of each line, visible on hover. Clicking the button seeks playback to that segment's start time. Each line is now `display: flex` with the play button + text span.

3. **Keywords scoped to active session** — Vocab panel is now cleared when switching between Real-time and File modes. Keywords only appear when:
   - A history recording is clicked and loaded
   - A new file is transcribed
   - Real-time segments arrive with vocab data

**Modified:**
- `frontend/js/lyrics.js` — native scroll via `container.scrollTo()`, `_initScrollTracking()` for manual scroll detection, play button per line, removed line click-to-seek
- `frontend/css/lyrics.css` — `overflow-y: auto` + hidden scrollbar, removed `will-change: transform` from wrapper, `.line-play-btn` styles, `.line-text` flex child, `.lyrics-line` changed to `display: flex`
- `frontend/js/app.js` — `switchMode()` now clears vocab panel on both mode transitions
- `frontend/index.html` — cache bust `v=8` → `v=9`
- `frontend/js/realtime.js` — cache bust `v=8` → `v=9`
- `frontend/js/fileplayer.js` — cache bust `v=8` → `v=9`

### 2026-03-17 — UX improvements: frosted glass, history panel, favorites

**Changes:**

1. **Word lookup changed to double-click** — Single click on subtitle words no longer opens dictionary (was interfering with playback seek). Double-click now triggers the dictionary popup.

2. **Favorited words visual upgrade** — Favorited vocab cards now have a thicker accent border (3px), stronger tinted background, and a ★ star icon in the word row.

3. **Frosted glass word highlight** — Complete redesign of word-level playback tracking. Words reveal left-to-right like a reading cursor:
   - Future (unspoken) words: blurred (2.5px) + dimmed (30% opacity)
   - Past (spoken) words: clear, full opacity
   - Current word: clear + scale(1.12) + accent color
   - Smooth 0.25s transitions with spring easing on scale
   - Only active on lines with word timestamps (Whisper); Parakeet falls back gracefully

4. **History panel (left sidebar)** — New collapsible left panel showing past sessions:
   - Two sections: "Real-time" and "File"
   - File sessions saved with filename + duration + segment count
   - Realtime sessions saved when switching to file mode
   - Each entry shows date, metadata, and text preview
   - Delete individual entries with × button
   - Persisted in localStorage (max 50 entries)
   - Collapsible with toggle button, state persisted

**New files:**
- `frontend/js/history-panel.js` — `HistoryPanel` class
- `frontend/css/history.css` — left sidebar styling

**Modified:**
- `frontend/js/lyrics.js` — `onWordDblClick()` (renamed), `setActiveWord()` now classifies past/active/future
- `frontend/js/fileplayer.js` — `onTranscriptLoaded()` callback, `_lastFilename` tracking
- `frontend/js/realtime.js` — `getSegments()` method for history saving
- `frontend/js/app.js` — imports `HistoryPanel`, wires save hooks + toggle
- `frontend/css/lyrics.css` — frosted glass word CSS (`.word-past`, `.word-active`, `.word-future`)
- `frontend/css/panel.css` — enhanced `.favorited` styling with star icon
- `frontend/index.html` — history panel HTML + CSS link

### 2026-03-17 — Word-level dictionary, vocab auto-scroll, word highlight

**Three new features:**

1. **Click word → dictionary popup** — Subtitle text now renders as individual `<span class="word">` elements. Clicking any word fetches full WordNet definitions (all synsets + POS + examples + Chinese) from new `GET /api/lookup` endpoint and shows a floating popup.

2. **Vocab panel auto-scroll** — Keywords panel now auto-scrolls to highlight cards matching the currently playing segment. Uses `onActiveChange` callback from lyrics renderer. Respects user manual scroll.

3. **Per-word playback highlight** — During file playback with word timestamps (Whisper), the currently spoken word is highlighted with `scale(1.1)` and full opacity while other words dim to 50%. Graceful fallback when no word timestamps (Parakeet).

**New files:**
- `frontend/js/dict-popup.js` — `DictPopup` class: fetch, position, render, dismiss
- `frontend/css/dict-popup.css` — popup styling with dark/light support

**Modified:**
- `frontend/js/lyrics.js` — word-level spans (`_renderWords`), `setActiveWord()`, `onWordClick()`, `onActiveChange()`
- `frontend/js/fileplayer.js` — wires dictionary popup, vocab highlight, word highlight into playback loop
- `frontend/js/realtime.js` — wires dictionary popup + vocab highlight
- `frontend/js/vocab-panel.js` — `highlightSegment(segmentId)` method
- `frontend/css/lyrics.css` — `.word`, `.word-active`, `.has-word-timestamps` CSS
- `frontend/css/panel.css` — `.segment-active` card highlight
- `server/dictionary.py` — `lookup_full()` returns all synsets (no 120-char cap)
- `server/main.py` — `GET /api/lookup` endpoint

### 2026-03-16 — Browser mic capture (architecture change)

- **Audio capture moved from server to browser** — any device (phone/laptop) can now use its own mic
- `mic-worklet.js` — AudioWorklet processor with linear resampling to 16kHz
- `realtime.js` — getUserMedia capture, mic toggle button, device selector, sends binary PCM via WS
- `main.py` — `/ws/realtime` now receives binary audio from client (no more server-side sounddevice for realtime)
- Per-client audio queue + transcription task (replaces singleton loop)
- Mic device selector populated via `navigator.mediaDevices.enumerateDevices()`

### 2026-03-16 — Phase 3: systemd deployment + Parakeet ASR

- Switched ASR engine from Whisper to **NeMo Parakeet CTC 0.6B** (much better accuracy)
- Config: `ASR_ENGINE` toggle between `"parakeet"` and `"whisper"`
- `scripts/start.sh` — startup script with `LD_PRELOAD` for NeMo libstdc++ compat
- `scripts/subflow.service` — systemd unit: auto-start on boot, restart on failure
- Accessible via Tailscale at `https://odc1xxxm.tailc68d5c.ts.net/` (HTTPS required for mic)

### 2026-03-16 — Phase 2: NLP vocabulary pipeline

**New files:**
- `server/nlp.py` — spaCy + cefrpy: tokenize, POS-filter content words, classify CEFR level, deduplicate by lemma
- `server/dictionary.py` — NLTK WordNet: concise English definitions (capped 120 chars)

**Integration:**
- `main.py`: `_extract_vocab()` runs NLP + dictionary in thread pool; attached to every confirmed segment (realtime) and every file segment
- `main.py`: startup pre-loads spaCy/cefrpy/WordNet alongside Whisper
- `vocab-panel.js`: `processSegment()` / `processTranscript()` now live — render keyword cards with CEFR badges + definitions
- `realtime.js`: feeds segment vocab to panel on each confirmed segment
- `fileplayer.js`: feeds all segment vocab to panel after transcript loads

**Dependencies added:** spacy, cefrpy, nltk + en_core_web_sm model + WordNet data

### 2026-03-16 — Buffer 5s + no overlap (quality tuning round 2)

**Changes:**
1. **Buffer increased to 5s** — longer context improves Parakeet accuracy per segment
2. **Removed audio overlap entirely** — overlap caused duplicate/garbled words at boundaries (Parakeet CTC transcribes same audio differently in different contexts)
3. **Fixed `buffer[-0:]` bug** — Python `arr[-0:]` returns full array, not empty; buffer was never clearing, causing every segment to re-transcribe all accumulated audio
4. **Buffer now cleared with `np.array([], dtype=np.float32)`** after each transcription

**Result:** No more repeated sentences or duplicate words. Occasional boundary word truncation (acceptable trade-off).

### 2026-03-16 — Buffer 4s→3s + lightweight partial reintroduced

**Changes:**
1. **Buffer reduced 4s → 3s** — lower latency for confirmed segments
2. **Lightweight partial at ~1.5s** — greedy decoding (`beam_size=1, best_of=1`) for quick interim feedback
3. **Frontend partial→confirmed fix** — confirmed segment now properly replaces partial line instead of appending below it
4. `_transcribe_buffer()` gains `fast=True` mode for greedy partial transcription

### 2026-03-16 — Real-time transcription accuracy tuning

**Problems found & fixed:**

1. **No audio output at all** (声音太小时)
   - Root cause: Silero VAD rejected weak laptop mic signal
   - Fix: disabled VAD for realtime, added RMS energy gate (`_MIN_SPEECH_RMS=0.01`)

2. **Duplicate segments** (每句话显示两次)
   - Root cause: each WS connection created its own AudioStream + transcription loop, broadcast to all clients
   - Fix: singleton transcription loop — one shared AudioStream, all clients are listeners

3. **Not auto-scrolling** (不自动滚动到最新)
   - Root cause: partial lines and `confirmLastPartial` didn't call `_scheduleSetActive`
   - Fix: all `addLine`/`confirmLastPartial`/`replaceLine` now trigger scroll

4. **Partial shows wrong content** (先显示错误再修正)
   - Root cause: 1s partial transcription on incomplete audio produces inaccurate text
   - Fix: removed partial transcription entirely; only emit confirmed segments from full buffer

5. **Overlap causes similar-but-different lines** (类似发音的重复段落)
   - Root cause: 1s overlap re-transcribes same audio with different surrounding context
   - Fix: removed overlap entirely; each buffer covers distinct time window

6. **VAD drops entire buffers** (很多句子不显示)
   - Root cause: VAD threshold 0.3 still too aggressive on laptop mic for longer buffers
   - Fix: disabled VAD for realtime; three-layer filter instead (RMS gate + no_speech_threshold + hallucination blacklist)

**Current realtime config:**
- ASR engine: **Parakeet CTC 0.6B** (NeMo)
- `BUFFER_DURATION = 5.0s` — each segment covers independent 5s window
- No audio overlap — buffer fully cleared after each transcription
- Lightweight partial at ~2.5s (`beam_size=1` greedy, Whisper only)
- `vad_filter = False`
- `no_speech_threshold = 0.6` (Whisper only)
- `condition_on_previous_text = False` (Whisper only)
- `_MIN_SPEECH_RMS = 0.01` (skip silent buffers)
- Hallucination blacklist: "thanks for watching", "please subscribe", etc. (Whisper only)
- `no_speech_prob > 0.7` → skip segment (Whisper only)

**Known trade-offs:**
- ~5s latency for confirmed text (~2.5s for partial preview)
- Boundary word truncation possible (no overlap)
- VAD disabled means silent buffers still hit model (mitigated by RMS gate)
- Monitor partial quality — if too noisy, consider raising partial RMS threshold
- May need per-device calibration for RMS threshold

### 2026-03-15 — Fix: real-time transcription silent on laptop mic

- **Root cause**: Silero VAD (`vad_filter=True`) rejected all audio from weak laptop mic (rms~0.05) in 2s buffers
- Disabled VAD for real-time mode, replaced with RMS energy gate (`_MIN_SPEECH_RMS=0.01`)
- Added Whisper hallucination filter (blocks "Thanks for watching", "Please subscribe", etc.)
- Lowered global VAD threshold 0.5 → 0.3 (benefits file mode)
- Added audio diagnostics logging (chunk count, RMS, buffer fill)

### 2026-03-15 — Phase 1 Complete

- FastAPI backend with REST + WebSocket endpoints
- Real-time transcription (mic → Whisper → subtitle)
- File transcription with progress + word timestamps
- Apple Music-style lyrics UI with distance-based styling
- Dark/light theme, settings persistence
- Audio device selection (including loopback/monitor)
- Vocab panel placeholder (Phase 2)
- 9 integration tests + E2E script
