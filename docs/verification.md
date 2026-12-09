# 開発版の検証記録（2026-10-30）

2026-11-09の監視削減：型検査・Node 98テスト・公開用ビルド成功。DB通知で段階別に起床し、空振りの補完確認を30〜60秒へ削減。実Neonへmigration 6を適用し、別接続の通知とrollback抑止を研究行の追加なしで確認。Production `dpl_HXatrijJ2gcgJZSRmsFJaJ7cPaey` がREADY。公開HTTPで設定版・認証境界を確認。ただしHobbyの月間CPU枠でDaemonは引き続き停止し、実クラウドのCPU削減量・新ワーカーの実処理は未検証。[詳細](monitoring-reduction-2026-11-09.md)。

2026-11-07の物件一覧取得修正：実サービスの上限を超える1,000件指定を300件のページ取得へ修正。4モデルすべてで実Chromaの一覧取得、および指定物件への絞り込み・検索・引用付き回答生成を確認した。研究DBへの試験質問保存と実LINE送信はない。型検査・Node 93件・Python 102件・通信スキーマ一致が成功。[原因・修正・公開記録](catalog-failure-fix-2026-11-07.md)。

2026-11-07の精査対応：型検査・Node 93テスト・Python 100テスト・通信スキーマ一致・公開用ビルドが成功。ガード中の再試行拒否、既知停止時の解除、混雑制限、LINE頻度制限と同じキーでの再送、月次枠と回復、監視の無害化と停止検知、LIFF通信中止、DB版不足の起動拒否を検証。LINE専用Neonの追加migrationと実transaction排他・rollbackも成功。詳細と未確認範囲は[改善記録](audit-improvement-implementation.md)を参照。

2026-11-06のLIFF見出し修正：出典・アンケートのリンク先を認証前にも読み取り、読み込み中から目的に合う見出しと説明を表示する。共通の初期文言は「出典・アンケート」「回答の出典の確認と、相談後のアンケートにご利用いただけます。」へ変更した。型検査・公開用ビルドが成功。公開ページと配信JavaScriptで新しい文言、旧文言の除去、LIFF初期遷移のリンク先判定を確認し、既存の公開HTTP・認証境界チェックも成功した。実機上の新しい表示は未確認。

2026-11-06の自動ローディング調査・修正：本人のスマホでトークを開いて診断APIを直接実行し、HTTP 202・約358msの応答と、本人による実表示を確認した。通常の自動経路は成功記録がなく断定できなかったため、ワーカー開始時の表示要求・約5秒ごとの再要求・HTTP結果の記録を追加。60テストと型検査・公開用ビルドが成功。修正版を公開し、通常質問の開始時・更新時のHTTP 202と、本人によるスマホアプリでの自動表示を確認済み。PC版では表示されず、公式の表示対象もiOS／Androidのみ。公開HTTPの設定・認証境界、3処理のポーリング、LINE空イベント接続テストも成功した。

一時表示への修正：57テストと型検査に成功。受付の通常メッセージは既定OFF、標準ローディングのみ。受付後もoutboxに準備中の文面を作らないこと、ローディングAPIへ正常に依頼できること、回答送信段階で表示延長しないことを検証した。既存の送信管理記録は削除していない。

受付直後の文字案内追加：56テストと型検査・公開用ビルドに成功。案内の1回送信、回答が先に完成した場合の取消、案内の結果不明時に再送せず回答を継続すること、生成失敗時の取消、設定OFFを検証した。

2026-11-06の速度改善：型検査・51テスト成功。保存失敗、commit結果不明、登録解除、ログ展開前の出典・送信、ログ整理再試行、再起動、強制停止時の中断を検証。疑似ストリームでは保存関連処理86回→4回（通信待ち20msを加えたローカル比較）。4モデル各5件、計20件の実API生成・一括保存・出典復元・疑似送信・ログ整理も成功。既存参加者DBへの検証データ書き込みと実LINE送信は行っていない。実端末の表示とVercel／Neon経由の応答時間は本人の操作後に確認する。詳細は[実装記録](latency-improvement-implementation.md)を参照。

依頼者から「開発用として仕上げる」と回答を受けた。実装と独立環境でのモック検証を完了範囲にし、正式条件の確定や実サービスへの接続を完了したとは扱わない。

## 実行結果

|検査|このプロジェクトでの結果|境界|
|---|---|---|
|npm run check|型検査成功、Node test集計27 passed/0 failed|25件の業務シナリオ＋永続DB再オープン1件＋親テスト1件。PGlite0.5.13、外部APIはmock|
|python scripts/test_python.py|99 passed/0 failed|移植したRAG/契約/BGE互換性ゲート/Chroma読取adapter/DeepEval4.2.8＋mock judge、追加のLINE計測|
|ruff check / format --check|成功|services/scripts/evaluationのPython|
|export_contracts.py --check|成功|Pydantic schemaと保存JSON Schemaの一致。生成TS型は新schemaから再生成|
|npm run build|Next.js16.4.3の本番ビルド成功|App Router、Webhook、LIFF、管理API、静的ページ|
|node scripts/verify_local_start.mjs|成功、終了コード0|Next3100/FastAPI8100を実HTTP起動。トップ/LIFFシェル200、無署名Webhook401、未認証RAG拒否。外部API/DBなし。試験が起動したプロセスだけを停止|
|uv lock/sync --locked --offline|成功、113 installed packagesをaudit|LINE専用.venv、直接/推移依存をuv.lockに固定|
|npm install/audit|固定依存導入成功、検出0件|インストール時点の結果。将来の脆弱性を保証しない|
|verify_provenance.py|参照元49ファイルの取得時SHA-256と一致、2プロンプト本文も同一|参照元はread-only、Git管理外。全ディスクの完全性証明ではない|

