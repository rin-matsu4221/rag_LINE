SET search_path TO rag_line,pg_catalog;
CREATE TABLE participant_consents(
  user_id uuid NOT NULL REFERENCES users(id),
  version text NOT NULL,
  text_hash text NOT NULL CHECK(text_hash~'^[0-9a-f]{64}$'),
  explanation text NOT NULL,
  consented_at timestamptz NOT NULL,
  event_id text NOT NULL UNIQUE REFERENCES webhook_events(id),
  PRIMARY KEY(user_id,version)
);
CREATE INDEX webhook_subject_order ON webhook_events(line_subject_hash,event_ms);
