"""Read-only audit of imported source hashes and prompt identity. No source commands."""

import ast
import hashlib
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
manifest = json.loads((root / "docs/provenance.json").read_text("utf-8"))
changed = []
for record in manifest["files"]:
    if hashlib.sha256(Path(record["source"]).read_bytes()).hexdigest() != record["sha256"]:
        changed.append(record["destination"])
if changed:
    raise SystemExit("SOURCE_HASHES_CHANGED: " + ",".join(changed))
prompts = {}
for prefix, path in (
    ("source", Path(manifest["source_root"]) / "services/rag/src/rag_service/pipeline.py"),
    ("line", root / "services/rag/src/rag_service/pipeline.py"),
):
    values = {}
    for node in ast.parse(path.read_text("utf-8")).body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id.endswith("_INSTRUCTIONS"):
                    values[target.id] = ast.literal_eval(node.value)
    prompts[prefix] = values
assert prompts["source"] == prompts["line"], "RESEARCH_PROMPT_CHANGED"
print(f"Source hashes unchanged: {len(manifest['files'])}; rewrite/answer prompts identical")
