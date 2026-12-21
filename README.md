# Krikbuzz Live

A real-time, mobile-first AI-powered live cricket match centre.

## Quick start

1. Copy environment variables and set a long random `JWT_SECRET` in `.env`:
   ```bash
   cp .env.example .env
   ```
2. Start PostgreSQL 16 and Redis 7. PostgreSQL applies the migration and seed on first boot:
   ```bash
   docker compose up -d
   ```
3. Install dependencies and start the API:
   ```bash
   npm install
   npm run dev
   ```
4. In a second terminal, start the web client:
   ```bash
   npm run dev:web
   ```

Open `http://localhost:5173` for the match centre. The API listens on `http://localhost:4000` by default; Vite proxies API and WebSocket requests. The simulator writes a demo delivery every 2.5 seconds (configurable with `SIMULATOR_INTERVAL_MS`) and preserves the demo match sequence across cycles.

There are no committed demo account credentials. Sign up a fan account in the UI. For a local admin, promote a controlled account using the SQL statement in [DEPLOYMENT.md](DEPLOYMENT.md).

## Implemented foundation

- `GET /api/health` returns `{ "status": "ok" }`.
- `POST /api/auth/signup` creates a fan account and returns a bearer token and public user.
- `POST /api/auth/login` verifies credentials and returns a bearer token and public user.
- `GET /api/matches` returns matches with a score derived from persisted balls.
- `GET /api/matches/:id/balls?since=<seq>` returns persisted balls after the cursor in ascending sequence order.
- `GET /ws?matchId=<id>&since=<seq>` replays missed ball events from PostgreSQL, then streams live events through Redis pub/sub.
- The responsive web match centre displays the live score, overs, run rate, recent deliveries, current over, sequence cursor, and connection/replay state.
- Fans can sign in or create an account in the match centre, predict the next unstarted over’s runs bucket, and view the leaderboard.
- `POST /api/matches/:id/predictions` accepts `{innings,over,bucket}` for an authenticated fan and rejects locked/duplicate predictions.
- `GET /api/matches/:id/predictions?innings=<n>&over=<n>` returns the signed-in fan’s prediction for that over.
- `GET /api/matches/:id/leaderboard` returns settled prediction scores; prediction points are awarded transactionally when the over completes.
- `GET /api/matches/:id/chat?limit=<n>` returns recent approved messages.
- `POST /api/matches/:id/chat` accepts authenticated fan text, applies a rolling five-per-ten-second limit, moderates before saving/broadcasting, and returns HTTP 422 for blocked content.
- Approved chat is persisted and sent to connected match WebSockets through the outbox.
- `POST /api/matches/demo/simulate` is admin-only and advances one simulator delivery.
- The background demo simulator persists each ball, a commentary work row, and a transactional outbox event.
- An asynchronous commentary worker claims pending jobs with `FOR UPDATE SKIP LOCKED`, generates a one-line delivery-only comment, stores provider/model/status, then publishes commentary through the outbox. A deterministic local fallback keeps the live path moving when no model key is configured.
- `POST /api/matches/:id/ask` accepts `{question}` and answers supported live innings questions from PostgreSQL. The optional LLM only classifies the question into an allowlisted intent; all figures and names are queried from stored match data. Unsupported questions receive a clear data-limit response.
- WebSocket replay buffers live events while reading history, then orders and deduplicates by `seq` before switching to live delivery.
- Simulator, prediction scoring, and replay/live merge unit tests are in `test/simulator.test.ts`.

Every API instance polls the transactional outbox using row locks. The instance that claims an event publishes it to the `krikbuzz:ws:events` Redis channel; all instances subscribe and fan it out to their local sockets. PostgreSQL remains the replay source. If a subscriber reconnects, connected clients replay from their last ball sequence to fill any gap. Outbox delivery is at least once across a process crash between publish and commit; ball sequences and the UI deduplicate replayed balls. Chat moderation and commentary/question classification call the configured Groq or Gemini model when an API key is present; if a provider is unavailable or unconfigured, local fallbacks keep the app usable. Commentary uses only current delivery fields; Ask the match never asks a model to supply match facts.

