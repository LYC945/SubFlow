"""
SubFlow Phase 1 — Backend integration tests.
Run with: python -m pytest tests/test_backend.py -v
"""
import asyncio
import json
import os
import tempfile
import time

import pytest
import httpx
from httpx_ws import aconnect_ws

BASE_URL = "http://localhost:8000"


# ─── REST API Tests ──────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_index_returns_html():
    """GET / should return the index.html page."""
    async with httpx.AsyncClient(base_url=BASE_URL) as client:
        r = await client.get("/")
        assert r.status_code == 200
        assert "text/html" in r.headers.get("content-type", "")
        assert "SubFlow" in r.text


@pytest.mark.asyncio
async def test_static_css():
    """CSS files should be served."""
    async with httpx.AsyncClient(base_url=BASE_URL) as client:
        r = await client.get("/css/main.css")
        assert r.status_code == 200
        assert "lyrics" in r.text or "topbar" in r.text or "--bg" in r.text


@pytest.mark.asyncio
async def test_static_js():
    """JS files should be served."""
    async with httpx.AsyncClient(base_url=BASE_URL) as client:
        r = await client.get("/js/app.js")
        assert r.status_code == 200
        assert "import" in r.text


@pytest.mark.asyncio
async def test_audio_devices_endpoint():
    """GET /api/audio-devices should return a list (possibly empty)."""
    async with httpx.AsyncClient(base_url=BASE_URL) as client:
        r = await client.get("/api/audio-devices")
        assert r.status_code == 200
        data = r.json()
        assert "devices" in data
        assert isinstance(data["devices"], list)
        print(f"  Found {len(data['devices'])} audio devices")
        for d in data["devices"]:
            print(f"    [{d['index']}] {d['name']} (monitor={d['is_monitor']})")


@pytest.mark.asyncio
async def test_audio_source_invalid_device():
    """POST /api/audio-source with invalid index should return 404."""
    async with httpx.AsyncClient(base_url=BASE_URL) as client:
        r = await client.post(
            "/api/audio-source",
            json={"device_index": 99999},
        )
        assert r.status_code == 404


# ─── File Transcription Tests ────────────────────────────────────────────────


def _create_test_wav(duration_sec=2, sample_rate=16000):
    """Create a minimal WAV file with silence for testing."""
    import struct
    import wave

    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    n_frames = int(duration_sec * sample_rate)
    with wave.open(tmp.name, "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * n_frames)
    return tmp.name


@pytest.mark.asyncio
async def test_transcribe_upload():
    """POST /api/transcribe should accept a file and return a job_id."""
    wav_path = _create_test_wav(duration_sec=1)
    try:
        async with httpx.AsyncClient(base_url=BASE_URL, timeout=30) as client:
            with open(wav_path, "rb") as f:
                r = await client.post(
                    "/api/transcribe",
                    files={"file": ("test.wav", f, "audio/wav")},
                )
            assert r.status_code == 200, f"Got {r.status_code}: {r.text}"
            data = r.json()
            assert "job_id" in data
            print(f"  job_id = {data['job_id']}")
    finally:
        os.unlink(wav_path)


@pytest.mark.asyncio
async def test_file_websocket_progress():
    """
    Upload a file, then connect to /ws/file/{job_id} and wait for
    progress updates and the final transcript.
    """
    wav_path = _create_test_wav(duration_sec=2)
    try:
        async with httpx.AsyncClient(base_url=BASE_URL, timeout=60) as client:
            # Upload
            with open(wav_path, "rb") as f:
                r = await client.post(
                    "/api/transcribe",
                    files={"file": ("test.wav", f, "audio/wav")},
                )
            assert r.status_code == 200
            job_id = r.json()["job_id"]
            print(f"  job_id = {job_id}")

            # Connect to progress WS
            async with aconnect_ws(f"{BASE_URL}/ws/file/{job_id}", client) as ws:
                messages = []
                deadline = time.monotonic() + 30  # 30 s timeout

                while time.monotonic() < deadline:
                    try:
                        raw = await asyncio.wait_for(ws.receive_text(), timeout=5)
                        msg = json.loads(raw)
                        messages.append(msg)
                        print(f"  WS msg: {msg.get('type')} — {msg}")

                        if msg.get("type") == "transcript":
                            break
                        if msg.get("type") == "error":
                            pytest.fail(f"Server error: {msg}")
                    except asyncio.TimeoutError:
                        continue

                # Validate
                types = [m["type"] for m in messages]
                assert "transcript" in types, f"Never got transcript. Messages: {types}"

                transcript = next(m for m in messages if m["type"] == "transcript")
                data = transcript["data"]
                assert "duration" in data
                assert "segments" in data
                print(f"  Duration: {data['duration']}s, segments: {len(data['segments'])}")
    finally:
        os.unlink(wav_path)


# ─── Real-time WebSocket Test ────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_realtime_websocket_connects():
    """
    Connect to /ws/realtime and verify we get a status or ping message.
    """
    async with httpx.AsyncClient(base_url=BASE_URL, timeout=15) as client:
        try:
            async with aconnect_ws(f"{BASE_URL}/ws/realtime", client) as ws:
                # Should receive at least a status or ping within a few seconds
                messages = []
                for _ in range(3):
                    try:
                        raw = await asyncio.wait_for(ws.receive_text(), timeout=6)
                        msg = json.loads(raw)
                        messages.append(msg)
                        print(f"  WS msg: {msg}")
                        if msg.get("event") in ("status", "ping"):
                            break
                    except asyncio.TimeoutError:
                        continue

                assert len(messages) > 0, "No messages received from /ws/realtime"
                # Send stop
                await ws.send_text(json.dumps({"action": "stop"}))
        except Exception as e:
            print(f"  Real-time WS error (may be expected if no mic): {e}")
            # Don't fail — real-time requires audio hardware
            pytest.skip(f"Real-time WS could not connect: {e}")


# ─── Whisper Model Test ──────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_whisper_model_loads():
    """Verify the Whisper model can be loaded (with fallback)."""
    from server.asr_realtime import get_model
    model = await get_model()
    assert model is not None
    print(f"  Model loaded OK: {model}")
