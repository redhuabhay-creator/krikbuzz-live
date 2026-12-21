import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';

const apiUrls = (process.env.API_URLS ?? 'http://127.0.0.1:4000,http://127.0.0.1:4001')
  .split(',').map((url) => url.trim()).filter(Boolean);
const clientCount = Number(process.env.LOAD_CLIENTS ?? 50);
const matchId = process.env.LOAD_MATCH_ID ?? 'demo';

if (apiUrls.length < 2) throw new Error('API_URLS must contain at least two API origins');
if (!Number.isInteger(clientCount) || clientCount < 2) throw new Error('LOAD_CLIENTS must be at least 2');

const matchResponse = await fetch(new URL('/api/matches', apiUrls[0]));
if (!matchResponse.ok) throw new Error(`Could not load matches (${matchResponse.status})`);
const matchPayload = await matchResponse.json();
const match = matchPayload.matches?.find((item) => item.id === matchId);
if (!match) throw new Error(`Match ${matchId} was not found`);
const since = match.lastSeq;

const clients = [];
const messages = new Map();
const openPromises = [];
for (let index = 0; index < clientCount; index += 1) {
  const origin = apiUrls[index % apiUrls.length];
  const wsOrigin = origin.replace(/^http/, 'ws');
  const socket = new WebSocket(`${wsOrigin}/ws?matchId=${encodeURIComponent(matchId)}&since=${since}`);
  clients.push(socket);
  openPromises.push(new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Client ${index} connection timed out`)), 8000);
    socket.once('open', () => { clearTimeout(timeout); resolve(); });
    socket.once('error', (error) => { clearTimeout(timeout); reject(error); });
  }));
  socket.on('message', (raw) => {
    let event;
    try { event = JSON.parse(String(raw)); } catch { return; }
    if (event.type !== 'ball' || event.seq <= since) return;
    let received = messages.get(event.seq);
    if (!received) {
      received = new Map();
      messages.set(event.seq, received);
    }
    if (!received.has(index)) received.set(index, performance.now());
  });
}

try {
  await Promise.all(openPromises);
  const deadline = performance.now() + 12_000;
  let targetSeq;
  while (performance.now() < deadline) {
    const candidates = [...messages.entries()].sort(([a], [b]) => a - b);
    const complete = candidates.find(([, delivered]) => delivered.size === clientCount);
    if (complete) { targetSeq = complete[0]; break; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (targetSeq === undefined) {
    const detail = [...messages.entries()].map(([seq, delivered]) => `${seq}:${delivered.size}/${clientCount}`).join(', ');
    throw new Error(`No ball reached every client within 12s. Observed ${detail || 'no balls'}`);
  }
  const times = [...messages.get(targetSeq).values()];
  const spreadMs = Math.max(...times) - Math.min(...times);
  const replaySocket = new WebSocket(`${apiUrls[1].replace(/^http/, 'ws')}/ws?matchId=${encodeURIComponent(matchId)}&since=${targetSeq - 1}`);
  const replayed = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { replaySocket.close(); reject(new Error(`Replay did not return seq ${targetSeq} within 5s`)); }, 5000);
    replaySocket.on('message', (raw) => {
      try {
        const event = JSON.parse(String(raw));
        if (event.type === 'ball' && event.seq === targetSeq) {
          clearTimeout(timeout); replaySocket.close(); resolve(true);
        }
      } catch { /* Ignore non-JSON messages. */ }
    });
    replaySocket.once('error', (error) => { clearTimeout(timeout); reject(error); });
  });
  const result = { clients: clientCount, instances: apiUrls.length, matchId, seq: targetSeq, fanoutSpreadMs: Number(spreadMs.toFixed(1)), reconnectReplay: replayed, pass: spreadMs < 1000 && replayed };
  console.log(JSON.stringify(result, null, 2));
  if (!result.pass) process.exitCode = 1;
} finally {
  for (const socket of clients) socket.close();
}
