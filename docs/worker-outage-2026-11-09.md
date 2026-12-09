# 2026-11-09 LINE応答停止と一時復旧

## 原因

Webhookは受信できていたが、Vercelの常駐ワーカーが停止していた。Vercel runtime logsに次のプラットフォームエラーを確認した。

> Daemon stopped: this team used its Hobby Daemons quota of 5 CPU hours for this month.

現在と同じ保存済みソースをProductionへ再デプロイしたが、同じCPU枠制限で停止した。再デプロイがREADYでも、Daemonの稼働を保証しない。LINE送信上限の停止ではない。

- 対象: `rag-line-research` / `prj_vXDuRST5qQTSqdL6V0voaofnXyqe`
- 再デプロイ: `dpl_CvjVN2jGsgkZzvV65aWXir2kBkJd`（READY、保存済みソースの再デプロイ）
- 公開先: https://rag-line-rin-2026.vercel.app
- 原因確認時: 生成待ち1件、案内送信待ち2件。最終quota照会は11月7日22:41 JST。

## 一時復旧

LINE版専用のこのPCで、`node --env-file-if-exists=.env scripts/daemon.mjs`を非表示で起動。クラウドのWebhookと既存DBを使用し、FastAPIはloopback 8100、監視はloopback 8090のみ。プラン変更・別アカウント作成・研究設定の変更はしていない。

- PID記録: `artifacts/local-worker.pid`。この時点のPIDは37668。PIDは再利用されるため、停止時は必ず実行元・コマンドラインも照合する。
- ログ: `artifacts/local-worker.stdout.log` / `artifacts/local-worker.stderr.log`
- 非公開ヘルスチェック: `http://127.0.0.1:8090/health/ready`
- 生成・送信・ログ整理・保守の全4処理について200/readyを確認。
- DBのジョブ・outbox監視再開を確認。残っていた案内と待機期限切れ通知はLINE APIの送信受付済みに変わった。
- 待機期限切れの質問は自動再生成しない。参加者が通知内の「生成を再試行」を選択する。

PCの電源OFF・スリープ・ネットワーク切断時は回答処理が止まる。この起動はOS起動時の自動起動登録ではない。クラウドのCPU枠が復旧すると二重稼働になるため、クラウド再開時はローカル処理中ジョブの完了を確認してから一時ワーカーを停止する。

## 恒久復旧の選択肢

月間CPU枠の更新、利用条件を確認した上でのプラン変更、または別の常駐実行環境への移行が必要。料金変更は実施していない。既存のメモリ枠の説明だけでは、今回のCPU枠停止を予測できない。

## 診断

`scripts/diagnose-worker-outage.ts`はメッセージ本文・参加者識別子を出力せず、受信結果・キュー・送信状態・監視増分を読み取る。診断結果は`artifacts/worker-outage-diagnostic.json`に保存する。研究データへの書き込みは行わない。型チェックに合格。
