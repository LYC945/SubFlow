# SubFlow — Real-time English Learning Subtitle Server

## Project Overview

SubFlow is a self-hosted English learning server that provides real-time subtitle display with intelligent vocabulary assistance. It captures audio (live microphone/system audio or uploaded audio files), performs speech-to-text using Whisper, analyzes word difficulty via CEFR levels, and streams an Apple Music lyrics-style smooth scrolling UI to any device on your Tailscale network.

### Core Features

- **Real-time mode**: Capture live audio (mic or system loopback), display subtitles with Apple-lyrics-style smooth scrolling animation — current line highlighted and centered, surrounding lines faded
- **File mode**: Upload audio/video files, generate full transcription with timestamps, display synced subtitles with a seekable progress bar — click any subtitle line to jump to that position
- **Smart vocabulary panel**: Right-side panel shows keywords above user's difficulty threshold with concise definitions, color-coded by CEFR level (A1–C2)
- **Adjustable difficulty**: Slider lets users set their proficiency level; only words at or above that level get annotated
- **Tailscale access**: Runs as a web server, accessible from any device on the tailnet via browser

### Tech Stack

| Component | Technology |
|-----------|-----------|
| ASR Engine | faster-whisper (CTranslate2, CUDA) |
| NLP Pipeline | spaCy (en_core_web_sm) |
| Word Difficulty | cefrpy / Words-CEFR-Dataset (SQLite) |
| Dictionary | NLTK WordNet + ECDICT (optional Chinese) |
| Backend | FastAPI + WebSocket |
| Frontend | Vanilla HTML/CSS/JS (no framework) |
| Networking | Tailscale |
| Database | SQLite (vocab notebook) |
| Deployment | Docker Compose + systemd |

### Project Structure

```
subflow/
├── server/
│   ├── main.py              # FastAPI entry point, routes, WebSocket
│   ├── asr_realtime.py      # Real-time ASR (mic/loopback streaming)
│   ├── asr_file.py          # File-based ASR (full transcription with timestamps)
│   ├── nlp.py               # spaCy + CEFR classification
│   ├── dictionary.py        # WordNet / ECDICT lookup
│   ├── audio_capture.py     # PulseAudio / PyAudio abstraction
│   ├── config.py            # Settings management
│   └── models.py            # Pydantic data models
├── frontend/
│   ├── index.html           # Main SPA shell
│   ├── css/
│   │   ├── main.css         # Layout and theming
│   │   ├── lyrics.css       # Apple-lyrics scrolling animation
│   │   └── panel.css        # Vocabulary side panel
│   ├── js/
│   │   ├── app.js           # App initialization and routing
│   │   ├── ws.js            # WebSocket client
│   │   ├── realtime.js      # Real-time mode controller
│   │   ├── fileplayer.js    # File mode controller with audio player
│   │   ├── lyrics.js        # Smooth scrolling subtitle renderer
│   │   ├── vocab-panel.js   # Keyword panel renderer
│   │   └── settings.js      # Difficulty slider and preferences
│   └── assets/
│       └── fonts/           # Optional custom fonts
├── data/
│   ├── cefr.db              # CEFR word-level database
│   └── ecdict.db            # English-Chinese dictionary (optional)
├── scripts/
│   ├── setup.sh             # Environment setup
│   └── download_models.sh   # Download Whisper model + spaCy + NLTK data
├── docker-compose.yml
├── Dockerfile
├── requirements.txt
└── README.md
```

---

## Phase 1: Complete Development Prompt

Below is a self-contained prompt you can give to an AI coding assistant (or use as your own development guide) to build the complete Phase 1 of SubFlow.

---

### PROMPT START

You are building **SubFlow Phase 1** — the core ASR pipeline and real-time subtitle frontend for an English learning server. The machine has an NVIDIA RTX 2060 (6GB VRAM) running Linux with CUDA installed.

#### 1. Backend: FastAPI + faster-whisper

Create `server/main.py` as the FastAPI application entry point:

```
Dependencies: fastapi, uvicorn, websockets, faster-whisper, numpy, sounddevice, pydantic
```

**Two operating modes:**

