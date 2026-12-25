"""Geocode events: NER over every text of an event, then one location per event."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Protocol

from .gazetteer import Gazetteer
from .resolve import Entity, GeoResult, from_hint, landmark_mentions, mentions_for, resolve


class NerLike(Protocol):
    model_id: str

    def extract(self, texts: list[str], batch_size: int = ...) -> list[list[Entity]]: ...


@dataclass(frozen=True)
class GeoEvent:
    texts: list[tuple[str, float]]  # (text, weight)
    sources: list[str]  # ISO alpha-2 of the reporting outlets
    hint: tuple[str | None, str | None] | None = None  # (place, country) in words


class GeoService:
    def __init__(self, ner: NerLike, gaz: Gazetteer) -> None:
        self.ner = ner
        self.gaz = gaz

    def geocode(self, events: list[GeoEvent]) -> list[dict]:
        """One result dict per event. NER only reads the events whose hint does not settle it."""
        hinted = [from_hint(self.gaz, *e.hint) if e.hint else None for e in events]
        flat = [t for e, h in zip(events, hinted, strict=True) if not h for t, _w in e.texts]
        ents = self.ner.extract(flat) if flat else []
        out, i = [], 0
        for e, h in zip(events, hinted, strict=True):
            if h:
                out.append(asdict(h))
                continue
            texts, sources = e.texts, e.sources
            pairs = [(e, w) for (_, w), found in zip(texts, ents[i : i + len(texts)], strict=True) for e in found]
            i += len(texts)
            ner_mentions = mentions_for(self.gaz, pairs)
            # Text-searched landmarks only where NER did not already find that landmark.
            found = {m.key for m in ner_mentions}
            extra = [m for m in landmark_mentions(self.gaz, texts) if m.key not in found]
            r: GeoResult = resolve(self.gaz, ner_mentions + extra, sources)
            out.append(asdict(r))
        return out
