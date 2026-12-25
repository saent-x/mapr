import gzip

import pytest
from fastapi.testclient import TestClient

from mapr_embedder.geo.build import country_names, parse
from mapr_embedder.geo.gazetteer import Gazetteer, write
from mapr_embedder.geo.resolve import Entity, from_hint, mentions_for, resolve
from mapr_embedder.geo.service import GeoEvent, GeoService
from mapr_embedder.geo.text import normalize, variants
from mapr_embedder.server import create_app
from tests.test_server import FakeEncoder, settings

# geonameid name asciiname alternatenames lat lon fclass fcode cc cc2 admin1 admin2 admin3 admin4 pop elev dem tz date
ROWS = [
    ("690791", "Ukraine", "Ukraine", "Ukraina,Украина,Україна,UKR", 49, 32, "A", "PCLI", "UA", "", "00", 41000000),
    ("706483", "Kharkiv", "Kharkiv", "Kharkov,Харків,Харьков", 49.98, 36.25, "P", "PPLA", "UA", "", "07", 1430000),
    ("703448", "Kyiv", "Kyiv", "Kiev,Kyjiw,Київ", 50.45, 30.52, "P", "PPLC", "UA", "", "12", 2900000),
    (
        "709716",
        "Donetsk Oblast",
        "Donetsk Oblast",
        "Donetsk,Donetska oblast,Донецкая область",
        48,
        37.8,
        "A",
        "ADM1",
        "UA",
        "",
        "05",
        4100000,
    ),
    ("614540", "Georgia", "Georgia", "Sakartvelo,Géorgie,Georgien", 42, 43.5, "A", "PCLI", "GE", "", "00", 3700000),
    (
        "4197000",
        "Georgia",
        "Georgia",
        "GA,Géorgie (État),Georgia State",
        32.75,
        -83.5,
        "A",
        "ADM1",
        "US",
        "",
        "GA",
        10500000,
    ),
    ("4180439", "Atlanta", "Atlanta", "Atlanta GA,Atlante,Атланта", 33.75, -84.39, "P", "PPLA", "US", "", "GA", 498000),
    (
        "5332921",
        "California",
        "California",
        "CA,Californie,Kalifornien",
        37.25,
        -119.75,
        "A",
        "ADM1",
        "US",
        "",
        "CA",
        39431263,
    ),
    (
        "4350049",
        "California",
        "California",
        "Kaliforniya,Kalifornija,Калифорния,Каліфорнія,加利福尼亚",
        38.3,
        -76.51,
        "P",
        "PPL",
        "US",
        "",
        "MD",
        11857,
    ),
    ("5128638", "New York", "New York", "NY,New York State", 43, -75.5, "A", "ADM1", "US", "", "NY", 19867248),
    (
        "5128581",
        "New York City",
        "New York City",
        "New York,NYC,Nueva York",
        40.71,
        -74.01,
        "P",
        "PPL",
        "US",
        "",
        "NY",
        8804190,
    ),
    (
        "6252001",
        "United States",
        "United States",
        "USA,United States of America,Amerika",
        39.76,
        -98.5,
        "A",
        "PCLI",
        "US",
        "",
        "00",
        327000000,
    ),
    ("2988507", "Paris", "Paris", "Parigi,Parijs,Париж", 48.85, 2.35, "P", "PPLC", "FR", "", "11", 2138000),
    ("4717560", "Paris", "Paris", "", 33.66, -95.55, "P", "PPLA2", "US", "", "TX", 24700),
    ("3017382", "France", "France", "Frankreich,Francia,Франция", 46, 2, "A", "PCLI", "FR", "", "00", 66000000),
    ("294640", "Israel", "Israel", "Israël,Isreal,Израиль", 31.5, 34.75, "A", "PCLI", "IL", "", "00", 8800000),
    ("350155", "Red Sea", "Red Sea", "Mer Rouge,Rotes Meer,Mar Rojo", 20, 38, "H", "SEA", "", "", "", 0),
    (
        "1733037",
        "Selangor",
        "Selangor",
        "Negeri Selangor,Selangor Darul Ehsan",
        3.33,
        101.5,
        "A",
        "ADM1",
        "MY",
        "",
        "12",
        5400000,
    ),
    (
        "1732905",
        "Kuala Selangor",
        "Kuala Selangor",
        "Selangor,Kuala Selangor Town",
        3.34,
        101.25,
        "P",
        "PPLA2",
        "MY",
        "",
        "12",
        60000,
    ),
    ("1668341", "Taipei", "Taipei", "Taipei City,臺北市", 25.05, 121.53, "P", "PPLC", "TW", "", "03", 7871900),
    ("1675151", "Hsinchu", "Hsinchu", "新竹市,新竹", 24.8, 120.97, "P", "PPLA", "TW", "", "04", 404109),
    (
        "4140963",
        "Washington, D.C.",
        "Washington, D.C.",
        "Washington,Vashington",
        38.9,
        -77.04,
        "P",
        "PPLC",
        "US",
        "",
        "DC",
        689545,
    ),
    (
        "3530597",
        "Casa Blanca",
        "Casa Blanca",
        "البيت الأبيض,White House MX",
        20.0,
        -100.0,
        "P",
        "PPL",
        "MX",
        "",
        "11",
        9000,
    ),
    ("524901", "Moscow", "Moscow", "Moskva,Москва", 55.75, 37.62, "P", "PPLC", "RU", "", "48", 10381222),
    ("1668284", "Taiwan", "Taiwan", "台灣,臺灣,中華民國", 24, 121, "A", "PCLI", "TW", "", "00", 23500000),
    ("1850147", "Tokyo", "Tokyo", "東京,东京", 35.69, 139.69, "P", "PPLC", "JP", "", "40", 8336599),
    ("123", "Tinyville", "Tinyville", "Tiny Town", 10, 10, "P", "PPL", "FR", "", "11", 300),
    ("1814991", "China", "China", "Chine,Kina,中国", 35, 105, "A", "PCLI", "CN", "", "00", 1400000000),
    ("1864750", "China", "China", "知名町", 27.33, 128.57, "P", "PPL", "JP", "", "24", 5976),
    ("1861060", "Japan", "Japan", "Japon,日本", 35.69, 139.75, "A", "PCLI", "JP", "", "00", 126000000),
    ("6254930", "Palestine", "Palestine", "Palestina", 31.92, 35.2, "A", "PCLD", "PS", "", "00", 4500000),
    (
        "281129",
        "Gaza Strip",
        "Gaza Strip",
        "Franja de Gaza,Gazastreifen",
        31.42,
        34.33,
        "A",
        "ADM1",
        "PS",
        "",
        "GZ",
        2047969,
    ),
    ("281133", "Gaza", "Gaza", "Gazze,غزة", 31.5, 34.47, "P", "PPLA", "PS", "", "GZ", 410000),
    ("285066", "West Bank", "West Bank", "Cisjordania", 31.67, 35.25, "A", "ADM1", "PS", "", "WE", 2949246),
    ("798544", "Poland", "Poland", "Polen,Pole,Polska", 52, 20, "A", "PCLI", "PL", "", "00", 36000000),
    ("5180225", "Bethlehem", "Bethlehem", "Betlehem PA", 40.63, -75.37, "P", "PPL", "US", "", "PA", 74892),
    ("284315", "Bethlehem", "Bethlehem", "Belén,Betlemme", 31.7, 35.2, "P", "PPLA2", "PS", "", "WE", 29019),
    ("124", "Smalltown", "Smalltown", "Petite Ville,Kleinstadt", 11, 11, "P", "PPL", "FR", "", "11", 8000),
    ("3903320", "Bolivia", "Bolivia", "", -17, -65, "A", "PCLI", "BO", "", "00", 11353142),
    ("3903464", "Sorata", "Sorata", "Surat'a", -15.77, -68.65, "P", "PPL", "BO", "", "04", 2190),
    ("281102", "An Nuşayrāt", "An Nusayrat", "Nuseirat,Nusayrat", 31.45, 34.39, "P", "PPL", "PS", "", "GZ", 36123),
    ("4331987", "Louisiana", "Louisiana", "", 31, -92, "A", "ADM1", "US", "", "LA", 4515939),
    ("4329283", "Jefferson Parish", "Jefferson Parish", "", 29.68, -90.1, "A", "ADM2", "US", "", "LA", 432552),
    ("4392388", "Jefferson City", "Jefferson City", "Jefferson", 38.58, -92.17, "P", "PPLA", "US", "", "MO", 42595),
]