**A) Real-time mode (`/ws/realtime`)**
- Open a WebSocket connection
- Capture audio from the selected input device (microphone or PulseAudio monitor/loopback) using `sounddevice` in a background thread
- Stream audio chunks to faster-whisper for transcription
- Use faster-whisper's built-in Silero VAD to detect speech segments
- Transcribe each segment and push results to all connected WebSocket clients as JSON:
  ```json
  {
    "type": "realtime",
    "event": "segment",
    "data": {
      "id": 12,
      "text": "The quick brown fox jumps over the lazy dog",
      "start": 34.5,
      "end": 37.2,
      "is_partial": false
    }
  }
  ```
- Also send partial (in-progress) transcriptions for smoother UX:
  ```json
  {
    "type": "realtime",
    "event": "partial",
    "data": {
      "text": "The quick brown fox..."
    }
  }
  ```
- Target latency: under 2 seconds from speech to display

**B) File mode (`POST /api/transcribe` + `/ws/file`)**
- Accept audio/video file upload via REST endpoint
- Transcribe the entire file using faster-whisper with word-level timestamps enabled:
  ```python
  segments, info = model.transcribe(
      audio_path,
      beam_size=5,
      word_timestamps=True,
      vad_filter=True
  )
  ```
- Return the full transcript as JSON with per-segment and per-word timestamps:
  ```json
  {
    "type": "file",
    "duration": 185.4,
    "segments": [
      {
        "id": 0,
        "start": 0.0,
        "end": 3.24,
        "text": "Welcome to today's lecture on machine learning",
        "words": [
          {"word": "Welcome", "start": 0.0, "end": 0.38},
          {"word": "to", "start": 0.38, "end": 0.52},
          ...
        ]
      },
      ...
    ]
  }
  ```
- The WebSocket `/ws/file` is used for progress updates during transcription and for playback sync

**ASR Configuration (`server/config.py`):**
```python
WHISPER_MODEL = "small"       # small fits 2060 well; can try medium
WHISPER_DEVICE = "cuda"
WHISPER_COMPUTE_TYPE = "float16"
AUDIO_SAMPLE_RATE = 16000
AUDIO_CHANNELS = 1
VAD_THRESHOLD = 0.5
CHUNK_DURATION = 0.5          # seconds per audio chunk for real-time
```

**Real-time ASR Engine (`server/asr_realtime.py`):**
- Load faster-whisper model once at startup (singleton)
- Implement a circular audio buffer that accumulates chunks
- Use Silero VAD to detect speech boundaries
- When a speech segment ends, transcribe the accumulated audio
- For partial results: every 1-2 seconds during speech, transcribe what's accumulated so far and send as partial
- Key implementation detail: use a separate thread for audio capture, and an asyncio queue to bridge to the WebSocket handler
- Handle model warm-up on first request

**File ASR Engine (`server/asr_file.py`):**
- Accept file path, run full transcription with `word_timestamps=True`
- Yield progress updates (percentage) via callback
- Return structured segments with word-level timing

**Audio Capture (`server/audio_capture.py`):**
- Abstract audio input selection
- `GET /api/audio-devices` — list available input devices
- Support PulseAudio monitor devices for system audio capture
- Provide a `POST /api/audio-source` endpoint to switch devices

**Static file serving:**
- Serve the `frontend/` directory at `/`
- `GET /` returns `index.html`

---

#### 2. Frontend: Apple-Lyrics-Style Subtitle UI

The frontend is a single-page app with two modes (real-time and file), featuring a cinematic subtitle experience.

**Layout (`frontend/index.html` + `frontend/css/main.css`):**

```
┌─────────────────────────────────────────────────────┐
│  [SubFlow]     [Real-time | File]     [⚙ Settings]  │  ← top bar
├────────────────────────────────┬────────────────────┤
│                                │                    │
│                                │   Keyword Panel    │
│        Subtitle Area           │                    │
│    (Apple lyrics scroll)       │  word    [B2]      │
│                                │  definition...     │
│   faded previous line          │                    │
│   faded previous line          │  word    [C1]      │
│   ▶ CURRENT LINE (bright)      │  definition...     │
│   faded next line              │                    │
│   faded next line              │                    │
│                                │                    │
├────────────────────────────────┴────────────────────┤
│  [▶/⏸]  ═══════●══════════  01:23 / 05:47          │  ← file mode only
│  Difficulty: [A1 ●━━━━━━━━━━━ C2]                   │  ← always visible
└─────────────────────────────────────────────────────┘
```

