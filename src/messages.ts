import { officialPageUrl, type SourceLink } from "./source-links";
import questionExampleSpec from "../packages/contracts/question-examples.json";

export const NOTICE = {
  processing: "質問を受け付けました。回答を準備中です。少しお待ちください。",
  busy: "前の回答を準備中です。回答が届いてから、もう一度送信してください。",
  closed: "現在は実験の受付時間外です。相談の終了・出典の確認・評価は引き続き利用できます。",
  start: "新しい相談を開始しました。質問を送信してください。",
  active: "進行中の相談があります。「相談を終えて評価する」で区切ってから、新しい相談を始めてください。",
  missing: "「新しい相談」を選んでから質問を送信してください。",
  ended: "相談を終了しました。評価へのご協力をお願いします。未回答のまま新しい相談を始めることもできます。",
  idle: "この相談はいったん区切りますか？ 続ける場合はそのまま質問を送信してください。終了する場合は「相談を終えて評価する」を選べます。",
  unlinked: "研究参加者との連携が必要です。研究担当者から案内された連携画面を開いてください。",
  failed: "回答の準備を完了できませんでした。再試行する場合は、この質問の「生成を再試行」を選んでください。途中の回答は会話履歴や評価には使いません。",
  delivery: "回答の送信を完了できませんでした。「保存済み回答・履歴」から全文を確認できます。再送を選ぶと保存済みの回答だけを送信します。送信未確認の回答は次の質問の会話履歴には使用しません。",
};
export type TextMessage = { type: "text"; text: string; quickReply?: { items: { type: "action"; action: Record<string, string> }[] } };
const SOURCE_CAPTION = "出典：タップで情報・画像掲載元の公式HPへ";
type SourceCaption = { type: "text"; text: string; size: "xs"; color: string; wrap: true };
type SourceChip = {
  type: "box"; layout: "vertical"; width: "100%"; paddingAll: string; cornerRadius: string; backgroundColor: string;
  action: { type: "uri"; uri: string; label: string };
  contents: [{ type: "text"; text: string; size: "xs"; color: string; align: "center"; wrap: true }];
};
type SourceCard = {
  type: "flex";
  altText: string;
  contents: { type: "bubble"; size: "deca"; body: {
    type: "box"; layout: "vertical"; paddingAll: string; spacing: "sm"; contents: [SourceCaption, ...SourceChip[]];
  } };
  quickReply?: TextMessage["quickReply"];
};
type LinkedImage = {
  type: "flex"; altText: string; quickReply?: TextMessage["quickReply"];
  contents: { type: "bubble"; hero: {
    type: "image"; url: string; size: "full"; aspectRatio: string; aspectMode: "fit";
    action: { type: "uri"; uri: string; label: string };
  } };
};
export type LineMessage = TextMessage | SourceCard | LinkedImage | { type: "template"; altText: string; template: { type: "buttons"; text: string; actions: Record<string, string>[] }; quickReply?: TextMessage["quickReply"] } | { type: "image"; originalContentUrl: string; previewImageUrl: string; quickReply?: TextMessage["quickReply"] };
export const textMessage = (text: string): TextMessage => ({ type: "text", text });
export const postback = (label: string, data: string) => ({ type: "action" as const, action: { type: "postback", label, data, displayText: label } });
export const uriAction = (label: string, uri: string) => ({ type: "action" as const, action: { type: "uri", label, uri } });
export const PROPERTY_LABELS = questionExampleSpec.propertyLabels;
export type PropertyMode = keyof typeof PROPERTY_LABELS;
export function propertyMode(value: unknown): PropertyMode | undefined {
  return typeof value === "string" && Object.hasOwn(PROPERTY_LABELS, value) ? value as PropertyMode : undefined;
}
export function propertyPicker(conversationId: string): LineMessage {
  const text = "どの物件について相談しますか？";
  return { type: "template", altText: text, template: { type: "buttons", text,
    actions: Object.entries(PROPERTY_LABELS).map(([mode, label]) => postback(label, `property:${conversationId}:${mode}`).action) } };
}
export function questionExamples(mode?: PropertyMode): LineMessage {
  return {
    ...textMessage("以下の4項目から気になることを選んでみてください。"),
    quickReply: { items: questionExampleSpec.examples.map(({ label, text }) => ({ type: "action", action: { type: "message", label, text: mode && mode !== "both" ? text.replaceAll("各物件", PROPERTY_LABELS[mode]) : text } })) },
  };
}
export const liffUrl = (liffId: string, params: Record<string, string>) => `https://liff.line.me/${encodeURIComponent(liffId)}?${new URLSearchParams(params)}`;

