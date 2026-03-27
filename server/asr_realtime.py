"""
Real-time ASR engine — two-pass architecture:
  Pass 1 (fast):   Parakeet CTC — low-latency display
  Pass 2 (refine): faster-whisper — higher accuracy, replaces fast segments

Audio segmentation for refinement uses silence detection at buffer boundaries
to capture complete sentences before sending to the slower model.
"""
import asyncio
import logging
import os
import threading
from typing import Optional

import numpy as np

from .config import settings

logger = logging.getLogger(__name__)

# ── CUDA library preload (for CTranslate2 / faster-whisper) ─────────────
try:
    import importlib.util as _ilu
    _spec = _ilu.find_spec("nvidia.cublas")
    if _spec and _spec.submodule_search_locations:
        import ctypes
        _cublas_lib_dir = os.path.join(list(_spec.submodule_search_locations)[0], "lib")
        for _lib_name in ("libcublas.so.12", "libcublasLt.so.12"):
            _lib_path = os.path.join(_cublas_lib_dir, _lib_name)
            if os.path.exists(_lib_path):
                ctypes.CDLL(_lib_path, mode=ctypes.RTLD_GLOBAL)
        logger.info(f"Preloaded cuBLAS from {_cublas_lib_dir}")
except Exception as e:
    logger.debug(f"nvidia-cublas-cu12 preload skipped: {e}")

# ── Singleton models ─────────────────────────────────────────────────────
_model = None          # fast model (parakeet)
_model_lock = asyncio.Lock()
_engine = None         # "whisper" or "parakeet" or "whisperx"

_refine_model = None   # refinement model (faster-whisper)
_refine_lock = asyncio.Lock()

# Thread-safe lock for NeMo model inference (prevents concurrent
# freeze/unfreeze race in model.transcribe())
_infer_lock = threading.Lock()


async def get_model():
    global _model, _engine
    if _model is None:
        async with _model_lock:
            if _model is None:
                _engine = settings.ASR_ENGINE
                if _engine == "parakeet":
                    _model = await _load_parakeet()
                elif _engine == "whisperx":
                    from . import asr_whisperx
                    _model = await asr_whisperx.get_model()
                else:
                    _model = await _load_whisper()
    return _model


async def get_refine_model():
    """Load the refinement model (faster-whisper), separate from the fast model."""
    global _refine_model
    if not settings.REFINE_ENABLED:
        return None
    if _refine_model is None:
        async with _refine_lock:
            if _refine_model is None:
                _refine_model = await _load_refine_whisper()
    return _refine_model


async def _load_parakeet():
    import torch
    import nemo.collections.asr as nemo_asr

    device = settings.PARAKEET_DEVICE
    logger.info(f"Loading Parakeet model '{settings.PARAKEET_MODEL}' on {device}…")
    loop = asyncio.get_event_loop()
    map_location = torch.device(device)
    model = await loop.run_in_executor(
        None,
        lambda: nemo_asr.models.ASRModel.from_pretrained(
            settings.PARAKEET_MODEL, map_location=map_location,
        ),
    )
    if device == "cpu":
        model = model.cpu()
    model.eval()
    model.freeze()
    logger.info(f"Parakeet model loaded on {device}.")
    return model


async def _load_whisper():
    from faster_whisper import WhisperModel
    try:
        logger.info(
            f"Loading Whisper model '{settings.WHISPER_MODEL}' "
            f"on {settings.WHISPER_DEVICE} / {settings.WHISPER_COMPUTE_TYPE}"
        )
        model = WhisperModel(
            settings.WHISPER_MODEL,
            device=settings.WHISPER_DEVICE,
            compute_type=settings.WHISPER_COMPUTE_TYPE,
        )
        _test = np.zeros(16000, dtype=np.float32)
        list(model.transcribe(_test))
        logger.info("Whisper model loaded and verified on CUDA.")
    except Exception as e:
        logger.warning(f"CUDA failed ({e}). Falling back to CPU / int8.")
        model = WhisperModel(
            settings.WHISPER_MODEL, device="cpu", compute_type="int8"
        )
        logger.info("Whisper model loaded on CPU.")
    return model


