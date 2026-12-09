"use client";
import { useEffect, useRef, useState } from "react";
import { evaluationFields } from "../../../../../src/survey";
import { fetchLiff, liffTarget, withDeadline } from "../../lib/liff-client";
import { officialSources, type SourceReference, type SourceLink } from "../../../../../src/source-links";

import { LoanEntry, type Consent } from "../loan/loan-entry";

type Message = { id: string; question: string; answer: string | null; answerId: string | null; state: string };
type Conversation = { id: string; status: string; startedAt: string; endedAt: string | null; evaluation: Record<string, string | number | null> | null; messages: Message[] };
type Points = { balance: number; earned: number; spent: number };
type PointRequest = { amount: number; request_id: string };
const friendly = (code: string) => ({
  EVIDENCE_CHANGED: "保存された出典と現在の資料が一致しません。研究担当者へご連絡ください。",
  EVIDENCE_UNAVAILABLE: "出典を取得できませんでした。時間をおいてもう一度開いてください。",
  NOT_FOUND: "この回答・相談は閲覧できません。LINEに届いた元のリンクを確認してください。",
  LINK_REQUIRED: "参加者登録が必要です。下の案内に沿って登録してください。",
  INVALID_OR_EXPIRED_INVITATION: "連携コードを確認できませんでした。期限切れの場合は担当者に再発行をご依頼ください。",
  CONVERSATION_NOT_ENDED: "アンケートは相談を終了してから回答できます。",
  UNAUTHENTICATED: "認証を確認できませんでした。LINEのリンクからもう一度開いてください。",
  INSUFFICIENT_POINTS: "ポイント残高が不足しています。残高をご確認ください。",
} as Record<string, string>)[code] || "操作を完了できませんでした。時間をおいてもう一度お試しください。";

