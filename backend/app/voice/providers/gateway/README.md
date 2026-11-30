# Cloud speech gateway (P1): implemented

`client.py` holds `GatewayStt` and `GatewayTts` (id `gateway`). They call the separately deployed Cloudflare Worker in
[`railsaathi-gateway/`](../../../../../railsaathi-gateway/) (`POST /api/v1/stt`, `POST /api/v1/tts`), which forwards to
Deepgram Nova-3 Multilingual and Deepgram Flux TTS. The Deepgram key is a Cloudflare Workers Secret and never reaches this
process.

Registration happens in `app/gateway/wiring.py::register_gateway_speech`, called from `registry.py::build_speech`, and only
when `AI_GATEWAY_URL` is a valid `https://` URL (`http://localhost` outside production). Otherwise `/api/voice/providers`
reports `gateway` as `configured: false, reason: "not_configured"` and speech runs on `local` and `browser` as before.

Fallback is unchanged: the registry tries `gateway`, then `local`; the client falls back to the browser engine; typing is
always available. Error mapping is documented at the top of `client.py`. Full setup: [docs/AI_GATEWAY.md](../../../../../docs/AI_GATEWAY.md).
