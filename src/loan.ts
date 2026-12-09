import { AppError, sha256 } from "./config";
import type { Database, Row } from "./db";
import { consentVersion, inputNotice, storageNotice } from "./loan-policy";
import { uuid } from "./research";

const hash = sha256([inputNotice, storageNotice].join("\n"));
export async function loanAction(db: Database, user: string, path: string, method: string, body: Row) {
  const identity = [user, consentVersion, hash];
  if (path === "loan/consent" && method === "GET") {
    const consent = await db.query("SELECT 1 FROM loan_simulation_consents WHERE (user_id,version,text_hash)=($1,$2,$3)", identity);
    return { accepted: !!consent.rows.length, version: consentVersion, hash };
  }
  if (method !== "POST" || !["loan/consent","loan/results"].includes(path)) throw new AppError("NOT_FOUND",404);
  if (body.version !== consentVersion || body.hash !== hash) throw new AppError("LOAN_CONSENT_CHANGED",409);
  const resultKeys = ["id","property","principal","monthly","annual","ratio"];
  const keys = ["version","hash", ...(path === "loan/results" ? resultKeys : [])];
  if (Object.keys(body).length !== keys.length || keys.some(k => !Object.hasOwn(body,k))) throw new AppError("INVALID_BODY");
  if (path === "loan/consent") {
    await db.query("INSERT INTO loan_simulation_consents(user_id,version,text_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",identity);
    return { accepted: true };
  }
  const {property,principal,monthly,annual,ratio} = body;
  const id = uuid(body.id);
  if (!["takajo","kumagawa"].includes(property) || ![principal,monthly,annual].every(v => Number.isSafeInteger(v) && v >= 0)
    || principal > 100000000 || annual !== monthly * 12 || !Number.isFinite(ratio) || ratio < 0 || Number(ratio.toFixed(1)) !== ratio) throw new AppError("INVALID_RESULT");
  return db.transaction(async tx => {
    const consent = await tx.query("SELECT 1 FROM loan_simulation_consents WHERE (user_id,version,text_hash)=($1,$2,$3)",identity);
    if (!consent.rows.length) throw new AppError("LOAN_CONSENT_REQUIRED",403);
    const args = [...identity,id,property,principal,monthly,annual,ratio];
    await tx.query("INSERT INTO loan_simulations(user_id,version,text_hash,id,property,principal,monthly,annual,ratio) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (user_id,id) DO NOTHING",args);
    const match = await tx.query("SELECT 1 FROM loan_simulations WHERE (user_id,version,text_hash,id,property,principal,monthly,annual,ratio)=($1,$2,$3,$4,$5,$6,$7,$8,$9)",args);
    if (!match.rows.length) throw new AppError("RESULT_CONFLICT",409);
    return { saved: true };
  });
}
