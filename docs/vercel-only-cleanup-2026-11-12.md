# Vercel構成への整理（2026-11-12）

公開環境は2026-11-09のVercel Queues＋非公開Container Function構成を継続している。Oracle VM・DuckDNSは未作成で、LINE Webhook・LIFFの公開先も切り替えていない。

Oracle対応は別コピーではなく、共通コードへの選択分岐と専用配布物の追加だった。利用者の指示により、以下を削除した。

- Oracle専用の予約タイマー、内部HTTP受付、ワーカー、運用・準備・梱包・診断スクリプト。
- Dockerfile.web、deploy/oracle、artifacts/oracle、Oracle用ビルドログと移行手順書。
- npmのoracleコマンド、Next.jsのstandalone切替とOracle専用proxy、ヘルス表示・予約発行・DB接続のOracle分岐。

予約はVercel Queuesへ送る。DISPATCH_BACKENDは未指定またはvercelだけを許可し、削除済みの実行方式を指定した設定は起動時に拒否する。公開経路は既存のvercel.jsonの限定rewriteで管理する。LLM・Embedding・検索・プロンプト・研究snapshotには変更を加えない。

## 適用済みDB履歴

migrations/008_native_runtime.sqlは既にNeonへ適用した履歴なので、内容・ハッシュを変更せず保持する。scripts/migrate.tsと隔離テストも引き続き008を検証する。既存のruntime_controlはvercelのまま使用し、DB接続の実行識別もvercelに固定する。別基盤へ切り替える操作は削除した。

適用済みの追加列や履歴を巻き戻して会話・回答・評価を危険にさらす必要はないため、DBの削除・巻き戻しは行わない。残るDB履歴はOracleを起動・デプロイする機能ではない。

## 確認範囲

整理後の確認結果:

- 型チェック、Nodeの隔離テスト106件が成功。Oracle専用テストを削除し、Vercel固定設定・既存008との互換・受付停止・実行ガードを検証するテストに置き換えた。
- Pythonの隔離テスト106件と通信仕様照合が成功。最初の制限付き実行ではWindowsのgrpc読み込みで停止したため、通常環境でPython検証だけを再実行して成功した。実AI呼び出し・LINE送信はしていない。
- Vercel向け設定確認はconfiguration=valid、missing/conflictsなし。通常のNext.js本番ビルドが成功。
- 実Neonを読み取り専用で確認し、backend=vercel・epoch=1・受付有効、適用済み008とファイルのハッシュ一致を確認。
- 公開healthはHTTP 200、operationsVersion=3、workWakeup=vercel-queues-push、daemonRequired=false、periodicPolling=false。

新しいビルドは公開していない。公開中のVercelはOracle追加前の版なので、このローカル整理のための再デプロイは不要。会話・回答・評価の削除、DBの更新、LINEへのメッセージ送信は行っていない。
