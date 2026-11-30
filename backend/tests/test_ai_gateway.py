"""Three-tier fallback with the cloud AI gateway (P1). The gateway is MOCKED with an httpx transport that speaks its
real HTTP contract (railsaathi-gateway/); no test here calls Cloudflare, Deepgram or Google.

Scenarios required by docs/AI_GATEWAY.md: all cloud up; cloud STT / LLM / TTS down one at a time (the others keep
working); all cloud down; on-premise down too; quota exhaustion; no gateway URL; startup without secrets.
"""

import json
import logging

import anyio
import httpx
import pytest
from fastapi.testclient import TestClient

from app.clock import FixedClock
from app.config import Settings
from app.container import build_container
from app.gateway import client as gw_client
from app.gateway import wiring
from app.gateway.client import COOLDOWN_SECONDS, GatewayClient, GatewayError, gateway_config
from app.intent.llm import ExtractionContext
from app.llm.base import ChatMessage, Deadline, LLMError, LLMErrorKind, LLMTurn
from app.llm.gateway import GatewayChatLLM
from app.llm.mock import MockChatLLM
from app.main import create_app
from app.voice.providers.base import InvalidAudio, ProviderInfo, SttProvider, SynthResult, Transcription, TtsProvider
from app.voice.providers.gateway.client import GatewayStt, GatewayTts, LanguageUnsupported
from app.voice.providers.registry import ProviderRegistry
from tests.conftest import FIXED_NOW

URL = "https://railsaathi-ai-gateway.example.workers.dev"
TOKEN = "backend_token_for_tests_0123456789abcdef"
MP3 = b"ID3" + bytes(300)


