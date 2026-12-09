"""One-time allowlisted source import; never reads credentials or runs source commands."""

import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path(r"S:\MyProjects\rag")
if ROOT == SOURCE or SOURCE in ROOT.parents:
    raise SystemExit("DESTINATION_IS_SOURCE")
files = []
for pattern in (
    "services/rag/src/rag_service/*.py",
    "services/rag/tests/test_*.py",
    "evaluation/*.py",
    "evaluation/tests/*.py",
    "packages/contracts/src/*.ts",
    "packages/contracts/src/generated/*.ts",
    "packages/contracts/schemas/*.json",
    "tests/fixtures/*.json",
):
    files.extend(SOURCE.glob(pattern))
files.extend(
    SOURCE / f
    for f in (
        "packages/contracts/research-spec.json",
        "packages/contracts/package.json",
        "pyproject.toml",
        "uv.lock",
        "scripts/export_contracts.py",
        "scripts/verify_bge_cloudflare.py",
        "scripts/verify_pipeline.py",
        "apps/web/src/lib/schedule.ts",
        "apps/web/src/lib/account-policy.ts",
        "apps/web/src/lib/run-policy.ts",
        "apps/web/src/lib/run-policy.test.ts",
        "apps/web/src/lib/chroma-reader.ts",
    )
)
records = []
for source in sorted(set(files)):
    relative = source.relative_to(SOURCE)
    # Environment configuration helpers refer to the original Web layout; omit them.
    if source.name == "test_local_configure.py":
        continue
    target = ROOT / relative
    if target.exists():
        raise SystemExit(f"REFUSING_OVERWRITE: {relative}")
    target.parent.mkdir(parents=True, exist_ok=True)
    data = source.read_bytes()
    target.write_bytes(data)
    records.append(
        {
            "source": str(source),
            "destination": relative.as_posix(),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    )
(ROOT / "docs").mkdir(exist_ok=True)
(ROOT / "docs/provenance.json").write_text(
    json.dumps(
        {
            "source_root": str(SOURCE),
            "destination_root": str(ROOT),
            "source_commit": None,
            "reason": "Source is not a Git repository",
            "imported_on": "2026-10-30 Asia/Tokyo",
            "files": records,
        },
        ensure_ascii=False,
        indent=2,
    )
    + "\n",
    encoding="utf-8",
)
print(f"Imported {len(records)} allowlisted files; no secrets/data/dependencies copied")
