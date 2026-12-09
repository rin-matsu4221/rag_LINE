# Vercelへの開発用デプロイ

この構成のAPP_MODEはdevelopmentです。Vercel上のProductionは公開先の区分であり、正式実験の承認を意味しません。

2026-11-09更新：公開構成は[必要時起動への移行](on-demand-migration-2026-11-09.md)へ変更しました。migration 007、Queues受信Function、非公開container service `work`を使用し、常駐Daemonと定期巡回を廃止しています。現在の公開・診断・初回起動手順は移行文書を優先してください。以下のDaemon・330秒終了猶予・Daemon無料枠の説明は旧構成の記録です。

速度改善版は `CHECKPOINT_WRITE_MODE=final`、`LINE_LOADING_ENABLED=true`。公開前にmigration 003を適用します。元ログ・送信予約を確定した後に送信とログ整理を独立実行します。[実装と切り戻し](latency-improvement-implementation.md)を参照してください。

2026-11-06更新：現在は `PARTICIPANT_ENTRY_MODE=open`、`EXPERIMENT_TIME_RESTRICTION_ENABLED=false` で、コードなしの開発テストを受け付けます。[参加方法・同意記録・招待方式への復帰](participant-entry.md)を参照してください。以下の11月2日の招待連携・受付時間外の記録は変更前の状態です。

## 構成

- リポジトリのルートにあるvercel.jsonを使用し、VercelプロジェクトのRoot Directoryはルート（`.`）にします。`apps/web`をプロジェクトのRoot Directoryにしないでください。
- ServicesのwebでNext.jsを実行します。公開経路はトップページ、LIFF、静的アセット、health、LINE Webhook、LIFF APIだけです。`/api/admin/*`は公開しません。
- Daemonsのresearch-workerを1インスタンス実行します。一つのコンテナでPython FastAPI :8100とNodeワーカーを動かし、RAG通信は127.0.0.1内に限定します。Vercel Functionsの実行時間に回答生成を依存させません。
- コンテナ内のファイルは永続化しません。キュー・回答・送信状態は専用PostgreSQLに保存します。再起動時は既存のleaseと復旧処理を使い、途中の生成を自動再実行しません。
- graceful shutdownは330秒。ワーカーの実行中処理を完了させてからFastAPIを終了します。
- Dockerfile.workerと.dockerignoreで対象ソースを限定します。.env、招待コード、バックアップ、ログ、既存Web版は送信しません。

## 公開前

1. Vercelアカウントを接続し、このLINE版専用の新規プロジェクトを作成します。既存Web版のVercelプロジェクトを再利用しません。
2. `npm run deploy:check`で不足項目名と設定の一致を確認します。値は表示されません。DB fingerprintが一致する専用DBだけを使用し、`npm run db:migrate`で初期化します。
   このPCから通常のPostgreSQL接続がタイムアウトするため、Neon公式ドライバーでのWebSocket接続を確認しました。今回の環境では`DATABASE_TRANSPORT=neon-ws`をローカルとVercelの両方に設定します。接続ごとのトランザクションとロックは維持されます。Neon以外のホストへこの方式で接続することは拒否します。
   Neonのpoolerは接続時の`options`を拒否するため、search_pathとタイムアウトは各トランザクションの`SET LOCAL`で指定します。単発の問い合わせも同じ設定下で実行します。
3. Workers AI互換性確認で生成した`artifacts/bge-cloudflare-compatibility.json`だけをビルドに同梱します。他のartifactsは除外します。未生成なら4モデルの稼働確認は完了できません。
4. VercelのProduction環境変数へ、このLINE版のroot .envとservices/rag/.envの必要な値を登録します。共通キーは同じ値にし、元のWeb版の秘密ファイルを参照しません。`NEXT_PUBLIC_`で始めるのはLIFF IDだけです。
5. `APP_MODE=development`、`ADMIN_DEMO_ENABLED=false`、`INACTIVITY_ENABLED=false`を設定します。受付時間制限は初期状態では有効・受付枠なしです。本人だけの動作確認を始める際に受付条件を調整します。
6. `PUBLIC_ORIGIN`にVercelの安定したProductionドメイン（末尾スラッシュなし）を設定します。デプロイごとに変わるPreview URLをLINEへ登録しません。

## LINEとの接続

- LIFFエンドポイント: `https://<Productionドメイン>/liff`
- Messaging API Webhook: `https://<Productionドメイン>/api/line/webhook`
- LINEログインチャネルのIDを`LINE_LOGIN_CHANNEL_ID`へ設定します。Messaging APIのIDと取り違えないでください。
- LIFFをFull/openidで追加し、発行されたIDを`LIFF_ID`と`NEXT_PUBLIC_LIFF_ID`へ同じ値で設定します。両チャネルは同じプロバイダーにします。
- 環境変数を変更したらProductionを再デプロイします。特にNEXT_PUBLIC_LIFF_IDはビルド時に反映されます。
- LINEからアクセスする経路にはVercelのログイン画面が出ないようにする必要があります。Deployment Protectionの現在の設定を確認してから公開経路を検証します。
- Webhook検証後に利用・再送を有効化し、本人のLINEで招待連携→相談→回答→出典→終了→アンケートを確認します。第三者へのテスト送信は行いません。

## 管理・採点

