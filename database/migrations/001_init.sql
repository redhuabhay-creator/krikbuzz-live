-- Krikbuzz Live — PostgreSQL Schema (Migration 001)
-- Incorporates:
--   1. Infinite looping `demo` match via cycle / current_cycle (seq never resets)
--   2. 1-indexed over_no (1..20) matching cricket convention
--   3. Strict extra_type <-> is_legal CHECK constraints
--   4. Single source of truth for commentary status (ball_commentaries.status)
--   5. Nullable event_outbox.ball_id with partial unique index for non-ball events
--   6. Covering index INCLUDE (points) for fast leaderboard queries
--   7. Optional state_snapshot JSONB on innings_overs for O(1) Time-Travel DVR

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE user_role AS ENUM ('fan', 'admin');
CREATE TYPE match_status AS ENUM ('scheduled', 'live', 'completed', 'abandoned');
CREATE TYPE innings_status AS ENUM ('scheduled', 'live', 'completed');
CREATE TYPE over_status AS ENUM ('scheduled', 'open', 'locked', 'completed');
CREATE TYPE prediction_bucket AS ENUM ('0-5', '6-10', '11+');
CREATE TYPE commentary_status AS ENUM ('pending', 'processing', 'ready', 'failed');
CREATE TYPE chat_moderation_status AS ENUM ('approved', 'rejected');
CREATE TYPE outbox_status AS ENUM ('pending', 'published', 'failed');

CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email           TEXT NOT NULL,
  password_hash   TEXT NOT NULL,
  name            TEXT NOT NULL,
  role            user_role NOT NULL DEFAULT 'fan',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_email_nonempty CHECK (length(trim(email)) > 0),
  CONSTRAINT users_name_nonempty CHECK (length(trim(name)) > 0)
);
CREATE UNIQUE INDEX users_email_ci_uq ON users (lower(email));

CREATE TABLE matches (
  id                  TEXT PRIMARY KEY,
  home_team           TEXT NOT NULL,
  away_team           TEXT NOT NULL,
  status              match_status NOT NULL DEFAULT 'scheduled',
  current_cycle       INTEGER NOT NULL DEFAULT 1,
  current_innings_no  SMALLINT,
  -- Updated under a row lock when assigning a ball. Starts at 0; first ball gets 1.
  -- Strictly increases across demo cycles so ?since=<seq> replay never stalls or duplicates.
  last_ball_seq       BIGINT NOT NULL DEFAULT 0,
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT matches_id_nonempty CHECK (length(trim(id)) > 0),
  CONSTRAINT matches_teams_differ CHECK (home_team <> away_team),
  CONSTRAINT matches_cycle_positive CHECK (current_cycle > 0),
  CONSTRAINT matches_seq_nonnegative CHECK (last_ball_seq >= 0),
  CONSTRAINT matches_current_innings_positive CHECK (current_innings_no IS NULL OR current_innings_no > 0)
);

CREATE TABLE match_innings (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id          TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle             INTEGER NOT NULL DEFAULT 1,
  innings_no        SMALLINT NOT NULL,
  batting_team      TEXT NOT NULL,
  bowling_team      TEXT NOT NULL,
  status            innings_status NOT NULL DEFAULT 'scheduled',
  target_runs       INTEGER,
  started_at        TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT innings_cycle_positive CHECK (cycle > 0),
  CONSTRAINT innings_no_positive CHECK (innings_no > 0),
  CONSTRAINT innings_teams_differ CHECK (batting_team <> bowling_team),
  CONSTRAINT innings_target_positive CHECK (target_runs IS NULL OR target_runs > 0),
  CONSTRAINT innings_match_cycle_no_uq UNIQUE (match_id, cycle, innings_no),
  CONSTRAINT innings_id_match_uq UNIQUE (id, match_id)
);

