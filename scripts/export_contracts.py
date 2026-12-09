"""Export the Pydantic wire schemas. Check generated files into source control."""

import argparse
import json
from pathlib import Path

from rag_service.contracts import RagEvent, RagRequest

ROOT = Path(__file__).resolve().parents[1]


def without_discriminator(value):
    # oneOf + const already expresses the union; AJV does not support Pydantic's mapping.
    if isinstance(value, dict):
        return {k: without_discriminator(v) for k, v in value.items() if k != "discriminator"}
    if isinstance(value, list):
        return [without_discriminator(v) for v in value]
    return value


def schema_for(model):
    schema = without_discriminator(model.model_json_schema())
    schema["$schema"] = "https://json-schema.org/draft/2020-12/schema"
    return json.dumps(schema, ensure_ascii=False, indent=2) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    for name, model in [("rag-request", RagRequest), ("rag-event", RagEvent)]:
        path = ROOT / f"packages/contracts/schemas/{name}.schema.json"
        expected = schema_for(model)
        if args.check:
            if path.read_text("utf-8") != expected:
                raise SystemExit(f"{path.name}: regenerate contracts")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(expected, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