export default function LiffPage() {
  const [token, setToken] = useState(""), [ready, setReady] = useState(false), [linking, setLinking] = useState(false);
  const [loanConsent, setLoanConsent] = useState<Consent | null>(null);
  const [entryMode, setEntryMode] = useState("");
  const [view, setView] = useState<ReturnType<typeof liffTarget>>("");
  const [phase, setPhase] = useState("LINE認証を確認しています…");
  const [conversation, setConversation] = useState<Conversation | null>(null), [answer, setAnswer] = useState<SourceLink[] | null>(null);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [saving, setSaving] = useState(false);
  const [points, setPoints] = useState<Points | null>(null);
  const [pendingPoints, setPendingPoints] = useState<PointRequest | null>(null);
  const [confirmAmount, setConfirmAmount] = useState<number | null>(null);
  const spending = useRef(false);
  const pointRequestKey = useRef("");
  const pendingSubmission = useRef<{ hash: string; id: string } | null>(null);
  async function loadEntry() {
    const { response, result } = await fetchLiff("/api/liff/entry", { cache: "no-store" }, 10000);
    if (!response.ok || !["open", "invitation"].includes(result.mode)) throw new Error("参加方法を確認できませんでした。再読み込みしてください。");
    setEntryMode(result.mode);
  }
  async function api<T>(path: string, auth: string, body?: unknown): Promise<T> {
    const { response, result } = await fetchLiff(`/api/liff/${path}`, { cache: "no-store", method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) { if (result.error === "LINK_REQUIRED") { setLinking(true); await loadEntry(); } throw new Error(friendly(result.error), { cause: result.error }); }
    return result;
  }
  async function load(auth: string) {
    const params = new URLSearchParams(window.location.search);
    if (liffTarget(window.location.search) === "loan") {
      setLoanConsent(await api<Consent>("loan/consent", auth));
      setNotice("");
      return;
    }
    if (liffTarget(window.location.search) === "points") {
      setPhase("ポイント残高を読み込んでいます…");
      setPoints(await api<Points>("points", auth));
      try {
        const saved: PointRequest | null = JSON.parse(pointRequestKey.current ? sessionStorage.getItem(pointRequestKey.current) || "null" : "null");
        if (saved && Number.isSafeInteger(saved.amount) && saved.amount > 0 && typeof saved.request_id === "string") setPendingPoints(saved);
      } catch { /* The current page can still reuse its request ID. */ }
      return;
    }
    setPhase(params.get("answer") ? "出典を読み込んでいます…" : params.get("conversation") ? "相談とアンケートを読み込んでいます…" : "参加状況を確認しています…");
    if (params.get("answer")) {
      const result = await api<{ citations: SourceReference[] }>(`answers/${encodeURIComponent(params.get("answer")!)}/sources`, auth);
      const links = officialSources(result.citations);
      setAnswer(links);
      if (links.length === 1) window.location.replace(links[0].url);
    }
    else if (params.get("conversation")) setConversation(await api<Conversation>(`conversations/${encodeURIComponent(params.get("conversation")!)}`, auth));
    else {
      const session = await api<{ linked: boolean }>("session", auth);
      setLinking(!session.linked);
      if (!session.linked) await loadEntry();
      if (session.linked) setNotice("参加者登録は完了しています。相談はLINEのトークから始められます。");
    }
  }
  async function spendPoints(request: PointRequest) {
    if (spending.current) return;
    spending.current = true;
    setPendingPoints(request); setSaving(true); setError(""); setNotice("");
    try { if (pointRequestKey.current) sessionStorage.setItem(pointRequestKey.current, JSON.stringify(request)); } catch { /* Keep the request in page state. */ }
    function clearPending() {
      setPendingPoints(null);
      try { if (pointRequestKey.current) sessionStorage.removeItem(pointRequestKey.current); } catch { /* A repeat is idempotent. */ }
    }
    try {
      setPoints(await api<Points>("points/redeem", token, request));
      clearPending();
      setNotice(`${request.amount}ポイントの利用を記録しました。`);
    } catch (e) {
      if (e instanceof Error && e.cause === "INSUFFICIENT_POINTS") {
        clearPending();
        try { setPoints(await api<Points>("points", token)); } catch { /* The error banner offers a reload. */ }
      }
      setError((e as Error).message);
    }
    finally { spending.current = false; setSaving(false); }
  }
  useEffect(() => {
    let alive = true;
    function updateView() {
      setView(liffTarget(window.location.search));
    }
    (async () => {
      try {
        updateView();
        const liffId = process.env.NEXT_PUBLIC_LIFF_ID;
        if (!liffId) throw new Error("LINE連携の準備中です。研究担当者にご確認ください。");
        const { default: liff } = await withDeadline(() => import("@line/liff"), 20000);
        if (!alive) return;
        await withDeadline(() => liff.init({ liffId }), 20000);
        if (!alive) return;
        updateView();
        if (!liff.isLoggedIn()) { liff.login({ redirectUri: window.location.href }); return; }
        const auth = liff.getIDToken();
        if (!auth) throw new Error("LINE認証を取得できませんでした。もう一度開いてください。");
        const subject = liff.getDecodedIDToken()?.sub;
        if (subject) pointRequestKey.current = `pending-point-redemption:${subject}`;
        if (alive) { setToken(auth); await load(auth); }
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : "接続できませんでした。"); }
      finally { if (alive) setReady(true); }
    })();
    return () => { alive = false; };
  }, []);
  return <main>
    <header><span className="eyebrow">住まいの相談</span><h1>{linking ? "参加者登録" : view === "loan" ? "住宅ローン試算" : view === "points" ? "ポイント" : answer || view === "answer" ? "回答の出典" : conversation || view === "conversation" ? "会話終了後のアンケート" : "出典・アンケート"}</h1>{view !== "points" && view !== "loan" && <p>{answer || view === "answer" ? "回答で使われた資料を、引用番号から確認できます。" : conversation || view === "conversation" ? "相談を振り返りながら、ご自身の感じ方をお聞かせください。" : "回答の出典の確認と、相談後のアンケートにご利用いただけます。"}</p>}</header>
    {!ready && <p role="status">{phase}</p>}
    {error && <div role="alert" className="alert">{error}<button className="secondary" onClick={() => window.location.reload()}>再読み込み</button></div>}
    {linking && token && entryMode === "open" && <section className="card"><h2>LINEのトークから登録</h2><p>招待コードは必要ありません。Botのトークにメッセージを送り、表示される説明を確認して「同意して相談を始める」を押してください。</p><p>登録後、この画面を再読み込みすると、出典やアンケートを確認できます。</p></section>}
    {linking && token && entryMode === "invitation" && <section className="card"><h2>研究担当者から受け取ったコード</h2><p>本人確認の後に発行された、1回限りの連携コードを入力してください。</p><form onSubmit={async e => {
      e.preventDefault(); setSaving(true); setError(""); const form = e.currentTarget;
      try { await api("link", token, { invitation: new FormData(form).get("invitation") }); form.reset(); setLinking(false); setNotice("参加者連携が完了しました。LINEから「新しい相談」を選んでください。"); await load(token); }
      catch (e) { setError((e as Error).message); } finally { setSaving(false); }
    }}><label>連携コード<input name="invitation" type="password" autoComplete="off" required maxLength={100} /></label><button disabled={saving}>連携する</button></form></section>}
    {view === "loan" && loanConsent && !linking && <LoanEntry consent={loanConsent} post={(path, body) => api(path, token, body)} />}
    {notice && <p role="status" className="notice">{notice}</p>}
    {points && !linking && <section className="card">
      <h2>現在の残高　{points.balance.toLocaleString("ja-JP")} pt</h2>
      <p className="muted">獲得 {points.earned.toLocaleString("ja-JP")} pt ／ 利用 {points.spent.toLocaleString("ja-JP")} pt</p>
      {pendingPoints ? <><p>{pendingPoints.amount}ポイントの利用を再試行できます。すでに記録済みの場合は二重に差し引かれません。</p><button type="button" disabled={saving} onClick={() => void spendPoints(pendingPoints)}>{saving ? "処理中…" : "同じ利用を再試行"}</button></> : confirmAmount !== null ?
        <><p>残高から{confirmAmount}ポイントを差し引きます。</p><button type="button" onClick={() => {
          setConfirmAmount(null);
          void spendPoints({ amount: confirmAmount, request_id: crypto.randomUUID() });
        }}>利用を確定する</button><button type="button" className="secondary" onClick={() => setConfirmAmount(null)}>キャンセル</button></> : points.balance > 0 ?
        <form onSubmit={e => {
          e.preventDefault();
          const amount = Number(new FormData(e.currentTarget).get("amount"));
          if (!Number.isSafeInteger(amount) || amount < 1 || amount > points.balance) return;
          setConfirmAmount(amount);
        }}>
          <label>使うポイント数<input name="amount" type="number" inputMode="numeric" min={1} max={points.balance} step={1} required /></label>
          <button disabled={saving}>利用内容を確認する</button>
        </form> : <p>相談で回答を受け取ると1ポイント、相談後のアンケートに回答すると5ポイント貯まります。</p>}
    </section>}
    {answer && <section className="card">
      {answer.length ? <ul>{answer.map(source => <li key={source.url}><a href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a></li>)}</ul>
        : <p>この回答から開ける公式ページはありません。</p>}
    </section>}
    {conversation && <>
      {conversation.status !== "ended" ? <section className="card"><p>相談はまだ進行中です。LINEで「相談を終えて評価する」を選んでください。</p></section> : <section className="card"><h2>アンケート</h2><p>会話は終了しました。回答の品質や使いやすさについて、評価にご協力ください。下の会話履歴を見返しながら回答できます。</p><p className="muted">各項目を1（低い）〜5（高い）で評価してください。{!conversation.evaluation && " 回答すると5ポイント獲得できます。"}{conversation.evaluation && ` 保存済み v${conversation.evaluation.version}。内容を変更して再保存できます。`}</p>
        <form onSubmit={async e => {
          e.preventDefault(); setSaving(true); setError(""); setNotice("");
          const data = new FormData(e.currentTarget), payload = { ...Object.fromEntries(evaluationFields.map(([key]) => [key, Number(data.get(key))])), comment: data.get("comment") };
          const serialized = JSON.stringify(payload), digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized)))).map(v => v.toString(16).padStart(2, "0")).join("");
          const key = `evaluation-send-${conversation.id}`;
          let submission = pendingSubmission.current?.hash === digest ? pendingSubmission.current : { hash: digest, id: crypto.randomUUID() };
          try { const saved = JSON.parse(sessionStorage.getItem(key) || "null"); if (saved?.hash === digest) submission = saved; } catch { /* Unavailable storage retains ordinary in-page retry. */ }
          pendingSubmission.current = submission;
          try { sessionStorage.setItem(key, JSON.stringify(submission)); } catch { /* In-page retries still reuse the same operation ID. */ }
          try { const result = await api<{ version: number; pointsAwarded: number }>(`evaluations/${conversation.id}`, token, { ...payload, submission_id: submission.id }); setNotice(`ご協力ありがとうございます。アンケートを保存しました（v${result.version}）。${result.pointsAwarded ? ` ${result.pointsAwarded}ポイント獲得しました。` : ""}`); await load(token); }
          catch (e) { setError((e as Error).message); } finally { setSaving(false); }
        }}>
          {evaluationFields.map(([key, label]) => <label key={key}>{label}<select name={key} required defaultValue={conversation.evaluation?.[key] ?? ""}><option value="" disabled>選択してください</option>{[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}</select></label>)}
          <label>コメント（任意）<textarea name="comment" rows={4} maxLength={4000} defaultValue={String(conversation.evaluation?.comment || "")} /></label><button disabled={saving}>{saving ? "保存中…" : "アンケートを保存"}</button>
        </form></section>}
      <section className="card"><h2>対象の会話履歴</h2><p className="muted">未回答でも新しい相談を開始できます。このリンクから後で評価できます。</p>{conversation.messages.map(m => <article className="turn" key={m.id}><h3 className="pre">{m.question}</h3>{m.answer ? <><p className="pre">{m.answer}</p>{m.state !== "delivered" && <p className="muted">LINE送信未確認。研究上の会話履歴・採点から除外されています。</p>}<a href={`?answer=${encodeURIComponent(m.answerId!)}`}>この回答の出典を見る</a></> : <p className="muted">この質問は{m.state === "interrupted" ? "処理中断" : "未完了"}です。完成した回答はありません。</p>}</article>)}</section>
    </>}
    <footer>相談の続きはLINEのトークから。評価への回答は任意です。</footer>
  </main>;
}
