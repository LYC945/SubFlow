"""
SubFlow — FastAPI entry point.
Routes:
  GET  /                          → index.html
  GET  /api/audio-devices         → list input devices
  POST /api/audio-source          → select input device
  POST /api/transcribe            → upload file, return full transcript
  WS   /ws/realtime               → real-time ASR stream
  WS   /ws/file/{job_id}          → progress + playback sync for file mode
"""
import asyncio
import json
import logging
import os
import tempfile
import uuid
from pathlib import Path
from typing import Dict, Optional

import aiofiles
import numpy as np
from fastapi import FastAPI, UploadFile, File, Form, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .audio_capture import (
    list_audio_devices,
    get_selected_device,
    set_selected_device,
)
from .asr_file import transcribe_file
from .asr_realtime import run_realtime_transcription
from .config import settings
from .models import AudioSourceRequest
from .nlp import analyze_text
from .dictionary import lookup, lookup_full
from .dict_zh import lookup_zh
from .history import save_session, list_sessions, load_session, delete_session, get_audio_path

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s — %(message)s",
)
logger = logging.getLogger(__name__)

app = FastAPI(title="SubFlow", version="1.0.0")


def _extract_vocab(text: str, threshold: int = 2) -> list:
    """Run NLP + dictionary on text, return vocab list for frontend."""
    words = analyze_text(text, threshold=threshold)
    vocab = []
    for w in words:
        def_en = lookup(w["lemma"])
        def_zh = lookup_zh(w["lemma"])
        if def_en or def_zh:
            vocab.append({
                "word": w["word"],
                "lemma": w["lemma"],
                "level": w["level"],
                "definition": def_en or "",
                "definition_zh": def_zh or "",
            })
    return vocab

# ── Static files ────────────────────────────────────────────────────────────
FRONTEND_DIR = Path(__file__).parent.parent / "frontend"


@app.get("/")
async def index():
    return FileResponse(FRONTEND_DIR / "index.html")


# Mount static assets AFTER the explicit route above
app.mount("/css", StaticFiles(directory=FRONTEND_DIR / "css"), name="css")
app.mount("/js", StaticFiles(directory=FRONTEND_DIR / "js"), name="js")
app.mount("/assets", StaticFiles(directory=FRONTEND_DIR / "assets"), name="assets")

# ── In-memory job store for file transcription ───────────────────────────────
# job_id → {"status": "pending"|"done"|"error", "result": dict, "progress": float}
_jobs: Dict[str, dict] = {}

# ── Audio device API ─────────────────────────────────────────────────────────


@app.get("/api/audio-devices")
async def api_list_devices():
    devices = list_audio_devices()
    return {"devices": [d.model_dump() for d in devices]}


@app.get("/api/lookup")
async def api_lookup(word: str):
    """Full dictionary lookup for a single word."""
    loop = asyncio.get_event_loop()
    en_full = await loop.run_in_executor(None, lookup_full, word)
    zh_def = await loop.run_in_executor(None, lookup_zh, word)
    if not en_full and not zh_def:
        raise HTTPException(status_code=404, detail="Word not found")
    return {
        "word": word,
        "entries": en_full["entries"] if en_full else [],
        "definition_zh": zh_def or "",
    }


# ── History API ──────────────────────────────────────────────────────────────


@app.get("/api/history")
async def api_history_list():
    """List all saved sessions (metadata only)."""
    sessions = list_sessions()
    return {"sessions": sessions}


@app.get("/api/history/{sid}")
async def api_history_get(sid: str):
    """Load a full session by ID."""
    session = load_session(sid)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    return session


@app.post("/api/history")
async def api_history_save(body: dict):
    """Save a session (used by realtime mode to persist segments)."""
    mode = body.get("mode", "realtime")
    segments = body.get("segments", [])
    filename = body.get("filename")
    duration = body.get("duration")
    meta = save_session(mode, segments, filename=filename, duration=duration)
    return meta


@app.post("/api/history/upload")
async def api_history_upload(
    audio: UploadFile = File(...),
    mode: str = Form("realtime"),
    segments_json: str = Form("[]"),
    duration: float = Form(0),
):
    """Save a session with an audio file (used by realtime recording)."""
    import json as _json
    try:
        segments = _json.loads(segments_json)
    except (ValueError, TypeError):
        segments = []

    # Save uploaded audio to a temp file
    suffix = Path(audio.filename or "recording.webm").suffix or ".webm"
    tmp_path = f"/tmp/subflow_rec_{uuid.uuid4().hex[:8]}{suffix}"
    async with aiofiles.open(tmp_path, "wb") as f:
        content = await audio.read()
        await f.write(content)

    meta = save_session(mode, segments, duration=duration, audio_path=tmp_path)
    return meta


