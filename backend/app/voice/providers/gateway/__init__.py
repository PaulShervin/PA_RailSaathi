"""P1 speech providers through the RailSaathi AI gateway (Deepgram STT/TTS). See client.py and docs/AI_GATEWAY.md.

Registered by `app.gateway.wiring.register_gateway_speech` only when AI_GATEWAY_URL is a valid URL; otherwise the
registry reports `gateway` as `configured: false, reason: "not_configured"` and speech runs on P2/P3.
"""
