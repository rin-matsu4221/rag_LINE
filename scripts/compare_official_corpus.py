"""Compare two explicit Pinecone namespaces with identical query vectors."""

import argparse
import asyncio
import hashlib
import json
import unicodedata
from datetime import UTC, datetime
from pathlib import Path

from rag_service.cloudflare_bge import CloudflareBgeEmbedder
from rag_service.cloud import OpenAIAdapter
from rag_service.embeddings import SarashinaEmbedder
from rag_service.pinecone_reader import PineconeReader
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC, ROOT

K = "ビ・ウェル久万川"
T = "ビ・ウェル鷹匠 ザ・レジデンス"
PREFIX = "https://www.kano-kensetsu.com/bewell/kochi/"


def evidence(prop, page, terms, figures=()):
    return {"property_name": prop, "source_url": PREFIX + ("kumagawa/" if prop == K else "takajo-theresidence/") + page,
            "terms": list(terms), "required_image_ids": list(figures)}


K_PLAN = evidence(K, "plan_a.html", ["67.07", "m²", "3LDK"], ["fig-af2c756e126ea6c27fd61de8"])
T_PLAN = evidence(T, "plan_b.html", ["72.91", "m²", "3LDK", "備蓄倉庫"], ["fig-f5591ea69b677b6898698ea6"])
K_LOCATION = evidence(K, "location.html", ["高知", "駅", "徒歩8分", "640m"], ["fig-d577564e484b7e179535c03b"])
T_LOCATION = evidence(T, "location.html", ["高知城前", "電停", "徒歩6分", "430m"], ["fig-83aa94e7709a7b46175d3a11"])
CASES = [
    ("kumagawa-plan", f"{K}のAタイプは何LDKで、住居専有面積は何㎡ですか。間取り図も見せてください。", [K_PLAN]),
    ("takajo-plan", f"{T}のBタイプの広さと備蓄倉庫の有無は。間取り図も見せてください。", [T_PLAN]),
    ("kumagawa-equipment", f"{K}のキッチンにある静音シンクの特徴を教えてください。写真も見たいです。",
     [evidence(K, "equipment02.html", ["静音シンク", "大きな鍋", "奥行き"], ["fig-d4eba13338218b8361384332"])]),
    ("takajo-equipment", f"{T}の静音シンクはどういう設備ですか。写真も見たいです。",
     [evidence(T, "equipment.html", ["静音シンク", "大きな鍋", "奥行き"], ["fig-be40a8524191debd9454f3bf"])]),
    ("kumagawa-access", f"{K}からJR高知駅までの徒歩分数・距離と周辺地図を教えてください。", [K_LOCATION]),
    ("takajo-access", f"{T}から高知城前電停までの徒歩分数・距離と周辺地図を教えてください。", [T_LOCATION]),
    ("compare-plans", f"{K}のAタイプと{T}のBタイプの住居専有面積と間取り図を比較してください。", [K_PLAN, T_PLAN]),
    ("compare-access", f"{K}からJR高知駅、{T}から高知城前電停への徒歩時間と距離を比べてください。", [K_LOCATION, T_LOCATION]),
    ("kumagawa-disaster", f"{K}の共用部に救命用のAEDはありますか。写真・図も確認できますか。",
     [evidence(K, "disaster-prevention.html", ["共用部", "AED", "設置"], ["fig-a5e16f1fb76ac026f69473ee"])]),
]


def read(path):
    return json.loads(path.read_text("utf-8"))


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", "utf-8")


def normalized(text):
    return "".join(unicodedata.normalize("NFKC", text).casefold().split())


def assess(data, expected):
    names = {e["property_name"] for e in expected}
    hits = []
    for rank, (record, metadata, distance) in enumerate(zip(data["ids"][0], data["metadatas"][0],
                                                            data["distances"][0], strict=True), 1):
        hits.append({"id": record, "rank": rank, "distance": distance, "property_name": metadata["property_name"],
                     "source_url": metadata["source_url"], "source_urls": metadata.get("source_urls", [metadata["source_url"]]),
                     "image_refs": metadata.get("images", []), "source_text": metadata["source_text"]})
    findings = []
    for rule in expected:
        records = []
        for hit in hits:
            if rule["property_name"] != hit["property_name"]:
                continue
            source = normalized(hit["source_text"])
            matched = [term for term in rule["terms"] if normalized(term) in source]
            images = [image for image in rule["required_image_ids"] if image in {i["id"] for i in hit["image_refs"]}]
            official = rule["source_url"] in hit["source_urls"]
            records.append({"rank": hit["rank"], "matched_terms": matched, "official_source": official,
                            "representative_source_matches": hit["source_url"] == rule["source_url"], "matched_images": images,
                            "complete": official and matched == rule["terms"] and images == rule["required_image_ids"]})
        text_ranks = [r["rank"] for r in records if r["official_source"] and r["matched_terms"] == rule["terms"]]
        ranks = [r["rank"] for r in records if r["complete"]]
        findings.append({"expected": rule, "first_text_rank": next(iter(text_ranks), None),
                         "first_full_rank": next(iter(ranks), None), "matches": records})
    return {"hits": hits, "checks": findings,
            "wrong_property_ranks": [h["rank"] for h in hits if h["property_name"] not in names],
            "complete_count": sum(r["first_full_rank"] is not None for r in findings)}


