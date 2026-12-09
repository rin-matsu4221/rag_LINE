import type { Config } from "./config";
import type { Database } from "./db";

export const quotaFreshSql = (at: string) => `EXISTS(SELECT 1 FROM delivery_control WHERE singleton=1
  AND reason IS NULL AND blocked_until IS NULL AND quota_used IS NOT NULL
  AND quota_checked_at BETWEEN ${at} - interval '60 seconds' AND ${at}
  AND (quota_limit IS NULL OR quota_limit-quota_used >= 100))`;

export async function checkDeliveryQuota(db: Database, c: Config, fetcher: typeof fetch = fetch, now = new Date(), cached?: boolean) {
  if (!c.lineToken) return false;
  try {
    // Reuse only recent, healthy readings. Blocked and near-limit accounts always refresh.
    const fresh = cached ?? (await db.query(`SELECT ${quotaFreshSql("$1::timestamptz")} AS fresh`, [now])).rows[0]?.fresh;
    if (fresh) return true;
    const read = async (path: string) => {
      const response = await fetcher(`https://api.line.me/v2/bot/message/${path}`, { headers: { Authorization: `Bearer ${c.lineToken}` }, redirect: "error", signal: AbortSignal.timeout(3000) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); } return response.json();
    };
    const [quota, consumption] = await Promise.all([read("quota"), read("quota/consumption")]);
    const limit = quota.type === "limited" && Number.isSafeInteger(quota.value) && quota.value >= 0 ? quota.value : null;
    const used = Number.isSafeInteger(consumption.totalUsage) && consumption.totalUsage >= 0 ? consumption.totalUsage : null;
    if (!["limited", "none"].includes(quota.type) || used === null || (quota.type === "limited" && limit === null)) throw new Error();
    const exhausted = limit !== null && used >= limit;
    await db.transaction(tx=>tx.query(`UPDATE delivery_control SET quota_limit=$1,quota_used=$2,quota_checked_at=$3,
      blocked_until=CASE WHEN $4 THEN $3+interval '1 hour'
        WHEN reason='LINE_MONTHLY_QUOTA' AND updated_at<=$3 THEN NULL ELSE blocked_until END,
      reason=CASE WHEN $4 THEN 'LINE_MONTHLY_QUOTA'
        WHEN reason='LINE_MONTHLY_QUOTA' AND updated_at<=$3 THEN NULL ELSE reason END,
      updated_at=CASE WHEN $4 OR (reason='LINE_MONTHLY_QUOTA' AND updated_at<=$3) THEN greatest(updated_at,$3) ELSE updated_at END
      WHERE singleton=1 AND (quota_checked_at IS NULL OR quota_checked_at<=$3)`, [limit,used,now,exhausted]));
    return true;
  } catch { return false; }
}
