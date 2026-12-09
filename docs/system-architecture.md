# LINE版RAG システム構成図

2026-11-06時点のリポジトリ実装・配置設定に基づく図。稼働環境へ問い合わせた結果ではありません。

## 全体構成

```mermaid
flowchart TB
    U["利用者"]
    LINE["LINE公式アカウント<br/>Messaging API"]
    LIFF["LIFF画面<br/>履歴・出典・5項目の評価"]

    subgraph V["Vercel：公開Webと常駐処理"]
        WEB["Next.js<br/>Webhook署名検証・同意登録<br/>会話管理・LIFF認証・所有権確認"]
        subgraph DAEMON["Daemon：同一コンテナ内・非公開"]
            GEN["Node：生成ループ<br/>ジョブ取得・実行状態管理"]
            RAG["FastAPI：RAG処理<br/>127.0.0.1:8100"]
            SEND["Node：送信ループ<br/>分割送信・再試行"]
            LOG["Node：ログ整理ループ"]
        end
    end

    DB[("Neon / PostgreSQL<br/>専用schema：rag_line<br/>参加者・会話・質問・ジョブ<br/>回答・出典ID/hash・送信予約・評価")]
    EMB["Embedding API<br/>Sarashina / Workers AI / OpenAI"]
    CHROMA[("Chroma<br/>モデル別の既存Collection<br/>物件資料の検索・読取専用")]
    LLM["OpenAI：共通LLM<br/>質問補完・回答生成"]

    subgraph LOCAL["研究者PC：非公開の管理・実験後評価"]
        ADMIN["ローカルNext.js<br/>管理・採点専用API"]
        OPS["管理CLI"]
        EVAL["DeepEvalバッチ"]
    end

    U -->|質問・同意・終了| LINE
    LINE -->|HTTPS Webhook| WEB
    U <-->|閲覧・評価入力| LIFF
    LIFF <-->|ID token付きAPI| WEB
    WEB <-->|登録・受付・履歴・評価| DB
    WEB -->|保存済み出典のID取得・hash照合| CHROMA
    DB -->|永続ジョブ・直近正常5往復| GEN
    GEN -->|内部HTTP要求| RAG
    RAG -->|SSEで生成結果を返す| GEN
    RAG <-->|割当モデルでベクトル化| EMB
    RAG <-->|cosine検索・上位5件| CHROMA
    RAG <-->|質問補完・根拠付き回答| LLM
    GEN -->|回答・元ログ・送信予約を一括確定| DB
    DB -->|送信予約：outbox| SEND
    SEND -->|Push API| LINE
    LINE -->|回答| U
    SEND -->|API受付結果・再試行記録| DB
    DB <-->|元ログを詳細ログへ展開| LOG
    OPS --> ADMIN
    EVAL <-->|正式データ取得・採点結果保存| ADMIN
    ADMIN <--> DB
    EVAL -->|保存ID/hashで根拠を復元| CHROMA
    EVAL <-->|LLMによる採点| LLM
```

- Webhookは質問とジョブの保存後に応答し、回答生成は常駐ワーカーが進める。
- 生成・送信・ログ整理は、同じNodeワーカー内の独立した3ループ。FastAPIは同一コンテナ内の単一プロセス。
- LIFFのID tokenはLINEの検証APIで検証し、参加者の有効性と回答の所有権を確認する。図では認証通信の詳細を省略。
- 回答・元ログ・送信予約を同一トランザクションで確定してから送信する。送信復旧時は保存済み回答を使用する。
- Chromaの根拠本文は研究DBに保存せず、出典IDとhashから復元する。
- DeepEvalは実験後に実行する。正式採用・送信受付済みなどの条件を満たす正式実験データが対象で、開発データは除外する。

## 1つの質問の検索・回答生成

```mermaid
flowchart TB
    Q["利用者の質問<br/>＋同じ会話の直近正常5往復"]
    REWRITE["共通LLMで省略された文脈を補完"]
    FILTER["質問内で明示された物件名を判定<br/>該当時は検索フィルターを設定"]
    MODEL{"会話開始時に均等割当した<br/>1種類のEmbeddingを使用"}
    S["sarashina3-embedding<br/>Sarashina API"]
    B["BAAI/bge-m3<br/>Cloudflare Workers AI"]
    O1["text-embedding-3-small<br/>OpenAI API"]
    O2["text-embedding-3-large<br/>OpenAI API"]
    SEARCH["対応するChroma Collectionを検索<br/>cosine・上位5件"]
    ANSWER["全モデル共通のLLMで回答生成<br/>質問・履歴・検索根拠を使用<br/>引用番号を付与"]
    SAVE["回答・出典ID/hash・計測値<br/>元ログ・送信予約をDBへ一括保存"]
    PUSH["送信ループがLINEへ全文送信<br/>必要な場合のみ分割"]

    Q --> REWRITE --> FILTER --> MODEL
    MODEL --> S
    MODEL --> B
    MODEL --> O1
    MODEL --> O2
    S --> SEARCH
    B --> SEARCH
    O1 --> SEARCH
    O2 --> SEARCH
    SEARCH --> ANSWER --> SAVE --> PUSH
```

Embeddingは会話ごとに固定し、参加者にはモデル名を表示しない。1つの質問で4モデルを同時実行する方式ではない。検索はhybrid・rerankingを使用しない。共通LLMのコード既定値は `gpt-6-luna` / `medium` で、実行設定との一致を検査する。

LINEへの送信成功記録はMessaging APIの受付確認を示す。利用者端末への到達・表示・閲覧時刻を意味しない。

## 根拠ファイル

- [配置設定](../vercel.json)
- [開発用デプロイ構成](vercel-deployment.md)
- [ワーカーの3つのループ](../scripts/worker.ts)
- [Daemon起動](../scripts/daemon.mjs)
- [Webhook受付](../src/webhook.ts)
- [最終保存・ログ整理](../src/final-persistence.ts)
- [RAGパイプライン](../services/rag/src/rag_service/pipeline.py)
- [比較モデル・検索条件](../packages/contracts/research-spec.json)
- [実験後評価](../evaluation/batch.py)
- [状態・データ・計測仕様](state-and-metrics.md)
