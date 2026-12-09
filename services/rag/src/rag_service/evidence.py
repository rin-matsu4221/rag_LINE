"""Versioned evidence shared by answer generation and offline evaluation."""

import hashlib
import json
import re


def uses_property_labels(prompt_version: str) -> bool:
    version = re.fullmatch(r"rag-answer-v([0-9]+)", prompt_version)
    return version is not None and int(version[1]) >= 5


def evidence_content(
    source_text: str, property_name: str | None, prompt_version: str, images=None
) -> str:
    if not uses_property_labels(prompt_version):
        return source_text
    value = {"property_name": property_name, "source_text": source_text}
    version = re.fullmatch(r"rag-answer-v([0-9]+)", prompt_version)
    if version and int(version[1]) >= 8:
        value["images"] = [
            {
                "id": image["id"],
                "sha256": image["sha256"],
                "display_sha256": image["display_sha256"],
            }
            for image in sorted(images or [], key=lambda item: item["id"])
        ]
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
    )


def evidence_hash(
    source_text: str, property_name: str | None, prompt_version: str, images=None
) -> str:
    return hashlib.sha256(
        evidence_content(source_text, property_name, prompt_version, images).encode("utf-8")
    ).hexdigest()