@app.get("/api/history/{sid}/audio")
async def api_history_audio(sid: str):
    """Stream the audio file for a history session."""
    path = get_audio_path(sid)
    if not path:
        raise HTTPException(status_code=404, detail="Audio not found")
    # Serve with correct MIME type based on file extension
    ext = path.suffix.lower()
    mime_map = {
        ".mp3": "audio/mpeg",
        ".webm": "audio/webm",
        ".ogg": "audio/ogg",
        ".wav": "audio/wav",
        ".flac": "audio/flac",
        ".m4a": "audio/mp4",
        ".aac": "audio/aac",
    }
    media_type = mime_map.get(ext, "audio/mpeg")
    return FileResponse(path, media_type=media_type)


@app.delete("/api/history/{sid}")
async def api_history_delete(sid: str):
    """Delete a saved session."""
    ok = delete_session(sid)
    if not ok:
        raise HTTPException(status_code=404, detail="Session not found")
    return {"ok": True}


@app.post("/api/audio-source")
async def api_set_source(req: AudioSourceRequest):
    devices = list_audio_devices()
    indices = [d.index for d in devices]
    if req.device_index not in indices:
        raise HTTPException(status_code=404, detail="Device not found")
    set_selected_device(req.device_index)
    return {"ok": True, "device_index": req.device_index}


# ── File transcription API ───────────────────────────────────────────────────


@app.post("/api/transcribe")
async def api_transcribe(file: UploadFile = File(...)):
    job_id = str(uuid.uuid4())
    _jobs[job_id] = {"status": "pending", "result": None, "progress": 0.0,
                     "filename": file.filename}

    # Save upload to tmp
    suffix = Path(file.filename or "audio").suffix or ".tmp"
    tmp_path = f"/tmp/subflow_{job_id}{suffix}"
    async with aiofiles.open(tmp_path, "wb") as f:
        content = await file.read()
        await f.write(content)

    # Kick off transcription in the background
    asyncio.create_task(_run_file_transcription(job_id, tmp_path))

    return {"job_id": job_id}


async def _run_file_transcription(job_id: str, audio_path: str):
    def _progress(pct: float):
        if job_id in _jobs:
            _jobs[job_id]["progress"] = pct

    try:
        result = await transcribe_file(audio_path, progress_cb=_progress)
        # Enrich each segment with vocabulary + translation
        loop = asyncio.get_event_loop()
        for seg in result.get("segments", []):
            try:
                vocab = await loop.run_in_executor(None, _extract_vocab, seg["text"])
                seg["vocab"] = vocab
            except Exception:
                seg["vocab"] = []
            if settings.TRANSLATE_ENABLED:
                try:
                    from .translate import translate_text
                    translation = await loop.run_in_executor(None, translate_text, seg["text"])
                    seg["translation"] = translation or ""
                except Exception:
                    seg["translation"] = ""
        _jobs[job_id]["status"] = "done"
        _jobs[job_id]["result"] = result
        # Auto-save to history (moves audio file into history dir)
        try:
            fname = _jobs[job_id].get("filename")
            save_session("file", result.get("segments", []),
                         filename=fname, duration=result.get("duration"),
                         audio_path=audio_path)
        except Exception as e:
            logger.warning(f"History auto-save failed: {e}")
            # Clean up tmp if history save failed
            try:
                os.unlink(audio_path)
            except OSError:
                pass
    except Exception as e:
        logger.error(f"Transcription job {job_id} failed: {e}")
        _jobs[job_id]["status"] = "error"
        _jobs[job_id]["error"] = str(e)
        try:
            os.unlink(audio_path)
        except OSError:
            pass


# ── WebSocket: real-time ASR ─────────────────────────────────────────────────

# Per-client transcription state
# Each connected client gets its own audio queue + transcription task
_realtime_clients: set = set()


async def _send_to_client(ws: WebSocket, event: str, data):
    """Send a realtime event to a single client."""
    if event == "segment":
        msg = json.dumps({"type": "realtime", "event": "segment", "data": data})
    elif event == "partial":
        msg = json.dumps({"type": "realtime", "event": "partial", "data": {"text": data}})
    else:
        msg = json.dumps({"type": "realtime", "event": event, "data": data})
    await ws.send_text(msg)


