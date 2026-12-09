SET search_path TO rag_line,pg_catalog;
ALTER TABLE conversations ADD COLUMN property_mode text CHECK (property_mode IN ('kumagawa','takajo','both')),
  ADD COLUMN property_segment integer NOT NULL DEFAULT 0;
ALTER TABLE questions ADD COLUMN property_mode text CHECK (property_mode IN ('kumagawa','takajo','both')),
  ADD COLUMN property_segment integer NOT NULL DEFAULT 0;

CREATE FUNCTION rag_line.capture_question_property() RETURNS trigger
LANGUAGE plpgsql SET search_path TO rag_line,pg_catalog AS $$
BEGIN
  SELECT property_mode,property_segment INTO NEW.property_mode,NEW.property_segment
  FROM conversations WHERE id=NEW.conversation_id;
  RETURN NEW;
END $$;
CREATE TRIGGER capture_question_property BEFORE INSERT ON questions FOR EACH ROW
EXECUTE FUNCTION rag_line.capture_question_property();

CREATE OR REPLACE FUNCTION rag_line.accept_normal_question(line_id text,event_id text,event_time double precision,received timestamptz,
  handled timestamptz,subject_hash text,body text,expected jsonb,capacity integer,slots integer,qid uuid,jid uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO rag_line,pg_catalog AS $$
DECLARE c conversations; pending jsonb;
BEGIN
  SELECT v.* INTO c FROM conversations v JOIN users u ON u.id=v.user_id JOIN line_links l ON l.user_id=u.id
    WHERE l.line_user_id=line_id AND l.last_event_ms<=event_time AND l.blocked_at IS NULL AND l.revoked_at IS NULL
      AND u.disabled_at IS NULL AND v.status='active' AND v.property_mode IS NOT NULL AND v.snapshot=expected;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM webhook_events WHERE id=event_id)
    OR EXISTS(SELECT 1 FROM questions WHERE conversation_id=c.id AND state IN ('queued','running','sending'))
    OR EXISTS(SELECT 1 FROM delivery_control WHERE blocked_until>handled)
    OR (SELECT count(*) FROM jobs WHERE state='queued')>=capacity
    OR (NOT EXISTS(SELECT 1 FROM jobs WHERE state='running' AND lease_until>handled)
      AND NOT EXISTS(SELECT 1 FROM gate WHERE singleton<=slots AND (guard_until IS NULL OR guard_until<=handled)))
    THEN RETURN NULL; END IF;
  INSERT INTO questions(id,conversation_id,user_id,sequence,content,accepted_at,state)
    SELECT qid,c.id,c.user_id,coalesce(max(sequence),0)+1,body,handled,'queued' FROM questions WHERE conversation_id=c.id;
  INSERT INTO jobs(id,question_id,queued_at,state,attempt_no) VALUES(jid,qid,handled,'queued',1);
  UPDATE conversations SET revision=revision+1,idle_due_at=NULL WHERE id=c.id;
  UPDATE outbox SET state='cancelled' WHERE conversation_id=c.id AND kind='inactivity' AND state IN ('pending','unknown');
  UPDATE line_links SET last_event_ms=event_time WHERE line_user_id=line_id;
  INSERT INTO webhook_events(id,received_at,event_ms,kind,line_subject_hash,outcome,question_id)
    VALUES(event_id,received,event_time,'message',subject_hash,'accepted',qid);
  SELECT jsonb_agg(to_jsonb(r)) INTO pending FROM (SELECT id,stage,due_at,stage='delivery' AND due_at<=now() AS ready_delivery,
    stage='generation' AND due_at<=now() AS ready_generation FROM work_dispatches WHERE published_at IS NULL AND finished_at IS NULL
    ORDER BY created_at,id LIMIT 101) r;
  RETURN coalesce(pending,'[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION rag_line.claim_normal_generation(dispatch uuid,worker uuid,attempt uuid,at_time timestamptz,
  slots integer,max_wait integer,lease_seconds integer,total_seconds integer,info jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO rag_line,pg_catalog AS $$
DECLARE j jobs; q questions; c conversations; slot integer; turns jsonb;
BEGIN
  SELECT jobs.* INTO j FROM jobs JOIN work_dispatches w ON w.reference_id=jobs.id
    WHERE w.id=dispatch AND w.stage='generation' AND w.finished_at IS NULL AND w.due_at<=at_time
      AND jobs.state='queued' AND jobs.queued_at>=at_time-make_interval(secs=>max_wait)
      AND EXISTS(SELECT 1 FROM runtime_control WHERE backend='vercel');
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT questions.* INTO q FROM questions JOIN users u ON u.id=questions.user_id
    JOIN line_links l ON l.user_id=u.id WHERE questions.id=j.question_id AND u.disabled_at IS NULL
    AND l.revoked_at IS NULL AND l.blocked_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO c FROM conversations WHERE id=q.conversation_id AND status='active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT s.singleton INTO slot FROM gate s WHERE s.singleton<=slots
    AND (s.guard_until IS NULL OR s.guard_until<=at_time)
    AND NOT EXISTS(SELECT 1 FROM attempts a WHERE a.id=s.attempt_id AND a.status='running')
    AND NOT EXISTS(SELECT 1 FROM gate d WHERE d.guard_until>at_time AND NOT EXISTS(SELECT 1 FROM attempts a WHERE a.id=d.attempt_id))
    AND NOT EXISTS(SELECT 1 FROM gate h JOIN attempts a ON a.id=h.attempt_id JOIN questions p ON p.id=a.question_id
      WHERE p.user_id=q.user_id AND (h.guard_until>at_time OR a.status='running')) ORDER BY s.singleton LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE jobs SET state='running',worker_id=worker,lease_until=at_time+make_interval(secs=>lease_seconds),
    heartbeat_at=at_time,started_at=at_time WHERE id=j.id;
  UPDATE questions SET state='running' WHERE id=q.id;
  INSERT INTO attempts(id,job_id,question_id,number,status,worker_started_at,job_wait_ms,snapshot,persistence_info)
    VALUES(attempt,j.id,q.id,j.attempt_no,'running',at_time,CASE WHEN at_time>=j.queued_at THEN extract(epoch FROM at_time-j.queued_at)*1000 END,
    c.snapshot||jsonb_build_object('concurrency',slots),jsonb_set(info,'{operations,generationSlot}',to_jsonb(slot)));
  UPDATE gate SET attempt_id=attempt,guard_until=at_time+make_interval(secs=>total_seconds+30) WHERE singleton=slot;
  SELECT coalesce(jsonb_agg(to_jsonb(h) ORDER BY h.sequence),'[]') INTO turns FROM
    (SELECT p.sequence,p.content AS query,a.content AS answer FROM questions p JOIN answers a ON a.id=p.adopted_answer_id
      JOIN attempts t ON t.id=p.adopted_attempt_id WHERE p.conversation_id=c.id AND p.sequence<q.sequence AND p.property_segment=q.property_segment
      AND p.state='delivered' AND t.status='completed' ORDER BY p.sequence DESC LIMIT 5) h;
  RETURN to_jsonb(j)||jsonb_build_object('slot',slot,'attemptId',attempt,'question',to_jsonb(q),'conversation',to_jsonb(c),'turns',turns);
END $$;
