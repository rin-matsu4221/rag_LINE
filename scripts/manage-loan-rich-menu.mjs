import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const { LINE_CHANNEL_ACCESS_TOKEN: token, LINE_BOT_USER_ID: botId, LIFF_ID: liffId } = process.env;
assert.ok(token && /^U[0-9a-f]{32}$/.test(botId ?? "") && /^\d+-[A-Za-z0-9]+$/.test(liffId ?? ""), "LINE_CONFIGURATION_REQUIRED");
const api = "https://api.line.me/v2/bot";
const dataApi = "https://api-data.line.me/v2/bot";
async function call(base, path, method = "GET", body, contentType = "application/json", allow404 = false) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers["Content-Type"] = contentType;
  const res = await fetch(base + path, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(20000) });
  if (allow404 && res.status === 403) return { owner: "manager" };
  if (allow404 && res.status === 404) return null;
  if (!res.ok) throw new Error(`LINE_${method}_${path.split("/").at(-1)}_${res.status}`);
  if (res.headers.get("content-type")?.includes("application/json")) return res.json();
  return res.arrayBuffer();
}

const loan = new URL("/loan", process.env.PUBLIC_ORIGIN);
assert.equal(loan.protocol, "https:");
const menu = {
  size: { width: 2500, height: 1686 },
  selected: false, name: "住まいの相談：物件選択", chatBarText: "メニュー",
  areas: [
    { bounds: { x: 2, y: 0, width: 832, height: 843 }, action: { type: "postback", label: "知りたい物件を選ぶ", data: "property:choose" } },
    { bounds: { x: 834, y: 0, width: 832, height: 843 }, action: { type: "message", label: "質問例", text: "質問例" } },
    { bounds: { x: 1666, y: 0, width: 832, height: 843 }, action: { type: "uri", label: "ポイント", uri: `https://liff.line.me/${liffId}?view=points` } },
    { bounds: { x: 418, y: 843, width: 832, height: 843 }, action: { type: "uri", label: "ローン試算", uri: `https://liff.line.me/${liffId}?view=loan` } },
    { bounds: { x: 1250, y: 843, width: 832, height: 843 }, action: { type: "uri", label: "高知のビ・ウェル ホームページ", uri: "https://www.kano-kensetsu.com/bewell/kochi/" } },
  ],
};
try {
  const info = await call(api, "/info");
  assert.equal(info.userId, botId, "WRONG_BOT");
  const old = await call(api, "/user/all/richmenu", "GET", undefined, undefined, true);
  await call(api, "/richmenu/validate", "POST", JSON.stringify(menu));
  if (process.argv[2] !== "publish") {
    console.log(JSON.stringify({ validated: true, apiDefaultExists: Boolean(old?.richMenuId), managerDefault: old?.owner === "manager" }));
  } else {
    const page = await fetch(loan, { redirect: "follow", signal: AbortSignal.timeout(15000) });
    assert.ok(page.ok && new URL(page.url).origin === loan.origin && new URL(page.url).searchParams.get("view") === "loan", "LOAN_PAGE_UNAVAILABLE");
    const image = await readFile("artifacts/line-rich-menu-property-cards-labeled.jpg");
    const { richMenuId } = await call(api, "/richmenu", "POST", JSON.stringify(menu));
    console.log(JSON.stringify({ createdRichMenuId: richMenuId, previousApiDefault: old?.richMenuId ?? null }));
    await call(dataApi, `/richmenu/${richMenuId}/content`, "POST", image, "image/jpeg");
    const remote = await call(api, `/richmenu/${richMenuId}`);
    assert.deepEqual(remote.size, menu.size);
    assert.deepEqual(remote.areas, menu.areas);
    assert.ok((await call(dataApi, `/richmenu/${richMenuId}/content`)).byteLength > 0, "MENU_IMAGE_MISSING");
    await call(api, `/user/all/richmenu/${richMenuId}`, "POST");
    assert.equal((await call(api, "/user/all/richmenu")).richMenuId, richMenuId);
    console.log(JSON.stringify({ enabled: true, areas: remote.areas.length, richMenuId }));
  }
} catch (e) {
  console.error(e instanceof Error && /^LINE_/.test(e.message) ? e.message : "RICH_MENU_CHECK_FAILED");
  process.exitCode = 1;
}


