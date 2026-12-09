"""Build deterministic chunks from acquired HTML and explicitly reviewed figure text.

Run with GET/Okamura's preprocessing environment; neither reference project is modified.
OCR candidates are never consumed by this builder.
"""

import html
import json
import re
from datetime import UTC, datetime
from pathlib import Path

from bs4 import BeautifulSoup
from PIL import Image
from prepare_web_corpus import ROOT, OUT, PUBLIC, VERSION, sha, save_json, page_data

# Contact sheets 00..22 were visually inspected. Exclude decoration/navigation and
# loan advertisements (not property specifications). Originals stay in the archive.
EXCLUDED = {
    1,
    2,
    3,
    10,
    13,
    14,
    15,
    16,
    17,
    44,
    45,
    48,
    53,
    54,
    57,
    102,
    103,
    104,
    106,
    107,
    110,
    118,
    121,
    124,
    126,
    128,
    129,
    164,
    165,
    166,
    168,
    169,
    172,
    173,
    175,
    177,
    180,
    183,
    186,
    189,
    191,
    238,
    261,
    262,
    263,
    272,
    273,
    275,
    276,
    277,
    278,
    280,
    281,
    282,
    283,
    284,
    285,
    286,
}
# Only these characters/values were checked against the original figure. No
# automatic OCR transcription is promoted to evidence.
TRANSCRIPTIONS = {
    49: "洋室1：4.0帖。洋室2：6.6帖。洋室3：6.0帖。リビング・ダイニング：10.4帖。キッチン：3.6帖。WIC、CL、洗面室、トイレ、UB（1418）、バルコニー。CL＝クローゼット、WIC＝ウォークインクローゼット。",
    55: "洋室1：4.0帖。洋室2：6.6帖。洋室3：6.0帖。リビング・ダイニング：10.2帖。キッチン：3.5帖。WIC、CL、洗面室、トイレ、UB（1418）、バルコニー。CL＝クローゼット、WIC＝ウォークインクローゼット。",
    58: "洋室1：5.0帖。洋室2：7.0帖。洋室3：4.6帖。リビング・ダイニング：15.6帖。キッチン：3.7帖。2か所のWIC、CL、洗面室、トイレ、UB（1618）、バルコニー。CL＝クローゼット、WIC＝ウォークインクローゼット。",
    38: "1階配置図。屋外平面駐車場、屋内平面駐車場、バイク置場、自転車置場の掲載図。",
    89: "ラクかるふろふた、浴槽、断熱防水パン。",
    90: "HQパネル断面図。石こうボード、バックコート層、亜鉛めっき鋼板、樹脂フィルム、クリア層（鏡面のみ）。",
    155: "1階配置図。エントランス、駐輪場、車路、駐車場の掲載図。",
    161: "11F SKY LOUNGE（スカイラウンジ）。",
    170: "洋室①：6.1帖。洋室②：5.0帖。洋室③：4.3帖。リビング・ダイニング：13.5帖。キッチン：3.6帖。WIC2か所、CL、収納、備蓄倉庫、洗面室、トイレ、UB（1418）、バルコニー。",
    174: "洋室①：6.1帖。洋室②：5.0帖。洋室③：4.3帖。リビング・ダイニング：13.5帖。キッチン：3.6帖。WIC2か所、CL、収納、備蓄倉庫、洗面室、トイレ、UB（1418）、バルコニー。",
    178: "洋室：6.0帖。リビング・ダイニング・キッチン：10.7帖。CL、収納、シューズボックス、洗面室、トイレ、UB（1416）、バルコニー。",
    181: "洋室①：6.3帖。洋室②：4.3帖。リビング・ダイニング・キッチン：14.2帖。SIC、WIC、CL、収納、洗面室、トイレ、UB（1416）、バルコニー。",
    184: "洋室①：6.4帖。洋室②：4.3帖。リビング・ダイニング・キッチン：14.7帖。SIC、WIC、CL、収納、洗面室、トイレ、UB（1416）、バルコニー。",
    187: "洋室：6.2帖。リビング・ダイニング・キッチン：11.2帖。CL、収納、シューズボックス、洗面室、トイレ、UB（1416）、バルコニー。",
    190: "洋室①：6.1帖。洋室②：4.3帖。洋室③：6.7帖。リビング・ダイニング：10.8帖。キッチン：3.1帖。CL、収納、備蓄倉庫、洗面室、トイレ、UB（1418）、バルコニー。",
    209: "ラクかるふろふた、浴槽、断熱防水パン。",
    217: "HQパネル断面図。石こうボード、バックコート層、亜鉛めっき鋼板、樹脂フィルム、クリア層（鏡面のみ）。",
}


