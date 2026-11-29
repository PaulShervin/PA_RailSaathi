"""Voice commands: `POST /api/voice/interpret` classifies a transcribed utterance into one allowlisted intent.

The LLM only classifies (it never produces railway facts); the server validates the intent and its parameters and
returns UNKNOWN for anything else. Requires a valid `X-Session-Token` (issued by `POST /api/planner/sessions` or
`POST /api/chat`) and shares the LLM-route rate limit. No model configured, paused or failing: a 200 with
`UNKNOWN` and `source: "rules"`, never a 500. The utterance is never stored or logged; only the intent, source,
confidence, degradation reason and latency are logged and audited."""

import logging
import time
from typing import Literal

from fastapi import APIRouter, File, Form, Request, Response, UploadFile
from pydantic import BaseModel, Field, field_validator

from app.api.deps import offload
from app.audit.log import AuditEvent
from app.container import Container
from app.harness.errors import PlannerError
from app.security.tokens import TOKEN_HEADER, InvalidSessionToken
from app.voice.providers.base import SpeechError
from app.voice.providers.local.tts import clean_text
from app.voice.schema import VoiceRequest, VoiceResponse

log = logging.getLogger("railsaathi.voice")
router = APIRouter(prefix="/api/voice", tags=["Voice Commands"])


def _session_id(c: Container, token: str | None) -> str:
    try:
        return c.signer.verify(token or "")
    except InvalidSessionToken as exc:
        raise PlannerError("invalid_session_token", "A valid session token is required.") from exc


@router.post("/interpret", response_model=VoiceResponse)
async def interpret_voice(request: Request, payload: VoiceRequest) -> VoiceResponse:
    """Map a spoken command (English, Tamil, Tanglish, Hindi, Hinglish) to an allowlisted app intent."""
    c: Container = request.app.state.container
    session_id = _session_id(c, request.headers.get(TOKEN_HEADER))
    started = time.monotonic()
    result = await offload(c.voice.interpret, payload)
    latency_ms = round((time.monotonic() - started) * 1000)
    log.info("voice interpreted", extra={"fields": {
        "intent": result.intent, "source": result.source, "confidence": result.confidence,
        "reason": result.reason, "latency_ms": latency_ms, "language": payload.language.value}})
    c.audit.record(AuditEvent(at=c.clock.now(), session_id=session_id, type="voice_interpreted",
                              detail={"intent": result.intent, "source": result.source}))
    return VoiceResponse(intent=result.intent, parameters=result.parameters, source=result.source,
                         confidence=result.confidence)


# ---- speech: server-side speech to text and text to speech (providers: app/voice/providers) -------------------------
TRANSCRIBE_PATH = "/api/voice/transcribe"
STT_LANGUAGES = ("en", "ta", "hi", "auto")
NON_AUDIO_PREFIXES = ("text/", "image/", "application/json", "application/x-www-form-urlencoded", "multipart/")


class TranscribeResponse(BaseModel):
    text: str
    language: str | None
    provider: str
    duration_ms: int
    audio_ms: int
    no_speech: bool


class SynthesizeRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2000)  # the configured VOICE_TTS_MAX_CHARS is enforced in the route
    language: Literal["en", "ta", "hi"] = "en"
    rate: float = Field(default=1.0, ge=0.6, le=1.4)

    @field_validator("text")
    @classmethod
    def printable(cls, v: str) -> str:
        cleaned = clean_text(v)
        if not cleaned:
            raise ValueError("text must contain something to say")
        return cleaned


def _speech_error(exc: SpeechError) -> PlannerError:
    return PlannerError(exc.code, exc.message, {"reason": exc.reason})


@router.get("/providers")
async def speech_providers(request: Request) -> dict:
    """Which speech providers exist, their order and whether they are ready. Public, holds no secrets or user data."""
    c: Container = request.app.state.container
    return c.speech.report()


@router.post("/transcribe", response_model=TranscribeResponse)
async def transcribe_speech(request: Request, audio: UploadFile = File(...), language: str = Form("auto")) -> TranscribeResponse:
    """Speech to text for one recorded utterance (multipart `audio`, any container the browser's MediaRecorder makes)."""
    c: Container = request.app.state.container
    s = c.settings
    session_id = _session_id(c, request.headers.get(TOKEN_HEADER))
    if language not in STT_LANGUAGES:
        raise PlannerError("validation_failed", "language must be one of en, ta, hi, auto.")
    ctype = (audio.content_type or "").lower() or None
    if ctype and ctype.startswith(NON_AUDIO_PREFIXES):
        raise PlannerError("unsupported_audio", "The upload is not audio.")
    data = await audio.read(s.voice_stt_max_bytes + 1)
    if len(data) > s.voice_stt_max_bytes:
        raise PlannerError("payload_too_large", "The audio is too large.")
    started = time.monotonic()
    try:
        result = await c.speech.transcribe(data, ctype, language)
    except SpeechError as exc:
        log.info("voice transcription failed", extra={"fields": {"code": exc.code, "reason": exc.reason}})
        raise _speech_error(exc) from exc
    log.info("voice transcribed", extra={"fields": {
        "provider": result.provider, "language": result.language, "audio_ms": result.audio_ms,
        "latency_ms": round((time.monotonic() - started) * 1000), "no_speech": result.no_speech}})
    c.audit.record(AuditEvent(at=c.clock.now(), session_id=session_id, type="voice_transcribed",
                              detail={"provider": result.provider, "no_speech": result.no_speech}))
    return TranscribeResponse(text=result.text, language=result.language, provider=result.provider,
                              duration_ms=result.duration_ms, audio_ms=result.audio_ms, no_speech=result.no_speech)


@router.post("/synthesize")
async def synthesize_speech(request: Request, payload: SynthesizeRequest) -> Response:
    """Text to speech: returns audio/wav. The text is neither stored nor logged."""
    c: Container = request.app.state.container
    _session_id(c, request.headers.get(TOKEN_HEADER))
    if len(payload.text) > c.settings.voice_tts_max_chars:
        raise PlannerError("validation_failed", f"text is longer than {c.settings.voice_tts_max_chars} characters.")
    started = time.monotonic()
    try:
        result = await c.speech.synthesize(payload.text, payload.language, payload.rate)
    except SpeechError as exc:
        log.info("voice synthesis failed", extra={"fields": {"code": exc.code, "reason": exc.reason}})
        raise _speech_error(exc) from exc
    log.info("voice synthesized", extra={"fields": {
        "provider": result.provider, "language": payload.language, "cached": result.cached, "bytes": len(result.audio),
        "latency_ms": round((time.monotonic() - started) * 1000)}})
    return Response(content=result.audio, media_type=result.content_type, headers={
        "X-Voice-Provider": result.provider, "X-Voice-Cache": "hit" if result.cached else "miss",
        "Cache-Control": "no-store"})
