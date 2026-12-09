import json
from pathlib import Path
from typing import Literal

ROOT = Path(__file__).resolve().parents[4]
EmbeddingModel = Literal[
    "sarashina3-embedding",
    "BAAI/bge-m3",
    "text-embedding-3-small",
    "text-embedding-3-large",
]
RESEARCH_SPEC = json.loads((ROOT / "packages/contracts/research-spec.json").read_text("utf-8"))
_QUESTION_EXAMPLE_SPEC = json.loads(
    (ROOT / "packages/contracts/question-examples.json").read_text("utf-8")
)
QUESTION_EXAMPLES_BY_MODE = {
    mode: frozenset(
        example["text"] if mode == "both" else example["text"].replace("各物件", label)
        for example in _QUESTION_EXAMPLE_SPEC["examples"]
    )
    for mode, label in _QUESTION_EXAMPLE_SPEC["propertyLabels"].items()
}


def model_definition(model_id: str, *, allow_legacy: bool = False) -> dict:
    models = RESEARCH_SPEC["models"]
    if allow_legacy:
        models = models + RESEARCH_SPEC["legacy_models"]
    for model in models:
        if model["id"] == model_id:
            return model.copy()
    raise ValueError("UNKNOWN_EMBEDDING_MODEL")
