# LINE住まい相談Bot · Embedding比較研究

LINEの1対1トークで、高知の「ビ・ウェル久万川」と「ビ・ウェル鷹匠 ザ・レジデンス」について、公式の物件資料を根拠に回答します。相談ごとに4種類のEmbeddingモデルのいずれかを割り当て、同じ相談では同じモデルを使います。回答の根拠、処理時間、アンケート結果を研究用に記録します。

## LINEでできること

- 利用説明に同意して相談を開始します。久万川・鷹匠・両物件の3モードから選び、相談中も切り替えられます。受け付け済みの質問は、受付時の物件設定で処理します。
- リッチメニューから、物件選択、質問例、ポイント、住宅ローン試算、高知のビ・ウェル公式サイトを開けます。質問例は間取り・駐車場・最寄り駅・買い物の4項目です。
- 回答に引用番号が付き、出典ボタンから公式の掲載ページを開けます。掲載元を確認できる画像も、タップすると該当する公式ページが開きます。
- 回答がLINE APIに受理された質問1件につき1ポイント、終了後のアンケートの初回回答で1相談につき5ポイントが貯まります。ポイント画面で残高の確認と利用ができます。アンケートへの回答は任意です。

## システム構成

| 役割 | 実装 |
|---|---|
| LINE受付・利用者画面 | Next.jsでLINE Webhookを受け付け、LIFFでアンケート・ポイント・ローン試算を表示 |
| 処理の起動 | Vercel Queuesで生成・送信・ログ・保守を起動し、非公開のContainer FunctionでNodeワーカーとPythonのRAG処理を実行 |
| データ保存 | Neon PostgreSQLに相談・質問・回答・評価・ポイント・送信予約を保存 |
| 検索 | Pineconeで公式資料のチャンクをコサイン類似度で検索 |
| 回答 | 検索した根拠から共通LLMで回答を生成し、保存済みの回答をLINEへ送信 |

公開環境は予約に応じてワーカーを起動します。生成キューの並行実行枠は最大2件です。アプリ側では開発モードで最大2件、正式実験モードで1件に制限されます。LINEへの送信状況が不明な場合は、保存済みの回答と同じ再送キーを使って復旧します。

### 検索と資料

- 比較対象は `sarashina3-embedding`、`BAAI/bge-m3`、`text-embedding-3-small`、`text-embedding-3-large` です。
- 質問と選択中の物件に応じて検索します。物件モードに対応する所定の質問例は、設定により検索文の書き換えを省略できます。
- `RAG_RERANK_ENABLED=true` の場合、Pineconeの `bge-reranker-v2-m3` で最大15件の候補を並べ替え、最大5件を回答生成に使います。両物件を検索するときは、候補がある物件ごとに少なくとも1件を残します。リランカーのタイムアウトやAPIエラー時は類似度検索の候補から選びます。
- 現行の資料版は `web-rebuild-20261202-v1` です。版とインデックスの対応は [vector-store.json](packages/contracts/vector-store.json) にあります。旧版への参照は、保存済み回答の出典や画像を復元するために保持しています。

## ローカルで開発する

Node.js 22.17以降の22系、npm 10以上、Python 3.12または3.13、uvを用意します。以下はリポジトリのルートで実行します。

```powershell
npm ci
uv sync --locked --extra cloud --extra evaluation
# 初回のみ。既存の設定ファイルがある場合はそのファイルを編集する
.venv\Scripts\python.exe scripts/setup_env.py
```

設定例は [.env.example](.env.example) と [services/rag/.env.example](services/rag/.env.example) です。実接続を試す場合は、専用のLINE・LIFF、Neon、Pinecone、各AI APIの資格情報を設定します。設定例の検索先はChromaです。現行のPinecone構成で起動する場合は、両方の設定ファイルで `VECTOR_BACKEND=pinecone` を指定してください。共有されたインデックスを利用できない場合は、[資料構築・登録手順](docs/pinecone-corpus-build-prompt.md) に沿って、自分の環境向けに準備します。

専用DBの `DATABASE_URL` と `LINE_DATABASE_LABEL` を設定したら、`npm run ops -- fingerprint` が出力する値を `LINE_DATABASE_FINGERPRINT` に設定します。接続先を確認してから、次を実行します。

```powershell
npm run db:migrate
npm run dev
```

`npm run dev` はNext.js（3100）、FastAPI（8100）、ローカルワーカーを起動します。公開環境と並行して開発する場合は、ローカル用のDBを使います。詳細は [設定・起動・運用手順](docs/runbook.md) を参照してください。

### 外部サービスなしで動作を確認する

```powershell
npm run check:all
```

Nodeの型チェック・テスト、Pythonのテスト、共通の通信仕様を検証します。NodeのDBテストはローカルのPGliteを使用します。Next.jsのビルドは `npm run build` で確認できます。

## Vercelで運用する

- リポジトリのルートにある [vercel.json](vercel.json) と [Dockerfile.functions](Dockerfile.functions) が公開構成を定義します。LINE Webhookは `/api/line/webhook`、LIFFは `/liff` を設定します。
- 対象DBで最新のマイグレーションを適用し、`npm run deploy:check` で公開前の設定を確認します。BGEを利用する構成では、対象環境の互換性検証結果 [bge-cloudflare-compatibility.json](artifacts/bge-cloudflare-compatibility.json) を同梱します。
- 運用手順は [Vercelの必要時起動構成](docs/on-demand-migration-2026-11-09.md) と [VercelへのデプロイとLINE接続](docs/vercel-deployment.md) を参照してください。資料更新用の原本・中間成果物は `data/corpus/` に置き、Gitから除外しています。LINEで配信する画像は `apps/web/public/corpus-assets/` にあります。

## 研究データと計測

- `questions.acceptance_to_line_api_ms` は質問受付からLINE APIが回答の最終送信単位を受理するまでの時間です。端末での表示完了時刻は別途実機で確認します。[状態・計測仕様](docs/state-and-metrics.md)
- VercelのProductionは公開先の区分です。研究上の正式実験は `APP_MODE=experiment` と環境に対応した承認記録で制御します。開発テストの会話は正式なDeepEvalの抽出対象から除外されます。[研究条件](docs/research-handover.md)・[正式実験の承認例](experiment-approval.example.json)
