"use client";
import type { LoanRecord } from "../../../../../src/loan-policy";
import { useRef, useState } from "react";
import { initial, properties, simulate, type Field } from "./calc";
import styles from "./loan.module.css";

const yen = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 0 });
export default function LoanForm({ save }: { save: (record: LoanRecord) => Promise<void> }) {
  const [form, setForm] = useState(initial);
  const [output, setOutput] = useState<ReturnType<typeof simulate> | null>(null);
  const pending = useRef<LoanRecord | null>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  async function persist(record: LoanRecord) {
    setStatus("saving");
    try { await save(record); if (pending.current === record) setStatus("saved"); }
    catch { if (pending.current === record) setStatus("failed"); }
  }
  function edit(key: Field, value: string) {
    setForm(previous => ({ ...previous, [key]: value }));
    pending.current = null; setStatus("idle");
    setOutput(null);
  }
  function field(key: Field, title: string, unit = "", hint = "") {
    const error = output?.errors[key];
    const attrs = { id: key, value: form[key], "aria-invalid": !!error, "aria-describedby": [hint && key+"-hint", error && key+"-error"].filter(Boolean).join(" ") || undefined };
    return <div><label htmlFor={key}>{title}{unit && "（"+unit+"）"}</label>
      {key === "property" ? <select {...attrs} onChange={e => edit(key, e.target.value)}><option value="">物件を選択</option>{Object.entries(properties).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select> :
      <input {...attrs} type="text" inputMode={key === "age" || key === "years" ? "numeric" : "decimal"} onChange={e => edit(key, e.target.value)} />}
      {hint && <small id={key+"-hint"}>{hint}</small>}{error && <p className={styles.error} id={key+"-error"}>{error}</p>}
    </div>;
  }
  const result = output?.result;
  return <><form className={styles.form} autoComplete="off" onSubmit={e => {
    e.preventDefault();
    if (pending.current) return;
    const next = simulate(form);
    setOutput(next);
    if (next.result) {
      const { principal, monthly, annual, ratio } = next.result;
      const record = { id: crypto.randomUUID(), property: form.property, principal: Math.round(principal), monthly, annual, ratio: Number(ratio.toFixed(1)) };
      pending.current = record;
      void persist(record);
    }
    requestAnimationFrame(() => document.getElementById(Object.keys(next.errors)[0] ?? "loan-result")?.focus());
  }}>
    <section className="card"><h2>物件と借入条件</h2><div className={styles.grid}>
      {field("property", "対象物件")}{field("price", "物件価格", "万円")}{field("down", "頭金", "万円")}
      {field("rate", "年利", "％", "初期値の1.3％は和建設に確認中の参考値です。変更できます。")}
    </div></section>
    <section className="card"><h2>収入と返済期間</h2><div className={styles.grid}>
      {field("income", "額面年収", "万円")}{field("other", "ほかの借入の毎月返済額", "円")}
      {field("age", "現在の年齢", "歳")}{field("years", "返済期間", "年", "最長35年、完済時80歳まで。")}
    </div></section>
    <p className="muted">試算すると結果を自動保存します。</p><button disabled={!!result} type="submit">試算する</button>
  </form>{result && <section tabIndex={-1} id="loan-result" className={styles.result}><h2>毎月の住宅ローン返済額</h2><strong>{yen.format(result.monthly)} 円</strong><dl>
    <dt>借入額</dt><dd>{yen.format(result.principal)} 円</dd><dt>年間返済額</dt><dd>{yen.format(result.annual)} 円</dd>
    <dt>返済負担率（ほかの借入を含む）</dt><dd>{result.ratio.toFixed(1)}％</dd></dl>
    <p role="status">{status === "saving" ? "保存中…" : status === "saved" ? "保存しました" : "保存できませんでした"}</p>
    {status === "failed" && <button onClick={() => pending.current && void persist(pending.current)}>同じ結果の保存を再試行</button>}
    <p className="muted">全期間同じ金利の元利均等返済で試算しています。ボーナス払い・管理費・修繕積立金・諸費用は含みません。</p></section>}</>;
}
