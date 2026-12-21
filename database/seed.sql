-- Krikbuzz Live — Idempotent Seed Script
-- Seeds the always-live `demo` match (Cycle 1, Innings 1, Overs 1..20)
-- Admin and Fan accounts should be seeded via app script (bcrypt/argon2 hashed from env).

INSERT INTO matches (id, home_team, away_team, status, current_cycle, current_innings_no, last_ball_seq, started_at)
VALUES ('demo', 'IND', 'AUS', 'live', 1, 1, 0, now())
ON CONFLICT (id) DO NOTHING;

WITH demo_innings AS (
  INSERT INTO match_innings (match_id, cycle, innings_no, batting_team, bowling_team, status, started_at)
  VALUES ('demo', 1, 1, 'IND', 'AUS', 'live', now())
  ON CONFLICT (match_id, cycle, innings_no) DO UPDATE
    SET status = match_innings.status
  RETURNING id, match_id
)
INSERT INTO innings_overs (match_id, innings_id, over_no, status)
SELECT demo_innings.match_id, demo_innings.id, gs.over_no, 'scheduled'
FROM demo_innings
CROSS JOIN generate_series(1, 20) AS gs(over_no)
ON CONFLICT (match_id, innings_id, over_no) DO NOTHING;
