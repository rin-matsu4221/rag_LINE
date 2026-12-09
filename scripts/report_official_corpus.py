"""Combine the audit artifacts of the isolated official-web candidate."""

import json
from collections import Counter
from datetime import UTC, datetime

from rebuild_official_corpus import OUT, ROOT, VERSION, read, save_json, sha


def main():
    target = OUT.parent / VERSION
    editorial = read("editorial-verification.json")["report"]
    ledger = read("http-ledger.json")
    images = read("images-reviewed.json")
    staged = json.loads((target / "corpus.json").read_text("utf-8"))
    stage_files = ("chunks.jsonl", "corpus.json", "media-manifest.json")
    check = {"editorial_sha256": sha((OUT / "chunks.json").read_bytes()),
             "files": {name: sha((target / name).read_bytes()) for name in stage_files}}
    if check["files"]["chunks.jsonl"] != staged["sha256"] or check["editorial_sha256"] != editorial["chunks_sha256"]:
        raise ValueError("CANDIDATE_LOCAL_HASH_MISMATCH")
    for row in ledger:
        if "path" in row and sha((OUT / row["path"]).read_bytes()) != row["sha256"]:
            raise ValueError("ARCHIVED_HTML_HASH_MISMATCH")
    baseline = read("baseline.json")
    if sha((ROOT / "packages/contracts/vector-store.json").read_bytes()) != baseline["manifest_sha256"]:
        raise ValueError("ACTIVE_MANIFEST_CHANGED")

    def load(name):
        return json.loads((target / name).read_text("utf-8")) if (target / name).exists() else None

    capacity = load("pinecone-capacity.json")
    verification = load("vector-verification.json")
    progress = load("registration-progress.json")
    search = load("search-evaluation.json")
    line = load("line-payload-verification.json")
    asset_check = load("asset-verification.json")
    phases = {"http_ledger": len(ledger), "editorial_staged": staged["count"],
              "capacity_passed": bool(capacity and capacity["combined_upper_estimate_bytes"] < capacity["limit_bytes"]),
              "vector_models_verified": len(verification["models"]) if verification else 0,
              "search_pairs": len(search["cases"]) if search else 0,
              "line_payloads_verified": len(line["cases"]) if line else 0}
    inventory = load("pinecone-before.json") or []
    namespace = VERSION + "-" + staged["sha256"][:8]
    states = (progress or {}).get("models", {})
    for model, state in states.items():
        registered = max(state.get("initial_namespace_records", 0), state.get("confirmed_upserted_records", 0))
        state.update(confirmed_registered=registered, not_confirmed_registered=staged["count"] - registered)
    links = read("plan-link-review.json")
    variants = json.loads((target / "media-manifest.json").read_text("utf-8"))["images"]
    report = {
        "checked_at": datetime.now(UTC).isoformat(),
        "candidate": {"version": VERSION, "namespace": namespace, "active": False, **check},
        "baseline": baseline,
        "phases": phases,
        "acquisition": {"by_property": {slug: dict(Counter(str(r["status"]) for r in ledger if r["slug"] == slug))
                                         for slug in ("kumagawa", "takajo")},
                        "exclusions": [r for r in ledger if not r["accepted"]],
                        "plan_link_candidates": links,
                        "rendered_dom_used": False,
                        "static_evidence": "Accepted HTML has main-body content and document/image references. No browser rendering was used.",
                        "image_requests_failed": len(read("image-failures.json"))},
        "editorial": {**editorial, "image_counts_by_review": dict(Counter(i["review"] for i in images)),
                      "asset_verification": asset_check,
                      "ocr_candidates_new_images": sum(i["status"] == "captured" for i in read("ocr-ledger.json")),
                      "unlinked_approved_images": [i["id"] for i in images
                          if not i["review"].startswith("excluded") and i["id"] not in variants],
                      "linked_images_with_verified_transcription": sum(
                            bool(i["verified_text"]) for i in images if i["id"] in variants),
                      "source_conflict": {
                          "source_url": "https://www.kano-kensetsu.com/bewell/kochi/takajo-theresidence/location.html",
                          "subject": "高知城前バス停",
                          "map_caption": "徒歩6分（約470m）",
                          "life_information_table": "徒歩4分（約470m）",
                          "handling": "Both official values retained separately. Comparison uses the tram stop with 430m, not the bus stop."}},
        "capacity": capacity, "prewrite_indexes": len(inventory), "registration": states,
        "readback": verification, "search_summary": search["summary"] if search else None,
        "line_payload": {"cases": len(line["cases"]), "scope": line["scope"],
                         "required_images_omitted_from_test_payloads": sum(
                              len(c.get("omittedRequiredImageIds", [])) for c in line["cases"])} if line else None,
        "input_limits": {
            "sarashina_tokens": 8000, "openai_tokens": 8192, "cloudflare_bge_conservative_tokens": 512,
            "validation": "BGE tokenizer measured without truncation; 480-token ceiling. UTF-8 byte bound for short Sarashina and OpenAI texts. All four providers received the full document; BGE requested truncate_inputs=false.",
            "max_bge_tokens": editorial["longest_bge_tokens"], "max_utf8_bytes": editorial["max_utf8_bytes"],
            "references": ["https://docs.sarashina.ai/models",
                           "https://developers.openai.com/api/docs/guides/embeddings",
                           "https://developers.cloudflare.com/workers-ai/models/bge-m3/",
                           "https://developers.cloudflare.com/ai-search/configuration/models/supported-models/"]},
        "production_changed": False, "line_sent": False, "generated_answers_used": False,
        "artifacts": {
            "input": (OUT / "input-provenance.json").as_posix(),
            "http_ledger": (OUT / "http-ledger.json").as_posix(),
            "raw_html": (OUT / "pages").as_posix(),
            "original_images": (OUT / "images").as_posix(),
            "ocr_ledger": (OUT / "ocr-ledger.json").as_posix(),
            "editorial": (OUT / "chunks.json").as_posix(),
            "page_to_chunk_provenance": (OUT / "editorial-verification.json").as_posix(),
            **{key: (target / file).as_posix() for key, file in (
                ("staged_chunks", "chunks.jsonl"), ("image_inventory", "images.json"),
                ("candidate_media_manifest", "media-manifest.json"), ("asset_verification", "asset-verification.json"),
                ("vector_verification", "vector-verification.json"),
                ("search_criteria", "search-cases.json"), ("search_evaluation", "search-evaluation.json"),
                ("line_payload", "line-payload-verification.json")) if (target / file).exists()}
        }
    }
    report["completed_requested_verification"] = bool(
        phases["http_ledger"] and phases["editorial_staged"] and phases["capacity_passed"]
        and phases["vector_models_verified"] == 4 and search and line and asset_check
    )
    if not report["completed_requested_verification"]:
        report["resume_from"] = ("vector registration and readback" if not verification
                                 else "paired search" if not search else "LINE payload verification")
    save_json(target / "report.json", report)
    print(phases)


if __name__ == "__main__":
    main()
