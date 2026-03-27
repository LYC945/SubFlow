"""
WhisperX ASR engine — batched inference + forced phoneme alignment.

Advantages over faster-whisper:
- Batched inference:    2–4x faster file transcription on GPU
- Forced alignment:     word timestamps accurate to ±20ms (vs ±200–500ms)
- VAD pre-segmentation: fewer hallucinations before transcription

Usage: set ASR_ENGINE=whisperx in .env

This module is fully self-contained — it has its own model singletons and does
not share state with asr_realtime.py (parakeet/whisper singletons).
"""
import asyncio
import logging

import numpy as np

from .config import settings

logger = logging.getLogger(__name__)

# ── Singletons (independent from asr_realtime.py) ───────────────────────────
_model = None
_model_lock = asyncio.Lock()

# Alignment model is lazy-loaded on first file transcription (~100 MB wav2vec2)
_align_model = None
_align_metadata = None
_align_device = "cuda"

# ── Shared constants (same values as asr_realtime.py) ───────────────────────
_MIN_SPEECH_RMS = 0.01

_HALLUCINATIONS = {
    "thanks for watching", "thank you for watching", "thank you",
    "thanks for listening", "please subscribe", "bye", "you",
    "the end", "subtitle", "subtitles",
    "this is a spoken english conversation with clear punctuation",
}


# ── Model loading ────────────────────────────────────────────────────────────

async def get_model():
    """Load (or return cached) WhisperX model. CUDA float16, fallback CPU int8."""
    global _model
    if _model is None:
        async with _model_lock:
            if _model is None:
                loop = asyncio.get_event_loop()
                _model = await loop.run_in_executor(None, _load_model_sync)
    return _model


def _load_model_sync():
    import whisperx
    try:
        logger.info(
            f"Loading WhisperX model '{settings.WHISPERX_MODEL}' "
            f"on cuda / {settings.WHISPERX_COMPUTE_TYPE}"
        )
        model = whisperx.load_model(
            settings.WHISPERX_MODEL,
            device="cuda",
            compute_type=settings.WHISPERX_COMPUTE_TYPE,
            language="en",
        )
        # Warmup
        _test = np.zeros(16000, dtype=np.float32)
        model.transcribe(_test, batch_size=1, language="en")
        logger.info("WhisperX model loaded and verified on CUDA.")
    except Exception as e:
        logger.warning(f"WhisperX CUDA failed ({e}). Falling back to CPU / int8.")
        model = whisperx.load_model(
            settings.WHISPERX_MODEL,
            device="cpu",
            compute_type="int8",
            language="en",
        )
        global _align_device
        _align_device = "cpu"
        logger.info("WhisperX model loaded on CPU.")
    return model


def _ensure_align_model():
    """Lazy-load the wav2vec2 English alignment model (called inside thread pool)."""
    global _align_model, _align_metadata
    if _align_model is None:
        import whisperx
        logger.info("Loading WhisperX alignment model (wav2vec2, English)…")
        _align_model, _align_metadata = whisperx.load_align_model(
            language_code="en", device=_align_device
        )
        logger.info("WhisperX alignment model loaded.")


# ── Real-time transcription (called from asr_realtime.py thread pool) ────────

def _transcribe_buffer(audio: np.ndarray, fast: bool = False) -> list:
    """
    Real-time transcription using WhisperX (batch_size=1, no alignment).

    Alignment is skipped here — real-time segments don't need ±20ms word
    timestamps, and the extra latency would hurt UX.
    """
    rms = float(np.sqrt(np.mean(audio ** 2)))
    if rms < _MIN_SPEECH_RMS:
        return []

    result = _model.transcribe(audio, batch_size=1, language="en")
    results = []
    for seg in result.get("segments", []):
        text = seg["text"].strip()
        if not text:
            continue
        if text.lower().rstrip(".!,") in _HALLUCINATIONS:
            logger.debug(f"WhisperX filtered hallucination: \"{text}\"")
            continue
        results.append({"text": text, "start": seg["start"], "end": seg["end"]})
    return results


# ── File transcription (called from asr_file.py thread pool) ─────────────────

def _transcribe_file(model, audio_path: str, progress_cb) -> dict:
    """
    File transcription with batched inference + forced word alignment.

    Steps:
      1. Load audio (whisperx.load_audio keeps it as float32 numpy array)
      2. Batched transcription (batch_size = WHISPERX_BATCH_SIZE, ~2-4x faster)
      3. Lazy-load wav2vec2 alignment model on first call (~100 MB)
      4. Forced alignment → word timestamps accurate to ±20ms
    """
    import whisperx

    progress_cb(5.0)

    audio = whisperx.load_audio(audio_path)
    duration = len(audio) / 16000

    # Step 1: Batched transcription
    result = model.transcribe(
        audio,
        batch_size=settings.WHISPERX_BATCH_SIZE,
        language="en",
    )
    progress_cb(60.0)

    # Step 2: Forced alignment (lazy-loads wav2vec2 on first call)
    _ensure_align_model()
    aligned = whisperx.align(
        result["segments"],
        _align_model,
        _align_metadata,
        audio,
        _align_device,
        return_char_alignments=False,
    )
    progress_cb(95.0)

    result_segments = []
    for i, seg in enumerate(aligned.get("segments", [])):
        result_segments.append({
            "id": i,
            "start": seg["start"],
            "end": seg["end"],
            "text": seg["text"].strip(),
            "words": [
                {"word": w["word"], "start": w.get("start", seg["start"]), "end": w.get("end", seg["end"])}
                for w in seg.get("words", [])
            ],
        })

    progress_cb(100.0)
    return {"type": "file", "duration": duration, "segments": result_segments}
