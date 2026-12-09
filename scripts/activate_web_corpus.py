"""Install a fully verified corpus locally; production is a separate gated release."""

import argparse
import hashlib
import json
import shutil
import re
from pathlib import Path
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/corpus/web-20261120-v2"


def activate():
    verification = json.loads((OUT / "vector-verification.json").read_text("utf-8"))
    corpus = json.loads((OUT / "corpus.json").read_text("utf-8"))
    candidate = json.loads((OUT / "vector-store.json").read_text("utf-8"))
    if corpus.get("properties") != sorted(["ビ・ウェル久万川", "ビ・ウェル鷹匠 ザ・レジデンス"]):
        raise ValueError("BOTH_PROPERTIES_REQUIRED_FOR_ACTIVATION")
    expected_namespace = corpus["version"] + "-" + corpus["sha256"][:8]
    if verification.get("all_verified") is not True or len(verification["models"]) != 4:
        raise ValueError("FOUR_MODELS_NOT_VERIFIED")
    if candidate["namespace"] != expected_namespace or any(
        r["namespace"] != expected_namespace or r["records"] != corpus["count"]
        for r in verification["models"]
    ):
        raise ValueError("VERIFIED_CORPUS_VERSION_MISMATCH")
    contracts = ROOT / "packages/contracts"
    current = (contracts / "vector-store.json").read_bytes()
    old = json.loads(current)
    history = json.loads((contracts / "vector-history.json").read_text("utf-8"))
    digest = hashlib.sha256(current).hexdigest()
    history["bindings"][digest] = old
    if not history.get("legacy"):
        history["legacy"] = digest
    env = dotenv_values(ROOT / "services/rag/.env")
    # Older Chroma conversations carry this opaque identity, never credentials.
    chroma_identity = json.dumps(
        [env.get("CHROMA_TENANT", ""), env.get("CHROMA_DATABASE", "")],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    history["bindings"].setdefault(hashlib.sha256(chroma_identity.encode()).hexdigest(), old)
    archive = OUT / "previous-runtime"
    archive.mkdir(exist_ok=True)
    for source in (
        contracts / "vector-store.json",
        ROOT / "artifacts/bge-cloudflare-compatibility.json",
    ):
        if not (archive / source.name).exists():
            shutil.copyfile(source, archive / source.name)
    new = (OUT / "vector-store.json").read_bytes()
    media = json.loads((OUT / "media-manifest.json").read_text("utf-8"))
    previous_media = json.loads((contracts / "media-manifest.json").read_text("utf-8"))
    variants = previous_media.get("variants", {})
    for asset in previous_media.get("images", {}).values():
        if media["images"].get(asset["id"]) != asset:
            key = asset["id"] + ":" + asset["sha256"] + ":" + asset["display_sha256"]
            variants.setdefault(key, asset)
    media["variants"] = variants
    (contracts / "media-manifest.json").write_text(
        json.dumps(media, ensure_ascii=False, indent=2) + "\n", "utf-8"
    )
    history["bindings"][hashlib.sha256(new).hexdigest()] = json.loads(new)
    (contracts / "vector-history.json").write_text(
        json.dumps(history, ensure_ascii=False, indent=2) + "\n", "utf-8"
    )
    for source, target in (
        (OUT / "vector-store.json", contracts / "vector-store.json"),
        (
            OUT / "bge-cloudflare-compatibility.json",
            ROOT / "artifacts/bge-cloudflare-compatibility.json",
        ),
    ):
        shutil.copyfile(source, target)
    for path in (ROOT / ".env", ROOT / "services/rag/.env"):
        content = path.read_text("utf-8")
        content = re.sub(
            r"^PROMPT_VERSION=.*$", "PROMPT_VERSION=rag-answer-v8", content, flags=re.M
        )
        if not re.search(r"^PROMPT_VERSION=", content, re.M):
            content += "\nPROMPT_VERSION=rag-answer-v8\n"
        path.write_text(content, encoding="utf-8", newline="\n")
    print(
        json.dumps(
            {
                "local_corpus_installed": True,
                "production_changed": False,
                "binding_sha256": hashlib.sha256(new).hexdigest(),
            }
        )
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--corpus-dir", type=Path, default=OUT)
    OUT = parser.parse_args().corpus_dir.resolve()
    activate()
