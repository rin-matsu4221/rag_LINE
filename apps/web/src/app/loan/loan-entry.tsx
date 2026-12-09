"use client";
import { useState } from "react";
import LoanForm from "./loan-form";
import { consentVersion, inputNotice, storageNotice, type LoanRecord } from "../../../../../src/loan-policy";

export type Consent = { accepted: boolean; version: string; hash: string };
export function LoanEntry({ consent, post }: { consent: Consent; post: (path: string, body: unknown) => Promise<unknown> }) {
  const [accepted, setAccepted] = useState(consent.accepted);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const policy = { version: consentVersion, hash: consent.hash };
  if (consent.version !== consentVersion) return <p role="alert">説明が更新されました。画面を再読み込みしてください。</p>;
  return <><section className="card"><h2>入力情報について</h2><p>{inputNotice}</p>
    {!accepted && <><h2>試算結果の保存について</h2><p>{storageNotice}</p>
      <button disabled={busy} onClick={async () => {
        setBusy(true); setError("");
        try { await post("loan/consent", policy); setAccepted(true); }
        catch { setError("同意を記録できませんでした。画面を再読み込みしてください。"); }
        finally { setBusy(false); }
      }}>結果の保存に同意して試算を始める</button>
      <a className="secondary" href="/liff" style={{display:"block",marginTop:16}}>同意せずに戻る</a>
      {error && <p role="alert">{error}</p>}</>}
  </section>{accepted && <LoanForm save={async (record: LoanRecord) => { await post("loan/results",{ ...policy,...record }); }} />}</>;
}
