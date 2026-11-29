"""Voice command contract: request/response models and the server-side allowlist of intents.

The LLM only classifies an utterance. Whatever it returns is validated here: an intent outside `ALLOWED_INTENTS`,
or parameters that do not fit that intent's model (unknown keys, wrong types, out-of-range values), become UNKNOWN."""

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, ValidationError, field_validator, model_validator

from app.domain.enums import Language

SCREENS = ("home", "plan", "options", "trips", "alerts", "goal", "ticketing", "tour", "navigation", "profile",
           "help", "confirmation", "details")
CRITERIA = ("cheapest", "fastest", "earliest", "latest")
FACILITIES = ("toilet", "waiting_room", "exit", "ticket_counter", "information_desk", "shop")
CAMERA_ACTIONS = ("left", "right", "forward", "back", "zoom_in", "zoom_out", "reset", "look_around")
PLATFORM = re.compile(r"^\d{1,2}[A-Za-z]?$")
TRAIN_NUMBER = re.compile(r"^\d{3,6}$")
MAX_INDEX = 99


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class VoiceContext(_Strict):
    screen: str | None = Field(default=None, max_length=40)
    has_confirmed_journey: StrictBool = False
    navigation_active: StrictBool = False
    has_options: StrictBool = False


class VoiceRequest(_Strict):
    text: str = Field(min_length=1, max_length=500)
    language: Language
    context: VoiceContext


class VoiceResponse(BaseModel):
    intent: str
    parameters: dict[str, Any]
    source: Literal["llm", "rules"]
    confidence: float = Field(ge=0.0, le=1.0)


class NoParams(_Strict):
    pass


class OpenScreenParams(_Strict):
    screen: Literal[SCREENS]  # type: ignore[valid-type]


class SelectOptionParams(_Strict):
    index: StrictInt | None = Field(default=None, ge=1, le=MAX_INDEX)
    criterion: Literal[CRITERIA] | None = None  # type: ignore[valid-type]

    @model_validator(mode="after")
    def _exactly_one(self) -> "SelectOptionParams":
        if (self.index is None) == (self.criterion is None):
            raise ValueError("give an index or a criterion, not both or neither")
        return self


class ShowDeparturesParams(_Strict):
    station: str | None = Field(default=None, min_length=1, max_length=80)


class CheckDelayParams(_Strict):
    train_number: str | None = None
    use_confirmed_journey: StrictBool = False

    @field_validator("train_number")
    @classmethod
    def _digits(cls, value: str | None) -> str | None:
        if value is not None and not TRAIN_NUMBER.match(value):
            raise ValueError("train_number must be 3-6 digits")
        return value


class NavigateToParams(_Strict):
    destination: str = Field(min_length=1, max_length=30)

    @field_validator("destination")
    @classmethod
    def _known(cls, value: str) -> str:
        key = value.strip().lower().replace(" ", "_")
        if key in FACILITIES or PLATFORM.match(key):
            return key
        raise ValueError("destination must be a platform number or a known facility")


class SetAccessibilityParams(_Strict):
    avoid_stairs: StrictBool = False
    wheelchair: StrictBool = False


class TourCameraParams(_Strict):
    action: Literal[CAMERA_ACTIONS]  # type: ignore[valid-type]


PARAMS: dict[str, type[_Strict]] = {
    "UNKNOWN": NoParams,
    "OPEN_SCREEN": OpenScreenParams,
    "GO_BACK": NoParams,
    "NEW_JOURNEY": NoParams,
    "PLAN_JOURNEY": NoParams,
    "SELECT_OPTION": SelectOptionParams,
    "CONFIRM_JOURNEY": NoParams,
    "DECLINE": NoParams,
    "GOAL_PLAN": NoParams,
    "SHOW_DEPARTURES": ShowDeparturesParams,
    "TRAIN_STATUS": NoParams,
    "CHECK_DELAY": CheckDelayParams,
    "NAVIGATE_TO": NavigateToParams,
    "NAV_NEXT": NoParams,
    "NAV_PREVIOUS": NoParams,
    "NAV_REPEAT": NoParams,
    "NAV_RESTART": NoParams,
    "NAV_STOP": NoParams,
    "SET_ACCESSIBILITY": SetAccessibilityParams,
    "TICKETING_QUESTION": NoParams,
    "TOUR_OPEN": NoParams,
    "TOUR_CAMERA": TourCameraParams,
    "TOUR_EXIT": NoParams,
}
ALLOWED_INTENTS = frozenset(PARAMS)


def validate_command(intent: Any, parameters: Any) -> tuple[str, dict[str, Any]]:
    """(intent, parameters) as the server will return them, or ("UNKNOWN", {}) when either is not allowed."""
    if not isinstance(intent, str) or intent not in ALLOWED_INTENTS or intent == "UNKNOWN":
        return "UNKNOWN", {}
    if parameters is None:
        parameters = {}
    if not isinstance(parameters, dict):
        return "UNKNOWN", {}
    cleaned = {k: v for k, v in parameters.items() if v is not None}  # an omitted value and null are the same
    try:
        model = PARAMS[intent].model_validate(cleaned)
    except ValidationError:
        return "UNKNOWN", {}
    return intent, model.model_dump(exclude_none=intent == "SELECT_OPTION")
