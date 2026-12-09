from copy import deepcopy

import uvicorn
from uvicorn.config import LOGGING_CONFIG

from rag_service.settings import Settings


def main():
    settings = Settings()
    log_config = deepcopy(LOGGING_CONFIG)
    log_config["loggers"]["rag_service"] = {
        "handlers": ["default"],
        "level": "INFO",
        "propagate": False,
    }
    # Exactly one process: later in-memory admission control is not cross-worker.
    uvicorn.run(
        "rag_service.main:app",
        host=settings.fastapi_host,
        port=settings.fastapi_port,
        workers=1,
        proxy_headers=False,
        log_config=log_config,
    )


if __name__ == "__main__":
    main()
