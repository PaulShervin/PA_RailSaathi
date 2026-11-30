"""Local speech to text: faster-whisper (CTranslate2, int8, CPU) with the multilingual `base` model.

The weights are baked into the image (see backend/Dockerfile) and loaded from `VOICE_STT_MODEL_DIR` with
`local_files_only=True`, so inference never touches the network. The model is loaded once (in a background warm-up
thread at start-up, or lazily by the first request) and shared. faster-whisper is imported lazily: the app starts and
answers `/api/health` even when the package or the model is missing; only this provider is then reported not ready.
"""

import importlib.util
import io
import logging
import os
import threading
import time

from app.config import Settings
from app.voice.providers._work import run_limited
from app.voice.providers.base import (
    STT_LANGUAGES,
    InvalidAudio,
    ProviderInfo,
    ProviderUnavailable,
    SttProvider,
    Transcription,
)

log = logging.getLogger("railsaathi.voice")

SAMPLE_RATE = 16_000
MIN_RMS = 0.002  # below this the clip is silence: Whisper would invent words from it
MAX_NO_SPEECH_PROB = 0.6
MIN_AVG_LOGPROB = -1.0
MODEL_FILE = "model.bin"


# Vocabulary hint for the short commands this app understands: biases Whisper toward railway words ("platform nine",
# "PNR") instead of near-homophones. English only; it is a style prompt and never appears in the output.
DOMAIN_PROMPT = ("Railway station assistant commands: take me to platform nine, where is my train, ticket counter, "
                 "PNR status, train delay, cloakroom, waiting room, Chennai Central, which platform.")


