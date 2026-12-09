"""Resume document embeddings and copy to NEW namespaces in existing indexes.

Never creates/deletes indexes, changes active runtime bindings, or sends LINE.
Candidate binding/proof stay beside the corpus until activation.
"""

import argparse
import asyncio
import hashlib
import json
import math
import sys
from datetime import UTC, datetime
from pathlib import Path

import httpx
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC
from rag_service.cloudflare_bge import CloudflareBgeEmbedder
from rag_service.bge_compatibility import CompatibilityProof, SampleProof, cosine, sha256
from migrate_pinecone import canonical, check, document, float32, FIELDS

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/corpus/web-20261120-v2"


class RetryClient(httpx.AsyncClient):
    async def request(self, method, url, **kwargs):
        for attempt in range(6):
            response = await super().request(method, url, **kwargs)
            if response.status_code != 429 or attempt == 5:
                return response
            delay = min(60, max(5, float(response.headers.get("retry-after", 5 * (attempt + 1)))))
            print(json.dumps({"rate_limited": True, "wait_seconds": delay}), flush=True)
            await asyncio.sleep(delay)


async def main():
    if (OUT / "corpus-lock.json").exists():
        print(json.dumps({"already_completed": True, "corpus_version_frozen": True}))
        return
    settings = Settings()
    old = json.loads((ROOT / "packages/contracts/vector-store.json").read_text("utf-8"))
    corpus = json.loads((OUT / "corpus.json").read_text("utf-8"))
    rows = [json.loads(line) for line in (OUT / "chunks.jsonl").read_text("utf-8").splitlines()]
    if hashlib.sha256((OUT / "chunks.jsonl").read_bytes()).hexdigest() != corpus["sha256"]:
        raise ValueError("CORPUS_CHECKSUM_CHANGED")
    namespace = corpus["version"] + "-" + corpus["sha256"][:8]
    recipe = {
        "corpus_sha256": corpus["sha256"],
        "namespace": namespace,
        "base_binding_sha256": hashlib.sha256((ROOT / "packages/contracts/vector-store.json").read_bytes()).hexdigest(),
        "models": [{"id": m["id"], "dimensions": m["dimensions"]} for m in RESEARCH_SPEC["models"]],
        "bge_truncate_inputs": False,
    }
    fingerprint_path = OUT / "embedding-recipe.json"
    if fingerprint_path.exists():
        if json.loads(fingerprint_path.read_text("utf-8")) != recipe:
            raise ValueError("EMBEDDING_RECIPE_CHANGED")
    elif any((OUT / "embeddings").glob("*.jsonl")):
        raise ValueError("UNVERIFIED_EMBEDDING_CACHE")
    else:
        fingerprint_path.write_text(json.dumps(recipe, indent=2) + "\n", "utf-8")
    headers = {
        "Api-Key": settings.pinecone_api_key.get_secret_value(),
        "X-Pinecone-Api-Version": old["api_version"],
    }
    candidate = {
        **old,
        "version": 2,
        "namespace": namespace,
        "corpus_version": corpus["version"],
        "created_at": datetime.now(UTC).isoformat(),
        "models": {},
    }
    provider = CloudflareBgeEmbedder(settings)
    (OUT / "embeddings").mkdir(exist_ok=True)
    (OUT / "embedding-final").mkdir(exist_ok=True)
    results = []
    progress = {m["id"]: {"stage": "capacity_check", "verified_records": 0,
                         "target_records": len(rows)} for m in RESEARCH_SPEC["models"]}

    def record_progress():
        (OUT / "registration-progress.json").write_text(
            json.dumps({"namespace": namespace, "models": progress}, indent=2) + "\n", "utf-8"
        )

    record_progress()
    async with RetryClient(timeout=90, follow_redirects=False) as client:
        # Read all project indexes and namespace inventories before any write.
        indexes = check(await client.get("https://api.pinecone.io/indexes", headers=headers))
        expected_models = {m["index"]: m for m in old["models"].values()}
        if set(expected_models) != {m["name"] for m in indexes["indexes"]}:
            raise ValueError("PROJECT_INDEX_INVENTORY_REQUIRES_REVIEW")
        inventories = []
        for entry in indexes["indexes"]:
            desc = check(
                await client.get(
                    "https://api.pinecone.io/indexes/" + entry["name"], headers=headers
                )
            )
            host = desc["host"]
            if not host.endswith(".pinecone.io") or "/" in host:
                raise ValueError("INVALID_HOST")
            configured = expected_models[entry["name"]]
            if host != configured["host"]:
                raise ValueError("INDEX_CONFIGURATION_CHANGED")
            stats_response = await client.get(f"https://{host}/stats", headers=headers)
            if not stats_response.is_success:
                stats_response = await client.post(
                    f"https://{host}/describe_index_stats", headers=headers, json={}
                )
            stats = check(stats_response)
            if stats.get("dimension") != configured["dimensions"] or stats.get("metric") != "cosine":
                raise ValueError("INDEX_DIMENSION_OR_METRIC_CHANGED")
            inventories.append({"index": entry["name"], "stats": stats})
        (OUT / "pinecone-before.json").write_text(json.dumps(inventories, indent=2) + "\n", "utf-8")
        # Use measured counts and a deliberately generous per-document upper
        # bound (2 MB request limit) only if total storage is absent from API.
        # The exact stats are retained for audit, never silently guessed.
        storage_values = []
        counts = []
        for inventory in inventories:
            stats = inventory["stats"]
            value = next(
                (
                    stats[k]
                    for k in ("storage_bytes", "total_storage_bytes", "index_size_bytes")
                    if k in stats
                ),
                None,
            )
            count = next(
                (
                    stats[k]
                    for k in (
                        "total_document_count",
                        "total_record_count",
                        "total_vector_count",
                        "totalVectorCount",
                    )
                    if k in stats
                ),
                None,
            )
            if count is None:
                count = sum(
                    n.get("document_count", n.get("record_count", n.get("vector_count", n.get("vectorCount", 0))))
                    for n in stats.get("namespaces", {}).values()
                )
            counts.append(count)
            storage_values.append(value)
        if any(v is None for v in storage_values):
            # The prior capacity audit covers the legacy, draft and current namespaces.
            # Trust that bound only when the entire live baseline inventory matches.
            frozen = ROOT / "data/corpus/web-20261120-v2"
            previous = json.loads((frozen / "pinecone-capacity.json").read_text("utf-8"))
            reference = json.loads((frozen / "pinecone-before.json").read_text("utf-8"))
            frozen_binding = json.loads((frozen / "vector-store.json").read_text("utf-8"))
            original_models = {m["index"]: m for m in frozen_binding["models"].values()}
            expected = {item["index"]: {name: n["vectorCount"]
                        for name, n in item["stats"]["namespaces"].items()} for item in reference}
            for index, model in original_models.items():
                expected[index][frozen_binding["namespace"]] = model["count"]
            observed = {}
            for item, total in zip(inventories, counts, strict=True):
                ns = {name: n.get("vectorCount", n.get("document_count", n.get("record_count")))
                      for name, n in item["stats"].get("namespaces", {}).items()}
                if any(not isinstance(n, int) for n in ns.values()) or sum(ns.values()) != total:
                    raise ValueError("STORAGE_INVENTORY_COUNT_MISMATCH")
                partial = ns.pop(namespace, 0)
                if partial > len(rows) or len(ns) >= 100:
                    raise ValueError("CANDIDATE_NAMESPACE_LIMIT_OR_COUNT")
                observed[item["index"]] = ns
            if observed != expected or sum(sum(ns.values()) for ns in expected.values()) != (
                previous["existing_records"] + sum(m["count"] for m in original_models.values())
            ):
                raise ValueError("STORAGE_USAGE_REQUIRES_REVIEW")
            baseline_bytes = previous["combined_upper_estimate_bytes"]
            basis = "previous-conservative-bound; exact baseline inventory match; resumed candidate covered by full estimate"
        else:
            baseline_bytes = sum(storage_values)
            basis = "pinecone-storage-bytes"
        new_estimate = sum(len(canonical(r).encode()) + 3072 * 20 for r in rows) * 4 * 4
        capacity = {
            "existing_index_count": len(inventories),
            "existing_records": sum(counts),
            "baseline_bytes": baseline_bytes,
            "new_upper_estimate_bytes": new_estimate,
            "combined_upper_estimate_bytes": baseline_bytes + new_estimate,
            "limit_bytes": 2_000_000_000,
            "basis": basis,
        }
        (OUT / "pinecone-capacity.json").write_text(json.dumps(capacity, indent=2) + "\n", "utf-8")
        if baseline_bytes + new_estimate >= 2_000_000_000:
            raise ValueError("PINECONE_2GB_GATE_FAILED")
        print(json.dumps({"capacity": capacity}), flush=True)
        for definition in RESEARCH_SPEC["models"]:
            model = definition["id"]
            entry = old["models"][model]
            inventory = next(item for item in inventories if item["index"] == entry["index"])
            initial = inventory["stats"].get("namespaces", {}).get(namespace, {})
            progress[model].update(stage="embedding", initial_namespace_records=initial.get("vectorCount", 0),
                                   confirmed_upserted_records=0)
            record_progress()
            cache = OUT / "embeddings" / (entry["index"] + ".jsonl")
            cached = {}
            if cache.exists():
                cached = {
                    r["id"]: r for r in map(json.loads, cache.read_text("utf-8").splitlines())
                }
            missing = [r for r in rows if r["id"] not in cached]

            async def embed_sarashina(row):
                async with semaphore:
                    body = check(
                        await client.post(
                            settings.sarashina_embedding_url,
                            headers={
                                "Authorization": "Bearer "
                                + settings.sarashina_api_key.get_secret_value()
                            },
                            json={
                                "model": model,
                                "input": row["document"],
                                "task_type": "RETRIEVAL_DOCUMENT",
                            },
                        )
                    )
                    if body.get("model") != model:
                        raise ValueError("SARASHINA_MODEL_MISMATCH")
                    return body["data"][0]["embedding"]

            semaphore = asyncio.Semaphore(3)
            for offset in range(0, len(missing), 12):
                batch = missing[offset : offset + 12]
                texts = [r["document"] for r in batch]
                if model == "BAAI/bge-m3":
                    vectors = await provider.embed_for_verification(texts, refuse_truncation=True)
                elif model == "sarashina3-embedding":
                    vectors = await asyncio.gather(*(embed_sarashina(r) for r in batch))
                else:
                    result = check(
                        await client.post(
                            "https://api.openai.com/v1/embeddings",
                            headers={
                                "Authorization": "Bearer "
                                + settings.openai_api_key.get_secret_value()
                            },
                            json={
                                "model": model,
                                "input": texts,
                                "dimensions": definition["dimensions"],
                            },
                        )
                    )
                    vectors = [
                        d["embedding"] for d in sorted(result["data"], key=lambda d: d["index"])
                    ]
                if len(vectors) != len(batch):
                    raise ValueError("EMBEDDING_COUNT_MISMATCH")
                with cache.open("a", encoding="utf-8", newline="\n") as file:
                    for row, vector in zip(batch, vectors, strict=True):
                        if (
                            len(vector) != definition["dimensions"]
                            or not all(math.isfinite(v) for v in vector)
                            or not any(vector)
                        ):
                            raise ValueError("INVALID_EMBEDDING")
                        value = {**row, "embedding": vector}
                        file.write(canonical(value) + "\n")
                        cached[row["id"]] = value
                print(
                    json.dumps(
                        {
                            "model": model,
                            "embedded": sum(r["id"] in cached for r in rows),
                            "total": len(rows),
                        }
                    ),
                    flush=True,
                )
            values = [cached[r["id"]] for r in rows]
            final_raw = "".join(canonical(r) + "\n" for r in values).encode()
            (OUT / "embedding-final" / (entry["index"] + ".jsonl")).write_bytes(final_raw)
            for expected, actual in zip(rows, values, strict=True):
                if any(expected[k] != actual[k] for k in ("id", "document", "metadata")):
                    raise ValueError("CACHE_SOURCE_CHANGED")
            base = f"https://{entry['host']}/namespaces/{namespace}/documents"
            progress[model]["stage"] = "upsert"
            record_progress()
            for offset in range(0, len(values), 20):
                docs = [document(r) for r in values[offset : offset + 20]]
                if len(canonical({"documents": docs}).encode()) > 1_900_000:
                    raise ValueError("UPSERT_TOO_LARGE")
                check(
                    await client.post(base + "/upsert", headers=headers, json={"documents": docs})
                )
                progress[model]["confirmed_upserted_records"] = min(offset + 20, len(values))
                record_progress()
            progress[model]["stage"] = "readback"
            record_progress()
            for offset in range(0, len(values), 20):
                batch = values[offset : offset + 20]
                for _ in range(30):
                    fetched = check(
                        await client.post(
                            base + "/fetch",
                            headers=headers,
                            json={"ids": [r["id"] for r in batch], "include_fields": FIELDS},
                        )
                    )["documents"]
                    if len(fetched) == len(batch):
                        break
                    await asyncio.sleep(2)
                for row in batch:
                    actual = fetched[row["id"]]
                    if (
                        actual["original_metadata_json"] != canonical(row["metadata"])
                        or actual["chroma_document"] != row["document"]
                    ):
                        raise ValueError("SOURCE_OR_IMAGE_MISMATCH")
                    if len(actual["embedding"]) != len(row["embedding"]) or any(
                        float32(a) != float32(b)
                        for a, b in zip(actual["embedding"], row["embedding"], strict=True)
                    ):
                        raise ValueError("VECTOR_FLOAT32_MISMATCH")
                progress[model]["verified_records"] = min(offset + 20, len(values))
                record_progress()
            expected_ids = {row["id"] for row in values}
            for _ in range(15):
                observed_ids, token = set(), None
                while True:
                    payload = {"filter": {"property_name": {"$exists": True}}, "limit": 100,
                               "include_fields": ["property_name"]}
                    if token:
                        payload["pagination_token"] = token
                    page = check(await client.post(base + "/fetch", headers=headers, json=payload))
                    ids = set(page["documents"])
                    if ids & observed_ids or not ids <= expected_ids:
                        raise ValueError("CANDIDATE_NAMESPACE_UNEXPECTED_IDS")
                    observed_ids.update(ids)
                    next_token = (page.get("pagination") or {}).get("next")
                    if not next_token:
                        break
                    if next_token == token or len(observed_ids) >= len(expected_ids):
                        raise ValueError("CANDIDATE_NAMESPACE_PAGINATION")
                    token = next_token
                stats_response = await client.get(f"https://{entry['host']}/stats", headers=headers)
                if not stats_response.is_success:
                    stats_response = await client.post(f"https://{entry['host']}/describe_index_stats", headers=headers, json={})
                ns = check(stats_response)["namespaces"].get(namespace, {})
                count = ns.get("vectorCount", ns.get("document_count", ns.get("record_count", 0)))
                if count > len(expected_ids):
                    raise ValueError("CANDIDATE_NAMESPACE_EXTRA_RECORDS")
                if observed_ids == expected_ids and count == len(expected_ids):
                    break
                await asyncio.sleep(2)
            else:
                raise ValueError("CANDIDATE_NAMESPACE_INCOMPLETE")
            candidate["models"][model] = {
                **entry,
                "count": len(rows),
                "source_collection_id": "pinecone:" + namespace + ":" + corpus["sha256"],
                "source_sha256": hashlib.sha256(final_raw).hexdigest(),
                "ids_sha256": sha256(
                    json.dumps(
                        sorted(r["id"] for r in rows), ensure_ascii=False, separators=(",", ":")
                    )
                ),
            }
            result = {
                "model": model,
                "namespace": namespace,
                "records": len(values),
                "namespace_records": count,
                "all_ids_text_images_vectors_verified": True,
            }
            results.append(result)
            print(json.dumps(result), flush=True)
            if model == "BAAI/bge-m3":
                samples = [values[round(i * (len(values) - 1) / 11)] for i in range(12)]
                fresh = await provider.embed_for_verification([s["document"] for s in samples], refuse_truncation=True)
                sample_proofs = []
                for sample, vector in zip(samples, fresh, strict=True):
                    rankings = []
                    for v in (sample["embedding"], vector):
                        result = check(
                            await client.post(
                                base + "/search",
                                headers=headers,
                                json={
                                    "top_k": 5,
                                    "score_by": [
                                        {
                                            "type": "dense_vector",
                                            "fields": ["embedding"],
                                            "values": v,
                                        }
                                    ],
                                },
                            )
                        )
                        rankings.append({m["_id"] for m in result["matches"]})
                    sample_proofs.append(
                        SampleProof(
                            chunk_id_sha256=sha256(sample["id"]),
                            document_sha256=sha256(sample["document"]),
                            cosine=cosine(sample["embedding"], vector),
                            top5_overlap=len(rankings[0] & rankings[1]),
                        )
                    )
                proof = CompatibilityProof(
                    verified_at=datetime.now(UTC),
                    account_sha256=sha256(settings.cloudflare_account_id),
                    collection_id=candidate["models"][model]["source_collection_id"],
                    corpus_count=len(rows),
                    samples=sample_proofs,
                )
                (OUT / "bge-cloudflare-compatibility.json").write_text(
                    proof.model_dump_json(indent=2) + "\n", "utf-8"
                )
            progress[model]["stage"] = "verified"
            record_progress()
    await provider.close()
    (OUT / "vector-store.json").write_text(
        json.dumps(candidate, ensure_ascii=False, indent=2) + "\n", "utf-8"
    )
    (OUT / "vector-verification.json").write_text(
        json.dumps(
            {
                "checked_at": datetime.now(UTC).isoformat(),
                "corpus_sha256": corpus["sha256"],
                "models": results,
                "all_verified": True,
            },
            indent=2,
        )
        + "\n",
        "utf-8",
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus-dir", type=Path, default=OUT)
    OUT = parser.parse_args().corpus_dir.resolve()
    try:
        asyncio.run(main())
    except Exception as error:
        print(
            json.dumps(
                {
                    "status": "failed",
                    "type": type(error).__name__,
                    "code": str(error)
                    if isinstance(error, (ValueError, RuntimeError))
                    else "DETAILS_SUPPRESSED",
                }
            ),
            flush=True,
        )
        sys.exit(1)
