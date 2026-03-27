"""
History persistence — save / list / load / delete transcription sessions.

Each session is a JSON file in data/history/{id}.json.
Audio files are stored alongside as data/history/{id}.{ext}.
"""
import json
import logging
import os
import shutil
import time
from pathlib import Path
from typing import List, Optional

from .config import settings

logger = logging.getLogger(__name__)

_HISTORY_DIR = Path(settings.DATA_DIR) / "history"


def _ensure_dir():
    _HISTORY_DIR.mkdir(parents=True, exist_ok=True)


def _gen_id() -> str:
    """Short, URL-safe, time-sortable ID."""
    t = int(time.time() * 1000)
    return f"{t:x}"


def save_session(
    mode: str,
    segments: list,
    filename: Optional[str] = None,
    duration: Optional[float] = None,
    audio_path: Optional[str] = None,
) -> dict:
    """Save a transcription session to disk. Returns the metadata dict.

    If audio_path is provided, the file is moved into the history directory.
    """
    _ensure_dir()
    sid = _gen_id()

    # Move audio file into history dir
    audio_file = None
    if audio_path and os.path.exists(audio_path):
        ext = Path(audio_path).suffix or ".wav"
        audio_file = f"{sid}{ext}"
        dest = _HISTORY_DIR / audio_file
        shutil.move(audio_path, dest)
        logger.info(f"History audio saved: {dest}")

    record = {
        "id": sid,
        "mode": mode,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "filename": filename,
        "duration": duration,
        "segment_count": len(segments),
        "audio_file": audio_file,
        "segments": segments,
    }

    path = _HISTORY_DIR / f"{sid}.json"
    with open(path, "w", encoding="utf-8") as f:
        json.dump(record, f, ensure_ascii=False)

    logger.info(f"History saved: {sid} ({mode}, {len(segments)} segments)")
    return _meta(record)


def list_sessions() -> List[dict]:
    """Return metadata for all sessions, newest first."""
    _ensure_dir()
    results = []
    for p in _HISTORY_DIR.glob("*.json"):
        try:
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f)
            results.append(_meta(data))
        except Exception as e:
            logger.warning(f"Skipping corrupt history file {p}: {e}")
    results.sort(key=lambda x: x["created_at"], reverse=True)
    return results


def load_session(sid: str) -> Optional[dict]:
    """Load a full session by ID, or None if not found."""
    path = _HISTORY_DIR / f"{sid}.json"
    if not path.exists():
        return None
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def get_audio_path(sid: str) -> Optional[Path]:
    """Return the audio file path for a session, or None."""
    session = load_session(sid)
    if not session or not session.get("audio_file"):
        return None
    path = _HISTORY_DIR / session["audio_file"]
    return path if path.exists() else None


def delete_session(sid: str) -> bool:
    """Delete a session and its audio file. Returns True if deleted."""
    path = _HISTORY_DIR / f"{sid}.json"
    if not path.exists():
        return False

    # Delete audio file if present
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        audio_file = data.get("audio_file")
        if audio_file:
            audio_path = _HISTORY_DIR / audio_file
            if audio_path.exists():
                audio_path.unlink()
    except Exception:
        pass

    path.unlink()
    logger.info(f"History deleted: {sid}")
    return True


def _meta(record: dict) -> dict:
    """Extract metadata (no segments) for listing."""
    preview = ""
    segs = record.get("segments", [])
    if segs:
        preview = segs[0].get("text", "")[:80]
    return {
        "id": record["id"],
        "mode": record["mode"],
        "created_at": record["created_at"],
        "filename": record.get("filename"),
        "duration": record.get("duration"),
        "segment_count": record.get("segment_count", len(segs)),
        "has_audio": bool(record.get("audio_file")),
        "preview": preview,
    }
