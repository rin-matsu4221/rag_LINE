"""Archive CSS backgrounds for visual review without following other HTML pages."""

import asyncio
import io
import json
from urllib.parse import urljoin
import httpx
from bs4 import BeautifulSoup
from PIL import Image, ImageDraw
from prepare_web_corpus import ROOT, OUT, PUBLIC, VERSION, sha, save_json


async def main():
    audit = json.loads((OUT / "css-audit.json").read_text("utf-8"))
    pages = json.loads((OUT / "pages.json").read_text("utf-8"))
    items = json.loads((OUT / "images.json").read_text("utf-8"))
    added = []
    failures = []
    async with httpx.AsyncClient(timeout=40, follow_redirects=True) as client:
        for url in dict.fromkeys(row["image_url"] for row in audit["uncollected_backgrounds"]):
            response = await client.get(url)
            if response.status_code != 200:
                failures.append({"url": url, "status": response.status_code, "kind": "css-image"})
                continue
            raw = response.content
            digest = sha(raw)
            pic = Image.open(io.BytesIO(raw))
            pic.load()
            existing = next((i for i in items if i["sha256"] == digest), None)
            if existing:
                added.append({"url": url, "duplicate": existing["id"]})
                continue
            extension = ".png" if pic.format == "PNG" else ".jpg"
            original = OUT / "images" / (digest + extension)
            original.write_bytes(raw)
            path = PUBLIC / (digest + ".jpg")
            preview = PUBLIC / (digest + "-preview.jpg")
            converted = Image.new("RGBA", pic.size, "white")
            converted.alpha_composite(pic.convert("RGBA"))
            display = converted.convert("RGB")
            display.thumbnail((2600, 3600))
            display.save(path, "JPEG", quality=90, optimize=True)
            thumb = display.copy()
            thumb.thumbnail((600, 800))
            thumb.save(preview, "JPEG", quality=82, optimize=True)
            css_urls = {
                row["css"] for row in audit["uncollected_backgrounds"] if row["image_url"] == url
            }
            sources = []
            for page in pages:
                soup = BeautifulSoup(
                    (OUT / "pages" / (page["id"] + ".html")).read_bytes(), "html.parser"
                )
                links = {
                    urljoin(page["url"], node["href"])
                    for node in soup.select('link[rel="stylesheet"][href]')
                }
                if links & css_urls:
                    sources.append(
                        {
                            "url": page["url"],
                            "image_url": url,
                            "property_name": page["property"],
                            "alt": "",
                            "heading": "CSS参照画像",
                        }
                    )
            image = {
                "id": "fig-" + digest[:24],
                "sha256": digest,
                "original": original.relative_to(ROOT).as_posix(),
                "original_bytes": len(raw),
                "width": pic.width,
                "height": pic.height,
                "display_path": "/corpus-assets/" + VERSION + "/" + path.name,
                "preview_path": "/corpus-assets/" + VERSION + "/" + preview.name,
                "display_sha256": sha(path.read_bytes()),
                "display_bytes": path.stat().st_size,
                "preview_bytes": preview.stat().st_size,
                "sources": sources,
                "review": "pending",
                "verified_text": "",
            }
            items.append(image)
            added.append({"url": url, "index": len(items) - 1, "id": image["id"]})
    save_json(OUT / "images.json", items)
    save_json(OUT / "css-figures.json", added)
    save_json(OUT / "css-fetch-failures.json", failures)
    indices = [row["index"] for row in added if "index" in row]
    if not indices:
        print(json.dumps({"already_archived": True, "failures": failures}))
        return
    start = min(indices)
    sheet = Image.new("RGB", (1600, ((len(items) - start + 3) // 4) * 400), "white")
    draw = ImageDraw.Draw(sheet)
    for n, item in enumerate(items[start:]):
        pic = Image.open(ROOT / item["original"]).convert("RGB")
        pic.thumbnail((390, 350))
        x = (n % 4) * 400
        y = (n // 4) * 400
        sheet.paste(pic, (x, y + 35))
        draw.text(
            (x + 3, y + 5),
            str(start + n) + " " + item["sources"][0]["image_url"].split("/")[-1],
            fill="black",
        )
    sheet.save(OUT / "review-css.jpg", quality=92)
    print(json.dumps(added))


if __name__ == "__main__":
    asyncio.run(main())
