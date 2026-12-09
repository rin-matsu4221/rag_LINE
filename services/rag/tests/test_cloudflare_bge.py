import asyncio
import json
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from pydantic import ValidationError
from rag_service.bge_compatibility import (
    CompatibilityProof,
    CompatibilityProofCache,
    SampleProof,
    failure_report,
    load_proof,
    sha256,
    unit_vector,
    write_report,
)
from rag_service.cloud import CloudError
from rag_service.cloudflare_bge import CloudflareBgeEmbedder
from rag_service.pipeline import Pipeline
from rag_service.settings import Settings
from test_pipeline import Chroma, Llm, collect, config, request

from scripts.verify_bge_cloudflare import verify

ACCOUNT = "a" * 32
VECTOR = [2.0] + [0.0] * 1023


def envelope(vectors=None):
    data = [VECTOR] if vectors is None else vectors
    return {"success": True, "result": {"shape": [len(data), 1024], "data": data}}


def proof():
    return CompatibilityProof(
        verified_at=datetime.now(UTC),
        account_sha256=sha256(ACCOUNT),
        collection_id="existing",
        corpus_count=2,
        samples=[
            SampleProof(
                chunk_id_sha256=sha256(str(i)),
                document_sha256=sha256(f"document-{i}"),
                cosine=0.9999,
                top5_overlap=2,
            )
            for i in range(2)
        ],
    )


def settings_with_proof(tmp_path):
    path = tmp_path / "proof.json"
    write_report(path, proof().model_dump(mode="json"))
    return config(
        cloudflare_account_id=ACCOUNT,
        cloudflare_api_token="private-token",
        bge_cloudflare_compatibility_report=path,
    )


async def test_official_endpoint_raw_text_dense_normalisation_and_gate(tmp_path):
    seen = []

    def handler(req):
        seen.append(req)
        return httpx.Response(200, json=envelope())

    provider = CloudflareBgeEmbedder(
        settings_with_proof(tmp_path), httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )
    try:
        vector = await provider.embed(
            "BAAI/bge-m3", "近くのスーパー", collection_id="existing", corpus_count=2
        )
        assert vector == [1.0] + [0.0] * 1023
        assert (
            str(seen[0].url)
            == f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/ai/run/@cf/baai/bge-m3"
        )
        assert seen[0].headers["authorization"] == "Bearer private-token"
        assert json.loads(seen[0].content) == {"text": ["近くのスーパー"]}
        assert len(seen) == 1
    finally:
        await provider.close()


async def test_unverified_failed_and_changed_collection_never_call_api(tmp_path):
    settings = settings_with_proof(tmp_path)
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: pytest.fail("unexpected API"))
    )
    provider = CloudflareBgeEmbedder(settings, client)
    try:
        for identity, count in [("other", 2), ("existing", 3)]:
            with pytest.raises(CloudError, match="COLLECTION_CHANGED"):
                await provider.embed("BAAI/bge-m3", "q", collection_id=identity, corpus_count=count)
        failure_report(settings.bge_cloudflare_compatibility_report, "BGE_VECTOR_SPACE_MISMATCH")
        with pytest.raises(CloudError, match="REPORT_INVALID"):
            await provider.embed("BAAI/bge-m3", "q", collection_id="existing", corpus_count=2)
        settings.bge_cloudflare_compatibility_report = tmp_path / "absent.json"
        with pytest.raises(CloudError, match="UNVERIFIED"):
            await provider.embed("BAAI/bge-m3", "q", collection_id="existing", corpus_count=2)
    finally:
        await provider.close()


@pytest.mark.parametrize("status", [302, 401, 429, 500])
async def test_errors_never_retry_redirect_fallback_or_expose_body(status):
    seen = []

    def handler(req):
        seen.append(req)
        return httpx.Response(
            status,
            headers={"location": "https://other.invalid"},
            json={"errors": [{"message": "secret-upstream"}]},
        )

    provider = CloudflareBgeEmbedder(
        config(cloudflare_account_id=ACCOUNT, cloudflare_api_token="private"),
        httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    try:
        with pytest.raises(CloudError) as caught:
            await provider.embed_for_verification(["q"])
        assert "secret" not in str(caught.value)
        assert str(caught.value) == (
            "CLOUDFLARE_AI_RATE_LIMITED" if status == 429 else "CLOUDFLARE_AI_EMBEDDING_FAILED"
        )
        assert len(seen) == 1
    finally:
        await provider.close()


@pytest.mark.parametrize(
    "body",
    [
        {"success": False, "result": {"data": [VECTOR]}},
        envelope([]),
        envelope([[0.0] * 1024]),
        envelope([[True] * 1024]),
        envelope([[0.1] * 768]),
        {"success": True, "result": {"shape": [1, 768], "data": [VECTOR]}},
    ],
)
async def test_malformed_embeddings_are_rejected(body):
    provider = CloudflareBgeEmbedder(
        config(cloudflare_account_id=ACCOUNT, cloudflare_api_token="private"),
        httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=body))),
    )
    try:
        with pytest.raises(CloudError):
            await provider.embed_for_verification(["q"])
    finally:
        await provider.close()


