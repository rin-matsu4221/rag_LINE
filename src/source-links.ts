export type SourceReference = { rank: number; sourceUrl?: string | null };
export type SourceLink = { url: string; label: string };

export function officialPageUrl(value?: string | null): URL | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.origin === "https://www.kano-kensetsu.com" && !url.username && !url.password &&
        url.pathname.startsWith("/bewell/kochi/") && url.href.length <= 1000) return url;
  } catch { return; }
}

const propertyLabels: Record<string, string> = {
  kumagawa: "久万川", "takajo-theresidence": "鷹匠", izumicho: "和泉町",
};
const pageLabels: Record<string, string> = {
  index: "物件トップ", concept: "コンセプト", location: "周辺環境・交通",
  design: "デザイン", plan: "間取り", equipment: "設備", quality: "品質・構造",
  skylounge: "スカイラウンジ", "disaster-prevention": "防災", access: "アクセス",
  outline: "物件概要", modelroom: "モデルルーム", map: "現地案内図",
};

export function officialSources(references: SourceReference[]): SourceLink[] {
  const pages = new Map<string, { title: string; ranks: number[] }>();
  for (const { rank, sourceUrl } of [...references].sort((a, b) => a.rank - b.rank)) {
    if (!Number.isInteger(rank) || rank < 1 || rank > 5) continue;
    const url = officialPageUrl(sourceUrl);
    if (!url) continue;
    url.hash = "";
    if (url.pathname.endsWith("/index.html")) url.pathname = url.pathname.slice(0, -"index.html".length);
    const [property, file = "index"] = url.pathname.slice("/bewell/kochi/".length).split("/").filter(Boolean);
    const name = file.replace(/\.html?$/, "");
    const planType = /^plan_([a-z0-9]+)$/i.exec(name)?.[1];
    const section = /^(equipment|quality)(\d+)$/.exec(name);
    const page = planType ? `間取り ${planType.toUpperCase()}タイプ` :
      section ? `${pageLabels[section[1]]} ${Number(section[2])}` :
      (pageLabels[name] ?? (name === "index" ? "トップ" : "掲載ページ"));
    const key = url.href;
    const existing = pages.get(key);
    if (existing) {
      if (!existing.ranks.includes(rank)) existing.ranks.push(rank);
    } else pages.set(key, { title: `${propertyLabels[property] ?? "高知のビ・ウェル"}｜${page}`, ranks: [rank] });
  }
  return [...pages].map(([url, page]) => ({ url, label: `${page.ranks.map(rank => `[${rank}]`).join("")} ${page.title}` }));
}