CREATE TABLE innings_overs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id          TEXT NOT NULL,
  innings_id        UUID NOT NULL,
  -- 1-indexed over number (1..20 for T20)
  over_no           SMALLINT NOT NULL,
  status            over_status NOT NULL DEFAULT 'scheduled',
  total_runs        SMALLINT NOT NULL DEFAULT 0,
  legal_balls       SMALLINT NOT NULL DEFAULT 0,
  wickets           SMALLINT NOT NULL DEFAULT 0,
  -- Materialized scoreboard projection at end of over for O(1) Time-Travel DVR scrubbing
  state_snapshot    JSONB,
  started_at        TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  CONSTRAINT overs_innings_match_fk FOREIGN KEY (innings_id, match_id)
    REFERENCES match_innings(id, match_id) ON DELETE CASCADE,
  CONSTRAINT over_no_positive CHECK (over_no >= 1),
  CONSTRAINT over_total_runs_nonnegative CHECK (total_runs >= 0),
  CONSTRAINT over_legal_balls_range CHECK (legal_balls BETWEEN 0 AND 6),
  CONSTRAINT over_wickets_nonnegative CHECK (wickets >= 0),
  CONSTRAINT overs_match_innings_over_uq UNIQUE (match_id, innings_id, over_no),
  CONSTRAINT overs_id_match_uq UNIQUE (id, match_id),
  CONSTRAINT overs_id_match_innings_uq UNIQUE (id, match_id, innings_id)
);
CREATE INDEX innings_overs_state_idx ON innings_overs (match_id, status, innings_id, over_no);

CREATE TABLE balls (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id              TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings_id            UUID NOT NULL,
  over_id               UUID NOT NULL,
  seq                   BIGINT NOT NULL,
  -- 1..6 for a legal ball; NULL for a wide/no-ball. seq gives total event order.
  legal_ball_no         SMALLINT,
  batter_name           TEXT NOT NULL,
  bowler_name           TEXT NOT NULL,
  batter_runs           SMALLINT NOT NULL DEFAULT 0,
  extras                SMALLINT NOT NULL DEFAULT 0,
  total_runs            SMALLINT NOT NULL,
  extra_type            TEXT,
  is_legal              BOOLEAN NOT NULL,
  wicket                BOOLEAN NOT NULL DEFAULT FALSE,
  wicket_kind           TEXT,
  dismissed_player      TEXT,
  event_time            TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT balls_innings_match_fk FOREIGN KEY (innings_id, match_id)
    REFERENCES match_innings(id, match_id) ON DELETE CASCADE,
  CONSTRAINT balls_over_match_innings_fk FOREIGN KEY (over_id, match_id, innings_id)
    REFERENCES innings_overs(id, match_id, innings_id) ON DELETE CASCADE,
  CONSTRAINT balls_match_seq_uq UNIQUE (match_id, seq),
  CONSTRAINT balls_seq_positive CHECK (seq > 0),
  CONSTRAINT balls_runs_nonnegative CHECK (batter_runs >= 0 AND extras >= 0 AND total_runs >= 0),
  CONSTRAINT balls_run_sum CHECK (total_runs = batter_runs + extras),
  CONSTRAINT balls_extra_type_valid CHECK (
    extra_type IS NULL OR extra_type IN ('WD', 'NB', 'B', 'LB')
  ),
  CONSTRAINT balls_extra_matches_legal CHECK (
    (extra_type IN ('WD', 'NB') AND is_legal = FALSE) OR
    ((extra_type IS NULL OR extra_type IN ('B', 'LB')) AND is_legal = TRUE)
  ),
  CONSTRAINT balls_legal_no_matches CHECK (
    (is_legal AND legal_ball_no IS NOT NULL AND legal_ball_no BETWEEN 1 AND 6) OR
    (NOT is_legal AND legal_ball_no IS NULL)
  ),
  CONSTRAINT balls_wicket_details CHECK (
    (NOT wicket AND wicket_kind IS NULL AND dismissed_player IS NULL) OR
    (wicket AND wicket_kind IS NOT NULL)
  )
);
CREATE INDEX balls_replay_idx ON balls (match_id, seq);
CREATE INDEX balls_over_idx ON balls (over_id, seq);
CREATE INDEX balls_batter_idx ON balls (match_id, innings_id, batter_name);

