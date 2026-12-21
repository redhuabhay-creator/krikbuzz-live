import 'dotenv/config';
import { createServer } from 'node:http';
import { createApp } from './app.js';
import { closePool } from './db.js';
import { startSimulator } from './simulator.js';
import { attachWebSocketHub } from './websocket.js';
import { startCommentaryWorker } from './commentary-worker.js';

const app = createApp();
const server = createServer(app);
const wsHub = attachWebSocketHub(server);
const port = Number(process.env.PORT ?? 4000);

server.listen(port, () => {
  console.log(`Krikbuzz API listening on port ${port}`);
});

const stopSimulator = process.env.SIMULATOR_ENABLED === 'false' ? () => undefined : startSimulator();
const stopCommentaryWorker = startCommentaryWorker();
async function shutdown(signal: string) {
  console.log(`Received ${signal}; shutting down`);
  stopSimulator();
  stopCommentaryWorker();
  wsHub.close();
  server.close(async () => {
    await closePool();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
