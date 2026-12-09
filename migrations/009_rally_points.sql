SET search_path TO rag_line, pg_catalog;

CREATE TABLE rally_points (
  question_id uuid PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  points smallint NOT NULL DEFAULT 1 CHECK (points = 1),
  earned_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE INDEX rally_points_user_history ON rally_points (user_id, earned_at DESC, question_id);

CREATE VIEW user_point_totals AS
SELECT u.id AS user_id, COALESCE(SUM(p.points), 0) AS total_points
FROM users u
LEFT JOIN rally_points p ON p.user_id = u.id
GROUP BY u.id;

CREATE FUNCTION rag_line.award_delivered_rally_point() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO rag_line.rally_points (question_id, user_id)
  VALUES (NEW.id, NEW.user_id)
  ON CONFLICT (question_id) DO NOTHING;
  RETURN NEW;
END;
$$;

-- The sender marks the question delivered only after all answer units are accepted.
CREATE TRIGGER award_delivered_rally_point
AFTER UPDATE OF state ON questions FOR EACH ROW
WHEN (NEW.state = 'delivered' AND OLD.state IS DISTINCT FROM NEW.state AND NEW.adopted_answer_id IS NOT NULL)
EXECUTE FUNCTION rag_line.award_delivered_rally_point();