def summarize(results):
    summaries = []
    for model in (m["id"] for m in RESEARCH_SPEC["models"]):
        rows = [item for item in results if item["model"] == model]
        summary = {"model": model, "target_evidence": sum(len(r["expected"]) for r in rows)}
        for key in ("current", "candidate"):
            evaluations = [check for r in rows for check in r[key]["checks"]]
            for c in evaluations:
                same_source = [m for m in c["matches"] if m["official_source"]]
                terms = {term for m in same_source for term in m["matched_terms"]}
                images = {image for m in same_source for image in m["matched_images"]}
                c["evidence_split_across_hits_also_counted"] = (
                    terms == set(c["expected"]["terms"]) and images == set(c["expected"]["required_image_ids"])
                )
            summary[key] = {"text_hits": sum(c["first_text_rank"] is not None for c in evaluations),
                            "full_hits": sum(c["first_full_rank"] is not None for c in evaluations),
                            "full_hits_allowing_split": sum(c["evidence_split_across_hits_also_counted"] for c in evaluations),
                            "wrong_property_hits": sum(len(r[key]["wrong_property_ranks"]) for r in rows)}
        summaries.append(summary)
    return summaries


async def compare(folder):
    baseline_path = ROOT / "packages/contracts/vector-store.json"
    reference = read(folder.parent / f"{folder.name}-editorial" / "baseline.json")
    if hashlib.sha256(baseline_path.read_bytes()).hexdigest() != reference["manifest_sha256"]:
        raise ValueError("BASELINE_CHANGED_DURING_WORK")
    active = read(baseline_path)
    candidate = read(folder / "vector-store.json")
    verified = read(folder / "vector-verification.json")
    if not verified["all_verified"] or active["namespace"] == candidate["namespace"]:
        raise ValueError("UNVERIFIED_OR_ACTIVE_CANDIDATE")
    criteria = read(folder / "search-cases.json")
    settings = Settings()
    readers = {key: PineconeReader(settings) for key in ("current", "candidate")}
    readers["current"].binding = active
    readers["candidate"].binding = candidate
    sarashina, bge, openai = SarashinaEmbedder(settings), CloudflareBgeEmbedder(settings), OpenAIAdapter(settings)
    results = []
    try:
        for model in (m["id"] for m in RESEARCH_SPEC["models"]):
            for reader in readers.values():
                assert set(await reader.property_names(model)) == {K, T}
            for case in criteria:
                if model == "sarashina3-embedding":
                    vector = await sarashina.embed(model, case["query"])
                elif model == "BAAI/bge-m3":
                    vector = (await bge.embed_for_verification([case["query"]], refuse_truncation=True))[0]
                else:
                    vector = await openai.embed(model, case["query"])
                found = await asyncio.gather(*(reader.query(model, vector, case["properties"]) for reader in readers.values()))
                results.append({"model": model, **case, **{name: assess(data, case["expected"])
                               for name, data in zip(readers, found, strict=True)}})
                write(folder / "search-evaluation-progress.json", results)
            print({"checked_model": model, "questions": len(criteria)}, flush=True)
        write(folder / "search-evaluation.json", {"checked_at": datetime.now(UTC).isoformat(),
              "namespaces": {"current": active["namespace"], "candidate": candidate["namespace"]},
              "top_k": 5, "metric": "cosine", "matching": "casefold and Unicode NFKC; all terms, URL and image IDs within one hit",
              "summary": summarize(results), "cases": results})
        print({"complete": True, "pairs": len(results)}, flush=True)
    finally:
        for reader in readers.values():
            await reader.close()
        for provider in [sarashina, bge, openai]:
            await provider.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--prepare", action="store_true")
    parser.add_argument("--summarize", action="store_true")
    args = parser.parse_args()
    if args.prepare:
        path = args.directory / "search-cases.json"
        if path.exists():
            raise ValueError("SEARCH_CRITERIA_ALREADY_FROZEN")
        write(path, [{"case_id": key, "query": query,
                      "properties": list(dict.fromkeys(item["property_name"] for item in expected)),
                      "expected": expected} for key, query, expected in CASES])
    elif args.summarize:
        path = args.directory / "search-evaluation.json"
        previous = read(path)
        previous["summary"] = summarize(previous["cases"])
        write(path, previous)
    else:
        try:
            asyncio.run(compare(args.directory))
        except Exception as error:
            print(json.dumps({"status": "comparison_failed", "error_type": type(error).__name__}))
            raise SystemExit(1) from None

