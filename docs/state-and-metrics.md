# 状態・データ・計測仕様

2026-11-06更新：既定の保存方式は終了時の一括保存（final）。受付・処理開始・heartbeatは先に保存し、本文・詳細イベントは生成中にメモリへ保持する。正常終了時に回答・出典・主要計測値・元ログ一式・送信予約を一括確定し、送信とログ展開を別ループで進める。以下の途中checkpointの説明はper-event方式に適用する。[実装・復旧手順](latency-improvement-implementation.md)を参照。

## 会話・割当・受付

全業務書き込みは専用DBのgate rowをFOR UPDATEする短いtransaction。PostgreSQL PoolではBEGINからCOMMITまで同じclientを保持する。会話作成も同じgateで、同じ収集モードの既存会話の固定4モデル件数の最小からcrypto.randomIntで乱択。モデル変更はDB triggerでも禁止。部分unique indexで1人active最大1、会話内queued/running/sending最大1を制約する。正式DBに開発会話がある場合は起動を拒否し、開発と正式の割当を混ぜない。

モデル名は参加者APIから除外する。終了済み会話は履歴・評価の対象として残す。古いendボタンは埋め込まれた会話IDを所有権検査して終了し、現在の相談へ読み替えない。追加投稿拒否はwebhook_events.outcome=busyだけを記録し、questions/jobsへ入れない。イベントのtimestampが既受信より古い場合はstale_eventで受け付けない。同一イベントIDの再配信はduplicatesを増やすだけ。

受付判定はサーバーの現在時刻、明示offset付きの[start,end)。時間外でも終了・引用・評価・保存済回答の送信復旧は許可。再生成は新しい実行のため時間内だけ。受理済みの処理は時間帯終了やLIFFを閉じたことによって中断しない。

## 状態遷移

|対象/状態|次の状態|契機・原子性・復旧|
|---|---|---|
|会話 active|ended|利用者の終了操作だけ。busy中は拒否。ended_atを保存し、評価リンクoutboxを同じtransactionで作成|
|会話 ended|変更なし|評価未回答でも新しい会話を作成可。評価送信は別テーブル|
|質問 queued|running / failed|永続jobをclaim、または待機60秒超。待機にleaseなし|
|質問 running|sending / failed / interrupted|完成回答＋chunks引用flag＋採用試行＋全送信outboxを一括commit。生成失敗またはlease期限切れ|
|質問 sending|delivered / delivery_failed|全送信単位のAPI受付確認後だけdelivered。上限超・4xx・無効化でbusy解除|
|質問 failed/interrupted|queued|利用者の元質問retryボタンだけ。最新ターン・active・時間内・条件一致を確認し、別番号のjob/attemptを作る|
|質問 delivery_failed|sending|利用者または内部管理の保存回答再送。active・同じ最新ターン・期限内だけ。RAGは呼ばない|
|job queued|running / failed|gateで実行枠が空いている場合だけclaim。queued_atから60秒超で待機失敗|
|job running|completed / failed / interrupted|worker_idとleaseでfencing。5秒ごとheartbeat、lease30秒。期限切れを検出したら中断し自動再実行しない|
|attempt running|completed / failed / interrupted|部分本文、rewrite、ID/hash、metrics、イベントを試行別保存。以前の試行は上書きしない|
|outbox pending|sending / cancelled / failed|送信直前の参加者・順序・無操作revisionを検査し、試行開始と不変retry keyを先にcommit|
|outbox sending|accepted / unknown / failed|2xx、またはaccepted-request-id付き409でaccepted。通信不明・5xxはunknown。4xxはfailed|
|outbox sending（期限切れ）|unknown|再起動検出。send_attemptsはunknown、duration_msはNULL。旧claimからの遅延確定を拒否|
|outbox unknown|sending / failed / cancelled|同じ宛先/body/retry key、指数backoff、最大5回、初回から23時間以内。無条件に新しいキーを発行しない|
|outbox accepted|終端|端末到達・閲覧・表示時刻は不明。受理を配信と混同しない|
|outbox failed|pending（明示復旧）|過去履歴を保持し、1回分の手動予算を追加。同じキー・期限内のみ。後続ターン/会話終了後は拒否|

FastAPIの単一プロセス内limiter=1/60秒に加えて、DBでワーカー/デモ全体の実行枠を制御する。停止実行を中断と記録しても、元の実行が残っている可能性に備え、claimからRAG総期限300秒+30秒まではguardを解放しない。正常な終端を受けて保存した場合は解放する。FastAPIは複数workerで起動しない。DB障害中に新しいclaimを開始しない。

キューの待機時間はFastAPI内部待機と別。DB gateの長時間保持やネットワーク呼び出しをtransaction内に入れない。送信/API呼び出し失敗は各試行に追記する。保存失敗でcompletedを装ったり、途中本文を完成回答として送らない。

## 引用・履歴・評価・採点

質問→複数job/attempt→正式採用attempt/answerを明示し、複合FKで質問・試行・回答・outboxの関係を制約する。DBに根拠本文やメタデータ全文は保存しない。Collection、chunk ID、順位、距離、is_cited、v5以降のproperty_name+source_textのSHA-256を保存する。

LIFFはLINE ID tokenを公式verify APIへ送り、aud/iss/exp/iat/subを検査。内部UUID連携の無効化と回答所有権を毎回検査。保存IDをgetしhashを照合する。ハッシュ不一致409・取得不能503は正常な引用として返さない。検索し直さない。引用閲覧ログなし。

RAG履歴は同じ会話・現在より前のsequence・正式採用completed試行・全送信単位受付済(delivered)の最新5往復だけ。中断、失敗、未送信、重複の本文は渡さない。送信失敗後に新しい質問を始めた場合、古い回答は出典/履歴画面で閲覧できるが、後から会話のRAG履歴へ混入させる再送は拒否する。

