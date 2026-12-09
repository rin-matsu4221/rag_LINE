# LINE版の設計・Phase 1調査（2026-10-30）

構築先 `S:\MyProjects\rag_LINE`、読み取り専用参照元 `S:\MyProjects\rag`。両者と祖先にreparse pointなし。構築先は空。参照元はGit管理外（2026-10-26記録とGit読取結果一致）。再利用元SHA-256はprovenance.json。秘密ファイルは読まず、全ディレクトリ複製・リンク・参照元でのインストールやテストはしない。

## 根拠の優先順位

research-spec.json + 現行コードを正本に、2026-10-26 security更新、10-22保存仕様、10-20移行・v7変更記録を照合。READMEのevaluation「CLI未実装」、interfacesの「業務API未実装」は現行batch.pyやAPIと矛盾する古い説明。GPU情報は廃止。v6確認質問は互換処理だけ残しv7では作らない。

## 構成と境界

LINE → HTTPS Tunnel（パス限定）→ Next.js :3100（署名検証・参加者・DB・LIFF）→ PostgreSQL専用DB/schema `rag_line`。独立Nodeワーカー → loopback FastAPI :8100 → 既存の移植RAG（OpenAI/Sarashina/Workers AI/Chroma読取）。Web版の3000/8000やDBへ接続しない。FastAPIは単一プロセスを維持。クラウド全面移行なし。

公開するのは `/api/line/webhook`、`/liff`、`/api/liff/*`、Next静的資産。Webhookはraw bytes HMAC SHA256検証、LIFFはID tokenをLINEへverifyしclient_id/issuer/expiry/subを検査、DB上の連携・無効化と所有権も毎回検査。表示名や自己申告番号を本人確認に使わない。LINE LoginとMessagingは同一providerに置く。研究者が本人確認した上で発行する32byte単回招待を別経路で渡し、サーバー検証済LINEユーザーと紐づける。

管理・採点APIは別々の32文字以上のtoken。公開Tunnelでは管理パスを遮断し、loopbackからのみ利用する運用。デモは管理token+明示有効化、研究DBに会話や割当を作らない。FastAPIは別のBearer認証、公開しない。秘密や本文をログに出さない。

## 整合性

短いDB transactionでsingleton gate rowをFOR UPDATEし、モデル最小件数から暗号乱択、利用者/会話/質問/ジョブ/outbox更新を直列化する。ネットワーク生成はtransaction外。1利用者active会話1つ・会話busy質問1つを部分unique indexでも制約。古いpostbackは対象IDの所有権と状態を検査し、選択中会話に読み替えない。

質問・永続ジョブを同時保存してWebhookへ200。本文/完了試行/引用ID+hash/送信outboxは同一transactionで確定。途中記録は試行別checkpointとして残す。キュー待機は60秒上限、生成leaseはheartbeatで延長。停止生成はinterruptedとし自動再生成しない。明示再試行だけ同じ質問の別試行へ。生成済回答の送信再開でRAGを呼ばない。

送信はpush API、最初から不変UUID retry keyを付ける。5xx/通信失敗はunknown、同じbody/keyを上限付き指数backoffで再試行。409はaccepted-request-id付きだけ受付済扱い。初回から23時間を越える不明結果は自動送信しない。分割送信は送信単位と順序を保存。端末到達は保証しない。失敗質問はbusy解除し、履歴から除外。新しい質問を受け付けた後の古い回答復旧は履歴混入を防ぐため拒否する。

## Phase計画と検証境界

1 調査・引継表 → 2 PostgreSQL互換の分離DB/署名Webhook/永続worker/RAG保存送信 → 3 連携・均等割当・履歴・競合 → 4 LIFF引用/評価/無操作確認 → 5 lease/中断/再試行/計測 → 6 採点・運用手順。外部資格情報は未提供。モック試験と実LINE/Neon/Chroma/各API試験は別に報告。正式条件が未確認なら実験モードを起動拒否する。
