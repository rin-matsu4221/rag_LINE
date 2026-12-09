"""Build and audit editorial chunks from the separately archived official HTML."""

import json
import re
from collections import defaultdict
from pathlib import Path
from urllib.parse import urljoin

from bs4 import Tag
from tokenizers import Tokenizer

from rebuild_official_corpus import OUT, ROOT, VERSION, body, image_url, read, read_inputs, save_json, sha

TOKENIZER = Path("S:/MyProjects/Okamura/tools/tokenizers/bge-m3/tokenizer.json")
NAV = ".eq_nav,.navList_page,.type-nav,.plan-nav,.page-nav,#news,.pagination,.breadcrumb"
DECORATIONS = {11, 17, 24, 31, 32}
# Values legible on the new-image review sheets. Preserve the labels and units together.
FIGURES = {
    12: "断面イメージ\n35mm溝幅\n中空層6mm\n引違い窓\nたてすべり出し窓",
    19: "3人家族\n3日分想定",
    38: "住棟部分\n基礎部\n地盤面\n約23.00m\nコンクリート杭9本\n支持地盤",
}
PAGE_NAMES = {
    "index": "物件の紹介", "concept": "コンセプト", "location": "周辺環境と交通",
    "design": "外観と敷地", "skylounge": "共用スカイラウンジ", "plan": "間取りと住戸プラン",
    "outline": "物件と分譲の概要", "equipment": "住宅設備", "equipment02": "住宅設備",
    "equipment03": "浴室と洗面の設備", "quality": "収納と生活環境",
    "quality02": "省エネと断熱", "quality03": "防犯設備", "quality04": "建物の構造",
    "disaster-prevention": "防災対策",
}


def visible(node):
    if node is None:
        return ""
    # Preserve inline number/unit pairs; use line breaks only where the HTML breaks.
    return "\n".join(re.sub(r"[\t \u3000]+", " ", line).strip()
                     for line in node.get_text().splitlines() if line.strip())


def heading_text(node):
    value = visible(node)
    if not value and node.find("img"):
        value = node.find("img").get("alt", "").strip()
    return value


def table_groups(table):
    rows = []
    carried = {}
    headers = {}
    for tr in table.find_all("tr"):
        cells = tr.find_all(["td", "th"], recursive=False)
        if not cells:
            continue
        values, col = [], 0
        for cell in cells:
            while col in carried:
                value, remaining = carried[col]
                values.append((col, value, False))
                if remaining == 1:
                    del carried[col]
                else:
                    carried[col] = (value, remaining - 1)
                col += 1
            value = visible(cell)
            cols = int(cell.get("colspan", 1))
            if int(cell.get("rowspan", 1)) > 1:
                for i in range(cols):
                    carried[col+i] = (value, int(cell["rowspan"]) - 1)
            values.append((col, value, cell.name == "th"))
            col += cols
        if all(c.name == "th" for c in cells):
            headers.update({i: value for i, value, _ in values if value})
            continue
        parts = [f"{headers[i]}：{value}" if i in headers and not is_heading else value
                 for i, value, is_heading in values if value]
        if parts:
            rows.append("｜".join(parts))
    return rows


def image_assets():
    items = read("images.json")
    pending = [i for i in items if i["review"] == "pending"]
    if len(pending) != 40:
        raise ValueError("IMAGE_REVIEW_SET_CHANGED")
    # Exact SHA identities anchor the numbered sheet independently of acquisition order.
    checked = {12: "4d2d52a0a461", 19: "83f40d9f8ca0", 38: "fd221a293965"}
    for n, prefix in checked.items():
        if not pending[n]["sha256"].startswith(prefix):
            raise ValueError("IMAGE_REVIEW_ID_MISMATCH")
    for n, item in enumerate(pending):
        item["review"] = "excluded-decoration" if n in DECORATIONS else "visual-identity-checked"
        item["verified_text"] = FIGURES.get(n, "")
        item["review_sheet"] = {"file": f"new-images-{n//25:02}.jpg", "position": n}
    media, by_source = {}, {}
    for item in items:
        if sha((ROOT / item["original"]).read_bytes()) != item["sha256"]:
            raise ValueError("ORIGINAL_HASH_CHANGED")
        if item["review"].startswith("excluded"):
            continue
        for key, hash_key in (("display_path", "display_sha256"), ("preview_path", "preview_sha256")):
            path = ROOT / "apps/web/public" / item[key].lstrip("/")
            if sha(path.read_bytes()) != item[hash_key]:
                raise ValueError("IMAGE_HASH_CHANGED")
        first = item["sources"][0]
        title = next((s["caption"] or s["alt"] for s in item["sources"] if s["caption"] or s["alt"]), "")
        media[item["id"]] = {k: item[k] for k in ("id", "sha256", "display_sha256", "display_path", "preview_path")}
        media[item["id"]].update(title=title or Path(first["image_url"]).stem, source_url=first["source_url"])
        for source in item["sources"]:
            by_source[source["source_url"], source["image_url"]] = item
    save_json(OUT / "images-reviewed.json", items)
    return media, by_source


