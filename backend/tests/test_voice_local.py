"""Speech providers: registry order and fallback, the local STT/TTS wrappers (model and engine faked), and the
`/api/voice/{providers,transcribe,synthesize}` routes. Real-model and real-engine tests are in test_voice_local_real.py
and skip themselves when the model or eSpeak NG is not installed."""

import os
import io
import math
import struct
import subprocess
import threading
import time
import wave

import anyio
import pytest
from fastapi.testclient import TestClient

from app.clock import FixedClock
from app.config import Settings
from app.container import build_container
from app.main import create_app
from app.voice.providers import _work
from app.voice.providers.base import (
    InvalidAudio,
    ProviderBusy,
    ProviderInfo,
    ProviderTimeout,
    ProviderUnavailable,
    SttProvider,
    SynthResult,
    Transcription,
    TtsProvider,
)
from app.voice.providers.local import stt as stt_mod
from app.voice.providers.local import tts as tts_mod
from app.voice.providers.local.stt import LocalWhisperStt
from app.voice.providers.local.tts import EspeakTts, clean_text, is_wav
from app.voice.providers.registry import BREAKER_COOLDOWN_SECONDS, ProviderRegistry, build_speech, parse_order
from tests.conftest import FIXED_NOW


def wav_bytes(seconds: float = 1.0, freq: float = 440.0, amp: float = 0.3, rate: int = 16_000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        n = int(seconds * rate)
        w.writeframes(b"".join(struct.pack("<h", int(32767 * amp * math.sin(2 * math.pi * freq * i / rate)))
                               for i in range(n)))
    return buf.getvalue()


SILENCE = wav_bytes(1.0, amp=0.0)
TONE = wav_bytes(1.0)
FAKE_WAV = b"RIFF" + b"\x00" * 4 + b"WAVE" + b"\x00" * 60


class FakeStt(SttProvider):
    def __init__(self, pid="local", behaviour=None, ready=True):
        self.id = pid
        self.behaviour = behaviour or (lambda: Transcription("platform nine", "en", pid, 5, 1000))
        self.ready = ready
        self.calls = 0

    def info(self):
        return ProviderInfo(self.id, "server", True, self.ready, None if self.ready else "x")

    async def transcribe(self, audio, content_type, language):
        self.calls += 1
        out = self.behaviour()
        if isinstance(out, Exception):
            raise out
        return out


class FakeTts(TtsProvider):
    def __init__(self, pid="local", behaviour=None):
        self.id = pid
        self.behaviour = behaviour
        self.calls = 0

    def info(self):
        return ProviderInfo(self.id, "server", True, True, None)

    async def synthesize(self, text, language, rate):
        self.calls += 1
        if self.behaviour:
            out = self.behaviour()
            if isinstance(out, Exception):
                raise out
        return SynthResult(FAKE_WAV, "audio/wav", self.id)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def run(coro):
    return anyio.run(lambda: coro)


def make_app(speech=None, **overrides):
    settings = Settings(_env_file=None, **overrides)
    container = build_container(settings, clock=FixedClock(FIXED_NOW), use_configured_llm=False)
    if speech is not None:
        container.speech = speech
    return TestClient(create_app(settings, container)), {"X-Session-Token": container.signer.issue("speech-test")}, container


# ---- configuration and ordering ---------------------------------------------------------------------------------------
def test_defaults_work_without_any_env():
    s = Settings(_env_file=None)
    assert (s.voice_local_enabled, s.voice_stt_device, s.voice_stt_compute_type, s.voice_stt_cpu_threads) == (True, "cpu", "int8", max(2, min(8, os.cpu_count() or 4)))
    assert s.voice_stt_order == "gateway,local,browser" and s.voice_tts_order == "gateway,browser,local"
    assert s.ai_gateway_url == "" and s.ai_gateway_token is None  # gateway configured by URL only; off without it
    assert s.voice_stt_beam_size == 1 and s.voice_stt_max_concurrency == 1


@pytest.mark.parametrize("raw,expected", [
    ("gateway,local,browser", ["gateway", "local", "browser"]),
    ("browser, LOCAL ,browser", ["browser", "local"]),
    ("local,bogus,;rm", ["local"]),
    ("", ["gateway", "local", "browser"]),
    ("nope", ["gateway", "local", "browser"]),
])
def test_parse_order(raw, expected):
    assert parse_order(raw, "gateway,local,browser") == expected


def test_orders_are_independent_per_direction():
    reg = build_speech(Settings(_env_file=None, voice_stt_order="local,browser", voice_tts_order="browser"))
    assert reg.stt_order == ["local", "browser"] and reg.tts_order == ["browser"]


# ---- registry: selection, fallback, circuit breaker ------------------------------------------------------------------------
def test_unconfigured_gateway_is_reported_and_skipped():
    reg = ProviderRegistry(["gateway", "local", "browser"], ["gateway", "local"])
    local = FakeStt()
    reg.register_stt(local)
    rows = {r["id"]: r for r in reg.report()["stt"]["providers"]}
    assert rows["gateway"] == {"id": "gateway", "kind": "server", "configured": False, "ready": False, "reason": "not_configured"}
    assert rows["browser"]["kind"] == "client" and rows["browser"]["ready"] is True
    assert run(reg.transcribe(b"x", "audio/webm", "en")).provider == "local" and local.calls == 1


def test_fallback_to_next_provider_when_first_is_unavailable():
    reg = ProviderRegistry(["gateway", "local"], ["local"])
    gw = FakeStt("gateway", lambda: ProviderUnavailable("down"))
    reg.register_stt(gw)
    reg.register_stt(FakeStt("local"))
    assert run(reg.transcribe(b"x", None, "en")).provider == "local" and gw.calls == 1


def test_timeout_and_crash_fall_back_and_count_as_failures():
    reg = ProviderRegistry(["gateway", "local"], ["local"])
    reg.register_stt(FakeStt("gateway", lambda: ProviderTimeout()))
    reg.register_stt(FakeStt("local"))
    assert run(reg.transcribe(b"x", None, "en")).provider == "local"
    reg2 = ProviderRegistry(["gateway", "local"], ["local"])
    reg2.register_stt(FakeStt("gateway", lambda: RuntimeError("boom")))
    reg2.register_stt(FakeStt("local"))
    assert run(reg2.transcribe(b"x", None, "en")).provider == "local"


def test_breaker_skips_a_failing_provider_for_60s_then_retries():
    clock = Clock()
    reg = ProviderRegistry(["gateway", "local"], ["local"], now=clock)
    gw = FakeStt("gateway", lambda: ProviderUnavailable("down"))
    reg.register_stt(gw)
    reg.register_stt(FakeStt("local"))
    for _ in range(3):
        run(reg.transcribe(b"x", None, "en"))
    assert gw.calls == 3
    run(reg.transcribe(b"x", None, "en"))
    assert gw.calls == 3  # paused: not retried on every utterance
    row = next(r for r in reg.report()["stt"]["providers"] if r["id"] == "gateway")
    assert row["reason"] == "not_configured" or row["ready"] is False  # registered fake reports its own info
    clock.t += BREAKER_COOLDOWN_SECONDS + 1
    run(reg.transcribe(b"x", None, "en"))
    assert gw.calls == 4  # cooldown over: one more attempt


def test_invalid_audio_is_not_a_provider_failure():
    reg = ProviderRegistry(["local"], ["local"])
    bad = FakeStt("local", lambda: InvalidAudio("undecodable"))
    reg.register_stt(bad)
    for _ in range(5):
        with pytest.raises(InvalidAudio):
            run(reg.transcribe(b"x", None, "en"))
    assert bad.calls == 5  # never paused


def test_busy_is_raised_not_swallowed_and_not_a_failure():
    reg = ProviderRegistry(["gateway", "local"], ["local"])
    reg.register_stt(FakeStt("gateway", lambda: ProviderBusy()))
    local = FakeStt("local")
    reg.register_stt(local)
    with pytest.raises(ProviderBusy):
        run(reg.transcribe(b"x", None, "en"))
    assert local.calls == 0


def test_no_server_provider_is_unavailable_and_silence_is_not_an_error():
    with pytest.raises(ProviderUnavailable):
        run(ProviderRegistry(["gateway", "browser"], ["browser"]).transcribe(b"x", None, "en"))
    reg = ProviderRegistry(["local"], ["local"])
    reg.register_stt(FakeStt("local", lambda: Transcription("", None, "local", 3, 500, no_speech=True)))
    assert run(reg.transcribe(b"x", None, "en")).no_speech is True


def test_tts_fallback_independent_of_stt():
    reg = ProviderRegistry(["local"], ["gateway", "local"])
    reg.register_tts(FakeTts("gateway", lambda: ProviderUnavailable()))
    reg.register_tts(FakeTts("local"))
    assert run(reg.synthesize("hello", "en", 1.0)).provider == "local"


# ---- worker plumbing --------------------------------------------------------------------------------------------------------
def test_run_limited_busy_and_slot_release_after_timeout():
    slots = threading.BoundedSemaphore(1)
    release = threading.Event()

    async def scenario():
        async def slow():
            return await _work.run_limited(slots, lambda: release.wait(5) or "late", 0.2, 0.15)

        with pytest.raises(ProviderTimeout):
            await slow()
        # the abandoned thread still holds the only slot: a new job must be told the service is busy
        with pytest.raises(ProviderBusy):
            await _work.run_limited(slots, lambda: "x", 0.1, 1)
        release.set()
        for _ in range(100):  # the slot comes back when the thread really finishes
            try:
                return await _work.run_limited(slots, lambda: "ok", 0.1, 1)
            except ProviderBusy:
                await anyio.sleep(0.02)

    assert anyio.run(scenario) == "ok"


# ---- local STT wrapper (faster-whisper faked) -------------------------------------------------------------------------------
class Seg:
    def __init__(self, text, nsp=0.01, lp=-0.2):
        self.text, self.no_speech_prob, self.avg_logprob = text, nsp, lp


class FakeModel:
    instances = 0
    last_kwargs: dict = {}

    def __init__(self, path, **kw):
        type(self).instances += 1
        type(self).last_kwargs = {"path": path, **kw}
        self.calls: list[dict] = []

    def transcribe(self, samples, **kw):
        self.calls.append(kw)
        segs = [Seg(" platform nine "), Seg("Thanks for watching", nsp=0.9, lp=-1.5)]
        return iter(segs), type("Info", (), {"language": "en"})()


@pytest.fixture
def local_stt(tmp_path, monkeypatch):
    (tmp_path / "model.bin").write_bytes(b"x")
    import faster_whisper

    monkeypatch.setattr(faster_whisper, "WhisperModel", FakeModel)
    FakeModel.instances = 0
    return LocalWhisperStt(Settings(_env_file=None, voice_stt_model_dir=str(tmp_path)))


def test_model_loaded_once_offline_and_reused(local_stt):
    for _ in range(3):
        t = run(local_stt.transcribe(TONE, "audio/wav", "en"))
    assert t.text == "platform nine" and t.provider == "local" and t.no_speech is False and t.audio_ms == 1000
    assert FakeModel.instances == 1
    assert FakeModel.last_kwargs["local_files_only"] is True
    assert (FakeModel.last_kwargs["device"], FakeModel.last_kwargs["compute_type"]) == ("cpu", "int8")
    assert local_stt.info().detail["loaded"] is True


def test_language_is_passed_and_auto_detects(local_stt):
    run(local_stt.transcribe(TONE, None, "ta"))
    model = local_stt._model
    assert model.calls[-1]["language"] == "ta" and model.calls[-1]["vad_filter"] is True
    assert model.calls[-1]["beam_size"] == 1 and model.calls[-1]["condition_on_previous_text"] is False
    out = run(local_stt.transcribe(TONE, None, "auto"))
    assert model.calls[-1]["language"] is None and out.language == "en"


def test_silence_is_no_speech_without_calling_the_model(local_stt):
    t = run(local_stt.transcribe(SILENCE, "audio/wav", "en"))
    assert t.no_speech is True and t.text == "" and FakeModel.instances == 0


def test_all_segments_filtered_is_no_speech(local_stt, monkeypatch):
    monkeypatch.setattr(FakeModel, "transcribe", lambda self, s, **kw: (iter([Seg("you", 0.95, -2.0)]), type("I", (), {"language": "en"})()))
    t = run(local_stt.transcribe(TONE, None, "en"))
    assert t.no_speech is True and t.text == ""


def test_invalid_empty_and_too_long_audio(local_stt):
    with pytest.raises(InvalidAudio):
        run(local_stt.transcribe(b"", None, "en"))
    with pytest.raises(InvalidAudio):
        run(local_stt.transcribe(b"this is not audio at all" * 20, None, "en"))
    with pytest.raises(InvalidAudio):
        run(local_stt.transcribe(wav_bytes(1.0), None, "fr"))
    small = LocalWhisperStt(Settings(_env_file=None, voice_stt_model_dir=local_stt._s.voice_stt_model_dir, voice_stt_max_seconds=0.5))
    with pytest.raises(InvalidAudio):
        run(small.transcribe(TONE, None, "en"))


def test_missing_model_and_package_and_disabled_are_unavailable(tmp_path):
    missing = LocalWhisperStt(Settings(_env_file=None, voice_stt_model_dir=str(tmp_path / "nope")))
    assert missing.info().ready is False and missing.info().reason == "model_not_found"
    with pytest.raises(ProviderUnavailable):
        run(missing.transcribe(TONE, None, "en"))
    off = LocalWhisperStt(Settings(_env_file=None, voice_local_enabled=False))
    with pytest.raises(ProviderUnavailable):
        run(off.transcribe(TONE, None, "en"))


def test_model_load_failure_is_final_and_reported(tmp_path, monkeypatch):
    (tmp_path / "model.bin").write_bytes(b"x")
    import faster_whisper

    def boom(*a, **k):
        raise RuntimeError("corrupt")

    monkeypatch.setattr(faster_whisper, "WhisperModel", boom)
    p = LocalWhisperStt(Settings(_env_file=None, voice_stt_model_dir=str(tmp_path)))
    with pytest.raises(ProviderUnavailable):
        run(p.transcribe(TONE, None, "en"))
    assert p.info().ready is False and p.info().reason == "model_load_failed"


def test_inference_timeout_and_concurrency_limit(tmp_path, monkeypatch):
    (tmp_path / "model.bin").write_bytes(b"x")
    import faster_whisper

    gate = threading.Event()

    class Slow(FakeModel):
        def transcribe(self, samples, **kw):
            gate.wait(5)
            return iter([Seg("late")]), type("I", (), {"language": "en"})()

    monkeypatch.setattr(faster_whisper, "WhisperModel", Slow)
    p = LocalWhisperStt(Settings(_env_file=None, voice_stt_model_dir=str(tmp_path), voice_stt_timeout_seconds=0.3,
                                 voice_stt_queue_wait_seconds=0.1))

    async def scenario():
        async with anyio.create_task_group() as tg:
            results: dict[str, object] = {}

            async def call(name):
                try:
                    results[name] = await p.transcribe(TONE, None, "en")
                except Exception as exc:  # noqa: BLE001
                    results[name] = exc

            tg.start_soon(call, "first")
            await anyio.sleep(0.1)
            tg.start_soon(call, "second")
        return results

    results = anyio.run(scenario)
    gate.set()
    assert isinstance(results["first"], ProviderTimeout)
    assert isinstance(results["second"], ProviderBusy)  # one slot, still held by the abandoned first job


# ---- local TTS wrapper (engine faked) -------------------------------------------------------------------------------------------
class FakeRun:
    def __init__(self, stdout=FAKE_WAV, returncode=0, exc=None):
        self.stdout, self.returncode, self.exc, self.calls = stdout, returncode, exc, []

    def __call__(self, args, **kw):
        self.calls.append((args, kw))
        if self.exc:
            raise self.exc
        return subprocess.CompletedProcess(args, self.returncode, self.stdout, b"")


@pytest.fixture
def espeak(monkeypatch):
    fake = FakeRun()
    monkeypatch.setattr(tts_mod.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(tts_mod.subprocess, "run", fake)
    return EspeakTts(Settings(_env_file=None)), fake


def test_tts_text_goes_through_stdin_never_the_command_line(espeak):
    tts, fake = espeak
    nasty = "; rm -rf / && echo $(whoami) --help `id`\n-v en"
    out = run(tts.synthesize(nasty, "en", 1.0))
    args, kw = fake.calls[-1]
    assert isinstance(args, list) and "shell" not in kw
    assert args[:2] == ["/usr/bin/espeak-ng", "-v"] and "--stdout" in args
    assert not any("rm -rf" in a or "--help" in a for a in args)  # the text is not an argument
    assert kw["input"].decode("utf-8") == clean_text(nasty) and "\n" not in kw["input"].decode("utf-8")
    assert out.audio == FAKE_WAV and out.content_type == "audio/wav" and out.cached is False


def test_tts_unicode_voices_and_rate(espeak):
    tts, fake = espeak
    run(tts.synthesize("வணக்கம் சென்னை", "ta", 1.0))
    run(tts.synthesize("नमस्ते दिल्ली", "hi", 0.6))
    run(tts.synthesize("Platform nine", "en", 1.4))
    voices = [c[0][c[0].index("-v") + 1] for c in fake.calls]
    speeds = [int(c[0][c[0].index("-s") + 1]) for c in fake.calls]
    assert voices == ["ta", "hi", "en-in"] and speeds == [160, 96, 224]
    assert fake.calls[0][1]["input"].decode("utf-8") == "வணக்கம் சென்னை"


def test_tts_cache_hit_and_bound(espeak):
    tts, fake = espeak
    tts._s = Settings(_env_file=None, voice_tts_cache_entries=2)
    first = run(tts.synthesize("one", "en", 1.0))
    again = run(tts.synthesize("one", "en", 1.0))
    assert (first.cached, again.cached, len(fake.calls)) == (False, True, 1)
    for word in ("two", "three", "four"):
        run(tts.synthesize(word, "en", 1.0))
    assert len(tts._cache) == 2  # bounded
    assert run(tts.synthesize("one", "en", 1.0)).cached is False  # evicted


def test_tts_failures_are_unavailable_or_timeout(espeak, monkeypatch):
    tts, fake = espeak
    fake.returncode = 1
    with pytest.raises(ProviderUnavailable):
        run(tts.synthesize("hi", "en", 1.0))
    fake.returncode, fake.stdout = 0, b"not a wav"
    with pytest.raises(ProviderUnavailable):
        run(tts.synthesize("hi again", "en", 1.0))
    fake.stdout, fake.exc = FAKE_WAV, subprocess.TimeoutExpired("espeak-ng", 10)
    with pytest.raises(ProviderTimeout):
        run(tts.synthesize("slow", "en", 1.0))
    fake.exc = OSError("exec failed")
    with pytest.raises(ProviderUnavailable):
        run(tts.synthesize("broken", "en", 1.0))


def test_tts_engine_missing_and_unsupported_language(monkeypatch):
    monkeypatch.setattr(tts_mod.shutil, "which", lambda name: None)
    tts = EspeakTts(Settings(_env_file=None))
    assert tts.info().ready is False and tts.info().reason == "engine_not_found"
    with pytest.raises(ProviderUnavailable):
        run(tts.synthesize("hello", "en", 1.0))
    monkeypatch.setattr(tts_mod.shutil, "which", lambda name: "/x/espeak-ng")
    with pytest.raises(ProviderUnavailable):
        run(EspeakTts(Settings(_env_file=None)).synthesize("hello", "fr", 1.0))


def test_clean_text_and_wav_check():
    assert clean_text("a\x00b\r\nc‮d   e") == "a b c d e"
    assert is_wav(FAKE_WAV) and not is_wav(b"RIFF") and not is_wav(b"x" * 100)


# ---- API --------------------------------------------------------------------------------------------------------------------------
def fake_registry(stt=None, tts=None):
    reg = ProviderRegistry(["gateway", "local", "browser"], ["gateway", "local", "browser"])
    reg.register_stt(stt or FakeStt())
    reg.register_tts(tts or FakeTts())
    return reg


def upload(client, headers, data=b"AUDIO", ctype="audio/webm", **form):
    return client.post("/api/voice/transcribe", headers=headers, files={"audio": ("u.webm", data, ctype)}, data=form)


def test_providers_endpoint_needs_no_auth_and_has_the_contract_shape_with_no_model():
    client, _, _ = make_app(voice_stt_model_dir="/definitely/not/here")
    body = client.get("/api/voice/providers").json()
    assert body["stt"]["order"] == ["gateway", "local", "browser"] and body["tts"]["order"] == ["gateway", "browser", "local"]
    stt = {r["id"]: r for r in body["stt"]["providers"]}
    assert stt["local"]["ready"] is False and stt["local"]["reason"] == "model_not_found"
    assert set(stt["local"]["detail"]) >= {"model", "device", "compute_type"}
    assert stt["gateway"]["reason"] == "not_configured" and stt["browser"]["ready"] is True


def test_app_starts_and_is_healthy_with_the_model_missing():
    client, headers, _ = make_app(voice_stt_model_dir="/definitely/not/here")
    assert client.get("/api/health").status_code == 200
    r = upload(client, headers, SILENCE, "audio/wav", language="en")
    assert r.status_code == 503 and r.json()["error"]["code"] == "speech_unavailable"
    assert r.json()["request_id"]


def test_transcribe_requires_a_session_token():
    client, headers, _ = make_app(fake_registry())
    assert upload(client, {}).status_code == 401
    assert upload(client, {"X-Session-Token": "forged"}).status_code == 401
    assert client.post("/api/voice/synthesize", json={"text": "hi", "language": "en"}).status_code == 401


def test_transcribe_success_and_silence():
    client, headers, container = make_app(fake_registry())
    r = upload(client, headers, language="en")
    assert r.status_code == 200
    assert r.json() == {"text": "platform nine", "language": "en", "provider": "local", "duration_ms": 5,
                        "audio_ms": 1000, "no_speech": False}
    container.speech = fake_registry(FakeStt(behaviour=lambda: Transcription("", None, "local", 2, 800, no_speech=True)))
    quiet = upload(client, headers)
    assert quiet.status_code == 200 and quiet.json()["text"] == "" and quiet.json()["no_speech"] is True


def test_transcribe_validation_errors():
    client, headers, container = make_app(fake_registry())
    assert upload(client, headers, language="fr").status_code == 422
    assert upload(client, headers, ctype="text/plain").status_code == 415
    assert upload(client, headers, ctype="application/json").json()["error"]["code"] == "unsupported_audio"
    assert client.post("/api/voice/transcribe", headers=headers, data={"language": "en"}).status_code == 422  # no file
    container.speech = fake_registry(FakeStt(behaviour=lambda: InvalidAudio("empty")))
    empty = upload(client, headers, b"")
    assert empty.status_code == 400 and empty.json()["error"]["code"] == "invalid_audio"


def test_transcribe_size_limit_413():
    client, headers, _ = make_app(fake_registry(), voice_stt_max_bytes=2000)
    assert upload(client, headers, b"x" * 1500).status_code == 200
    assert upload(client, headers, b"x" * 2500).status_code == 413  # route limit
    assert upload(client, headers, b"x" * 200_000).status_code == 413  # middleware limit


@pytest.mark.parametrize("exc,status,code", [
    (ProviderTimeout(), 504, "speech_timeout"), (ProviderBusy(), 429, "voice_busy"),
    (ProviderUnavailable(), 503, "speech_unavailable"), (InvalidAudio("bad"), 400, "invalid_audio"),
])
def test_transcribe_provider_errors_map_to_http(exc, status, code):
    client, headers, _ = make_app(fake_registry(FakeStt(behaviour=lambda: exc)))
    r = upload(client, headers)
    assert r.status_code == status and r.json()["error"]["code"] == code


def test_transcript_is_never_logged(caplog):
    caplog.set_level("INFO")
    client, headers, _ = make_app(fake_registry(FakeStt(behaviour=lambda: Transcription("secret phrase xyz", "en", "local", 1, 1))))
    upload(client, headers)
    assert "secret phrase xyz" not in caplog.text and "voice transcribed" in caplog.text


def test_synthesize_returns_wav_with_headers():
    client, headers, _ = make_app(fake_registry())
    r = client.post("/api/voice/synthesize", headers=headers, json={"text": "Platform nine", "language": "en", "rate": 1.2})
    assert r.status_code == 200 and r.headers["content-type"] == "audio/wav"
    assert r.headers["x-voice-provider"] == "local" and r.headers["x-voice-cache"] == "miss"
    assert r.content == FAKE_WAV


def test_synthesize_validation():
    client, headers, _ = make_app(fake_registry(), voice_tts_max_chars=20)
    post = lambda body: client.post("/api/voice/synthesize", headers=headers, json=body)  # noqa: E731
    assert post({"text": "", "language": "en"}).status_code == 422
    assert post({"text": " \n\t ", "language": "en"}).status_code == 422
    assert post({"text": "x" * 21, "language": "en"}).status_code == 422
    assert post({"text": "ok", "language": "fr"}).status_code == 422
    assert post({"text": "ok", "language": "en", "rate": 0.2}).status_code == 422
    assert post({"text": "ok", "language": "en", "rate": 3}).status_code == 422
    assert post({"text": "வணக்கம்", "language": "ta"}).status_code == 200  # Unicode is fine


@pytest.mark.parametrize("exc,status,code", [
    (ProviderTimeout(), 504, "speech_timeout"), (ProviderUnavailable(), 503, "speech_unavailable")])
def test_synthesize_errors(exc, status, code):
    client, headers, _ = make_app(fake_registry(tts=FakeTts(behaviour=lambda: exc)))
    r = client.post("/api/voice/synthesize", headers=headers, json={"text": "hello", "language": "en"})
    assert r.status_code == status and r.json()["error"]["code"] == code


def test_synthesize_text_is_never_logged(caplog):
    caplog.set_level("INFO")
    client, headers, _ = make_app(fake_registry())
    client.post("/api/voice/synthesize", headers=headers, json={"text": "confidential words qrs", "language": "en"})
    assert "confidential words qrs" not in caplog.text and "voice synthesized" in caplog.text


def test_transcribe_shares_the_llm_rate_tier():
    client, headers, _ = make_app(fake_registry(), rate_limit_llm_per_minute=2, rate_limit_per_minute=100)
    codes = [upload(client, headers).status_code for _ in range(3)]
    assert codes == [200, 200, 429]


def test_warmup_never_blocks_or_raises_when_the_model_is_missing():
    reg = build_speech(Settings(_env_file=None, voice_stt_model_dir="/definitely/not/here"))
    t0 = time.monotonic()
    reg.start_warmup()
    assert time.monotonic() - t0 < 0.5
    assert stt_mod.LocalWhisperStt  # imported lazily by build_speech, constructed without loading anything