@app.websocket("/ws/realtime")
async def ws_realtime(ws: WebSocket):
    await ws.accept()
    _realtime_clients.add(ws)
    logger.info(f"Real-time client connected. Total: {len(_realtime_clients)}")

    await ws.send_text(json.dumps({"type": "realtime", "event": "status", "data": {"state": "listening"}}))

    # Per-client audio queue + transcription loop
    audio_queue = asyncio.Queue(maxsize=500)
    stop_event = asyncio.Event()

    async def send_segment(data):
        loop = asyncio.get_event_loop()
        try:
            vocab = await loop.run_in_executor(None, _extract_vocab, data["text"])
            data["vocab"] = vocab
            logger.info(f"Vocab: {len(vocab)} words from \"{data['text'][:60]}\"")
        except Exception as e:
            logger.warning(f"Vocab extraction failed: {e}")
            data["vocab"] = []
        await _send_to_client(ws, "segment", data)

        # Immediate translation (non-blocking)
        if settings.TRANSLATE_ENABLED:
            seg_text, seg_id = data["text"], data["id"]
            async def _translate_seg(text=seg_text, sid=seg_id):
                try:
                    from .translate import translate_text
                    translation = await loop.run_in_executor(None, translate_text, text)
                    if translation:
                        await send_translation({"segId": sid, "translation": translation})
                except Exception as e:
                    logger.debug(f"Segment translation failed: {e}")
            asyncio.create_task(_translate_seg())

    async def send_partial(text):
        await _send_to_client(ws, "partial", text)

    async def send_refined(data):
        loop = asyncio.get_event_loop()
        try:
            vocab = await loop.run_in_executor(None, _extract_vocab, data["text"])
            data["vocab"] = vocab
        except Exception as e:
            logger.warning(f"Refined vocab extraction failed: {e}")
            data["vocab"] = []
        await _send_to_client(ws, "refined", data)

    async def send_translation(data):
        await _send_to_client(ws, "translation", data)

    # Start transcription loop for this client
    asr_task = asyncio.create_task(
        run_realtime_transcription(
            audio_queue, send_segment, send_partial, stop_event,
            send_refined=send_refined,
            send_translation=send_translation,
        )
    )

    try:
        while True:
            msg = await ws.receive()

            if msg["type"] == "websocket.receive":
                # Binary = PCM audio from browser mic
                if "bytes" in msg and msg["bytes"]:
                    pcm = np.frombuffer(msg["bytes"], dtype=np.float32)
                    try:
                        audio_queue.put_nowait(pcm)
                    except asyncio.QueueFull:
                        pass  # drop oldest-ish; queue is large enough

                # Text = JSON commands
                elif "text" in msg and msg["text"]:
                    try:
                        data = json.loads(msg["text"])
                        if data.get("action") == "stop":
                            break
                    except (json.JSONDecodeError, ValueError):
                        pass

            elif msg["type"] == "websocket.disconnect":
                break

    except WebSocketDisconnect:
        pass
    finally:
        stop_event.set()
        asr_task.cancel()
        _realtime_clients.discard(ws)
        logger.info(f"Real-time client disconnected. Total: {len(_realtime_clients)}")


# ── WebSocket: file mode progress + sync ─────────────────────────────────────


@app.websocket("/ws/file/{job_id}")
async def ws_file(ws: WebSocket, job_id: str):
    await ws.accept()

    if job_id not in _jobs:
        await ws.send_text(json.dumps({"type": "error", "message": "Unknown job"}))
        await ws.close()
        return

    try:
        # Stream progress until job completes
        while True:
            job = _jobs.get(job_id)
            if not job:
                break

            if job["status"] == "pending":
                await ws.send_text(
                    json.dumps({
                        "type": "progress",
                        "percent": job["progress"],
                        "message": "Transcribing…",
                    })
                )
                await asyncio.sleep(0.5)

            elif job["status"] == "done":
                await ws.send_text(json.dumps({"type": "progress", "percent": 100.0, "message": "Done"}))
                await ws.send_text(json.dumps({"type": "transcript", "data": job["result"]}))
                break

            elif job["status"] == "error":
                await ws.send_text(
                    json.dumps({"type": "error", "message": job.get("error", "Transcription failed")})
                )
                break

        # After transcript delivered, keep WS open for playback sync messages
        # (client can send {"action": "seek", "time": 12.5} — reserved for Phase 2)
        while True:
            try:
                raw = await asyncio.wait_for(ws.receive_text(), timeout=30.0)
                _ = json.loads(raw)  # parse but ignore for now
            except asyncio.TimeoutError:
                await ws.send_text(json.dumps({"type": "ping"}))
            except WebSocketDisconnect:
                break

    except WebSocketDisconnect:
        pass
    finally:
        logger.info(f"File WS closed for job {job_id}")
        # Clean up job from memory after a delay
        asyncio.create_task(_cleanup_job(job_id, delay=300))


async def _cleanup_job(job_id: str, delay: int = 300):
    await asyncio.sleep(delay)
    _jobs.pop(job_id, None)


# ── Startup: pre-load the model ──────────────────────────────────────────────


@app.on_event("startup")
async def startup_event():
    logger.info("SubFlow starting — pre-loading ASR models…")
    from .asr_realtime import get_model, get_refine_model
    await get_model()
    await get_refine_model()
    # Pre-load NLP pipeline (spaCy + cefrpy + WordNet)
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, _extract_vocab, "warmup")
    await loop.run_in_executor(None, lookup_zh, "warmup")
    # Pre-warm translator
    if settings.TRANSLATE_ENABLED:
        try:
            from .translate import translate_text
            await loop.run_in_executor(None, translate_text, "warmup")
        except Exception as e:
            logger.warning(f"Translator warmup failed: {e}")
    logger.info("Ready.")