def build():
    _, inputs = read_inputs()
    if inputs != read("input-provenance.json"):
        raise ValueError("INPUT_URL_LIST_CHANGED")
    tokenizer = Tokenizer.from_file(str(TOKENIZER))
    tokenizer.no_truncation()
    media, image_by_source = image_assets()
    proofs, excluded, raw_chunks, page_counts, alternative_links = [], [], [], {}, {}
    pages = read("http-ledger.json")
    versions = json.loads((ROOT / "packages/contracts/vector-store.json").read_text("utf-8"))
    save_json(OUT / "baseline.json", {"namespace": versions["namespace"],
        "version": versions.get("corpus_version"), "model_dimensions": {
          k: v["dimensions"] for k,v in versions["models"].items()},
        "manifest_sha256": sha((ROOT / "packages/contracts/vector-store.json").read_bytes())})
    for page in pages:
        if not page["accepted"]:
            continue
        url, prop = page["final_url"], page["property_name"]
        main = body(page)
        stem = Path(url).stem
        if stem == "plan":
            alternative_links[page["slug"]] = sorted({
                urljoin(url, node["href"]) for node in main.find_all("a", href=True)
                if re.fullmatch(r"plan_[a-z]+\.html", node["href"])
            })
        for line_break in main.find_all("br"):
            line_break.replace_with("\n")
        for node in main.select(NAV):
            node.decompose()
        topic = PAGE_NAMES.get(stem, "住戸プラン")
        start = len(raw_chunks)
        heading = {}
        page_text = visible(main)

        def figures(node):
            found = {}
            for img in node.find_all("img"):
                item = image_by_source.get((url, image_url(img, url)))
                if item:
                    found[item["id"]] = item
            return list(found.values())

        def add(lines, headings, images=(), *, origin="html"):
            labels = list(dict.fromkeys(label for label in headings if label))
            content = "\n".join(s.strip() for s in lines if s and s.strip())
            if not content:
                return
            label = next((h.replace("\n", "") for h in reversed(labels) if len(h) <= 64), topic)
            if not re.search("[ぁ-んァ-ヶ一-龠]", label):
                label = topic
            context = (f"{prop}の{topic}です。" if label == topic
                       else f"{prop}の{topic}のうち、「{label}」を説明しています。")
            source = "\n".join([*labels, content])
            text = context + "\n" + source
            tokens = len(tokenizer.encode(text).ids)
            if tokens > 480 or len(text.encode("utf-8")) > 7600:
                excluded.append({"url": url, "source_text": source, "reason": "semantic_unit_above_token_budget",
                                 "bge_tokens": tokens})
                return
            raw_chunks.append({"source_text": source, "context": context, "retrieval_text": text,
                               "metadata": {"property_name": prop, "source_urls": [url],
                                            "image_ids": [i["id"] for i in images]},
                               "provenance": [{"url": url, "page_sha256": page["sha256"], "origin": origin,
                                               "bge_tokens": tokens}]})

        if stem.startswith("plan_"):
            plan = main.select_one(".plan-a-d-inner,.type-wrap")
            if plan:
                title_node = plan.find("h3") or main.find("h3")
                label = heading_text(title_node) if title_node else ""
                fields = [visible(plan.select_one(".room"))]
                for item in plan.select(".room-area-item"):
                    fields.append("｜".join(filter(None, (visible(item.find("dt")), visible(item.find("dd"))))))
                figure_zone = plan.select_one(".type-madori-area") or plan
                images = figures(figure_zone)
                add(fields, [label], images)
                for image in images:
                    if image["verified_text"]:
                        add([image["verified_text"]], [label], [image], origin="image-transcription")
                if title_node and title_node not in list(plan.descendants):
                    title_node.decompose()
                plan.decompose()

        group, group_labels, group_images = [], [], {}
        def flush():
            if group:
                add(group, group_labels, group_images.values())
            group.clear()
            group_images.clear()
            group_labels.clear()

        for node in main.find_all(["h1","h2","h3","h4","h5","h6","p","table","dl","ul","ol","figcaption"]):
            if node.find_parent(["table","dl","ul","ol","p"]):
                continue
            if node.name[0] == "h":
                flush()
                rank = int(node.name[1])
                heading = {k:v for k,v in heading.items() if k < rank}
                heading[rank] = heading_text(node)
                continue
            if node.name in ("ul","ol") and all(li.find("a") and visible(li) == visible(li.find("a"))
                                                  for li in node.find_all("li", recursive=False)):
                continue
            labels = [v for v in heading.values() if v]
            text = visible(node)
            if node.name == "table":
                flush()
                rows = table_groups(node)
                after = node.find_next_sibling()
                note = visible(after) if isinstance(after, Tag) and visible(after).startswith(("※","注：","注記")) else ""
                refs = figures(node)
                if stem == "location" and labels and labels[-1] == "交通機関":
                    refs.extend(item for item in figures(main)
                                if any(re.search(r"周辺地図|案内地図|ロケーションマップ|location.map|lo_map", s["alt"]+" "+s["image_url"], re.I)
                                       for s in item["sources"] if s["source_url"] == url))
                refs = list({i["id"]: i for i in refs}.values())
                for offset in range(0, len(rows), 3):
                    add([*rows[offset:offset+3], note], labels, refs)
                continue
            if not text or re.fullmatch(r"(?i)(VIEW MORE|MORE|詳細を見る|来場予約|資料請求|トップへ|次へ|前へ)", text):
                continue
            parent = node.parent
            # A card with one heading/text block gives a direct image association.
            for _ in range(3):
                if parent is None or parent.name in ("main","section","body"):
                    break
                if len(parent.find_all(["h2","h3","h4","h5","h6"])) > 1 or len(parent.find_all("p")) > 3:
                    break
                for item in figures(parent):
                    group_images[item["id"]] = item
                parent = parent.parent
            if not group:
                group_labels[:] = labels
            group.append(text)
        flush()
        for (page_url, _), item in image_by_source.items():
            if page_url != url or not item["verified_text"]:
                continue
            if any(item["id"] in c["metadata"]["image_ids"] and
                   item["verified_text"] in c["source_text"] for c in raw_chunks[start:]):
                continue
            if stem.startswith("plan_"):
                continue
            source = next(s for s in item["sources"] if s["source_url"] == url)
            label = source["caption"] or source["alt"]
            if label or len(item["verified_text"]) >= 12:
                add([item["verified_text"]], [label], [item], origin="image-transcription")
        page_counts[url] = len(raw_chunks) - start
        if not page_text:
            excluded.append({"url": url, "reason": "empty_static_main_requires_render"})
    grouped = defaultdict(list)
    for row in raw_chunks:
        grouped[row["source_text"]].append(row)
    chunks, merged = [], []
    for source, rows in grouped.items():
        if len({r["metadata"]["property_name"] for r in rows}) > 1:
            excluded.append({"source_text": source, "reason": "cross_property_exact_match_with_original_headings",
                             "sources": [p for r in rows for p in r["provenance"]]})
            continue
        row = rows[0]
        for other in rows[1:]:
            for key in ("source_urls", "image_ids"):
                row["metadata"][key] = list(dict.fromkeys(row["metadata"][key] + other["metadata"][key]))
            row["provenance"].extend(other["provenance"])
        if len(rows) > 1:
            merged.append({"source_sha256": sha(source.encode()), "occurrences": len(rows),
                           "urls": row["metadata"]["source_urls"]})
        proofs.append({"source_sha256": sha(source.encode()), "sources": row.pop("provenance")})
        chunks.append(row)
    output = OUT / "chunks.json"
    save_json(output, chunks)
    reread = read("chunks.json")
    assert all(c["retrieval_text"] == c["context"]+"\n"+c["source_text"] and
               all(r"\n" not in c[k] for k in ("retrieval_text","context","source_text")) for c in reread)
    assert len({c["metadata"]["property_name"] for c in reread}) == 2
    save_json(OUT / "media-manifest.json", {"version": VERSION, "images": media})
    report = {"candidate": VERSION, "pages": page_counts, "retained_chunks": len(chunks),
              "property_counts": {n: sum(c["metadata"]["property_name"] == n for c in chunks)
                                  for n in sorted({c["metadata"]["property_name"] for c in chunks})},
              "chunks_with_image": sum(bool(c["metadata"]["image_ids"]) for c in chunks),
              "approved_images": len(media), "linked_images": len({i for c in chunks for i in c["metadata"]["image_ids"]}),
              "verified_image_transcriptions": sum(bool(i["verified_text"]) for i in read("images-reviewed.json") if i["id"] in media),
              "merged_groups": merged, "held": excluded, "chunks_sha256": sha(output.read_bytes()),
              "longest_bge_tokens": max(len(tokenizer.encode(c["retrieval_text"]).ids) for c in chunks),
              "max_utf8_bytes": max(len(c["retrieval_text"].encode()) for c in chunks)}
    save_json(OUT / "editorial-verification.json", {"report": report, "chunk_provenance": proofs})
    save_json(OUT / "plan-link-review.json", alternative_links)
    print({k: v for k,v in report.items() if k not in ("merged_groups","held","pages")})


if __name__ == "__main__":
    build()
