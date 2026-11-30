"""All-India station lookup (about 9,000 stations) behind the curated resolver.

The curated catalogue (aliases, Tamil names, city groups) is still consulted first; this index is only asked when a
name is not found there, so existing behaviour is unchanged. Rules match the resolver's: an exact station code, an
exact station name or a unique base name ("Varanasi" -> VARANASI JN) resolves; anything else ("Agra" -> Agra Cantt,
Agra City, Agra Fort) is returned as candidates for the passenger to choose, busiest stations first. Nothing is ever
silently substituted.

Source: backend/data/stations_catalogue.json (GeoJSON: code, name, state). Station busyness comes from the number of
trains per station in backend/data/ml/train_delays.csv. Both are loaded lazily, once per process.
"""

from __future__ import annotations

import csv
import difflib
import json
import logging
import re
from collections import Counter
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

from app.domain.journey import Place

log = logging.getLogger("railsaathi.stations")

DATA = Path(__file__).resolve().parents[2] / "data"
GEOJSON = DATA / "stations_catalogue.json"
DELAYS = DATA / "ml" / "train_delays.csv"

MAX_CANDIDATES = 5
# Words dropped to find a station's base (town) name; mirrors the resolver's noise words.
_NOISE = re.compile(r"\b(railway|station|junction|jn|rly)\b")
_SUFFIX = {"cantt", "cant", "central", "city", "town", "terminus", "terminal", "halt", "ph"}
_CODE = re.compile(r"^[A-Z][A-Z0-9]{0,6}$")


def norm(text: str) -> str:
    cleaned = _NOISE.sub(" ", text.lower())
    cleaned = re.sub(r"[^\w\s]", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def _base(name_key: str) -> str:
    words = name_key.split()
    while len(words) > 1 and words[-1] in _SUFFIX:
        words.pop()
    return " ".join(words)


def _title(name: str) -> str:
    if name != name.upper():
        return name.strip()
    return " ".join(w.capitalize() for w in name.split())


@dataclass(frozen=True)
class IndiaStation:
    code: str
    name: str
    state: str | None

    def place(self) -> Place:
        return Place(id=self.code, label=f"{self.name} ({self.code})", kind="station", station_codes=[self.code])


class IndiaStationCatalogue:
    """Lookup over every station in the all-India GeoJSON. Thread-safe after the first (lazy) load."""

    def __init__(self, geojson: Path = GEOJSON, delays: Path | None = DELAYS) -> None:
        self._geojson = geojson
        self._delays = delays

    @cached_property
    def _index(self) -> tuple[dict[str, IndiaStation], dict[str, list[str]], dict[str, list[str]], Counter]:
        stations: dict[str, IndiaStation] = {}
        try:
            features = json.loads(self._geojson.read_text(encoding="utf-8-sig")).get("features", [])
        except (OSError, ValueError) as exc:
            log.warning("All-India station list unavailable (%s); only curated stations resolve", type(exc).__name__)
            features = []
        for feature in features:
            props = feature.get("properties") or {}
            code = str(props.get("code") or "").strip().upper()
            name = str(props.get("name") or "").strip()
            if not name or not _CODE.match(code) or code.startswith("XX"):
                continue
            stations.setdefault(code, IndiaStation(code, _title(name), (props.get("state") or None)))
        by_name: dict[str, list[str]] = {}
        by_base: dict[str, list[str]] = {}
        for code, st in stations.items():
            key = norm(st.name)
            if not key:
                continue
            by_name.setdefault(key, []).append(code)
            by_base.setdefault(_base(key), []).append(code)
        trains = Counter()
        if self._delays is not None:
            try:
                with self._delays.open(encoding="utf-8") as fh:
                    for row in csv.reader(fh):
                        if row:
                            trains[row[0].strip().upper()] += 1
            except OSError:
                pass
        log.info("All-India station index ready: %d stations", len(stations))
        return stations, by_name, by_base, trains

    def __len__(self) -> int:
        return len(self._index[0])

    def station(self, code: str) -> IndiaStation | None:
        return self._index[0].get(code.strip().upper())

    def place(self, code: str) -> Place | None:
        st = self.station(code)
        return st.place() if st else None

    def _ranked(self, codes: list[str] | set[str]) -> list[Place]:
        stations, *_, trains = self._index
        ordered = sorted(set(codes), key=lambda c: (-trains.get(c, 0), stations[c].name))
        return [stations[c].place() for c in ordered[:MAX_CANDIDATES]]

    def lookup(self, query: str) -> tuple[str, list[Place]]:
        """("resolved", [place]) | ("ambiguous", candidates) | ("not_found", [])."""
        stations, by_name, by_base, _ = self._index
        raw = query.strip()
        if raw.isupper() and raw in stations:  # an explicit code: "AGC", "NDLS"
            return "resolved", [stations[raw].place()]
        q = norm(raw)
        if not q:
            return "not_found", []
        if q.upper() in stations and " " not in q and q not in by_name and _base(q) not in by_base:
            return "resolved", [stations[q.upper()].place()]  # a code typed in lower case ("agc"), when not a name
        exact = by_name.get(q, [])
        if len(exact) == 1:
            return "resolved", [stations[exact[0]].place()]
        base = by_base.get(_base(q), [])
        if len(base) == 1 and not exact:
            return "resolved", [stations[base[0]].place()]
        found = {*exact, *base}
        if len(q) >= 3:  # word-prefix matches: "agra" -> "agra fort"
            prefix = f"{q} "
            found.update(c for key, codes in by_name.items() if key.startswith(prefix) for c in codes)
        if not found and len(q) >= 4:  # spelling slips: "lucknoww", "varnasi"
            for key in difflib.get_close_matches(q, list(by_base), n=MAX_CANDIDATES, cutoff=0.82):
                found.update(by_base[key])
        if found:
            return "ambiguous", self._ranked(found)
        return "not_found", []