async def _load_refine_whisper():
    """Load a separate faster-whisper model for refinement pass."""
    from faster_whisper import WhisperModel
    try:
        logger.info(
            f"Loading refinement Whisper model '{settings.REFINE_MODEL}' "
            f"on {settings.REFINE_DEVICE} / {settings.REFINE_COMPUTE_TYPE}"
        )
        model = WhisperModel(
            settings.REFINE_MODEL,
            device=settings.REFINE_DEVICE,
            compute_type=settings.REFINE_COMPUTE_TYPE,
        )
        _test = np.zeros(16000, dtype=np.float32)
        list(model.transcribe(_test))
        logger.info("Refinement Whisper model loaded and verified.")
    except Exception as e:
        logger.warning(f"Refine CUDA failed ({e}). Falling back to CPU / int8.")
        model = WhisperModel(
            settings.REFINE_MODEL, device="cpu", compute_type="int8"
        )
        logger.info("Refinement Whisper model loaded on CPU.")
    return model


# ── Transcription helpers ───────────────────────────────────────────────

_MIN_SPEECH_RMS = 0.01

_HALLUCINATIONS = {
    "thanks for watching", "thank you for watching", "thank you",
    "thanks for listening", "please subscribe", "bye", "you",
    "the end", "subtitle", "subtitles",
    "this is a spoken english conversation with clear punctuation",
}

_INITIAL_PROMPT = "This is a spoken English conversation with clear punctuation."


def _transcribe_buffer_whisper(model, audio: np.ndarray, fast: bool = False) -> list:
    """Whisper transcription (called in thread pool)."""
    rms = float(np.sqrt(np.mean(audio ** 2)))
    if rms < _MIN_SPEECH_RMS:
        return []

    bsz = 1 if fast else 5
    segments, info = model.transcribe(
        audio,
        beam_size=bsz, best_of=bsz,
        language="en",
        vad_filter=False,
        no_speech_threshold=0.6,
        condition_on_previous_text=False,
        initial_prompt=_INITIAL_PROMPT,
    )
    results = []
    for seg in segments:
        text = seg.text.strip()
        if not text:
            continue
        if text.lower().rstrip(".!,") in _HALLUCINATIONS:
            logger.debug(f"Filtered hallucination: \"{text}\"")
            continue
        if seg.no_speech_prob > 0.5:
            logger.debug(f"Filtered low-confidence: \"{text}\" (no_speech={seg.no_speech_prob:.2f})")
            continue
        results.append({"text": text, "start": seg.start, "end": seg.end})
    return results


def _transcribe_buffer_parakeet(model, audio: np.ndarray, fast: bool = False) -> list:
    """Parakeet TDT transcription with punctuation and word timestamps."""
    rms = float(np.sqrt(np.mean(audio ** 2)))
    if rms < _MIN_SPEECH_RMS:
        return []

    import torch
    with _infer_lock, torch.no_grad():
        hypotheses = model.transcribe([audio], timestamps=True)

    if not hypotheses or not hypotheses[0].text:
        return []

    text = hypotheses[0].text.strip()
    if not text:
        return []

    duration = len(audio) / settings.AUDIO_SAMPLE_RATE

    # Extract word-level timestamps from TDT output
    words = []
    try:
        if hasattr(hypotheses[0], 'timestamp') and hypotheses[0].timestamp:
            ts = hypotheses[0].timestamp
            if 'word' in ts:
                for w in ts['word']:
                    words.append({
                        'word': w.get('word', w.get('char', '')),
                        'start': w.get('start', 0.0),
                        'end': w.get('end', 0.0),
                    })
    except Exception as e:
        logger.debug(f"Word timestamp extraction failed: {e}")

    return [{
        "text": text,
        "start": 0.0,
        "end": duration,
        "words": words,
    }]


def _transcribe_buffer(model, audio: np.ndarray, fast: bool = False) -> list:
    """Dispatch to the active engine."""
    if _engine == "parakeet":
        return _transcribe_buffer_parakeet(model, audio, fast)
    if _engine == "whisperx":
        from . import asr_whisperx
        return asr_whisperx._transcribe_buffer(audio, fast)
    return _transcribe_buffer_whisper(model, audio, fast)


# ── Refinement helpers ────────────────────────────────────────────────────

