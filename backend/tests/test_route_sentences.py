"""Rule-based fallback (used when the AI is unavailable): route sentences in any case, multi-word station names."""

import pytest

from app.harness.planner import _real_requests
from app.intent.rules import RuleBasedExtractor
from app.providers.ntes import NtesJourneyProvider
from app.stations.india_catalogue import IndiaStationCatalogue
from app.stations.resolver import StationResolver


@pytest.fixture(scope="module")
def rules() -> RuleBasedExtractor:
    provider = NtesJourneyProvider.__new__(NtesJourneyProvider)  # catalogue only; no client, no network
    from app.providers.railradar import load_catalogue
    provider._cities, provider._stations = load_catalogue()
    return RuleBasedExtractor(StationResolver(provider, IndiaStationCatalogue()))


@pytest.mark.parametrize(("text", "origin", "dest"), [
    ("Varanasi to New Delhi tomorrow, 1 passenger", "varanasi", "new delhi"),
    ("Agra Cantt to Jaipur on 5th December, 2 passengers", "agra cantt", "jaipur"),
    ("i want to go from lucknow to kanpur tomorrow 1 passenger", "lucknow", "kanpur"),
    ("going to new delhi from varanasi", "varanasi", "new delhi"),
    ("from coimbatore to chennai", "coimbatore", "chennai"),
])
def test_route_sentences(rules, text, origin, dest):
    u = rules.extract(text)
    assert (u.origin_text or "").lower() == origin
    assert (u.destination_text or "").lower() == dest


@pytest.mark.parametrize("text", ["tell me how to get a ticket", "I want to go now", "what to do if my train is late"])
def test_ordinary_words_are_not_places(rules, text):
    u = rules.extract(text)
    assert u.origin_text is None and u.destination_text is None


def test_details_are_never_reported_as_unsupported():
    assert _real_requests(["1 passenger", "tomorrow morning", "journey_date"]) == []
    assert _real_requests(["book 2 tickets", "choose a window seat"]) == ["book 2 tickets", "choose a window seat"]
