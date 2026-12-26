import asyncio
import time
from functools import partial

import numpy as np
import pytest
from fastapi.testclient import TestClient

from mapr_embedder.server import Lane, Settings, create_app


class FakeEncoder:
    model_id = "fake/model"
    dims = 1024

    def __init__(self):
        self.calls = []

    def encode(self, texts, input_type="document", batch_size=32):
        self.calls.append((list(texts), input_type))
        rng = np.random.default_rng(len(texts))
        v = rng.normal(size=(len(texts), self.dims)).astype(np.float32)
        if input_type == "query":
            v[:, 0] += 100.0  # make query vectors distinguishable
        return v / np.linalg.norm(v, axis=1, keepdims=True)


def settings(**kw):
    base = dict(
        model_id="fake/model", revision=None, cache_dir="/tmp", max_seq_length=512, batch_size=4,
        max_texts_per_request=8, max_chars_per_text=50, threads=1,
        matryoshka=None, query_prompt_name=None, doc_prompt_name=None,
    )  # fmt: skip
    base.update(kw)
    return Settings(**base)


@pytest.fixture
def client_and_encoder():
    enc = FakeEncoder()
    app = create_app(settings(), encoder_factory=lambda s: enc)
    with TestClient(app) as c:
        yield c, enc


def test_healthz(client_and_encoder):
    c, _ = client_and_encoder
    r = c.get("/healthz")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "model": "fake/model", "dims": 1024}


def test_embed_contract(client_and_encoder):
    c, enc = client_and_encoder
    r = c.post("/embed", json={"texts": ["a", "b", "c"]})
    assert r.status_code == 200
    body = r.json()
    assert body["model"] == "fake/model" and body["dims"] == 1024
    v = np.asarray(body["vectors"])
    assert v.shape == (3, 1024)
    assert np.allclose(np.linalg.norm(v, axis=1), 1.0, atol=1e-5)
    assert enc.calls[-1][1] == "document"


def test_embed_query_type_and_truncation(client_and_encoder):
    c, enc = client_and_encoder
    r = c.post("/embed", json={"texts": ["x" * 500], "input_type": "query"})
    assert r.status_code == 200
    texts, kind = enc.calls[-1]
    assert kind == "query" and len(texts[0]) == 50


def test_embed_validation(client_and_encoder):
    c, _ = client_and_encoder
    assert c.post("/embed", json={"texts": []}).status_code == 422
    assert c.post("/embed", json={"texts": ["ok", "  "]}).status_code == 422
    assert c.post("/embed", json={"texts": ["t"] * 9}).status_code == 413
    assert c.post("/embed", json={"texts": ["t"], "input_type": "other"}).status_code == 422
    assert c.post("/embed", json={"inputs": ["t"]}).status_code == 422


def test_healthz_503_while_loading():
    app = create_app(settings(), encoder_factory=lambda s: FakeEncoder())
    c = TestClient(app)  # no context manager -> lifespan not run -> model not loaded
    assert c.get("/healthz").status_code == 503
    assert c.post("/embed", json={"texts": ["a"]}).status_code == 503


def test_model_load_failure_fails_startup():
    def boom(s):
        raise RuntimeError("incompatible")

    app = create_app(settings(), encoder_factory=boom)
    with pytest.raises(RuntimeError), TestClient(app):
        pass


def test_large_request_goes_in_pieces_in_order(client_and_encoder):
    c, enc = client_and_encoder
    texts = [f"t{i}" for i in range(7)]
    assert len(c.post("/embed", json={"texts": texts}).json()["vectors"]) == 7
    assert [call[0] for call in enc.calls[-2:]] == [texts[:4], texts[4:]]


def test_lane_runs_one_call_at_a_time_and_urgent_ones_first():
    done, running = [], []

    def call(name):
        assert not running
        running.append(name)
        time.sleep(0.02)
        running.clear()
        done.append(name)
        return name

    async def go():
        lane = Lane()
        lane.start()
        waiting = [asyncio.create_task(lane.run(partial(call, n))) for n in ("a", "b", "c")]
        await asyncio.sleep(0.01)  # "a" has begun
        gone = asyncio.create_task(lane.run(partial(call, "gone"), urgent=True))
        search = asyncio.create_task(lane.run(partial(call, "search"), urgent=True))
        await asyncio.sleep(0)
        gone.cancel()
        assert await search == "search"
        assert await asyncio.gather(*waiting) == ["a", "b", "c"]
        await lane.stop()

    asyncio.run(go())
    assert done == ["a", "search", "b", "c"]


def test_lane_passes_errors_on_and_carries_on():
    async def go():
        lane = Lane()
        lane.start()
        with pytest.raises(ZeroDivisionError):
            await lane.run(lambda: 1 / 0)
        assert await lane.run(lambda: 1) == 1
        await lane.stop()

    asyncio.run(go())


def test_settings_from_env(monkeypatch):
    monkeypatch.setenv("MODEL_ID", "BAAI/bge-m3")
    monkeypatch.setenv("BATCH_SIZE", "16")
    monkeypatch.setenv("MATRYOSHKA", "true")
    s = Settings.from_env()
    assert s.model_id == "BAAI/bge-m3" and s.batch_size == 16 and s.matryoshka is True and s.threads == 12
