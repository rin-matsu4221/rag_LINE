"""Complete provenance: retain failed HTTP bodies and inspect linked CSS image refs."""

import asyncio
import json
import re
from datetime import UTC, datetime
from urllib.parse import urljoin
import httpx
from bs4 import BeautifulSoup
from prepare_web_corpus import ROOT, OUT, sha, save_json, useful


async def audit():
    pages = json.loads((OUT / "pages.json").read_text("utf-8"))
    failures = json.loads((OUT / "fetch-failures.json").read_text("utf-8"))
    images = json.loads((OUT / "images.json").read_text("utf-8"))
    known = {s["image_url"] for i in images for s in i["sources"]}
    results = []
    styles = {}
    backgrounds = []
    async with httpx.AsyncClient(timeout=40, follow_redirects=True) as client:
        for page in pages:
            file = OUT / "pages" / (page["id"] + ".html")
            results.append(
                {
                    "url": page["url"],
                    "status": 200,
                    "sha256": sha(file.read_bytes()),
                    "saved_at": datetime.fromtimestamp(file.stat().st_mtime, UTC).isoformat(),
                    "html": file.relative_to(ROOT).as_posix(),
                }
            )
            soup = BeautifulSoup(file.read_bytes(), "html.parser")
            for node in soup.select('link[rel="stylesheet"][href]'):
                url = urljoin(page["url"], node["href"])
                if url not in styles:
                    response = await client.get(url)
                    path = OUT / "pages" / (sha(url.encode()) + ".css")
                    path.write_bytes(response.content)
                    styles[url] = {
                        "status": response.status_code,
                        "sha256": sha(response.content),
                        "file": path.relative_to(ROOT).as_posix(),
                    }
                    if response.status_code == 200:
                        for match in re.findall(r'url\([\s\'"]*([^\)\'"\s]+)', response.text):
                            target = urljoin(url, match)
                            if (
                                re.search(r"\.(?:png|jpg|jpeg|webp)(?:\?|$)", target, re.I)
                                and target not in known
                            ):
                                backgrounds.append(
                                    {
                                        "css": url,
                                        "image_url": target,
                                        "potential_content": useful(target),
                                    }
                                )
        for failure in failures:
            if "image_url" in failure:
                continue
            url = failure["url"]
            response = await client.get(url)
            file = (
                OUT
                / "pages"
                / (sha(url.encode())[:20] + ".http-" + str(response.status_code) + ".html")
            )
            file.write_bytes(response.content)
            results.append(
                {
                    "url": url,
                    "status": response.status_code,
                    "sha256": sha(response.content),
                    "saved_at": datetime.now(UTC).isoformat(),
                    "html": file.relative_to(ROOT).as_posix(),
                    "excluded": True,
                    "original_failure": failure,
                }
            )
    save_json(OUT / "http-ledger.json", results)
    save_json(OUT / "css-audit.json", {"styles": styles, "uncollected_backgrounds": backgrounds})
    print(
        json.dumps(
            {
                "http_records": len(results),
                "stylesheets": len(styles),
                "uncollected_backgrounds": backgrounds,
            },
            ensure_ascii=True,
        )
    )


if __name__ == "__main__":
    asyncio.run(audit())