async def test_timeout_and_cancel_do_not_leave_background_work():
    released = asyncio.Event()

    async def handler(_):
        try:
            await asyncio.sleep(10)
        finally:
            released.set()

    provider = CloudflareBgeEmbedder(
        config(
            cloudflare_account_id=ACCOUNT,
            cloudflare_api_token="private",
            cloudflare_ai_timeout_seconds=0.01,
        ),
        httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    try:
        with pytest.raises(CloudError, match="CLOUDFLARE_AI_TIMEOUT"):
            await provider.embed_for_verification(["q"])
        assert released.is_set()
        provider.settings.cloudflare_ai_timeout_seconds = 10
        task = asyncio.create_task(provider.embed_for_verification(["q"]))
        await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        await provider.close()


async def test_pipeline_uses_workers_ai_and_preserves_collection_and_public_limit_error():
    class Existing(Chroma):
        async def collection_fingerprint(self, model):
            assert model == "BAAI/bge-m3"
            return "existing", 2

    bge, llm = AsyncMock(), Llm()
    bge.embed.return_value = unit_vector(VECTOR)
    pipeline = Pipeline(config(), llm=llm, chroma=Existing(), bge=bge)
    events = await collect(pipeline, request(embedding_model="BAAI/bge-m3"))
    assert not llm.queries
    bge.embed.assert_awaited_once_with(
        "BAAI/bge-m3", "物件Aについて", collection_id="existing", corpus_count=2
    )
    assert (
        next(e for e in events if e["type"] == "retrieval")["collection"]
        == "property-chunks-bge-m3"
    )
    assert "embedding_info" not in next(e for e in events if e["type"] == "metrics")
    bge.embed.side_effect = CloudError("CLOUDFLARE_AI_RATE_LIMITED")
    events = await collect(pipeline, request(embedding_model="BAAI/bge-m3"))
    assert events[-1]["code"] == "EMBEDDING_RATE_LIMITED"
    await pipeline.close()


async def test_verifier_compares_saved_vectors_and_does_not_accept_dimension_only_match():
    collection = SimpleNamespace(
        id="existing",
        count=AsyncMock(return_value=2),
        get=AsyncMock(
            side_effect=lambda **kw: {
                "ids": [str(kw["offset"])],
                "documents": ["text"],
                "embeddings": [VECTOR],
            }
        ),
        query=AsyncMock(return_value={"ids": [["0", "1"], ["1", "0"]]}),
    )
    reader = SimpleNamespace(_collection=AsyncMock(return_value=collection))
    provider = SimpleNamespace(embed_for_verification=AsyncMock(return_value=[VECTOR, VECTOR]))
    report = await verify(config(cloudflare_account_id=ACCOUNT), reader, provider)
    assert len(report.samples) == 2 and min(s.cosine for s in report.samples) == 1
    assert all(s.top5_overlap == 2 for s in report.samples)
    provider.embed_for_verification.return_value = [[0.0, 1.0] + [0.0] * 1022] * 2
    with pytest.raises(CloudError, match="VECTOR_SPACE_MISMATCH"):
        await verify(config(cloudflare_account_id=ACCOUNT), reader, provider)
    assert collection.query.await_count == 2


def test_proof_requires_samples_threshold_and_account_binding(tmp_path):
    settings = settings_with_proof(tmp_path)
    path = settings.bge_cloudflare_compatibility_report
    with pytest.raises(CloudError, match="COLLECTION_CHANGED"):
        load_proof(path, "b" * 32, "existing", 2)
    payload = proof().model_dump(mode="json")
    payload["samples"][0]["cosine"] = 0.5
    with pytest.raises(ValidationError):
        CompatibilityProof.model_validate(payload)
    with pytest.raises(ValidationError):
        CompatibilityProof.model_validate({**proof().model_dump(), "samples": []})
    with pytest.raises(ValidationError):
        Settings(_env_file=None, cloudflare_account_id="../../other-account")
    assert "private" not in repr(settings)


def test_unchanged_proof_reads_once_but_failed_recheck_and_deletion_are_never_cached(
    tmp_path, monkeypatch
):
    from pathlib import Path

    settings = settings_with_proof(tmp_path)
    path = settings.bge_cloudflare_compatibility_report
    cache = CompatibilityProofCache()
    read = Path.read_text
    reads = []

    def counted_read(target, *args, **kwargs):
        reads.append(target)
        return read(target, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", counted_read)
    for _ in range(4):
        cache.load(path, ACCOUNT, "existing", 2)
    assert reads == [path]
    with pytest.raises(CloudError, match="COLLECTION_CHANGED"):
        cache.load(path, ACCOUNT, "other", 2)
    failure_report(path, "BGE_VECTOR_SPACE_MISMATCH")
    with pytest.raises(CloudError, match="REPORT_INVALID"):
        cache.load(path, ACCOUNT, "existing", 2)
    write_report(path, proof().model_dump(mode="json"))
    assert cache.load(path, ACCOUNT, "existing", 2).status == "passed"
    path.unlink()
    with pytest.raises(CloudError, match="UNVERIFIED"):
        cache.load(path, ACCOUNT, "existing", 2)
