"""Offline tests in this project's environment with an independent temporary directory."""

import os
import sys
from pathlib import Path
from uuid import uuid4

root = Path(__file__).resolve().parents[1]
os.chdir(root)
os.environ["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
os.environ["DEEPEVAL_TELEMETRY_OPT_OUT"] = "1"
os.environ["DEEPEVAL_DISABLE_DOTENV"] = "1"
os.environ["DEEPEVAL_DISABLE_LEGACY_KEYFILE"] = "1"
sys.path.insert(0, str(root / "services/rag/src"))
sys.path.insert(0, str(root))
temporary_root = root / ".test-data"
temporary_root.mkdir(exist_ok=True)
import pytest  # noqa: E402

raise SystemExit(
    pytest.main(
        [
            "-p",
            "pytest_asyncio.plugin",
            "-q",
            f"--basetemp={temporary_root / str(uuid4())}",
            *sys.argv[1:],
        ]
    )
)
