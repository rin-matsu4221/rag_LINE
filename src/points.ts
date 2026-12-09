import { AppError } from "./config";
import type { Database, Sql } from "./db";
import { activeUser, one, uuid } from "./research";

export async function pointBalance(db: Sql, userId: string) {
  const row = await one(db, "SELECT balance,earned_points,spent_points FROM user_point_balances WHERE user_id=$1", [userId]);
  if (!row) throw new AppError("NOT_FOUND", 404);
  return { balance: Number(row.balance), earned: Number(row.earned_points), spent: Number(row.spent_points) };
}

export async function redeemPoints(db: Database, userId: string, lineId: string, amount: unknown, submissionId: unknown) {
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || amount > 2147483647) {
    throw new AppError("INVALID_POINT_AMOUNT");
  }
  const requestId = uuid(submissionId);
  // The transaction locks the same gate that serializes answer delivery and point accrual.
  return db.transaction(async tx => {
    const user = await activeUser(tx, userId);
    if (user.line_user_id !== lineId) throw new AppError("LINK_REQUIRED", 403);
    const previous = await one(tx, "SELECT points FROM point_redemptions WHERE user_id=$1 AND request_id=$2", [userId, requestId]);
    const current = await pointBalance(tx, userId);
    if (previous) {
      if (previous.points !== amount) throw new AppError("IDEMPOTENCY_CONFLICT", 409);
      return current;
    }
    if (current.balance < amount) throw new AppError("INSUFFICIENT_POINTS", 409);
    await tx.query("INSERT INTO point_redemptions(user_id,request_id,points) VALUES($1,$2,$3)", [userId, requestId, amount]);
    return { balance: current.balance - amount, earned: current.earned, spent: current.spent + amount };
  });
}
