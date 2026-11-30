# Hosted speech gateway (P1): hand-off

> **Implemented.** P1 is now the Cloudflare Workers AI gateway in `railsaathi-gateway/` (Deepgram STT/TTS and Gemini),
> wired in through `backend/app/gateway/`. Current setup and behaviour: [AI_GATEWAY.md](AI_GATEWAY.md). The contracts below
> still hold; the "not implemented" notes and the Sarvam/OpenAI examples are historical.

This is the brief for the developer who adds the hosted provider (Sarvam AI, OpenAI or similar, behind your own gateway).
**P1 is not implemented. Nothing in the repository calls a hosted speech API, and nothing simulates one.** The seams
below are in place and tested, so P1 is additive: no change to the voice controller, parser, executor or any screen.

## 1. Final provider architecture

```
                 +-----------------------------  browser  -----------------------------+
 microphone ---> | VoiceProvider (state machine, parser, executor: unchanged)             |
                 |   RecognizerChain  (STT)        SpeakerChain  (TTS)                    |
                 |     server adapter ──┐             server adapter ──┐                  |
                 |     browser adapter  │ P3          browser voice    │ P3               |
                 +──────────────────────┼─────────────────────────────┼──────────────────+
                                        │ POST /api/voice/transcribe  │ POST /api/voice/synthesize
                 +──────────────────────▼─────────────────────────────▼──────────────────+
                 | ProviderRegistry (backend/app/voice/providers/registry.py)             |
                 |   per direction, in the order of VOICE_STT_ORDER / VOICE_TTS_ORDER:    |
                 |   P1 gateway  ──fail──▶  P2 local (Faster Whisper / eSpeak NG)         |
                 +------------------------------------------------------------------------+
```

| Priority | Provider | Runs | Status |
|---|---|---|---|
| P1 | `gateway` | backend, calls your hosted gateway | **to build** |
| P2 | `local` | backend, CPU (Faster Whisper `base` INT8, eSpeak NG) | done |
| P3 | `browser` | the user's browser (Web Speech API) | done |
| last | text input on every screen | | always available |

STT and TTS are ordered **independently**. The default orders are `VOICE_STT_ORDER=gateway,local,browser` and
`VOICE_TTS_ORDER=gateway,browser,local` (the browser voice, when the device has one for the language, sounds far better
than eSpeak, so TTS tries it before the local engine; set `VOICE_TTS_ORDER=gateway,local,browser` to put the local engine
first). Unknown ids are ignored and `browser` is always the client's last resort.

Why no client work is needed for a gateway: the client calls the same two endpoints whatever the provider. The server-side
registry decides who answers (gateway, then local). The dock labels that adapter "server" for this reason.

## 2. Provider interfaces (backend)

`backend/app/voice/providers/base.py` is the contract.

```python
class SttProvider(ABC):
    id: str                                   # "gateway"
    def info(self) -> ProviderInfo: ...       # cheap, never raises
    async def transcribe(self, audio: bytes, content_type: str | None, language: str) -> Transcription: ...

class TtsProvider(ABC):
    id: str
    def info(self) -> ProviderInfo: ...
    async def synthesize(self, text: str, language: str, rate: float) -> SynthResult: ...
```

- `language`: `en`, `ta`, `hi` (STT also `auto`). `rate`: 0.6 to 1.4.
- `Transcription(text, language, provider, duration_ms, audio_ms, no_speech)`. Silence or unintelligible audio is
  `no_speech=True` with empty `text`. **Never return invented text.**
- `SynthResult(audio, content_type, provider, cached)`; `audio/wav` or `audio/mpeg` (the browser plays both).
- `ProviderInfo(id, kind="server", configured, ready, reason, detail)`: `configured=False` when the URL or key is missing,
  `ready=False` with a `reason` when it cannot serve now. This is what `GET /api/voice/providers` reports and what the
  client uses to decide whether to use the server adapter.

## 3. Request and response contracts (already implemented; do not change)

