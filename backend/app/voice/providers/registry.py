"""Provider selection, fallback and health.

Order is configured per direction (STT and TTS independently) as a comma list of provider ids, for example
`gateway,local,browser`. Server-side ids run in that order and the first success wins; `browser` is client side, so
the server only reports it and the page uses it when no server provider answered. Unknown ids are ignored.

A provider that fails three times in a row (unavailable, timeout, crash) is skipped for 60 seconds, so a broken
provider is not retried on every utterance. Silence, invalid audio and a busy queue are not failures.

The cloud gateway (P1) registers its "gateway" providers in `build_speech` through `app.gateway.wiring` when
AI_GATEWAY_URL is configured. See `gateway/README.md` and `docs/AI_GATEWAY.md`.
"""

import logging
import time
from collections.abc import Awaitable, Callable
from typing import TypeVar

from app.config import Settings
from app.voice.providers.base import (
    InvalidAudio,
    ProviderBusy,
    ProviderInfo,
    ProviderTimeout,
    ProviderUnavailable,
    SpeechError,
    SttProvider,
    SynthResult,
    Transcription,
    TtsProvider,
)

log = logging.getLogger("railsaathi.voice")

KNOWN_IDS = ("gateway", "local", "browser")
BREAKER_FAILURES = 3
BREAKER_COOLDOWN_SECONDS = 60.0
T = TypeVar("T")


def parse_order(raw: str, default: str) -> list[str]:
    """Known ids in the order given, without duplicates; `default` when nothing usable is left."""
    def parse(text: str) -> list[str]:
        ids: list[str] = []
        for part in (text or "").split(","):
            p = part.strip().lower()
            if p in KNOWN_IDS and p not in ids:
                ids.append(p)
        return ids

    return parse(raw) or parse(default)


class _Breaker:
    def __init__(self, now: Callable[[], float]) -> None:
        self._now = now
        self._failures: dict[str, int] = {}
        self._open_until: dict[str, float] = {}

    def is_open(self, pid: str) -> bool:
        until = self._open_until.get(pid)
        if until is None:
            return False
        if self._now() >= until:
            self._open_until.pop(pid, None)
            self._failures[pid] = 0
            return False
        return True

    def failure(self, pid: str) -> None:
        n = self._failures.get(pid, 0) + 1
        self._failures[pid] = n
        if n >= BREAKER_FAILURES:
            self._open_until[pid] = self._now() + BREAKER_COOLDOWN_SECONDS
            log.warning("speech provider paused after repeated failures", extra={"fields": {"provider": pid}})

    def success(self, pid: str) -> None:
        self._failures[pid] = 0
        self._open_until.pop(pid, None)

    def reason(self, pid: str) -> str | None:
        return "temporarily_paused" if self.is_open(pid) else None


class ProviderRegistry:
    def __init__(self, stt_order: list[str], tts_order: list[str], now: Callable[[], float] = time.monotonic) -> None:
        self.stt_order = stt_order
        self.tts_order = tts_order
        self._stt: dict[str, SttProvider] = {}
        self._tts: dict[str, TtsProvider] = {}
        self._breaker = _Breaker(now)

    # -- registration (also the extension point for the hosted gateway) ---------------------------------------------
    def register_stt(self, provider: SttProvider) -> None:
        self._stt[provider.id] = provider

    def register_tts(self, provider: TtsProvider) -> None:
        self._tts[provider.id] = provider

    def stt_provider(self, pid: str) -> SttProvider | None:
        return self._stt.get(pid)

    def tts_provider(self, pid: str) -> TtsProvider | None:
        return self._tts.get(pid)

    # -- health -----------------------------------------------------------------------------------------------------
    def _report(self, order: list[str], providers: dict) -> dict:
        rows: list[dict] = []
        for pid in order:
            if pid == "browser":
                rows.append(ProviderInfo("browser", "client", True, True, None).as_dict())
            elif pid in providers:
                info: ProviderInfo = providers[pid].info()
                paused = self._breaker.reason(pid)
                if paused and info.ready:
                    info = ProviderInfo(info.id, info.kind, info.configured, False, paused, info.detail)
                rows.append(info.as_dict())
            elif pid == "gateway":
                rows.append(ProviderInfo("gateway", "server", False, False, "not_configured").as_dict())
            else:
                rows.append(ProviderInfo(pid, "server", False, False, "disabled").as_dict())
        return {"order": list(order), "providers": rows}

    def report(self) -> dict:
        return {"stt": self._report(self.stt_order, self._stt), "tts": self._report(self.tts_order, self._tts)}

    # -- fallback chain ---------------------------------------------------------------------------------------------
    async def _run(self, order: list[str], providers: dict, call: Callable[[object], Awaitable[T]]) -> T:
        last: SpeechError | None = None
        tried = 0
        for pid in order:
            provider = providers.get(pid)
            if provider is None or self._breaker.is_open(pid):
                continue
            tried += 1
            try:
                result = await call(provider)
            except InvalidAudio as exc:  # the audio, not the provider: another provider may still decode it
                last = exc
                continue
            except ProviderBusy:
                raise
            except (ProviderUnavailable, ProviderTimeout) as exc:
                self._breaker.failure(pid)
                last = exc
                continue
            except SpeechError as exc:
                last = exc
                continue
            except Exception as exc:  # noqa: BLE001 - a crashing provider must not take the request down
                log.warning("speech provider crashed", extra={"fields": {"provider": pid, "error": type(exc).__name__}})
                self._breaker.failure(pid)
                last = ProviderUnavailable("The speech provider failed.", "provider_error")
                continue
            self._breaker.success(pid)
            return result
        if last is not None:
            raise last
        raise ProviderUnavailable("No speech provider is available on the server.", "no_server_provider")

    async def transcribe(self, audio: bytes, content_type: str | None, language: str) -> Transcription:
        return await self._run(self.stt_order, self._stt, lambda p: p.transcribe(audio, content_type, language))

    async def synthesize(self, text: str, language: str, rate: float) -> SynthResult:
        return await self._run(self.tts_order, self._tts, lambda p: p.synthesize(text, language, rate))

    def start_warmup(self) -> None:
        """Load models in the background so the first utterance is fast. Never blocks and never raises."""
        for p in self._stt.values():
            warm = getattr(p, "start_warmup", None)
            if callable(warm):
                warm()


def build_speech(settings: Settings) -> ProviderRegistry:
    """The registry for this process. Local providers are constructed (cheap) but nothing is loaded here."""
    registry = ProviderRegistry(
        parse_order(settings.voice_stt_order, "gateway,local,browser"),
        parse_order(settings.voice_tts_order, "gateway,browser,local"))
    if settings.voice_local_enabled:
        from app.voice.providers.local.stt import LocalWhisperStt
        from app.voice.providers.local.tts import EspeakTts

        registry.register_stt(LocalWhisperStt(settings))
        registry.register_tts(EspeakTts(settings))
    # P1: the cloud AI gateway (Deepgram via railsaathi-gateway/), registered only when AI_GATEWAY_URL is valid.
    from app.gateway.wiring import register_gateway_speech

    register_gateway_speech(settings, registry)
    return registry
