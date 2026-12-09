import test from "node:test";
import assert from "node:assert/strict";
import { initial, simulate } from "../apps/web/src/app/loan/calc";
const sample = { ...initial, property: "takajo", price: "２，３６０", income: "600", age: "45" };
test("住宅ローンの検算と返済負担率", () => {
  const result = simulate({ ...sample, other: "10000" }).result!;
  assert.equal(result.monthly, 69970);
  assert.equal(result.annual, 839640);
  assert.equal(result.ratio.toFixed(1), "16.0");
  assert.equal(simulate({ ...sample, rate: "0" }).result?.monthly, 56190);
  assert.equal(simulate({ ...sample, down: "2360" }).result?.monthly, 0);
  assert.ok(simulate({ ...sample, down: "2361" }).errors.down);
  assert.ok(simulate({ ...sample, age: "46" }).errors.years);
  assert.ok(simulate({ ...sample, age: "79", years: "1" }).result);
});
import { randomUUID } from "node:crypto";
import { loanAction } from "../src/loan";
import { TestDatabase } from "./database";
test("同意の版、許可項目、再送時の一意性", async () => {
  const db = await TestDatabase.create();
  try {
    const user = randomUUID();
    await db.query("INSERT INTO users(id,participant_code) VALUES ($1,'loan-test')",[user]);
    const policy = await loanAction(db,user,"loan/consent","GET",{});
    assert.ok("hash" in policy);
    const consent = { hash:policy.hash, version:policy.version };
    const body = { ...consent, id: randomUUID(), property:"takajo", principal:23600000, monthly:69970, annual:839640, ratio:14 };
    const post = (value:typeof body) => loanAction(db,user,"loan/results","POST",value);
    await assert.rejects(post(body),/LOAN_CONSENT_REQUIRED/);
    await loanAction(db,user,"loan/consent","POST",consent);
    await assert.rejects(post({...body, version:"expired"}),/LOAN_CONSENT_CHANGED/);
    await assert.rejects(post(Object.assign({},body,{ income:600 })),/INVALID_BODY/);
    await Promise.all([post(body),post(body)]);
    await assert.rejects(post({...body,ratio:15}),/RESULT_CONFLICT/);
    const rows = (await db.query("SELECT * FROM loan_simulations")).rows;
    assert.equal(rows.length,1);
    assert.deepEqual(Object.keys(rows[0]).sort(),"user_id id version text_hash property principal monthly annual ratio calculation_version simulated_at".split(" ").sort());
  } finally { await db.close(); }
});
