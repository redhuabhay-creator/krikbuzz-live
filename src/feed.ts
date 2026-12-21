import { query } from './db.js';

export interface BallMessage {
  type: 'ball';
  seq: number;
  [key: string]: unknown;
}

interface BallRow {
  id: string;
  match_id: string;
  cycle: number;
  innings_no: number;
  over_no: number;
  seq: string;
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
  event_time: Date;
  commentary_status: string | null;
  commentary: string | null;
}

export async function getBallMessagesAfter(matchId: string, since: number | string): Promise<BallMessage[]> {
  const result = await query<BallRow>(
    `SELECT b.id, b.match_id, i.cycle, i.innings_no, o.over_no, b.seq::text,
            b.legal_ball_no, b.batter_name, b.bowler_name, b.batter_runs, b.extras,
            b.total_runs, b.extra_type, b.is_legal, b.wicket, b.wicket_kind,
            b.dismissed_player, b.event_time, c.status AS commentary_status, c.text AS commentary
     FROM balls b
     JOIN match_innings i ON i.id=b.innings_id
     JOIN innings_overs o ON o.id=b.over_id
     LEFT JOIN ball_commentaries c ON c.ball_id=b.id AND c.lang='en'
     WHERE b.match_id=$1 AND b.seq>$2::bigint
     ORDER BY b.seq ASC`,
    [matchId, since],
  );
  return result.rows.map((row) => ({
    type: 'ball',
    id: row.id,
    matchId: row.match_id,
    seq: Number(row.seq),
    cycle: row.cycle,
    innings: row.innings_no,
    over: row.over_no,
    legalBallNo: row.legal_ball_no,
    batter: row.batter_name,
    bowler: row.bowler_name,
    batterRuns: row.batter_runs,
    extras: row.extras,
    totalRuns: row.total_runs,
    extraType: row.extra_type,
    isLegal: row.is_legal,
    wicket: row.wicket,
    wicketKind: row.wicket_kind,
    dismissedPlayer: row.dismissed_player,
    eventTime: row.event_time.toISOString(),
    commentaryStatus: row.commentary_status,
    commentary: row.commentary,
  }));
}

export function mergeBallMessages(
  replay: readonly BallMessage[],
  buffered: readonly BallMessage[],
  since: number,
): BallMessage[] {
  const bySequence = new Map<number, BallMessage>();
  for (const ball of [...replay, ...buffered]) {
    if (Number.isSafeInteger(ball.seq) && ball.seq > since) bySequence.set(ball.seq, ball);
  }
  return [...bySequence.values()].sort((a, b) => a.seq - b.seq);
}
