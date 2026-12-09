import asyncio
import secrets
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from starlette.responses import JSONResponse, StreamingResponse

from rag_service.cloud import CloudError
from rag_service.contracts import RagRequest
from rag_service.diagnostics import DiagnosticRequest, diagnostic_sse
from rag_service.embeddings import SarashinaHttpError
from rag_service.pipeline import Pipeline, pipeline_sse
from rag_service.settings import Settings

bearer = HTTPBearer(auto_error=False)


def create_app(settings: Settings | None = None, pipeline: Pipeline | None = None) -> FastAPI:
    config = settings if settings is not None else Settings()
    rag = pipeline or Pipeline(config)

    @asynccontextmanager
    async def lifespan(_app):
        yield
        await rag.close()

    app = FastAPI(
        title="Research RAG", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan
    )

    def authorize(
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> None:
        token = config.rag_service_token.get_secret_value()
        if len(token) < 32:
            raise HTTPException(status_code=503, detail="SERVICE_NOT_CONFIGURED")
        if credentials is None or not secrets.compare_digest(
            credentials.credentials.encode(),
            token.encode(),
        ):
            raise HTTPException(status_code=401, detail="UNAUTHORIZED")

    @app.get("/health/live")
    def live():
        # Process liveness only, never an assertion about external connectivity.
        return {"status": "alive"}

    @app.get("/health/ready", dependencies=[Depends(authorize)])
    def ready():
        missing = config.missing_cloud_configuration()
        return JSONResponse(
            status_code=503 if missing else 200,
            content={
                "status": "not_configured" if missing else "configured",
                "code": "SERVICE_NOT_CONFIGURED" if missing else "CONFIGURED_NOT_PROBED",
                "phase": 6,
                "external_connectivity_verified": False,
            },
        )

    @app.post("/v1/rag", dependencies=[Depends(authorize)])
    async def generate(body: RagRequest):
        return StreamingResponse(
            pipeline_sse(rag, body),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"},
        )

    @app.get("/health/vector", dependencies=[Depends(authorize)])
    async def vector_health():
        summaries = await rag.chroma.inspect()
        try:
            async with asyncio.timeout(10):
                await rag.sarashina.embed("sarashina3-embedding", "埋め込みの接続確認。")
            sarashina = {"ok": True}
        except SarashinaHttpError as error:
            sarashina = {"ok": False, "http_status": error.status}
        except TimeoutError:
            sarashina = {"ok": False, "code": "SARASHINA_TIMEOUT"}
        except CloudError as error:
            allowed = {
                "SARASHINA_TIMEOUT",
                "SARASHINA_CONNECTION_FAILED",
                "SARASHINA_NOT_CONFIGURED",
                "SARASHINA_MODEL_MISMATCH",
                "SARASHINA_INVALID_RESPONSE",
                "EMBEDDING_DIMENSION_MISMATCH",
            }
            sarashina = {
                "ok": False,
                "code": str(error) if str(error) in allowed else "SARASHINA_EMBEDDING_FAILED",
            }
        return {
            "configuration": rag.runtime_configuration(),
            "summaries": summaries,
            "sarashina": sarashina,
        }

    @app.post("/v1/diagnostics/stream", dependencies=[Depends(authorize)])
    async def diagnostics(body: DiagnosticRequest):
        if not config.diagnostics_enabled:
            raise HTTPException(status_code=404, detail="NOT_FOUND")
        return StreamingResponse(
            diagnostic_sse(config, body),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"},
        )

    return app


app = create_app()
