"""Read-only capacity audit. Persist aggregate sizes only, never source content or secrets."""

import asyncio
import json
import logging
from datetime import UTC, datetime
from pathlib import Path

from rag_service.cloud import ChromaReader
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC

logging.disable(logging.CRITICAL)


def size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


async def main():
    reader = ChromaReader(Settings())
    rows = []
    for model in RESEARCH_SPEC["models"]:
        collection = await reader._collection(model["id"])
        before = await collection.count()
        row = {
            "model": model["id"],
            "dimensions": model["dimensions"],
            "count_before": before,
            "scanned": 0,
            "id_bytes": 0,
            "metadata_json_bytes": 0,
            "document_utf8_bytes": 0,
            "max_metadata_json_bytes": 0,
            "metadata_over_40kb": 0,
            "max_id_utf8_bytes": 0,
        }
        unique = set()
        for offset in range(0, before, 300):
            page = await collection.get(
                limit=min(300, before - offset), offset=offset, include=["metadatas", "documents"]
            )
            for index, record_id in enumerate(page["ids"]):
                unique.add(record_id)
                metadata = page["metadatas"][index] or {}
                document = page["documents"][index] or ""
                metadata_bytes = size(metadata)
                id_bytes = len(record_id.encode("utf-8"))
                row["scanned"] += 1
                row["id_bytes"] += id_bytes
                row["metadata_json_bytes"] += metadata_bytes
                row["document_utf8_bytes"] += len(document.encode("utf-8"))
                row["max_metadata_json_bytes"] = max(row["max_metadata_json_bytes"], metadata_bytes)
                row["metadata_over_40kb"] += metadata_bytes > 40_000
                row["max_id_utf8_bytes"] = max(row["max_id_utf8_bytes"], id_bytes)
        row["count_after"] = await collection.count()
        row["unique_ids"] = len(unique)
        row["consistent_scan"] = before == row["count_after"] == row["scanned"] == len(unique)
        row["vector_float32_bytes"] = row["scanned"] * model["dimensions"] * 4
        row["estimate_metadata_only_bytes"] = (
            row["vector_float32_bytes"] + row["id_bytes"] + row["metadata_json_bytes"]
        )
        row["estimate_with_documents_bytes"] = (
            row["estimate_metadata_only_bytes"] + row["document_utf8_bytes"]
        )
        rows.append(row)
        print(json.dumps(row), flush=True)
    result = {
        "checked_at": datetime.now(UTC).isoformat(),
        "read_only": True,
        "all_consistent": all(row["consistent_scan"] for row in rows),
        "models": rows,
        "total_estimate_metadata_only_bytes": sum(
            row["estimate_metadata_only_bytes"] for row in rows
        ),
        "total_estimate_with_documents_bytes": sum(
            row["estimate_with_documents_bytes"] for row in rows
        ),
        "note": "Logical record size estimate; not measured Pinecone storage. No data uploaded.",
    }
    output = Path("artifacts/pinecone-capacity-audit.json")
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in result.items() if k != "models"}), flush=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        print(
            json.dumps({"status": "AUDIT_FAILED", "error_type": type(error).__name__}), flush=True
        )
        raise SystemExit(1) from None
