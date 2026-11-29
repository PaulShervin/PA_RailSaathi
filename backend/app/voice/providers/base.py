"""Speech provider contracts.

A provider turns audio into text (STT) or text into audio (TTS). Providers are server side (`kind="server"`:
the hosted gateway P1 and the local models P2) or client side (`kind="client"`: the browser's Web Speech API P3, which
the server can only report, never run). The registry (`registry.py`) owns ordering, fallback and health, so an
implementation only has to do its one job and raise the right error.

Error contract (how the registry decides what to do):
  ProviderUnavailable  not configured, model missing or failed to load       -> counts as a failure, try the next provider
  ProviderTimeout      the provider took too long                            -> counts as a failure, try the next provider
  InvalidAudio         empty, undecodable or too long audio                  -> not a failure of the provider, try the next
  ProviderBusy         no free slot within the queue wait                    -> not a failure, answered 429 (retry shortly)
Silence is not an error: return a Transcription with `no_speech=True` and empty text. Never invent a transcript.
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any

STT_LANGUAGES = ("en", "ta", "hi")  # plus "auto" for STT only
TTS_LANGUAGES = ("en", "ta", "hi")


class SpeechError(Exception):
    """Base class. `code` is the stable API error code, `status` its HTTP status (see PlannerError.STATUS)."""

    code = "speech_unavailable"
    status = 503

    def __init__(self, message: str = "", reason: str | None = None) -> None:
        super().__init__(message or self.code)
        self.message = message or self.code
        self.reason = reason or self.code


class ProviderUnavailable(SpeechError):
    code, status = "speech_unavailable", 503


class ProviderTimeout(SpeechError):
    code, status = "speech_timeout", 504


class InvalidAudio(SpeechError):
    code, status = "invalid_audio", 400


class ProviderBusy(SpeechError):
    code, status = "voice_busy", 429


@dataclass(frozen=True)
class ProviderInfo:
    id: str
    kind: str  # "server" | "client"
    configured: bool
    ready: bool
    reason: str | None = None
    detail: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {"id": self.id, "kind": self.kind, "configured": self.configured, "ready": self.ready,
                "reason": self.reason, "detail": self.detail} if self.detail else {
            "id": self.id, "kind": self.kind, "configured": self.configured, "ready": self.ready, "reason": self.reason}


@dataclass(frozen=True)
class Transcription:
    text: str
    language: str | None
    provider: str
    duration_ms: int  # processing time
    audio_ms: int  # length of the uploaded audio
    no_speech: bool = False


@dataclass(frozen=True)
class SynthResult:
    audio: bytes
    content_type: str
    provider: str
    cached: bool = False


class SttProvider(ABC):
    """Speech to text. Implementations must be safe to call concurrently and must bound their own work."""

    id: str = ""
    kind: str = "server"

    @abstractmethod
    def info(self) -> ProviderInfo:
        """Cheap availability report: configured, ready, a reason when not, capabilities in `detail`. Never raises."""

    @abstractmethod
    async def transcribe(self, audio: bytes, content_type: str | None, language: str) -> Transcription:
        """`language` is "en", "ta", "hi" or "auto". Raises the errors documented in the module docstring."""


class TtsProvider(ABC):
    """Text to speech. `text` is already sanitised and length-limited by the API layer; `rate` is 0.6..1.4."""

    id: str = ""
    kind: str = "server"

    @abstractmethod
    def info(self) -> ProviderInfo:
        """Cheap availability report. Never raises."""

    @abstractmethod
    async def synthesize(self, text: str, language: str, rate: float) -> SynthResult:
        """Returns playable audio (WAV preferred). Raises the errors documented in the module docstring."""
