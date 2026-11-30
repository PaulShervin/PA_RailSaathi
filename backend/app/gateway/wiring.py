"""Puts the AI gateway (cloud, P1) in front of the providers RailSaathi already has, one capability at a time.

    STT   gateway (Deepgram Nova-3)  -> local Faster Whisper  -> browser SpeechRecognition (client) -> typing
    LLM   gateway (Gemini Flash)     -> existing chain (Gemini/Vertex and/or local Ollama) -> deterministic rules
    TTS   gateway (Deepgram Flux)    -> local eSpeak NG        -> browser speechSynthesis (client)  -> on-screen text

Every function is a no-op when the gateway is not configured (no URL, invalid URL, disabled, capability off), so
the app starts and behaves exactly as before without it. This module is the only place container.py and the speech
registry touch: keep gateway changes here to avoid merge conflicts in those shared files.
"""

import logging

from app.config import Settings
from app.gateway.client import GatewayClient, build_gateway
from app.llm.base import ChatLLM, LLMErrorKind

log = logging.getLogger("railsaathi.gateway")

# A failed cloud call still leaves the next tier this much of the turn deadline (it is skipped otherwise).
MIN_FALLBACK_SECONDS = 2.0
ALL_ERRORS = frozenset(LLMErrorKind)

__all__ = ["build_gateway", "register_gateway_speech", "with_gateway_chat", "with_gateway_intent",
           "with_gateway_voice"]


def _uses(gateway: GatewayClient | None, capability: str) -> bool:
    return gateway is not None and capability in gateway.config.capabilities


def register_gateway_speech(settings: Settings, registry) -> None:
    """Register the gateway STT/TTS providers (id "gateway") on the speech registry when configured."""
    gateway = build_gateway(settings)
    if gateway is None:
        return
    from app.voice.providers.gateway.client import GatewayStt, GatewayTts

    if _uses(gateway, "stt"):
        registry.register_stt(GatewayStt(gateway))
    if _uses(gateway, "tts"):
        registry.register_tts(GatewayTts(gateway))


def with_gateway_intent(gateway: GatewayClient | None, llm, reason: str | None, settings: Settings):
    """Planner intent extraction: gateway first, then the existing provider; the extractor's rules stay last."""
    if not _uses(gateway, "llm"):
        return llm, reason
    from app.llm.fallback import FallbackIntentLLM, _Fallback
    from app.llm.gateway import GatewayIntentProvider

    cloud = GatewayIntentProvider(gateway, settings.llm_overall_deadline_seconds)
    if llm is None:
        return cloud, None

    class CloudFirstIntentLLM(FallbackIntentLLM):
        """Like FallbackIntentLLM, but any cloud error (timeouts and bad output too) moves to the next tier."""

        def __init__(self) -> None:
            _Fallback.__init__(self, cloud, llm, rescue_on=ALL_ERRORS, min_seconds=MIN_FALLBACK_SECONDS)
            self._deadline_seconds = settings.llm_overall_deadline_seconds

    return CloudFirstIntentLLM(), None


def _chat_chain(gateway: GatewayClient, task: str, existing: ChatLLM | None) -> ChatLLM:
    from app.llm.fallback import FallbackChatLLM
    from app.llm.gateway import GatewayChatLLM

    cloud = GatewayChatLLM(gateway, task)
    if existing is None:
        return cloud
    return FallbackChatLLM(cloud, existing, rescue_on=ALL_ERRORS, min_seconds=MIN_FALLBACK_SECONDS)


def with_gateway_chat(gateway: GatewayClient | None, llm: ChatLLM | None, reason: str | None):
    """Ticketing agent: gateway, then the existing chain, then the rule-based agent (never left without an answer)."""
    if not _uses(gateway, "llm"):
        return llm, reason
    from app.agent.keyword_llm import KeywordChatLLM
    from app.llm.fallback import FallbackChatLLM

    chain = _chat_chain(gateway, "ticketing_guidance", llm)
    return FallbackChatLLM(chain, KeywordChatLLM(), rescue_on=ALL_ERRORS, min_seconds=0.0), None


def with_gateway_voice(gateway: GatewayClient | None, llm: ChatLLM | None, reason: str | None):
    """Voice classifier: gateway, then the existing chain. Simple commands (next, stop, repeat, back) never get here:
    the client's deterministic parser answers them first."""
    if not _uses(gateway, "llm"):
        return llm, reason
    return _chat_chain(gateway, "voice_intent", llm), None
