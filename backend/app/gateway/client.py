"""HTTP client for the RailSaathi AI gateway, with sanitized errors and a circuit breaker per capability.

One attempt per call, never a retry: a provider may already have billed a request that then failed or timed out,
and a retry storm would burn the free quota. After repeated failures a capability is skipped for a cooldown;
quota exhaustion, a disabled gateway or rejected credentials pause it for longer, because they will not fix
themselves within seconds. Breakers are per capability, so a failing LLM never pauses speech and vice versa.

Never logged: audio, transcripts, text, prompts, the backend token. Logged: capability, error code, request id,
latency.
"""

import logging
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.config import Settings

log = logging.getLogger("railsaathi.gateway")

CAPABILITIES = ("stt", "llm", "tts")
FAILURES_TO_OPEN = 3
COOLDOWN_SECONDS = 60.0
LONG_COOLDOWN_SECONDS = 600.0
# The request was bad, not the gateway: never counts toward the breaker.
CALLER_ERRORS = frozenset({"invalid_request", "invalid_task", "invalid_audio", "unsupported_audio", "audio_too_long",
                           "payload_too_large", "unsupported_language"})
# Will not recover within seconds: pause the capability for LONG_COOLDOWN_SECONDS at once.
LONG_PAUSE_ERRORS = frozenset({"quota_exceeded", "service_disabled", "capability_disabled", "provider_not_configured",
                               "unauthorized", "provider_auth_failed", "not_found"})
# Rate limited now: pause for COOLDOWN_SECONDS at once instead of hammering.
SHORT_PAUSE_ERRORS = frozenset({"rate_limited", "provider_rate_limited"})