詳細評価は終了済み会話を対象に5項目1〜5、comment任意4000字。submission_idとpayload hashで同一送信の再試行を同じversionとして返す。異なる内容で同じIDは409。変更は新versionを追記する。最新は最大version。未回答はレコードなしであり0点ではない。

評価リンクの依頼登録はoutbox.created_at、API受付観測はoutbox.accepted_atとconversations.evaluation_requested_at、相談終了はended_at、評価回答はevaluations.evaluated_atに保存する。API受付を評価画面の閲覧時刻とみなさない。

DeepEvalはsnapshot.collectionMode=experiment、正式採用completed、質問delivered、clarification_requested=falseに限定する。開発データ・デモ・途中/失敗/未送信は対象外。入力は保存rewritten_query、出力は保存answer、根拠は保存ID/hashの順位順。成功指標とnot_applicableを保持しpending/failedだけ再試行。設定versionとモデル/effort/DeepEval/根拠復元方針のhashを固定し同version変更409。成功0は0/completed、未適用/失敗はNULL。理由・詳細診断は保存しない。

## 無操作確認

初期OFF、600秒は仮値。全回答単位のLINE API受付後から起算。待機/生成/未送信中は予定を作らない。質問受理でrevisionを進めて旧pending/unknown確認をcancel、予定を無効化。期限到達時と送信直前にも状態・revisionを再確認する。自動終了/再割当は行わない。

論理確認を1会話1回に制約し、同じoutbox/keyの通信再試行は同じ確認として扱う。重複防止のためclaim時にidle_consumed_atを確定する。claim後に新しい質問と競合して送信直前にcancelされた場合も、その会話で新たな確認は作らない保守的な設計。APIを呼ぶ直前の最終確認以後に到着した質問との順序は、LINEネットワークの実際の表示順序まで保証するものではない。

## 計測

|時点/区間|保存先・定義|時計/欠測|
|---|---|---|
|Webhook受信|webhook_events.received_at|Next.jsがリクエストを受け取ったDate|
|受付・永続化|questions.accepted_at / jobs.queued_at|受付transaction内の現在時刻。commit成功後にWebhookへ200。厳密なDB commit時刻そのものではない|
|ワーカー開始|jobs.started_at / attempts.worker_started_at|実行枠claim時のDate|
|ジョブ待機|attempts.job_wait_ms=worker開始−当該job.queued_at|プロセス間wall clock差。負の場合NULL、推測や0への置換なし|
|FastAPI要求開始|attempts.rag_request_started_at|Nodeのfetchを呼ぶ直前のDate。保存は同時に行う|
|FastAPI内部待機|attempts.metrics.timings.wait_ms|Python monotonic、リクエスト処理開始→limiter取得|
|RAG実処理開始|metrics.line_measurements.rag_started_at / attempts.rag_started_at|Pythonのpermit取得直後Date。Node受信観測は別のrag_started_observed_at|
|最初の回答文字|line_measurements.answer_first_generated_at|Pythonが非空の回答deltaを受け取った時点。Node観測はfirst_answer_observed_atに別保存|
|サーバーTTFT|line_measurements.server_ttft_ms|RAG開始→最初の回答delta、Python monotonic。progress/heartbeat/待機案内を含めない|
|生成完了|line_measurements.answer_generation_completed_at / attempts.generation_completed_at|LLM completed受信、完成性検査前に観測|
|RAG処理時間|line_measurements.rag_processing_ms|RAG開始→LLM completed、Python monotonic。wait_msを含めない|
|回答の最終保存|attempts.answer_saved_at / answers.saved_at|完成回答/outbox transactionの時刻|
|LINE送信開始/結果|send_attempts.started_at/finished_at、http_status/status/request IDs|試行単位。初回開始はoutbox.first_started_at|
|LINE送信試行時間|send_attempts.duration_ms|Node performance.now()。プロセス停止で未観測ならNULL|
|API受付成功|outbox.accepted_at|2xx/確認可能409を受け取ったNode時刻。端末表示ではない|
|受付→全単位API受付|questions.acceptance_to_line_api_ms（管理statusも保存値を返す）|最後の回答outbox.accepted_at−原質問accepted_at（ms）。全単位受付後にdeliveredへの更新と同じtransactionで保存。負値/欠測/未完了/送信失敗はNULL|

`004_question_latency.sql`で保存カラムを追加し、既存のdelivered質問も、回答の全送信単位が受付済みで必要な時刻が揃う場合だけ復元する。元の受付・送信時刻は保持する。再生成・再送の待ち時間も原質問受付からの時間に含む。開始点はLINEのイベント時刻ではなく、questions.accepted_at。

原質問受付からの全体時間は、利用者が後で明示再生成した場合、その介入までの時間も含む。attempt番号と送信再試行回数を併記し、通常の初回成功と分ける。管理statusのprimary_latency_eligibleは生成初回・全単位初回受付・質問deliveredの場合だけtrue。失敗実行や中断を正常速度集計へ無条件に含めない。

Pythonの旧server_total_msは内部待機を含む診断値として維持する。新しいRAG処理時間へそのまま足したり、二つの待機を二重に加算しない。ブラウザTTFT/端末表示時刻の列は作っていない。取得できない値はNULL。旧Structured Outputの確認文は先頭文字の観測ができないためサーバーTTFT=NULL（v7では生成しない方針）。

Next/Node/Python/DBのwall clock差を使う値はNTP/Windows時刻同期とOSスケジューリングの影響を受ける。同じPCでも補正で時計は飛び得る。正式運用では時刻同期状況を記録し、精度をミリ秒単位で保証しない。単一プロセス内の経過時間はmonotonic/performance.nowを使う。