/** Render common Markdown in generated replies as plain LINE text. */
function plainAnswer(text: string): string {
  const rendered = text
    .replace(/^[ \t]*(?:#{1,6}|[-+*]|>)[ \t]+/gm, "")
    .replace(/(?<!\*)(\*{1,3})(?!\s)([^*\r\n]+?)(?<!\s)\1(?!\*)/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?!\s)([^_\r\n]+?)(?<!\s)\1(?![\p{L}\p{N}_])/gu, "$2")
    .replace(/~~([^~\r\n]+)~~/g, "$1")
    .replace(/`([^`\r\n]+)`/g, "$1")
    .trim();
  return rendered || text;
}

/** LINE counts text length in UTF-16 code units. Never split surrogate pairs or [123]. */
export function splitAnswer(text: string, limit = 5000): string[] {
  if (!text) throw new Error("EMPTY_ANSWER");
  const pieces: string[] = [];
  let current = "";
  for (const token of text.match(/\[[0-9]+\]|[\s\S]/gu) || []) {
    if (token.length > limit) throw new Error("CITATION_TOO_LONG");
    if (current.length + token.length > limit) { pieces.push(current); current = ""; }
    current += token;
  }
  if (current) pieces.push(current);
  return pieces;
}
export function answerUnits(text: string, conversationId: string,
  images: { url: string; previewUrl: string; sourceUrl?: string | null; aspectRatio?: string }[] = [], origin = "https://unconfigured.invalid", sources: SourceLink[] = []): LineMessage[][] {
  const texts = splitAnswer(plainAnswer(text)).map(textMessage);
  const attachments = images.slice(0, 3).map((image): LineMessage => {
    const previewUrl = new URL(image.previewUrl, origin).href;
    const page = officialPageUrl(image.sourceUrl);
    if (!page) return { type: "image", originalContentUrl: new URL(image.url, origin).href, previewImageUrl: previewUrl };
    page.hash = "";
    return { type: "flex", altText: "画像をタップすると掲載元の公式ページが開きます。", contents: {
      type: "bubble", hero: { type: "image", url: previewUrl, size: "full", aspectRatio: image.aspectRatio ?? "4:3", aspectMode: "fit",
        action: { type: "uri", uri: page.href, label: "画像の掲載元を開く" } },
    } };
  });
  const messages: LineMessage[] = [...texts, ...attachments];
  if (sources.length) {
    const chips: SourceChip[] = sources.map(({ label, url }) => ({
      type: "box", layout: "vertical", width: "100%",
      paddingAll: "7px", cornerRadius: "18px", backgroundColor: "#202A43",
      action: { type: "uri", uri: url, label },
      contents: [{ type: "text", text: label, size: "xs", color: "#FFFFFF", align: "center", wrap: true }],
    }));
    messages.push({
      type: "flex", altText: `${SOURCE_CAPTION}　${sources.map(source => source.label).join("、")}`,
      contents: { type: "bubble", size: "deca", body: {
        type: "box", layout: "vertical", paddingAll: "12px", spacing: "sm",
        contents: [{ type: "text", text: SOURCE_CAPTION, size: "xs", color: "#53606F", wrap: true }, ...chips],
      } },
    });
  }
  messages.at(-1)!.quickReply = { items: [
    postback("相談を終えて評価する", `end:${conversationId}`),
  ] };
  const units: LineMessage[][] = [];
  for (let i = 0; i < messages.length; i += 5) units.push(messages.slice(i, i + 5));
  return units;
}
