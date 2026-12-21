import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { createClient } from 'redis';
import { inTransaction, query } from './db.js';
import { getBallMessagesAfter, mergeBallMessages, type BallMessage } from './feed.js';
import { publishPendingEvents } from './simulator.js';

interface ClientState {
  matchId: string;
  socket: WebSocket;
  lastSeq: number;
  ready: boolean;
  replaying: boolean;
  buffered: BallMessage[];
}

export function attachWebSocketHub(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const clients = new Map<string, Set<ClientState>>();
  const redisUrl = process.env.REDIS_URL;
  const redisChannel = process.env.WS_REDIS_CHANNEL ?? 'krikbuzz:ws:events';
  const redisPublisher = createClient(redisUrl ? { url: redisUrl } : undefined);
  const redisSubscriber = redisPublisher.duplicate();
  let redisReady = false;
  let subscriptionActive = false;
  redisPublisher.on('error', (error) => console.error('Redis publisher error:', error.message));
  redisSubscriber.on('error', (error) => console.error('Redis subscriber error:', error.message));
  redisPublisher.on('reconnecting', () => { redisReady = false; });
  redisPublisher.on('ready', () => {
    if (subscriptionActive && redisSubscriber.isReady) redisReady = true;
  });
  redisSubscriber.on('reconnecting', () => { redisReady = false; });
  redisSubscriber.on('ready', () => {
    if (subscriptionActive) {
      redisReady = redisPublisher.isReady;
      for (const group of clients.values()) {
        for (const state of group) {
          state.ready = false;
          void replayToClient(state);
        }
      }
    }
  });

  void connectRedis();

  async function connectRedis() {
    try {
      await Promise.all([redisPublisher.connect(), redisSubscriber.connect()]);
      await redisSubscriber.subscribe(redisChannel, (message) => {
        let envelope: { matchId?: unknown; payload?: unknown };
        try { envelope = JSON.parse(message) as { matchId?: unknown; payload?: unknown }; } catch { return; }
        if (typeof envelope.matchId === 'string' && envelope.payload !== undefined) {
          publishLocal(envelope.matchId, envelope.payload);
        }
      });
      subscriptionActive = true;
      redisReady = true;
    } catch (error) {
      console.error('Redis WebSocket hub could not connect:', error);
    }
  }

  server.on('upgrade', (request: IncomingMessage, socket: Socket, head) => {
    void handleUpgrade(request, socket, head);
  });

  async function handleUpgrade(request: IncomingMessage, socket: Socket, head: Buffer) {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    const matchId = url.searchParams.get('matchId');
    const sinceText = url.searchParams.get('since') ?? '0';
    if (!matchId || !/^(0|[1-9]\d*)$/.test(sinceText) || !Number.isSafeInteger(Number(sinceText))) {
      rejectUpgrade(socket, 400, 'Invalid matchId or since cursor');
      return;
    }
    try {
      const match = await query<{ id: string }>('SELECT id FROM matches WHERE id=$1', [matchId]);
      if (!match.rowCount) {
        rejectUpgrade(socket, 404, 'Match Not Found');
        return;
      }
    } catch {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      const state: ClientState = {
        matchId,
        socket: ws,
        lastSeq: Number(sinceText),
        ready: false,
        replaying: true,
        buffered: [],
      };
      const group = clients.get(matchId) ?? new Set<ClientState>();
      group.add(state);
      clients.set(matchId, group);
      ws.on('close', () => removeClient(state));
      ws.on('error', () => removeClient(state));
      void replayToClient(state);
    });
  }

  function publishLocal(matchId: string, value: unknown) {
    const commentary = asTypedMessage(value, 'commentary', 'ballId', 'text');
    if (commentary) {
      for (const state of clients.get(matchId) ?? []) {
        if (state.socket.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify(commentary));
      }
      return;
    }
    const chatMessage = asChatMessage(value);
    if (chatMessage) {
      for (const state of clients.get(matchId) ?? []) {
        if (state.socket.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify(chatMessage));
      }
      return;
    }
    const ball = asBallMessage(value);
    if (!ball) return;
    for (const state of clients.get(matchId) ?? []) {
      if (state.socket.readyState !== WebSocket.OPEN || ball.seq <= state.lastSeq) continue;
      if (!state.ready || ball.seq !== state.lastSeq + 1) {
        state.buffered.push(ball);
        if (state.ready) {
          state.ready = false;
          state.replaying = true;
          void replayToClient(state);
        }
        continue;
      }
      sendBall(state, ball);
    }
  }

  async function replayToClient(state: ClientState) {
    if (state.replaying && state.ready) return;
    state.replaying = true;
    try {
      while (state.socket.readyState === WebSocket.OPEN) {
        const replay = await getBallMessagesAfter(state.matchId, state.lastSeq);
        const queued = state.buffered;
        state.buffered = [];
        const ordered = mergeBallMessages(replay, queued, state.lastSeq);
        for (const ball of ordered) {
          if (ball.seq > state.lastSeq) sendBall(state, ball);
        }
        if (state.buffered.length === 0) break;
      }
      if (state.socket.readyState === WebSocket.OPEN) state.ready = true;
    } catch (error) {
      console.error('WebSocket replay failed:', error);
      state.socket.close(1011, 'Replay failed');
      removeClient(state);
    } finally {
      state.replaying = false;
    }
  }

  function sendBall(state: ClientState, ball: BallMessage) {
    if (state.socket.readyState !== WebSocket.OPEN || ball.seq <= state.lastSeq) return;
    state.socket.send(JSON.stringify(ball));
    state.lastSeq = ball.seq;
  }

  function removeClient(state: ClientState) {
    const group = clients.get(state.matchId);
    group?.delete(state);
    if (group?.size === 0) clients.delete(state.matchId);
  }

  let publisherRunning = false;
  const publisherTimer = setInterval(() => {
    if (publisherRunning || !redisReady || !redisPublisher.isReady || !redisSubscriber.isReady) return;
    publisherRunning = true;
    void inTransaction((client) => publishPendingEvents(client, async (matchId, payload) => {
      await redisPublisher.publish(redisChannel, JSON.stringify({ matchId, payload }));
    }))
      .catch((error: unknown) => console.error('Outbox publish failed:', error))
      .finally(() => { publisherRunning = false; });
  }, 100);
  publisherTimer.unref();

  return {
    close: () => {
      clearInterval(publisherTimer);
      redisReady = false;
      for (const group of clients.values()) {
        for (const state of group) state.socket.close(1001, 'Server shutting down');
      }
      wss.close();
      void Promise.allSettled([
        ...(redisPublisher.isOpen ? [redisPublisher.quit()] : []),
        ...(redisSubscriber.isOpen ? [redisSubscriber.quit()] : []),
      ]);
    },
    clientCount: () => [...clients.values()].reduce((sum, group) => sum + group.size, 0),
  };
}

function asBallMessage(value: unknown): BallMessage | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.type !== 'ball' || typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq)) return null;
  return record as BallMessage;
}

function asChatMessage(value: unknown): Record<string, unknown> | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  return record.type === 'chat' && typeof record.id === 'string' && typeof record.text === 'string'
    ? record
    : null;
}

function asTypedMessage(value: unknown, type: string, idField: string, textField: string): Record<string, unknown> | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  return record.type === type && typeof record[idField] === 'string' && typeof record[textField] === 'string'
    ? record
    : null;
}

function rejectUpgrade(socket: Socket, status: number, message: string) {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}