def dump_lines(rows=ROWS):
    for gid, name, ascii_, alts, lat, lon, fc, code, cc, cc2, a1, pop in rows:
        yield (
            "\t".join(
                [
                    gid,
                    name,
                    ascii_,
                    alts,
                    str(lat),
                    str(lon),
                    fc,
                    code,
                    cc,
                    cc2,
                    a1,
                    "",
                    "",
                    "",
                    str(pop),
                    "",
                    "",
                    "",
                    "",
                ]
            )
            + "\n"
        )


@pytest.fixture(scope="module")
def gaz(tmp_path_factory):
    path = tmp_path_factory.mktemp("geo") / "gaz.tsv.gz"
    write(path, parse(dump_lines(), {"UA": "Ukraine", "US": "United States"}))
    return Gazetteer.load(path)


def test_normalize_and_variants():
    assert normalize("Côte d'Ivoire") == "cote divoire"
    assert normalize("Ukraine's") == "ukraine"
    assert normalize("  São   Paulo ") == "sao paulo"
    assert normalize("Київ") == "киів"
    assert variants("eastern ukraine") == ["eastern ukraine", "ukraine"]
    assert variants("donetsk region") == ["donetsk region", "donetsk"]
    assert variants("south africa")[0] == "south africa"


def test_build_filters_and_keys(gaz):
    names = {p.name for p in gaz.places}
    assert "Tinyville" not in names  # under 5,000 people and not a seat
    assert "Smalltown" in names
    assert gaz.lookup("kleinstadt") == []  # small towns: own name only
    assert gaz.lookup("kiev")[0].name == "Kyiv"
    assert gaz.lookup("ukr") == []  # codes are not names
    assert gaz.country("UA").lat == 49
    assert {p.cc for p in gaz.lookup("us")} == {"US"}  # alias added to the country
    assert gaz.lookup("red sea")[0].kind == "water" and gaz.lookup("red sea")[0].cc == ""


