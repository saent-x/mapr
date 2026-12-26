"""Pick one location for an event from the place names found in its texts.

Each mention (a LOC entity, or a demonym tagged MISC) gets its best gazetteer candidate. Candidates
score on what they are (a country beats a same-named town; big cities beat small ones) plus
context: a candidate whose country is named elsewhere in the event, or is the reporting outlet's
country, wins ties ("Georgia" next to "Atlanta" is the US state). Countries then vote with the
weights of the texts they appear in, and the event is placed at the most specific mention
inside the winning country.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass

from .demonyms import ALIAS_KEYS, DEMONYMS
from .gazetteer import Gazetteer, Place
from .landmarks import LANDMARKS
from .text import is_cjk as _cjk
from .text import normalize, variants

SPECIFICITY = {"city": 3, "admin1": 2, "region": 2, "water": 1, "country": 1}
CONTEXT_BONUS = 2.0
NAME_BONUS = 1.0  # the mention is the place's own name, not one of its alternate names
SOURCE_BONUS = 0.3
SHORT_FOR = {"new york": "new york city"}  # the state's name too, but the city is meant
MIN_SCORE = 0.5  # NER confidence below this is mostly noise on headlines


@dataclass(frozen=True)
class Entity:
    text: str
    label: str  # LOC, MISC, ...
    score: float


@dataclass(frozen=True)
class Mention:
    key: str
    weight: float
    candidates: tuple[Place, ...]


@dataclass(frozen=True)
class GeoResult:
    place: str | None
    country: str | None
    lat: float | None
    lon: float | None
    precision: str | None  # city | admin1 | region | water | country | source
    confidence: float

    @classmethod
    def none(cls) -> GeoResult:
        return cls(None, None, None, None, None, 0.0)


def base_score(p: Place) -> float:
    if p.kind == "country":
        return 3.0
    if p.kind in ("region", "water"):
        return 1.0
    known = 0.25 * math.log10(p.population + 1) + 0.4 * math.log10(p.spellings + 1)
    if (
        p.kind == "admin1"
    ):  # loses to its own big city (New York), not to a small town of its name (California, Maryland)
        return max(1.2, known - 0.5)
    return known + (0.5 if p.capital else 0.0)


def own_name(p: Place, key: str) -> bool:
    """Whether the place itself is called this, and not only by one of its alternate names."""
    return normalize(p.name) in (key, SHORT_FOR.get(key))


def lookup(gaz: Gazetteer, key: str) -> list[Place]:
    """Candidates for a name. A country's name is never a namesake town abroad (China in Kagoshima, Lebanon
    in Pennsylvania); a namesake state stays in play (Georgia)."""
    found = gaz.lookup(key)
    ccs = {p.cc for p in found if p.kind == "country"}
    return [p for p in found if p.kind != "city" or p.cc in ccs] if ccs else found


def mentions_for(gaz: Gazetteer, entities: list[tuple[Entity, float]]) -> list[Mention]:
    out = []
    for e, weight in entities:
        if e.score < MIN_SCORE:
            continue
        key = normalize(e.text)
        if not key:
            continue
        cands: list[Place] = []
        if e.label in ("LOC", "ORG", "MISC"):
            lm = next((k for k in variants(key) if k in LANDMARKS), None)
            if lm:
                cands = landmark(gaz, lm)
        if not cands and e.label == "LOC":
            for k in variants(key):
                cands = lookup(gaz, k)
                if not cands and k in ALIAS_KEYS and (c := gaz.country(ALIAS_KEYS[k])):
                    cands = [c]
                if cands:
                    break
            if not cands and _cjk(key):
                # No spaces in CJK: the entity can run on past the name (台北市長 = "Taipei mayor").
                for n in range(len(key) - 1, 1, -1):
                    if cands := next((c for k in variants(key[:n]) if (c := lookup(gaz, k))), []):
                        break
        if not cands and key in DEMONYMS and (c := gaz.country(DEMONYMS[key])):
            cands = [c]
        if cands:
            out.append(Mention(key, weight * e.score, tuple(cands)))
    return out


def landmark_mentions(gaz: Gazetteer, texts: list[tuple[str, float]]) -> list[Mention]:
    """Landmarks found by plain text search, so they count even when NER misses or splits them."""
    out = []
    for text, weight in texts:
        hay = f" {normalize(text)} "
        for key in LANDMARKS:
            hit = key in hay if _cjk(key) else f" {key} " in hay
            if hit and (cands := landmark(gaz, key)):
                out.append(Mention(key, weight, tuple(cands)))
    return out


def landmark(gaz: Gazetteer, key: str) -> list[Place]:
    cc, city = LANDMARKS[key]
    found = [p for p in gaz.lookup(normalize(city)) if p.cc == cc and p.kind == "city"] if city else []
    if city and not found:  # the gazetteer spells it differently ("Washington, D.C."): the capital is meant
        found = [p for p in gaz.places if p.cc == cc and p.capital]
    if found:
        return [max(found, key=lambda p: p.population)]
    c = gaz.country(cc)
    return [c] if c else []


# Given as a country, these are places in one.
TERRITORIES = {normalize(k): "PS" for k in ("Gaza", "Gaza Strip", "West Bank", "Occupied West Bank", "East Jerusalem")}


def _country_code(gaz: Gazetteer, name: str | None) -> str | None:
    key = normalize(name or "")
    if key in TERRITORIES or key in ALIAS_KEYS:
        return TERRITORIES.get(key) or ALIAS_KEYS[key]
    return next((p.cc for k in variants(key) for p in lookup(gaz, k) if p.kind == "country"), None)


def _named(gaz: Gazetteer, key: str, cc: str | None, states: set[tuple[str, str]]) -> list[Place]:
    """Places this name can mean, given the country and perhaps the state it is in."""
    if key in LANDMARKS:
        return landmark(gaz, key)
    for k in variants(key):
        found = lookup(gaz, k)
        if cc:
            here, minor = [p for p in found if p.cc == cc], gaz.minor(k, cc)
            abroad = [p for p in found if p.kind in ("country", "water") or not p.cc]  # Hong Kong in China
            if not abroad and [p.kind for p in found] == ["region"]:  # Golan Heights in Syria
                abroad = found
            found = [p for p in here + minor if (p.cc, p.admin1) in states] or here or minor or abroad
        else:  # only names that need no country
            found = [p for p in found + gaz.minor(k, "") if p.kind in ("country", "water") or not p.cc]
        if found:
            return found
    return gaz.close(key, cc) if cc else []


def from_hint(gaz: Gazetteer, place: str | None, country: str | None) -> GeoResult | None:
    """The point for a place given in words by something that has read the reports: "Carrefour", "Haiti"."""
    cc = _country_code(gaz, country)
    parts = [place, *place.split(",")] if place else []
    # "Charleston, West Virginia": the state decides which one.
    states = {(p.cc, p.admin1) for x in parts[2:] for p in lookup(gaz, normalize(x)) if p.kind == "admin1"}
    if normalize(country or "") in TERRITORIES:
        parts.append(country)
    for part in parts:
        key = normalize(part)
        cands = _named(gaz, key, TERRITORIES.get(key, cc), states)
        if cands:
            p = max(cands, key=lambda p: base_score(p) + (NAME_BONUS if own_name(p, key) else 0))
            # The gazetteer has the official or local name (Janin, Al Hudaydah); the writer knows the usual one.
            name = p.name if p.kind == "country" else part.strip()
            return GeoResult(name, p.cc or cc, p.lat, p.lon, p.kind, 0.9)
    c = gaz.country(cc) if cc else None
    return GeoResult(c.name, c.cc, c.lat, c.lon, "country", 0.9) if c else None


def _pick(m: Mention, context: set[str], sources: set[str]) -> Place:
    def score(p: Place) -> float:
        s = base_score(p)
        if own_name(p, m.key):
            s += NAME_BONUS
        if p.cc and p.cc in context:
            s += CONTEXT_BONUS
        if p.cc and p.cc in sources:
            s += SOURCE_BONUS
        return s

    return max(m.candidates, key=score)


def resolve(gaz: Gazetteer, mentions: list[Mention], source_countries: list[str]) -> GeoResult:
    sources = {c for c in source_countries if c}
    if not mentions:
        # Nothing named: an outlet that only covers one country is still a usable clue.
        if len(sources) == 1 and (c := gaz.country(next(iter(sources)))):
            return GeoResult(None, c.cc, c.lat, c.lon, "source", 0.3)
        return GeoResult.none()

    # Countries the event names outright (and unambiguous mentions), used as context for the rest.
    named: dict[str, set[str]] = defaultdict(set)
    for m in mentions:
        ccs = {p.cc for p in m.candidates if p.cc}
        for p in m.candidates:
            if p.kind == "country" or len(ccs) == 1:
                named[m.key].add(p.cc)

    chosen: list[tuple[Mention, Place]] = []
    for m in mentions:
        context = {cc for k, ccs in named.items() if k != m.key for cc in ccs}
        chosen.append((m, _pick(m, context, sources)))

    votes: dict[str, float] = defaultdict(float)
    for m, p in chosen:
        if p.cc:
            votes[p.cc] += m.weight
    total = sum(m.weight for m, _ in chosen)
    if votes:
        cc = max(votes, key=lambda c: (votes[c], c in sources))
        conf = votes[cc] / total
        inside = [(m, p) for m, p in chosen if p.cc == cc]
    else:  # only seas and straits
        cc, conf, inside = None, 1.0, chosen

    weight_of: dict[int, float] = defaultdict(float)
    by_id: dict[int, Place] = {}
    for m, p in inside:
        weight_of[id(p)] += m.weight
        by_id[id(p)] = p
    best = by_id[max(by_id, key=lambda i: (SPECIFICITY[by_id[i].kind], weight_of[i], by_id[i].population))]
    country = gaz.country(cc) if cc else None
    if best.kind == "country" and country:
        best = country
    return GeoResult(best.name, cc, best.lat, best.lon, best.kind, round(conf, 3))
