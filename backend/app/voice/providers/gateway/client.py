"""P1 speech providers: Deepgram STT and TTS through the RailSaathi AI gateway (Cloudflare Worker).

They implement the same contracts as the local providers, so the registry orders them and falls back to `local`
(and the client to `browser`) on any failure. Error mapping onto the registry's contract:

  invalid_audio / unsupported_audio / audio_too_long / payload_too_large  -> InvalidAudio (try the next provider)
  timeout / provider_timeout                                             -> ProviderTimeout (counts as a failure)
  unsupported_language (TTS voice not available)                         -> LanguageUnsupported: next provider, but
                                                                            NOT a failure (other languages still work)
  anything else (quota, auth, disabled, 5xx, network)                    -> ProviderUnavailable (counts as a failure)

Transcripts are never invented: an empty transcript is `no_speech=True`; confidence and language are passed on only
when Deepgram returned them.
"""

import json
import time

from app.gateway.client import GatewayClient, GatewayError
from app.voice.providers.base import (
    InvalidAudio,
    ProviderInfo,
    ProviderTimeout,
    ProviderUnavailable,
    SpeechError,
    SttProvider,
    SynthResult,
    Transcription,
    TtsProvider,
)

AUDIO_ERRORS = frozenset({"invalid_audio", "unsupported_audio", "audio_too_long", "payload_too_large"})
TIMEOUT_ERRORS = frozenset({"timeout", "provider_timeout"})
UNSUPPORTED_LANGUAGE_COOLDOWN_S = 600.0


class LanguageUnsupported(SpeechError):
    """The gateway has no usable voice for this language. The registry tries the next provider without counting a
    failure, so one unsupported language never pauses the gateway for the others."""

    code, status = "speech_unavailable", 503


def _map(exc: GatewayError) -> SpeechError:
    reason = f"gateway_{exc.code}"
    if exc.code in AUDIO_ERRORS:
        return InvalidAudio("The audio could not be used.", reason)
    if exc.code in TIMEOUT_ERRORS:
        return ProviderTimeout("The cloud speech service took too long.", reason)
    if exc.code == "unsupported_language":
        return LanguageUnsupported("The cloud speech service has no voice for this language.", reason)
    return ProviderUnavailable("The cloud speech service is unavailable.", reason)


def _info(client: GatewayClient, capability: str, detail: dict) -> ProviderInfo:
    reason = client.unavailable_reason(capability)
    return ProviderInfo("gateway", "server", True, reason is None, reason,
                        {**detail, **client.diagnostics(capability)})


class GatewayStt(SttProvider):
    id = "gateway"

    def __init__(self, client: GatewayClient) -> None:
        self._client = client

    def info(self) -> ProviderInfo:
        return _info(self._client, "stt", {"engine": "deepgram-nova-3", "languages": ["en", "hi", "ta", "auto"]})

    async def transcribe(self, audio: bytes, content_type: str | None, language: str) -> Transcription:
        started = time.monotonic()
        try:
            body = await self._client.apost_json_result(
                "stt", "/api/v1/stt", content=audio, content_type=content_type or "application/octet-stream",
                params={"language": language if language in ("en", "hi", "ta") else "auto"})
        except GatewayError as exc:
            raise _map(exc) from None
        transcript = body.get("transcript")
        if not isinstance(transcript, str):
            raise ProviderUnavailable("The cloud speech service returned an unusable answer.", "gateway_invalid_response")
        detected = body.get("detected_language")
        seconds = body.get("audio_seconds")
        text = transcript.strip()
        return Transcription(
            text=text,
            language=detected if isinstance(detected, str) and detected else None,
            provider="gateway",
            duration_ms=round((time.monotonic() - started) * 1000),
            audio_ms=round(seconds * 1000) if isinstance(seconds, int | float) and seconds >= 0 else 0,
            no_speech=not text,
        )


class GatewayTts(TtsProvider):
    id = "gateway"

    def __init__(self, client: GatewayClient, clock=time.monotonic) -> None:
        self._client = client
        self._clock = clock
        self._unsupported_until: dict[str, float] = {}

    def info(self) -> ProviderInfo:
        return _info(self._client, "tts", {"engine": "deepgram-flux", "languages": ["en", "hi", "ta"]})

    async def synthesize(self, text: str, language: str, rate: float) -> SynthResult:
        if self._clock() < self._unsupported_until.get(language, 0.0):
            raise LanguageUnsupported("The cloud speech service has no voice for this language.",
                                      "gateway_unsupported_language")
        payload = {"text": text, "language": language}
        if abs(rate - 1.0) >= 0.025:
            payload["speed"] = round(min(1.5, max(0.5, rate)), 2)
        try:
            response = await self._client.apost("tts", "/api/v1/tts", content=json.dumps(payload).encode(),
                                                content_type="application/json")
        except GatewayError as exc:
            if exc.code == "unsupported_language":  # remember, so the next replies go straight to the fallback
                self._unsupported_until[language] = self._clock() + UNSUPPORTED_LANGUAGE_COOLDOWN_S
            raise _map(exc) from None
        ctype = (response.headers.get("content-type") or "").split(";")[0].strip().lower()
        if not ctype.startswith("audio/") or len(response.content) < 32:
            raise ProviderUnavailable("The cloud speech service returned no audio.", "gateway_invalid_response")
        return SynthResult(audio=response.content, content_type=ctype, provider="gateway")
