"""Load every model once, so that MODEL_CACHE_DIR holds them all and the service can run offline.

python -m mapr_embedder.download    exits 1 if one is missing and the Hub may not be asked
"""

from __future__ import annotations

from .encoder import Encoder
from .geo.ner import Ner
from .server import Settings


def main() -> int:
    s = Settings.from_env()
    Encoder(s.model_id, cache_dir=s.cache_dir, revision=s.revision)
    ner = Ner(s.ner_model_id, script_model_id=s.ner_script_model_id, cache_dir=s.cache_dir, revision=s.ner_revision)
    return 1 if s.ner_script_model_id and not ner.script_pipe else 0


if __name__ == "__main__":
    raise SystemExit(main())