**Apple-Lyrics Scrolling Engine (`frontend/js/lyrics.js` + `frontend/css/lyrics.css`):**

This is the most critical UI component. It must feel like Apple Music's lyrics view.

Core behaviors:
1. **Vertical centering**: The active line is always vertically centered in the subtitle area
2. **Smooth transitions**: When the active line changes, the entire list smoothly scrolls (CSS `transition: transform 0.6s cubic-bezier(0.4, 0, 0.2, 1)`) to re-center the new active line
3. **Opacity gradient**: The active line is fully opaque (opacity: 1), adjacent lines are slightly faded (0.5), and lines further away fade progressively (down to 0.15)
4. **Scale effect**: The active line is slightly larger (`transform: scale(1.05)`) than inactive lines
5. **Blur effect**: Lines far from the active line get a subtle blur (`filter: blur(1px)` for lines 3+ away)
6. **Color**: Active line is white or primary text color; inactive lines are a muted gray
7. **The entire subtitle container uses `overflow: hidden`** — no visible scrollbar, the content moves via CSS transform on an inner wrapper

Implementation approach:
```css
.lyrics-container {
    position: relative;
    overflow: hidden;
    height: 100%;
    /* Mask edges for fade-out effect */
    mask-image: linear-gradient(
        to bottom,
        transparent 0%,
        black 15%,
        black 85%,
        transparent 100%
    );
    -webkit-mask-image: linear-gradient(
        to bottom,
        transparent 0%,
        black 15%,
        black 85%,
        transparent 100%
    );
}

.lyrics-scroll-wrapper {
    transition: transform 0.6s cubic-bezier(0.4, 0, 0.2, 1);
    /* translateY is dynamically calculated to center active line */
}

.lyrics-line {
    padding: 12px 24px;
    font-size: 1.5rem;
    font-weight: 600;
    line-height: 1.6;
    transition: all 0.5s cubic-bezier(0.4, 0, 0.2, 1);
    cursor: pointer;
    opacity: 0.2;
    transform: scale(0.95);
    filter: blur(1.5px);
    color: var(--text-muted);
}

.lyrics-line.active {
    opacity: 1;
    transform: scale(1.05);
    filter: blur(0);
    color: var(--text-primary);
}

.lyrics-line.near {  /* ±1 from active */
    opacity: 0.5;
    transform: scale(1);
    filter: blur(0);
}

.lyrics-line.far {   /* ±2 from active */
    opacity: 0.3;
    transform: scale(0.97);
    filter: blur(0.5px);
}
```

JavaScript logic:
```javascript
class LyricsRenderer {
    constructor(container) {
        this.container = container;
        this.wrapper = container.querySelector('.lyrics-scroll-wrapper');
        this.lines = [];
        this.activeIndex = -1;
    }

    addLine(segment) {
        // Create a new .lyrics-line element
        // Append to wrapper
        // Store reference with segment data (id, start, end, text)
        // If in file mode, add click handler to seek audio
    }

    setActive(index) {
        if (index === this.activeIndex) return;
        this.activeIndex = index;

        // Update classes on all lines
        this.lines.forEach((line, i) => {
            const distance = Math.abs(i - index);
            line.el.className = 'lyrics-line';
            if (i === index) line.el.classList.add('active');
            else if (distance <= 1) line.el.classList.add('near');
            else if (distance <= 2) line.el.classList.add('far');
        });

        // Smooth scroll: calculate translateY to center active line
        const activeEl = this.lines[index].el;
        const containerHeight = this.container.clientHeight;
        const lineTop = activeEl.offsetTop;
        const lineHeight = activeEl.offsetHeight;
        const targetY = -(lineTop - containerHeight / 2 + lineHeight / 2);
        this.wrapper.style.transform = `translateY(${targetY}px)`;
    }

    // For real-time mode: auto-advance as new segments arrive
    // For file mode: called from the audio player's timeupdate event
}
```

