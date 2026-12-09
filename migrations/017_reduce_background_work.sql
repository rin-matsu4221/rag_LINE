ALTER TABLE rag_line.questions
  ADD COLUMN loading_claim_until timestamptz,
  ADD COLUMN loading_accepted_at timestamptz;

CREATE INDEX work_dispatch_unfinished_target ON rag_line.work_dispatches(stage,reason,reference_id)
  WHERE finished_at IS NULL AND reference_id IS NOT NULL;

CREATE FUNCTION rag_line.finish_job_deadlines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE rag_line.work_dispatches
  SET finished_at=now(),error_code=NULL
  WHERE reference_id=NEW.id AND stage='maintenance' AND finished_at IS NULL
    AND ((reason='queue-deadline' AND NEW.state<>'queued')
      OR (reason='job-lease' AND NEW.state NOT IN ('queued','running')));
  RETURN NULL;
END $$;
CREATE TRIGGER finish_job_deadlines AFTER UPDATE OF state ON rag_line.jobs
  FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION rag_line.finish_job_deadlines();
