# Chroma CloudからPineconeへの移行手順

確認日：2026-11-12（日本時間）。公式仕様の要約と、このリポジトリを読んだ上での実装提案をまとめたもの。移行・クラウドへの書き込み・デプロイは未実施。

## 採用方針

既存のEmbeddingを再生成せず、ID・ベクトル・本文・メタデータをコピーする。4モデル別のインデックス、cosine、Top5、物件フィルターを維持する。Pinecone内蔵のEmbedding生成は使用しない。

新規実装は現在のDocuments APIを使う案を推奨する。`embedding`をdense_vectorとして宣言し、既存ベクトルを渡す。現行公式資料ではDocuments APIと従来のVectors APIが別系統なので、作成・投入・検索・取得のAPIを混在させない。Documents APIはAPIバージョン2026-07、Python SDK v10以上、Node.js SDK v9以上が対応条件。実装時に互換性を確認し、採用する具体的なバージョンをlockファイルに固定する。[インデックス作成](https://docs.pinecone.io/guides/indexes/create-an-index)

## 1. 移行元を固定してエクスポート

資料の追加・更新・削除を一時停止する。今回のアプリはChromaへの読み取り専用だが、別の取り込み処理の有無も確認する。件数一致だけでは同数の更新や削除・追加を検出できないため、エクスポート中の更新停止が必要。

Chromaの`collection.get`に`include=["embeddings", "documents", "metadatas"]`を指定する。`ids`は戻り値に含まれる。limitとoffsetで全件を取得する。既存Cloudの結果数上限に合わせ、1ページ300件以下とする。[Chroma get仕様](https://docs.trychroma.com/reference/python/collection)

モデルごとにJSONLなどへID・ベクトル・document・metadataを保存し、別のmanifestへCollection ID、次元数、metric、件数、全ID一覧のハッシュ、データのハッシュ、取得時刻を記録する。本文はアクセスを制限したバックアップにのみ保存し、Gitや通常ログに出さない。浮動小数点を丸めたり、再正規化・次元削減したりしない。

2026-11-12の読取集計では4モデル各254件、合計1,016件。容量見積もりは本文入りメタデータ・ID・float32ベクトルで8,495,344バイト。documentsを別途保持しても9,366,316バイト。これはPinecone投入後の実測値ではない。集計結果は`artifacts/pinecone-capacity-audit.json`に保存済み。

## 2. Pinecone側を準備

Starterのプロジェクトとサーバー用APIキーを用意する。キーはサーバー環境変数に保存する。提案する設定項目は`PINECONE_API_KEY`、モデル別のindex host、namespace、backend選択。公開用の環境変数には入れない。

StarterはAWS us-east-1、5インデックス、全体2GB。以下の4インデックスを作る案なら収まる。同じ1,536次元でも、モデル別に分離して検索の取り違えを防ぐ。[無料枠の上限](https://docs.pinecone.io/reference/api/database-limits/object-limits)

|モデル|インデックス名案|次元数|metric|
|---|---|---:|---|
|sarashina3-embedding|property-chunks-sarashina3-embedding|1536|cosine|
|BAAI/bge-m3|property-chunks-bge-m3|1024|cosine|
|text-embedding-3-small|property-chunks-openai-small|1536|cosine|
|text-embedding-3-large|property-chunks-openai-large|3072|cosine|

Documents APIのschemaには`embedding`のdense_vector定義を置く。物件名や本文は通常のメタデータとして保持する。全文検索や自動Embeddingは設定しない。namespaceは全処理で明示し、たとえば`corpus-v1`のように固定する。開発検証用と正式用を分ける場合も、namespaceとindex hostの対応表を持つ。

## 3. データを変換して投入

|Chroma|Pinecone Documents APIの保存先|
|---|---|
|ids[i]|`_id`（元IDを維持）|
|embeddings[i]|`embedding`|
|documents[i]|`chroma_document`など予約衝突のない保存フィールド|
|metadatas[i].source_text|`source_text`（文字列をそのまま保持）|
|metadatas[i].property_name|`property_name`（そのまま保持）|
|その他metadata|対応する通常フィールド。予約名衝突・型を事前検査|

`documents`と`source_text`が一致するとは仮定せず、両方を保存する。本文・物件名の空白や改行・Unicodeを正規化しない。現在の出典ハッシュはこれらの文字列に依存する。

Pineconeのupsertを使って投入する。同じIDへの再upsertは上書きなので、移行専用namespaceに完全なレコードを投入すれば再実行しやすい。最初は1モデルだけで確認し、その後に残り3モデルを投入する。[upsert仕様](https://docs.pinecone.io/guides/data/upsert-data)

1要求は最大1,000件・2MB。実装案としては最大50件に加え、送信時の実バイト数でも分割する。今回の254件を一括送信できるとは仮定しない。JSONのベクトル表現の送信量はfloat32保存量より大きくなる場合がある。[操作上限](https://docs.pinecone.io/reference/api/database-limits/operation-limits)

書き込み後は反映待ちを行う。Pineconeは結果整合性のため、upsert成功だけでは直後の検索反映を保証しない。期限付きの再確認で件数・取得内容・検索反映を確認する。[反映確認](https://docs.pinecone.io/guides/data/check-data-freshness)

## 4. このプロジェクトの読み取り処理を置換

以下はリポジトリ調査に基づく実装提案。

|対象|必要な変更|
|---|---|
|`services/rag/src/rag_service/cloud.py`|Pinecone readerを追加。query、get_chunks、property_names、inspect、collection_fingerprint相当を実装|
|`services/rag/src/rag_service/pipeline.py`|backend選択と結果形式の変換。研究ログに接続先・コーパス版を記録|
|`apps/web/src/lib/chroma-reader.ts`と呼び出し元|保存済みchunk IDをPineconeから取得し、出典表示を復元|
|`evaluation/batch.py`|DeepEvalの根拠取得先を変更|
|`services/rag/src/rag_service/diagnostics.py`|readiness・次元・本文・metric確認をPineconeに対応|
|`services/rag/src/rag_service/settings.py`、Vercel preflight・デプロイ設定|必須キー、host、namespace、タイムアウトを更新|
|BGE互換性検証スクリプトと証明|既存の検証結果の意味を確認し、移行後コーパスとの対応を記録|

検索は既存プロバイダーで生成したクエリベクトルを渡し、`embedding`のdense_vector検索、Top5を指定する。物件指定時は`filter={"property_name":{"$in": names}}`に相当する条件を付ける。指定なしの場合はフィルターを省略する。[ベクトル検索](https://docs.pinecone.io/guides/search/semantic-search)・[フィルター](https://docs.pinecone.io/guides/search/filter-by-metadata)

現在のアプリはcosine距離を0〜2として扱う。Pineconeのcosine類似度が返る経路では`distance = 1 - score`に変換する。採用APIのscoreの意味は実装時に確認し、既知の同一ベクトル・直交ベクトル等で検証する。Pineconeのscoreをそのままdistanceに格納しない。

出典復元は検索で代用せず、保存済みIDによるfetchを使う。返却データをIDで対応付け、元の引用順位に並べ直す。欠落IDや本文ハッシュ不一致はエラーにする。所有権確認と最大5件の制限も維持する。[fetch仕様](https://docs.pinecone.io/guides/data/fetch-data)

物件一覧は全件の`property_name`をエクスポートから集計して版管理したカタログにする案が適する。近傍検索のTopKを物件一覧の代わりに使わない。インデックスの推定件数だけをカタログ更新検知に使わず、manifestのコーパスハッシュを併用する。

過去ログのcollection文字列は論理名として維持し、接続先の対応表を追加する案が安全。新しいログにはbackend・index・namespace・コーパス版・移行日時を記録する。既存の研究条件承認hashとの整合も確認する。検索基盤変更前後の結果は区別できるようにする。

旧ruriモデルも仕様にlegacy_modelsとして残っている。過去回答・評価で参照されているかを調べ、必要なら旧Collectionも別途移行する。今回の容量集計は現行4モデルのみであり、旧モデルの存在・件数・必要性は未確認。

## 5. 切替前の合格条件

全モデルで次の項目を確認する。

1. 固定した移行元との件数・ID集合が一致（現時点の基準は各254件）。
2. 全件fetchしてベクトルの次元・有限性・float32精度での値、本文・物件名・その他フィールドの対応を照合。
3. 全件の出典ハッシュと物件一覧が一致。
4. 同一の固定クエリベクトルと同一フィルターで、ChromaとPineconeのTop5・順位・距離を比較。フィルターなし、物件指定、該当なしを含める。
5. ANN実装や同点処理によって順位差が起こり得るため、完全一致を当然とは扱わない。差がある場合はエクスポートした全ベクトルから総当たりcosineで基準順位を求め、原因と研究への影響を記録してから切り替える。
6. 新しい質問→検索→回答→LINE送信→LIFF出典表示→DeepEval根拠取得まで確認。以前の回答の出典表示も確認。
7. 型検査・既存試験・buildと、backend変換、距離変換、欠落ID、namespace誤指定、反映遅延に対する検証を行う。

固定クエリを比較に使う際は、質問補完やEmbeddingの揺らぎを混ぜない。新たなEmbedding生成が不要な検索比較を先に行う。

## 6. 切替と復旧

新規質問の受付を一時停止し、実行中の生成・LINE送信を完了させる。資料更新がある場合は差分を反映し、再検証する。その後、Python RAG・Webの出典復元・評価バッチを同じ対応表でPineconeへ切り替えてデプロイする。両方の接続先が一致していることを確認して受付を再開する。

切替直後はエラー率・検索時間・出典照合を確認する。Chromaが利用可能な間は旧設定への復帰を用意する。Pinecone側だけで資料更新した場合、旧側へ戻す前にデータ差分を解消する。Chroma終了後は旧サービスへの復帰ができないため、ベクトル込みのエクスポートを復元元として保持する。

公式日程は2026-12-07書き込み停止、2026-12-22読み取り停止。作業目標は12月7日より前の切替完了とする。依存がなくなったことを確認後、Chroma資格情報を撤去・失効させる。[Chroma終了日程](https://www.trychroma.com/cloud-wind-down)

## 実装開始時に残る確認

Pineconeのプロジェクト・APIキー、採用SDK版、実際のmetadataの型と予約名衝突、旧ruri参照、資料更新元、クエリ比較の合格基準、正式研究条件の扱いを確認する。現時点でPineconeへの投入、実保存量測定、移行後の検索品質・レイテンシ検証は行っていない。
