import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { imagePreviews, mergeImages, type ImageRef } from "../src/media";
import { answerUnits } from "../src/messages";
import { officialSources } from "../src/source-links";
import { evidenceContent, evidenceHash } from "../apps/web/src/lib/run-policy";
import manifest from "../packages/contracts/media-manifest.json";
import { parseConfig } from "../src/config";

test("new generations cannot silently retain the old prompt and image-free hash version",()=>{
  assert.equal(parseConfig({}).promptVersion,"rag-answer-v8");
  assert.throws(()=>parseConfig({PROMPT_VERSION:"rag-answer-v7"}),/UNSUPPORTED_PROMPT_VERSION/);
});

test("image evidence binds both original and display hashes while v7 stays unchanged", () => {
  const refs=[{id:"fig-b",sha256:"a".repeat(64),display_sha256:"b".repeat(64)}, {id:"fig-a",sha256:"c".repeat(64),display_sha256:"d".repeat(64)}];
  assert.equal(evidenceContent("本文","物件","rag-answer-v8",refs),JSON.stringify({property_name:"物件",source_text:"本文",images:[refs[1],refs[0]]}));
  assert.equal(evidenceHash("本文","物件","rag-answer-v7",refs),evidenceHash("本文","物件","rag-answer-v7"));
  assert.notEqual(evidenceHash("本文","物件","rag-answer-v8",refs),evidenceHash("本文","物件","rag-answer-v8",[{...refs[0],display_sha256:"e".repeat(64)},refs[1]]));
});

test("every served figure matches its immutable display asset and unknown images preserve text", () => {
  const assets=Object.values(manifest.images) as (ImageRef & {display_path:string;preview_path:string})[];
  assert.ok(assets.length>0);
  for (const asset of assets) {
    assert.equal(createHash("sha256").update(readFileSync(`apps/web/public${asset.display_path}`)).digest("hex"),asset.display_sha256);
    assert.equal(imagePreviews([asset],1).length,1);
    assert.equal(imagePreviews([{...asset,sha256:"0".repeat(64)}],1).length,0);
  }
  assert.deepEqual(imagePreviews([{id:"missing",sha256:"0".repeat(64),display_sha256:"0".repeat(64)}],1),[]);
});

test("LINE emits three distinct cited images, retains quick actions, and splits at five", () => {
  const assets=Object.values(manifest.images) as ImageRef[];
  const images=mergeImages([...imagePreviews(assets.slice(0,4),1),...imagePreviews([assets[0]],2)]);
  assert.deepEqual(images[0].citedRanks,[1,2]);
  assert.equal(images.length,4);
  const units=answerUnits("本".repeat(10001)+"[1]","c",images,"https://line.example");
  assert.deepEqual(units.map(u=>u.length),[5,1]);
  const frozen=JSON.parse(JSON.stringify(units));
  const attachments = units.flat().flatMap(message => message.type === "flex" && "hero" in message.contents ? [message.contents.hero] : []);
  assert.equal(attachments.length,3);
  for (const [index, attachment] of attachments.entries()) {
    assert.equal(attachment.url, new URL(images[index].previewUrl, "https://line.example").href);
    assert.equal(attachment.aspectMode, "fit");
    assert.equal(attachment.action.uri, images[index].sourceUrl.split("#")[0]);
  }
  assert.equal(units.at(-1)!.at(-1)!.quickReply?.items.length,1);
  assert.deepEqual(units,frozen);
});

test("only verified official image pages get tap actions, without a page fragment", () => {
  const page = "https://www.kano-kensetsu.com/bewell/kochi/kumagawa/location.html";
  const image = { url: "/image.jpg", previewUrl: "/preview.jpg" };
  const messages = answerUnits("回答", "c", [
    { ...image, sourceUrl: `${page}#:~:text=掲載箇所` },
    { ...image, sourceUrl: "https://example.org/image.jpg" },
    image,
  ], "https://line.example").flat();
  const linked = messages[1];
  assert.ok(linked.type === "flex" && "hero" in linked.contents);
  assert.equal(linked.contents.hero.action.uri, page);
  assert.equal(linked.contents.hero.aspectRatio, "4:3");
  assert.deepEqual(messages.slice(2).map(message => message.type), ["image", "image"]);
});

test("portrait floor plans use their preview ratio and still link to the official page", () => {
  const asset = Object.values(manifest.images).find(asset => "preview_aspect_ratio" in asset);
  assert.ok(asset && "preview_aspect_ratio" in asset);
  const [image] = imagePreviews([asset], 1);
  const card = answerUnits("回答", "c", [image], "https://line.example")[0][1];
  assert.ok(card.type === "flex" && "hero" in card.contents);
  assert.equal(card.contents.hero.aspectRatio, asset.preview_aspect_ratio);
  assert.equal(card.contents.hero.action.uri, asset.source_url.split("#")[0]);
});

test("official citations use the same label for single and multiple pages", () => {
  const plan = "https://www.kano-kensetsu.com/bewell/kochi/kumagawa/plan.html";
  const equipment = "https://www.kano-kensetsu.com/bewell/kochi/takajo-theresidence/equipment.html";
  const first = { rank: 1, sourceUrl: plan };
  assert.deepEqual(officialSources([first]), [{ url: plan, label: "[1] 久万川｜間取り" }]);
  const sources = officialSources([first, { rank: 2, sourceUrl: equipment }, { rank: 3, sourceUrl: plan },
    { rank: 4, sourceUrl: "https://example.org/" }]);
  const card = answerUnits("回答[1][2][3]", "conversation", [], undefined, sources).flat().at(-1);
  assert.ok(card?.type === "flex" && "body" in card.contents);
  const [caption, ...chips] = card.contents.body.contents;
  assert.equal(caption.text, "出典：タップで情報・画像掲載元の公式HPへ");
  assert.equal(caption.wrap, true);
  assert.equal(card.contents.size, "deca");
  assert.ok(chips.every(chip => chip.width === "100%" && chip.contents[0].wrap));
  assert.deepEqual(chips.map(item => [item.action.label, item.action.uri]), [
    ["[1][3] 久万川｜間取り", plan], ["[2] 鷹匠｜設備", equipment],
  ]);
  assert.equal(answerUnits("回答", "conversation").flat().some(message => message.type === "flex"), false);
});

test("an archived image version resolves even when it is absent from the active image catalog",()=>{
  const catalog=manifest as unknown as {images:Record<string,ImageRef & Record<string,unknown>>;variants?:Record<string,unknown>};
  const asset={...Object.values(catalog.images)[0],id:"fig-previous-version"};
  const previous=catalog.variants;
  try {
    catalog.variants={[`${asset.id}:${asset.sha256}:${asset.display_sha256}`]:asset};
    assert.equal(imagePreviews([asset],2)[0].id,asset.id);
  }finally{catalog.variants=previous;}
});
