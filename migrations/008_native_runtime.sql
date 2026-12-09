SET search_path TO rag_line,pg_catalog;

CREATE TABLE runtime_control (
  singleton integer PRIMARY KEY CHECK(singleton=1),
  backend text NOT NULL CHECK(backend IN ('vercel','oracle','paused')),
  epoch bigint NOT NULL DEFAULT 1,
  accepting_questions boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Old deployments do not set a backend. Keep them operational until explicit cutover.
INSERT INTO runtime_control(singleton,backend) VALUES(1,'vercel');
ALTER TABLE work_dispatches ADD COLUMN native_failures integer NOT NULL DEFAULT 0 CHECK(native_failures>=0);
ALTER TABLE work_dispatches ADD COLUMN native_retry_at timestamptz;

CREATE FUNCTION rag_line.guard_runtime_claim() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE control rag_line.runtime_control; actor text;
BEGIN
  SELECT * INTO control FROM rag_line.runtime_control WHERE singleton=1;
  actor := coalesce(nullif(current_setting('rag_line.execution_backend',true),''),'vercel');
  IF TG_TABLE_NAME='webhook_events' THEN
    IF actor<>control.backend THEN RAISE EXCEPTION 'EXECUTION_BACKEND_INACTIVE'; END IF;
  ELSIF TG_TABLE_NAME='jobs' THEN
    IF TG_OP='INSERT' OR NEW.state IS DISTINCT FROM OLD.state THEN
      IF NEW.state IN ('queued','running') THEN
        IF actor<>control.backend THEN RAISE EXCEPTION 'EXECUTION_BACKEND_INACTIVE'; END IF;
        IF NEW.state='queued' AND NOT control.accepting_questions THEN RAISE EXCEPTION 'INTAKE_PAUSED'; END IF;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='outbox' THEN
    IF NEW.state='sending' AND NEW.state IS DISTINCT FROM OLD.state AND actor<>control.backend THEN
      RAISE EXCEPTION 'EXECUTION_BACKEND_INACTIVE';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_runtime_job BEFORE INSERT OR UPDATE OF state ON jobs FOR EACH ROW EXECUTE FUNCTION rag_line.guard_runtime_claim();
CREATE TRIGGER guard_runtime_send BEFORE UPDATE OF state ON outbox FOR EACH ROW EXECUTE FUNCTION rag_line.guard_runtime_claim();
CREATE TRIGGER guard_runtime_webhook BEFORE INSERT OR UPDATE ON webhook_events FOR EACH ROW EXECUTE FUNCTION rag_line.guard_runtime_claim();