**Real-time Mode (`frontend/js/realtime.js`):**
- Connect to `ws://{host}/ws/realtime`
- On receiving a `segment` event: call `lyrics.addLine()` and `lyrics.setActive(newIndex)`
- On receiving a `partial` event: update the last line's text (show typing effect)
- Handle reconnection with exponential backoff
- Show a pulsing "Listening..." indicator when connected but no speech detected

**File Mode (`frontend/js/fileplayer.js`):**
- File upload UI: drag-and-drop zone or file picker
- On upload: show progress bar during transcription
- Once transcript is ready: render all lines at once, create an `<audio>` element
- **Audio player** with custom styled controls:
  - Play/pause button
  - Seekable progress bar (click to seek)
  - Current time / total duration display
- **Sync logic**: On `timeupdate` event from `<audio>`, find the segment whose `start <= currentTime < end`, call `lyrics.setActive()`
- **Click-to-seek**: When user clicks a subtitle line, set `audio.currentTime = segment.start` — the audio jumps to that position and lyrics scroll follows
- **Progress bar interaction**: Clicking/dragging the progress bar updates `audio.currentTime`, which triggers lyrics sync

**Vocabulary Panel (`frontend/js/vocab-panel.js` + `frontend/css/panel.css`):**
- This will be fully implemented in Phase 2
- For Phase 1, create the panel layout and placeholder
- Show a mock keyword list so the layout is established:
  ```
  ephemeral  [C1]
  lasting only a short time

  ubiquitous [C2]
  present everywhere
  ```
- Each keyword card shows: the word, a colored CEFR badge (A1=green, A2=blue, B1=yellow, B2=orange, C1=red, C2=purple), and a brief definition
- Panel scrolls independently from the lyrics area

**Settings (`frontend/js/settings.js`):**
- Difficulty slider: range input from A1 to C2 (6 stops)
- Audio source selector (dropdown populated from `/api/audio-devices`)
- Whisper model selector (for future use)
- Dark/light theme toggle (default dark — looks better for lyrics UI)
- Store preferences in localStorage

**Styling requirements:**
- Default theme: **dark** (dark background like Apple Music lyrics view)
- Dark theme colors:
  - Background: `#0a0a0a`
  - Subtitle area background: `#111111`
  - Active text: `#ffffff`
  - Inactive text: `#666666`
  - Panel background: `#1a1a1a`
  - Accent color: `#4ecdc4` (teal)
  - CEFR badges: A1 `#4ade80`, A2 `#60a5fa`, B1 `#fbbf24`, B2 `#fb923c`, C1 `#f87171`, C2 `#c084fc`
- Light theme: invert appropriately
- Responsive: works on desktop (side-by-side layout) and mobile (panel slides up from bottom)
- Smooth transitions everywhere — no jarring state changes
- Font: system font stack, with subtitle text using a slightly heavier weight

**Performance requirements:**
- Subtitle rendering must be 60fps smooth — no jank during scroll transitions
- Use `will-change: transform, opacity` on animating elements
- Debounce `timeupdate` handler for file mode (fire lyrics sync max 4 times/sec)
- Minimize DOM operations: reuse elements, batch updates with `requestAnimationFrame`

---

#### 3. Setup Script

Create `scripts/setup.sh`:
```bash
#!/bin/bash
set -e

# Create virtual environment
python3 -m venv venv
source venv/bin/activate

# Install Python dependencies
pip install --upgrade pip
pip install faster-whisper fastapi uvicorn[standard] websockets
pip install sounddevice numpy pydantic python-multipart aiofiles

# Download Whisper model (small)
python -c "from faster_whisper import WhisperModel; WhisperModel('small', device='cuda', compute_type='float16')"

# Create data directory
mkdir -p data

echo "Setup complete! Run with: uvicorn server.main:app --host 0.0.0.0 --port 8000"
```

