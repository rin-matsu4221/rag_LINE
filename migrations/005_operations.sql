SET search_path TO rag_line,pg_catalog;
CREATE TABLE delivery_control(singleton integer PRIMARY KEY CHECK(singleton=1),blocked_until timestamptz,reason text,updated_at timestamptz,quota_limit integer,quota_used integer,quota_checked_at timestamptz);
INSERT INTO delivery_control(singleton) VALUES(1);
CREATE INDEX outbox_ready ON outbox(next_attempt_at,created_at) WHERE state IN ('pending','unknown');
CREATE INDEX outbox_sending_user ON outbox(line_user_id) WHERE state='sending';
CREATE INDEX jobs_expired_running ON jobs(lease_until) WHERE state='running';
