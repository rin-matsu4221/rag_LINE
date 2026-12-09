"""Validate editorial chunks.json and stage a new Pinecone corpus locally."""

import argparse
import hashlib
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = (ROOT / "apps/web/public").resolve()
PROPERTIES = {"ビ・ウェル久万川", "ビ・ウェル鷹匠 ザ・レジデンス"}
HASH = re.compile(r"[a-f0-9]{64}")


def read_json(path):
    return json.loads(path.read_text("utf-8-sig"))


def json_line(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def official_url(value):
    url = urlsplit(value)
    return url.scheme == "https" and url.netloc == "www.kano-kensetsu.com" and url.path.startswith("/bewell/kochi/")


def check_asset(asset):
    for field in ("sha256", "display_sha256"):
        if not HASH.fullmatch(asset[field]):
            raise ValueError(f"Invalid image hash: {asset['id']}")
    for field, suffix in (("display_path", ".jpg"), ("preview_path", "-preview.jpg")):
        path = asset[field]
        if not re.fullmatch(r"/corpus-assets/[a-z0-9-]+/[a-f0-9]{64}" + re.escape(suffix), path):
            raise ValueError(f"Invalid {field}: {asset['id']}")
        file = (PUBLIC / path.lstrip("/")).resolve()
        if not file.is_relative_to(PUBLIC) or not file.is_file() or not file.stat().st_size:
            raise ValueError(f"Missing {field}: {asset['id']}")
        if field == "display_path" and sha(file.read_bytes()) != asset["display_sha256"]:
            raise ValueError(f"Display image hash mismatch: {asset['id']}")
    if not asset["title"].strip() or not official_url(asset["source_url"]):
        raise ValueError(f"Invalid image title or source: {asset['id']}")


def stage(input_path, output, version, manifest_path=None, keep_from=None):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,49}", version):
        raise ValueError("Invalid corpus version")
    if output.exists():
        raise ValueError("Choose a new output directory")
    chunks = read_json(input_path)
    if not isinstance(chunks, list) or not chunks:
        raise ValueError("chunks.json must be a non-empty JSON array")
    assets = read_json(manifest_path)["images"] if manifest_path else {}
    used = {}
    rows = []
    seen = set()

    def add(row):
        source = row["metadata"]["source_text"]
        if source in seen:
            raise ValueError("Duplicate source_text")
        seen.add(source)
        rows.append(row)

    for index, chunk in enumerate(chunks, 1):
        source, context, retrieval = (chunk[key] for key in ("source_text", "context", "retrieval_text"))
        supplied = chunk["metadata"]
        name, urls, image_ids = (supplied[key] for key in ("property_name", "source_urls", "image_ids"))
        if any(not isinstance(value, str) or not value.strip() or r"\n" in value for value in (source, context, retrieval)):
            raise ValueError(f"Invalid text or literal newline escape in chunk {index}")
        if retrieval != context + "\n" + source:
            raise ValueError(f"retrieval_text does not match context and source_text in chunk {index}")
        if name not in PROPERTIES:
            raise ValueError(f"Unknown or unconfirmed property in chunk {index}")
        if not isinstance(urls, list) or not urls or any(not isinstance(url, str) or not official_url(url) for url in urls):
            raise ValueError(f"Invalid official source URL in chunk {index}")
        if not isinstance(image_ids, list) or any(not isinstance(image_id, str) for image_id in image_ids):
            raise ValueError(f"Invalid image_ids in chunk {index}")
        refs = []
        for image_id in dict.fromkeys(image_ids):
            if image_id not in assets or assets[image_id]["id"] != image_id:
                raise ValueError(f"Unknown image ID in chunk {index}: {image_id}")
            asset = used.setdefault(image_id, assets[image_id])
            refs.append({key: asset[key] for key in ("id", "sha256", "display_sha256")})
        metadata = {"source_text": source, "context": context, "property_name": name,
                    "source_url": urls[0], "source_urls": list(dict.fromkeys(urls)),
                    "images": refs, "corpus_version": version}
        add({"id": f"{version}-{sha(json_line(metadata).encode())[:24]}", "document": retrieval, "metadata": metadata})

    if keep_from:
        retained_bytes = (keep_from / "chunks.jsonl").read_bytes()
        retained = read_json(keep_from / "corpus.json")
        if sha(retained_bytes) != retained["sha256"] or version == retained["version"]:
            raise ValueError("Invalid retained corpus or duplicate version")
        replaced = {row["metadata"]["property_name"] for row in rows}
        previous_assets = read_json(keep_from / "media-manifest.json")["images"]
        for line in retained_bytes.splitlines():
            row = json.loads(line)
            if row["metadata"]["property_name"] in replaced:
                continue
            for ref in row["metadata"].get("images", []):
                asset = previous_assets[ref["id"]]
                if any(asset[key] != ref[key] for key in ref) or used.setdefault(ref["id"], asset) != asset:
                    raise ValueError(f"Retained image reference mismatch: {ref['id']}")
            rows.append(row)

    for asset in used.values():
        check_asset(asset)
    raw = "".join(json_line(row) for row in rows).encode("utf-8")
    summary = {"version": version, "sha256": sha(raw), "count": len(rows), "images": len(used),
               "properties": sorted({row["metadata"]["property_name"] for row in rows})}
    output.mkdir(parents=True, exist_ok=False)
    (output / "chunks.jsonl").write_bytes(raw)
    (output / "corpus.json").write_text(json_line(summary), "utf-8", newline="\n")
    (output / "media-manifest.json").write_text(json_line({"version": version, "images": used}), "utf-8", newline="\n")
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("chunks_json", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--media-manifest", type=Path)
    parser.add_argument("--keep-other-properties-from", type=Path)
    args = parser.parse_args()
    result = stage(args.chunks_json, args.output, args.version, args.media_manifest, args.keep_other_properties_from)
    print(json.dumps(result, ensure_ascii=False))
