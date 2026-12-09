"""Verify current candidate media and archive renditions outside its manifest."""
import json
import re

from rebuild_official_corpus import OUT, PUBLIC, ROOT, VERSION, read, save_json, sha


def main():
    target = OUT.parent / VERSION
    inventory = json.loads((target / "images.json").read_text("utf-8"))
    assets = json.loads((target / "media-manifest.json").read_text("utf-8"))["images"]
    approved = {i["id"]: i for i in inventory}
    archived = OUT / "unlinked-renditions"
    archived.mkdir(exist_ok=True)
    valid_pages = {r["final_url"] for r in read("http-ledger.json") if r["accepted"]}
    for line in (target / "chunks.jsonl").read_text("utf-8").splitlines():
        row = json.loads(line)
        meta = row["metadata"]
        if row["document"] != meta["context"] + "\n" + meta["source_text"] or r"\n" in row["document"]:
            raise ValueError("STAGED_DOCUMENT_MISMATCH")
        if meta["source_url"] != meta["source_urls"][0] or not set(meta["source_urls"]) <= valid_pages:
            raise ValueError("UNVERIFIED_STAGED_URL")
        for ref in meta["images"]:
            item = approved[ref["id"]]
            if not set(meta["source_urls"]) & {s["source_url"] for s in item["sources"]}:
                raise ValueError("IMAGE_NOT_ON_CITED_PAGE")
            if any(assets[ref["id"]][key] != ref[key] for key in ref):
                raise ValueError("STAGED_IMAGE_HASH_MISMATCH")
    for item in inventory:
        if sha((ROOT / item["original"]).read_bytes()) != item["sha256"]:
            raise ValueError("ORIGINAL_HASH_MISMATCH")
        for key, suffix, check in (("display_path", ".jpg", "display_sha256"),
                                   ("preview_path", "-preview.jpg", "preview_sha256")):
            if key not in item:
                continue
            name = item["sha256"] + suffix
            if not re.fullmatch(r"[0-9a-f]{64}(?:-preview)?\.jpg", name):
                raise ValueError("INVALID_CANDIDATE_IMAGE_NAME")
            linked = item["id"] in assets
            original_path = f"/corpus-assets/{VERSION}/{name}"
            archive_path = (archived / name).relative_to(ROOT).as_posix()
            if item[key] not in ({original_path} if linked else {original_path, archive_path}):
                raise ValueError("RENDITION_PATH_MISMATCH")
            source = PUBLIC / name
            destination = archived / name
            current = source if linked or source.exists() else destination
            if sha(current.read_bytes()) != item[check]:
                raise ValueError("RENDITION_HASH_MISMATCH")
            if not linked:
                if source.exists():
                    if destination.exists():
                        raise ValueError("ARCHIVE_DESTINATION_EXISTS")
                    source.rename(destination)
                item[key] = archive_path
    save_json(target / "images.json", inventory)
    files = list(PUBLIC.glob("*.jpg"))
    if len(files) != 2 * len(assets):
        raise ValueError("CANDIDATE_PUBLIC_FILE_COUNT_MISMATCH")
    save_json(target / "asset-verification.json", {
        "linked_assets": len(assets), "public_files": len(files),
        "public_bytes": sum(p.stat().st_size for p in files),
        "originals_verified": len(inventory), "unlinked_renditions_archived": len(list(archived.glob("*.jpg"))),
        "all_chunk_image_associations_on_declared_source_page": True,
    })


if __name__ == "__main__":
    main()