def _refine_transcribe(refine_model, audio: np.ndarray) -> str:
    """
    Refinement pass using faster-whisper with high quality settings.
    Returns the full refined text for the audio chunk.
    """
    rms = float(np.sqrt(np.mean(audio ** 2)))
    if rms < _MIN_SPEECH_RMS:
        return ""

    segments, info = refine_model.transcribe(
        audio,
        beam_size=5, best_of=5,
        language="en",
        vad_filter=False,  # disabled: Silero VAD discards fast speech
        no_speech_threshold=0.6,
        condition_on_previous_text=True,
        initial_prompt=_INITIAL_PROMPT,
    )
    texts = []
    for seg in segments:
        text = seg.text.strip()
        if not text:
            continue
        if text.lower().rstrip(".!,") in _HALLUCINATIONS:
            continue
        if seg.no_speech_prob > 0.5:
            continue
        texts.append(text)
    return " ".join(texts)


def _detect_silence(audio: np.ndarray, sample_rate: int) -> bool:
    """
    Check if the tail of the audio buffer is silent (speaker paused).
    This indicates a natural sentence/phrase boundary — good time to refine.
    """
    tail_samples = int(settings.REFINE_SILENCE_TAIL * sample_rate)
    if len(audio) < tail_samples:
        return False
    tail = audio[-tail_samples:]
    rms = float(np.sqrt(np.mean(tail ** 2)))
    return rms < settings.REFINE_SILENCE_THRESHOLD


def _has_sentence_end(text: str) -> bool:
    """
    Check if the transcribed text ends with sentence-ending punctuation.
    TDT model outputs punctuation — we use this as a sentence boundary signal.
    """
    if not text:
        return False
    stripped = text.rstrip()
    return stripped.endswith(('.', '?', '!'))


# ── Main transcription loop ────────────────────────────────────────────

