# P1: hosted speech gateway (not implemented)

This folder is reserved for the hosted gateway provider (Sarvam AI / OpenAI behind your own gateway). **Nothing here is
implemented, and nothing pretends to be.** The client skips `gateway` because the server reports it as
`configured: false`. The full hand-off, with request and response contracts, is in
[`docs/VOICE_GATEWAY_HANDOFF.md`](../../../../../docs/VOICE_GATEWAY_HANDOFF.md).

## What to add on the client

1. `recognizer.ts` implementing `RecognizerProvider` (`../types.ts`): `id: 'gateway'`, `supported()`, and `create(lang, handlers)`
   returning a `Recognizer` (`start`, `stop`, `setLang`, `dispose`). Reuse `../local/endpointer.ts` and `../local/recorder.ts`
   to record an utterance; upload it to the gateway through the backend, never straight from the browser.
2. `speaker.ts` implementing `SpeechOutput` (`../types.ts`), the same contract as `../local/speaker.ts`.
3. Register both in `../registry.ts`: add `'gateway'` to `KNOWN`, add it to the `all` maps in `buildRecognizerChain` and
   `buildSpeakerChain`. The order itself comes from the server (`VOICE_STT_ORDER`, `VOICE_TTS_ORDER`).

Rules the chain relies on:

- Report health honestly: call `handlers.onProviderFailed(reason)` after repeated failure so the chain falls back, and
  `handlers.onFatal(code)` only when the microphone itself is unusable (a different provider cannot fix that).
- Silence and cancellation are not failures.
- Never put a key in the browser. Keys live on the server.