`POST /api/voice/transcribe`: multipart, `audio` (file, at most `VOICE_STT_MAX_BYTES`, 2 MB by default and 30 s) and
`language` (`en|ta|hi|auto`). Needs `X-Session-Token`. Response:
`{"text","language","provider","duration_ms","audio_ms","no_speech"}`.

`POST /api/voice/synthesize`: JSON `{"text" (1..500), "language", "rate"}`, needs `X-Session-Token`. Response: audio bytes,
headers `X-Voice-Provider`, `X-Voice-Cache`.

`GET /api/voice/providers`: public, no secrets: `{"stt": {"order": [...], "providers": [ProviderInfo...]}, "tts": {...}}`.

Errors use the app's envelope (`{"error": {"code", "message", "details"}, "request_id"}`):

| Status | Code | Meaning for the client |
|---|---|---|
| 400 | `invalid_audio` | this utterance was bad; ask to repeat; the provider is not blamed |
| 413 / 415 | `payload_too_large` / `unsupported_audio` | same |
| 422 | `validation_failed` | bad request |
| 429 | `voice_busy` / `rate_limited` | retry shortly; not a provider failure |
| 503 | `speech_unavailable` | provider failure: counts toward fallback |
| 504 | `speech_timeout` | provider failure: counts toward fallback |

## 4. Registration procedure

1. Create `backend/app/voice/providers/gateway/client.py` with `GatewayStt` and `GatewayTts`, `id = "gateway"`.
2. In `registry.py::build_speech`, after the local providers:
   ```python
   if settings.voice_gateway_enabled and settings.voice_gateway_base_url:
       from app.voice.providers.gateway.client import GatewayStt, GatewayTts
       registry.register_stt(GatewayStt(settings))
       registry.register_tts(GatewayTts(settings))
   ```
3. Add the secret variable names (for example `VOICE_GATEWAY_API_KEY=`) to `.env.example` **empty**, and read them in
   `config.py` as `SecretStr | None`. The app must still start with nothing set (the provider then reports `ready=False`).
4. Nothing else. The routes, the registry's ordering and fallback, the client chains and the dock already handle it.

Reserved folders: `backend/app/voice/providers/gateway/` (README and an empty package) and
`frontend/src/voice/providers/gateway/` (README only; only needed if you want a client-side gateway, which is not
recommended: keys must stay on the server).

## 5. Availability, timeouts and failure handling

- `info()` must be cheap (no network call per report). Reflect configuration and the last known health.
- Bound every call yourself. The local budgets are 25 s for STT and 10 s for TTS; a gateway should be well under that so
  fallback to local still has time (the browser request times out at 30 s for STT and 15 s for TTS).
- Raise `ProviderUnavailable` (down, 5xx, auth failure) or `ProviderTimeout` (slow): the registry falls back to the next
  provider within the same request and, after 3 failures in a row, skips the provider for 60 s. Raise `InvalidAudio` for
  audio the gateway cannot decode and `ProviderBusy` when rate limited: these are not provider failures.
- Do not retry in a loop. One attempt, then raise.
- Never log the audio, the transcript or the text to speak. Log provider id, language, audio duration and latency only.
- A TTS failure must never re-run the user's command. The client only retries the speech, never the action.

## 6. Test checklist for P1

- `info()`: unconfigured, configured-and-down, ready.
- Fallback gateway → local when the gateway raises each error type; no fallback for `InvalidAudio`.
- Circuit breaker: 3 failures skip it for 60 s, then it is tried again.
- App starts with no gateway variables set; `/api/voice/providers` shows `gateway` as `configured: false`.
- `no_speech` for silence; no text is ever fabricated.
- A real call against the gateway, labelled as such in the test (skipped when no key is present).
- The existing suites still pass: `backend/tests/test_voice_local.py`, `frontend/src/voice/providers/*.test.ts`,
  `frontend/e2e/voice.spec.ts`.

## 7. Do not change

`VoiceProvider.tsx`, `parser.ts`, `executor.ts`, `intents.ts`, `machine.ts`, the screens, the endpoint contracts above and
the allowlisted-intent model. The LLM classifies commands only; every railway fact still comes from the existing endpoints.
