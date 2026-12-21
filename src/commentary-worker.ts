import { inTransaction } from './db.js';
import { generateCommentary, type CommentaryBall } from './ai.js';
import type { Delivery } from './simulator.js';

interface ClaimedCommentary {
  ball_id: string;
  match_id: string;
  seq: string;
  cycle: number;
  innings_no: number;
  over_no: number;
  legal_ball_no: number | null;
  batter_name: string;
  bowler_name: string;
  batter_runs: number;
  extras: number;
  total_runs: number;
  extra_type: string | null;
  is_legal: boolean;
  wicket: boolean;
  wicket_kind: string | null;
  dismissed_player: string | null;
}

let activeWorkers = 0;
const workerConcurrency = 4;

export async function processOneCommentary(): Promise<boolean> {
  const ball = await inTransaction(async (client) => {
    const result = await client.query<ClaimedCommentary>(
      `WITH next_job AS (
         SELECT c.ball_id FROM ball_commentaries c
         JOIN balls b ON b.id=c.ball_id
         JOIN match_innings i ON i.id=b.innings_id
         JOIN matches m ON m.id=b.match_id
         WHERE c.lang='en' AND (
           c.status='pending' OR (c.status='processing' AND c.updated_at < now() - interval '30 seconds')
         )
         ORDER BY (i.cycle=m.current_cycle) DESC, c.created_at
         LIMIT 1
         FOR UPDATE OF c SKIP LOCKED
       )
       UPDATE ball_commentaries c
       SET status='processing', attempts=c.attempts+1, updated_at=now(), error_code=NULL
       FROM next_job n, balls b, match_innings i, innings_overs o
       WHERE c.ball_id=n.ball_id AND b.id=c.ball_id AND i.id=b.innings_id AND o.id=b.over_id
       RETURNING b.id AS ball_id, b.match_id, b.seq::text AS seq, i.cycle, i.innings_no,
         o.over_no, b.legal_ball_no, b.batter_name, b.bowler_name, b.batter_runs, b.extras,
         b.total_runs, b.extra_type, b.is_legal, b.wicket, b.wicket_kind, b.dismissed_player`,
    );
    return result.rows[0] ?? null;
  });
  if (!ball) return false;

  const delivery: Delivery = {
    batterRuns: ball.batter_runs,
    extras: ball.extras,
    totalRuns: ball.total_runs,
    extraType: ball.extra_type as Delivery['extraType'],
    isLegal: ball.is_legal,
    wicket: ball.wicket,
    wicketKind: ball.wicket_kind,
    dismissedPlayer: ball.dismissed_player,
  };
  const input: CommentaryBall = {
    matchId: ball.match_id,
    cycle: ball.cycle,
    innings: ball.innings_no,
    over: ball.over_no,
    legalBallNo: ball.legal_ball_no,
    batter: ball.batter_name,
    bowler: ball.bowler_name,
    delivery,
  };
  const generated = await generateCommentary(input);
  await inTransaction(async (client) => {
    await client.query(
      `UPDATE ball_commentaries SET status='ready', text=$2, provider=$3, model=$4,
         error_code=NULL, updated_at=now()
       WHERE ball_id=$1 AND lang='en' AND status='processing'`,
      [ball.ball_id, generated.text, generated.provider, generated.model],
    );
    const payload = {
      type: 'commentary', ballId: ball.ball_id, matchId: ball.match_id,
      seq: Number(ball.seq), lang: 'en', text: generated.text,
    };
    await client.query(
      `INSERT INTO event_outbox (match_id, ball_id, event_type, payload)
       VALUES ($1,$2,'commentary',$3::jsonb)
       ON CONFLICT (ball_id,event_type) WHERE ball_id IS NOT NULL DO NOTHING`,
      [ball.match_id, ball.ball_id, JSON.stringify(payload)],
    );
  });
  return true;
}

export function startCommentaryWorker(intervalMs = 200): () => void {
  const timer = setInterval(() => {
    if (activeWorkers >= workerConcurrency) return;
    activeWorkers += 1;
    void processOneCommentary()
      .catch((error: unknown) => console.error('Commentary worker failed:', error))
      .finally(() => { activeWorkers -= 1; });
  }, Math.max(100, intervalMs));
  timer.unref();
  return () => clearInterval(timer);
}
