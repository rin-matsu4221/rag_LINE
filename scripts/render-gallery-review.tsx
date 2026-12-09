// Render the former LIFF gallery with the application's CSS for local review.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync,writeFileSync } from "node:fs";
import { CitationGallery } from "./citation-gallery";
import { imagePreviews } from "../src/media";
const root="data/corpus/web-20261120-v2";
const images=JSON.parse(readFileSync(`${root}/images.json`,"utf8"));
const figures=[49,170].flatMap(index=>imagePreviews([images[index]],index===49?1:2));
const css=readFileSync("apps/web/src/app/globals.css","utf8");
writeFileSync(`${root}/gallery-review.html`,`<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base href="http://127.0.0.1:3200/"><title>LIFF引用画像の表示確認</title><style>${css}</style></head><body><main><h1>引用画像の表示確認</h1><p>ローカル検証用。LINE本人ログインと実機送信は含みません。</p>${renderToStaticMarkup(<CitationGallery images={figures} />)}</main></body></html>`);
