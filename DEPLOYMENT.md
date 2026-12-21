# Deployment and live-link checklist

## Included deployment target

`docker-compose.prod.yml` runs the web app/API, PostgreSQL 16, Redis 7, and Caddy on one Linux Docker host. Caddy serves the React build through the API container, terminates HTTPS, and proxies WebSocket upgrades. PostgreSQL and Redis are reachable only on the private Compose network. Their data and Caddy certificates live in named volumes.

This setup needs a Linux host with Docker Compose, a domain whose DNS points to that host, and inbound TCP ports 80 and 443. Add UDP 443 for HTTP/3 if the host firewall supports it. The domain must be publicly resolvable for Caddy to obtain a TLS certificate.

The complete dependency tree was checked with `npm audit` and reported no vulnerabilities. The production image still omits development dependencies. Do not expose the Vite development server publicly.

## Deploy

1. Copy the repository to the host and point the domain's A record at its public IP. Add an AAAA record only if IPv6 is configured end to end.
2. Copy `.env.production.example` to `.env.production`. Set `PUBLIC_DOMAIN`. Generate separate secrets on the host:

   ```bash
   openssl rand -hex 32
   openssl rand -hex 32
   ```

   Use one output for `POSTGRES_PASSWORD` and the other for `JWT_SECRET`. Keep the generated values private. Hex is used for the database password so it can safely appear in the database connection URL.

3. Add an AI provider key to the host-only `.env.production` if AI-generated commentary, intent classification, and model-based chat moderation are wanted. Leave keys empty to use local fallback behavior.
4. Start the stack:

   ```bash
   docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
   docker compose --env-file .env.production -f docker-compose.prod.yml ps
   ```

5. Check app and proxy logs if health is not `healthy`:

   ```bash
   docker compose --env-file .env.production -f docker-compose.prod.yml logs --tail=100 app caddy
   ```

6. Verify `https://<PUBLIC_DOMAIN>/api/health` returns `{"status":"ok"}` and open `https://<PUBLIC_DOMAIN>` in a private/incognito browser window.

The database migration and demo match seed run automatically on the **first** initialization of the production PostgreSQL volume. For an existing volume, apply each newly added SQL migration explicitly before upgrading the app. For example:

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T postgres \
  psql -U krikbuzz -d krikbuzz -v ON_ERROR_STOP=1 \
  -f /docker-entrypoint-initdb.d/002_commentary_processing.sql
```

If you change the PostgreSQL user or database name from the defaults, update the command accordingly.

## First admin and test accounts

There are no committed demo passwords and the SQL seed does not create user accounts. Create a fan through the public signup form. To make a controlled operator account an admin, connect to PostgreSQL and promote that account by its email:

```sql
UPDATE users SET role = 'admin' WHERE email = 'operator@example.com';
```

Use a unique strong password for the account. Keep it outside the repository. For an incognito demo, sign up a separate fan account and use the promoted operator only to verify the admin-only simulation endpoint.

## Incognito verification

- Home page loads over HTTPS with no console/network errors.
- Health endpoint returns `status: ok`.
- Fan can sign up, sign out, and log in.
- Score, legal-ball overs, run rate, ball feed, and commentary update as the demo runs.
- Disconnect/reconnect catches up from the last sequence without a gap or duplicate ball.
- Fan chat accepts normal text, blocks abusive text, and enforces five messages per ten seconds.
- A fan can submit one prediction before an over starts; it locks when play begins and scores on completion.
- Ask the match answers current score, run rate, top scorer, over count, current over, and last wicket from stored data; unsupported questions receive a refusal.
- Admin simulation is denied to a fan and available to an admin.
- Repeat from a second private browser session to check independent fan behavior.

Record the public URL, test date, browser, and pass/fail result in the README feature status after the host is provisioned.

## Backup and restore

Back up PostgreSQL regularly and copy the backup outside the host. The Docker volume is persistent but is not a backup.

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T postgres \
  pg_dump -U krikbuzz -d krikbuzz > krikbuzz-$(date +%F).sql
```

Restore into a stopped or clean database using the matching credentials:

```bash
cat krikbuzz-backup.sql | docker compose --env-file .env.production \
  -f docker-compose.prod.yml exec -T postgres psql -U krikbuzz -d krikbuzz
```

Protect backups as production data. They contain account hashes, fan messages, predictions, and match history.

## Scaling and limits

The included Compose file is a single-host demo deployment. The two-instance local Redis test is available with `npm run test:realtime`; it is not a capacity test for 100,000 fans. At higher load, deploy API replicas behind a load balancer, set `SIMULATOR_ENABLED=true` on exactly one process and `false` on the others, monitor open sockets and per-instance memory/event-loop delay, and capacity-test PostgreSQL connection pooling, Redis pub/sub, bandwidth, and replay bursts. Move PostgreSQL and Redis to managed, backed-up services before treating the deployment as highly available.
