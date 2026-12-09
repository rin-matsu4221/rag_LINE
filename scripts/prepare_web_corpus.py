"""Acquire the explicitly listed pages and their images; keep OCR candidates separate."""

import argparse
import asyncio
import hashlib
import io
import json
import re
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urljoin, urlparse

import httpx
from bs4 import BeautifulSoup
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
VERSION = "web-20261120-v2"
OUT = ROOT / "data/corpus" / VERSION
PUBLIC = ROOT / "apps/web/public/corpus-assets" / VERSION
TESS = Path("S:/MyProjects/Okamura/tools/tesseract/tesseract.exe")
INPUTS = [
    ("kumagawa", "ビ・ウェル久万川", "kumagawa_url.txt"),
    ("takajo", "ビ・ウェル鷹匠 ザ・レジデンス", "takajo_url.txt"),
]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def useful(url, alt=""):
    return (
        urlparse(url).scheme in {"http", "https"}
        and not re.search(
            r"logo|icon|favicon|spacer|sns|btn_|button|bnr|banner|top_plan|arrow|loading", url, re.I
        )
        and not re.search(r"ロゴ|メニュー|ページトップ|資料請求|来場予約", alt)
    )


def page_data(content, url):
    soup = BeautifulSoup(content, "html.parser")
    title = soup.title.get_text(" ", strip=True) if soup.title else url
    for node in soup.select("script,style,header,footer,nav,noscript,iframe"):
        node.decompose()
    main = soup.select_one("main,#main,#content") or soup.body or soup
    images = []
    for node in main.find_all("img"):
        alt = node.get("alt", "").strip()
        candidates = []
        picture = node.find_parent("picture")
        for part in [*picture.find_all("source"), node] if picture else [node]:
            for attr in ["srcset", "data-srcset", "data-src", "src"]:
                for candidate in str(part.get(attr, "")).split(","):
                    bits = candidate.strip().split()
                    if bits and not bits[0].startswith("data:"):
                        candidates.append(urljoin(url, bits[0]))
        candidates = [u for u in dict.fromkeys(candidates) if useful(u, alt)]
        if not candidates:
            continue
        chosen = next((u for u in candidates if re.search(r"2x|@2|large", u)), candidates[0])
        heading = node.find_previous(["h1", "h2", "h3", "h4"])
        images.append(
            {
                "url": chosen,
                "alt": alt,
                "heading": heading.get_text(" ", strip=True) if heading else "",
            }
        )
    # CSS backgrounds explicitly present in this document.
    for node in main.select("[style]"):
        for value in re.findall(r"url\(['\"]?([^)'\"]+)", node.get("style", "")):
            target = urljoin(url, value)
            if useful(target):
                images.append({"url": target, "alt": "", "heading": "背景掲載画像"})
    blocks, heading = [], title
    for node in main.select("h1,h2,h3,h4,p,table,ul,ol,dl"):
        if node.find_parent(["table", "ul", "ol", "dl", "p"]):
            continue
        text = node.get_text("\n", strip=True)
        if not text or (len(text) < 15 and node.find("a")):
            continue
        if node.name.startswith("h"):
            heading = text
        if len(text) > 6000:
            raise ValueError("OVERSIZE_SEMANTIC_BLOCK_REQUIRES_REVIEW")
        blocks.append({"heading": heading, "text": text})
    return {"title": title, "blocks": blocks, "images": images}


