# 設定・収集・採点・復旧の運用手順

2026-11-06更新：現在の公開先はVercelです。開発テストは招待コードなしのLINEトーク内同意で登録し、相談受付を開けています。[現在の参加方法と招待方式への復帰](participant-entry.md)、[公開環境の構成と検証記録](vercel-deployment.md)を参照してください。以下の10月30日の初期状態・ローカルTunnel構成の説明は履歴を含みます。

## 現在の位置づけ

2026-10-30、依頼者の回答により**開発用として納品**。正式実験の運用値は後で確認する。既存Web版の.env・DB・稼働プロセス・Chromaへの変更は行っていない。新規のローカルservice/admin/evaluation tokenだけを生成し、LINE用の.envファイル内に保存する。外部サービスの秘密は空欄。

## 独立環境

全コマンドを `S:\MyProjects\rag_LINE` で実行する。`S:\MyProjects\rag` をcwdにしない。node_modules、.venv、cache、artifactsも新プロジェクト内。Next3100/FastAPI8100に固定し、Web版3000/8000へフォールバックしない。FastAPIはloopback/単一workerだけ。

```powershell
npm ci --cache .npm-cache
uv sync --locked --extra cloud --extra evaluation --cache-dir .uv-cache
# 初回だけ。どちらかの宛先が存在すれば上書きせず停止する。
.venv\Scripts\python.exe scripts/setup_env.py
```

ルート.envにはDB/LINE/Next/workerの設定。services/rag/.envにはAI/Chroma/FastAPI/採点の設定。RAG_SERVICE_TOKENは両方、EVALUATION_API_TOKENは両方に同じ値（管理tokenとは別）。外部資格情報は新しいプロジェクト向けに用意する。OpenAI/Sarashina/Workers AI tokenはFastAPIだけ、Chroma読取資格情報はNextとFastAPIに設定する。NEXT_PUBLIC_はLIFF IDだけ。秘密値はチャット・ソース・ログ・ブラウザへ出さない。招待コードもAPIログへ残さない。

ANSWER_MODEL/REASONING_EFFORT/PROMPT_VERSION/同時実行/待機/各provider timeoutは両設定を一致させる。開始イベントのruntime_configとworker側期待値を照合し、違う場合は完成回答にしない。BGE検証ファイルは新プロジェクト内の既定artifactsパスを使う。プロンプト本文はmanifestに保存済みで、参照元と同一。アプリからChroma更新を行うAPIはない。

## 新規DBとマイグレーション

1. LINE版専用の空PostgreSQL databaseまたはNeonの専用プロジェクトを作る。Web版と別の接続先・roleを使う。開発DBと正式DBも別にする。PostgreSQL native接続（pg）を使い、NeonのtransactionをWebSocketサーバーレスAPIへ置き換えない。
2. 新しいDATABASE_URLをルート.envへ設定する。接続文字列をログに出さない。LINE_DATABASE_LABELを`rag-line-development`（正式は`rag-line-experiment`など）にする。
3. `npm run ops -- fingerprint`を実行。出るのはhost:port/databaseのSHA-256だけ。Neonのpoolerとdirectのホスト名は正規化する。新規接続先であることを研究者が確認し、そのhashをLINE_DATABASE_FINGERPRINTへ記入する。
4. `npm run db:migrate`。fingerprint/labelが未確認なら接続前に拒否。接続後もrag_researchスキーマがあれば拒否。未知のrag_lineは上書きせず拒否。既に適用したmigrationはlabel/fingerprint/SQL hashを照合するだけ。
5. 専用runtime roleはrag_lineだけに権限を付け、Web版DB/roleを共有しない。Neonへの実適用はこの納品では未実施。

`npm run ops -- fingerprint`は秘密なしで識別する補助であり、「新規DBであること」をAPIが証明する機能ではない。接続先の最終照合は研究者が行う。既存DBを対象にした試験用schema作成も今回行わない。

## LINEとLIFF

