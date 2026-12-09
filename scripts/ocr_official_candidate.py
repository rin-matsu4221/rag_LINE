"""Save OCR suggestions for newly inspected images separately from search evidence."""
import subprocess
from concurrent.futures import ThreadPoolExecutor

from prepare_web_corpus import TESS
from rebuild_official_corpus import OUT, ROOT, VERSION, read, save_json, sha


def main():
    items = read("images-reviewed.json")
    folder = OUT / "ocr"
    folder.mkdir(exist_ok=True)
    fresh = [i for i in items if i.get("review_sheet") and not i["review"].startswith("excluded")]

    def extract(item):
        path = ROOT / item["original"]
        if sha(path.read_bytes()) != item["sha256"]:
            raise ValueError("OCR_IMAGE_HASH_CHANGED")
        file = folder / f"{item['id']}.txt"
        try:
            result = subprocess.run([str(TESS), str(path), "stdout", "-l", "jpn+eng", "--psm", "11"],
                                    capture_output=True, timeout=45, check=True)
        except (subprocess.SubprocessError, OSError) as error:
            return {"id": item["id"], "status": type(error).__name__}
        file.write_bytes(result.stdout)
        return {"id": item["id"], "status": "captured", "path": file.relative_to(ROOT).as_posix(),
                "original_sha256": item["sha256"], "ocr_sha256": sha(result.stdout)}

    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(extract, fresh))
    save_json(OUT / "ocr-ledger.json", results)
    lookup = {i["id"]: i["path"] for i in results if i["status"] == "captured"}
    for item in items:
        if item["id"] in lookup:
            item["ocr_candidate"] = lookup[item["id"]]
    save_json(OUT.parent / VERSION / "images.json", items)
    print({"ocr_candidates": len(lookup), "not_captured": len(results) - len(lookup)})


if __name__ == "__main__":
    main()
