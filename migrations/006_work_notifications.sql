SET search_path TO rag_line,pg_catalog;

-- Only stage names cross the notification channel; no IDs or research content.
-- PostgreSQL delivers these hints after COMMIT, including writes from other processes.
CREATE FUNCTION rag_line.notify_work() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='jobs' THEN
    IF TG_OP='INSERT' OR NEW.state IS DISTINCT FROM OLD.state THEN
      IF NEW.state='queued' THEN PERFORM pg_notify('rag_line_work_v1','generation'); END IF;
      PERFORM pg_notify('rag_line_work_v1','maintenance');
    END IF;
  ELSIF TG_TABLE_NAME='outbox' THEN
    IF TG_OP='INSERT' OR NEW.state IS DISTINCT FROM OLD.state OR NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at THEN
      PERFORM pg_notify('rag_line_work_v1','delivery');
      IF NEW.state='sending' THEN PERFORM pg_notify('rag_line_work_v1','maintenance'); END IF;
    END IF;
  ELSIF TG_TABLE_NAME='attempt_log_packets' THEN
    IF NEW.state='pending' THEN PERFORM pg_notify('rag_line_work_v1','logs'); END IF;
  ELSIF TG_TABLE_NAME='conversations' THEN
    IF NEW.idle_due_at IS DISTINCT FROM OLD.idle_due_at THEN PERFORM pg_notify('rag_line_work_v1','maintenance'); END IF;
  ELSIF TG_TABLE_NAME='delivery_control' THEN
    IF NEW.blocked_until IS DISTINCT FROM OLD.blocked_until OR NEW.reason IS DISTINCT FROM OLD.reason THEN
      PERFORM pg_notify('rag_line_work_v1','delivery'); PERFORM pg_notify('rag_line_work_v1','generation');
    END IF;
  ELSIF TG_TABLE_NAME='gate' THEN
    IF NEW.guard_until IS NULL AND OLD.guard_until IS NOT NULL THEN PERFORM pg_notify('rag_line_work_v1','generation'); END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER notify_jobs AFTER INSERT OR UPDATE OF state ON rag_line.jobs FOR EACH ROW EXECUTE FUNCTION rag_line.notify_work();
CREATE TRIGGER notify_outbox AFTER INSERT OR UPDATE OF state,next_attempt_at ON rag_line.outbox FOR EACH ROW EXECUTE FUNCTION rag_line.notify_work();
CREATE TRIGGER notify_log_packets AFTER INSERT OR UPDATE OF state,next_attempt_at ON rag_line.attempt_log_packets FOR EACH ROW EXECUTE FUNCTION rag_line.notify_work();
CREATE TRIGGER notify_idle_deadline AFTER UPDATE OF idle_due_at ON rag_line.conversations FOR EACH ROW EXECUTE FUNCTION rag_line.notify_work();
CREATE TRIGGER notify_delivery_control AFTER UPDATE OF blocked_until,reason ON rag_line.delivery_control FOR EACH ROW EXECUTE FUNCTION rag_line.notify_work();
CREATE TRIGGER notify_generation_release AFTER UPDATE OF guard_until ON rag_line.gate FOR EACH ROW EXECUTE FUNCTION rag_line.notify_work();