Create `requirements.txt`:
```
faster-whisper>=1.0.0
fastapi>=0.104.0
uvicorn[standard]>=0.24.0
websockets>=12.0
sounddevice>=0.4.6
numpy>=1.24.0
pydantic>=2.0.0
python-multipart>=0.0.6
aiofiles>=23.0.0
```

---

#### 4. Acceptance Criteria

Phase 1 is complete when:

1. **Real-time mode works**: Open browser → click "Real-time" → speak into mic → subtitles appear within 2 seconds with smooth Apple-lyrics scrolling
2. **File mode works**: Upload an audio file → see transcription progress → full transcript loads with synced playback → clicking any subtitle line seeks the audio → progress bar drag updates lyrics position
3. **Scrolling is buttery smooth**: No visible jank, opacity/blur/scale transitions feel cinematic
4. **Dual theme**: Dark mode (default) and light mode both work
5. **Audio device selection**: Can switch between mic input and system audio loopback
6. **Responsive layout**: Side panel collapses on mobile, lyrics area takes full width
7. **Vocab panel placeholder**: Panel structure is in place (will be populated in Phase 2)

---

#### 5. Key Implementation Notes

**faster-whisper real-time pattern:**
```python
import asyncio
import numpy as np
import sounddevice as sd
from faster_whisper import WhisperModel

model = WhisperModel("small", device="cuda", compute_type="float16")

# Audio callback fills a thread-safe queue
audio_queue = asyncio.Queue()

def audio_callback(indata, frames, time, status):
    audio_queue.put_nowait(indata.copy())

# In the WebSocket handler:
async def stream_transcription(ws):
    buffer = np.array([], dtype=np.float32)
    stream = sd.InputStream(
        samplerate=16000, channels=1, dtype='float32',
        blocksize=8000,  # 0.5 sec chunks
        callback=audio_callback
    )
    stream.start()

    while True:
        chunk = await audio_queue.get()
        buffer = np.append(buffer, chunk.flatten())

        # Every ~2 seconds of audio, attempt transcription
        if len(buffer) >= 32000:  # 2 sec at 16kHz
            segments, _ = model.transcribe(
                buffer, vad_filter=True,
                vad_parameters=dict(min_silence_duration_ms=500)
            )
            for seg in segments:
                await ws.send_json({
                    "type": "realtime",
                    "event": "segment",
                    "data": {
                        "text": seg.text.strip(),
                        "start": seg.start,
                        "end": seg.end
                    }
                })
            # Keep last 0.5s for overlap
            buffer = buffer[-8000:]
```

**File upload + transcription:**
```python
from fastapi import UploadFile
import tempfile, os

@app.post("/api/transcribe")
async def transcribe_file(file: UploadFile):
    with tempfile.NamedTemporaryFile(delete=False, suffix=os.path.splitext(file.filename)[1]) as tmp:
        content = await file.read()
        tmp.write(content)
        tmp_path = tmp.name

    segments, info = model.transcribe(
        tmp_path, beam_size=5, word_timestamps=True, vad_filter=True
    )

    result = {
        "duration": info.duration,
        "segments": [
            {
                "id": i,
                "start": seg.start,
                "end": seg.end,
                "text": seg.text.strip(),
                "words": [
                    {"word": w.word, "start": w.start, "end": w.end}
                    for w in (seg.words or [])
                ]
            }
            for i, seg in enumerate(segments)
        ]
    }

    os.unlink(tmp_path)
    return result
```

**Critical: The lyrics scrolling must be the hero feature.** Spend extra effort making it feel premium — the transition timing, the opacity curves, the subtle scale changes. This is what distinguishes SubFlow from a plain subtitle display. Think of it as building a musical experience, not a text viewer.

### PROMPT END

---

## Future Phases (Reference)

**Phase 2**: NLP + vocabulary engine — spaCy lemmatization, CEFR classification via cefrpy, WordNet/ECDICT definitions, populate the keyword panel with real data, difficulty slider filtering.

**Phase 3**: Tailscale deployment — Docker Compose packaging, systemd service, auto-start on boot, HTTPS via Tailscale cert.

**Phase 4**: Enhancements — persistent vocab notebook with SQLite, Anki export, subtitle history/replay, LLM-powered example sentences (local Ollama), multi-source audio mixing.