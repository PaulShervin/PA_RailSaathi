"""Client side of the RailSaathi AI gateway (railsaathi-gateway/, a Cloudflare Worker): the cloud tier (P1).

- `client.py`  configuration check, the HTTP client, sanitized errors and one circuit breaker per capability.
- `wiring.py`  the only place the rest of the app touches: puts the gateway in front of the existing providers.

Each capability falls back on its own: STT and TTS through the speech `ProviderRegistry` (gateway -> local ->
browser), LLM tasks through `FallbackChatLLM` / `FallbackIntentLLM` (gateway -> existing Gemini/Ollama chain ->
deterministic rules). A failing LLM never disables speech and vice versa. Provider keys never reach this process:
they live in Cloudflare Workers Secrets; only the gateway URL and an optional backend token are configured here.
"""