def test_country_names_reader(tmp_path):
    f = tmp_path / "countryInfo.txt"
    f.write_text("#ISO\tISO3\tnum\tfips\tCountry\n" + "TR\tTUR\t792\tTU\tTurkey\n", encoding="utf-8")
    assert country_names(f) == {"TR": "Turkey"}


def go(gaz, ents, sources=()):
    return resolve(gaz, mentions_for(gaz, [(Entity(t, lab, 0.99), w) for t, lab, w in ents]), list(sources))


def test_city_inside_named_country(gaz):
    r = go(gaz, [("Ukraine", "LOC", 3), ("Kharkiv", "LOC", 1)])
    assert (r.place, r.country, r.precision) == ("Kharkiv", "UA", "city")
    assert (r.lat, r.lon) == (49.98, 36.25)


def test_country_beats_a_namesake_town_abroad(gaz):
    r = go(gaz, [("Japan", "LOC", 3), ("China", "LOC", 3)], sources=["JP"])
    assert {p.cc for m in mentions_for(gaz, [(Entity("China", "LOC", 0.99), 3)]) for p in m.candidates} == {"CN"}
    assert r.precision == "country"


def test_gaza_and_west_bank_are_two_places(gaz):
    assert go(gaz, [("Gaza", "LOC", 3)]).lat == pytest.approx(31.5, abs=0.1)
    assert go(gaz, [("Gaza Strip", "LOC", 3)]).lat == pytest.approx(31.42, abs=0.1)
    assert go(gaz, [("West Bank", "LOC", 3)]).place == "West Bank"


def test_names_that_mislead(gaz):
    assert go(gaz, [("North Pole", "LOC", 3)]).country is None  # not Poland
    assert go(gaz, [("Bethlehem", "LOC", 3)]).country == "PS"


