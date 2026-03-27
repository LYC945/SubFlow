#!/usr/bin/env bash
set -euo pipefail
# Downloads Whisper models and verifies GPU availability.

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source venv/bin/activate 2>/dev/null || true

MODELS="${1:-small}"  # pass e.g. "small medium" to download multiple

for MODEL in $MODELS; do
  echo "==> Downloading Whisper model: $MODEL"
  python -c "
from faster_whisper import WhisperModel
m = WhisperModel('$MODEL', device='cuda', compute_type='float16')
print('  $MODEL: OK')
"
done

# Download spaCy English model
echo "==> Downloading spaCy en_core_web_sm"
python -m spacy download en_core_web_sm

# Download NLTK WordNet data
echo "==> Downloading NLTK WordNet"
python -c "
import nltk
nltk.download('wordnet', quiet=True)
nltk.download('omw-1.4', quiet=True)
print('  WordNet: OK')
"

echo "All models ready."
