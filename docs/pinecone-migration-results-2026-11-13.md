# Pinecone移行の実行記録（2026-11-13）

## データ保全と投入

- Chromaの現行4モデルと旧ruri各254件、合計1,270件をバックアップした。
- 保存先：`backups/chroma/20261113T042915Z/`。各モデルのJSONLとmanifestを保存。本文・Embeddingを含むため共有・Git管理・デプロイ対象から除外。
- 各Collectionを2回読み取り、ID・本文・metadata・Embeddingの内容が一致することを確認。元データへの書き込みはない。
- Pinecone StarterのAWS us-east-1へ5インデックスを作成。Documents API 2026-07を使用し、自動Embedding・全文検索・ハイブリッド検索は設定していない。
- namespaceは`chroma-20261113-v1`。既存IDとベクトルを維持した。
- Pineconeから全件取得し、本文・metadataの一致と、全ベクトルのfloat32ビット一致を確認。
- 接続先と元Collectionとの対応は`packages/contracts/vector-store.json`。本文やAPIキーは含まない。

## 検索の照合

各モデル8件の固定ベクトルについて、フィルターなし・物件名指定・該当なしの3条件、計24検索を実行した。

|モデル|現行ChromaとTop5集合一致|厳密cosineとの最大距離差|
|---|---|---:|
|Sarashina3|24/24|0.00006161|
|BGE-M3|24/24|0.00019028|
|OpenAI Small|24/24|0.00015829|
|OpenAI Large|24/24|0.00011823|
|旧ruri|Chroma queryの現行4モデル制限により直接比較対象外|0.00007234|

全5モデルで、結果はエクスポートした全ベクトルを使った総当たりcosineのTop5に含まれることを確認（境界の数値許容差0.0001）。スコアは`1 - similarity`でcosine距離へ変換する。距離差検証の許容値は0.001、実測最大は約0.0001903。0〜2をわずかに超える浮動小数点誤差は境界へ丸める。

最初の距離比較は許容差を小さく設定しすぎて停止したため、出力数値と厳密計算を照合し、数値差の扱いを明記して再検証した。Top5のID集合一致と順位の完全一致は異なる。記録した比較結果は集合一致であり、全質問での検索品質や同点順位の一致を保証するものではない。

全1,270件の本文・物件名を復元して出典ハッシュを計算し、全モデルの物件カタログ一致も確認した。旧ruriも出典復元のため移行した。移行前の研究DB参照数はSarashina・Small・Largeが各1会話、旧ruri参照はなかった。

## アプリ変更と検証

- Pythonに読み取り専用Pineconeアダプターを追加。既存のTop5・物件フィルター・返却形式・cosine距離を維持。
- Webの保存済みIDによる出典復元、DeepEvalの根拠読取、接続診断をbackend選択へ対応。
- 既存BGE検証の元Collection IDは、移行時に全件ベクトル照合した元データの系譜として維持。PineconeのインデックスIDと偽って扱わない。
- 実行時構成にbackendとmanifestのhashを追加し、Node/Python間で照合。研究条件のcorpus bindingもmanifestのhashへ切り替え、変更前後の条件を区別する。
- 切替前の会話snapshotは書き換えない。古いsnapshotで進行中の相談は設定変更検知の対象となるため、新しい相談を開始する必要がある。過去回答と出典は保持する。
- 型検査、Nodeの109テスト、Pythonの109テスト、通信仕様照合、本番ビルドが成功。
- 現行4モデル各1回の実API生成を、隔離メモリDBで実行。質問受付、生成、回答保存、Webの出典復元、疑似送信、ログ展開が成功。
- 実研究DBへの試験会話追加・実LINEへの架空メッセージ送信はない。DeepEvalの既存隔離テストは実行したが、実judgeによる追加採点は実行していない。

レポート：`artifacts/pinecone-migration-verification.json`、`artifacts/pinecone-search-verification.json`、`artifacts/pinecone-final-live-check.json`。

## 公開切り替え

Vercelプロジェクトは既存の`rag-line-research`を使用。環境変数`VECTOR_BACKEND=pinecone`と秘密の`PINECONE_API_KEY`をProductionへ登録した。旧Chroma資格情報は復帰用として保持する。

公開直前にruntime_controlで新規質問受付を停止し、処理中ジョブ0・未送信回答0を確認。公開ソース90ファイルに秘密情報が含まれないことを確認して転送した。

公開デプロイ：`dpl_2No2HCJV8cU8XvXwN9kpTtvpJ72e`（READY）。公開URLは https://rag-line-rin-2026.vercel.app を継続。

ソースmanifest SHA256：`4a3fb3a0ceafcc0896369373870897dec53d98dd068d81f0b407f80b6db0cef4`。RESTは既存のhttpxとfetchで実装し、追加SDKは導入していない。

公開HTTPでトップ・LIFF・healthの200、未認証出典APIと未署名Webhookの401、管理API・Python・内部probe・.envの404を確認。healthのdeployment ID、VECTOR_BACKEND=pinecone、operationsVersion=4、requiredMigration=8を確認した。

公開環境でQueues→非公開Container Function→Python→Pineconeの物件カタログ確認とNode/Pythonの実行設定照合を実行。診断2件の連鎖が約22.5秒で成功した。その後、質問受付を元の有効状態へ戻した。処理中ジョブ0・未送信回答0を再確認。

実機LINE/LIFFで本人がログインして新しい相談を行う操作は未実施。実メッセージの試験送信と実judgeでの再採点はしていない。

完了記録：`artifacts/pinecone-cutover-completion.json`。公開HTTP：`artifacts/vercel-http-check.json`。非公開接続：`artifacts/on-demand-probe.json`。

## 復帰手順

Chroma稼働中は、必要に応じて受付停止・処理残数確認のうえ、Vercelの旧デプロイへrollbackし、次回デプロイに使う`VECTOR_BACKEND`を`chroma`へ戻す。Node/Python両方のbackendを揃える。復帰後も研究条件の変化を区別する。

Chroma終了後は旧サービスへ戻せないため、ベクトル込みバックアップからPinecone等へ復元する。バックアップとmanifestを保持する。Pineconeのnamespaceに資料を追加・変更する場合は、新しいmanifestで全件検証してデプロイする。公開アプリ自身にはコーパス書き込み処理を設けていない。