def test_hint_places_the_event_without_ner(gaz):
    assert (from_hint(gaz, "Kharkiv", "Ukraine").place, from_hint(gaz, "Kharkiv", "Ukraine").precision) == (
        "Kharkiv",
        "city",
    )
    assert from_hint(gaz, "Atlanta, Georgia", "United States").place == "Atlanta"
    assert from_hint(gaz, "Paris", "USA").country == "US"  # the country decides between namesakes
    assert from_hint(gaz, "Some village", "Ukraine").precision == "country"
    assert from_hint(gaz, "Red Sea", None).precision == "water"
    assert from_hint(gaz, "Kharkhiv", "Ukraine").lat == from_hint(gaz, "Kharkiv", "Ukraine").lat  # close enough
    assert from_hint(gaz, None, "Gaza Strip").place == "Gaza Strip"
    assert from_hint(gaz, "Gaza Strip", "Israel").country == "PS"
    assert from_hint(gaz, "Taiwan", "China").country == "TW"  # a place with a country code of its own
    assert from_hint(gaz, None, "France").lat == 46
    assert from_hint(gaz, "Paris", None) is None  # not enough to go on: read the texts
    assert from_hint(gaz, None, None) is None

    ner = FakeNer({"Paris talks": [("Paris", "LOC")]})
    out = GeoService(ner, gaz).geocode(
        [GeoEvent([("Missiles", 3.0)], [], ("Kharkiv", "Ukraine")), GeoEvent([("Paris talks", 3.0)], [], (None, None))]
    )
    assert [r["place"] for r in out] == ["Kharkiv", "Paris"]
    assert ner.calls == [["Paris talks"]]


def test_small_places_need_their_country(gaz):
    assert go(gaz, [("Sorata", "LOC", 3)]).country is None  # too many places share small towns' names
    assert (from_hint(gaz, "Sorata", "Bolivia").lat, from_hint(gaz, "Sorata", "Bolivia").precision) == (-15.77, "city")
    assert from_hint(gaz, "Nuseirat refugee camp", "Gaza").lat == 31.45
    parish = from_hint(gaz, "Jefferson Parish", "United States")
    assert (parish.lat, parish.precision) == (29.68, "region")
    assert from_hint(gaz, "Jefferson", "United States").lat == 38.58
    assert from_hint(gaz, "Jefferson, Louisiana", "United States").lat == 29.68  # the state decides
    assert from_hint(gaz, "Some street", "Gaza Strip").place == "Gaza Strip"


def test_country_only_uses_country_point(gaz):
    r = go(gaz, [("Ukraine's", "LOC", 3)])
    assert (r.place, r.country, r.precision, r.lat) == ("Ukraine", "UA", "country", 49)


def test_demonym(gaz):
    r = go(gaz, [("Israeli", "MISC", 3)])
    assert r.country == "IL"
    assert go(gaz, [("Ukrainians", "MISC", 1)]).country == "UA"


def test_ambiguous_name_follows_context(gaz):
    assert go(gaz, [("Georgia", "LOC", 3)]).country == "GE"
    r = go(gaz, [("Georgia", "LOC", 3), ("Atlanta", "LOC", 1)])
    assert (r.country, r.place) == ("US", "Atlanta")


def test_state_beats_its_small_namesakes_but_not_its_big_city(gaz):
    r = go(gaz, [("California", "LOC", 3)], sources=["US"])
    assert (r.precision, r.lat) == ("admin1", 37.25)
    assert from_hint(gaz, "California", "United States").lat == 37.25
    assert go(gaz, [("New York", "LOC", 3)]).place == "New York City"


def test_big_city_beats_namesake_even_from_local_outlet(gaz):
    assert go(gaz, [("Paris", "LOC", 3)], sources=["US"]).country == "FR"


def test_majority_country_wins(gaz):
    r = go(gaz, [("Kyiv", "LOC", 3), ("Paris", "LOC", 1), ("Kharkiv", "LOC", 1)])
    assert r.country == "UA" and r.place in ("Kyiv", "Kharkiv")
    assert r.confidence == pytest.approx(4 / 5, abs=0.01)


def test_own_name_beats_alternate_name(gaz):
    r = go(gaz, [("Selangor", "LOC", 3)])
    assert (r.place, r.precision) == ("Selangor", "admin1")


def test_cjk_city_suffix_and_tai_forms(gaz):
    assert "台北" in variants("台北市") and "臺北市" in variants("台北市")
    r = go(gaz, [("台北市", "LOC", 3), ("新竹", "LOC", 0.5)])
    assert (r.place, r.country) == ("Taipei", "TW")


