# 公式仕様の確認（2026-10-30）

実装時に以下の公式資料を開き、インストールした採用版の型・コードと照合した。将来の仕様変更時は固定依存を無断更新せず再検証する。

|対象|確認した仕様・実装箇所|公式資料|
|---|---|---|
|Webhook|raw bytesによるHMAC SHA256/Base64、JSON変換前に署名検査。webhookEventId重複排除、非同期化|[署名](https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/)、[受信](https://developers.line.biz/en/docs/messaging-api/receiving-messages/)|
|送信再試行|pushに初回からretry key。同じ宛先/body、24時間内有効。5xx/timeout再試行、2xx/409受付済、4xxは自動再試行しない。アプリは23時間上限に保守化|[再試行](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/)|
|全文分割|text最大5000 UTF16 code units、最大5メッセージ/リクエスト。上限だけで分割し順序・引用を保持|[Messaging API reference](https://developers.line.biz/en/reference/messaging-api/nojs/)、[送信](https://developers.line.biz/en/docs/messaging-api/sending-messages/)|
|LIFF|SDKのgetIDTokenをサーバーへ送り、verify APIへid_token/client_id。クライアントの自己申告profileを信頼しない|[サーバーでの利用](https://developers.line.biz/en/docs/liff/using-user-profile/)、[verify](https://developers.line.biz/en/reference/line-login/#verify-id-token)、[LIFF SDK](https://developers.line.biz/en/reference/liff/)|
|Next.js 16.4.3|採用版同梱docs/01-app/01-getting-started/15-route-handlers.mdを読取。Web Request/Response、async params、App Router route handlers|[公式BFF](https://nextjs.org/docs/app/guides/backend-for-frontend)|
|@line/liff 2.31.2|インストール版の型でinit/login/isLoggedIn/getIDTokenを確認。openid scopeが必要|[LIFF API](https://developers.line.biz/en/reference/liff/)|
|pg 8.23.1|同一clientでtransaction、pool.queryでBEGIN/COMMITを分散しない|[node-postgres transactions](https://node-postgres.com/features/transactions)|
|PGlite 0.5.13|NodeでのPostgreSQL互換組込DB、create/query/transaction/file永続化|[PGlite API](https://pglite.dev/docs/api)|
|OpenAI 3.29.0|移植adapterはResponses parse/create、streamでoutput_text.deltaとcompleted。採用SDKの型を確認。既存のgpt-6-luna/mediumを維持|[streaming](https://developers.openai.com/api/docs/guides/streaming-responses)、[Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)|
|Sarashina|公式embeddings endpoint、文字列input、RETRIEVAL_QUERY/task_typeを確認。文書作成時のtask_typeは別途未確認|[Embeddings API](https://docs.sarashina.ai/api-reference/embeddings)|
|BGE/Chroma|Workers AI bge-m3の公式モデル、Chroma公式clientと採用版CloudClient/get/queryの移植コードを確認。データへの書き込みは実行しない|[BGE-M3](https://developers.cloudflare.com/workers-ai/models/bge-m3/)、[Chroma client](https://docs.trychroma.com/reference/python/client)|
|DeepEval4.2.8|標準Faithfulness等の入出力を公式資料で確認。現行サイトは4.3.2表記のため、採用4.2.8の実ソース/署名/挙動テストを優先し版を上げない|[Faithfulness](https://deepeval.com/docs/metrics-faithfulness)|
|Cloudflare Tunnel|パス正規表現によるingress、末尾catch-all404。ローカルNextだけ公開しFastAPI/管理パスを除外する設定例|[configuration](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/)|

LINEのAPI受付は端末配信の保証ではない。配信枠・料金・アカウントの利用可否は実アカウント側で別途確認する。SDKはLIFFのみ採用し、Messagingは公式RESTをfetchで直接実装しているため、存在しないSDKメソッドを仮定しない。
