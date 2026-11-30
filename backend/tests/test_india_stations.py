"""All-India station lookup: any station in India resolves in live modes, never silently substituted."""

import pytest

from app.config import Settings
from app.container import build_india_catalogue
from app.providers.demo import DemoJourneyProvider
from app.stations.india_catalogue import IndiaStationCatalogue
from app.stations.resolver import StationResolver


@pytest.fixture(scope="module")
def india() -> IndiaStationCatalogue:
    return IndiaStationCatalogue()


@pytest.fixture(scope="module")
def resolver(india) -> StationResolver:
    return StationResolver(DemoJourneyProvider(), india)


def test_catalogue_covers_india(india):
    assert len(india) > 8000
    assert india.station("NDLS").name == "New Delhi"
    assert india.station("agc").name == "Agra Cantt"


@pytest.mark.parametrize(("query", "code"), [
    ("Varanasi", "BSB"), ("Jaipur", "JP"), ("Patna", "PNBE"), ("Gorakhpur", "GKP"), ("Jammu Tawi", "JAT"),
    ("AGC", "AGC"), ("agra cantt", "AGC"), ("Kanpur Central", "CNB"), ("Varanasi Junction", "BSB"),
])
def test_unique_names_and_codes_resolve(resolver, query, code):
    res = resolver.resolve(query)
    assert res.status == "resolved", query
    assert res.place.station_codes == [code]


def test_shared_town_name_asks_busiest_first(resolver):
    res = resolver.resolve("Agra")
    assert res.status == "ambiguous"
    assert [c.id for c in res.candidates][:2] == ["AGC", "AF"]
    assert all(c.kind == "station" for c in res.candidates)


def test_spelling_slip_is_offered_not_substituted(resolver):
    res = resolver.resolve("Lucknoww")
    assert res.status == "ambiguous"
    assert "LKO" in [c.id for c in res.candidates]


def test_unknown_is_not_found(resolver):
    assert resolver.resolve("Xyzzy town").status == "not_found"


def test_curated_names_still_win(resolver):
    # The curated catalogue (aliases, city groups) is asked first: "Chennai" is still the city of MAS + MS.
    res = resolver.resolve("Chennai")
    assert res.status == "resolved" and res.place.kind == "city"


def test_candidate_ids_round_trip(resolver):
    # A candidate chosen by number is resolved again by its id (station code).
    assert resolver.place_by_id("AGC").label == "Agra Cantt (AGC)"
    assert resolver.resolve("AF").place.station_codes == ["AF"]


def test_only_live_modes_use_it():
    on = Settings(ALL_INDIA_STATIONS=True)
    assert build_india_catalogue(on, {"active": "ntes"}) is not None
    assert build_india_catalogue(on, {"active": "railradar"}) is not None
    assert build_india_catalogue(on, {"active": "demo"}) is None
    assert build_india_catalogue(Settings(ALL_INDIA_STATIONS=False), {"active": "ntes"}) is None
    assert StationResolver(DemoJourneyProvider()).all_india is False


def test_missing_file_falls_back_to_curated(tmp_path):
    india = IndiaStationCatalogue(geojson=tmp_path / "missing.json", delays=None)
    assert len(india) == 0
    resolver = StationResolver(DemoJourneyProvider(), india)
    assert resolver.resolve("Varanasi").status == "not_found"
    assert resolver.resolve("Madurai").status == "resolved"


def test_schema_field_names_are_not_shown_as_unsupported_requests():
    from app.harness.planner import _real_requests

    assert _real_requests(["journey_date", "date_anchor", "passenger_count", "deadline_strict"]) == []
    assert _real_requests(["book the ticket", "seat selection"]) == ["book the ticket", "seat selection"]