CREATE TABLE predictions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id          TEXT NOT NULL,
  innings_id        UUID NOT NULL,
  over_id           UUID NOT NULL,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket            prediction_bucket NOT NULL,
  points            SMALLINT,
  submitted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at        TIMESTAMPTZ,
  CONSTRAINT predictions_over_match_innings_fk FOREIGN KEY (over_id, match_id, innings_id)
    REFERENCES innings_overs(id, match_id, innings_id) ON DELETE CASCADE,
  CONSTRAINT predictions_innings_match_fk FOREIGN KEY (innings_id, match_id)
    REFERENCES match_innings(id, match_id) ON DELETE CASCADE,
  CONSTRAINT predictions_one_per_user_over_uq UNIQUE (over_id, user_id),
  CONSTRAINT prediction_points_range CHECK (points IS NULL OR points IN (0, 3, 10)),
  CONSTRAINT prediction_settlement_consistent CHECK (
    (points IS NULL AND settled_at IS NULL) OR (points IS NOT NULL AND settled_at IS NOT NULL)
  )
);
CREATE INDEX predictions_leaderboard_idx
  ON predictions (match_id, user_id) INCLUDE (points)
  WHERE points IS NOT NULL;
CREATE INDEX predictions_over_idx ON predictions (over_id);

CREATE TABLE chat_messages (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id            TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text                TEXT NOT NULL,
  moderation_status   chat_moderation_status NOT NULL DEFAULT 'approved',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chat_text_nonempty CHECK (length(trim(text)) > 0),
  CONSTRAINT chat_text_max_length CHECK (length(text) <= 1000)
);
CREATE INDEX chat_match_recent_idx ON chat_messages (match_id, created_at DESC, id DESC);

-- Rate-limit event records enforce a rolling 10-second window (5 msgs / 10s) across instances.
-- Check and record BEFORE calling the LLM moderation API so floods cannot burn LLM quota.
CREATE TABLE chat_rate_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX chat_rate_events_user_time_idx ON chat_rate_events (user_id, created_at DESC);

-- Single source of truth for per-ball commentary (supports multi-language via lang).
CREATE TABLE ball_commentaries (
  ball_id       UUID NOT NULL REFERENCES balls(id) ON DELETE CASCADE,
  lang          TEXT NOT NULL DEFAULT 'en',
  status        commentary_status NOT NULL DEFAULT 'pending',
  text          TEXT,
  provider      TEXT,
  model         TEXT,
  attempts      SMALLINT NOT NULL DEFAULT 0,
  error_code    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (ball_id, lang),
  CONSTRAINT commentary_lang_valid CHECK (lang IN ('en', 'hi', 'hinglish')),
  CONSTRAINT commentary_attempts_nonnegative CHECK (attempts >= 0),
  CONSTRAINT commentary_text_status CHECK (
    (status = 'ready' AND text IS NOT NULL AND length(trim(text)) > 0) OR
    (status <> 'ready' AND text IS NULL)
  )
);
CREATE INDEX ball_commentaries_pending_idx
  ON ball_commentaries (created_at)
  WHERE status = 'pending';

-- Transactional outbox: insert event atomically in the same transaction as DB state changes.
-- ball_id is nullable so non-ball events (leaderboard, innings_summary, etc.) share the outbox.
CREATE TABLE event_outbox (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  match_id        TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  ball_id         UUID REFERENCES balls(id) ON DELETE CASCADE,
  event_type      TEXT NOT NULL,
  payload         JSONB NOT NULL,
  status          outbox_status NOT NULL DEFAULT 'pending',
  attempts        SMALLINT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at    TIMESTAMPTZ,
  last_error      TEXT,
  CONSTRAINT outbox_attempts_nonnegative CHECK (attempts >= 0)
);
CREATE UNIQUE INDEX outbox_ball_event_once_uq
  ON event_outbox (ball_id, event_type)
  WHERE ball_id IS NOT NULL;
CREATE INDEX event_outbox_pending_idx
  ON event_outbox (id)
  WHERE status = 'pending';
