"""Start only the independent LINE FastAPI, never reuse the Web service."""

import os
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "services/rag/src"))
import uvicorn  # noqa: E402
from rag_service.settings import Settings  # noqa: E402

settings = Settings()
limit = 1 if os.environ.get("APP_MODE") == "experiment" else 2
if settings.fastapi_port != 8100 or not 1 <= settings.rag_max_concurrent_requests <= limit:
    raise SystemExit("INVALID_LINE_RAG_PORT_OR_CONCURRENCY")
uvicorn.run(
    "rag_service.main:app", host=settings.fastapi_host, port=8100, workers=1, access_log=False
)
