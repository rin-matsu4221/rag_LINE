SET search_path TO rag_line,pg_catalog;

-- Durable launch intents, committed with business state. Queue payloads contain only id.
CREATE TABLE work_dispatches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stage text NOT NULL CHECK(stage IN ('generation','delivery','logs','maintenance','probe')),
  reference_id uuid,
  reason text NOT NULL,
  due_at timestamptz NOT NULL DEFAULT now(),
  dedupe_key text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  finished_at timestamptz,
  publish_attempts integer NOT NULL DEFAULT 0,
  error_code text
);
CREATE INDEX work_dispatch_unpublished ON work_dispatches(created_at,id) WHERE published_at IS NULL AND finished_at IS NULL;

CREATE FUNCTION rag_line.reserve_work(kind text, ref uuid, why text, due timestamptz, key text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO rag_line.work_dispatches(stage,reference_id,reason,due_at,dedupe_key)
  VALUES(kind,ref,why,due,key) ON CONFLICT(dedupe_key) DO NOTHING;
$$;

CREATE FUNCTION rag_line.reserve_work_on_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE deadline timestamptz;
BEGIN
  IF TG_TABLE_NAME='jobs' THEN
    IF TG_OP='INSERT' OR NEW.state IS DISTINCT FROM OLD.state THEN
      IF NEW.state='queued' THEN
        PERFORM rag_line.reserve_work('generation',NEW.id,'question',NEW.queued_at,'job:'||NEW.id);
        SELECT NEW.queued_at + coalesce((c.snapshot->>'maxWaitSeconds')::double precision,60) * interval '1 second' + interval '1 second'
          INTO deadline FROM rag_line.questions q JOIN rag_line.conversations c ON c.id=q.conversation_id WHERE q.id=NEW.question_id;
        PERFORM rag_line.reserve_work('maintenance',NEW.id,'queue-deadline',deadline,'queue-deadline:'||NEW.id);
      ELSIF NEW.state='running' THEN
        PERFORM rag_line.reserve_work('maintenance',NEW.id,'job-lease',NEW.lease_until+interval '1 second','job-lease:'||NEW.id||':'||NEW.lease_until);
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='outbox' THEN
    IF TG_OP='INSERT' OR NEW.state IS DISTINCT FROM OLD.state OR NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at THEN
      IF NEW.state IN ('pending','unknown') THEN
        PERFORM rag_line.reserve_work('delivery',NEW.id,'send',NEW.next_attempt_at,'send:'||NEW.id||':'||NEW.attempt_count||':'||NEW.next_attempt_at);
      ELSIF NEW.state='sending' THEN
        PERFORM rag_line.reserve_work('maintenance',NEW.id,'send-lease',NEW.lease_until+interval '1 second','send-lease:'||NEW.id||':'||NEW.attempt_count);
      ELSIF NEW.state IN ('accepted','failed','cancelled') AND EXISTS (
        SELECT 1 FROM rag_line.outbox p WHERE p.line_user_id=NEW.line_user_id AND p.state IN ('pending','unknown')) THEN
        PERFORM rag_line.reserve_work('delivery',NULL,'next-send',now(),'next-send:'||NEW.id||':'||NEW.state||':'||NEW.attempt_count);
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='attempt_log_packets' THEN
    IF NEW.state='pending' THEN
      PERFORM rag_line.reserve_work('logs',NEW.attempt_id,'project',NEW.next_attempt_at,'logs:'||NEW.attempt_id||':'||NEW.tries||':'||NEW.next_attempt_at);
    END IF;
  ELSIF TG_TABLE_NAME='conversations' THEN
    IF NEW.idle_due_at IS NOT NULL AND NEW.idle_due_at IS DISTINCT FROM OLD.idle_due_at THEN
      PERFORM rag_line.reserve_work('maintenance',NEW.id,'idle-deadline',NEW.idle_due_at+interval '1 second','idle:'||NEW.id||':'||NEW.revision);
    END IF;
  ELSIF TG_TABLE_NAME='delivery_control' THEN
    IF NEW.blocked_until IS NULL AND OLD.blocked_until IS NOT NULL THEN
      PERFORM rag_line.reserve_work('delivery',NULL,'delivery-restored',now(),'delivery-restored:'||NEW.updated_at);
    END IF;
  ELSIF TG_TABLE_NAME='gate' THEN
    IF NEW.guard_until IS NULL AND OLD.guard_until IS NOT NULL AND EXISTS(SELECT 1 FROM rag_line.jobs WHERE state='queued') THEN
      PERFORM rag_line.reserve_work('generation',NULL,'slot-released',now(),'slot-released:'||OLD.attempt_id||':'||OLD.guard_until);
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER dispatch_jobs AFTER INSERT OR UPDATE OF state ON rag_line.jobs FOR EACH ROW EXECUTE FUNCTION rag_line.reserve_work_on_change();
CREATE TRIGGER dispatch_outbox AFTER INSERT OR UPDATE OF state,next_attempt_at ON rag_line.outbox FOR EACH ROW EXECUTE FUNCTION rag_line.reserve_work_on_change();
CREATE TRIGGER dispatch_logs AFTER INSERT OR UPDATE OF state,next_attempt_at ON rag_line.attempt_log_packets FOR EACH ROW EXECUTE FUNCTION rag_line.reserve_work_on_change();
CREATE TRIGGER dispatch_idle AFTER UPDATE OF idle_due_at ON rag_line.conversations FOR EACH ROW EXECUTE FUNCTION rag_line.reserve_work_on_change();
CREATE TRIGGER dispatch_delivery_restored AFTER UPDATE OF blocked_until ON rag_line.delivery_control FOR EACH ROW EXECUTE FUNCTION rag_line.reserve_work_on_change();
CREATE TRIGGER dispatch_slot_released AFTER UPDATE OF guard_until ON rag_line.gate FOR EACH ROW EXECUTE FUNCTION rag_line.reserve_work_on_change();

-- Existing work is imported once. Publishing is an explicit migration step, never a timer.
SELECT rag_line.reserve_work('generation',id,'migration',now(),'import-job:'||id) FROM rag_line.jobs WHERE state='queued';
SELECT rag_line.reserve_work('delivery',id,'migration',next_attempt_at,'import-send:'||id) FROM rag_line.outbox WHERE state IN ('pending','unknown');
SELECT rag_line.reserve_work('logs',attempt_id,'migration',next_attempt_at,'import-logs:'||attempt_id) FROM rag_line.attempt_log_packets WHERE state='pending';
SELECT rag_line.reserve_work('maintenance',NULL,'migration',now(),'import-maintenance-v3');
