"""Compare existing Chroma document vectors with Workers AI. Never writes to Chroma/Neon."""

import asyncio
import json
from datetime import UTC, datetime

from rag_service.bge_compatibility import (
    MIN_COSINE,
    MODEL_ID,
    SAMPLE_SIZE,
    CompatibilityProof,
    SampleProof,
    cosine,
    failure_report,
    sha256,
    unit_vector,
    write_report,
)
from rag_service.cloud import ChromaReader, CloudError
from rag_service.cloudflare_bge import CloudflareBgeEmbedder
from rag_service.settings import Settings


async def verify(settings: Settings, reader: ChromaReader, provider: CloudflareBgeEmbedder):
    async with asyncio.timeout(240):
        collection = await reader._collection(MODEL_ID)
        count = await collection.count()
        if count < 1:
            raise CloudError("CHROMA_EMPTY_COLLECTION")
        size = min(SAMPLE_SIZE, count)
        offsets = [round(i * (count - 1) / (size - 1)) for i in range(size)] if size > 1 else [0]
        samples = []
        for offset in offsets:
            sample = await collection.get(
                limit=1, offset=offset, include=["documents", "embeddings"]
            )
            if len(sample["ids"]) != 1 or not sample["documents"][0]:
                raise CloudError("CHROMA_COMPATIBILITY_SAMPLE_MISSING")
            samples.append(
                (
                    sample["ids"][0],
                    sample["documents"][0],
                    [float(v) for v in sample["embeddings"][0]],
                )
            )
        print(json.dumps({"bge_compatibility_samples": size, "corpus_count": count}), flush=True)
        for _, _, saved in samples:
            unit_vector(saved)
        vectors = await provider.embed_for_verification([s[1] for s in samples])
        cosines = [
            cosine(saved, fresh) for (_, _, saved), fresh in zip(samples, vectors, strict=True)
        ]
        print(
            json.dumps({"minimum_cosine": min(cosines), "required_cosine": MIN_COSINE}), flush=True
        )
        if min(cosines) < MIN_COSINE:
            raise CloudError("BGE_VECTOR_SPACE_MISMATCH")
        # Ranking overlap is diagnostic: equal/duplicated texts can legitimately tie at rank 5.
        old = await collection.query(
            query_embeddings=[s[2] for s in samples], n_results=min(5, count), include=["distances"]
        )
        new = await collection.query(
            query_embeddings=vectors, n_results=min(5, count), include=["distances"]
        )
        proof = CompatibilityProof(
            verified_at=datetime.now(UTC),
            account_sha256=sha256(settings.cloudflare_account_id),
            collection_id=str(collection.id),
            corpus_count=count,
            samples=[
                SampleProof(
                    chunk_id_sha256=sha256(chunk_id),
                    document_sha256=sha256(text),
                    cosine=similarity,
                    top5_overlap=len(set(old["ids"][i]) & set(new["ids"][i])),
                )
                for i, ((chunk_id, text, _), similarity) in enumerate(
                    zip(samples, cosines, strict=True)
                )
            ],
        )
        return proof


async def main():
    settings = Settings()
    provider = CloudflareBgeEmbedder(settings)
    try:
        proof = await verify(settings, ChromaReader(settings), provider)
        write_report(settings.bge_cloudflare_compatibility_report, proof.model_dump(mode="json"))
        print(
            json.dumps(
                {
                    "bge_compatibility": "passed",
                    "samples": len(proof.samples),
                    "minimum_cosine": min(s.cosine for s in proof.samples),
                    "top5_overlaps": [s.top5_overlap for s in proof.samples],
                    "chroma_writes": False,
                    "neon_writes": False,
                }
            ),
            flush=True,
        )
    except Exception as error:
        code = str(error) if isinstance(error, CloudError) else "BGE_COMPATIBILITY_CHECK_FAILED"
        # A failed recheck must not leave a stale passing proof usable by the application.
        failure_report(settings.bge_cloudflare_compatibility_report, code)
        print(json.dumps({"bge_compatibility": "failed", "code": code}), flush=True)
        raise SystemExit(1) from None
    finally:
        await provider.close()


if __name__ == "__main__":
    asyncio.run(main())
