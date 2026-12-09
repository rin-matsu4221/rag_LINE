"""Read-only migration proof; dimensions alone do not establish vector-space compatibility."""

import hashlib
import json
import math
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from rag_service.cloud import CloudError
from rag_service.spec import ROOT

MODEL_ID = "BAAI/bge-m3"
API_MODEL = "@cf/baai/bge-m3"
COLLECTION = "property-chunks-bge-m3"
DIMENSIONS = 1024
SAMPLE_SIZE = 12
MIN_COSINE = 0.995
Sha256 = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


def sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def unit_vector(values) -> list[float]:
    vector = list(values)
    if len(vector) != DIMENSIONS or not all(
        type(v) in (float, int) and math.isfinite(v) for v in vector
    ):
        raise CloudError("EMBEDDING_DIMENSION_MISMATCH")
    norm = math.hypot(*vector)
    if not math.isfinite(norm) or norm == 0:
        raise CloudError("EMBEDDING_DIMENSION_MISMATCH")
    return [value / norm for value in vector]


def cosine(first, second) -> float:
    return max(
        -1.0,
        min(
            1.0,
            math.fsum(a * b for a, b in zip(unit_vector(first), unit_vector(second), strict=True)),
        ),
    )


class SampleProof(BaseModel):
    model_config = ConfigDict(extra="forbid")
    chunk_id_sha256: Sha256
    document_sha256: Sha256
    cosine: float = Field(ge=MIN_COSINE, le=1, allow_inf_nan=False)
    top5_overlap: int = Field(ge=0, le=5)


class CompatibilityProof(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: Literal[1] = 1
    status: Literal["passed"] = "passed"
    model_id: Literal["BAAI/bge-m3"] = MODEL_ID
    api_model: Literal["@cf/baai/bge-m3"] = API_MODEL
    collection: Literal["property-chunks-bge-m3"] = COLLECTION
    dimensions: Literal[1024] = DIMENSIONS
    metric: Literal["cosine"] = "cosine"
    query_prefix: Literal[""] = ""
    normalization: Literal["l2"] = "l2"
    min_cosine_threshold: Literal[0.995] = MIN_COSINE
    verified_at: AwareDatetime
    account_sha256: Sha256
    collection_id: str = Field(min_length=1)
    corpus_count: int = Field(ge=1)
    samples: list[SampleProof] = Field(min_length=1, max_length=SAMPLE_SIZE)

    @model_validator(mode="after")
    def required_samples(self):
        if len(self.samples) != min(SAMPLE_SIZE, self.corpus_count):
            raise ValueError("INSUFFICIENT_COMPATIBILITY_SAMPLES")
        if len({s.chunk_id_sha256 for s in self.samples}) != len(self.samples):
            raise ValueError("DUPLICATE_COMPATIBILITY_SAMPLES")
        return self


def report_path(path: Path) -> Path:
    target = (path if path.is_absolute() else ROOT / path).resolve()
    if not target.is_relative_to(ROOT.resolve()):
        raise CloudError("LINE_COMPATIBILITY_REPORT_OUTSIDE_PROJECT")
    return target


def check_binding(
    proof: CompatibilityProof, account_id: str, collection_id: str, corpus_count: int
):
    if (
        proof.account_sha256 != sha256(account_id)
        or proof.collection_id != collection_id
        or proof.corpus_count != corpus_count
    ):
        raise CloudError("BGE_COMPATIBILITY_COLLECTION_CHANGED")


def load_proof(path: Path, account_id: str, collection_id: str, corpus_count: int):
    try:
        proof = CompatibilityProof.model_validate_json(report_path(path).read_text("utf-8"))
        check_binding(proof, account_id, collection_id, corpus_count)
        return proof
    except FileNotFoundError:
        raise CloudError("BGE_COMPATIBILITY_UNVERIFIED") from None
    except CloudError:
        raise
    except Exception:
        raise CloudError("BGE_COMPATIBILITY_REPORT_INVALID") from None


class CompatibilityProofCache:
    """Reuse the parsed proof only while its file identity and timestamps stay unchanged."""

    def __init__(self):
        self._signature = None
        self._proof = None

    def load(self, path: Path, account_id: str, collection_id: str, corpus_count: int):
        try:
            target = report_path(path)
            stat = target.stat()
            signature = (
                str(target),
                stat.st_dev,
                stat.st_ino,
                stat.st_size,
                stat.st_mtime_ns,
                stat.st_ctime_ns,
            )
            if self._proof is None or self._signature != signature:
                proof = load_proof(path, account_id, collection_id, corpus_count)
                self._proof, self._signature = proof, signature
            else:
                proof = self._proof
                check_binding(proof, account_id, collection_id, corpus_count)
            return proof
        except FileNotFoundError:
            raise CloudError("BGE_COMPATIBILITY_UNVERIFIED") from None
        except CloudError:
            raise
        except Exception:
            raise CloudError("BGE_COMPATIBILITY_REPORT_INVALID") from None


def write_report(path: Path, data: dict):
    target = report_path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")
    temporary.replace(target)


def failure_report(path: Path, code: str):
    write_report(
        path, {"status": "failed", "verified_at": datetime.now(UTC).isoformat(), "code": code}
    )