class GatewayError(Exception):
    """A sanitized gateway failure. `code` is the gateway's error code or a local one (timeout, network, ...)."""

    def __init__(self, code: str, status: int = 0, request_id: str | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.request_id = request_id


@dataclass(frozen=True)
class GatewayConfig:
    url: str
    token: str | None
    capabilities: frozenset[str]
    timeout_s: dict[str, float]

    @property
    def mode(self) -> str:
        return "trusted" if self.token else "guest"


def gateway_config(settings: Settings) -> tuple[GatewayConfig | None, str]:
    """(config, reason). `config` is None and `reason` explains why when the gateway must not be used."""
    if not settings.ai_gateway_enabled:
        return None, "disabled"
    raw = (settings.ai_gateway_url or "").strip()
    if not raw:
        return None, "not_configured"
    try:
        parts = urlsplit(raw)
    except ValueError:
        return None, "invalid_url"
    host = (parts.hostname or "").lower()
    local = host in ("localhost", "127.0.0.1", "::1")
    secure = parts.scheme == "https" or (parts.scheme == "http" and local and not settings.is_production)
    if not secure or not host or parts.query or parts.fragment or parts.username or parts.password:
        return None, "invalid_url"
    token = settings.ai_gateway_token.get_secret_value().strip() if settings.ai_gateway_token else ""
    caps = frozenset(c.strip().lower() for c in settings.ai_gateway_capabilities.split(",")) & set(CAPABILITIES)
    return GatewayConfig(
        url=raw.rstrip("/"),
        token=token or None,
        capabilities=caps,
        timeout_s={"llm": settings.ai_gateway_timeout_ms / 1000, "stt": settings.ai_gateway_stt_timeout_ms / 1000,
                   "tts": settings.ai_gateway_tts_timeout_ms / 1000},
    ), "ok"


@dataclass
class _Breaker:
    failures: int = 0
    open_until: float = 0.0
    reason: str | None = None


@dataclass
class GatewayClient:
    config: GatewayConfig
    transport: httpx.BaseTransport | None = None
    async_transport: httpx.AsyncBaseTransport | None = None
    clock: Callable[[], float] = time.monotonic
    _breakers: dict[str, _Breaker] = field(default_factory=lambda: {c: _Breaker() for c in CAPABILITIES})
    _last_error: dict[str, str | None] = field(default_factory=lambda: dict.fromkeys(CAPABILITIES))

    # ---- availability ------------------------------------------------------------------------------------------
    def unavailable_reason(self, capability: str) -> str | None:
        """None when the capability may be tried now; otherwise a short reason (never a secret)."""
        if capability not in self.config.capabilities:
            return "capability_off"
        b = self._breakers[capability]
        if b.open_until and self.clock() < b.open_until:
            return f"paused:{b.reason}"
        if b.open_until:  # cooldown over: half-open, allow one try
            b.open_until, b.reason = 0.0, None
        return None

    def diagnostics(self, capability: str) -> dict[str, Any]:
        b = self._breakers[capability]
        remaining = max(0.0, b.open_until - self.clock()) if b.open_until else 0.0
        return {"mode": self.config.mode, "last_error": self._last_error[capability],
                "cooldown_remaining_s": round(remaining, 1) if remaining else None}

    def _success(self, capability: str) -> None:
        b = self._breakers[capability]
        b.failures, b.open_until, b.reason = 0, 0.0, None
        self._last_error[capability] = None

    def _failure(self, capability: str, code: str) -> None:
        self._last_error[capability] = code
        if code in CALLER_ERRORS:
            return
        b = self._breakers[capability]
        if code in LONG_PAUSE_ERRORS:
            b.open_until, b.reason = self.clock() + LONG_COOLDOWN_SECONDS, code
        elif code in SHORT_PAUSE_ERRORS:
            b.open_until, b.reason = self.clock() + COOLDOWN_SECONDS, code
        else:
            b.failures += 1
            if b.failures >= FAILURES_TO_OPEN:
                b.open_until, b.reason, b.failures = self.clock() + COOLDOWN_SECONDS, code, 0
        if b.open_until:
            log.warning("AI gateway capability paused", extra={"fields": {"capability": capability, "code": code}})

    # ---- requests ----------------------------------------------------------------------------------------------
    def _headers(self, content_type: str, request_id: str) -> dict[str, str]:
        headers = {"Content-Type": content_type, "X-Request-Id": request_id}
        if self.config.token:
            headers["Authorization"] = f"Bearer {self.config.token}"
        return headers

    def _check(self, capability: str) -> str:
        reason = self.unavailable_reason(capability)
        if reason:
            raise GatewayError(reason)
        return uuid.uuid4().hex

    def _outcome(self, capability: str, response: httpx.Response, request_id: str, started: float) -> httpx.Response:
        latency = round((time.monotonic() - started) * 1000)
        if response.status_code == 200:
            self._success(capability)
            log.info("AI gateway call", extra={"fields": {"capability": capability, "request_id": request_id,
                                                          "latency_ms": latency}})
            return response
        code = "http_error"
        try:
            error = response.json().get("error") or {}
            if isinstance(error.get("code"), str) and error["code"].isidentifier():
                code = error["code"]
        except ValueError:
            pass
        self._failure(capability, code)
        log.info("AI gateway call failed", extra={"fields": {"capability": capability, "request_id": request_id,
                                                             "status": response.status_code, "code": code,
                                                             "latency_ms": latency}})
        raise GatewayError(code, response.status_code, request_id)

    def _transport_failure(self, capability: str, exc: Exception, request_id: str) -> GatewayError:
        code = "timeout" if isinstance(exc, httpx.TimeoutException) else "network"
        self._failure(capability, code)
        log.info("AI gateway unreachable", extra={"fields": {"capability": capability, "request_id": request_id,
                                                             "code": code}})
        return GatewayError(code, 0, request_id)

    def post_json(self, capability: str, path: str, payload: dict[str, Any], timeout_s: float) -> dict[str, Any]:
        """Blocking JSON call (the LLM path runs in worker threads)."""
        request_id = self._check(capability)
        started = time.monotonic()
        try:
            with httpx.Client(transport=self.transport, timeout=timeout_s, follow_redirects=False) as client:
                response = client.post(f"{self.config.url}{path}", json=payload,
                                       headers=self._headers("application/json", request_id))
        except httpx.HTTPError as exc:
            raise self._transport_failure(capability, exc, request_id) from None
        return self._decode(capability, self._outcome(capability, response, request_id, started), request_id)

    async def apost(self, capability: str, path: str, *, content: bytes, content_type: str,
                    params: dict[str, str] | None = None) -> httpx.Response:
        request_id = self._check(capability)
        started = time.monotonic()
        try:
            async with httpx.AsyncClient(transport=self.async_transport, timeout=self.config.timeout_s[capability],
                                         follow_redirects=False) as client:
                response = await client.post(f"{self.config.url}{path}", content=content, params=params,
                                             headers=self._headers(content_type, request_id))
        except httpx.HTTPError as exc:
            raise self._transport_failure(capability, exc, request_id) from None
        return self._outcome(capability, response, request_id, started)

    def _decode(self, capability: str, response: httpx.Response, request_id: str) -> dict[str, Any]:
        try:
            body = response.json()
        except ValueError:
            body = None
        if not isinstance(body, dict) or body.get("success") is not True:
            self._failure(capability, "invalid_response")
            raise GatewayError("invalid_response", response.status_code, request_id)
        return body

    async def apost_json_result(self, capability: str, path: str, *, content: bytes, content_type: str,
                                params: dict[str, str] | None = None) -> dict[str, Any]:
        response = await self.apost(capability, path, content=content, content_type=content_type, params=params)
        return self._decode(capability, response, response.headers.get("x-request-id", ""))


def build_gateway(settings: Settings, transport: httpx.BaseTransport | None = None,
                  async_transport: httpx.AsyncBaseTransport | None = None) -> GatewayClient | None:
    """A client when the gateway is enabled and its URL is valid; None otherwise (the app then runs on P2/P3).
    The transports are for tests only."""
    config, reason = gateway_config(settings)
    if config is None:
        if reason == "invalid_url":
            log.warning("AI_GATEWAY_URL is not a valid https URL; the AI gateway is off")
        return None
    return GatewayClient(config, transport=transport, async_transport=async_transport)
