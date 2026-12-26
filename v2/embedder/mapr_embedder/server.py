"""MAPR embedding service.

POST /embed   {"texts": [...], "input_type": "document"|"query"}  (input_type optional, default document)
          ->  {"vectors": [[...]], "model": "<id>", "dims": 1024}
POST /geocode {"events": [{"texts": [{"text": "...", "weight": 3}], "source_countries": ["UA"],
                           "hint": {"place": "Kharkiv", "country": "Ukraine"}}]}  (hint optional)
          ->  {"results": [{"place", "country", "lat", "lon", "precision", "confidence"}]}
          503 until the NER model and gazetteer are loaded (the embedding side does not wait for them).
GET  /healthz -> 200 {"status": "ok", ...} once the model is loaded, 503 before.

All model work runs one piece at a time: torch already uses every core, so running
requests in parallel only adds contention. Documents go in pieces of BATCH_SIZE texts,
and a search query, which someone is waiting for, goes before every piece not yet begun.
"""

from __future__ import annotations

import asyncio
import itertools
import logging
import os
from collections.abc import Callable
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from functools import partial
from typing import Literal, Protocol

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .geo.service import GeoEvent as GeoInput

log = logging.getLogger("mapr_embedder")


class EncoderLike(Protocol):
    model_id: str
    dims: int

    def encode(self, texts: list[str], input_type: str = ..., batch_size: int = ...) -> np.ndarray: ...


@dataclass(frozen=True)
class Settings:
    model_id: str
    revision: str | None
    cache_dir: str
    max_seq_length: int
    batch_size: int
    max_texts_per_request: int
    max_chars_per_text: int
    threads: int
    matryoshka: bool | None
    query_prompt_name: str | None
    doc_prompt_name: str | None
    gazetteer_path: str = ""
    ner_model_id: str = ""
    ner_revision: str | None = None
    ner_script_model_id: str = ""

    @classmethod
    def from_env(cls) -> Settings:
        env = os.environ.get

        def opt_bool(name: str) -> bool | None:
            v = env(name)
            return None if v in (None, "") else v.lower() in ("1", "true", "yes")

        return cls(
            model_id=env("MODEL_ID", "BAAI/bge-m3"),
            revision=env("MODEL_REVISION") or None,
            cache_dir=env("MODEL_CACHE_DIR", "/models"),
            max_seq_length=int(env("MAX_SEQ_LENGTH", "512")),
            batch_size=int(env("BATCH_SIZE", "4")),
            max_texts_per_request=int(env("MAX_TEXTS_PER_REQUEST", "256")),
            max_chars_per_text=int(env("MAX_CHARS_PER_TEXT", "8000")),
            threads=int(env("TORCH_THREADS", "12")),
            matryoshka=opt_bool("MATRYOSHKA"),
            query_prompt_name=env("QUERY_PROMPT_NAME"),
            doc_prompt_name=env("DOC_PROMPT_NAME"),
            # Empty disables /geocode.
            gazetteer_path=env("GAZETTEER_PATH", "/models/geonames/gazetteer.tsv.gz"),
            ner_model_id=env("NER_MODEL_ID", "Babelscape/wikineural-multilingual-ner"),
            ner_revision=env("NER_MODEL_REVISION") or None,
            # Chinese, Japanese and Arabic texts; empty sends them to NER_MODEL_ID too.
            ner_script_model_id=env("NER_SCRIPT_MODEL_ID", "Davlan/xlm-roberta-base-ner-hrl"),
        )


class EmbedRequest(BaseModel):
    texts: list[str] = Field(min_length=1)
    input_type: Literal["document", "query"] = "document"


class GeoText(BaseModel):
    text: str
    weight: float = Field(default=1.0, gt=0, le=10)


class GeoHint(BaseModel):
    place: str | None = Field(default=None, max_length=200)
    country: str | None = Field(default=None, max_length=100)


class GeoEvent(BaseModel):
    texts: list[GeoText] = Field(min_length=1, max_length=32)
    hint: GeoHint | None = None
    source_countries: list[str] = Field(default_factory=list, max_length=32)


class GeocodeRequest(BaseModel):
    events: list[GeoEvent] = Field(min_length=1, max_length=64)


class EmbedResponse(BaseModel):
    vectors: list[list[float]]
    model: str
    dims: int


