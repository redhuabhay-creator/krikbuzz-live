# Krikbuzz Live architecture

## Runtime flow

```mermaid
flowchart LR
  Fan[Mobile or desktop fan] -->|HTTPS + WebSocket| Edge[Caddy TLS proxy]
  Edge --> API1[API instance A]
  Edge --> API2[API instance B]
  API1 --> PG[(PostgreSQL)]
  API2 --> PG
  API1 --> Redis[(Redis pub/sub)]
  API2 --> Redis
  Sim[Single demo simulator] --> PG
  Worker[Commentary workers] --> PG
  Worker --> LLM[Groq or Gemini optional]
  PG -->|transactional outbox| API1
  PG -->|transactional outbox| API2
  Redis --> API1
  Redis --> API2
```

For the included single-host deployment, one `app` container serves the React build, API, WebSocket hub, simulator, and commentary worker. The topology above shows the fan-out path when more API instances are run behind a load balancer. The simulator must be enabled on one instance only. Every API instance can poll the outbox; PostgreSQL row locks ensure one publisher claims a given pending row at a time.

## Event delivery and reconnect

1. The simulator writes a delivery, increments the match sequence, creates commentary work, and inserts an outbox event in one PostgreSQL transaction.
2. An API instance claims pending outbox rows with `FOR UPDATE SKIP LOCKED`, publishes the event to Redis, and marks the outbox row published.
3. Every API instance receives the Redis message and sends it to its local match sockets.
4. On connect or subscriber recovery, the hub queries PostgreSQL for balls after the client's last sequence, merges buffered live balls, and sends them in order before returning to live mode.

Redis pub/sub is transient, so PostgreSQL is the durable replay log. The outbox hand-off is at least once: a crash after Redis publish but before database commit can publish an event twice. Ball sequences and client-side message IDs make re-delivery safe. Commentary and chat are persisted before their events are emitted. Redis currently carries fan-out, not durable data.

## Data model

```mermaid
erDiagram
  MATCHES ||--o{ MATCH_INNINGS : contains
  MATCH_INNINGS ||--o{ INNINGS_OVERS : contains
  INNINGS_OVERS ||--o{ BALLS : contains
  BALLS ||--o| BALL_COMMENTARIES : has
  MATCHES ||--o{ EVENT_OUTBOX : emits
  USERS ||--o{ PREDICTIONS : places
  INNINGS_OVERS ||--o{ PREDICTIONS : targets
  USERS ||--o{ CHAT_MESSAGES : writes
  MATCHES ||--o{ CHAT_MESSAGES : contains
```

- `matches` holds the persistent match ID, globally increasing `last_ball_seq`, current cycle and current innings.
- `match_innings` and `innings_overs` scope score data to a cycle and innings. Overs are 1-indexed.
- `balls` is the canonical delivery ledger. `seq` is globally increasing within a match; `legal_ball_no` is null for wides/no-balls, so score overs count legal deliveries only.
- `ball_commentaries` tracks asynchronous status and provider metadata per ball and language.
- `event_outbox` couples committed database changes to cross-instance broadcasts.
- `predictions` has a unique user/over constraint and stores settlement points.
- `chat_messages` stores approved fan messages; `chat_rate_events` enforces the rolling user limit.

## Trade-offs and limits

- PostgreSQL provides the authoritative score and replay history. Redis pub/sub gives low-latency cross-instance delivery without making Redis the source of truth.
- The outbox poller batches up to 100 rows and serializes publication within an instance. The local 50-client test validates correctness and observed latency on one machine; it is not a 100,000-connection capacity result.
- Each Node process keeps its own socket map and sends a message once per local connection. At high fan counts, memory, file descriptors, bandwidth, and event-loop time become the first likely limits. Use more API replicas, connection-aware load balancing, kernel/socket tuning, Redis capacity tests, and per-instance fan-out metrics before claiming a target capacity.
- Redis pub/sub has no replay. A short subscriber interruption is repaired by querying PostgreSQL using each socket's last ball sequence. For very large recovery storms, replay queries can load PostgreSQL; rate limits and reconnect jitter would be needed.
- AI work runs after the ball transaction. It cannot delay score delivery. Ask the match lets a model classify intent only; application queries provide all names and numbers. Local deterministic fallbacks operate without an API key.
- The included production compose file targets a single Linux host and persistent Docker volumes. It is a practical demo deployment, not a managed high-availability database or multi-region design.