def test_variants_and_admin1(gaz):
    r = go(gaz, [("Donetsk region", "LOC", 3)])
    assert (r.place, r.country, r.precision) == ("Donetsk Oblast", "UA", "admin1")


def test_water_only(gaz):
    r = go(gaz, [("Red Sea", "LOC", 3)])
    assert (r.place, r.country, r.precision) == ("Red Sea", None, "water")


def test_source_country_fallback_and_nothing(gaz):
    assert go(gaz, [], sources=["UA"]).precision == "source"
    assert go(gaz, [], sources=["UA", "FR"]).country is None
    assert go(gaz, [("Nowhereland", "LOC", 3), ("Bob", "PER", 3)]).country is None


def test_low_confidence_entities_ignored(gaz):
    m = mentions_for(gaz, [(Entity("Ukraine", "LOC", 0.3), 3)])
    assert m == []


class FakeNer:
    model_id = "fake/ner"

    def __init__(self, table):
        self.table = table
        self.calls = []

    def extract(self, texts, batch_size=16):
        self.calls.append(list(texts))
        return [[Entity(w, lab, 0.95) for w, lab in self.table.get(t, [])] for t in texts]


def test_service_splits_entities_per_event(gaz):
    ner = FakeNer({"Strike on Kharkiv": [("Kharkiv", "LOC")], "Paris talks": [("Paris", "LOC")]})
    svc = GeoService(ner, gaz)
    out = svc.geocode(
        [GeoEvent([("Strike on Kharkiv", 3.0), ("nothing here", 1.0)], []), GeoEvent([("Paris talks", 3.0)], ["FR"])]
    )
    assert [r["place"] for r in out] == ["Kharkiv", "Paris"]
    assert len(ner.calls) == 1 and len(ner.calls[0]) == 3


def test_geocode_endpoint(gaz, tmp_path):
    ner = FakeNer({"Strike on Kharkiv": [("Kharkiv", "LOC")]})
    s = settings(gazetteer_path=str(tmp_path / "unused.tsv.gz"))
    app = create_app(s, encoder_factory=lambda _: FakeEncoder(), geo_factory=lambda _: GeoService(ner, gaz))
    with TestClient(app) as c:
        # The geocoder loads in the background after the encoder; TestClient startup waits for neither.
        for _ in range(200):
            if c.get("/healthz").json().get("geo") == "ok":
                break
        r = c.post(
            "/geocode",
            json={
                "events": [
                    {
                        "texts": [{"text": "Strike on Kharkiv", "weight": 3}],
                        "source_countries": ["ua", "GLOBAL"],
                        "hint": None,
                    }
                ]
            },
        )
        assert r.status_code == 200
        assert r.json()["results"][0] | {"confidence": 1} == {
            "place": "Kharkiv", "country": "UA", "lat": 49.98, "lon": 36.25, "precision": "city", "confidence": 1,
        }  # fmt: skip
        assert c.post("/geocode", json={"events": []}).status_code == 422


def test_geocode_503_when_gazetteer_fails(tmp_path):
    def boom(_):
        raise FileNotFoundError("no gazetteer")

    s = settings(gazetteer_path=str(tmp_path / "missing.tsv.gz"))
    app = create_app(s, encoder_factory=lambda _: FakeEncoder(), geo_factory=boom)
    with TestClient(app) as c:
        for _ in range(200):
            if c.get("/healthz").json().get("geo") == "error":
                break
        assert c.get("/healthz").status_code == 200  # embeddings still served
        r = c.post("/geocode", json={"events": [{"texts": [{"text": "x"}]}]})
        assert r.status_code == 503 and "no gazetteer" in r.json()["detail"]


def test_gazetteer_file_is_gzip_tsv(tmp_path):
    p = tmp_path / "g.tsv.gz"
    write(p, parse(dump_lines(ROWS[:1]), {}))
    with gzip.open(p, "rt") as f:
        line = f.readline().rstrip("\n").split("\t")
    assert line[:3] == ["country", "UA", "00"] and line[8] == "4" and "ukraina" in line[9].split("|")


def test_build_cli_refuses_a_tiny_dump(tmp_path):
    from mapr_embedder.geo.build import main

    dump = tmp_path / "allCountries.txt"
    dump.write_text("".join(dump_lines()), encoding="utf-8")
    out = tmp_path / "gaz.tsv.gz"
    with pytest.raises(SystemExit, match="gazetteer not replaced"):
        main(["--dump", str(dump), "--out", str(out)])
    assert not out.exists()