def build():
    if (OUT / "corpus-lock.json").exists():
        raise ValueError("CORPUS_VERSION_FROZEN_CREATE_A_NEW_VERSION")
    pages = json.loads((OUT / "pages.json").read_text("utf-8"))
    items = json.loads((OUT / "images.json").read_text("utf-8"))
    by_id = {i["id"]: i for i in items}
    for n in (274, 279):
        if n < len(items):
            for source in items[n]["sources"]:
                page = next(p for p in pages if p["url"] == source["url"])
                if items[n]["id"] not in page["image_ids"]:
                    page["image_ids"].append(items[n]["id"])
    review = []
    for n, image in enumerate(items):
        image["review"] = "excluded-decoration" if n in EXCLUDED else "visual-identity-checked"
        image["verified_text"] = TRANSCRIPTIONS.get(n, image.get("verified_text", ""))
        image["review_note"] = (
            "図の同一性・掲載元・サムネイルを確認。文字の検索採用はverified_textのみ。"
            "未転記の数値・構造・寸法は未確認。"
        )
        # Flatten transparency onto white; preserve original resolution for diagrams.
        pic = Image.open(ROOT / image["original"]).convert("RGBA")
        background = Image.new("RGBA", pic.size, "white")
        background.alpha_composite(pic)
        display = background.convert("RGB")
        display.thumbnail((2600, 3600))
        path = ROOT / "apps/web/public" / image["display_path"].lstrip("/")
        preview = ROOT / "apps/web/public" / image["preview_path"].lstrip("/")
        if n in EXCLUDED:
            path.unlink(missing_ok=True)
            preview.unlink(missing_ok=True)
        else:
            display.save(path, "JPEG", quality=90, optimize=True)
            thumb = display.copy()
            thumb.thumbnail((600, 800))
            thumb.save(preview, "JPEG", quality=82, optimize=True)
            image.update(
                display_sha256=sha(path.read_bytes()),
                display_bytes=path.stat().st_size,
                preview_bytes=preview.stat().st_size,
                preview_size=thumb.size,
            )
        review.append(
            {
                "index": n,
                "image_id": image["id"],
                "sha256": image["sha256"],
                "status": image["review"],
                "verified_text": image["verified_text"],
                "note": image["review_note"],
            }
        )
    chunks, media, seen = [], {}, set()

    def add(page, text, heading, image_ids, origin):
        if not text.strip():
            return
        image_ids = list(dict.fromkeys(image_ids))
        refs = [{k: by_id[i][k] for k in ("id", "sha256", "display_sha256")} for i in image_ids]
        context = f"{page['property']} / {heading} / {page['url']}"
        metadata = {
            "property_name": page["property"],
            "source_text": text.strip(),
            "context": context,
            "source_url": page["url"],
            "corpus_version": VERSION,
            "origin": origin,
            "images": refs,
            "page_sha256": page["sha256"],
        }
        digest = sha(json.dumps(metadata, ensure_ascii=False, sort_keys=True).encode())
        if digest in seen:
            return
        seen.add(digest)
        chunks.append(
            {
                "id": f"{VERSION}-{digest[:24]}",
                "document": context + "\n" + text.strip(),
                "metadata": metadata,
            }
        )

    for page in pages:
        # Remove the site's custom div-based footer/menu as well as semantic tags.
        soup = BeautifulSoup((OUT / "pages" / (page["id"] + ".html")).read_bytes(), "html.parser")
        for node in soup.select(
            "header,footer,nav,script,style,#header,#footer,.header,.footer,.global-nav,.gnav"
        ):
            node.decompose()
        blocks = page_data(str(soup), page["url"])["blocks"]
        clean = []
        for block in blocks:
            if "お問い合わせ・ご予約" in block["text"]:
                break
            if re.search(r"^トップ\s*コンセプト", block["text"]):
                continue
            clean.append(block)
        good = [i for i in page["image_ids"] if by_id[i]["review"] != "excluded-decoration"]
        plan = [
            i
            for i in good
            if "間取図"
            in next((s["alt"] for s in by_id[i]["sources"] if s["url"] == page["url"]), "")
        ]
        heading, buffer = "", []
        for block in clean:
            if buffer and (
                block["heading"] != heading or sum(map(len, buffer)) + len(block["text"]) > 1400
            ):
                add(page, "\n".join(buffer), heading, plan, "html")
                buffer = []
            heading = block["heading"]
            buffer.append(block["text"])
        add(page, "\n".join(buffer), heading, plan, "html")
        for image_id in good:
            image = by_id[image_id]
            source = next(s for s in image["sources"] if s["url"] == page["url"])
            label = source["alt"].strip() or source["heading"].strip() or page["title"]
            # Generated locator text is metadata; factual source is literal alt or
            # the explicitly checked transcription. Unlabelled figures use a
            # neutral notice and do not acquire invented visual descriptions.
            text = (
                ("[HTML画像alt]\n" + source["alt"])
                if source["alt"]
                else "[掲載画像]\nこの画像の未転記部分の数値・図面解釈は未確認です。"
            )
            if image["verified_text"]:
                text += "\n[原画像と照合済み転記]\n" + image["verified_text"]
            add(page, text, label, [image_id], "html-alt+verified-figure")
            media[image_id] = {
                k: image[k]
                for k in ("id", "sha256", "display_sha256", "display_path", "preview_path")
            }
            media[image_id].update(
                title=source["property_name"] + "：" + label, source_url=source["url"]
            )
            width, height = image["preview_size"]
            if "間取" in label and width < height <= 3 * width:
                media[image_id]["preview_aspect_ratio"] = f"{width}:{height}"
        sections = []
        for c in chunks:
            if c["metadata"]["source_url"] != page["url"]:
                continue
            m = c["metadata"]
            figures = "".join(
                f'<figure><a href="{html.escape(Path(by_id[r["id"]]["original"]).relative_to(Path("data/corpus") / VERSION).as_posix())}" target="_blank"><img loading="lazy" src="{html.escape(Path(by_id[r["id"]]["original"]).relative_to(Path("data/corpus") / VERSION).as_posix())}" alt="掲載画像"></a><figcaption>{html.escape(r["id"])}</figcaption></figure>'
                for r in m["images"]
            )
            sections.append(
                f'<section><h3>{html.escape(c["id"])}</h3><p class="origin">{html.escape(m["origin"])}</p><pre>{html.escape(m["source_text"])}</pre>{figures}</section>'
            )
        page["compiled_sections"] = sections
    for slug in ("kumagawa", "takajo"):
        selected = [p for p in pages if p["slug"] == slug]
        document = (
            '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>画像付き物件資料</title><style>body{font:16px/1.8 sans-serif;max-width:960px;margin:auto;padding:16px}pre{white-space:pre-wrap;font:inherit}img{max-width:100%;height:auto}section{border-top:1px solid #ddd;padding:16px 0}.origin{color:#555}a{overflow-wrap:anywhere}</style><h1>'
            + html.escape(selected[0]["property"])
            + "</h1><p>取得版 "
            + VERSION
            + "。原文・図中転記・文脈ラベルを分離。画像を選ぶと原寸で開きます。</p>"
        )
        for p in selected:
            document += (
                "<h2>"
                + html.escape(p["title"])
                + '</h2><a href="'
                + html.escape(p["url"])
                + '">公式出典</a>'
                + "".join(p["compiled_sections"])
            )
        (OUT / (slug + ".html")).write_text(document, encoding="utf-8")
    raw = "".join(
        json.dumps(c, ensure_ascii=False, separators=(",", ":")) + "\n" for c in chunks
    ).encode()
    (OUT / "chunks.jsonl").write_bytes(raw)
    save_json(OUT / "images.json", items)
    save_json(
        OUT / "review.json",
        {
            "reviewed_at": datetime.now(UTC).isoformat(),
            "reviewer": "Codex visual inspection",
            "images": review,
        },
    )
    save_json(OUT / "media-manifest.json", {"version": VERSION, "images": media})
    # Candidate contracts are installed only by the explicit activation command.
    save_json(
        OUT / "corpus.json",
        {
            "version": VERSION,
            "sha256": sha(raw),
            "count": len(chunks),
            "properties": sorted({p["property"] for p in pages}),
            "images": len(media),
            "excluded_images": len(EXCLUDED),
            "display_total_bytes": sum(f.stat().st_size for f in PUBLIC.glob("*.jpg")),
            "original_bytes": sum(i["original_bytes"] for i in items),
            "max_display_bytes": max(f.stat().st_size for f in PUBLIC.glob("*.jpg")),
        },
    )
    print((OUT / "corpus.json").read_text("utf-8"))


if __name__ == "__main__":
    build()
