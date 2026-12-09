import os

# Standalone metrics only; no Confident AI telemetry, keyfile or automatic uploads.
os.environ["DEEPEVAL_TELEMETRY_OPT_OUT"] = "1"
os.environ["DEEPEVAL_DISABLE_DOTENV"] = "1"
os.environ["DEEPEVAL_DISABLE_LEGACY_KEYFILE"] = "1"
os.environ["CONFIDENT_API_KEY"] = ""

from deepeval.models import DeepEvalBaseLLM  # noqa: E402
from openai import AsyncOpenAI, OpenAI  # noqa: E402
from rag_service.cloud import CloudError  # noqa: E402
from rag_service.settings import Settings  # noqa: E402


class ResponsesJudge(DeepEvalBaseLLM):
    def __init__(self, settings: Settings, sync_client=None, async_client=None):
        self.settings = settings
        options = {
            "api_key": settings.openai_api_key.get_secret_value(),
            "timeout": settings.openai_timeout_seconds,
            "max_retries": 0,
        }
        self.sync_client = sync_client or OpenAI(**options)
        self.async_client = async_client or AsyncOpenAI(**options)
        super().__init__(model=settings.answer_model)

    def load_model(self):
        return self.sync_client

    def get_model_name(self):
        return self.settings.answer_model

    def _options(self, prompt):
        # Keep DeepEval's standard prompts unchanged.
        return {
            "model": self.settings.answer_model,
            "reasoning": {"effort": self.settings.reasoning_effort},
            "store": False,
            "input": prompt,
            "max_output_tokens": 8192,
        }

    @staticmethod
    def _result(response, schema):
        if response.status != "completed":
            raise CloudError("JUDGE_INCOMPLETE")
        if schema is not None:
            if not isinstance(response.output_parsed, schema):
                raise CloudError("JUDGE_INVALID_OUTPUT")
            return response.output_parsed
        if not response.output_text:
            raise CloudError("JUDGE_INVALID_OUTPUT")
        return response.output_text

    def generate(self, prompt: str, schema=None):
        try:
            options = self._options(prompt)
            response = (
                self.sync_client.responses.parse(**options, text_format=schema)
                if schema is not None
                else self.sync_client.responses.create(**options)
            )
            return self._result(response, schema)
        except Exception:
            raise CloudError("JUDGE_API_FAILED") from None

    async def a_generate(self, prompt: str, schema=None):
        try:
            options = self._options(prompt)
            response = (
                await self.async_client.responses.parse(**options, text_format=schema)
                if schema is not None
                else await self.async_client.responses.create(**options)
            )
            return self._result(response, schema)
        except Exception:
            raise CloudError("JUDGE_API_FAILED") from None

    async def close(self):
        self.sync_client.close()
        await self.async_client.close()
