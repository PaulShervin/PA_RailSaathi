"""Local text to speech: eSpeak NG as a subprocess (offline, tiny, English/Hindi/Tamil, robotic voice).

Safety: the command is an argument list (no shell); the text goes through stdin, never onto the command line, so
input such as `--help` or `; rm -rf /` is only ever spoken. Control characters are stripped, length is bounded by the
API layer, the child is killed on timeout, and WAV bytes are validated before they are returned. No temp files.
"""

import logging
import shutil
import subprocess
import threading
import unicodedata
from collections import OrderedDict

from app.config import Settings
from app.voice.providers._work import run_limited
from app.voice.providers.base import (
    TTS_LANGUAGES,
    ProviderInfo,
    ProviderTimeout,
    ProviderUnavailable,
    SynthResult,
    TtsProvider,
)

log = logging.getLogger("railsaathi.voice")

VOICES = {"en": "en-in", "ta": "ta", "hi": "hi"}
BASE_WPM = 160
MIN_WPM, MAX_WPM = 80, 450
CACHE_MAX_BYTES = 32 * 1024 * 1024
MAX_CONCURRENT = 2
QUEUE_WAIT_SECONDS = 3.0
MIN_WAV_BYTES = 45


def clean_text(text: str) -> str:
    """Printable text with single spaces: control and format characters (newlines included) become spaces."""
    out = "".join(" " if unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp") else ch for ch in text)
    return " ".join(out.split())


def is_wav(data: bytes) -> bool:
    return len(data) >= MIN_WAV_BYTES and data[:4] == b"RIFF" and data[8:12] == b"WAVE"


class EspeakTts(TtsProvider):
    id = "local"
    kind = "server"

    def __init__(self, settings: Settings) -> None:
        self._s = settings
        self._slots = threading.BoundedSemaphore(MAX_CONCURRENT)
        self._cache: OrderedDict[tuple[str, int, str], bytes] = OrderedDict()
        self._cache_bytes = 0
        self._cache_lock = threading.Lock()
        self._voices: dict[str, bool] | None = None  # per language: does eSpeak list this voice?
        self._probe_lock = threading.Lock()

    @property
    def _binary(self) -> str | None:
        return shutil.which(self._s.voice_tts_engine)

    # -- availability -----------------------------------------------------------------------------------------------
    def _probe_voices(self, binary: str) -> dict[str, bool]:
        """Ask the engine which of our voices it has. Cached: the installed voice data does not change at runtime."""
        with self._probe_lock:
            if self._voices is None:
                found: dict[str, bool] = {}
                for lang, voice in VOICES.items():
                    try:
                        listing = subprocess.run([binary, f"--voices={voice.split('-')[0]}"], capture_output=True,
                                                 timeout=5, check=False).stdout.decode("utf-8", "replace")
                        found[lang] = len(listing.strip().splitlines()) > 1  # header line + at least one voice
                    except (OSError, subprocess.SubprocessError):
                        found[lang] = False
                self._voices = found
            return self._voices

    def info(self) -> ProviderInfo:
        if not self._s.voice_local_enabled:
            return ProviderInfo(self.id, self.kind, False, False, "disabled")
        binary = self._binary
        if binary is None:
            return ProviderInfo(self.id, self.kind, True, False, "engine_not_found",
                                {"engine": self._s.voice_tts_engine, "languages": []})
        voices = self._probe_voices(binary)
        languages = [lang for lang in TTS_LANGUAGES if voices.get(lang)]
        return ProviderInfo(self.id, self.kind, True, bool(languages), None if languages else "no_voices",
                            {"engine": self._s.voice_tts_engine, "languages": languages})

    # -- cache ------------------------------------------------------------------------------------------------------
    def _get(self, key: tuple[str, int, str]) -> bytes | None:
        with self._cache_lock:
            data = self._cache.get(key)
            if data is not None:
                self._cache.move_to_end(key)
            return data

    def _put(self, key: tuple[str, int, str], data: bytes) -> None:
        cap = self._s.voice_tts_cache_entries
        if cap <= 0 or len(data) > CACHE_MAX_BYTES // 4:
            return
        with self._cache_lock:
            if key in self._cache:
                self._cache_bytes -= len(self._cache.pop(key))
            self._cache[key] = data
            self._cache_bytes += len(data)
            while len(self._cache) > cap or self._cache_bytes > CACHE_MAX_BYTES:
                _, old = self._cache.popitem(last=False)
                self._cache_bytes -= len(old)

    # -- synthesis --------------------------------------------------------------------------------------------------
    def _run(self, binary: str, text: str, voice: str, wpm: int) -> bytes:
        try:
            done = subprocess.run([binary, "-v", voice, "-s", str(wpm), "--stdout"], input=text.encode("utf-8"),
                                  capture_output=True, timeout=self._s.voice_tts_timeout_seconds, check=False)
        except subprocess.TimeoutExpired as exc:  # subprocess.run kills the child before raising
            raise ProviderTimeout("Speech synthesis took too long.") from exc
        except OSError as exc:
            raise ProviderUnavailable("The speech engine could not be started.", "engine_error") from exc
        if done.returncode != 0 or not is_wav(done.stdout):
            log.warning("speech engine failed", extra={"fields": {"returncode": done.returncode}})
            raise ProviderUnavailable("The speech engine failed.", "engine_error")
        return done.stdout

    async def synthesize(self, text: str, language: str, rate: float) -> SynthResult:
        if not self._s.voice_local_enabled:
            raise ProviderUnavailable("Local speech is disabled.", "disabled")
        binary = self._binary
        if binary is None:
            raise ProviderUnavailable("The speech engine is not installed.", "engine_not_found")
        voice = VOICES.get(language)
        text = clean_text(text)
        if voice is None or not text:
            raise ProviderUnavailable("Nothing to speak in a supported language.", "unsupported")
        wpm = max(MIN_WPM, min(MAX_WPM, round(BASE_WPM * rate)))
        key = (language, wpm, text)
        hit = self._get(key)
        if hit is not None:
            return SynthResult(hit, "audio/wav", self.id, cached=True)
        audio = await run_limited(self._slots, lambda: self._run(binary, text, voice, wpm), QUEUE_WAIT_SECONDS,
                                  self._s.voice_tts_timeout_seconds + 2)
        self._put(key, audio)
        return SynthResult(audio, "audio/wav", self.id, cached=False)
