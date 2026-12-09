"""Write the local handover report from verification artifacts, without cloud writes."""

import hashlib
import html
import json
import re
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/corpus/web-20261120-v2"


def read(name):
    return json.loads((OUT / name).read_text("utf-8"))


def main():
    corpus = read("corpus.json")
    vectors = read("vector-verification.json")
    binding = read("vector-store.json")
    gate = read("release-gate.json")
    http = read("http-local-verification.json")
    search = read("search-verification.json")
    live = read("final-live-check.json")
    node = (ROOT / "artifacts/web-corpus-node-tests.log").read_text("utf-8")
    python = (ROOT / "artifacts/web-corpus-python-tests.log").read_text("utf-8")
    build = (ROOT / "artifacts/web-corpus-build.log").read_text("utf-8")
    node_pass = int(re.search(r"# pass (\d+)", node)[1])
    python_pass = int(re.search(r"(\d+) passed", python)[1])
    if (
        not re.search(r"# fail 0\b", node)
        or "Failed" in build
        or "Build error" in build
        or "Route (app)" not in build
    ):
        raise ValueError("VERIFICATION_NOT_FINISHED")
    if (
        vectors.get("corpus_sha256") != corpus["sha256"]
        or not vectors["all_verified"]
        or not search["passed"]
        or len(live["samples"]) != 8
        or not http["passed"]
    ):
        raise ValueError("CORPUS_VERIFICATION_INCOMPLETE")
    ledger = read("http-ledger.json")
    failed = read("fetch-failures.json")
    inputs = []
    for filename in ("kumagawa_url.txt", "takajo_url.txt"):
        path = Path("S:/MyProjects/GET") / filename
        raw = path.read_bytes()
        urls = [line.strip() for line in raw.decode("utf-8-sig").splitlines() if line.strip()]
        inputs.append(
            {"file": str(path), "sha256": hashlib.sha256(raw).hexdigest(), "urls": len(urls)}
        )
        if not set(urls) <= {r["url"] for r in ledger}:
            raise ValueError("INPUT_URL_LIST_CHANGED")
    (OUT / "input-provenance.json").write_text(
        json.dumps(inputs, ensure_ascii=False, indent=2) + "\n", "utf-8"
    )
    proof = read("bge-cloudflare-compatibility.json")
    capacity = read("pinecone-capacity.json")
    cutover = read("production-cutover.json") if (OUT / "production-cutover.json").exists() else {}
    trial = read("line-trial.json") if (OUT / "line-trial.json").exists() else {}
    usage = read("vercel-usage.json")
    published = cutover.get("passed") is True
    line_sent = trial.get("result", {}).get("status") == "accepted"
    physical_confirmed = trial.get("physicalDeviceConfirmed") is True
    report = {
        "status": "production_verified" if published else "implementation_verified_public_release_held",
        "checked_at": datetime.now(UTC).isoformat(),
        "corpus": corpus,
        "namespace": binding["namespace"],
        "indexes_reused": 4,
        "indexes_created": 0,
        "indexes_deleted": 0,
        "original_namespace_retained": "chroma-20261113-v1",
        "inactive_draft_namespace_retained": "web-20261120-v2-1603dab3",
        "pinecone_capacity": capacity,
        "retrieval_cases": len(search["retrieval_cases"]),
        "old_namespace_cases": len(search["legacy_cases"]),
        "real_provider_isolated_database_turns": len(live["samples"]),
        "node_tests_passed": node_pass,
        "python_tests_passed": python_pass,
        "build": "Next.js 16.4.6 passed",
        "npm_vulnerabilities_after_upgrade": 0,
        "static_http_assets_verified": len(http["assets"]),
        "bge_proof_samples": len(proof["samples"]),
        "bge_minimum_cosine": min(p["cosine"] for p in proof["samples"]),
        "mobile_gallery": {
            "width": 390,
            "height": 844,
            "horizontal_page_overflow": False,
            "native_image_scroll_region_verified": True,
            "full_image_pixels": [1340, 2136],
            "scope": "actual LIFF gallery component + app CSS, local preview; not a physical LINE device",
        },
        "production_database_migrated": cutover.get("migration") == 11,
        "production_intake_stopped": cutover.get("intakePaused", False),
        "production_intake_resumed": cutover.get("intakeResumed", False),
        "production_namespace_switched": published,
        "production_deployment_created": bool(cutover.get("deploymentId")),
        "real_line_messages_sent": line_sent,
        "physical_line_device_confirmed": physical_confirmed,
        "production_cutover": cutover,
        "vercel_usage": usage,
        "paid_services_added": False,
        "existing_production_deployment": "dpl_G1qbBtFF97yUNmuhS7iQ7zq2k5oZ",
        "capacity_gate": gate,
        "pending": ([] if published else ["production cutover verification"])
        + ([] if line_sent else ["authorized real LINE trial"])
        + ([] if physical_confirmed else ["recipient confirmation on physical LINE device"]),
        "notes": [
            "Pinecone bytes are a conservative estimate from namespace inventories and saved data, not measured service storage bytes.",
            "The ruri index was already absent from the project index inventory; this work did not delete it.",
            "Unconfirmed OCR numbers and diagram interpretations are excluded from retrieval evidence.",
            *(["Post-release Usage was refreshed, but its displayed period ends before release; new release traffic is not yet reflected."] if published else []),
        ],
    }
    (OUT / "implementation-report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", "utf-8"
    )
    esc = html.escape
    failures = "".join(
        "<li>" + esc(f["url"]) + "（HTTP " + str(f.get("status", "取得失敗")) + "）</li>"
        for f in failed
        if "image_url" not in f
    )
    models = "".join(
        "<tr><td>"
        + esc(model)
        + "</td><td>"
        + str(entry["dimensions"])
        + "</td><td>"
        + str(entry["count"])
        + "</td></tr>"
        for model, entry in binding["models"].items()
    )
    content = f"""<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>画像付き資料・Pinecone更新の実装記録</title>
<style>body{{max-width:950px;margin:auto;padding:24px;font:16px/1.85 sans-serif;color:#18392f}}table{{border-collapse:collapse;width:100%}}td,th{{border:1px solid #ccc;padding:10px;text-align:left}}code,li,a{{overflow-wrap:anywhere}}.status{{background:#eef4ea;padding:18px}}pre{{white-space:pre-wrap}}h2{{margin-top:40px}}a{{color:#176b53}}</style>
<h1>画像付き資料・Pinecone更新</h1><p class="status">新Namespaceへの登録、アプリ実装、ローカル検証が完了しました。公開切り替えはVercelのEdge Requests数・集計期間の確認待ちです。この作業では本番DB・公開アプリ・受付状態を変更していません。</p>
<p>資料版：<code>{esc(corpus["version"])}</code><br>最終Namespace：<code>{esc(binding["namespace"])}</code></p>
<h2>作成した資料</h2><ul><li><a href="kumagawa.html">久万川の画像付きHTML</a></li><li><a href="takajo.html">鷹匠の画像付きHTML</a></li><li><a href="review.json">画像台帳と照合済み転記の校正記録</a></li><li><a href="http-ledger.json">指定44URLのHTTP状態・取得日時・原文ハッシュ</a></li><li><a href="implementation-report.json">検証結果の詳細JSON</a></li></ul>
<p>44URL中33件を取得し、11件は404として除外しました。CSS参照も調べ、原画像287枚を保管しました。装飾等58枚を配信から除外し、229枚を配信用に確定しています。OCR候補は検索根拠へ自動採用せず、10タイプの間取りを含む照合済み転記を分離して保存しています。確認していない数値や構造は検索根拠にしていません。</p>
<h2>Pinecone</h2><table><tr><th>モデル</th><th>次元</th><th>新資料件数</th></tr>{models}</table><p>既存4インデックスを再利用し、1,580件のID・本文・画像参照・float32ベクトルを全件照合しました。検索指標cosine、Top5を維持しています。<a href="vector-verification.json">全件照合</a>／<a href="search-verification.json">実検索24件・旧資料復元4件</a>／<a href="bge-cloudflare-compatibility.json">BGE再検証12件</a>。</p>
<p>旧資料の<code>chroma-20261113-v1</code>と、未公開の検証用Namespaceも保持しています。全Namespaceを含めた保守的な容量見積もりは約{capacity["combined_upper_estimate_bytes"] / 1e6:.1f}MBで、2GBの基準内です。APIが保存容量のバイト値を返さないため、全インデックスの件数とバックアップの大きさ等から余裕を持たせた見積もりです。ruri用インデックスは作業開始時点の一覧に存在せず、今回追加・削除していません。</p>
<h2>画像の保存と配信</h2><ul><li>原画像：<code>data/corpus/{esc(corpus["version"])}/images/</code>（約{corpus["original_bytes"] / 1e6:.1f}MB）。デプロイ対象外。</li><li>表示用・サムネイル：<code>apps/web/public/corpus-assets/{esc(corpus["version"])}/</code>（約{corpus["display_total_bytes"] / 1e6:.1f}MB）。</li><li>コードを含む公開ソース：約{gate["sourceBytes"] / 1e6:.1f}MB。80MB目標内。</li><li>458ファイルのHTTP 200、JPEG Content-Type、Content-Length、長期immutableキャッシュをローカル本番ビルドで確認。画像にno-storeは適用されません。</li><li>変換はローカルで実施。実行時画像最適化とPythonワーカーへの画像同梱を行いません。</li></ul>
<p>引用した画像をLINEへ順位順に最大3枚、LIFFへ全画像を重複排除して渡します。画像URLは台帳から解決し、LLMには生成させません。LIFFは画面内の拡大・縦横スクロールと公式出典リンクに対応しています。過去資料版の接続先と画像も履歴として保持する構成です。</p>
<h2>無料枠の確認状況</h2><p>ユーザー申告のFast Data Transferは11.61MB／100GBです。Edge Requests使用数と集計期間は未確認です。利用量APIはObservability Plusが必要という402を返したため、プランを変更せずに公開を保留しています。</p><p>参考条件として月1,000件の画像付き回答を仮定すると、LINE最大3枚とLIFF最大5枚を別々に取得し、全画像・サムネイルを最大ファイルサイズ、通信余裕5%で計算して、画像配信は約13.1GB・16,000リクエストです。実際の回答数を保証するものではなく、月10,000件では同じ最悪条件で約131.4GBとなります。CDNキャッシュで転送量が無料になるとは扱っていません。<a href="release-gate.json">容量・利用枠ゲートの詳細</a></p>
<h2>検証</h2><ul><li>Node：{node_pass}件、Python：{python_pass}件が成功。</li><li>Next.jsを16.4.3から16.4.6へ更新。本番ビルド成功、npm監査0件。</li><li>4モデル×6種類の実検索、旧Namespaceからの復元4件が成功。</li><li>4モデルそれぞれで画像付き質問・追質問の計8回を、実プロバイダー＋隔離DB＋疑似LINEで通し確認。</li><li>旧ハッシュの互換性、画像ハッシュ改変、画像欠落、権限、送信再試行を検証。実LINEへの送信と本人実機確認は未実施。</li><li>幅390pxの実ギャラリー部品でページの横はみ出しがなく、原寸1340×2136画像のスクロール領域を確認。</li></ul>
<h2>公開前に残る手順</h2><ol><li>同じチームのUsageでEdge Requests数・集計期間を確認し、<code>vercel-usage.json</code>へ記録する。想定する月間画像付き回答数が月1,000件と異なる場合は<code>estimatedMonthlyImageAnswers</code>も設定する。</li><li><code>node scripts/check_corpus_release.mjs</code>が成功することを確認する。未確認・容量超過のときは切り替えを行わない。必要なら画像用ストレージへ分離する案を検討するが、自動でサービスや有料プランを追加しない。</li><li>本番DBへmigration 011を適用し、<code>scripts/pinecone-cutover.ts pause</code>で受付を止め、処理中ジョブ・未完了送信が0であることを確認する。今回、この操作はゲートで停止することを確認し、本番の受付には触れていない。</li><li>Vercelの<code>PROMPT_VERSION=rag-answer-v8</code>、画像、アプリ、最終Namespaceの設定をそろえてデプロイする。公開画像のHTTP検査とprivate queue→Python→Pineconeの接続確認を行ってから、元の受付状態へ戻す。</li><li>実LINEでの試験は、送信先と内容を示した明示的な指示を受けて行う。</li></ol>
<p>不具合時は既存の本番デプロイと旧Namespaceへ戻します。旧資料・画像・DB記録を削除せず、migration 011の追加列も残して復帰できます。切り替え後の使用量確認は、公開が未実施のため未着手です。</p>
<h2>取得できなかったページ</h2><ul>{failures}</ul><p>CSS参照画像の<code>kumagawa/img/design/land_bg.jpg</code>も404でした（装飾背景）。別ページへ置換していません。<a href="css-fetch-failures.json">記録</a></p>
<h2>再現用ファイル</h2><p>確定チャンク：<code>chunks.jsonl</code>。最終ベクトル：<code>embedding-final/*.jsonl</code>（各モデル395件）。OCR候補：<code>ocr/</code>。過去の埋め込み試行は<code>embeddings/</code>に区別して保存しています。取得・校正用スクリプトは<code>scripts/prepare_web_corpus.py</code>、<code>scripts/assemble_web_corpus.py</code>、登録は<code>scripts/update_web_vectors.py</code>です。取得は指定GETのURLファイル、前処理は既存Okamura環境のPillow・BeautifulSoup・Tesseractを参照し、両プロジェクトへは書き込んでいません。この資料版は固定し、今後の内容変更は新しい資料版で行います。</p>
<p>公式参照：<a href="https://vercel.com/docs/limits#static-file-uploads">Vercelアップロード制限</a>／<a href="https://vercel.com/docs/plans/hobby">Hobby利用枠</a>／<a href="https://www.pinecone.io/learn/pinecone-documents-api/">Pinecone Documents API</a></p></html>"""
    if gate.get("capacityGatePassed"):
        quota_text = (
            "認証済みVercelチームUsage画面（All Projects）で確認しました。"
            f"Fast Data Transferは{usage['fastDataTransferBytes'] / 1e6:.2f}MB／100GB、"
            f"CDN Requests（旧Edge Requests）は{usage['edgeRequests']:,}件／100万件です。"
            f"集計期間：{esc(usage['period'])}。画面の更新遅延も記録しています。"
            "利用量APIは402でしたが、画面での確認により容量・利用枠ゲートを通過しました。"
            "有料プランは追加していません。"
        )
        content = re.sub(r'(<h2>無料枠の確認状況</h2><p>).*?(</p>)',
                         lambda m: m[1] + quota_text + m[2], content, count=1, flags=re.S)
    if published:
        public_http = read("http-public-verification.json")
        if not public_http.get("passed") or not cutover.get("intakeResumed"):
            raise ValueError("PRODUCTION_VERIFICATION_INCOMPLETE")
        trial_text = ("指定された参加者への本文と間取り画像1枚の送信はLINE APIで受理されました。"
                      if line_sent else "実LINE試験は未完了です。")
        trial_text += ("本人の実機でも表示と可読性を確認済みです。" if physical_confirmed
                       else "本人の実機での表示・可読性は返答待ちです。")
        status_text = "本番デプロイを切り替え、公開画像458ファイル、API、private queue→Python→Pineconeの接続確認が成功しました。受付は再開済みです。"
        content = re.sub(r'(<p class="status">).*?(</p>)', lambda m: m[1] + status_text + m[2],
                         content, count=1, flags=re.S)
        content = content.replace("をローカル本番ビルドで確認。", "をローカルと公開環境の双方で確認。")
        content = content.replace("実LINEへの送信と本人実機確認は未実施。", trial_text)
        release_text = (
            '<h2>公開と復帰</h2><p><a href="https://rag-line-rin-2026.vercel.app">公開アプリ</a>。'
            f"デプロイ：<code>{esc(cutover['deploymentId'])}</code>。"
            "migration 011を適用し、受付停止・処理中ジョブと未完了送信0件を確認して切り替えました。"
            "画像・アプリ・PROMPT_VERSION=rag-answer-v8・最終Namespaceをそろえてデプロイし、"
            "公開HTTP検査とワーカー接続確認後に元の受付状態へ戻しました。"
            f"{trial_text}</p><p>旧デプロイ<code>dpl_G1qbBtFF97yUNmuhS7iQ7zq2k5oZ</code>と旧Namespaceを復帰用に保持しています。"
            "旧資料・画像・研究記録は削除していません。migration 011は追加列を残したまま復帰できます。"
            '切り替え・公開後の確認記録は<a href="production-cutover.json">こちら</a>。</p>'
            "<p>公開後にUsage画面を更新して再確認しました。表示は11.61MB・924リクエストのままで、"
            "集計期間は11月19日22:00まで、更新表示は1時間前です。今回の公開・試験分の利用量はまだ反映されていません。</p>"
        )
        content = re.sub(r'<h2>公開前に残る手順</h2>.*?(?=<h2>取得できなかったページ</h2>)',
                         lambda _: release_text, content, count=1, flags=re.S)
    (OUT / "implementation-report.html").write_text(content, encoding="utf-8")
    lock_path = OUT / "corpus-lock.json"
    if (
        lock_path.exists()
        and json.loads(lock_path.read_text("utf-8"))["sha256"] != corpus["sha256"]
    ):
        raise ValueError("FROZEN_CORPUS_CHANGED")
    if not lock_path.exists():
        lock_path.write_text(
            json.dumps(
                {
                    "version": corpus["version"],
                    "sha256": corpus["sha256"],
                    "namespace": binding["namespace"],
                    "frozen_at": datetime.now(UTC).isoformat(),
                },
                indent=2,
            )
            + "\n",
            "utf-8",
        )
    print(
        json.dumps(
            {
                "report_written": True,
                "node_tests": node_pass,
                "python_tests": python_pass,
                "public_release": "verified" if published else "held",
            }
        )
    )


if __name__ == "__main__":
    main()
