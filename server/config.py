from pydantic_settings import BaseSettings
from typing import Optional


class Settings(BaseSettings):
    # ASR Engine: "whisper" or "parakeet"
    ASR_ENGINE: str = "parakeet"

    # Whisper ASR
    WHISPER_MODEL: str = "medium"
    WHISPER_DEVICE: str = "cuda"
    WHISPER_COMPUTE_TYPE: str = "float16"

    # WhisperX ASR (batched inference + forced alignment)
    WHISPERX_MODEL: str = "medium"
    WHISPERX_BATCH_SIZE: int = 16
    WHISPERX_COMPUTE_TYPE: str = "float16"

    # Parakeet ASR
    PARAKEET_MODEL: str = "nvidia/parakeet-tdt-0.6b-v2"
    PARAKEET_DEVICE: str = "cuda"  # "cuda" or "cpu"

    # Two-pass refinement: fast parakeet → slower whisper for accuracy
    REFINE_ENABLED: bool = True
    REFINE_MODEL: str = "medium"           # faster-whisper model for refinement
    REFINE_DEVICE: str = "cuda"
    REFINE_COMPUTE_TYPE: str = "float16"
    REFINE_AFTER_SEGMENTS: int = 2         # min segments before triggering refine
    REFINE_MAX_SEGMENTS: int = 4           # force refine after this many segments
    REFINE_SILENCE_TAIL: float = 0.3       # seconds of tail audio to check for silence
    REFINE_SILENCE_THRESHOLD: float = 0.012  # RMS threshold for silence detection

    # Translation (EN → ZH after refinement)
    TRANSLATE_ENABLED: bool = True
    TRANSLATE_PROVIDER: str = "google"     # "google" (via deep-translator)

    # Audio
    AUDIO_SAMPLE_RATE: int = 16000
    AUDIO_CHANNELS: int = 1
    CHUNK_DURATION: float = 0.5   # seconds per audio chunk
    BUFFER_DURATION: float = 4.0  # seconds before attempting transcription

    # VAD
    VAD_THRESHOLD: float = 0.3
    VAD_MIN_SILENCE_MS: int = 500

    # Server
    HOST: str = "0.0.0.0"
    PORT: int = 8000

    # Paths
    DATA_DIR: str = "data"
    UPLOAD_DIR: str = "/tmp/subflow_uploads"

    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"


settings = Settings()
