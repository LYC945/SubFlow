"""
Audio capture abstraction.
Supports microphone input and PulseAudio monitor (loopback) devices.
"""
import asyncio
import logging
import threading
from typing import Callable, List, Optional

import numpy as np

from .config import settings
from .models import AudioDevice

logger = logging.getLogger(__name__)


def list_audio_devices() -> List[AudioDevice]:
    """Return all available input devices, flagging PulseAudio monitors."""
    devices = []
    try:
        import sounddevice as sd
        device_list = sd.query_devices()
        for idx, dev in enumerate(device_list):
            if dev["max_input_channels"] < 1:
                continue
            is_monitor = (
                "monitor" in dev["name"].lower()
                or "loopback" in dev["name"].lower()
                or "pulse" in dev["name"].lower()
            )
            devices.append(
                AudioDevice(
                    index=idx,
                    name=dev["name"],
                    channels=dev["max_input_channels"],
                    sample_rate=dev["default_samplerate"],
                    is_monitor=is_monitor,
                )
            )
    except Exception as e:
        logger.error(f"Error listing audio devices: {e}")
    return devices


class AudioStream:
    """
    Thread-safe audio input stream.
    Captures audio chunks and puts them into an asyncio queue.
    """

    def __init__(
        self,
        device_index: Optional[int],
        loop: asyncio.AbstractEventLoop,
        queue: asyncio.Queue,
    ):
        self.device_index = device_index
        self.loop = loop
        self.queue = queue
        self._stream = None  # sd.InputStream, lazy-loaded
        self._running = False

    def _callback(self, indata: np.ndarray, frames: int, time, status):
        if status:
            logger.warning(f"Audio stream status: {status}")
        if self._running:
            chunk = indata.copy().flatten().astype(np.float32)
            rms = float(np.sqrt(np.mean(chunk ** 2)))
            self._chunk_count = getattr(self, "_chunk_count", 0) + 1
            # Log every 20 chunks (~10s) to confirm audio is flowing
            if self._chunk_count % 20 == 1:
                logger.info(
                    f"Audio chunk #{self._chunk_count}: "
                    f"frames={frames}, rms={rms:.6f}, "
                    f"queue_size={self.queue.qsize()}"
                )
            # Thread-safe put into the asyncio queue
            asyncio.run_coroutine_threadsafe(self.queue.put(chunk), self.loop)

    def start(self):
        try:
            import sounddevice as sd
        except OSError as e:
            raise RuntimeError(
                "PortAudio library not found. Install it with: "
                "sudo apt-get install libportaudio2"
            ) from e
        self._running = True
        blocksize = int(settings.AUDIO_SAMPLE_RATE * settings.CHUNK_DURATION)
        self._stream = sd.InputStream(
            device=self.device_index,
            samplerate=settings.AUDIO_SAMPLE_RATE,
            channels=settings.AUDIO_CHANNELS,
            dtype="float32",
            blocksize=blocksize,
            callback=self._callback,
        )
        self._stream.start()
        logger.info(
            f"Audio stream started on device {self.device_index}, "
            f"blocksize={blocksize}"
        )

    def stop(self):
        self._running = False
        if self._stream:
            try:
                self._stream.stop()
                self._stream.close()
            except Exception as e:
                logger.warning(f"Error stopping audio stream: {e}")
            self._stream = None
        logger.info("Audio stream stopped")


# Global selected device index (None = system default)
_selected_device_index: Optional[int] = None


def get_selected_device() -> Optional[int]:
    return _selected_device_index


def set_selected_device(index: Optional[int]):
    global _selected_device_index
    _selected_device_index = index
    logger.info(f"Audio source set to device index: {index}")