def test_landmarks_resolve_to_their_city(gaz):
    r = go(gaz, [("البيت الأبيض", "LOC", 3)])
    assert (r.place, r.country) == ("Washington, D.C.", "US")  # capital fallback: "Washington" is spelled differently
    assert go(gaz, [("Kremlin", "ORG", 3)]).place == "Moscow"
    assert go(gaz, [("Casa Blanca", "LOC", 3)]).country == "US"


def test_script_routing():
    from mapr_embedder.geo.ner import Ner, script_of

    assert script_of("台北2026世界郵展開幕") == "CJK"
    assert script_of("اليمين يقترب من حكم إسبانيا") == "ARABIC"
    assert script_of("Strike on Kharkiv") is None
    assert script_of("LIVE - 沈伯洋出席百工百業後援會") == "CJK"

    calls = {}

    def loader(model_id, cache_dir, revision):
        def pipe(texts, batch_size=16):
            calls.setdefault(model_id, []).extend(texts)
            return [[{"entity_group": "LOC", "score": 0.9, "start": 0, "end": 2}] for _ in texts]

        return pipe

    ner = Ner("main", script_model_id="script", loader=loader)
    out = ner.extract(["Kyiv hit", "台北開幕", "Paris"])
    assert calls == {"main": ["Kyiv hit", "Paris"], "script": ["台北開幕"]}
    assert [e[0].text for e in out] == ["Ky", "台北", "Pa"]


def test_script_model_failure_falls_back_to_main():
    from mapr_embedder.geo.ner import Ner

    def loader(model_id, cache_dir, revision):
        if model_id == "script":
            raise OSError("not on the hub")
        return lambda texts, batch_size=16: [[] for _ in texts]

    ner = Ner("main", script_model_id="script", loader=loader)
    assert ner.script_pipe is None and ner.model_id == "main"
    assert ner.extract(["台北"]) == [[]]


def test_two_character_cjk_names_and_short_forms(gaz):
    assert gaz.lookup("台北")[0].name == "Taipei"  # from 臺北市: suffix dropped, 臺 -> 台
    assert gaz.lookup("台灣")[0].kind == "country"
    assert gaz.lookup("東京")[0].name == "Tokyo"
    r = go(gaz, [("台北", "LOC", 3)])
    assert (r.place, r.country) == ("Taipei", "TW")
    assert go(gaz, [("台灣", "LOC", 3)]).country == "TW"


def test_arabic_clitic_before_article():
    assert "البيت الابيض" in variants(normalize("والبيت الأبيض"))
    assert "البيت الابيض" in variants(normalize("بالبيت الأبيض"))


def test_landmarks_found_without_ner(gaz):
    svc = GeoService(FakeNer({}), gaz)
    [r] = svc.geocode([GeoEvent([("ترامب يتحدث من البيت الأبيض", 3.0)], [])])
    assert (r["country"], r["place"]) == ("US", "Washington, D.C.")
    [r] = svc.geocode([GeoEvent([("克里姆林宫回应", 3.0)], [])])
    assert r["place"] == "Moscow"
    [r] = svc.geocode([GeoEvent([("Statement from the White House on tariffs", 3.0)], [])])
    assert r["country"] == "US"


def test_build_writes_version_stamp(tmp_path, monkeypatch):
    from mapr_embedder.geo import build

    dump = tmp_path / "allCountries.txt"
    dump.write_text("".join(dump_lines()), encoding="utf-8")
    out = tmp_path / "gaz.tsv.gz"
    monkeypatch.setattr(build, "write", lambda path, rows: (write(path, rows), 10_000)[1])
    assert build.main(["--dump", str(dump), "--out", str(out)]) == 0
    assert (tmp_path / "gaz.tsv.gz.version").read_text().strip() == build.VERSION
    assert build.main(["--version"]) == 0


def test_cjk_entity_running_past_the_name(gaz):
    r = go(gaz, [("台北市長", "LOC", 3), ("新竹", "LOC", 1)])
    assert (r.place, r.country) == ("Taipei", "TW")
