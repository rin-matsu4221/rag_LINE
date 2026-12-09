# 必要時起動への移行（2026-11-09）

## 構成

LINE Webhook → Neonへの業務データ・起動予約の同時保存 → Vercel Queues → 非公開HTTP Function → 回答生成／LINE送信／ログ整理。

`vercel.json` から常駐Daemonを取り除き、非公開container service `work` と5種類のキュー受信Functionへ変更。起動予約はmigration 007の`work_dispatches`に保存する。キューには予約UUIDだけを送り、質問本文やLINE IDは送らない。公開URL・LIFF ID・LINE接続先は同じ。正式実験への切替は行わない。

常時ループ、DB LISTEN、30〜60秒の補完巡回、15分の残数巡回は公開構成では実行しない。処理中のリース期限、待ち行列の期限、送信・ログ整理の再試行、設定済みの場合の無操作期限があるときだけ、期限に合わせた遅延メッセージを予約する。進行中の生成には既存のリース更新とローディング更新を残す。仕事がなければ次の起動を予約しない。

## 保存・重複・障害

- 生成途中はメモリ保持、完成回答・出典・主要計測・元ログ・送信予約は一括確定する。その後に送信とログ整理を独立実行する。
- DBトリガーが業務更新と同じトランザクションで起動予約を保存する。ロールバック時は予約も消える。
- Webhookはキュー受付を確認してから200を返す。登録失敗は503とし、LINEの再配信時は重複イベントでも未登録予約を再送する。
- 予約UUIDをキューの冪等キーに使う。登録成功の応答だけ失われても同じキーで再送する。キュー再配信もDBの状態・排他制御で重複採用を防ぐ。
- キューへの登録は認証が自動提供されるNext Functionに集約する。非公開コンテナはDBの予約を未登録のまま残し、Nextの受信処理がHTTP結果不明の場合も含めて登録してからキューへ完了応答する。再配信でコンテナ側が既に完了していても、未登録予約の転送は省略しない。処理途中で双方が終了した場合はキュー再配信と先に予約した待機期限確認で回復する。
- 完成回答の送信再試行は同じ保存回答・LINE retry keyを使う。生成中断は中断・欠測として保存し、LLMを自動再実行しない。利用者が「生成を再試行」を選ぶと別の試行になる。
- DB確定後、キュー受付前に落ちる隙間はWebhook再配信・次の操作・管理者の一回限りの起動で回復する。キューが一度も受け付けずLINE側の再配信も尽きた場合、完全無操作での自動復旧は保証しない。常時巡回をなくすこととの交換条件。
- キュー保持は7日。長期間の停止や期限切れでは未完了予約を点検し、管理者が新しい予約IDで再投入する。生成が既に始まった質問は自動生成の対象にしない。
- LINE送信残数はWebhook／送信処理に伴って確認する。残数回復だけを検知する定期処理はない。再開時は操作または管理者起動で確認する。

## 実行時間と課金

HobbyのFunction上限は300秒。アプリの研究条件（生成上限300秒など）は変更しないが、コールドスタートや通信・保存を含むプラットフォームの300秒と同一ではない。上限付近ではプラットフォームが先に終了する可能性があり、リース期限確認で中断にする。将来、長時間実行の条件を変える場合は別途検討する。

Container Functionは無通信時に自動縮退する。直後に同じプロセスが残っていても、アイドル時のDB監視やタイマー処理は実行しない。初回や長時間利用後はPython起動による待ち時間がある。Functions・Queues・DB・Container Registryの使用量は残るため、無料利用やCPUゼロを保証する変更ではない。停止中だったDaemonの月間CPU枠をリセットするものでもない。

公式資料: [Queues](https://vercel.com/docs/queues)、[Container Runtime](https://vercel.com/docs/functions/runtimes/container)、[Services bindings](https://vercel.com/docs/services/bindings)、[Function duration](https://vercel.com/docs/functions/configuring-functions/duration)。

## 検証・公開手順

1. `npm run check`、`npm run build`、`npm run deploy:check`。
2. `npm run db:migrate`。専用DBの識別子・既存migration hashを検証して007を追加する。
3. 秘密値を除いた実行ソースだけをアップロードし、既存Vercelプロジェクトへ公開する。
4. `node scripts/verify_deployment.mjs`で公開URL、認証拒否、非公開経路、実行バージョンを確認する。
5. `node --import tsx --env-file-if-exists=.env scripts/verify-on-demand.ts`で運用診断予約だけを作り、キュー→非公開Function→Python起動→完了保存→Next側の次予約登録→2件目の完了を確認する。質問・AI生成・LINEテスト送信はしない。
6. 成功後、同じコマンドに`--bootstrap`を付けて保存済み起動予約を一回登録する。以前受け付けた実際の仕事があれば通常処理される。

ローカル管理APIの`resend`・`log-retry`・`reconcile`は、署名付き空Webhookで公開側のキュー登録を起動する。DeepEvalの保存・抽出はキュー登録を必要としない。

## 検証記録

隔離DBテストで、予約のロールバック、登録失敗・応答不明からの再送、生成・送信・ログ整理、重複生成防止、リース中断、アイドル状態の無予約、診断と業務処理の分離を検証。全104件のNodeテストが成功。公開環境の結果は`artifacts/on-demand-probe.json`、`artifacts/on-demand-bootstrap.json`、`artifacts/vercel-http-check.json`と`.vercel/deployment.json`を参照する。

最終公開は`dpl_CYmmXWQArJm4xKudp2sxzf9h1KfS`（READY）。実環境の診断2件の連鎖は約14.7秒で成功。初期診断ではコンテナ側のQueue登録が失敗したため、登録をNext側へ集約して修正した。失敗した運用診断2件は終了扱いにして再試行を止めた。初回の予約引き継ぎ後、未完了・未登録予約は0件。公開経路・未認証拒否・非公開経路の検証も成功した。

この移行で有料LLM生成やLINEへの架空の質問・メッセージは追加していない。生成・LINE送信・ログ整理の処理は隔離DBとモックで検証し、実環境ではDB・キュー・非公開通信・Python起動・次予約への引き継ぎを検証した。CPU削減率や、実際の回答の待ち時間は今回未計測。
