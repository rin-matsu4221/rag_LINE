import type { Config } from "./config";
import type { LineMessage } from "./messages";

export type ReplyOutcome = "accepted" | "rejected" | "unknown";
export type ReplySender = (replyToken: string, message: LineMessage) => Promise<ReplyOutcome>;

export function lineReply(c: Config, fetcher: typeof fetch = fetch): ReplySender {
  return async (replyToken, message) => {
    if (!c.lineToken) return "rejected";
    try {
      const response = await fetcher("https://api.line.me/v2/bot/message/reply", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(2000),
        headers: { Authorization: `Bearer ${c.lineToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ replyToken, messages: [message] }),
      });
      await response.body?.cancel().catch(() => {});
      if (response.ok) return "accepted";
      return response.status >= 400 && response.status < 500 ? "rejected" : "unknown";
    } catch { return "unknown"; }
  };
}
