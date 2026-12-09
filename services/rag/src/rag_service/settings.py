from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

from rag_service.spec import ROOT


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=ROOT / "services/rag/.env",
        extra="ignore",
        hide_input_in_errors=True,
    )

    answer_model: str = Field(default="gpt-6-luna", min_length=1)
    reasoning_effort: Literal["none", "low", "medium", "high", "xhigh", "max"] = "medium"
    prompt_version: str = Field(default="rag-answer-v8", min_length=1)
    rewrite_skip_question_examples: bool = True
    app_mode: Literal["development", "experiment"] = "development"
    openai_api_key: SecretStr = SecretStr("")
    sarashina_api_key: SecretStr = SecretStr("")
    sarashina_embedding_url: Literal["https://api.sarashina.ai/v1/embeddings"] = (
        "https://api.sarashina.ai/v1/embeddings"
    )
    sarashina_timeout_seconds: float = Field(default=60, gt=0, allow_inf_nan=False)
    cloudflare_account_id: str = Field(default="", pattern=r"^(?:[0-9a-fA-F]{32})?$")
    cloudflare_api_token: SecretStr = SecretStr("")
    cloudflare_ai_timeout_seconds: float = Field(default=60, gt=0, allow_inf_nan=False)
    bge_cloudflare_compatibility_report: Path = Path("artifacts/bge-cloudflare-compatibility.json")
    chroma_api_key: SecretStr = SecretStr("")
    chroma_tenant: str = ""
    chroma_database: str = ""
    vector_backend: Literal["chroma", "pinecone"] = "chroma"
    pinecone_api_key: SecretStr = SecretStr("")
    rag_service_token: SecretStr = SecretStr("")
    rag_max_concurrent_requests: int = Field(default=1, ge=1, le=4)
    rag_max_wait_seconds: float = Field(default=60, gt=0, le=300, allow_inf_nan=False)
    openai_timeout_seconds: float = Field(default=60, gt=0, allow_inf_nan=False)
    rag_total_timeout_seconds: float = Field(default=300, gt=0, allow_inf_nan=False)
    fastapi_host: Literal["127.0.0.1", "localhost", "::1"] = "127.0.0.1"
    fastapi_port: int = Field(default=8100, ge=1024, le=65535)
    diagnostics_enabled: bool = False
    diagnostics_chunk_delay_seconds: float = Field(default=0.25, ge=0, le=5)
    sse_heartbeat_seconds: float = Field(default=10, gt=0, le=30)
    chroma_timeout_seconds: float = Field(default=30, gt=0, allow_inf_nan=False)

    def missing_cloud_configuration(self) -> list[str]:
        fields = {
            "OPENAI_API_KEY": self.openai_api_key.get_secret_value(),
            "SARASHINA_API_KEY": self.sarashina_api_key.get_secret_value(),
            "CLOUDFLARE_ACCOUNT_ID": self.cloudflare_account_id,
            "CLOUDFLARE_API_TOKEN": self.cloudflare_api_token.get_secret_value(),
            "CHROMA_API_KEY": self.chroma_api_key.get_secret_value(),
            "CHROMA_TENANT": self.chroma_tenant,
            "CHROMA_DATABASE": self.chroma_database,
        }
        if self.vector_backend == "pinecone":
            for key in ["CHROMA_API_KEY", "CHROMA_TENANT", "CHROMA_DATABASE"]:
                fields.pop(key)
            fields["PINECONE_API_KEY"] = self.pinecone_api_key.get_secret_value()
        missing = [key for key, value in fields.items() if not value.strip()]
        try:
            from rag_service.bge_compatibility import CompatibilityProof, report_path, sha256

            proof = CompatibilityProof.model_validate_json(
                report_path(self.bge_cloudflare_compatibility_report).read_text("utf-8")
            )
            if proof.account_sha256 != sha256(self.cloudflare_account_id):
                raise ValueError("COMPATIBILITY_ACCOUNT_MISMATCH")
        except Exception:
            missing.append("BGE_CLOUDFLARE_COMPATIBILITY_REPORT")
        return missing
