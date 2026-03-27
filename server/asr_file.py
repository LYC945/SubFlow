"""
File-based ASR engine.
Supports both Parakeet (NeMo) and faster-whisper backends.
"""
import asyncio
import logging
from pathlib import Path
from typing import Callable, Optional

import numpy as np
import soundfile as sf

from .config import settings

logger = logging.getLogger(__name__)

# Formats that libsndfile can read natively
_NATIVE_FORMATS = {".wav", ".flac", ".ogg", ".aiff", ".aif"}


def _ensure_wav(audio_path: str) -> str:
    """Convert audio to WAV if libsndfile can't read it (e.g. WebM, MP3, M4A).
    Uses PyAV (av) which bundles its own FFmpeg libraries — no system ffmpeg needed.
    Returns the original path if already compatible, or a new temp WAV path."""
    ext = Path(audio_path).suffix.lower()
    if ext in _NATIVE_FORMATS:
        return audio_path

    import av

    wav_path = audio_path.rsplit(".", 1)[0] + ".wav"
    try:
        inp = av.open(audio_path)
        out = av.open(wav_path, "w")
        out_stream = out.add_stream("pcm_s16le", rate=16000, layout="mono")

        for frame in inp.decode(audio=0):
            frame.pts = None  # let encoder assign pts
            for packet in out_stream.encode(frame):
                out.mux(packet)

        # Flush encoder
        for packet in out_stream.encode():
            out.mux(packet)

        out.close()
        inp.close()
        logger.info(f"Converted {ext} → WAV: {wav_path}")
        return wav_path
    except Exception as e:
        logger.error(f"Audio conversion failed for {audio_path}: {e}")
        raise RuntimeError(f"Cannot convert {ext} audio: {e}") from e


async def get_model():
    """Reuse the singleton from asr_realtime to avoid loading twice."""
    from .asr_realtime import get_model as _get
    return await _get()


def _transcribe_file_whisper(model, audio_path: str, progress_cb: Callable[[float], None]):
    """Whisper file transcription with word timestamps."""
    progress_cb(5.0)

    segments_iter, info = model.transcribe(
        audio_path,
        beam_size=5,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters=dict(
            threshold=settings.VAD_THRESHOLD,
            min_silence_duration_ms=settings.VAD_MIN_SILENCE_MS,
        ),
        language="en",
    )

    duration = info.duration or 1.0
    result_segments = []
    seg_index = 0

    for seg in segments_iter:
        result_segments.append({
            "id": seg_index,
            "start": seg.start,
            "end": seg.end,
            "text": seg.text.strip(),
            "words": [
                {"word": w.word, "start": w.start, "end": w.end}
                for w in (seg.words or [])
            ],
        })
        seg_index += 1
        pct = min(95.0, 5.0 + (seg.end / duration) * 90.0)
        progress_cb(pct)

    progress_cb(100.0)
    return {"type": "file", "duration": duration, "segments": result_segments}


def _transcribe_file_parakeet(model, audio_path: str, progress_cb: Callable[[float], None]):
    """Parakeet file transcription — chunked for progress updates."""
    import torch
    from .asr_realtime import _infer_lock

    progress_cb(5.0)

    # Load audio and resample to 16kHz mono
    # (audio_path is already WAV — converted by _transcribe_file_sync)
    audio, sr = sf.read(audio_path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != 16000:
        import resampy
        audio = resampy.resample(audio, sr, 16000)
        sr = 16000

    duration = len(audio) / sr
    # Chunk into ~30s segments for progress + memory
    chunk_sec = 30.0
    chunk_samples = int(chunk_sec * sr)
    result_segments = []
    seg_index = 0

    for start_sample in range(0, len(audio), chunk_samples):
        end_sample = min(start_sample + chunk_samples, len(audio))
        chunk = audio[start_sample:end_sample]
        start_time = start_sample / sr
        chunk_dur = len(chunk) / sr

        with _infer_lock, torch.no_grad():
            hypotheses = model.transcribe([chunk])

        text = hypotheses[0].text.strip() if hypotheses and hypotheses[0].text else ""
        if text:
            result_segments.append({
                "id": seg_index,
                "start": start_time,
                "end": start_time + chunk_dur,
                "text": text,
                "words": [],
            })
            seg_index += 1

        pct = min(95.0, 5.0 + (end_sample / len(audio)) * 90.0)
        progress_cb(pct)

    progress_cb(100.0)
    return {"type": "file", "duration": duration, "segments": result_segments}


def _transcribe_file_sync(model, audio_path: str, progress_cb: Callable[[float], None]):
    """Dispatch to the active engine."""
    # Convert WebM/MP3/M4A → WAV upfront so all engines can read it
    safe_path = _ensure_wav(audio_path)

    from .asr_realtime import _engine
    if _engine == "parakeet":
        return _transcribe_file_parakeet(model, safe_path, progress_cb)
    if _engine == "whisperx":
        from . import asr_whisperx
        return asr_whisperx._transcribe_file(model, safe_path, progress_cb)
    return _transcribe_file_whisper(model, safe_path, progress_cb)


async def transcribe_file(
    audio_path: str,
    progress_cb: Optional[Callable[[float], None]] = None,
) -> dict:
    """Async wrapper: runs transcription in a thread pool executor."""
    model = await get_model()
    loop = asyncio.get_event_loop()

    _cb = progress_cb or (lambda p: None)
    result = await loop.run_in_executor(
        None, _transcribe_file_sync, model, audio_path, _cb
    )
    return result
