SET search_path TO rag_line, pg_catalog;

CREATE TABLE survey_points (
  conversation_id uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  points smallint NOT NULL DEFAULT 5 CHECK (points = 5),
  earned_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE FUNCTION rag_line.award_survey_points() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO rag_line.survey_points (conversation_id)
  VALUES (NEW.conversation_id)
  ON CONFLICT (conversation_id) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER award_survey_points
AFTER INSERT ON evaluations FOR EACH ROW
WHEN (NEW.version = 1)
EXECUTE FUNCTION rag_line.award_survey_points();

CREATE OR REPLACE VIEW user_point_totals AS
SELECT u.id AS user_id, COALESCE(rally.total, 0) + COALESCE(survey.total, 0) AS total_points
FROM users u
LEFT JOIN (SELECT user_id, SUM(points) AS total FROM rally_points GROUP BY user_id) rally ON rally.user_id = u.id
LEFT JOIN (
  SELECT c.user_id, SUM(p.points) AS total
  FROM survey_points p JOIN conversations c ON c.id = p.conversation_id
  GROUP BY c.user_id
) survey ON survey.user_id = u.id;
