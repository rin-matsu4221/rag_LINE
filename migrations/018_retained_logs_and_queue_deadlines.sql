ALTER TABLE rag_line.attempt_log_packets DROP CONSTRAINT attempt_log_packets_state_check;
ALTER TABLE rag_line.attempt_log_packets ADD CONSTRAINT attempt_log_packets_state_check
  CHECK(state IN ('pending','done','failed','retained'));

CREATE FUNCTION rag_line.reserve_job_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE deadline timestamptz;
BEGIN
  IF TG_OP='INSERT' OR NEW.state IS DISTINCT FROM OLD.state THEN
    IF NEW.state='queued' THEN
      PERFORM rag_line.reserve_work('generation',NEW.id,'question',NEW.queued_at,'job:'||NEW.id);
      -- During rollback, older producers still publish the independent deadline at intake.
      IF current_setting('rag_line.defer_queue_deadline',true) IS DISTINCT FROM 'on' THEN
        SELECT NEW.queued_at + coalesce((c.snapshot->>'maxWaitSeconds')::double precision,60) * interval '1 second'
          + interval '1 second' INTO deadline
          FROM rag_line.questions q JOIN rag_line.conversations c ON c.id=q.conversation_id WHERE q.id=NEW.question_id;
        PERFORM rag_line.reserve_work('maintenance',NEW.id,'queue-deadline',deadline,'queue-deadline:'||NEW.id);
      END IF;
    ELSIF NEW.state='running' THEN
      PERFORM rag_line.reserve_work('maintenance',NEW.id,'job-lease',NEW.lease_until+interval '1 second','job-lease:'||NEW.id||':'||NEW.lease_until);
    END IF;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER dispatch_jobs ON rag_line.jobs;
CREATE TRIGGER dispatch_jobs AFTER INSERT OR UPDATE OF state ON rag_line.jobs
  FOR EACH ROW EXECUTE FUNCTION rag_line.reserve_job_dispatch();
