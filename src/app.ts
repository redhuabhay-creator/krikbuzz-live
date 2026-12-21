import express, { type NextFunction, type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import cors from 'cors';
import { z } from 'zod';
import { AuthError, login, signup, verifyToken, type AuthClaims } from './auth.js';
import { inTransaction, query } from './db.js';
import { getBallMessagesAfter } from './feed.js';
import { classifyQuestion } from './ai.js';
import { moderateChat } from './moderation.js';
import { advanceDemoBall, scorePrediction, type PredictionBucket } from './simulator.js';

declare global {
  namespace Express {
    interface Request { auth?: AuthClaims }
  }
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors({ origin: process.env.CORS_ORIGIN?.split(',').map((value) => value.trim()) ?? true }));
  app.use(express.json({ limit: '32kb' }));

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  app.post('/api/auth/signup', asyncRoute(async (req, res) => {
    const result = await signup(req.body);
    res.status(201).json(result);
  }));
  app.post('/api/auth/login', asyncRoute(async (req, res) => {
    res.json(await login(req.body));
  }));

  app.get('/api/matches', asyncRoute(async (_req, res) => {
    const result = await query<{
      id: string; home_team: string; away_team: string; status: string; current_cycle: number;
      last_seq: string;
      current_over_no: number | null; current_over_status: string | null;
      current_innings_no: number | null; innings_no: number | null; batting_team: string | null;
      runs: string; wickets: string; legal_balls: string;
    }>(
      `SELECT m.id, m.home_team, m.away_team, m.status, m.current_cycle, m.last_ball_seq::text AS last_seq, m.current_innings_no,
              i.innings_no, i.batting_team,
              current_over.over_no AS current_over_no, current_over.status AS current_over_status,
              COALESCE(SUM(b.total_runs), 0)::text AS runs,
              COALESCE(SUM(CASE WHEN b.wicket THEN 1 ELSE 0 END), 0)::text AS wickets,
              COALESCE(SUM(CASE WHEN b.is_legal THEN 1 ELSE 0 END), 0)::text AS legal_balls
       FROM matches m
       LEFT JOIN match_innings i ON i.match_id=m.id AND i.cycle=m.current_cycle AND i.status='live'
       LEFT JOIN balls b ON b.innings_id=i.id
       LEFT JOIN LATERAL (
         SELECT o.over_no, o.status FROM innings_overs o
         WHERE o.innings_id=i.id AND o.status <> 'completed'
         ORDER BY o.over_no LIMIT 1
       ) current_over ON TRUE
       GROUP BY m.id, i.id, current_over.over_no, current_over.status
       ORDER BY m.created_at DESC`,
    );
    res.json({ matches: result.rows.map((row) => {
      const legalBalls = Number(row.legal_balls);
      const runs = Number(row.runs);
      return {
        id: row.id,
        teams: { home: row.home_team, away: row.away_team },
        status: row.status,
        cycle: row.current_cycle,
        lastSeq: Number(row.last_seq),
        currentOver: row.current_over_no,
        currentOverStatus: row.current_over_status,
        innings: row.innings_no,
        battingTeam: row.batting_team,
        score: {
          runs,
          wickets: Number(row.wickets),
          legalBalls,
          overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
          runRate: legalBalls ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0,
        },
      };
    }) });
  }));

  app.get('/api/matches/:id/balls', asyncRoute(async (req, res) => {
    const matchId = String(req.params.id);
    const sinceText = typeof req.query.since === 'string' ? req.query.since : '0';
    if (!/^(0|[1-9]\d*)$/.test(sinceText) || !Number.isSafeInteger(Number(sinceText))) {
      res.status(400).json({ error: 'since must be a non-negative integer sequence' });
      return;
    }
    const match = await query<{ id: string }>('SELECT id FROM matches WHERE id=$1', [matchId]);
    if (!match.rowCount) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const balls = await getBallMessagesAfter(matchId, sinceText);
    res.json({ balls });
  }));

  app.post('/api/matches/:id/ask', asyncRoute(async (req, res) => {
    const matchId = String(req.params.id);
    const parsed = z.object({ question: z.string().trim().min(1).max(500) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'question must contain between 1 and 500 characters' });
      return;
    }
    const matchResult = await query<{ cycle: number; innings: number | null; innings_id: string | null }>(
      `SELECT m.current_cycle AS cycle, i.innings_no AS innings, i.id AS innings_id
       FROM matches m
       LEFT JOIN match_innings i ON i.match_id=m.id AND i.cycle=m.current_cycle AND i.status='live'
       WHERE m.id=$1`, [matchId],
    );
    if (!matchResult.rowCount) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const match = matchResult.rows[0]!;
    if (!match.innings_id || match.innings === null) {
      res.json({ answer: 'The current match data has no live innings to answer that yet.' });
      return;
    }
    const intent = await classifyQuestion(parsed.data.question);
    if (intent === 'unknown') {
      res.json({ answer: 'I can answer questions about this live innings: score, overs, run rate, top scorer, last wicket, or current over. The stored match data cannot answer that question.' });
      return;
    }
    const totals = await query<{ runs: string; wickets: string; legal_balls: string }>(
      `SELECT COALESCE(SUM(total_runs),0)::text AS runs,
              COUNT(*) FILTER (WHERE wicket)::text AS wickets,
              COUNT(*) FILTER (WHERE is_legal)::text AS legal_balls
       FROM balls WHERE innings_id=$1`, [match.innings_id],
    );
    const summary = totals.rows[0]!;
    const runs = Number(summary.runs);
    const wickets = Number(summary.wickets);
    const legalBalls = Number(summary.legal_balls);
    const overs = `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
    let answer: string;
    if (intent === 'score') answer = `The live score is ${runs}/${wickets} after ${overs} overs (cycle ${match.cycle}, innings ${match.innings}).`;
    else if (intent === 'overs') answer = `${overs} overs have been bowled (${legalBalls} legal balls).`;
    else if (intent === 'run_rate') answer = `The current run rate is ${legalBalls ? ((runs * 6) / legalBalls).toFixed(2) : '0.00'} runs per over.`;
    else if (intent === 'top_scorer') {
      const result = await query<{ batter_name: string; runs: string }>(
        `SELECT batter_name, SUM(batter_runs)::text AS runs FROM balls
         WHERE innings_id=$1 GROUP BY batter_name ORDER BY SUM(batter_runs) DESC, batter_name ASC LIMIT 1`, [match.innings_id],
      );
      answer = result.rowCount ? `Top scorer is ${result.rows[0]!.batter_name} with ${result.rows[0]!.runs} runs.` : 'No batter has scored yet in this innings.';
    } else if (intent === 'last_wicket') {
      const result = await query<{ dismissed_player: string | null; wicket_kind: string | null }>(
        `SELECT dismissed_player, wicket_kind FROM balls WHERE innings_id=$1 AND wicket
         ORDER BY seq DESC LIMIT 1`, [match.innings_id],
      );
      answer = result.rowCount ? `The last wicket was ${result.rows[0]!.dismissed_player ?? 'a batter'} (${result.rows[0]!.wicket_kind ?? 'dismissed'}).` : 'No wicket has fallen in this innings yet.';
    } else {
      const result = await query<{ over_no: number; runs: string; legal_balls: string }>(
        `SELECT o.over_no, COALESCE(SUM(b.total_runs),0)::text AS runs,
                COUNT(*) FILTER (WHERE b.is_legal)::text AS legal_balls
         FROM innings_overs o LEFT JOIN balls b ON b.over_id=o.id
         WHERE o.innings_id=$1 AND o.status <> 'completed'
         GROUP BY o.id, o.over_no ORDER BY o.over_no LIMIT 1`, [match.innings_id],
      );
      answer = result.rowCount
        ? `Over ${result.rows[0]!.over_no} has ${result.rows[0]!.runs} runs from ${result.rows[0]!.legal_balls} legal balls so far.`
        : 'There is no current over in the stored match data.';
    }
    res.json({ answer });
  }));

  app.post('/api/matches/:id/predictions', requireAuth, requireFan, asyncRoute(async (req, res) => {
    const matchId = String(req.params.id);
    const inputSchema = z.object({
      innings: z.number().int().positive(),
      over: z.number().int().positive().max(20),
      bucket: z.enum(['0-5', '6-10', '11+']),
    });
    const parsed = inputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'innings, over, or bucket is invalid' });
      return;
    }
    const prediction = await inTransaction(async (client) => {
      const matchResult = await client.query<{ current_cycle: number }>(
        'SELECT current_cycle FROM matches WHERE id=$1 FOR UPDATE', [matchId],
      );
      if (!matchResult.rowCount) return { error: 'Match not found', status: 404 as const };
      const cycle = matchResult.rows[0]!.current_cycle;
      const overResult = await client.query<{ id: string; status: string }>(
        `SELECT o.id, o.status
         FROM innings_overs o
         JOIN match_innings i ON i.id=o.innings_id
         WHERE o.match_id=$1 AND i.cycle=$2 AND i.innings_no=$3 AND o.over_no=$4
         FOR UPDATE OF o`,
        [matchId, cycle, parsed.data.innings, parsed.data.over],
      );
      const targetOver = overResult.rows[0];
      if (!targetOver) return { error: 'Over not found for the current match cycle', status: 404 as const };
      if (targetOver.status !== 'scheduled' && targetOver.status !== 'open') {
        return { error: 'Predictions are locked because this over has started', status: 409 as const };
      }
      try {
        const inserted = await client.query<{ id: string; bucket: PredictionBucket; submitted_at: Date }>(
          `INSERT INTO predictions (match_id, innings_id, over_id, user_id, bucket)
           SELECT $1, o.innings_id, o.id, $2, $3::prediction_bucket
           FROM innings_overs o WHERE o.id=$4
           RETURNING id, bucket, submitted_at`,
          [matchId, req.auth!.userId, parsed.data.bucket, targetOver.id],
        );
        return { prediction: inserted.rows[0], cycle, status: 201 as const };
      } catch (error) {
        if (isUniqueViolation(error)) {
          return { error: 'You already predicted this over', status: 409 as const };
        }
        throw error;
      }
    });
    if ('error' in prediction) {
      res.status(prediction.status).json({ error: prediction.error });
      return;
    }
    res.status(201).json({
      prediction: {
        id: prediction.prediction!.id,
        innings: parsed.data.innings,
        over: parsed.data.over,
        cycle: prediction.cycle,
        bucket: prediction.prediction!.bucket,
        submittedAt: prediction.prediction!.submitted_at,
      },
      message: 'Prediction locked in. Points are awarded when the over is complete.',
    });
  }));

  app.get('/api/matches/:id/predictions', requireAuth, requireFan, asyncRoute(async (req, res) => {
    const matchId = String(req.params.id);
    const innings = Number(req.query.innings);
    const over = Number(req.query.over);
    if (!Number.isSafeInteger(innings) || innings < 1 || !Number.isSafeInteger(over) || over < 1 || over > 20) {
      res.status(400).json({ error: 'innings and over must be valid positive integers' });
      return;
    }
    const result = await query<{
      status: string; id: string | null; bucket: PredictionBucket | null;
      points: number | null; submitted_at: Date | null; settled_at: Date | null;
    }>(
      `SELECT o.status, p.id, p.bucket, p.points, p.submitted_at, p.settled_at
       FROM matches m
       JOIN match_innings i ON i.match_id=m.id AND i.cycle=m.current_cycle AND i.innings_no=$2
       JOIN innings_overs o ON o.innings_id=i.id AND o.over_no=$3
       LEFT JOIN predictions p ON p.over_id=o.id AND p.user_id=$4
       WHERE m.id=$1`,
      [matchId, innings, over, req.auth!.userId],
    );
    if (!result.rowCount) {
      res.status(404).json({ error: 'Over not found for the current match cycle' });
      return;
    }
    const row = result.rows[0]!;
    res.json({
      status: row.status,
      prediction: row.id ? {
        id: row.id,
        bucket: row.bucket,
        points: row.points,
        submittedAt: row.submitted_at,
        settledAt: row.settled_at,
      } : null,
    });
  }));

  app.get('/api/matches/:id/leaderboard', asyncRoute(async (req, res) => {
    const matchId = String(req.params.id);
    const match = await query<{ id: string }>('SELECT id FROM matches WHERE id=$1', [matchId]);
    if (!match.rowCount) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const leaderboard = await query<{
      rank: string; id: string; name: string; points: string; settled_predictions: string; exact_hits: string;
    }>(
      `SELECT RANK() OVER (ORDER BY SUM(p.points) DESC) AS rank,
              u.id, u.name, SUM(p.points)::text AS points,
              COUNT(*)::text AS settled_predictions,
              COUNT(*) FILTER (WHERE p.points=10)::text AS exact_hits
       FROM predictions p JOIN users u ON u.id=p.user_id
       WHERE p.match_id=$1 AND p.points IS NOT NULL
       GROUP BY u.id, u.name
       ORDER BY SUM(p.points) DESC, COUNT(*) FILTER (WHERE p.points=10) DESC, lower(u.name) ASC
       LIMIT 100`, [matchId],
    );
    res.json({ leaderboard: leaderboard.rows.map((row) => ({
      rank: Number(row.rank),
      user: { id: row.id, name: row.name },
      points: Number(row.points),
      settledPredictions: Number(row.settled_predictions),
      exactHits: Number(row.exact_hits),
    })) });
  }));

  app.get('/api/matches/:id/chat', asyncRoute(async (req, res) => {
    const matchId = String(req.params.id);
    const requestedLimit = Number(req.query.limit ?? 50);
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
      res.status(400).json({ error: 'limit must be between 1 and 100' });
      return;
    }
    const match = await query<{ id: string }>('SELECT id FROM matches WHERE id=$1', [matchId]);
    if (!match.rowCount) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const result = await query<{ id: string; user_id: string; name: string; text: string; created_at: Date }>(
      `SELECT c.id, c.user_id, u.name, c.text, c.created_at
       FROM chat_messages c JOIN users u ON u.id=c.user_id
       WHERE c.match_id=$1 AND c.moderation_status='approved'
       ORDER BY c.created_at DESC, c.id DESC LIMIT $2`, [matchId, requestedLimit],
    );
    res.json({ messages: result.rows.reverse().map((row) => ({
      type: 'chat', id: row.id, matchId, user: { id: row.user_id, name: row.name },
      text: row.text, createdAt: row.created_at,
    })) });
  }));

  app.post('/api/matches/:id/chat', requireAuth, requireFan, asyncRoute(async (req, res) => {
    const matchId = String(req.params.id);
    const parsed = z.object({ text: z.string().trim().min(1).max(1000) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'text must contain between 1 and 1000 characters' });
      return;
    }
    const match = await query<{ id: string }>('SELECT id FROM matches WHERE id=$1', [matchId]);
    if (!match.rowCount) {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const withinLimit = await reserveChatSlot(req.auth!.userId);
    if (!withinLimit) {
      res.status(429).json({ error: 'Chat is limited to 5 messages every 10 seconds. Please wait before sending again.' });
      return;
    }
    const moderation = await moderateChat(parsed.data.text);
    if (!moderation.allowed) {
      res.status(422).json({ error: 'This message was blocked by chat moderation.' });
      return;
    }
    const message = await inTransaction(async (client) => {
      const userResult = await client.query<{ name: string }>('SELECT name FROM users WHERE id=$1', [req.auth!.userId]);
      if (!userResult.rowCount) throw new AuthError(401, 'Fan account no longer exists');
      const user = { id: req.auth!.userId, name: userResult.rows[0]!.name };
      const inserted = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO chat_messages (match_id, user_id, text, moderation_status)
         VALUES ($1,$2,$3,'approved') RETURNING id, created_at`,
        [matchId, user.id, parsed.data.text],
      );
      const created = inserted.rows[0]!;
      const payload = {
        type: 'chat', id: created.id, matchId, user, text: parsed.data.text,
        createdAt: created.created_at,
      };
      await client.query(
        `INSERT INTO event_outbox (match_id, ball_id, event_type, payload)
         VALUES ($1,NULL,'chat',$2::jsonb)`, [matchId, JSON.stringify(payload)],
      );
      return payload;
    });
    res.status(201).json({ message });
  }));

  app.post('/api/matches/:id/simulate', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
    if (req.params.id !== 'demo') {
      res.status(404).json({ error: 'Match not found' });
      return;
    }
    const ball = await advanceDemoBall();
    res.status(201).json({ type: 'ball', ...ball });
  }));

  const webDirectory = resolve(process.cwd(), 'web-dist');
  if (process.env.NODE_ENV === 'production' && existsSync(webDirectory)) {
    app.use(express.static(webDirectory, { index: false, maxAge: '1h' }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(resolve(webDirectory, 'index.html'), (error) => { if (error) next(error); });
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AuthError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (isUniqueViolation(error)) {
      res.status(409).json({ error: 'Conflict' });
      return;
    }
    console.error('Request failed:', error);
    res.status(500).json({ error: 'Internal server error' });
  });
  return app;
}

function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res, next).catch(next);
  };
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.header('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    res.status(401).json({ error: 'Bearer token required' });
    return;
  }
  try {
    req.auth = verifyToken(token);
    next();
  } catch (error) {
    res.status(error instanceof AuthError ? error.status : 401).json({ error: 'Invalid bearer token' });
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.auth?.role !== 'admin') {
    res.status(403).json({ error: 'Admin role required' });
    return;
  }
  next();
}

function requireFan(req: Request, res: Response, next: NextFunction) {
  if (req.auth?.role !== 'fan') {
    res.status(403).json({ error: 'Fan role required' });
    return;
  }
  next();
}

async function reserveChatSlot(userId: string): Promise<boolean> {
  return inTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [userId]);
    const count = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM chat_rate_events
       WHERE user_id=$1 AND created_at > now() - interval '10 seconds'`, [userId],
    );
    if (Number(count.rows[0]!.count) >= 5) return false;
    await client.query('INSERT INTO chat_rate_events (user_id) VALUES ($1)', [userId]);
    return true;
  });
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}
