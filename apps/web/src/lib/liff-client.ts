export function liffTarget(search: string) {
  const params = new URLSearchParams(search);
  let pending = new URLSearchParams();
  try { pending = new URL(params.get("liff.state") || "", "https://liff.invalid").searchParams; } catch { /* Fall back to direct parameters. */ }
  if (params.get("answer") || pending.get("answer")) return "answer";
  if (params.get("conversation") || pending.get("conversation")) return "conversation";
  const view = params.get("view") || pending.get("view");
  return view === "loan" || view === "points" ? view : "";
}
export async function withDeadline<T>(task: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([task(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("接続に時間がかかっています。通信状況をご確認のうえ、再読み込みしてください。")), ms); })]); }
  finally { clearTimeout(timer); }
}
export async function fetchLiff(url: string, options: RequestInit = {}, ms = 45000) {
  const controller = new AbortController();
  try { return await withDeadline(async () => {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return { response, result: await response.json() };
  }, ms); } finally { controller.abort(); }
}
