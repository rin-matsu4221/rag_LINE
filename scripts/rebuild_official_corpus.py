"""Acquire official property pages and prepare an isolated editorial corpus."""

import asyncio
import io
import json
import re
import sys
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup
from PIL import Image, ImageDraw

from prepare_web_corpus import INPUTS, ROOT, save_json, sha, useful

VERSION = "web-rebuild-20261202-v1"
OUT = ROOT / "data/corpus" / f"{VERSION}-editorial"
GET = Path("S:/MyProjects/GET")
HOST = "www.kano-kensetsu.com"
PUBLIC = ROOT / "apps/web/public/corpus-assets" / VERSION
OLD = ROOT / "data/corpus/web-20261120-v2"
REMOVE = "script,style,header,footer,nav,aside,noscript,iframe,#footer,#contact,#top-menu,.breadcrumb,.breadcrumbs"


def read(name):
    return json.loads((OUT / name).read_text("utf-8"))


def body(page):
    raw = (OUT / page["path"]).read_bytes()
    if sha(raw) != page["sha256"]:
        raise ValueError("PAGE_HASH_CHANGED")
    soup = BeautifulSoup(raw, "html.parser")
    for node in soup.select(REMOVE):
        node.decompose()
    return soup.select_one("main,#main-area,#content") or soup.body


def image_url(node, base):
    picture = node.find_parent("picture")
    candidates = []
    for part in ([*picture.find_all("source"), node] if picture else [node]):
        for attr in ("srcset", "data-srcset", "data-src", "src"):
            for item in str(part.get(attr, "")).split(","):
                bits = item.strip().split()
                if bits:
                    target = urljoin(base, bits[0])
                    if urlsplit(target).netloc == HOST and useful(target, node.get("alt", "")):
                        weight = float(bits[1][:-1]) if len(bits) == 2 and re.fullmatch(r"[\d.]+[wx]", bits[1]) else 1
                        candidates.append((weight, target))
    return max(candidates, key=lambda pair: pair[0])[1] if candidates else None


