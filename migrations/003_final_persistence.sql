SET search_path TO rag_line,pg_catalog;
ALTER TABLE attempts ADD COLUMN persistence_info jsonb NOT NULL DEFAULT '{"mode":"per-event","version":1}';
CREATE TABLE attempt_log_packets(
  attempt_id uuid PRIMARY KEY REFERENCES attempts(id),
  payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='array'),
  payload_hash text NOT NULL CHECK(payload_hash~'^[0-9a-f]{64}$'),
  event_count integer NOT NULL CHECK(event_count>=0),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','done','failed')),
  tries integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  projected_at timestamptz,
  error_code text,
  commit_observed_at timestamptz,
  commit_duration_ms double precision
);
CREATE INDEX log_packet_pending ON attempt_log_packets(state,next_attempt_at);
