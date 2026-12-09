"""Copy a verified Chroma backup to new Pinecone document indexes and verify every record."""

import argparse
import hashlib
import json
import struct
import time
from datetime import UTC, datetime
from pathlib import Path

import httpx
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]
VERSION = "2026-07"
NAMESPACE = "chroma-20261113-v1"
FIELDS = [
    "embedding",
    "source_text",
    "property_name",
    "context",
    "chroma_document",
    "original_metadata_json",
]


def canonical(value):
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    )


def check(response):
    if not response.is_success:
        # Do not disclose upstream messages that may echo data or credentials.
        raise RuntimeError(f"PINECONE_HTTP_{response.status_code}")
    return response.json()


def document(row):
    metadata = row["metadata"] or {}
    result = {
        "_id": row["id"],
        "embedding": row["embedding"],
        "chroma_document": row["document"],
        "original_metadata_json": canonical(row["metadata"]),
    }
    for field in ["source_text", "property_name", "context"]:
        if isinstance(metadata.get(field), str):
            result[field] = metadata[field]
    return result


def float32(value):
    return struct.pack("<f", value)


def main(backup):
    key = dotenv_values(ROOT / "services/rag/.env").get("PINECONE_API_KEY")
    if not key:
        raise ValueError("PINECONE_NOT_CONFIGURED")
    manifest = json.loads((backup / "manifest.json").read_text("utf-8"))
    binding = {
        "version": 1,
        "backend": "pinecone",
        "api_version": VERSION,
        "namespace": NAMESPACE,
        "created_at": datetime.now(UTC).isoformat(),
        "models": {},
    }
    results = []
    with httpx.Client(
        headers={"Api-Key": key, "X-Pinecone-Api-Version": VERSION}, timeout=45
    ) as client:
        for item in manifest["collections"]:
            raw = (backup / item["file"]).read_bytes()
            if hashlib.sha256(raw).hexdigest() != item["sha256"]:
                raise ValueError("BACKUP_CHECKSUM_MISMATCH")
            rows = [json.loads(line) for line in raw.decode("utf-8").splitlines()]
            name = item["collection"]
            schema = {
                "fields": {
                    "embedding": {
                        "type": "dense_vector",
                        "dimension": item["dimensions"],
                        "metric": "cosine",
                    }
                }
            }
            response = client.get(f"https://api.pinecone.io/indexes/{name}")
            created = response.status_code == 404
            if created:
                response = client.post(
                    "https://api.pinecone.io/indexes",
                    json={
                        "name": name,
                        "deployment": {
                            "deployment_type": "managed",
                            "cloud": "aws",
                            "region": "us-east-1",
                        },
                        "schema": schema,
                        "read_capacity": {"mode": "OnDemand"},
                        "deletion_protection": "enabled",
                    },
                )
            index = check(response)
            for _ in range(50):
                index = check(client.get(f"https://api.pinecone.io/indexes/{name}"))
                if index.get("status", {}).get("ready"):
                    break
                time.sleep(2)
            else:
                raise RuntimeError("INDEX_NOT_READY")
            if index.get("schema") != schema:
                # Check ranking attributes even if server defaults add other schema fields.
                field = index.get("schema", {}).get("fields", {}).get("embedding", {})
                if any(field.get(k) != v for k, v in schema["fields"]["embedding"].items()):
                    raise ValueError("INDEX_SCHEMA_MISMATCH")
            host = index["host"]
            if not host.endswith(".pinecone.io") or "/" in host:
                raise ValueError("UNSAFE_INDEX_HOST")
            base = f"https://{host}/namespaces/{NAMESPACE}/documents"
            # A namespace binding can only be reused for the same verified source data.
            checkpoint = backup / (name + ".pinecone-binding.json")
            if not created and not checkpoint.exists():
                raise ValueError("EXISTING_INDEX_REQUIRES_MIGRATION_CHECKPOINT")
            checkpoint.write_text(
                canonical({"host": host, "namespace": NAMESPACE, "sha256": item["sha256"]}),
                encoding="utf-8",
            )
            docs = [document(row) for row in rows]
            for offset in range(0, len(docs), 20):
                batch = docs[offset : offset + 20]
                if len(canonical({"documents": batch}).encode()) > 1_900_000:
                    raise ValueError("UPSERT_BATCH_TOO_LARGE")
                check(client.post(base + "/upsert", json={"documents": batch}))
            max_difference = 0.0
            for offset in range(0, len(rows), 20):
                expected = rows[offset : offset + 20]
                for _attempt in range(30):
                    fetched = check(
                        client.post(
                            base + "/fetch",
                            json={"ids": [r["id"] for r in expected], "include_fields": FIELDS},
                        )
                    )["documents"]
                    if len(fetched) == len(expected):
                        break
                    time.sleep(2)
                for row in expected:
                    actual = fetched[row["id"]]
                    if (
                        actual.get("original_metadata_json") != canonical(row["metadata"])
                        or actual.get("chroma_document") != row["document"]
                    ):
                        raise ValueError("TEXT_OR_METADATA_MISMATCH")
                    values = actual["embedding"]
                    if len(values) != len(row["embedding"]) or any(
                        float32(a) != float32(b)
                        for a, b in zip(values, row["embedding"], strict=True)
                    ):
                        raise ValueError("FLOAT32_VECTOR_MISMATCH")
                    max_difference = max(
                        max_difference,
                        max(abs(a - b) for a, b in zip(values, row["embedding"], strict=True)),
                    )
            binding["models"][item["id"]] = {
                "index": name,
                "host": host,
                "dimensions": item["dimensions"],
                "count": item["count"],
                "source_collection_id": item["source_collection_id"],
                "source_sha256": item["sha256"],
                "ids_sha256": item["ids_sha256"],
            }
            result = {
                "model": item["id"],
                "verified_records": len(rows),
                "float32_equal": True,
                "text_metadata_equal": True,
                "max_vector_difference": max_difference,
            }
            results.append(result)
            print(json.dumps(result), flush=True)
    target = ROOT / "packages/contracts/vector-store.json"
    target.write_text(json.dumps(binding, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ROOT / "artifacts/pinecone-migration-verification.json").write_text(
        json.dumps(
            {
                "checked_at": datetime.now(UTC).isoformat(),
                "namespace": NAMESPACE,
                "backup": str(backup.relative_to(ROOT)),
                "models": results,
                "all_verified": True,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    print(
        json.dumps(
            {"completed": True, "verified_records": sum(r["verified_records"] for r in results)}
        )
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("backup", type=Path)
    try:
        main(parser.parse_args().backup.resolve())
    except Exception as error:
        print(
            json.dumps(
                {
                    "status": "MIGRATION_FAILED",
                    "error_type": type(error).__name__,
                    "code": str(error)
                    if isinstance(error, (ValueError, RuntimeError))
                    else "DETAILS_SUPPRESSED",
                }
            ),
            flush=True,
        )
        raise SystemExit(1) from None
