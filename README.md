# SubFlow

实时语音转录与英语学习助手 — Real-time Speech-to-Text for English Learners

## ✨ Features

- 🎙️ **双通道实时转录** — Parakeet TDT 低延迟先出字，Whisper 异步精校，速度与准确兼顾
- 📜 **字幕式显示** — 逐词高亮、word-level 时间戳，如歌词般流动
- 📊 **CEFR 词汇分析** — 自动标注每个单词的欧标等级（A1–C2），点击即查释义
- 🀄 **中英翻译** — 精校后自动翻译成中文
- 📂 **文件模式** — 支持上传音频文件离线转录（WhisperX 批量推理 + 强制对齐）
- 💾 **历史记录** — 所有转录自动存档，随时回看回放
- 🌙 **暗色主题** — 默认深色 UI，舒适护眼

## 🏗️ Tech Stack

| Layer | Tech |
|-------|------|
| Backend | FastAPI + Uvicorn, Python 3.13 |
| ASR (fast) | NeMo Parakeet TDT 0.6B — 低延迟首轮 |
| ASR (refine) | faster-whisper medium — 高精度二轮 |
| Translation | deep-translator (Google) EN→ZH |
| NLP | spaCy + cefrpy (CEFR 词汇分级) |
| Dict | NLTK WordNet + ECDICT (中英词典) |
| Frontend | Vanilla HTML5 + ES6 Modules + CSS3 |
| Deploy | systemd + Tailscale |

No build step. No framework. No bundler.

## 🚀 Quick Start

### Prerequisites

- Python 3.13+
- NVIDIA GPU with CUDA 12 (or set `PARAKEET_DEVICE=cpu` in `.env`)
- libportaudio2

### Install

```bash
git clone https://github.com/LYC945/SubFlow.git
cd SubFlow
bash scripts/setup.sh
```

### Configure

```bash
cp .env.example .env
# Edit .env as needed
```

### Run

```bash
source venv/bin/activate
bash scripts/start.sh
```

Open `http://localhost:8000` in your browser.

## 📁 Project Structure

```
SubFlow/
├── server/
│   ├── main.py            # FastAPI app, routes, WebSocket handlers
│   ├── config.py          # Pydantic Settings (.env)
│   ├── asr_realtime.py    # Two-pass transcription loop
│   ├── asr_file.py        # File transcription
│   ├── asr_whisperx.py    # WhisperX batched inference + alignment
│   ├── translate.py       # EN→ZH translation
│   ├── nlp.py             # spaCy + CEFR classification
│   ├── dictionary.py      # WordNet definitions
│   └── dict_zh.py         # ECDICT Chinese definitions
├── frontend/
│   ├── index.html         # SPA shell
│   ├── css/               # Styles (dark theme)
│   └── js/
│       ├── app.js         # Entry, mode switching
│       ├── realtime.js    # Real-time mic + recording
│       ├── fileplayer.js  # File upload/playback
│       ├── lyrics.js      # Subtitle renderer
│       └── vocab-panel.js # CEFR vocabulary panel
├── scripts/
│   ├── setup.sh           # One-click setup
│   ├── start.sh           # Start with LD_PRELOAD
│   └── subflow.service    # systemd unit
├── data/                  # ecdict.json + history/
├── tests/                 # pytest integration tests
└── requirements.txt
```

## 📡 API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/` | Serve frontend |
| POST | `/api/transcribe` | Upload audio file for transcription |
| GET | `/api/history` | List saved sessions |
| WS | `/ws/realtime` | Real-time mic streaming |
| WS | `/ws/file/{job_id}` | File transcription progress |

## License

MIT