async def acquire_images():
    if (OUT / "images.json").exists():
        raise ValueError("IMAGE_ACQUISITION_ALREADY_RECORDED")
    if read_inputs()[1] != read("input-provenance.json"):
        raise ValueError("INPUT_URL_LIST_CHANGED")
    old = {i["sha256"]: i for i in json.loads((OLD / "images.json").read_text("utf-8"))}
    references = {}
    for page in read("http-ledger.json"):
        if not page["accepted"]:
            continue
        for node in body(page).find_all("img"):
            url = image_url(node, page["final_url"])
            if not url:
                continue
            figure = node.find_parent("figure")
            caption = figure.find("figcaption") if figure else None
            ref = {"source_url": page["final_url"], "alt": node.get("alt", "").strip(),
                   "caption": caption.get_text(" ", strip=True) if caption else ""}
            if ref not in references.setdefault(url, []):
                references[url].append(ref)
    originals = OUT / "images"
    originals.mkdir(exist_ok=True)
    PUBLIC.mkdir(parents=True, exist_ok=True)
    seen, failures = {}, []
    sem = asyncio.Semaphore(8)
    async with httpx.AsyncClient(timeout=25, follow_redirects=False) as client:
        async def fetch(url, refs):
            async with sem:
                try:
                    response = await client.get(url)
                    response.raise_for_status()
                    raw = response.content
                    pic = Image.open(io.BytesIO(raw))
                    pic.load()
                except (httpx.HTTPError, OSError, ValueError) as error:
                    failures.append({"image_url": url, "sources": refs, "reason": type(error).__name__})
                    return
                digest = sha(raw)
                previous = old.get(digest, {})
                if digest not in seen:
                    ext = {"PNG": "png", "JPEG": "jpg", "GIF": "gif", "WEBP": "webp"}.get(pic.format, "bin")
                    original = originals / f"{digest}.{ext}"
                    original.write_bytes(raw)
                    item = {"id": f"fig-{digest[:24]}", "sha256": digest,
                            "original": original.relative_to(ROOT).as_posix(),
                            "width": pic.width, "height": pic.height, "sources": [],
                            "review": previous.get("review", "pending"),
                            "verified_text": previous.get("verified_text", ""),
                            "unconfirmed": "未転記の文字、数値、寸法、方角および注記"}
                    if pic.width < 160 or pic.height < 70:
                        item["review"] = "excluded-small-ui"
                    if not item["review"].startswith("excluded"):
                        jpeg = pic.convert("RGB")
                        jpeg.thumbnail((2600, 3600))
                        full = PUBLIC / f"{digest}.jpg"
                        jpeg.save(full, "JPEG", quality=90, optimize=True)
                        jpeg.thumbnail((600, 800))
                        preview = PUBLIC / f"{digest}-preview.jpg"
                        jpeg.save(preview, "JPEG", quality=82, optimize=True)
                        item.update(display_path=f"/corpus-assets/{VERSION}/{full.name}",
                                    preview_path=f"/corpus-assets/{VERSION}/{preview.name}",
                                    display_sha256=sha(full.read_bytes()),
                                    preview_sha256=sha(preview.read_bytes()))
                    seen[digest] = item
                seen[digest]["sources"].extend({**ref, "image_url": url} for ref in refs)
        await asyncio.gather(*(fetch(url, refs) for url, refs in references.items()))
    items = sorted(seen.values(), key=lambda item: item["sha256"])
    save_json(OUT / "images.json", items)
    save_json(OUT / "image-failures.json", failures)
    pending = [i for i in items if i["review"] == "pending"]
    for offset in range(0, len(pending), 25):
        sheet = Image.new("RGB", (1250, 850), "white")
        draw = ImageDraw.Draw(sheet)
        for n, item in enumerate(pending[offset:offset + 25]):
            pic = Image.open(ROOT / item["original"]).convert("RGB")
            pic.thumbnail((245, 145))
            x, y = (n % 5) * 250, (n // 5) * 170
            sheet.paste(pic, (x, y))
            draw.text((x, y + 146), f"{offset+n}: {item['id'][4:16]}", fill="black")
        sheet.save(OUT / f"new-images-{offset // 25:02}.jpg")
    print({"unique_image_urls": len(references), "unique_images": len(items),
           "failures": len(failures), "pending_visual_review": len(pending)})


def read_inputs():
    sources, inputs = {}, {}
    for slug, name, filename in INPUTS:
        raw = (GET / filename).read_bytes()
        urls = [line.strip() for line in raw.decode("utf-8-sig").splitlines() if line.strip()]
        inputs[filename] = {"sha256": sha(raw), "count": len(urls)}
        for url in urls:
            if urlsplit(url).scheme != "https" or urlsplit(url).netloc != HOST:
                raise ValueError("UNEXPECTED_INPUT_HOST")
            if url in sources and sources[url]["property_name"] != name:
                raise ValueError("INPUT_PROPERTY_CONFLICT")
            sources[url] = {"url": url, "slug": slug, "property_name": name}
    return sources, inputs


async def acquire():
    sources, inputs = read_inputs()
    OUT.mkdir(parents=True, exist_ok=True)
    ledger = OUT / "http-ledger.json"
    if ledger.exists():
        raise ValueError("ACQUISITION_ALREADY_RECORDED")
    save_json(OUT / "input-provenance.json", inputs)
    sem = asyncio.Semaphore(6)
    folder = OUT / "pages"
    folder.mkdir(exist_ok=True)
    async with httpx.AsyncClient(timeout=25, follow_redirects=False) as client:
        async def fetch(source):
            row = {**source, "fetched_at": datetime.now(UTC).isoformat(),
                   "accepted": False, "final_url": source["url"], "status": None}
            async with sem:
                try:
                    for _ in range(6):
                        response = await client.get(row["final_url"])
                        if not response.is_redirect:
                            break
                        target = response.next_request.url
                        if target.scheme != "https" or target.host != HOST:
                            row.update(status=response.status_code, reason="redirect_official_host_required",
                                       redirect_target=str(target))
                            return row
                        row["final_url"] = str(target)
                    row["status"] = response.status_code
                    raw = response.content
                    file = folder / (sha(source["url"].encode())[:24] + ".html")
                    file.write_bytes(raw)
                    row.update(path=file.relative_to(OUT).as_posix(), sha256=sha(raw))
                    if response.status_code != 200:
                        row["reason"] = f"http_{response.status_code}"
                        return row
                    soup = BeautifulSoup(raw, "html.parser")
                    title = soup.title.get_text(" ", strip=True) if soup.title else ""
                    row["title"] = title
                    actual = re.sub(r"[\s・]", "", title)
                    expected = re.sub(r"[\s・]", "", row["property_name"])
                    if expected not in actual:
                        row["reason"] = "property_not_confirmed_in_title"
                        return row
                    row.update(accepted=True, reason="official_page_and_property_title_confirmed")
                    return row
                except httpx.HTTPError as error:
                    row["reason"] = type(error).__name__
                    return row
        rows = await asyncio.gather(*(fetch(source) for source in sources.values()))
    save_json(ledger, rows)
    print({ "unique_urls": len(rows), "accepted": sum(row["accepted"] for row in rows),
            "statuses": {str(s): sum(row["status"] == s for row in rows) for s in {r["status"] for r in rows}} })


if __name__ == "__main__":
    asyncio.run(acquire_images() if sys.argv[1:] == ["images"] else acquire())
