import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imagePreviews, mergeImages, type ImageRef } from "../src/media";
import { answerUnits, type LineMessage } from "../src/messages";
import { officialSources } from "../src/source-links";

const directory = process.argv[2];
const read = (file: string) => JSON.parse(readFileSync(join(directory, file), "utf8"));
const manifest = read("media-manifest.json");
type Hit = { rank: number; id: string; source_url: string; image_refs: ImageRef[] };
const records: { model: string; case_id: string; candidate: { hits: Hit[]; checks: {
  first_full_rank: number | null; expected: { required_image_ids: string[] }
}[] } }[] = read("search-evaluation.json").cases;
const root = "https://rag-line-rin-2026.vercel.app";
const conversationId = "00000000-0000-4000-8000-000000000001";
const cases = [];
for (const entry of records) {
  const ranks = [...new Set(entry.candidate.checks.flatMap(c =>
    c.first_full_rank && c.expected.required_image_ids.length ? [c.first_full_rank] : []))];
  if (!ranks.length) continue;
  const cited = entry.candidate.hits.filter(h => ranks.includes(h.rank)).sort((a, b) => a.rank - b.rank);
  const images = mergeImages(cited.flatMap(h => imagePreviews(h.image_refs, h.rank, manifest)));
  const sources = officialSources(cited.map(h => ({ rank: h.rank, sourceUrl: h.source_url })));
  assert.ok(images.length && sources.length);
  for (const c of entry.candidate.checks) {
    if (c.first_full_rank) assert.ok(c.expected.required_image_ids.every(id => images.some(i => i.id === id)));
  }
  for (const i of images) {
    const path = join("apps/web/public", i.url);
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"), manifest.images[i.id].display_sha256);
    assert.ok(readFileSync(join("apps/web/public", i.previewUrl)).length > 0);
  }
  const text = `公式資料の引用確認 ${ranks.map(rank => `[${rank}]`).join("")}`;
  const units = answerUnits(text, conversationId, images, root, sources);
  const messages = units.flat();
  function allUris(message: LineMessage): string[] {
    const result: string[] = [];
    JSON.stringify(message, (key, val) => {
      if (key === "uri" && typeof val === "string") result.push(val);
      return val;
    });
    return result;
  }
  assert.ok(messages.some(m => m.type === "text" && m.text === text));
  const attachments = messages.flatMap(message => message.type === "flex" && "hero" in message.contents ? [message.contents.hero] : []);
  const citationCards = messages.filter(message => message.type === "flex" && "body" in message.contents);
  assert.deepEqual(citationCards.flatMap(m => allUris(m)).sort(), sources.map(s => s.url).sort());
  assert.equal(attachments.length, Math.min(3, images.length));
  for (const [n, image] of attachments.entries()) {
    assert.equal(image.url, new URL(images[n].previewUrl, root).href);
    assert.equal(image.action.uri, images[n].sourceUrl.split("#")[0]);
  }
  assert.ok(units.every(unit => unit.length <= 5));
  const emitted = new Set(images.slice(0, 3).map(i => i.id));
  const requiredImages = [...new Set(entry.candidate.checks
    .filter(c => c.first_full_rank != null).flatMap(c => c.expected.required_image_ids))];
  cases.push({ model: entry.model, case_id: entry.case_id, ranks, images: attachments.length,
    requiredImageIds: requiredImages, omittedRequiredImageIds: requiredImages.filter(id => !emitted.has(id)), sources, units });
}
assert.ok(cases.length > 0);
writeFileSync(join(directory, "line-payload-verification.json"),
  JSON.stringify({ passed: true, scope: "candidate manifest and local files; assembled payload only", cases }, null, 2));
console.log(JSON.stringify({ passed: true, cases: cases.length, line_sent: false }));
