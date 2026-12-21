import type { PoolClient } from 'pg';
import { inTransaction } from './db.js';

export type ExtraType = 'WD' | 'NB' | 'B' | 'LB' | null;
export type PredictionBucket = '0-5' | '6-10' | '11+';
export interface Delivery {
  batterRuns: number;
  extras: number;
  totalRuns: number;
  extraType: ExtraType;
  isLegal: boolean;
  wicket: boolean;
  wicketKind: string | null;
  dismissedPlayer: string | null;
}

export function buildDelivery(random: () => number = Math.random): Delivery {
  const roll = random();
  let batterRuns = 0;
  let extras = 0;
  let extraType: ExtraType = null;
  let isLegal = true;
  let wicket = false;
  let wicketKind: string | null = null;

  if (roll < 0.025) {
    extras = 1;
    extraType = 'WD';
    isLegal = false;
  } else if (roll < 0.045) {
    extras = 1;
    extraType = 'NB';
    isLegal = false;
  } else if (roll < 0.075) {
    batterRuns = 4;
  } else if (roll < 0.085) {
    batterRuns = 6;
  } else if (roll < 0.15) {
    wicket = true;
    wicketKind = 'bowled';
  } else {
    const outcomes = [0, 1, 1, 1, 2, 2, 3];
    batterRuns = outcomes[Math.min(outcomes.length - 1, Math.floor(random() * outcomes.length))]!;
    if (roll > 0.94) {
      extras = 1;
      extraType = 'B';
    }
  }

  return {
    batterRuns,
    extras,
    totalRuns: batterRuns + extras,
    extraType,
    isLegal,
    wicket,
    wicketKind,
    dismissedPlayer: wicket ? 'Batter' : null,
  };
}

export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function scorePrediction(
  predicted: PredictionBucket,
  actualRuns: number,
): 0 | 3 | 10 {
  const buckets = ['0-5', '6-10', '11+'] as const;
  const predictedIndex = buckets.indexOf(predicted);
  const actualIndex = buckets.indexOf(bucketForRuns(actualRuns));
  const distance = Math.abs(predictedIndex - actualIndex);
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}

interface MatchRow { current_cycle: number; last_ball_seq: string; status: string }
interface OverRow { id: string; innings_id: string; over_no: number; status: string; legal_balls: number; total_runs: number; wickets: number }
interface InningsRow { id: string; cycle: number; innings_no: number; batting_team: string; bowling_team: string }

