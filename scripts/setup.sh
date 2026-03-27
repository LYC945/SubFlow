#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"

echo "==> SubFlow Phase 1 Setup"
echo "    Project root: $ROOT"
cd "$ROOT"

# ── System dependencies ────────────────────────────────────────────────────
echo "==> Installing system dependencies (libportaudio2)…"
if command -v apt-get &>/dev/null; then
  sudo apt-get install -y libportaudio2
else
  echo "  WARNING: apt-get not found. Install PortAudio manually for real-time mic support."
  echo "  (e.g. 'brew install portaudio' on macOS, or your distro's equivalent)"
fi

# ── Python virtual environment ─────────────────────────────────────────────
if [ ! -d "venv" ]; then
  echo "==> Creating Python virtual environment…"
  python3 -m venv venv
fi

source venv/bin/activate
echo "==> Virtual environment: $(which python)"

# ── Dependencies ───────────────────────────────────────────────────────────
echo "==> Installing Python dependencies…"
pip install --upgrade pip --quiet
pip install -r requirements.txt --quiet

# ── Whisper model warm-up download ────────────────────────────────────────
echo "==> Downloading Whisper 'small' model (CUDA / float16)…"
python -c "
from faster_whisper import WhisperModel
import sys
try:
    m = WhisperModel('small', device='cuda', compute_type='float16')
    print('  Model loaded OK on CUDA.')
except Exception as e:
    print(f'  CUDA unavailable ({e}), falling back to CPU/int8.')
    m = WhisperModel('small', device='cpu', compute_type='int8')
    print('  Model loaded OK on CPU.')
"

# ── Data directory ─────────────────────────────────────────────────────────
mkdir -p "$ROOT/data"
echo "==> Data directory ready: $ROOT/data"

echo ""
echo "Setup complete!"
echo ""
echo "Start SubFlow with:"
echo "  source venv/bin/activate"
echo "  uvicorn server.main:app --host 0.0.0.0 --port 8000 --reload"
echo ""
echo "Then open http://localhost:8000 in your browser."
