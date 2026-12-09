"""Read-only Chroma pagination probe. Never print metadata, IDs or exception bodies."""
import asyncio
import json
import logging
from time import monotonic

from rag_service.cloud import ChromaReader
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC

logging.disable(logging.CRITICAL)


async def main():
    reader = ChromaReader(Settings())
    collection = await reader._collection("text-embedding-3-large")
    results = []
    for limit in [1000, 100, 300]:
        started = monotonic()
        try:
            value = await collection.get(limit=limit, offset=0, include=["metadatas"])
            results.append({"limit": limit, "ok": True, "returned": len(value["ids"])})
        except Exception as error:
            status = getattr(error, "status_code", None)
            results.append({"limit": limit, "ok": False, "error_type": type(error).__name__, "http_status": status if isinstance(status, int) else None})
        results[-1]["duration_ms"] = round((monotonic() - started) * 1000)
    catalogs = []
    for model in RESEARCH_SPEC["models"]:
        names = await reader.property_names(model["id"])
        catalogs.append({"embedding_model": model["id"], "property_count": len(names), "ok": bool(names)})
        if not names:
            raise RuntimeError("EMPTY_CATALOG")
    print(json.dumps({"read_only": True, "pagination_probe": results, "catalogs": catalogs}))


try:
    asyncio.run(main())
except Exception as error:
    print(json.dumps({"result": "CATALOG_PROBE_FAILED", "error_type": type(error).__name__}))
    raise SystemExit(1) from None
