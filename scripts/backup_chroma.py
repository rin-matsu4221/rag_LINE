"""Export vectors without mutation. Print aggregate results only."""

import asyncio
import hashlib
import json
import logging
import math
from datetime import UTC, datetime
from pathlib import Path

from rag_service.cloud import ChromaReader
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC


def encode(value):
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    )


async def records(collection):
    count = await collection.count()
    result = []
    for offset in range(0, count, 100):
        page = await collection.get(
            limit=min(100, count - offset),
            offset=offset,
            include=["embeddings", "documents", "metadatas"],
        )
        for i, record_id in enumerate(page["ids"]):
            result.append(
                {
                    "id": record_id,
                    "embedding": [float(x) for x in page["embeddings"][i]],
                    "document": page["documents"][i],
                    "metadata": page["metadatas"][i],
                }
            )
    if (
        len(result) != count
        or await collection.count() != count
        or len({r["id"] for r in result}) != count
    ):
        raise ValueError("SOURCE_COUNT_CHANGED")
    return sorted(result, key=lambda r: r["id"])


async def main():
    logging.disable(logging.CRITICAL)
    reader = ChromaReader(Settings())
    client = await reader._get_client()
    existing = {c.name for c in await client.list_collections()}
    directory = Path("backups/chroma") / datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    directory.mkdir(parents=True, exist_ok=False)
    manifest = {
        "created_at": datetime.now(UTC).isoformat(),
        "source_read_only": True,
        "collections": [],
        "legacy_absent": [],
    }
    for model in RESEARCH_SPEC["models"] + RESEARCH_SPEC["legacy_models"]:
        if model["collection"] not in existing:
            if model in RESEARCH_SPEC["models"]:
                raise ValueError("REQUIRED_COLLECTION_MISSING")
            manifest["legacy_absent"].append(model["id"])
            continue
        collection = await reader._collection(model["id"], allow_legacy=True)
        data = await records(collection)
        for row in data:
            if len(row["embedding"]) != model["dimensions"] or not all(
                math.isfinite(x) for x in row["embedding"]
            ):
                raise ValueError("INVALID_VECTOR")
        content = "".join(encode(row) + "\n" for row in data).encode("utf-8")
        if encode(data) != encode(await records(collection)):
            raise ValueError("SOURCE_CONTENT_CHANGED")
        file = directory / (model["collection"] + ".jsonl")
        file.write_bytes(content)
        item = {
            **model,
            "source_collection_id": str(collection.id),
            "count": len(data),
            "metric": "cosine",
            "file": file.name,
            "bytes": len(content),
            "sha256": hashlib.sha256(content).hexdigest(),
            "ids_sha256": hashlib.sha256(encode([r["id"] for r in data]).encode()).hexdigest(),
            "double_read_equal": True,
        }
        manifest["collections"].append(item)
        print(
            json.dumps({"model": model["id"], "count": len(data), "double_read_equal": True}),
            flush=True,
        )
    (directory / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(
        json.dumps(
            {
                "backup_directory": str(directory),
                "collections": len(manifest["collections"]),
                "legacy_absent": manifest["legacy_absent"],
                "completed": True,
            }
        ),
        flush=True,
    )


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        print(
            json.dumps({"status": "BACKUP_FAILED", "error_type": type(error).__name__}), flush=True
        )
        raise SystemExit(1) from None