1. 新しいLINE公式アカウントを用意し、Messaging APIを有効化。新しいchannel secret/access token、bot user IDをルート.envへ設定。ユーザーIDをbot IDとして使わない。
2. Messagingと**同じprovider**にLINE Login channelを作成しLIFFアプリを追加。endpointは新しいHTTPSの`/liff`、scopeはopenidを有効化（必要に応じprofile）、LINE_LOGIN_CHANNEL_IDを設定。
3. LIFF IDをLIFF_IDとNEXT_PUBLIC_LIFF_IDへ同じ値で設定。公開してよいIDだけ。変更後はNextを再ビルドする。LIFFではgetIDTokenをサーバーへ送信し、表示名・参加者番号だけでは連携しない。
4. Botへの友だち追加を案内し、利用者は1対1トークを使う。LINE Login channelとの関連・友だち導線・同一provider ID対応を実アカウントで確認する。
5. Webhook URLは`https://<LINE専用host>/api/line/webhook`。Use webhookとredeliveryを有効化し、接続検証の空eventsへ200を返すことを確認する。公式アカウントの自動応答・あいさつ・手動返信と研究用案内の重複を整理する。
6. 「新しい相談」「相談を終えて評価する」をテキストコマンドまたはquick replyで使う。恒久rich menuは任意で、既存メニューへの変更は行っていない。終了ボタンは各会話ID、出典リンクは各回答IDを保持する。

LINE設定・実配信・端末内LIFFログインは未検証。表示名が一致しても他人の回答は閲覧できない。無効化/連携解除後は毎APIで拒否する。unfollowを受けるとblockedにし、followで戻っても研究者のrevoked/disabledは解除しない。

## ローカルHTTPS公開

ローカルNext/FastAPIを維持し、LINE専用hostからNext3100だけへTunnelを向ける。`deploy/cloudflared.example.yml`は新しいnamed tunnel用のパスallowlist。`/api/line/webhook`、`/api/liff/*`、`/liff`、必要な`/_next/*`とトップページだけを許可し、末尾404。`/api/admin/*`、FastAPI8100、Web版3000/8000は公開しない。管理者はloopback CLIを使う。

実際のtunnel UUID/秘密ファイルは専用に作成し、ソース外の保護された場所で管理する。cloudflaredの公式手順で作成・DNS設定を行い、以下を検証してから起動する（構文・実アカウント動作は未検証）。

```powershell
cloudflared tunnel --config deploy/cloudflared.yml ingress validate
cloudflared tunnel --config deploy/cloudflared.yml ingress rule https://<LINE専用host>/api/line/webhook
cloudflared tunnel --config deploy/cloudflared.yml ingress rule https://<LINE専用host>/api/admin/status
cloudflared tunnel --config deploy/cloudflared.yml run <LINE専用tunnel名>
```

WebhookやLIFFに対話的Cloudflare Access画面を挟まない。FastAPIを公開トンネルへ接続しない。プロキシがraw bodyを書き換えないこと、認証ヘッダー/token/queryをログへ記録しないこと、静的資産とLIFFリダイレクトが通ることを確認する。Tunnel公開はこの納品では実行していない。

## 起動・参加者・デモ

```powershell
npm run dev
# 本番ビルドは以下。FastAPI/workerは別のターミナルやプロセス管理で起動する。
npm run build
npm start
npm run dev:rag
npm run worker
```

devはポート占有時に拒否し、起動した自分の子プロセスのみ停止する。Windowsの子ツリー停止も保持したPIDだけを使う。workerはSIGINT/TERM後、新しいclaimを止め、進行中ジョブの確定を待つ。強制終了時はlease復旧に任せる。サービス管理の常駐登録/PCスリープ対策は運用環境で設定する。

```powershell
npm run ops -- status
npm run ops -- invite U001
```

上記のinvite操作は `PARTICIPANT_ENTRY_MODE=invitation` の場合に使います。現在の `open` ではコードの発行・入力は不要です。招待方式では、研究者が別経路で本人確認した参加者だけに招待を発行する。単回32byteランダム、30分期限、DBはhashだけ。CLIはコードを画面に表示せず新プロジェクトのartifacts/invitations内へ保存する。保護された経路で対象者だけへ渡し、共有端末・同期フォルダへ残さない。参加者はLIFF画面にコードを入力し、LINEサーバーが検証したsubと内部UUIDを連携する。コードを参加者番号と置き換えない。

```powershell
npm run ops -- revoke <内部ユーザーUUID>
npm run ops -- disable <内部ユーザーUUID>
```

連携解除/無効化で既存token経由のアクセスも拒否し、待機ジョブ/送信を止める。無効化の自動解除APIは提供しない。再連携には研究者が新規招待を発行する。研究データの一括削除APIはない。

管理者デモはADMIN_DEMO_ENABLED=trueを明示して内部CLIからだけ使う。

```powershell
npm run demo -- deploy/demo-request.example.json
```

同じRAG・全体実行枠を使うが、会話/質問/実行/評価やモデル割当件数を保存しない。結果は管理者の端末でだけ確認する。正式参加者の通常APIからモデルを選ぶ機能はない。開発データもsnapshotで識別し、正式DeepEval対象へ混ぜない。