## Verify

```bash
npm run build
npm test
npm audit
```

`npm run build` compiles both the API and web client; `npm test` runs the unit suite. Local integration was verified with PostgreSQL 16 and Redis 7: the simulator persisted balls with unique increasing sequences, HTTP replay returned ordered balls after a cursor, and WebSocket replay/live delivery was contiguous. Signup/login succeeded, duplicate predictions returned 409, prediction settlement appeared on the leaderboard, and fan access to the admin simulation endpoint returned 403. Chat checks confirmed blocked messages return 422 and are not stored, five allowed messages return 201, the sixth returns 429, and an approved message arrives over WebSocket. Temporary integration accounts and chat were removed.

### Two-instance WebSocket load check

With PostgreSQL and Redis running, start two API processes in separate terminals (same database and Redis URL):

```bash
PORT=4000 SIMULATOR_ENABLED=true npm run start
PORT=4001 SIMULATOR_ENABLED=false npm run start
```

Keep the demo simulator enabled on exactly one process. Run 50 clients split between both instances:

```bash
npm run test:realtime
```

The script records one common ball sequence received by every client and reports the receipt-time spread. It passes when all clients receive that event and the measured spread is below one second. Override `API_URLS`, `LOAD_CLIENTS`, and `LOAD_MATCH_ID` to change the target. This local test measures WebSocket fan-out and replay behavior; it does not represent a 100,000-connection capacity benchmark.

In a multi-instance deployment, enable the simulator on only one API process (`SIMULATOR_ENABLED=true`) and set `SIMULATOR_ENABLED=false` on the other replicas so they do not advance the demo match more quickly than intended. Each instance still runs the outbox publisher and Redis subscriber.

## Production deployment status

| Area | Status |
| --- | --- |
| Local features and two-instance Redis fan-out | Implemented and locally verified (50 clients) |
| Production Docker image, Caddy TLS proxy, persistent Postgres/Redis volumes | Built and container-smoke-tested locally; public host deployment pending |
| Public URL and incognito production smoke test | Pending host, DNS, and deployment |
| 100,000-fan capacity test | Not run; local 50-client test is not a capacity claim |

See [DEPLOYMENT.md](DEPLOYMENT.md) for host setup, secrets, smoke tests, backup instructions, and scaling limits. See [ARCHITECTURE.md](ARCHITECTURE.md) for system flow, schema relationships, and trade-offs.

Latest local verification: production Docker image built, production Compose config validated, container-served home page and `/api/health` returned successfully, 18 unit tests passed, and 50 WebSocket clients across two API instances passed fan-out and reconnect replay (1.3 ms observed receipt spread). `npm audit` reports 0 vulnerabilities. GitHub Actions now runs install, build, tests, and audit on pushes and pull requests.

## Project layout

```text
krikbuzz-live/
├── database/
│   ├── migrations/001_init.sql
│   ├── migrations/002_commentary_processing.sql
│   └── seed.sql
├── src/
│   ├── ai.ts                     # Commentary and grounded question intent classification
│   ├── app.ts                    # Express routes and auth middleware
│   ├── auth.ts                   # Signup, login, bearer tokens
│   ├── commentary-worker.ts      # Asynchronous delivery commentary
│   ├── db.ts                     # PostgreSQL pool and transaction helper
│   ├── feed.ts                   # Sequenced ball replay query and merge
│   ├── index.ts                  # API entry point and simulator lifecycle
│   ├── moderation.ts             # Groq/Gemini moderation with local fallback
│   ├── simulator.ts              # Transactional demo ball simulator
│   └── websocket.ts              # Replay, live fan-out, and outbox publisher
├── web/
│   ├── index.html
│   └── src/                       # React match-centre UI and responsive styles
├── vite.config.ts
├── test/                         # Simulator, scoring, replay, and moderation unit tests
├── docker-compose.yml
├── docker-compose.prod.yml
├── Dockerfile
├── Caddyfile
├── ARCHITECTURE.md
├── DEPLOYMENT.md
├── .env.example
└── package.json
```
