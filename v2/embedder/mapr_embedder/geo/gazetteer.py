"""In-memory GeoNames gazetteer: normalised name -> candidate places.

File format (gzip TSV, written by build.py), one place per line:
  kind  cc  admin1  lat  lon  population  capital  name  key|key|...  spellings
kind is one of country, admin1, city, region, water. cc is ISO 3166-1 alpha-2 ("" for seas).
spellings counts the names GeoNames lists for it in all languages: a measure of how known it is.
"""

from __future__ import annotations

import difflib
import gzip
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

KINDS = ("country", "admin1", "city", "region", "water")


@dataclass(frozen=True, slots=True)
class Place:
    kind: str
    cc: str
    admin1: str
    lat: float
    lon: float
    population: int
    capital: bool
    name: str
    spellings: int = 0


@dataclass
class Gazetteer:
    places: list[Place] = field(default_factory=list)
    index: dict[str, list[int]] = field(default_factory=dict)
    # Names of small towns and districts, and lesser spellings of the rest. They mean too many other
    # things to be read out of a text; they answer only when the country is known.
    minor_index: dict[str, list[int]] = field(default_factory=dict)
    countries: dict[str, Place] = field(default_factory=dict)
    keys_in: dict[str, list[str]] = field(default_factory=dict)

    def add(self, p: Place, keys: Iterable[str], minor_keys: Iterable[str] = ()) -> None:
        i = len(self.places)
        self.places.append(p)
        for k in dict.fromkeys(minor_keys):
            if k:
                self.minor_index.setdefault(k, []).append(i)
        for k in dict.fromkeys(keys):
            if k:
                self.index.setdefault(k, []).append(i)
                if p.kind in ("city", "admin1", "region"):
                    self.keys_in.setdefault(p.cc, []).append(k)
        if (
            p.kind == "country"
            and p.cc
            and (p.cc not in self.countries or p.population > self.countries[p.cc].population)
        ):
            self.countries[p.cc] = p

    def lookup(self, key: str) -> list[Place]:
        return [self.places[i] for i in self.index.get(key, ())]

    def minor(self, key: str, cc: str) -> list[Place]:
        """What this name can also mean inside one country, or across its borders (the Himalayas)."""
        return [p for i in self.minor_index.get(key, ()) if (p := self.places[i]).cc in (cc, "")]

    def close(self, key: str, cc: str) -> list[Place]:
        """Places in one country whose name is spelled almost like this (Hodeidah for Hodeida)."""
        near = difflib.get_close_matches(key, self.keys_in.get(cc, ()), n=1, cutoff=0.87) if len(key) > 4 else []
        return [p for p in self.lookup(near[0]) if p.cc == cc] if near else []

    def country(self, cc: str) -> Place | None:
        return self.countries.get(cc)

    def __len__(self) -> int:
        return len(self.places)

    @classmethod
    def load(cls, path: str | Path) -> Gazetteer:
        g = cls()
        with gzip.open(path, "rt", encoding="utf-8") as f:
            for line in f:
                parts = line.rstrip("\n").split("\t")
                if len(parts) != 11 or parts[0] not in KINDS:
                    continue
                kind, cc, admin1, lat, lon, pop, cap, name, spellings, keys, minor_keys = parts
                place = Place(kind, cc, admin1, float(lat), float(lon), int(pop), cap == "1", name, int(spellings))
                g.add(place, keys.split("|"), minor_keys.split("|"))
        return g


def write(path: str | Path, rows: Iterable[tuple[Place, Iterable[str], Iterable[str]]]) -> int:
    def join(keys: Iterable[str]) -> str:
        return "|".join(k for k in dict.fromkeys(keys) if k and "|" not in k and "\t" not in k)

    n = 0
    with gzip.open(path, "wt", encoding="utf-8") as f:
        for p, keys, minor_keys in rows:
            f.write(
                f"{p.kind}\t{p.cc}\t{p.admin1}\t{p.lat:.5f}\t{p.lon:.5f}\t{p.population}\t{int(p.capital)}\t{p.name}\t{p.spellings}\t{join(keys)}\t{join(minor_keys)}\n"
            )
            n += 1
    return n