## BGEとRAGの実接続確認（まだ実行していない）

新規資格情報を設定した後だけ実行。API利用料が発生し、Chromaはget/queryだけ。Web版の検証記録を新環境の合格実績として流用しない。

```powershell
$env:PYTHONPATH='services/rag/src'
.venv\Scripts\python.exe scripts/verify_bge_cloudflare.py
.venv\Scripts\python.exe scripts/verify_pipeline.py --providers all
```

新artifacts/bge-cloudflare-compatibility.jsonを作成し、最大12サンプル、cosine>=0.995、ID/文書hash/Top5一致数/対象Collection/件数の対応を保管する。失敗時はBGEを停止。原Collectionの再Embedding/変更はしない。Sarashinaの登録文書task_typeは作成記録と別に照合する。

## 収集と正式化

開発はAPP_MODE=development、EXPERIMENT_TIME_RESTRICTION_ENABLED=true＋空windowsで受付停止。検証参加者を試すときだけ開発DBで時間窓を明示する（制限OFFを使う場合も仮条件として記録）。無操作確認は既定OFF、600秒は仮値。

正式開始時は別DB・label・token/設定を準備し、Web版の非機密な運用値を[引き継ぎ表](research-handover.md)で照合する。全モデル同じLLM/effort/プロンプト・案内・評価条件にする。正式窓（offset付JST）と無操作確認の採否/時間を確定する。API送信・履歴選択・復旧方針も研究条件として承認する。

```powershell
# .env内の正式予定条件を設定した後、承認前でもこのコマンドだけは使用できる。
npm run ops -- snapshot
```

出力のsettingsとsettingsHashを研究記録に保存し、experiment-approval.example.jsonを新規のexperiment-approval.jsonにする。研究者名/実日時/hashと、本当に確認した5項目のconfirmationsを記入する。APP_MODE=experimentに変更して起動。hash不一致、未確認、BGE記録なし、外部設定不足は起動拒否。条件変更後は再承認が必要で、既存会話の条件を黙って変更しない。

## 実験後DeepEval

正式実験の終了後だけ実行。Next3100とChroma/OpenAIが必要、FastAPI不要。採点CLIはDB接続情報を使わず、別scopeのtoken付きAPIだけを使う。接続先はLINE版loopback3100、dataset markerも照合する。

```powershell
$env:PYTHONPATH='services/rag/src'
.venv\Scripts\python.exe -m evaluation.batch --limit 1
.venv\Scripts\python.exe -m evaluation.batch
```

DeepEval4.2.8標準3指標、回答時の保存model/effort、deepeval-v2。保存根拠hash不一致はfailed、検索0件Contextual Relevancyと主張0件FaithfulnessはNULL/not_applicable。理由/診断は永続化しない。成功0点は0。未回答ユーザー評価を採点0へ変換しない。再実行は成功済み指標を保持する。設定変更時は新しいEVALUATION_CONFIG_VERSIONを両者で運用記録に残す。版とモデル/設定の衝突を保存APIが拒否する。

## 開発テストのDeepEval（正式成績と分離）

保存済みの開発テストを採点する独立CLIを追加した。2026-11-09の対象と結果は[評価レポート](deepeval-development-results-2026-11-09.md)を参照。正式用 `evaluation.batch` の選択条件は変更しない。

```powershell
# 読み取り専用で開発データを抽出。既存snapshotの上書きは拒否する。
node --import tsx --env-file-if-exists=.env scripts/export-development-evaluation.ts
# 固定済みデータの採点。LLMのAPI利用料が発生する。
$env:PYTHONPATH='services/rag/src'
.venv\Scripts\python.exe -m evaluation.development
```

既定の入力・結果は `artifacts/deepeval-development-2026-11-09/`。採点CLIはDB・稼働中のWebアプリ・Chromaに接続せず、固定した入力と既存の評価用LLMを使う。研究DBへの書き戻しはない。各指標の完了ごとに結果を保存し、同じ入力・設定の再実行では成功済み指標を保持する。入力または設定が異なる場合は同じ結果ファイルへの再開を拒否する。失敗と対象外は点数NULLで扱う。

別のテストデータを追加する場合は、抽出スクリプトの対象・出力先を新しい版として明示し、既存入力・結果を削除・上書きしない。異なる回答LLM・推論設定が混在する入力は、評価条件の設計が必要なため現在の開発CLIでは拒否する。

## 障害復旧

