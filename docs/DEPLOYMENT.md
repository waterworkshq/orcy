# Deployment Guide

This guide covers deploying Orcy to production environments.

---

## Architecture Overview

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐
│  Nginx/Caddy│────▶│  Kanban API  │────▶│  Drizzle ORM │
│  (TLS/Proxy)│     │  (Fastify)   │     │ better-sqlite3│
└──────┬──────┘     └──────┬───────┘     │  orcy.db)  │
       │                   │             └──────────────┘
       │
┌──────▼──────┐
│  React SPA  │
│  (Static)   │
└─────────────┘
```

---

## Prerequisites

- Node.js 24 (LTS) from 24.24.0 or 26 (Current) from 26.15.0 (see [CONTRIBUTING.md](../CONTRIBUTING.md#supported-nodejs-versions))
- pnpm (pinned by `packageManager`, activated via Corepack). If Corepack is not installed (Node.js 26 does not bundle it), run `npm install -g corepack@0.34.2` before `corepack enable`.
- A domain name with DNS configured (for production)
- TLS certificates (Let's Encrypt recommended, for production)

### API Server

```bash
# Install dependencies
pnpm install --frozen-lockfile

# Build
pnpm build:api

# Start the API server
NODE_ENV=production PORT=3000 HOST=0.0.0.0 node packages/api/dist/index.js
```

### Process Management

Use PM2 or systemd to manage the API process:

**PM2:**

```bash
npm install -g pm2
pm2 start packages/api/dist/index.js --name orcy-api
pm2 save
pm2 startup
```

**systemd** (`/etc/systemd/system/orcy-api.service`):

```ini
[Unit]
Description=Orcy API
After=network.target

[Service]
Type=simple
User=orcy
WorkingDirectory=/opt/orcy
ExecStart=/usr/bin/node packages/api/dist/index.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=HOST=0.0.0.0
EnvironmentFile=/opt/orcy/.env

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable orcy-api
sudo systemctl start orcy-api
```

---

## TLS / HTTPS Setup

### Nginx Reverse Proxy

```nginx
server {
    listen 443 ssl http2;
    server_name orcy.example.com;

    ssl_certificate /etc/letsencrypt/live/orcy.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/orcy.example.com/privkey.pem;

    # React SPA
    location / {
        root /opt/orcy/packages/ui/dist;
        try_files $uri $uri/ /index.html;
    }

    # API proxy
    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Health check proxy (liveness /health, readiness /ready)
    location /health {
        proxy_pass http://127.0.0.1:3000;
    }

    location /ready {
        proxy_pass http://127.0.0.1:3000;
    }

    # SSE proxy (requires no buffering)
    location /sse/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Connection '';
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
        chunked_transfer_encoding off;
    }
}

