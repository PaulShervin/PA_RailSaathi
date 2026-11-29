"""Real faster-whisper and real eSpeak NG. These skip themselves unless the model is installed (`VOICE_STT_MODEL_DIR`
or /opt/models/faster-whisper-base, as in the Docker image) and eSpeak NG is on PATH, so the normal suite stays fast
and offline. To run them locally:

    VOICE_STT_MODEL_DIR=<dir with model.bin> VOICE_TEST_SPEECH_WAV=<wav saying "take me to platform nine">  pytest tests/test_voice_local_real.py
"""

import os
import shutil
from pathlib import Path

import anyio
import pytest

from app.config import Settings
from app.voice.providers.local.stt import LocalWhisperStt
from app.voice.providers.local.tts import EspeakTts, is_wav
from tests.test_voice_local import SILENCE, TONE

MODEL_DIR = os.environ.get("VOICE_STT_MODEL_DIR", "/opt/models/faster-whisper-base")
HAVE_MODEL = Path(MODEL_DIR, "model.bin").is_file()
SPEECH_WAV = os.environ.get("VOICE_TEST_SPEECH_WAV")
ENGINE = os.environ.get("VOICE_TTS_ENGINE", "espeak-ng")

needs_model = pytest.mark.skipif(not HAVE_MODEL, reason="faster-whisper model not installed")
needs_speech = pytest.mark.skipif(not (HAVE_MODEL and SPEECH_WAV and Path(SPEECH_WAV).is_file()),
                                  reason="no model or no VOICE_TEST_SPEECH_WAV")
needs_espeak = pytest.mark.skipif(shutil.which(ENGINE) is None, reason="eSpeak NG not installed")


def run(coro):
    return anyio.run(lambda: coro)


@pytest.fixture(scope="module")
def stt():
    return LocalWhisperStt(Settings(_env_file=None, voice_stt_model_dir=MODEL_DIR))


@needs_model
def test_real_model_loads_offline_and_reports_ready(stt):
    assert stt.info().ready is True
    run(stt.transcribe(TONE, "audio/wav", "en"))
    assert stt.info().detail["loaded"] is True


@needs_model
def test_real_silence_and_tone_produce_no_invented_text(stt):
    assert run(stt.transcribe(SILENCE, "audio/wav", "en")).no_speech is True
    tone = run(stt.transcribe(TONE, "audio/wav", "en"))
    assert tone.text == "" and tone.no_speech is True  # a pure tone is not speech: the VAD drops it


@needs_speech
def test_real_speech_is_transcribed(stt):
    data = Path(SPEECH_WAV).read_bytes()
    for language in ("en", "auto"):
        out = run(stt.transcribe(data, "audio/wav", language))
        assert "platform" in out.text.lower() and out.no_speech is False and out.provider == "local"


@needs_espeak
def test_real_espeak_speaks_english_hindi_and_tamil():
    tts = EspeakTts(Settings(_env_file=None, voice_tts_engine=ENGINE))
    info = tts.info()
    assert info.ready and set(info.detail["languages"]) == {"en", "hi", "ta"}
    for lang, text in (("en", "Take me to platform nine"), ("hi", "नमस्ते"), ("ta", "வணக்கம்")):
        out = run(tts.synthesize(text, lang, 1.0))
        assert is_wav(out.audio) and len(out.audio) > 2000 and out.content_type == "audio/wav"


@needs_espeak
def test_real_espeak_survives_hostile_text():
    tts = EspeakTts(Settings(_env_file=None, voice_tts_engine=ENGINE))
    out = run(tts.synthesize("; rm -rf / --help $(id)", "en", 1.0))
    assert is_wav(out.audio)