export async function advanceDemoBall(random: () => number = Math.random): Promise<{ seq: number; cycle: number; innings: number; over: number; delivery: Delivery }> {
  return inTransaction(async (client) => {
    const matchResult = await client.query<MatchRow>(
      `SELECT current_cycle, last_ball_seq::text, status
       FROM matches WHERE id = 'demo' FOR UPDATE`,
    );
    const match = matchResult.rows[0];
    if (!match) throw new Error('Demo match is not seeded');

    let inningsResult = await client.query<InningsRow>(
      `SELECT id, cycle, innings_no, batting_team, bowling_team
       FROM match_innings
       WHERE match_id = 'demo' AND cycle = $1 AND status = 'live'
       ORDER BY innings_no DESC LIMIT 1 FOR UPDATE`,
      [match.current_cycle],
    );
    let innings = inningsResult.rows[0];
    if (!innings) {
      const existing = await client.query<InningsRow>(
        `SELECT id, cycle, innings_no, batting_team, bowling_team
         FROM match_innings WHERE match_id = 'demo' AND cycle = $1
         ORDER BY innings_no DESC LIMIT 1`, [match.current_cycle],
      );
      if (existing.rows[0]) {
        innings = existing.rows[0];
        await client.query("UPDATE match_innings SET status='live', started_at=now() WHERE id=$1", [innings.id]);
      } else {
        const teams = await client.query<{ home_team: string; away_team: string }>(
          "SELECT home_team, away_team FROM matches WHERE id='demo'", [],
        );
        const { home_team: home, away_team: away } = teams.rows[0]!;
        const batting = match.current_cycle % 2 === 1 ? home : away;
        const bowling = match.current_cycle % 2 === 1 ? away : home;
        const created = await client.query<InningsRow>(
          `INSERT INTO match_innings (match_id, cycle, innings_no, batting_team, bowling_team, status, started_at)
           VALUES ('demo', $1, 1, $2, $3, 'live', now())
           RETURNING id, cycle, innings_no, batting_team, bowling_team`,
          [match.current_cycle, batting, bowling],
        );
        innings = created.rows[0]!;
        await client.query(
          `INSERT INTO innings_overs (match_id, innings_id, over_no)
           SELECT 'demo', $1, n FROM generate_series(1, 20) n ON CONFLICT DO NOTHING`, [innings.id],
        );
        await client.query("UPDATE matches SET current_innings_no=1, status='live', updated_at=now() WHERE id='demo'");
      }
    }
    if (!innings) throw new Error('Could not find or create a live demo innings');

    let overResult = await client.query<OverRow>(
      `SELECT id, innings_id, over_no, status, legal_balls, total_runs, wickets
       FROM innings_overs WHERE innings_id=$1 AND status <> 'completed'
       ORDER BY over_no LIMIT 1 FOR UPDATE`, [innings.id],
    );
    let over = overResult.rows[0];
    if (!over) {
      await client.query("UPDATE match_innings SET status='completed', completed_at=now() WHERE id=$1", [innings.id]);
      const cycle = Number(match.current_cycle) + 1;
      await client.query(
        `UPDATE matches SET current_cycle=$1, current_innings_no=1, status='live', updated_at=now() WHERE id='demo'`, [cycle],
      );
      const teams = await client.query<{ home_team: string; away_team: string }>(
        "SELECT home_team, away_team FROM matches WHERE id='demo'", [],
      );
      const home = teams.rows[0]!.home_team;
      const away = teams.rows[0]!.away_team;
      const batting = cycle % 2 === 1 ? home : away;
      const bowling = cycle % 2 === 1 ? away : home;
      const created = await client.query<InningsRow>(
        `INSERT INTO match_innings (match_id, cycle, innings_no, batting_team, bowling_team, status, started_at)
         VALUES ('demo', $1, 1, $2, $3, 'live', now())
         RETURNING id, cycle, innings_no, batting_team, bowling_team`, [cycle, batting, bowling],
      );
      innings = created.rows[0]!;
      await client.query(
        `INSERT INTO innings_overs (match_id, innings_id, over_no)
         SELECT 'demo', $1, n FROM generate_series(1, 20) n ON CONFLICT DO NOTHING`, [innings.id],
      );
      overResult = await client.query<OverRow>(
        `SELECT id, innings_id, over_no, status, legal_balls, total_runs, wickets
         FROM innings_overs WHERE innings_id=$1 ORDER BY over_no LIMIT 1 FOR UPDATE`, [innings.id],
      );
      over = overResult.rows[0];
    }
    if (!over) throw new Error('Could not create the next demo over');

    const delivery = buildDelivery(random);
    const legalBallNo = delivery.isLegal ? Number(over.legal_balls) + 1 : null;
    const seqResult = await client.query<{ seq: string }>(
      `UPDATE matches SET last_ball_seq=last_ball_seq+1, current_innings_no=$1, status='live',
         started_at=COALESCE(started_at, now()), updated_at=now()
       WHERE id='demo' RETURNING last_ball_seq::text AS seq`, [innings.innings_no],
    );
    const seq = Number(seqResult.rows[0]!.seq);
    const batter = innings.batting_team === 'IND' ? 'R. Sharma' : 'D. Warner';
    const bowler = innings.bowling_team === 'IND' ? 'J. Bumrah' : 'P. Cummins';

    await client.query(
      `UPDATE innings_overs SET status='locked', started_at=COALESCE(started_at, now())
       WHERE id=$1 AND status IN ('scheduled','open')`, [over.id],
    );
    await client.query(
      `INSERT INTO balls
       (match_id, innings_id, over_id, seq, legal_ball_no, batter_name, bowler_name,
        batter_runs, extras, total_runs, extra_type, is_legal, wicket, wicket_kind, dismissed_player)
       VALUES ('demo',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [innings.id, over.id, seq, legalBallNo, batter, bowler, delivery.batterRuns, delivery.extras,
        delivery.totalRuns, delivery.extraType, delivery.isLegal, delivery.wicket, delivery.wicketKind, delivery.dismissedPlayer],
    );
    const legalBalls = Number(over.legal_balls) + (delivery.isLegal ? 1 : 0);
    const totalRuns = Number(over.total_runs) + delivery.totalRuns;
    const wickets = Number(over.wickets) + (delivery.wicket ? 1 : 0);
    const completed = legalBalls >= 6;
    await client.query(
      `UPDATE innings_overs SET status=$2::over_status, legal_balls=$3, total_runs=$4, wickets=$5,
         completed_at=CASE WHEN $2::over_status='completed' THEN now() ELSE completed_at END
       WHERE id=$1`, [over.id, completed ? 'completed' : 'locked', legalBalls, totalRuns, wickets],
    );
    if (completed) {
      const pendingPredictions = await client.query<{ id: string; bucket: PredictionBucket }>(
        'SELECT id, bucket FROM predictions WHERE over_id=$1 AND points IS NULL FOR UPDATE', [over.id],
      );
      for (const prediction of pendingPredictions.rows) {
        await client.query(
          'UPDATE predictions SET points=$2, settled_at=now() WHERE id=$1 AND points IS NULL',
          [prediction.id, scorePrediction(prediction.bucket, totalRuns)],
        );
      }
    }
    await client.query(
      `INSERT INTO ball_commentaries (ball_id, lang)
       SELECT id, 'en' FROM balls WHERE match_id='demo' AND seq=$1 ON CONFLICT DO NOTHING`, [seq],
    );
    const ball = await client.query<{ id: string }>("SELECT id FROM balls WHERE match_id='demo' AND seq=$1", [seq]);
    const ballId = ball.rows[0]!.id;
    const payload = {
      type: 'ball', seq, matchId: 'demo', cycle: innings.cycle, innings: innings.innings_no,
      over: over.over_no, legalBallNo, batter, bowler, ...delivery,
      score: { runsInOver: totalRuns, wicketsInOver: wickets, legalBallsInOver: legalBalls },
    };
    await client.query(
      `INSERT INTO event_outbox (match_id, ball_id, event_type, payload)
       VALUES ('demo',$1,'ball',$2::jsonb) ON CONFLICT DO NOTHING`, [ballId, JSON.stringify(payload)],
    );
    return { seq, cycle: innings.cycle, innings: innings.innings_no, over: over.over_no, delivery };
  });
}

export function startSimulator(intervalMs = Number(process.env.SIMULATOR_INTERVAL_MS ?? 2500)): () => void {
  let stopped = false;
  let running = false;
  const timer = setInterval(() => {
    if (stopped || running) return;
    running = true;
    void advanceDemoBall().catch((error: unknown) => {
      console.error('Demo simulator tick failed:', error);
    }).finally(() => { running = false; });
  }, Math.max(500, intervalMs));
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}

export async function publishPendingEvents(
  client: PoolClient,
  publish: (matchId: string, payload: unknown) => void | Promise<void>,
): Promise<number> {
  const pending = await client.query<{ id: string; match_id: string; payload: unknown }>(
    `SELECT id, match_id, payload FROM event_outbox WHERE status='pending' ORDER BY id
     FOR UPDATE SKIP LOCKED LIMIT 100`,
  );
  for (const event of pending.rows) {
    await publish(event.match_id, event.payload);
    await client.query("UPDATE event_outbox SET status='published', published_at=now() WHERE id=$1", [event.id]);
  }
  return pending.rowCount ?? 0;
}
