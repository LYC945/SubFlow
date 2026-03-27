"""
End-to-end test: generate a WAV with a TTS tone pattern,
upload it, and verify the full pipeline works.
Run with: python tests/test_e2e.py
(Requires server to be running on localhost:8000)
"""
import json
import math
import struct
import tempfile
import time
import wave
import asyncio

import httpx


BASE = "http://localhost:8000"


def make_sine_wav(path, duration=3.0, freq=440, sr=16000):
    """Create a WAV with a sine wave (won't transcribe as speech, but tests the pipeline)."""
    n = int(duration * sr)
    with wave.open(path, "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        for i in range(n):
            sample = int(16000 * math.sin(2 * math.pi * freq * i / sr))
            wf.writeframes(struct.pack("<h", sample))


async def test_file_pipeline():
    print("=== File Pipeline E2E Test ===\n")

    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    make_sine_wav(tmp.name, duration=2.0)
    print(f"1. Created test WAV: {tmp.name}")

    async with httpx.AsyncClient(base_url=BASE, timeout=60) as client:
        # Upload
        with open(tmp.name, "rb") as f:
            r = await client.post("/api/transcribe", files={"file": ("test.wav", f, "audio/wav")})
        assert r.status_code == 200, f"Upload failed: {r.status_code} {r.text}"
        job_id = r.json()["job_id"]
        print(f"2. Upload OK, job_id={job_id}")

        # Poll job status via REST (simpler than WS for debugging)
        for attempt in range(30):
            await asyncio.sleep(0.5)
            # We can't directly query job status via REST (no endpoint),
            # so we use the WebSocket approach
            break

        # Connect WS and collect messages
        from httpx_ws import aconnect_ws
        async with aconnect_ws(f"{BASE}/ws/file/{job_id}", client) as ws:
            messages = []
            for _ in range(20):
                try:
                    raw = await asyncio.wait_for(ws.receive_text(), timeout=5)
                    msg = json.loads(raw)
                    messages.append(msg)
                    print(f"3. WS [{msg['type']}]: {json.dumps(msg)[:120]}")
                    if msg["type"] in ("transcript", "error"):
                        break
                except asyncio.TimeoutError:
                    print("   (timeout, retrying)")

        # Analyze
        types = [m["type"] for m in messages]
        print(f"\n4. Message types received: {types}")

        if "transcript" in types:
            t = next(m for m in messages if m["type"] == "transcript")
            d = t["data"]
            print(f"   Duration: {d['duration']}s, Segments: {len(d['segments'])}")
            for s in d["segments"][:3]:
                print(f"   [{s['start']:.1f}-{s['end']:.1f}] {s['text']}")
            print("\n✓ File pipeline works!")
        elif "error" in types:
            e = next(m for m in messages if m["type"] == "error")
            print(f"\n✗ Error: {e['message']}")
        else:
            print(f"\n✗ No transcript or error received. Got: {types}")


async def test_realtime_connection():
    print("\n=== Real-time Connection Test ===\n")

    async with httpx.AsyncClient(base_url=BASE, timeout=15) as client:
        from httpx_ws import aconnect_ws
        try:
            async with aconnect_ws(f"{BASE}/ws/realtime", client) as ws:
                messages = []
                for _ in range(5):
                    try:
                        raw = await asyncio.wait_for(ws.receive_text(), timeout=6)
                        msg = json.loads(raw)
                        messages.append(msg)
                        print(f"1. WS [{msg.get('event', '?')}]: {json.dumps(msg)[:100]}")

                        if msg.get("event") == "error":
                            print(f"\n✗ Audio error: {msg['data'].get('message', '?')}")
                            return

                        if msg.get("event") in ("segment", "partial"):
                            print(f"   Text: {msg['data'].get('text', '')}")
                    except asyncio.TimeoutError:
                        print("   (timeout)")

                if messages:
                    events = [m.get("event") for m in messages]
                    print(f"\n2. Events received: {events}")
                    if "status" in events:
                        print("✓ Real-time WebSocket connects and receives status.")
                        print("  (Speak into mic to test transcription)")
                    else:
                        print(f"  Events: {events}")

                await ws.send_text(json.dumps({"action": "stop"}))
        except Exception as e:
            print(f"✗ Connection failed: {e}")


async def test_audio_devices():
    print("\n=== Audio Devices Test ===\n")
    async with httpx.AsyncClient(base_url=BASE, timeout=10) as client:
        r = await client.get("/api/audio-devices")
        devices = r.json()["devices"]
        print(f"Found {len(devices)} devices:")
        for d in devices:
            tag = " ← LOOPBACK" if d["is_monitor"] else ""
            print(f"  [{d['index']}] {d['name']}{tag}")


async def main():
    await test_audio_devices()
    await test_file_pipeline()
    await test_realtime_connection()
    print("\n=== Done ===")


if __name__ == "__main__":
    asyncio.run(main())