2026-11-09以降のワーカーは、専用DBのLISTEN/NOTIFYで段階ごとに起床し、通知を取り逃した場合だけ30〜60秒間隔で補完する。必要migrationは6。Neonでは通知専用に同一DBの直接接続を1本使用する（通常クエリのpooler接続は維持）。接続先は既存fingerprintで照合する。通知接続が切れると自動再接続し、質問・送信は最大5秒間隔の補完へ切り替える。`WORKER_NOTIFICATION_STATUS` は接続状態だけを出す。詳細は[監視削減の実装記録](monitoring-reduction-2026-11-09.md)を参照。

```powershell
npm run ops -- status
npm run ops -- reconcile
npm run ops -- resend <質問UUID>
```

待機ジョブは再起動で取り出すが待機60秒を超えていればfailed。生成lease期限切れはinterrupted、途中本文を保持し自動再生成しない。利用者が元の質問の「生成を再試行」を選ぶと別試行。最新ターン/active/時間内/同条件だけ。

回答保存済みはoutboxだけ再開。同じ宛先/body/keyで送信履歴を保持する。unknownは最大5回、指数backoff、初回から23時間以内。同じ回答の後続単位は前単位がacceptedになるまで送らない。4xxは自動再試行しない。設定/権限を直した後の手動復旧は1回分の予算を追加し、キーを変えない。

期限を超えたunknown、会話終了後、後続質問開始後は自動/手動再送を拒否する。保存済み回答はLIFFリンクで確認し、新しい相談を案内する。管理者は状態を調査できるが、端末到達を推測してacceptedへ書き換えるAPIはない。再配信案内自体もLINE障害時は届かないので、statusで研究者が確認する。

## バックアップと復元

Neonの専用プロジェクトのPITR/保持期間を確認し、開発と正式のバックアップを分離する。pg_dump/pg_restoreが使える端末で、接続秘密はPGPASSFILEなどの保護ファイルで渡し、コマンド行へ埋め込まない。

1. 受付窓を閉じ、このLINE版だけで未完了job/送信を確認する。可能なら処理を排出し、LINE版workerだけを停止する。Web版は停止しない。
2. 接続先fingerprintとlabelを照合し、LINE専用DBをcustom形式でdump。例: `pg_dump --format=custom --schema=rag_line --file=<保護された出力.dump>`。PGHOST/PGDATABASE/PGUSER/PGPASSFILEは新DB専用設定で与える。
3. config snapshot/approval、provenance、lockfiles、BGE検証記録、Chroma元文書とCollection ID/件数/本文hashを別途保全する。資格情報は暗号化ストアで別管理する。研究用outboxと招待・LINE IDを含むDBバックアップはアクセス制限する。
4. 別の新DBへ`pg_restore --exit-on-error --no-owner <dump>`し、件数・外部キー・評価version・引用hash・採点対象IDを確認。復元DBはworkerを起動せず、旧送信outboxの再配信を防ぐ。
5. 復元DBを運用先へ切り替える場合は、新fingerprint/label/installationの変更を研究者が管理された手順で照合する。自動migrationは旧identityを拒否するため、確認なしに接続先を書き換えない。LINE再試行期限が過ぎたunknownを新キーで送らない。

今回バックアップ・PITR・実Neon復元・実Chroma復元は未実施。Chromaのexport/復元はデータ管理者が別databaseへ行い、このアプリは元Collectionを書き換えない。

## 費用と運用で確認する項目

pushを案内/回答/評価/無操作確認に使うため、公式アカウントの地域・プラン別メッセージ枠、追加配信の可否・上限、月次残数、ブロック時の扱いを確認する。固定金額/無料枠をコードに仮定しない。長文が5メッセージを超えると別リクエストになる。OpenAI/Sarashina/Workers AI/Chroma/Neon/Tunnelの利用枠・料金も別に確認する。

正式前には実端末の長文/引用/評価/再開、複数利用者、時計同期、長時間負荷、再起動・停止、native PostgreSQL複数接続の排他、管理パスの外部遮断、PC電源/スリープ/常駐化、バックアップ復元を検証し、検証記録へ追記する。

native PostgreSQLの競合確認用に`npm run test:native`も用意した。専用の**空の別テストDB**へmigrationし、labelを`rag-line-test-...`、APP_MODE=development、`LINE_NATIVE_TEST_ACK=ISOLATED_TEST_DATABASE`に明示した場合だけ実行する。12人の同時割当・8件の同時質問・4worker claimを複数pg clientで検査し、テストデータをそのDBへ残す。Web版DBや実験DBを試験先にしない。この納品ではnative試験を実行していない。
