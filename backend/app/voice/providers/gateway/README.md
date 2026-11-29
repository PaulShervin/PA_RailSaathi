# Hosted speech gateway (P1) — reserved, not implemented

Nothing in this folder talks to a network, and no response is faked. The registry lists `gateway` first in the default
order and reports it as `configured: false`, `reason: "not_implemented"`, so it is skipped.

## What to build

Implement the two contracts in `app/voice/providers/base.py` with `id = "gateway"`:

| Contract | Method | Must do |
|---|---|---|
| `SttProvider` | `info()` | cheap, never raises; `ready=False` and a `reason` when the key or URL is missing |
| | `await transcribe(audio, content_type, language)` | return `Transcription(provider="gateway", ...)`; silence is `no_speech=True`, never invented text |
| `TtsProvider` | `info()` | as above |
| | `await synthesize(text, language, rate)` | return `SynthResult(audio, "audio/wav" or "audio/mpeg", "gateway")` |

Raise `ProviderUnavailable` / `ProviderTimeout` when the gateway is down or slow (the registry then falls back to
`local` and pauses the gateway for 60 s after three failures in a row), `InvalidAudio` for audio it cannot decode, and
`ProviderBusy` when rate limited. Bound your own timeouts (the local STT budget is 25 s, TTS 10 s).

## How to register

In `app/voice/providers/registry.py::build_speech`, after the local providers:

```python
if settings.voice_gateway_enabled and settings.voice_gateway_base_url:
    from app.voice.providers.gateway.client import GatewayStt, GatewayTts  # your code
    registry.register_stt(GatewayStt(settings))
    registry.register_tts(GatewayTts(settings))
```

No change is needed in the API routes, the orchestrator, the parser, the executor or any screen. Secrets (API keys)
come from environment variables, never from the repository; add the variable names to `.env.example` with empty
values and make the app start without them (the provider then reports `ready=False`). Full contracts, test checklist
and the frontend half: `docs/VOICE_GATEWAY_HANDOFF.md`.
