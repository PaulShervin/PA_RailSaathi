"""Voice command interpreter: LLM classification, strict server-side validation, honest degradation.

No LLM configured, a paused or failing LLM, or an unusable answer never produces a guess: the result is UNKNOWN.
`source` is "rules" when the model did not answer (nothing was classified) and "llm" when it did."""

import logging
import math
import time
from dataclasses import dataclass
from typing import Any

from app.llm.base import PERSISTENT_ERRORS, ChatLLM, ChatMessage, Deadline, LLMError
from app.voice.prompt import TOOL_NAME, parse_text_answer, tool_spec, user_message
from app.voice.schema import VoiceRequest, validate_command

log = logging.getLogger("railsaathi.voice")
PAUSE_SECONDS = 300


@dataclass(frozen=True)
class VoiceResult:
    intent: str
    parameters: dict[str, Any]
    source: str  # "llm" | "rules"
    confidence: float
    reason: str | None = None  # why it degraded (log/audit only, never sent to the client)


def _confidence(raw: Any) -> float:
    if isinstance(raw, bool) or not isinstance(raw, int | float) or not math.isfinite(raw):
        return 0.0
    return min(1.0, max(0.0, float(raw)))


def _classification(turn) -> dict[str, Any] | None:
    for call in turn.tool_calls:
        if call.name == TOOL_NAME and isinstance(call.args, dict):
            return call.args
    return parse_text_answer(turn.text) if turn.text else None


class VoiceInterpreter:
    def __init__(self, llm: ChatLLM | None, deadline_seconds: float, unavailable_reason: str | None = None) -> None:
        self._llm = llm
        self._deadline_seconds = deadline_seconds
        self._reason = unavailable_reason or "llm_not_configured"
        self._paused_until = 0.0
        self._last_error: str | None = None
        self._spec = tool_spec()

    @property
    def available(self) -> bool:
        return self._llm is not None

    def interpret(self, request: VoiceRequest) -> VoiceResult:
        """Blocking (an LLM call): run it off the event loop."""
        if self._llm is None:
            return VoiceResult("UNKNOWN", {}, "rules", 0.0, self._reason)
        if time.monotonic() < self._paused_until:
            return VoiceResult("UNKNOWN", {}, "rules", 0.0, f"llm_paused:{self._last_error}")
        message = ChatMessage(role="user", text=user_message(request.text, request.language.value, request.context))
        try:
            turn = self._llm.generate([message], [self._spec], Deadline(self._deadline_seconds))
        except LLMError as err:
            self._last_error = err.kind.value
            # A fallback wrapper runs its own cooldown; pausing here too would skip its secondary model.
            if err.kind in PERSISTENT_ERRORS and not callable(getattr(self._llm, "status", None)):
                self._paused_until = time.monotonic() + PAUSE_SECONDS
            return VoiceResult("UNKNOWN", {}, "rules", 0.0, err.kind.value)
        except Exception as exc:  # noqa: BLE001 - a voice command must never turn into a 500
            log.warning("Voice LLM failed unexpectedly: %s", type(exc).__name__)
            self._last_error = "model_error"
            return VoiceResult("UNKNOWN", {}, "rules", 0.0, "model_error")
        self._last_error = None
        raw = _classification(turn)
        if raw is None:
            return VoiceResult("UNKNOWN", {}, "llm", 0.0, "invalid_output")
        intent, parameters = validate_command(raw.get("intent"), raw.get("parameters"))
        if intent == "UNKNOWN":
            return VoiceResult("UNKNOWN", {}, "llm", 0.0, "rejected" if raw.get("intent") != "UNKNOWN" else None)
        return VoiceResult(intent, parameters, "llm", _confidence(raw.get("confidence")))
