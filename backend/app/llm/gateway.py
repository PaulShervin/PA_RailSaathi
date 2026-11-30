"""Gemini through the RailSaathi AI gateway (cloud tier, P1), implementing the existing LLM protocols.

- `GatewayChatLLM` is a `ChatLLM` bound to one gateway task: `voice_intent` (the voice classifier) or
  `ticketing_guidance` (the ticketing agent). Messages, tool calls and tool results are sent as data; the gateway
  builds the system prompt and tool declarations itself from RailSaathi's exported definitions, and the model may
  only request tool calls. RailSaathi validates and executes them exactly as before.
- `GatewayIntentProvider` is an `IntentLLM` on the `journey_extract` task (structured JSON, validated again here).

Failures become the same sanitized `LLMError`s the other adapters raise, so the existing fallback wrappers move to
the next tier (local Ollama, then the deterministic rules). One attempt per call, never a retry.
"""

from collections.abc import Sequence
from typing import Any

from app.gateway.client import GatewayClient, GatewayError
from app.intent.llm import ExtractionContext
from app.intent.prompt import user_payload, validate_intent
from app.intent.schema import IntentUpdate
from app.llm.base import ChatMessage, Deadline, LLMError, LLMErrorKind, LLMTurn, ToolCall, ToolSpec

NAME = "gemini-gateway"
MODEL_LABEL = "gemini (cloud gateway)"
MIN_CALL_SECONDS = 0.5
STATE_KEY = "gateway_parts"

_KINDS = {
    "quota_exceeded": LLMErrorKind.THROTTLED,
    "rate_limited": LLMErrorKind.THROTTLED,
    "provider_rate_limited": LLMErrorKind.THROTTLED,
    "unauthorized": LLMErrorKind.AUTH,
    "provider_auth_failed": LLMErrorKind.AUTH,
    "timeout": LLMErrorKind.TIMEOUT,
    "provider_timeout": LLMErrorKind.TIMEOUT,
    "invalid_provider_response": LLMErrorKind.INVALID_OUTPUT,
    "invalid_response": LLMErrorKind.INVALID_OUTPUT,
}


def _error(exc: GatewayError) -> LLMError:
    if exc.code.startswith("paused:") or exc.code in ("capability_off", "service_disabled", "capability_disabled",
                                                     "provider_not_configured", "not_found"):
        return LLMError(LLMErrorKind.NOT_CONFIGURED)
    return LLMError(_KINDS.get(exc.code, LLMErrorKind.MODEL_ERROR))


def _call(client: GatewayClient, payload: dict[str, Any], deadline: Deadline) -> dict[str, Any]:
    budget = deadline.clip(client.config.timeout_s["llm"])
    if budget < MIN_CALL_SECONDS:
        raise LLMError(LLMErrorKind.TIMEOUT)
    try:
        body = client.post_json("llm", "/api/v1/llm", payload, budget)
    except GatewayError as exc:
        raise _error(exc) from None
    output = body.get("output")
    if not isinstance(output, dict):
        raise LLMError(LLMErrorKind.INVALID_OUTPUT)
    return output


def _message(m: ChatMessage) -> dict[str, Any]:
    out: dict[str, Any] = {"role": m.role}
    if m.text:
        out["text"] = m.text
    if m.tool_calls:
        out["tool_calls"] = [{"name": c.name, "args": dict(c.args or {})} for c in m.tool_calls]
    if m.tool_results:
        out["tool_results"] = [{"name": r.name, "response": r.response} for r in m.tool_results]
    state = m.provider_state
    if m.role == "assistant" and isinstance(state, dict) and isinstance(state.get(STATE_KEY), list):
        out["provider_state"] = state[STATE_KEY]  # opaque Gemini parts (thought signatures) from an earlier round
    return out


class GatewayChatLLM:
    """`ChatLLM` for one gateway task. `status()` lets the voice interpreter and agent defer pausing to the client's
    breaker instead of adding their own long pause."""

    name = NAME

    def __init__(self, client: GatewayClient, task: str) -> None:
        self._client = client
        self._task = task

    def status(self) -> dict:
        reason = self._client.unavailable_reason("llm")
        diag = self._client.diagnostics("llm")
        return {"active": None if reason else NAME, "reason": reason,
                "cooldown_remaining_s": diag["cooldown_remaining_s"]}

    def generate(self, messages: Sequence[ChatMessage], tools: Sequence[ToolSpec], deadline: Deadline) -> LLMTurn:
        payload = {"task": self._task, "messages": [_message(m) for m in messages], "tools": [t.name for t in tools]}
        output = _call(self._client, payload, deadline)
        calls = []
        for raw in output.get("tool_calls") or []:
            if isinstance(raw, dict) and isinstance(raw.get("name"), str):
                args = raw.get("args")
                calls.append(ToolCall(name=raw["name"], args=dict(args) if isinstance(args, dict) else {}))
        parts = output.get("provider_state")
        text = output.get("text")
        return LLMTurn(text=text if isinstance(text, str) else "", tool_calls=tuple(calls),
                       provider_state={STATE_KEY: parts} if isinstance(parts, list) and parts else None,
                       model=MODEL_LABEL)


class GatewayIntentProvider:
    """`IntentLLM` on the gateway's `journey_extract` task."""

    name = NAME

    def __init__(self, client: GatewayClient, deadline_seconds: float) -> None:
        self._client = client
        self._deadline_seconds = deadline_seconds

    def status(self) -> dict:
        return GatewayChatLLM(self._client, "journey_extract").status()

    def extract_intent(self, message: str, context: ExtractionContext) -> IntentUpdate:
        payload = {"task": "journey_extract", "messages": [{"role": "user", "text": user_payload(message, context)}]}
        output = _call(self._client, payload, context.deadline or Deadline(self._deadline_seconds))
        if not isinstance(output.get("json"), dict):
            raise LLMError(LLMErrorKind.INVALID_OUTPUT)
        return validate_intent(output["json"])
