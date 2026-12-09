# 研究条件の引き継ぎ表

「確認済」は参照コード・固定仕様を確認した意味。秘密を含む運用ファイルは未読のため実運用値と同一とは断定しない。全行の正式確定には研究責任者がWeb版の非機密設定をローカルで照合し、LINE用experiment-approval.jsonへ記録する必要がある。

|項目|継承値・動作|参照元/設定|分類・確認|LINE変更|正式/仮|
|---|---|---|---|---|---|
|研究版|research-v3-workers-ai|packages/contracts/research-spec.json version|固定・確認済|なし|固定仕様|
|Sarashina|公式API sarashina3-embedding,1536,property-chunks-sarashina3-embedding,接頭辞なし,RETRIEVAL_QUERY/RETRIEVAL_DOCUMENT|research-spec.json models[0]|固定・確認済、登録時task_type未確認|なし|正式要照合|
|BGE|Workers AI @cf/baai/bge-m3,1024,property-chunks-bge-m3,接頭辞なし,L2|research-spec.json/cloudflare_bge.py|固定・確認済、LINE用互換性記録なし|新環境で最大12件cosine>=.995照合|正式要検証|
|OpenAI small|text-embedding-3-small,1536,property-chunks-openai-small,接頭辞なし|research-spec.json|固定・確認済|なし|固定仕様|
|OpenAI large|text-embedding-3-large,3072,property-chunks-openai-large,接頭辞なし|research-spec.json|固定・確認済|なし|固定仕様|
|割当|4モデル件数の最小から乱択、会話固定、非表示|conversations.ts/account-policy.ts chooseModel|コード・確認済|DB gate lock/active一件|正式継承|
|回答/補完LLM|共通 gpt-6-luna|settings.py/config.ts ANSWER_MODEL|既定値・運用値未確認|なし|開発既定、正式要確認|
|推論|medium、store=false、回答/補完max_output_tokens=4096、judge=8192|settings.py/cloud.py/judge.py REASONING_EFFORT|コード既定・運用値未確認|なし|正式要確認|
|プロンプト|REWRITE_INSTRUCTIONS/ANSWER_INSTRUCTIONS本文そのまま移植、rag-answer-v7|pipeline.py/PROMPT_VERSION、docs/latency-policy.md|本文確認済、更新記録v7、運用未読|本文変更なし|正式要確認|
|プロンプト本文/hash|新services/rag/src/rag_service/pipeline.py、provenance.jsonの元hash、生成manifestの両本文SHA256|同上|コード確認済|版/本文hashを各実行snapshotへ|正式要確認|
|履歴|直近completed+送信API全単位受付済+正式採用試行の5往復(10msg)|runs.ts/research-spec rewrite_history_pairs=5|コード確認済|失敗/途中/未送信は除外|LINE方針は正式要承認|
|検索|cosine,Top5,hybrid=false,reranking=false。NFKC既知物件名一致filter、否定語なら無filter|research-spec.json/pipeline.property_filter|固定・確認済|なし|固定仕様|
|根拠|本文source_text+property_name JSON UTF8 SHA256(v5以後)、ID/rank/距離/引用保存、再検索なし|evidence.py/run-policy.ts|コード確認済|LIFFで所有者のみ復元|正式継承|
|同時実行|1、最大待機60秒|settings.py RAG_MAX_CONCURRENT_REQUESTS/RAG_MAX_WAIT_SECONDS|既定/README条件確認、運用未確認|永続queue待機も60秒、FastAPI内部待機は別計測|正式要確認|
|timeout|RAG total300,OpenAI60,Sarashina60,Workers60,Chroma30,接続10,idle90,heartbeat10秒|settings.py/config.ts/.env.example|コード既定・運用未確認|ジョブlease30、送信15秒/5回はLINE運用仮|正式要確認|
|受付時間|Asia/Tokyo、offset必須、[start,end)、restriction=true+[]は閉鎖|schedule.ts/EXPERIMENT_*|固定/コード既定、運用未確認|終了・引用・評価は時間外可|正式日程未確定|
|詳細評価|5項目/1低〜5高/任意comment4000字|components/chat-pane.tsx ConversationRating|質問本文・尺度確認済|LIFF対象会話固定、idempotency key追加|正式継承|
|評価質問本文|質問や疑問は解決しましたか（質問・問題の解決度）／回答に間違いや説明不足はありませんでしたか（正確性・網羅性）／物件の比較や検討に使える回答でしたか（回答の有用性）／回答を裏づける情報を、出典の資料で十分に確認できましたか（根拠の十分さ）／回答が表示されるまでの速さに満足できましたか（体感速度）|同上|本文確認済|なし|正式継承|
|DeepEval|4.2.8 Faithfulness/AnswerRelevancy/ContextualRelevancy、include_reason=true,strict=false,async=true,eval_mode=llm、judge=保存回答LLM/effort、deepeval-v2|evaluation/batch.py/judge.py|コード確認済、運用版未確認|LINE DBの正式採用/送信済のみ|正式要確認|
|デモ|管理者のみ明示有効化、研究DB保存・割当算入・採点なし|admin/demo/ADMIN_DEMO_ENABLED|コード確認済、運用未読|token付き内部CLI|既定false|
|無操作確認|1会話1回、自動終了なし、送信API受付後起算、新受付で無効化|新機能|LINE追加・未確定|設定enabled=false、600秒|事前検証用、正式承認必須|
|LINE表示|回答全文、5000 UTF16超だけ引用番号を壊さず分割、最大5msg/送信単位、同じ案内|LINE公式+新実装|仕様確認済、実機未検証|ブラウザTTFT列を流用しない|正式要承認|

運用値の確認対象（秘密は不要）: ANSWER_MODEL, REASONING_EFFORT, PROMPT_VERSION, RAG_MAX_CONCURRENT_REQUESTS, RAG_MAX_WAIT_SECONDS,全timeout,EXPERIMENT_TIME_RESTRICTION_ENABLED/EXPERIMENT_WINDOWS_JSON,EVALUATION_CONFIG_VERSION, Sarashina文書task_type、BGE検証日時/対象。Web版の運用者が設定名ごとに値だけを別途確認する。APIキー/URL内パスワード/LINE IDは表へ記載しない。
