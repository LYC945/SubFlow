from pydantic import BaseModel
from typing import List, Optional


class WordTimestamp(BaseModel):
    word: str
    start: float
    end: float


class Segment(BaseModel):
    id: int
    start: float
    end: float
    text: str
    words: List[WordTimestamp] = []
    is_partial: bool = False


class TranscriptResult(BaseModel):
    type: str = "file"
    duration: float
    segments: List[Segment]


class RealtimeSegmentEvent(BaseModel):
    type: str = "realtime"
    event: str  # "segment" | "partial" | "status"
    data: dict


class AudioDevice(BaseModel):
    index: int
    name: str
    channels: int
    sample_rate: float
    is_monitor: bool = False  # PulseAudio loopback/monitor device


class AudioSourceRequest(BaseModel):
    device_index: int


class TranscriptionProgress(BaseModel):
    type: str = "progress"
    percent: float
    message: str = ""
