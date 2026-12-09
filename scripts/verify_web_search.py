"""Real provider + Pinecone retrieval checks; no production DB/LINE writes."""

import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC
from rag_service.pinecone_reader import PineconeReader
from rag_service.embeddings import SarashinaEmbedder
from rag_service.cloudflare_bge import CloudflareBgeEmbedder
from rag_service.cloud import OpenAIAdapter
from rag_service.evidence import evidence_hash

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/corpus/web-20261120-v2"
QUERIES = [
    ("floorplan", "ビ・ウェル久万川", "Aタイプの間取り図を画像で見せてください。"),
    ("area", "ビ・ウェル久万川", "Cタイプの専有面積と部屋の広さを教えてください。"),
    ("equipment", "ビ・ウェル久万川", "壁のHQパネルの断面図を見せてください。"),
    ("map", "ビ・ウェル鷹匠 ザ・レジデンス", "周辺地図と交通を教えてください。"),
    ("image", "ビ・ウェル鷹匠 ザ・レジデンス", "Bタイプの間取り画像を見たいです。"),
    ("excluded-property", "ビ・ウェル久万川", "和泉町の資料もありますか？"),
]


async def main():
    settings = Settings()
    reader = PineconeReader(settings)
    sarashina = SarashinaEmbedder(settings)
    bge = CloudflareBgeEmbedder(settings)
    openai = OpenAIAdapter(settings)
    expected = {
        r["id"]: r for r in map(json.loads, (OUT / "chunks.jsonl").read_text("utf-8").splitlines())
    }
    old_history = json.loads((ROOT / "packages/contracts/vector-history.json").read_text("utf-8"))
    old_binding = old_history["legacy"]
    old = old_history["bindings"][old_binding]
    results = []
    legacy = []
    try:
        for definition in RESEARCH_SPEC["models"]:
            model = definition["id"]
            names = await reader.property_names(model)
            assert set(names) == {"ビ・ウェル久万川", "ビ・ウェル鷹匠 ザ・レジデンス"}
            for topic, property_name, query in QUERIES:
                text = property_name + "の" + query
                if model == "sarashina3-embedding":
                    vector = await sarashina.embed(model, text)
                elif model == "BAAI/bge-m3":
                    collection_id, count = await reader.collection_fingerprint(model)
                    vector = await bge.embed(
                        model, text, collection_id=collection_id, corpus_count=count
                    )
                else:
                    vector = await openai.embed(model, text)
                data = await reader.query(model, vector, [property_name])
                ids = data["ids"][0]
                assert len(ids) == 5 and len(set(ids)) == 5
                assert all(r in expected for r in ids)
                assert all(m["property_name"] == property_name for m in data["metadatas"][0])
                restored = await reader.get_chunks(model, ids)
                for r in restored:
                    assert r["metadata"] == expected[r["chunk_id"]]["metadata"]
                figures = sum(len(m.get("images", [])) for m in data["metadatas"][0])
                if topic in {"floorplan", "image"}:
                    assert figures > 0, "IMAGE_REQUEST_WITHOUT_FIGURE"
                results.append(
                    {
                        "model": model,
                        "topic": topic,
                        "ids": ids,
                        "images": figures,
                        "properties": sorted({m["property_name"] for m in data["metadatas"][0]}),
                        "sources": [m["source_url"] for m in data["metadatas"][0]],
                        "distances": data["distances"][0],
                    }
                )
            backup = (
                ROOT
                / "backups/chroma/20261113T042915Z"
                / (old["models"][model]["index"] + ".jsonl")
            )
            # Resolve the old source's saved corpus identity after activating v2.
            row = json.loads(backup.read_text("utf-8").splitlines()[0])
            restored = (await reader.get_chunks_for_corpus(model, [row["id"]], old_binding))[0]
            assert restored["metadata"] == row["metadata"]
            a = row["metadata"]
            b = restored["metadata"]
            assert evidence_hash(
                a["source_text"], a.get("property_name"), "rag-answer-v7"
            ) == evidence_hash(
                b["source_text"], b.get("property_name"), "rag-answer-v7", b.get("images", [])
            )
            legacy.append(
                {"model": model, "namespace": old["namespace"], "old_text_and_hash_unchanged": True}
            )
        report = {
            "checked_at": datetime.now(UTC).isoformat(),
            "retrieval_cases": results,
            "legacy_cases": legacy,
            "passed": True,
            "production_database_writes": False,
            "line_messages_sent": False,
        }
        (OUT / "search-verification.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", "utf-8"
        )
        print(
            json.dumps(
                {
                    "passed": True,
                    "retrieval_cases": len(results),
                    "old_namespace_checks": len(legacy),
                }
            )
        )
    finally:
        await reader.close()
        await sarashina.close()
        await bge.close()
        await openai.close()


if __name__ == "__main__":
    asyncio.run(main())