async def run_realtime_transcription(
    audio_queue: asyncio.Queue,
    send_segment,      # async callable(dict)
    send_partial,      # async callable(str)
    stop_event: asyncio.Event,
    send_refined=None,      # async callable(dict) — for refinement results
    send_translation=None,  # async callable(dict) — for async translation updates
):
    """
    Two-pass real-time ASR loop:
      Pass 1: Fast transcription (parakeet) for immediate display
      Pass 2: Async refinement (whisper) for accuracy + translation
    """
    model = await get_model()
    refine_model = await get_refine_model() if send_refined else None
    loop = asyncio.get_event_loop()

    _chunks = []
    _chunks_samples = 0
    sample_rate = settings.AUDIO_SAMPLE_RATE
    buffer_samples = int(settings.BUFFER_DURATION * sample_rate)
    partial_samples = buffer_samples // 2
    segment_counter = 0
    last_segment_time = 0.0
    last_text = ""
    partial_sent = False

    # Refinement accumulator
    _refine_audio_parts = []     # audio arrays since last refinement
    _refine_seg_ids = []         # segment IDs in this refinement batch
    _refine_time_start = 0.0    # start time of current refinement batch

    def _build_buffer():
        if not _chunks:
            return np.array([], dtype=np.float32)
        return np.concatenate(_chunks)

    async def _trigger_refinement(audio_parts, seg_ids, time_start, time_end):
        """Run refinement asynchronously, send text immediately, translate in background."""
        if not refine_model or not seg_ids:
            return
        combined = np.concatenate(audio_parts)
        try:
            refined_text = await loop.run_in_executor(
                None, _refine_transcribe, refine_model, combined
            )
            if not refined_text:
                return

            logger.info(
                f"Refined [{seg_ids[0]}..{seg_ids[-1]}]: "
                f"\"{refined_text[:80]}\""
            )

            # Send refined text immediately (no translation wait)
            await send_refined({
                "replaces": seg_ids,
                "text": refined_text,
                "translation": "",
                "start": time_start,
                "end": time_end,
                "is_partial": False,
            })

            # Translate in background, send as separate update
            if settings.TRANSLATE_ENABLED and send_translation:
                async def _do_translate(text, first_seg_id):
                    try:
                        from .translate import translate_text
                        translation = await loop.run_in_executor(
                            None, translate_text, text
                        )
                        if translation:
                            logger.info(f"Translation [{first_seg_id}]: \"{translation[:80]}\"")
                            await send_translation({
                                "segId": first_seg_id,
                                "translation": translation,
                            })
                    except Exception as e:
                        logger.warning(f"Translation failed: {e}")

                asyncio.create_task(_do_translate(refined_text, seg_ids[0]))
        except Exception as e:
            logger.error(f"Refinement error: {e}")

    chunk_total = 0
    try:
        while not stop_event.is_set():
            try:
                chunk = await asyncio.wait_for(audio_queue.get(), timeout=0.2)
                _chunks.append(chunk)
                _chunks_samples += len(chunk)
                chunk_total += 1
            except asyncio.TimeoutError:
                if chunk_total == 0:
                    logger.warning("realtime: no audio chunks received yet (queue empty)")
                continue

            if chunk_total % 40 == 1:
                buf = _build_buffer()
                rms = float(np.sqrt(np.mean(buf ** 2))) if len(buf) > 0 else 0.0
                logger.info(
                    f"realtime: chunks={chunk_total}, "
                    f"buffer={_chunks_samples}/{buffer_samples} samples "
                    f"({_chunks_samples/sample_rate:.1f}s), rms={rms:.6f}"
                )

            # Lightweight partial at halfway point (non-blocking)
            if not partial_sent and _chunks_samples >= partial_samples:
                partial_sent = True
                partial_audio = _build_buffer()

                async def _do_partial(audio, sp=send_partial):
                    try:
                        p_segs = await loop.run_in_executor(
                            None, _transcribe_buffer, model, audio, True
                        )
                        p_text = " ".join(s["text"] for s in p_segs)
                        if p_text:
                            logger.debug(f"realtime partial: \"{p_text}\"")
                            await sp(p_text)
                    except Exception as e:
                        logger.debug(f"Partial transcription error: {e}")

                asyncio.create_task(_do_partial(partial_audio))

            if _chunks_samples >= buffer_samples:
                audio_slice = _build_buffer()
                _chunks.clear()
                _chunks_samples = 0
                partial_sent = False

                try:
                    segs = await loop.run_in_executor(
                        None, _transcribe_buffer, model, audio_slice
                    )

                    full_text = " ".join(s["text"] for s in segs)
                    if not full_text:
                        # Empty text — accumulate audio for refinement but skip display
                        if refine_model:
                            _refine_audio_parts.append(audio_slice)
                        continue
                    # Note: duplicate text is no longer skipped — refine needs
                    # complete segment ID lists to correctly replace frontend lines

                    segment_counter += 1
                    last_text = full_text
                    seg_start = last_segment_time
                    seg_end = last_segment_time + audio_slice.shape[0] / sample_rate
                    logger.info(f"realtime segment #{segment_counter}: \"{full_text}\"")

                    # Collect word timestamps from TDT, offset to segment time
                    seg_words = []
                    for s in segs:
                        for w in s.get("words", []):
                            seg_words.append({
                                "word": w["word"],
                                "start": round(seg_start + w["start"], 3),
                                "end": round(seg_start + w["end"], 3),
                            })

                    await send_segment(
                        {
                            "id": segment_counter,
                            "text": full_text,
                            "start": seg_start,
                            "end": seg_end,
                            "is_partial": False,
                            "words": seg_words,
                        }
                    )
                    last_segment_time = seg_end

                    # ── Refinement accumulation ──
                    if refine_model:
                        _refine_audio_parts.append(audio_slice)
                        _refine_seg_ids.append(segment_counter)

                        n = len(_refine_seg_ids)
                        has_silence = _detect_silence(audio_slice, sample_rate)
                        has_sentence_end = _has_sentence_end(full_text)

                        should_refine = (
                            has_sentence_end
                            or (n >= settings.REFINE_AFTER_SEGMENTS and has_silence)
                            or n >= settings.REFINE_MAX_SEGMENTS
                        )

                        if should_refine:
                            # Snapshot and clear accumulator
                            r_parts = list(_refine_audio_parts)
                            r_ids = list(_refine_seg_ids)
                            r_start = _refine_time_start
                            r_end = seg_end
                            _refine_audio_parts.clear()
                            _refine_seg_ids.clear()
                            _refine_time_start = seg_end

                            # Fire-and-forget async refinement
                            asyncio.create_task(
                                _trigger_refinement(r_parts, r_ids, r_start, r_end)
                            )

                except Exception as e:
                    logger.error(f"Segment transcription error: {e}")

    except asyncio.CancelledError:
        pass
    finally:
        # Refine any remaining accumulated segments
        if refine_model and _refine_seg_ids:
            try:
                await _trigger_refinement(
                    _refine_audio_parts, _refine_seg_ids,
                    _refine_time_start, last_segment_time,
                )
            except Exception:
                pass
        logger.info("Real-time transcription loop exited.")
