"""Compare databases against exhaustive cosine, allowing numerical ties."""

import asyncio
import hashlib
import json
import math
from datetime import UTC, datetime
from pathlib import Path

from rag_service.cloud import ChromaReader
from rag_service.evidence import evidence_hash
from rag_service.pinecone_reader import PineconeReader
from rag_service.settings import Settings


def distance(a, b):
    return 1 - sum(x * y for x, y in zip(a, b, strict=True)) / (math.hypot(*a) * math.hypot(*b))


async def main():
    settings = Settings(vector_backend="pinecone")
    pc, chroma = PineconeReader(settings), ChromaReader(settings)
    backup = Path("backups/chroma/20261113T042915Z")
    manifest = json.loads((backup / "manifest.json").read_text("utf-8"))
    results = []
    for item in manifest["collections"]:
        model_id = item["id"]
        rows = [
            json.loads(line) for line in (backup / item["file"]).read_text("utf-8").splitlines()
        ]
        pc_names = await pc.property_names(model_id)
        names = sorted({r["metadata"]["property_name"] for r in rows})
        assert pc_names == names, "CATALOG_MISMATCH"
        checked, hashes = 0, []
        for offset in range(0, len(rows), 5):
            batch = rows[offset : offset + 5]
            actual = await pc.get_chunks(model_id, [r["id"] for r in batch])
            for row, restored in zip(batch, actual, strict=True):
                assert (
                    row["metadata"] == restored["metadata"]
                    and row["document"] == restored["document"]
                )
                digest = evidence_hash(
                    restored["metadata"]["source_text"],
                    restored["metadata"]["property_name"],
                    settings.prompt_version,
                )
                hashes.append(digest)
                checked += 1
        exact_sets, score_max_diff, queries = 0, 0.0, 0
        for sample in [rows[round(i * (len(rows) - 1) / 7)] for i in range(8)]:
            for filters in [
                [],
                [sample["metadata"]["property_name"]],
                ["__migration_no_such_property__"],
            ]:
                a = (
                    await chroma.query(model_id, sample["embedding"], filters)
                    if model_id != "cl-nagoya/ruri-v3-310m"
                    else None
                )
                b = await pc.query(model_id, sample["embedding"], filters)
                candidates = [
                    r for r in rows if not filters or r["metadata"]["property_name"] in filters
                ]
                ranked = sorted(
                    (distance(sample["embedding"], r["embedding"]), r["id"]) for r in candidates
                )
                expected_count = min(5, len(ranked))
                assert len(b["ids"][0]) == expected_count, "RESULT_COUNT_MISMATCH"
                if ranked:
                    cutoff = ranked[expected_count - 1][0]
                    acceptable = {rid for d, rid in ranked if d <= cutoff + 1e-4}
                    assert set(b["ids"][0]) <= acceptable, "NOT_IN_EXACT_TOP5_WITH_TIES"
                    truth = dict((rid, d) for d, rid in ranked)
                    for rid, d in zip(b["ids"][0], b["distances"][0], strict=True):
                        delta = abs(truth[rid] - d)
                        assert delta < 1e-3, "COSINE_DISTANCE_MISMATCH"
                        score_max_diff = max(score_max_diff, delta)
                if a is not None:
                    exact_sets += set(a["ids"][0]) == set(b["ids"][0])
                queries += 1
        result = {
            "model": model_id,
            "verified_evidence": checked,
            "property_catalog_equal": True,
            "queries": queries,
            "chroma_equal_top5_sets": exact_sets if model_id != "cl-nagoya/ruri-v3-310m" else None,
            "all_pinecone_results_in_exact_top5_with_ties": True,
            "max_cosine_distance_difference": score_max_diff,
            "evidence_hashes_sha256": hashlib.sha256(json.dumps(hashes).encode()).hexdigest(),
        }
        results.append(result)
        print(json.dumps(result), flush=True)
    output = {
        "checked_at": datetime.now(UTC).isoformat(),
        "passed": True,
        "models": results,
        "no_embedding_generation": True,
        "no_line_messages": True,
    }
    Path("artifacts/pinecone-search-verification.json").write_text(
        json.dumps(output, indent=2) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    import logging

    logging.disable(logging.CRITICAL)
    try:
        asyncio.run(main())
    except Exception as error:
        print(
            json.dumps(
                {
                    "status": "VERIFICATION_FAILED",
                    "error_type": type(error).__name__,
                    "code": str(error)
                    if isinstance(error, AssertionError)
                    else "DETAILS_SUPPRESSED",
                }
            )
        )
        raise SystemExit(1) from None
