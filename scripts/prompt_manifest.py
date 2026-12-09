import ast
import hashlib
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
tree = ast.parse((root / "services/rag/src/rag_service/pipeline.py").read_text("utf-8"))
prompts = {}
for node in tree.body:
    if isinstance(node, ast.Assign):
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id in {
                "REWRITE_INSTRUCTIONS",
                "ANSWER_INSTRUCTIONS",
            }:
                value = ast.literal_eval(node.value)
                prompts[target.id] = {
                    "text": value,
                    "sha256": hashlib.sha256(value.encode()).hexdigest(),
                }
path = root / "packages/contracts/prompt-manifest.json"
path.write_text(
    json.dumps({"version": "rag-answer-v8", "prompts": prompts}, ensure_ascii=False, indent=2)
    + "\n",
    "utf-8",
)