server {
    listen 80;
    server_name orcy.example.com;
    return 301 https://$server_name$request_uri;
}
```

### Caddy (simpler alternative)

```
orcy.example.com {
    root * /opt/orcy/packages/ui/dist
    try_files {path} /index.html
    file_server

    reverse_proxy /api/* localhost:3000
    reverse_proxy /health localhost:3000
    reverse_proxy /ready localhost:3000

    reverse_proxy /sse/* localhost:3000 {
        flush_interval -1
        transport http {
            read_timeout 86400s
        }
    }
}
```

---

## Database

The app uses **Drizzle ORM with better-sqlite3** for production. Tests use `sql.js` (SQLite via WASM). Data is stored in one SQLite file: `~/.orcy/orcy.db`, or the path set in `DB_PATH`. No external database server needed.

---

## Backup and Recovery

The database runs in **WAL mode** (`PRAGMA journal_mode = WAL` in `packages/api/src/db/index.ts:283`). Committed transactions may still live in the WAL file beside the database (`~/.orcy/orcy.db-wal` by default) and are merged into the main database only at checkpoint time — so a plain `cp ~/.orcy/orcy.db` of a running API can produce a **torn or stale snapshot** that misses committed writes.

The commands below name the installed default, `~/.orcy/orcy.db`. If you set `DB_PATH`, pass that path instead.

A consistent backup uses one of:

1. **SQLite-consistent backup (works while the database is live).** The SQLite CLI's online backup writes a point-in-time-consistent single file even with connections open. This requires the `sqlite3` CLI on the host — a host-side tool that is **not** an Orcy dependency (Orcy uses better-sqlite3 in-process); no shipped script installs or checks for it:

   ```bash
   sqlite3 ~/.orcy/orcy.db ".backup 'orcy.db.backup-$(date +%Y%m%d)'"
   ```

   (`VACUUM INTO '…'` is equivalent on SQLite ≥ 3.27; neither command is wired into any shipped Orcy script.)

2. **Truly offline copy.** Stop **every** process that uses this database — the API, the daemon, and any other client, however they are named and managed on this host — and **wait for them to exit** (verify nothing still holds the file open, e.g. `lsof ~/.orcy/orcy.db` returns nothing). Only then copy the WAL-aware database set, and restart afterward:

   ```bash
   # NOT a runnable recipe: every Orcy process using the database must already be
   # stopped AND fully exited before these copies run. Stopping one service
   # (e.g. `systemctl stop orcy-api`) is NOT enough — daemons and other
   # clients can keep the database open and commit to the WAL after the copy starts.
   backup="orcy.db.backup-$(date +%Y%m%d)"
   cp ~/.orcy/orcy.db "$backup"
   [ -f ~/.orcy/orcy.db-wal ] && cp ~/.orcy/orcy.db-wal "${backup}-wal"
   [ -f ~/.orcy/orcy.db-shm ] && cp ~/.orcy/orcy.db-shm "${backup}-shm"
   ```

   If you copy only the main database file, ensure a completed checkpoint or a clean close first — a `cp ~/.orcy/orcy.db` taken while any connection is open can be torn or miss committed WAL writes.

**Do not** checkpoint-then-copy while the API runs and treat the result as a backup: a `wal_checkpoint(TRUNCATE)` merges the WAL into the main file at checkpoint time, but commits landing between the checkpoint and the end of the copy go to a fresh WAL and can be missing from — or tear across — the copied files. The snapshot is neither point-in-time nor guaranteed consistent. Use one of the consistent methods above; a bare file copy of a live WAL database is equally unsafe.

---

## Upgrading

### Pre-Upgrade Stored Data Audit (Zod 4)

Request validation on Zod 4 enforces RFC 4122 / 9562 versioned UUIDs (plus nil/max UUID) and ISO 8601 timestamps with explicit seconds (and colons in numeric timezone offsets). Before upgrading an existing instance, operators can run the read-only stored-data audit script to check whether persisted text columns contain legacy identifiers or timestamps that Zod 4 would reject:

```bash
node scripts/audit-zod4-stored-data.mjs /path/to/orcy.db
# Or machine-readable JSON counts:
node scripts/audit-zod4-stored-data.mjs /path/to/orcy.db --json
```

The script requires Node.js 24+ (`node:sqlite`), opens the source database read-only, takes a point-in-time consistent temporary snapshot via SQLite's online backup API (usable on a live WAL-mode instance without writing to the database file; opening any SQLite file may still refresh its `-shm` sidecar), classifies text columns in memory, prints **counts only** (never printing stored values, row IDs, or identifiers), and removes the temporary snapshot before exiting.

- **Stored `remote_grants.expires_at` values without seconds** (UTC `YYYY-MM-DDTHH:MMZ`): tolerated on read by `evaluateGrantTime` so existing live grants do not lose authority across the upgrade. New grant provisioning requests still require seconds.
- **Any other non-zero count**: inspect and migrate or clean the affected records (or update API clients that echo legacy synthetic UUIDs or seconds-less timestamps) before cutting over.

---

## Monitoring

### Health Endpoints

```bash
# Kanban API — liveness
curl http://localhost:3000/health
# Readiness: 503 while the API is recovery-only (deferred enforcement migration)
curl http://localhost:3000/ready
```

Load-balancer and reverse-proxy health checks should target `/ready`: a recovery-only instance answers `/health` with `200` but refuses every other route.

### Logging

The API uses pino-pretty for all logging (human-readable format). `NODE_ENV=production` does not switch to JSON logging — the pino-pretty transport is hardcoded in `packages/api/src/index.ts`.

To enable JSON logging, modify the logger configuration in `src/index.ts` to remove the `transport` block.

### Key Metrics to Monitor

| Metric | Source | Alert Threshold |
|--------|--------|----------------|
| API response time | API logs / pino | > 500ms p99 |
| Error rate | API logs | > 1% of requests |
| Stale tasks released | API logs | Spike indicates agent issues |

---

## Scaling Considerations

### Vertical Scaling

- **API**: Increase Node.js memory with `--max-old-space-size`

### Horizontal Scaling

**Known limitation — single control plane.** A multi-instance deployment is not established end-to-end: the operational recommendation is a single API process per database (the daemon may also connect; SQLite allows multiple writers but Orcy's coordination is process-local), and each API process starts its own background loops and holds process-local SSE state. Running multiple API instances against one shared database is not a supported topology today — the per-process loops and SSE fan-out below would require explicit coordination that Orcy does not ship. Scale vertically (larger instance, `--max-old-space-size`) in the meantime.

Some background operations are individually fenced against multi-process contention — examples:

| Worker | Safety mechanism | Status |
|--------|------------------|--------|
| Creation-dispatch worker (`startCreationDispatchWorker`, booted in `packages/api/src/index.ts:52`) | Unique-per-process worker ID + lease-fenced CAS per attempt (`creationDispatchWorker.ts:32-36`) | Fenced for its operation |
| Occurrence lease-recovery worker (`startOccurrenceLeaseRecoveryWorker`, booted in `packages/api/src/index.ts:51`) | Fenced lease reclaim + reclaim-count circuit breaker (`scheduledOccurrenceRecovery.ts`) | Fenced for its operation |
| Scheduled-occurrence reservation (`reserveScheduledOccurrence`, `packages/api/src/repositories/scheduledOccurrenceReservation.ts:611`) | Manual `BEGIN IMMEDIATE` transaction; concurrent reservations serialize to a typed `already_exists`/`lost_race` outcome (`scheduledOccurrenceReservation.ts:566-600`) | Fenced for its operation |

This is a list of examples, not an exhaustive census: absence from the table is not proof that a worker is unfenced, and presence is not a guarantee against every contention outcome (e.g. `SQLITE_BUSY` beyond the busy timeout).

Other process-local coordination considerations:

- **All other background schedulers** (`startAllSchedulers`, `packages/api/src/services/scheduler.ts:79-260` — stale-task release, overdue checks, anomaly scans, prioritization, digest generation, notification digests, automation scans, sprint auto-complete, etc.) are plain per-process `setInterval` loops, so under multiple instances each loop runs once per process. Individual work inside these loops may still carry durable dedup or fencing — do not assume duplicated work, and do not assume exactly-once work, without proving each worker's lease/idempotency behavior.
- **SSE fan-out is in-process.** Connections live in the API process's memory (`packages/api/src/routes/sse.ts`), and event broadcasting walks that in-process registry. Sticky sessions or routing `/sse/*` to a single instance would only **fragment events across instances** — it does not coordinate schedulers or provide cross-instance fan-out.

### Rate Limiting

The API ships a **custom in-process rate-limit middleware** (`packages/api/src/middleware/rateLimit.ts`), not `@fastify/rate-limit`. There is no single global `max` to adjust, and the hook is installed on selected route groups (`packages/api/src/httpApp.ts`) — not a blanket guarantee on every route. Limits are per principal class over a sliding 60-second window:

| Principal class | Key | Default limit | Override |
|-----------------|-----|---------------|----------|
| Agent | Verified agent ID | 60 requests/min | Per-agent DB column `rateLimitPerMinute` |
| Human | Verified Bearer session | 500 requests/min | — |
| Standalone daemon | Verified daemon ID | 60 requests/min | — |
| Pending manual invite | Verified, unexpired invite ID | 60 requests/min | — |
| Presented credential without a verified quota identity | Client address, in the unusable-credential pool | 60 requests/min | — |
| No credential presented | Client address, in the credential-less pool used by login | 60 requests/min | — |

The local API prefixes `/api/v1` and `/api` share these budgets. Verified agent keys and Bearer sessions each get a separate 60-request realtime window for SSE and presence. See [Security posture and rate limiting](./SECURITY.md#rate-limiting) for credential selection and hook order.

The limiter uses Fastify's `request.ip` for both address pools. Native IPv6 clients in one `/64` share each pool. IPv4-mapped IPv6 addresses use the corresponding individual IPv4 address. Orcy's production assembly leaves `trustProxy` at its default of `false`, so the socket peer is authoritative and `X-Forwarded-For` is ignored. Clients using the same proxy peer IP share each address pool. If the Fastify assembly explicitly configures `trustProxy`, the limiter uses the client address Fastify resolves through that trusted chain. Trust only known proxy peers and have the ingress sanitize forwarding headers. See the [Fastify request reference](https://fastify.dev/docs/latest/Reference/Request/#ip).

Storage is an in-memory `Map` — **process-local**: counters are not shared across processes or restarts. Responses that reach the limiter carry `X-RateLimit-Limit` and `X-RateLimit-Remaining`; a 429 additionally adds `Retry-After` (no `X-RateLimit-Reset` header is sent).

---

## Security Posture

The server classifies its environment as either **local-dev** or **remote** at startup (see [SECURITY.md](./SECURITY.md) for full details). Remote posture enforces stricter defaults and crashes if critical secrets are missing.

| Posture | Trigger | Key Behavior |
|---------|---------|--------------|
| **local-dev** | `HOST=127.0.0.1` and `NODE_ENV !== 'production'` | Open agent registration, relaxed integration checks |
| **remote** | `NODE_ENV=production` or non-localhost `HOST` | Requires `JWT_SECRET` and `ORCY_REGISTRATION_TOKEN`, fail-closed integrations |

### Required Secrets (Remote Posture)

The server will **refuse to start** in remote posture without these:

| Variable | Purpose |
|----------|---------|
| `JWT_SECRET` | HS256 signing key for JWTs. Must not be a known weak value (e.g., `changeme`, `dev-secret-change-in-production`). Minimum 32 characters recommended. |
| `ORCY_REGISTRATION_TOKEN` | Token required for agent registration via `POST /api/agents`. Agents must send this in the `X-Registration-Token` header. |

### Optional Dev Overrides

| Variable | Purpose |
|----------|---------|
| `ORCY_DEV_ALLOW_OPEN_REGISTRATION=true` | Allow agent registration without token in remote posture. Use only in development/staging. |
| `ORCY_SSRF_ALLOWLIST` | Comma-separated internal hostnames allowed for outbound webhook delivery despite SSRF protections. |

### Inbound Integration Secrets

These are configured per-board via the API (not environment variables):

| Setting | Routes Affected |
|---------|----------------|
| `githubSecret` / `gitlabToken` (HMAC) | CI/CD and code review webhook verification |
| `slackSigningSecret` | Slack slash command verification |
| `discordPublicKey` | Discord interaction verification |

The non-secret fields on each board are persisted via `PATCH /habitats/:habitatId`
using the corresponding Zod subset (`codeReviewSettingsSchema` exposes
`taskPattern` and `autoApproveOnMerge`; `ciCdSettingsSchema` exposes
`taskPattern` only). HMAC secrets are write-only: `PUT /habitats/:habitatId/webhook-secrets`
takes a `provider` (`code_review` or `ci_cd`) plus optional `githubSecret` /
`gitlabSecret` (omit = no change, string = set, `null` = clear) and merges them
into the existing settings JSON. The response carries `hasGithubSecret` /
`hasGitlabSecret` presence booleans only — the raw secret never leaves the
handler.

In remote posture, unsigned inbound requests are **rejected** when secrets are configured but no signature matches.

---

## Production Checklist

- [ ] Configure TLS via Nginx/Caddy
- [ ] Set `NODE_ENV=production`
- [ ] Set `HOST=0.0.0.0` (or specific interface)
- [ ] Set `JWT_SECRET` to a strong random value (min 32 chars)
- [ ] Set `ORCY_REGISTRATION_TOKEN` to a random value
- [ ] Configure `ORCY_API_URL` to public URL
- [ ] Set up automated database backups (copy `~/.orcy/orcy.db`)
- [ ] Configure log aggregation
- [ ] Set up health check monitoring
- [ ] Review and update rate limit thresholds
- [ ] Configure webhook secrets for inbound integrations (set HMAC secrets per board via `PUT /api/habitats/:habitatId/webhook-secrets`; configure non-secret fields like `taskPattern` and `autoApproveOnMerge` via `PATCH /api/habitats/:habitatId`)
- [ ] Run `corepack pnpm typecheck && corepack pnpm test` before deploying
- [ ] Verify `corepack pnpm audit` reports no high vulnerabilities