class Lane:
    """Runs blocking calls one at a time in a thread, urgent ones first, otherwise in the order they came."""

    def __init__(self) -> None:
        self._queue: asyncio.PriorityQueue = asyncio.PriorityQueue()
        self._order = itertools.count()
        self._task: asyncio.Task | None = None

    def start(self) -> None:
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with suppress(asyncio.CancelledError):
                await self._task

    async def run[T](self, call: Callable[[], T], urgent: bool = False) -> T:
        future = asyncio.get_running_loop().create_future()
        self._queue.put_nowait((not urgent, next(self._order), call, future))
        return await future

    async def _run(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            *_, call, future = await self._queue.get()
            if future.cancelled():  # the caller has gone
                continue
            try:
                result = await loop.run_in_executor(None, call)
            except Exception as exc:
                log.exception("model call failed")
                if not future.done():
                    future.set_exception(exc)
            else:
                if not future.done():
                    future.set_result(result)


def _default_encoder_factory(s: Settings) -> EncoderLike:
    from .encoder import Encoder

    return Encoder(
        s.model_id,
        cache_dir=s.cache_dir,
        revision=s.revision,
        max_seq_length=s.max_seq_length,
        threads=s.threads,
        matryoshka=s.matryoshka,
        require_compatible=True,
        query_prompt_name=s.query_prompt_name,
        doc_prompt_name=s.doc_prompt_name,
    )


def _default_geo_factory(s: Settings):
    from .geo.gazetteer import Gazetteer
    from .geo.ner import Ner
    from .geo.service import GeoService

    gaz = Gazetteer.load(s.gazetteer_path)
    log.info("gazetteer: %d places, %d names", len(gaz), len(gaz.index))
    ner = Ner(
        s.ner_model_id, script_model_id=s.ner_script_model_id or None, cache_dir=s.cache_dir, revision=s.ner_revision
    )
    return GeoService(ner, gaz)


def create_app(
    settings: Settings | None = None,
    encoder_factory: Callable[[Settings], EncoderLike] = _default_encoder_factory,
    geo_factory: Callable[[Settings], object] | None = _default_geo_factory,
) -> FastAPI:
    settings = settings or Settings.from_env()
    state: dict = {"encoder": None, "error": None, "geo": None, "geo_error": None}
    lane = Lane()

    async def load_geo(loop: asyncio.AbstractEventLoop) -> None:
        try:
            state["geo"] = await loop.run_in_executor(None, geo_factory, settings)
        except Exception as exc:  # geocoding is optional: embeddings keep working
            state["geo_error"] = f"{type(exc).__name__}: {exc}"
            log.exception("geocoder load failed")

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        loop = asyncio.get_running_loop()
        try:
            enc = await loop.run_in_executor(None, encoder_factory, settings)
            # Warm-up so the first real request does not pay for lazy init.
            await loop.run_in_executor(None, lambda: enc.encode(["warm up"], "document", 1))
        except Exception as exc:
            state["error"] = f"{type(exc).__name__}: {exc}"
            log.exception("model load failed")
            raise
        state["encoder"] = enc
        lane.start()
        geo_task = None
        if geo_factory and settings.gazetteer_path:
            geo_task = asyncio.create_task(load_geo(loop))
        yield
        if geo_task:
            geo_task.cancel()
            with suppress(asyncio.CancelledError):
                await geo_task
        await lane.stop()

    app = FastAPI(title="mapr-embedder", lifespan=lifespan)

    @app.get("/healthz")
    async def healthz():
        enc = state["encoder"]
        if enc is None:
            return JSONResponse({"status": "loading", "error": state["error"]}, status_code=503)
        out = {"status": "ok", "model": enc.model_id, "dims": enc.dims}
        if geo_factory and settings.gazetteer_path:
            out["geo"] = "ok" if state["geo"] else ("error" if state["geo_error"] else "loading")
        return out

    @app.post("/geocode")
    async def geocode(req: GeocodeRequest):
        geo = state["geo"]
        if geo is None:
            raise HTTPException(503, state["geo_error"] or "geocoder not loaded")
        events = [
            GeoInput(
                [(t.text.strip()[:1000], t.weight) for t in e.texts if t.text.strip()],
                [c.upper() for c in e.source_countries if len(c) == 2 and c.isalpha()],
                (e.hint.place, e.hint.country) if e.hint else None,
            )
            for e in req.events
        ]
        return {"results": await lane.run(partial(geo.geocode, events))}

    @app.post("/embed", response_model=EmbedResponse)
    async def embed(req: EmbedRequest):
        enc = state["encoder"]
        if enc is None:
            raise HTTPException(503, "model not loaded")
        if len(req.texts) > settings.max_texts_per_request:
            raise HTTPException(413, f"at most {settings.max_texts_per_request} texts per request")
        texts = []
        for i, t in enumerate(req.texts):
            t = t.strip()
            if not t:
                raise HTTPException(422, f"texts[{i}] is empty")
            # Character cap only bounds tokenizer work; the model truncates at MAX_SEQ_LENGTH tokens.
            texts.append(t[: settings.max_chars_per_text])
        size, kind = settings.batch_size, req.input_type
        pieces = [
            await lane.run(partial(enc.encode, texts[i : i + size], kind, size), urgent=kind == "query")
            for i in range(0, len(texts), size)
        ]
        vecs = np.concatenate(pieces)
        if vecs.shape != (len(texts), enc.dims):
            raise HTTPException(500, f"encoder returned shape {vecs.shape}")
        return EmbedResponse(vectors=vecs.tolist(), model=enc.model_id, dims=enc.dims)

    return app


def app_factory() -> FastAPI:
    """Entry point: uvicorn --factory mapr_embedder.server:app_factory"""
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s %(message)s"
    )
    return create_app()