async def acquire():
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "pages").mkdir(exist_ok=True)
    (OUT / "images").mkdir(exist_ok=True)
    PUBLIC.mkdir(parents=True, exist_ok=True)
    pages, images, failures = [], {}, []
    async with httpx.AsyncClient(timeout=35, follow_redirects=True) as client:
        for slug, property_name, filename in INPUTS:
            urls = [
                u.strip()
                for u in Path("S:/MyProjects/GET", filename).read_text("utf-8-sig").splitlines()
                if u.strip()
            ]
            for url in urls:
                page_id = sha(url.encode())[:20]
                raw_file = OUT / "pages" / (page_id + ".html")
                try:
                    response = await client.get(url)
                    status = response.status_code
                    if status != 200:
                        failures.append({"url": url, "status": status, "property": property_name})
                        continue
                    raw_file.write_bytes(response.content)
                    data = page_data(response.text, url)
                    page = {
                        "id": page_id,
                        "url": url,
                        "property": property_name,
                        "slug": slug,
                        "status": status,
                        "sha256": sha(response.content),
                        **data,
                        "image_ids": [],
                    }
                    for candidate in data["images"]:
                        image_url = candidate["url"]
                        try:
                            if image_url in images:
                                image = images[image_url]
                            else:
                                result = await client.get(image_url)
                                result.raise_for_status()
                                raw = result.content
                                pic = Image.open(io.BytesIO(raw))
                                pic.load()
                                if pic.width < 160 or pic.height < 70:
                                    continue
                                digest = sha(raw)
                                image_id = "fig-" + digest[:24]
                                extension = (
                                    ".png"
                                    if pic.format == "PNG"
                                    else ".jpg"
                                    if pic.format == "JPEG"
                                    else ".webp"
                                )
                                original = OUT / "images" / (digest + extension)
                                original.write_bytes(raw)
                                display = pic.convert("RGB")
                                display.thumbnail((2600, 3600))
                                display_file = PUBLIC / (digest + ".jpg")
                                display.save(display_file, "JPEG", quality=90, optimize=True)
                                thumbnail = display.copy()
                                thumbnail.thumbnail((600, 800))
                                preview = PUBLIC / (digest + "-preview.jpg")
                                thumbnail.save(preview, "JPEG", quality=82, optimize=True)
                                image = {
                                    "id": image_id,
                                    "sha256": digest,
                                    "original": str(original.relative_to(ROOT)).replace("\\", "/"),
                                    "original_bytes": len(raw),
                                    "width": pic.width,
                                    "height": pic.height,
                                    "display_path": "/corpus-assets/"
                                    + VERSION
                                    + "/"
                                    + display_file.name,
                                    "preview_path": "/corpus-assets/"
                                    + VERSION
                                    + "/"
                                    + preview.name,
                                    "display_sha256": sha(display_file.read_bytes()),
                                    "display_bytes": display_file.stat().st_size,
                                    "preview_bytes": preview.stat().st_size,
                                    "sources": [],
                                    "review": "pending",
                                    "verified_text": "",
                                }
                                images[image_url] = image
                            source = {
                                "url": url,
                                "image_url": image_url,
                                "property_name": property_name,
                                "alt": candidate["alt"],
                                "heading": candidate["heading"],
                            }
                            if source not in image["sources"]:
                                image["sources"].append(source)
                            if image["id"] not in page["image_ids"]:
                                page["image_ids"].append(image["id"])
                        except Exception as error:
                            failures.append(
                                {"url": url, "image_url": image_url, "error": type(error).__name__}
                            )
                    pages.append(page)
                    save_json(OUT / "pages.json", pages)
                    save_json(
                        OUT / "images.json", list({x["id"]: x for x in images.values()}.values())
                    )
                    save_json(OUT / "fetch-failures.json", failures)
                    print(
                        json.dumps(
                            {
                                "page": len(pages),
                                "images": len({x["id"] for x in images.values()}),
                                "failures": len(failures),
                            }
                        ),
                        flush=True,
                    )
                except Exception as error:
                    failures.append({"url": url, "error": type(error).__name__})
    save_json(OUT / "fetch-failures.json", failures)
    save_json(
        OUT / "acquisition.json",
        {
            "at": datetime.now(UTC).isoformat(),
            "specified_urls": 44,
            "successful_pages": len(pages),
            "failed_pages": sum("image_url" not in f for f in failures),
        },
    )


def ocr_and_gallery():
    items = json.loads((OUT / "images.json").read_text("utf-8"))
    (OUT / "ocr").mkdir(exist_ok=True)
    for image in items:
        output = OUT / "ocr" / (image["id"] + ".txt")
        if not output.exists():
            process = subprocess.run(
                [
                    str(TESS),
                    str(ROOT / image["original"]),
                    "stdout",
                    "-l",
                    "jpn+eng",
                    "--psm",
                    "11",
                ],
                capture_output=True,
                timeout=90,
            )
            if process.returncode != 0:
                raise RuntimeError("OCR_FAILED")
            output.write_bytes(process.stdout)
        image["ocr_candidate"] = str(output.relative_to(ROOT)).replace("\\", "/")
    save_json(OUT / "images.json", items)
    for start in range(0, len(items), 12):
        sheet = Image.new("RGB", (1600, 1500), "white")
        draw = ImageDraw.Draw(sheet)
        for n, item in enumerate(items[start : start + 12]):
            pic = Image.open(ROOT / item["original"]).convert("RGB")
            pic.thumbnail((390, 450))
            x, y = (n % 4) * 400, (n // 4) * 500
            sheet.paste(pic, (x, y + 35))
            draw.text((x + 3, y + 5), f"{start + n:03} {item['id']}", fill="black")
        sheet.save(OUT / f"review-{start // 12:02}.jpg", quality=92)
    print(
        json.dumps(
            {
                "ocr_images": len(items),
                "display_bytes": sum(i["display_bytes"] + i["preview_bytes"] for i in items),
            }
        )
    )


if __name__ == "__main__":
    if (OUT / "corpus-lock.json").exists():
        raise ValueError("CORPUS_VERSION_FROZEN_CREATE_A_NEW_VERSION")
    parser = argparse.ArgumentParser()
    parser.add_argument("phase", choices=["acquire", "ocr"])
    phase = parser.parse_args().phase
    if phase == "acquire":
        asyncio.run(acquire())
    else:
        ocr_and_gallery()