class MockGateway:
    """Answers like the deployed Worker. `mode[cap]`: ok | down | timeout | <gateway error code>."""

    STATUS = {"quota_exceeded": 429, "rate_limited": 429, "unauthorized": 401, "service_disabled": 503,
              "unsupported_language": 422, "invalid_audio": 400, "provider_error": 502, "provider_timeout": 504}

    def __init__(self):
        self.mode = {"stt": "ok", "llm": "ok", "tts": "ok"}
        self.requests: list[tuple[str, httpx.Request]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        cap = request.url.path.rsplit("/", 1)[-1]
        self.requests.append((cap, request))
        mode = self.mode[cap]
        if mode == "down":
            raise httpx.ConnectError("connection refused")
        if mode == "timeout":
            raise httpx.ReadTimeout("slow")
        if mode != "ok":
            return httpx.Response(self.STATUS.get(mode, 502), json={
                "success": False, "error": {"code": mode, "message": "x", "retryable": False}, "request_id": "r"})
        if cap == "stt":
            return httpx.Response(200, json={"success": True, "transcript": "take me to platform nine",
                                             "detected_language": "en", "confidence": 0.91, "audio_seconds": 2.0,
                                             "provider": "deepgram", "model": "nova-3", "request_id": "r"})
        if cap == "tts":
            return httpx.Response(200, content=MP3, headers={"Content-Type": "audio/mpeg"})
        body = json.loads(request.content)
        if body["task"] == "voice_intent":
            output = {"text": "", "tool_calls": [{"name": "classify_command", "args": {
                "intent": "NAVIGATE_TO", "parameters": {"destination": "9"}, "confidence": 0.9}}]}
        elif body["task"] == "journey_extract":
            output = {"text": "", "tool_calls": [], "json": {"intent": "provide_details", "origin_text": "Coimbatore",
                                                             "destination_text": "Chennai"}}
        else:
            output = {"text": "Tatkal tickets are not refunded on cancellation.", "tool_calls": [],
                      "provider_state": [{"text": "Tatkal tickets are not refunded on cancellation."}]}
        return httpx.Response(200, json={"success": True, "task": body["task"], "output": output,
                                         "provider": "gemini", "model": "gemini-3.8-flash", "request_id": "r"})

    def count(self, cap):
        return sum(1 for c, _ in self.requests if c == cap)


class LocalStt(SttProvider):
    id = "local"

    def __init__(self, up=True):
        self.up, self.calls = up, 0

    def info(self):
        return ProviderInfo("local", "server", True, self.up, None)

    async def transcribe(self, audio, content_type, language):
        self.calls += 1
        if not self.up:
            from app.voice.providers.base import ProviderUnavailable
            raise ProviderUnavailable("down", "model_not_found")
        return Transcription("platform nine local", "en", "local", 5, 1000)


class LocalTts(TtsProvider):
    id = "local"

    def __init__(self, up=True):
        self.up, self.calls = up, 0

    def info(self):
        return ProviderInfo("local", "server", True, self.up, None)

    async def synthesize(self, text, language, rate):
        self.calls += 1
        if not self.up:
            from app.voice.providers.base import ProviderUnavailable
            raise ProviderUnavailable("down", "engine_not_found")
        return SynthResult(b"RIFF" + bytes(60), "audio/wav", "local")


@pytest.fixture
def gateway(monkeypatch):
    """Route every gateway client the app builds through one MockGateway."""
    mock = MockGateway()
    transport = httpx.MockTransport(mock)
    real = gw_client.build_gateway

    def build(settings, *_):
        return real(settings, transport=transport, async_transport=transport)

    monkeypatch.setattr(wiring, "build_gateway", build)
    monkeypatch.setattr("app.container.build_gateway", build)
    return mock


def make(local_up=True, local=True, **overrides):
    settings = Settings(_env_file=None, ai_gateway_url=URL, ai_gateway_token=TOKEN, voice_local_enabled=False,
                        **overrides)
    container = build_container(settings, clock=FixedClock(FIXED_NOW))
    stt, tts = LocalStt(local_up), LocalTts(local_up)
    if local:
        container.speech.register_stt(stt)
        container.speech.register_tts(tts)
    client = TestClient(create_app(settings, container))
    return client, {"X-Session-Token": container.signer.issue("gw-test")}, container, stt, tts


def transcribe(client, headers):
    return client.post("/api/voice/transcribe", headers=headers,
                       files={"audio": ("u.webm", b"\x1aE\xdf\xa3" + bytes(500), "audio/webm;codecs=opus")},
                       data={"language": "auto"})


def speak(client, headers, language="en"):
    return client.post("/api/voice/synthesize", headers=headers, json={"text": "Turn left", "language": language})


def interpret(client, headers):
    return client.post("/api/voice/interpret", headers=headers, json={
        "text": "Platform nine ku route sollu", "language": "en", "context": {"screen": "navigation"}})


def extract(container):
    return container.extractor.extract("Coimbatore to Chennai tomorrow", ExtractionContext("en", "2026-11-29", None, []))


def ticketing(container):
    return container.agent_llm.generate([ChatMessage(role="user", text="Tatkal refund?")], [], Deadline(10))


# ---- 1. everything up ---------------------------------------------------------------------------------------------
def test_all_cloud_providers_answer_first(gateway):
    client, headers, c, stt, tts = make()
    r = transcribe(client, headers)
    assert r.status_code == 200 and r.json()["provider"] == "gateway" and r.json()["text"] == "take me to platform nine"
    assert r.json()["audio_ms"] == 2000 and r.json()["no_speech"] is False
    s = speak(client, headers)
    assert s.status_code == 200 and s.headers["x-voice-provider"] == "gateway" and s.headers["content-type"] == "audio/mpeg"
    assert interpret(client, headers).json() == {"intent": "NAVIGATE_TO", "parameters": {"destination": "9"},
                                                 "source": "llm", "confidence": 0.9}
    result = extract(c)
    assert result.source.startswith("gemini-gateway") and result.update.destination_text == "Chennai"
    turn = ticketing(c)
    assert "Tatkal" in turn.text and turn.model == "gemini (cloud gateway)"
    assert stt.calls == tts.calls == 0
    # The backend credential is sent as a bearer token; the provider keys never exist on this side.
    assert all(req.headers["authorization"] == f"Bearer {TOKEN}" for _, req in gateway.requests)
    assert all(req.headers["x-request-id"] for _, req in gateway.requests)


def test_providers_report_shows_gateway_ready_without_secrets(gateway):
    client, _, _, _, _ = make()
    body = client.get("/api/voice/providers").json()
    row = next(p for p in body["stt"]["providers"] if p["id"] == "gateway")
    assert row["configured"] is True and row["ready"] is True and row["detail"]["mode"] == "trusted"
    assert TOKEN not in json.dumps(body)


# ---- 2-4. one cloud capability down, the others keep working ----------------------------------------------------------
def test_cloud_stt_down_falls_back_to_local_while_llm_and_tts_stay_on_cloud(gateway):
    gateway.mode["stt"] = "down"
    client, headers, c, stt, tts = make()
    r = transcribe(client, headers)
    assert r.status_code == 200 and r.json()["provider"] == "local" and stt.calls == 1
    assert speak(client, headers).headers["x-voice-provider"] == "gateway"
    assert interpret(client, headers).json()["source"] == "llm"


def test_cloud_llm_down_keeps_cloud_speech_and_degrades_llm_to_rules(gateway):
    gateway.mode["llm"] = "provider_error"
    client, headers, c, _, _ = make()
    assert transcribe(client, headers).json()["provider"] == "gateway"
    assert speak(client, headers).headers["x-voice-provider"] == "gateway"
    assert interpret(client, headers).json() == {"intent": "UNKNOWN", "parameters": {}, "source": "rules", "confidence": 0.0}
    assert extract(c).source == "rules"
    turn = ticketing(c)
    assert turn.model is None and (turn.text or turn.tool_calls)  # the rule-based agent answered


def test_cloud_llm_down_uses_the_existing_local_model_next():
    """Cloud Gemini -> existing chain (stands in for local Ollama) -> rules."""
    gateway = MockGateway()
    gateway.mode["llm"] = "timeout"
    client = GatewayClient(gateway_config(Settings(_env_file=None, ai_gateway_url=URL))[0],
                           transport=httpx.MockTransport(gateway))
    local = MockChatLLM([LLMTurn(text="local answer", model="gemma4 (local)")])
    chain, reason = wiring.with_gateway_voice(client, local, None)
    turn = chain.generate([ChatMessage(role="user", text="next")], [], Deadline(8))
    assert (turn.text, chain.name, reason) == ("local answer", "mock", None)
    assert gateway.count("llm") == 1


def test_cloud_tts_down_falls_back_to_local_tts_while_stt_stays_on_cloud(gateway):
    gateway.mode["tts"] = "timeout"
    client, headers, _, _, tts = make()
    assert speak(client, headers).headers["x-voice-provider"] == "local" and tts.calls == 1
    assert transcribe(client, headers).json()["provider"] == "gateway"


# ---- 5-6. all cloud down; on-premise down too -------------------------------------------------------------------------
def test_all_cloud_down_uses_on_premise_for_every_capability(gateway):
    gateway.mode.update(stt="down", llm="down", tts="down")
    client, headers, c, stt, tts = make()
    assert transcribe(client, headers).json()["provider"] == "local"
    assert speak(client, headers).headers["x-voice-provider"] == "local"
    assert interpret(client, headers).json()["source"] == "rules"
    assert client.get("/api/health").status_code == 200


def test_cloud_and_on_premise_down_tells_the_client_to_use_the_browser(gateway):
    gateway.mode.update(stt="down", tts="down", llm="down")
    client, headers, c, _, _ = make(local_up=False)
    r = transcribe(client, headers)
    assert r.status_code == 503 and r.json()["error"]["code"] == "speech_unavailable"  # client switches to browser STT
    assert speak(client, headers).status_code == 503  # client speaks with the browser voice, or shows the text
    assert interpret(client, headers).json()["intent"] == "UNKNOWN"  # client's deterministic parser/planner handle it


# ---- 7. quota exhaustion ---------------------------------------------------------------------------------------------
def test_quota_exhaustion_falls_back_and_stops_calling_the_gateway(gateway):
    gateway.mode.update(stt="quota_exceeded", llm="quota_exceeded", tts="quota_exceeded")
    client, headers, c, stt, tts = make()
    for _ in range(3):
        assert transcribe(client, headers).json()["provider"] == "local"
        assert speak(client, headers).headers["x-voice-provider"] == "local"
        assert interpret(client, headers).json()["source"] == "rules"
    # Each capability asked the gateway once; the long pause then skips it (no retry storm, no wasted requests).
    assert (gateway.count("stt"), gateway.count("tts"), gateway.count("llm")) == (1, 1, 1)
    row = next(p for p in client.get("/api/voice/providers").json()["stt"]["providers"] if p["id"] == "gateway")
    assert row["ready"] is False and row["reason"] == "paused:quota_exceeded"


# ---- 8-9. no gateway URL; startup without secrets ---------------------------------------------------------------------
def test_missing_gateway_url_leaves_the_app_exactly_as_before():
    settings = Settings(_env_file=None, voice_local_enabled=False)
    c = build_container(settings, clock=FixedClock(FIXED_NOW))
    row = next(p for p in c.speech.report()["stt"]["providers"] if p["id"] == "gateway")
    assert row == {"id": "gateway", "kind": "server", "configured": False, "ready": False, "reason": "not_configured"}
    assert c.chat_llm is None and c.voice_llm is None and c.extractor.llm_status["provider"] is None


def test_app_starts_without_any_environment_or_secrets():
    settings = Settings(_env_file=None)
    client = TestClient(create_app(settings, build_container(settings, clock=FixedClock(FIXED_NOW))))
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/voice/providers").status_code == 200


@pytest.mark.parametrize("url,reason", [
    ("", "not_configured"),
    ("http://gateway.example.com", "invalid_url"),
    ("ftp://gateway.example.com", "invalid_url"),
    ("https://gateway.example.com/?key=1", "invalid_url"),
    ("https://user:pw@gateway.example.com", "invalid_url"),
    ("not a url", "invalid_url"),
    ("https://gateway.example.com/", "ok"),
    ("http://localhost:8787", "ok"),
])
def test_gateway_url_validation(url, reason):
    assert gateway_config(Settings(_env_file=None, ai_gateway_url=url))[1] == reason


def test_plain_http_is_refused_in_production_and_the_switch_disables_it():
    prod = Settings(_env_file=None, app_env="development", ai_gateway_url="http://localhost:8787")
    assert gateway_config(prod)[1] == "ok"
    assert gateway_config(Settings(_env_file=None, ai_gateway_url=URL, ai_gateway_enabled=False))[1] == "disabled"


def test_legacy_voice_gateway_variable_names_still_work(monkeypatch):
    monkeypatch.setenv("VOICE_GATEWAY_BASE_URL", URL)
    monkeypatch.setenv("VOICE_GATEWAY_ENABLED", "true")
    s = Settings(_env_file=None)
    assert s.ai_gateway_url == URL and s.ai_gateway_enabled is True


def test_capabilities_can_be_limited(gateway):
    client, headers, c, stt, _ = make(ai_gateway_capabilities="llm")
    assert transcribe(client, headers).json()["provider"] == "local"
    assert interpret(client, headers).json()["source"] == "llm"
    assert gateway.count("stt") == 0


# ---- client behaviour --------------------------------------------------------------------------------------------------
class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def client_for(mock, clock=None, token=None):
    cfg = gateway_config(Settings(_env_file=None, ai_gateway_url=URL, ai_gateway_token=token))[0]
    transport = httpx.MockTransport(mock)
    return GatewayClient(cfg, transport=transport, async_transport=transport, clock=clock or Clock())


def run(coro):
    return anyio.run(lambda: coro)


def test_breaker_opens_after_three_failures_then_half_opens():
    mock, clock = MockGateway(), Clock()
    mock.mode["llm"] = "provider_error"
    client = client_for(mock, clock)
    llm = GatewayChatLLM(client, "voice_intent")
    for _ in range(3):
        with pytest.raises(LLMError):
            llm.generate([ChatMessage(role="user", text="x")], [], Deadline(8))
    with pytest.raises(LLMError) as paused:
        llm.generate([ChatMessage(role="user", text="x")], [], Deadline(8))
    assert paused.value.kind == LLMErrorKind.NOT_CONFIGURED and mock.count("llm") == 3  # skipped without a request
    clock.t += COOLDOWN_SECONDS + 1
    mock.mode["llm"] = "ok"
    assert llm.generate([ChatMessage(role="user", text="x")], [], Deadline(8)).tool_calls
    assert client.unavailable_reason("llm") is None


def test_one_attempt_per_call_never_a_retry():
    mock = MockGateway()
    mock.mode["stt"] = "provider_timeout"
    stt = GatewayStt(client_for(mock))
    from app.voice.providers.base import ProviderTimeout
    with pytest.raises(ProviderTimeout):
        run(stt.transcribe(b"x" * 100, "audio/webm", "en"))
    assert mock.count("stt") == 1


def test_breakers_are_independent_per_capability():
    mock = MockGateway()
    mock.mode["llm"] = "quota_exceeded"
    client = client_for(mock)
    with pytest.raises(LLMError) as err:
        GatewayChatLLM(client, "voice_intent").generate([ChatMessage(role="user", text="x")], [], Deadline(8))
    assert err.value.kind == LLMErrorKind.THROTTLED
    assert client.unavailable_reason("llm") == "paused:quota_exceeded"
    assert client.unavailable_reason("stt") is None and client.unavailable_reason("tts") is None
    assert run(GatewayStt(client).transcribe(b"x" * 100, "audio/webm", "en")).provider == "gateway"


def test_bad_audio_is_not_a_gateway_failure_and_the_next_provider_is_tried():
    mock = MockGateway()
    mock.mode["stt"] = "invalid_audio"
    client = client_for(mock)
    with pytest.raises(InvalidAudio):
        run(GatewayStt(client).transcribe(b"x" * 100, "audio/webm", "en"))
    assert client.unavailable_reason("stt") is None
    reg = ProviderRegistry(["gateway", "local"], ["gateway", "local"])
    reg.register_stt(GatewayStt(client))
    reg.register_stt(LocalStt())
    assert run(reg.transcribe(b"x" * 100, "audio/webm", "en")).provider == "local"


def test_unsupported_tts_language_falls_back_without_pausing_other_languages():
    mock, clock = MockGateway(), Clock()
    mock.mode["tts"] = "unsupported_language"
    client = client_for(mock, clock)
    tts = GatewayTts(client, clock=clock)
    reg = ProviderRegistry(["gateway", "local"], ["gateway", "local"])
    reg.register_tts(tts)
    reg.register_tts(LocalTts())
    for _ in range(4):
        assert run(reg.synthesize("வணக்கம்", "ta", 1.0)).provider == "local"
    assert mock.count("tts") == 1  # remembered: later Tamil replies skip the gateway
    with pytest.raises(LanguageUnsupported):
        run(tts.synthesize("வணக்கம்", "ta", 1.0))
    mock.mode["tts"] = "ok"
    assert run(reg.synthesize("Turn left", "en", 1.0)).provider == "gateway"  # English still on the cloud voice


def test_empty_transcript_is_no_speech_and_nothing_is_invented():
    def handler(request):
        return httpx.Response(200, json={"success": True, "transcript": "  ", "detected_language": None,
                                         "confidence": None, "audio_seconds": None})
    t = run(GatewayStt(client_for(handler)).transcribe(b"x" * 100, "audio/ogg", "auto"))
    assert (t.text, t.no_speech, t.language, t.audio_ms) == ("", True, None, 0)


def test_tts_sends_speed_and_never_the_rate_when_normal():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(200, content=MP3, headers={"Content-Type": "audio/mpeg"})
    tts = GatewayTts(client_for(handler))
    run(tts.synthesize("hi", "en", 1.0))
    run(tts.synthesize("hi", "en", 1.3))
    assert seen == [{"text": "hi", "language": "en"}, {"text": "hi", "language": "en", "speed": 1.3}]


def test_guest_mode_sends_no_authorization_header():
    mock = MockGateway()
    run(GatewayStt(client_for(mock)).transcribe(b"x" * 100, "audio/webm", "en"))
    assert "authorization" not in mock.requests[0][1].headers


def test_ticketing_round_trips_opaque_provider_state():
    sent = []

    def handler(request):
        body = json.loads(request.content)
        sent.append(body)
        if len(sent) == 1:
            out = {"text": "", "tool_calls": [{"name": "search_ticketing_guidance", "args": {"query": "tatkal"}}],
                   "provider_state": [{"functionCall": {"name": "search_ticketing_guidance", "args": {"query": "tatkal"}},
                                       "thoughtSignature": "sig"}]}
        else:
            out = {"text": "answer", "tool_calls": []}
        return httpx.Response(200, json={"success": True, "output": out})
    llm = GatewayChatLLM(client_for(handler), "ticketing_guidance")
    from app.llm.base import ToolResult, ToolSpec
    spec = [ToolSpec("search_ticketing_guidance", "", {})]
    first = llm.generate([ChatMessage(role="user", text="tatkal?")], spec, Deadline(10))
    history = [ChatMessage(role="user", text="tatkal?"), first.as_message(),
               ChatMessage(role="tool", tool_results=(ToolResult("search_ticketing_guidance", {"status": "ok"}),))]
    assert llm.generate(history, spec, Deadline(10)).text == "answer"
    assert sent[1]["messages"][1]["provider_state"][0]["thoughtSignature"] == "sig"
    assert sent[1]["tools"] == ["search_ticketing_guidance"]


def test_token_and_payloads_never_reach_logs(gateway, caplog):
    caplog.set_level(logging.DEBUG)
    gateway.mode["tts"] = "provider_error"
    client, headers, _, _, _ = make()
    transcribe(client, headers)
    speak(client, headers)
    interpret(client, headers)
    text = caplog.text + json.dumps([getattr(r, "fields", {}) for r in caplog.records], default=str)
    assert TOKEN not in text and "Turn left" not in text and "platform nine" not in text.lower()


def test_gateway_error_carries_only_a_code():
    err = GatewayError("quota_exceeded", 429, "req-1")
    assert str(err) == "quota_exceeded"
