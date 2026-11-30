# P1: cloud AI gateway (no client code needed)

The cloud gateway (Deepgram STT/TTS, Gemini) is implemented on the **server**: the backend registers a `gateway` speech
provider in front of `local` and serves it through the same `/api/voice/transcribe` and `/api/voice/synthesize`
endpoints. `../registry.ts` already maps a ready `gateway` onto the server adapter, so the existing chains, recorder and
speaker apply unchanged. Nothing belongs in this folder: provider keys must never reach the browser.

Setup and fallback behaviour: [`docs/AI_GATEWAY.md`](../../../../../docs/AI_GATEWAY.md).
