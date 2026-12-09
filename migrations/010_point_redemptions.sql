SET search_path TO rag_line, pg_catalog;

CREATE TABLE point_redemptions (
  user_id uuid NOT NULL REFERENCES users(id),
  request_id uuid NOT NULL,
  points integer NOT NULL CHECK (points > 0),
  redeemed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (user_id, request_id)
);

CREATE INDEX point_redemptions_user_history ON point_redemptions (user_id, redeemed_at DESC, request_id);

CREATE VIEW user_point_balances AS
SELECT earned.user_id, earned.total_points AS earned_points,
       COALESCE(spent.total_points, 0) AS spent_points,
       earned.total_points - COALESCE(spent.total_points, 0) AS balance
FROM user_point_totals earned
LEFT JOIN (
  SELECT user_id, SUM(points) AS total_points FROM point_redemptions GROUP BY user_id
) spent USING (user_id);