本番ビルドはサンドボックスの.next作成がEPERMとなったため、新プロジェクト内で権限付き再実行し成功した。Python初回は一時ディレクトリの親がなく4件のsetup errorとなり、独立temp作成を修正。空回答の追加テストfixtureも修正後、最終99件を通過した。途中の失敗を成功実績に含めていない。

## 必須検証との対応

|要件|実施した検証|
|---|---|
|4モデル割当/固定|12利用者の同時作成で各3件、DB triggerで有効な別モデルへの変更を拒否、7ターンでも固定|
|Webhook再配信|同一event同時受信でも質問/jobは1件、duplicatesのみ増加。raw bytes変更と誤channelを拒否|
|連続投稿/競合|busy追加投稿を研究質問へ保存しない。end/newの競合、古いpostback・古いtimestampの対象取り違えを拒否|
|待機と中断|queuedはlease cleanup対象外。実行guard中も待機60秒超を別ポリシーで失敗化。2worker相当claimは1件、期限切れ試行をinterruptedにし再生成しない|
|明示再生成|以前のpartial/試行を保持、新attemptだけ採用。失敗・途中を履歴へ渡さない|
|原子的確定|outbox INSERTへ故障注入しanswer/採用ID/完了をrollback。checkpoint本文は残る|
|保存後送信/結果不明|lease停止→unknown→同じbody/key。accepted-request-id付き409だけ受付済と扱う。4xx/上限/23時間期限を検査|
|長文|emojiを含む全文のUTF16分割、引用番号の保持、5msgを超える2送信単位の順序、先行単位未完了では後行をclaimしない|
|過去引用/権限|新しい会話を開始しても元answer/会話に対応。別利用者404、hash不一致409、取得不能503|
|評価|endedと評価を別管理。未評価で新規相談。再送同version、変更新version、payloadとidempotency IDの不一致を拒否|
|無操作確認|LINE API受付前には予定なし、新質問で旧予定cancel、1会話の受付済確認1件、自動終了なし|
|時間外|新質問/新会話を拒否。終了・引用・評価は時間gateを通さない|
|速度/NULL|FastAPI limiter待機をRAG TTFTへ含めない。進行イベントはTTFT対象外。0とNULL保持、sender停止時duration=NULL、失敗に正常metricsを捏造しない|
|保存整合性|質問/job/attempt/answer/chunks/outbox/evaluationのFKと採用条件。JSON Schema/SSE連番/実行ID検査|
|DeepEval|正式収集・採用済・送信API受付済だけ抽出。開発/デモ/未送信は除外。score0/NULL、成功保持、設定版衝突、根拠hash照合|
|環境分離|旧FastAPI8000接続を拒否、DB未確認/正式未承認を拒否、新プロジェクト専用依存と設定。旧APIへの採点接続を拒否|

## Phaseごとの到達点

1. **調査・設計**: 絶対パス/reparse point/空の構築先を確認。現在の固定仕様と旧資料の矛盾を整理。引き継ぎ表、境界、状態、計測、再利用hashを保存。
2. **最小経路**: 分離PGliteで署名Webhook→永続質問/job→validated SSE（mock）→回答/outbox commit→LINE送信（mock）まで通過。DBを閉じて再オープンした待機jobも処理。
3. **会話/参加者**: 単回招待、LINE verify（mock）、無効化、均等割当、履歴、処理中の競合を通過。
4. **引用/評価**: 所有権API、保存hash、過去ID、評価version/idempotency、無操作競合を通過。LIFF SDKの型でビルド。実端末ログイン/表示は未検証。
5. **復旧/計測**: DB故障注入、lease/送信不明、再試行上限、分割、時間/欠測を検査。プロセス強制終了のnative環境長期試験は未実施。
6. **採点/運用**: 移植DeepEval＋mock judgeとLINE専用抽出/保存を通過。起動・公開・収集・採点・バックアップ・復旧・正式前確認手順を保存。実採点/実backup restoreは未実施。

## 実サービス・未検証

実LINE Messaging API／LINE Login verify／端末LIFF、公開HTTPS/Tunnel、専用Neonへのmigration/複数接続ロック、新規資格情報による4 Embedding/Chroma/OpenAI、BGEの新互換性記録、実DeepEval judge、料金/配信枠、時刻同期、長時間負荷、バックアップ/PITR/復元は未検証。

Docker daemonが利用できなかったためnative PostgreSQLは起動していない。PGliteはSQL/制約/トランザクションと組込DB永続化を検査できるが、独立PostgreSQLプロセス間のロックやNeonネットワーク障害を証明しない。専用空test DB向けの`npm run test:native`を用意したが実行していない。

既存Web版の文書にある実接続/品質検証の成功は、LINE版の実績へ算入していない。外部サービスへの書き込みや公開・研究参加者への実送信は行っていない。

## 再利用と変更

pipeline/cloud/Embedding/BGE/根拠hash/研究spec/契約/SSE/DeepEvalと必要テストを49ファイル単位で移植。プロンプト本文は不変。FastAPI port8100、LINE用計測と実行設定snapshot、BGE報告のproject内制約、LINE専用採点URL/dataset markerを追加。Nodeのprotocol本文上限はPythonの20000 Unicode文字と一致させ、LINE送信は別にUTF16で分割する。NextのブラウザUI・Auth.js・Web用DB処理はLINE受付/LIFF/専用永続queueへ置き換えた。

**開発版実装・モック検証済み／実サービス未検証／正式実験開始不可**を納品時の状態とする。正式化の残項目はrunbookと引き継ぎ表に記載している。
