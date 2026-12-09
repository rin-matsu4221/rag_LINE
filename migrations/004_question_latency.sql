SET search_path TO rag_line,pg_catalog;
ALTER TABLE questions ADD COLUMN acceptance_to_line_api_ms double precision
  CHECK(acceptance_to_line_api_ms>=0);

-- Recover completed measurements from retained timestamps, never estimate missing ones.
UPDATE questions q
SET acceptance_to_line_api_ms=extract(epoch FROM (s.accepted_at-q.accepted_at))*1000
FROM (
  SELECT answer_id,max(accepted_at) AS accepted_at
  FROM outbox
  WHERE kind='answer'
  GROUP BY answer_id
  HAVING bool_and(state='accepted' AND accepted_at IS NOT NULL)
) s
WHERE q.adopted_answer_id=s.answer_id AND q.state='delivered'
  AND s.accepted_at>=q.accepted_at;