class LocalWhisperStt(SttProvider):
    id = "local"
    kind = "server"

    def __init__(self, settings: Settings) -> None:
        self._s = settings
        self._model = None
        self._error: str | None = None  # a load failure is final for this process: no retry loop
        self._load_lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(settings.voice_stt_max_concurrency)
        self._warm: threading.Thread | None = None

    # -- availability -----------------------------------------------------------------------------------------------
    def _precheck(self) -> str | None:
        """A reason the model cannot be loaded, or None when loading should work. No loading, no network."""
        if self._error:
            return self._error
        if importlib.util.find_spec("faster_whisper") is None:
            return "package_missing"
        if not self._s.voice_stt_allow_download and not os.path.isfile(os.path.join(self._s.voice_stt_model_dir, MODEL_FILE)):
            return "model_not_found"
        return None

    def info(self) -> ProviderInfo:
        reason = self._precheck()
        detail = {"model": self._s.voice_stt_model, "device": self._s.voice_stt_device,
                  "compute_type": self._s.voice_stt_compute_type, "loaded": self._model is not None,
                  "languages": [*STT_LANGUAGES, "auto"]}
        return ProviderInfo(self.id, self.kind, True, reason is None, reason, detail)

    # -- model ------------------------------------------------------------------------------------------------------
    def _ensure_model(self):
        if self._model is not None:
            return self._model
        with self._load_lock:
            if self._model is not None:
                return self._model
            reason = self._precheck()
            if reason:
                raise ProviderUnavailable("The local speech model is not available.", reason)
            started = time.monotonic()
            try:
                from faster_whisper import WhisperModel

                path_or_size = self._s.voice_stt_model_dir if os.path.isdir(self._s.voice_stt_model_dir) \
                    else self._s.voice_stt_model
                self._model = WhisperModel(
                    path_or_size, device=self._s.voice_stt_device, compute_type=self._s.voice_stt_compute_type,
                    cpu_threads=self._s.voice_stt_cpu_threads,
                    local_files_only=not self._s.voice_stt_allow_download)
            except Exception as exc:  # noqa: BLE001 - any load failure only disables this provider
                self._error = "model_load_failed"
                log.warning("local speech model failed to load", extra={"fields": {"error": type(exc).__name__}})
                raise ProviderUnavailable("The local speech model failed to load.", self._error) from exc
            log.info("local speech model loaded", extra={"fields": {
                "model": self._s.voice_stt_model, "ms": round((time.monotonic() - started) * 1000)}})
            return self._model

    def start_warmup(self) -> None:
        if self._warm is not None or self._precheck() is not None:
            return

        def warm() -> None:
            try:
                self._ensure_model()
            except ProviderUnavailable:
                pass  # already logged; info() now reports the reason

        self._warm = threading.Thread(target=warm, name="stt-warmup", daemon=True)
        self._warm.start()

    # -- transcription ----------------------------------------------------------------------------------------------
    def _decode(self, audio: bytes):
        """Any container/codec the browser's MediaRecorder makes (webm/opus, ogg/opus, mp4/aac, wav) -> mono float32
        at 16 kHz, via PyAV (bundled FFmpeg libraries, no ffmpeg binary). Own decoder instead of faster-whisper's
        `decode_audio`, which passes an option that current PyAV releases reject; this also stops decoding as soon as
        the clip exceeds the allowed length, so a tiny compressed upload cannot expand into gigabytes."""
        if not audio:
            raise InvalidAudio("The audio is empty.")
        try:
            import av
            import numpy as np
        except ImportError as exc:
            raise ProviderUnavailable("The local speech model is not available.", "package_missing") from exc
        limit = int(self._s.voice_stt_max_seconds * SAMPLE_RATE)
        chunks: list = []
        total = 0
        try:
            resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
            with av.open(io.BytesIO(audio), mode="r") as container:
                if not container.streams.audio:
                    raise InvalidAudio("The upload has no audio track.")
                for frame in container.decode(audio=0):
                    for out in resampler.resample(frame):
                        arr = out.to_ndarray().reshape(-1)
                        total += len(arr)
                        if total > limit:
                            raise InvalidAudio(f"The audio is longer than {self._s.voice_stt_max_seconds:g} seconds.")
                        chunks.append(arr)
                for out in resampler.resample(None):
                    arr = out.to_ndarray().reshape(-1)
                    total += len(arr)
                    chunks.append(arr)
        except InvalidAudio:
            raise
        except Exception as exc:  # noqa: BLE001 - PyAV raises many types for undecodable input
            raise InvalidAudio("The audio could not be decoded.") from exc
        if total == 0:
            raise InvalidAudio("The audio has no samples.")
        return np.concatenate(chunks).astype("float32") / 32768.0

    def _transcribe_blocking(self, audio: bytes, language: str) -> Transcription:
        started = time.monotonic()
        samples = self._decode(audio)
        audio_ms = round(len(samples) / SAMPLE_RATE * 1000)
        if len(samples) / SAMPLE_RATE > self._s.voice_stt_max_seconds:
            raise InvalidAudio(f"The audio is longer than {self._s.voice_stt_max_seconds:g} seconds.")
        rms = float((samples.astype("float64") ** 2).mean() ** 0.5)
        elapsed = lambda: round((time.monotonic() - started) * 1000)  # noqa: E731
        if rms < MIN_RMS:
            return Transcription("", None, self.id, elapsed(), audio_ms, no_speech=True)
        model = self._ensure_model()
        segments, info = model.transcribe(
            samples, language=None if language == "auto" else language, beam_size=self._s.voice_stt_beam_size,
            vad_filter=True, condition_on_previous_text=False, without_timestamps=True,
            initial_prompt=DOMAIN_PROMPT if language == "en" else None)
        parts = [seg.text.strip() for seg in segments
                 if not (seg.no_speech_prob > MAX_NO_SPEECH_PROB and seg.avg_logprob < MIN_AVG_LOGPROB)]
        text = " ".join(p for p in parts if p).strip()
        detected = getattr(info, "language", None) if language == "auto" else language
        return Transcription(text, detected if text else None, self.id, elapsed(), audio_ms, no_speech=not text)

    async def transcribe(self, audio: bytes, content_type: str | None, language: str) -> Transcription:
        if not self._s.voice_local_enabled:
            raise ProviderUnavailable("Local speech is disabled.", "disabled")
        if not audio:
            raise InvalidAudio("The audio is empty.")
        if language not in (*STT_LANGUAGES, "auto"):
            raise InvalidAudio(f"Unsupported language {language!r}.")
        reason = self._precheck()
        if reason:
            raise ProviderUnavailable("The local speech model is not available.", reason)
        return await run_limited(self._slots, lambda: self._transcribe_blocking(audio, language),
                                 self._s.voice_stt_queue_wait_seconds, self._s.voice_stt_timeout_seconds)