管理APIをインターネットへ公開するためのcatch-all rewriteを追加しないでください。研究者PCでクラウドと同じDB・設定・BGE proofを使い、`npm run dev:web`だけを起動すると、従来の`npm run ops -- ...`とローカル採点が使えます。クラウドでワーカー稼働中に`npm run dev`を起動して追加ワーカーを作らないでください。ローカル管理デモは別途ローカルFastAPIが必要です。

`npm run db:verify`は実DBの識別情報、schema設定、別接続からのロック競合、ロールバックを確認します。研究データの行は追加しません。

## プランと未検証項目

2026-11-09追記: 実環境でHobby Daemonsの月間CPU枠5時間を使い切ったことによる停止を確認した。メモリ枠だけでなくCPU枠も考慮する必要がある。再デプロイでは解除されない。[原因・PCでの一時復旧・恒久復旧の選択肢](worker-outage-2026-11-09.md)を参照。

Services/Daemonsは現在ベータです。HobbyのDaemonsのメモリ枠は月420 GB-hoursで、1 GiBを常時動かすと約17.5日分です。1か月連続の運用を無料枠で保証できません。枠を超えると停止するため、実施期間とプランを確認してください。料金プランの変更は自動では行いません。

この時点のローカル検証は、外部接続・Vercel上のコンテナビルド・LINEからの実送信を代替しません。公開後に未署名Webhook拒否、管理API/Python非公開、DB接続、ワーカー起動、4モデルの生成、分割送信と復旧、LIFF認証と出典閲覧を確認します。

## 2026-11-02の実行記録

- Vercel公式JSONスキーマでvercel.jsonの検証に合格。
- Neon WebSocket接続、専用DB識別確認、LINEスキーマ初期化に成功。既存Webスキーマは存在しないことを確認。
- 実Neonの別接続間ロックとロールバックに合格。研究データの追加なし。
- 最終コードで型チェック、30件の隔離テスト、本番ビルド、ローカルHTTP起動確認に合格。画面/LIFF表示と未署名Webhook・未認証RAGの拒否を確認。
- LINE Botトークンは有効。設定されていたBotユーザーIDが公式APIの結果と異なったため、新プロジェクトの当該設定だけを修正。メッセージ送信なし。
- Web側に不足していたChroma設定は、新プロジェクト内のservices/rag/.envから同期。LINEログインチャネルIDは利用者提供PDFに表示された値を使用。
- BGEは254件のCollectionから12件を検証し、最小cosine 0.9999987512で合格。Chromaへの書き込みなし。
- 4 Embeddingすべてで実検索Top5と共通LLM（gpt-6-luna/medium）の回答生成に成功。実験会話の記録・LINE送信なし。
- Vercel CLI 65.9.0を取得。公開操作は認証済みVercel連携経由で実施しました。CLI自身のログインは別管理です。
- Docker DesktopのLinux engineは未起動ですが、Vercel上でワーカーコンテナのビルドとRegistryへの保存が完了しました。

## 公開結果（2026-11-02）

- チーム: `Rin's projects` / `rin-s-projects1`
- 専用プロジェクト: `rag-line-research` / `prj_vXDuRST5qQTSqdL6V0voaofnXyqe`
- 公開先: https://rag-line-rin-2026.vercel.app
- LIFF: https://liff.line.me/2012326558-NhESPvFM
- 有効デプロイ: `dpl_7dWPuQ1kNAgDWiKAk3u7sHMYfEwf` / READY / Production環境・APP_MODE=development
- ソースmanifest SHA256: `8d1cf8fba7382e72213913223f2b7916a4250d52bc8329eed0b9f3276acc5351`
- 初回はNext.jsの一時ファイル`.next/lock`の梱包で失敗しました。追跡対象から当該ファイルを除外して解消しました。ローカルでも一時ファイル・秘密ファイルの参照0件を確認しています。
- Production環境変数を登録し、LIFF IDを含むクライアントJSの配信を確認。秘密の値は表示していません。
- 公開URLのトップ・LIFF・healthは200。管理API・Python API・.envは404。未認証LIFF APIと未署名Webhookは401。
- 設定済みBotはMakeを使用していました。利用者の明示承認を受けてVercelへ切り替え、利用有効を維持。LINE公式テストは200/OK。チャットメッセージの送信は未実施。
- 元のMake接続先は`artifacts/line-webhook-before-vercel.json`にローカル保存しています。このファイルには秘密のURLが含まれるため、表示・共有・デプロイに含めないでください。
- ワーカーによるjobs/outbox両方の監視を実DBのテーブル統計の増加で確認。研究データの追加なし。Daemonのアプリログは無出力のため、稼働確認にDB側の観測を併用しています。
- 確認結果: `artifacts/vercel-http-check.json`、`artifacts/line-webhook-check.json`、`artifacts/worker-activity-check.json`。

残っている実機確認は、研究者本人のLINEでのログイン・招待連携・相談・出典・終了・アンケートです。相談受付は現在閉じています。開発用試験を始める際は、招待コードを発行し、developmentモードの受付条件を調整して再デプロイしてください。正式実験への切替は別の承認と専用DBが必要です。

公式資料（2026-11-02確認）:
- https://vercel.com/docs/services
- https://vercel.com/docs/services/config-reference
- https://vercel.com/docs/daemons
- https://vercel.com/docs/daemons/config-reference
- https://vercel.com/docs/daemons/limits
- https://developers.line.biz/ja/docs/liff/registering-liff-apps/
