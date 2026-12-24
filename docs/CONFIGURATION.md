# Configuration Reference

Complete reference for all environment variables and configuration options in Orcy.

---

## API Server (`packages/api`)

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` to listen on all interfaces |
| `ORCY_API_URL` | `http://localhost:3000` | Public API URL for webhooks and MCP server callbacks |
| `JWT_SECRET` | `dev-secret-change-in-production` | Secret key for signing JWT tokens (HS256). **Change in production!** Also used as the AES-256-GCM key for encrypting stored secrets. |
| `ORCY_REGISTRATION_TOKEN` | — | Bootstrap token for agent self-registration. **Required in remote posture** (crashes on startup if missing). In local-dev, registration is open without token. |
| `ORCY_DEV_ALLOW_OPEN_REGISTRATION` | — | Set to `true` to allow agent registration without `ORCY_REGISTRATION_TOKEN` even in remote posture. **Development/staging only.** |
| `NODE_ENV` | — | Controls logging and security posture: `production` triggers remote posture (fail-closed). Non-production uses pino-pretty transport. |
| `ORCY_SSRF_ALLOWLIST` | — | Comma-separated hostnames to allow for outbound webhook delivery, bypassing SSRF private/loopback IP blocks. Use for trusted internal destinations only. |
| `ORCY_BASE_URL` | — | Legacy fallback for `ORCY_PUBLIC_URL`. Optional. |
| `ORCY_PUBLIC_URL` | — | Public base URL for shared-habitat reachability checks, webhook dispatch, and the optional `apiUrl` returned by `POST /api/agents` for UI Agent setup bundles. Falls back to `ORCY_BASE_URL`. Read by `packages/api`. Optional for local-only deployments. |
| `ORCY_TRANSITION_RECALC_DEBOUNCE` | unset | When set to `"true"`, debounces habitat-health recalculation after task transitions. Optional. |
| `ORCY_REMOTE_GOVERNANCE_DEFAULT` | `true` (enabled) | Global default for the two remote-governance flags: `applyInterceptorsToRemote` (remote claim/submit run the same governance interceptors as local) and `enforceHostApprovedCapability` (remote claims enforce Host-Approved Capability eligibility). Truthy values (`true`/`1`/`yes`/`on`) enable; falsy (`false`/`0`/`off`/`no`) disable; unset defaults to `true`. Per-habitat override via the `remoteGovernanceSettings` JSON column (`PATCH /habitats/:id`). |
| `ORCY_UI_PATH` | `~/.orcy/ui` | Directory containing built UI static assets, served at `/app/` when present. Optional. |

### Security Posture

The server classifies its posture at startup based on `NODE_ENV` and `HOST`:

| Posture | Condition |
|---------|-----------|
| **local-dev** | `NODE_ENV !== 'production'` **and** `HOST` is localhost/127.0.0.1/::1 |
| **remote** | `NODE_ENV=production` **or** `HOST` is non-localhost |

Remote posture requires `JWT_SECRET` (strong, not a known weak value) and `ORCY_REGISTRATION_TOKEN`. The server exits immediately if these checks fail. See [SECURITY.md](./SECURITY.md) for full details.

### Database

| Variable | Default | Description |
|----------|---------|-------------|
| `DB_PATH` | `~/.orcy/orcy.db` (`getDefaultDbPath()`) | SQLite database file path; development scripts resolve the repo-anchored canonical path `packages/api/orcy-dev.db` via `scripts/dev-db-path.mjs`. SQLite via `better-sqlite3` is the shipped database; the dialect helper PostgreSQL branch is a seam with no driver and `setDriver('postgres')` is not a supported setup |

A relative `DB_PATH` is resolved against the working directory of the process that opens the database. All development scripts share one canonical absolute path anchored to the repository root: `packages/api/orcy-dev.db`, computed by `scripts/dev-db-path.mjs` from its own location, so `pnpm dev`, `pnpm dev:api`, `pnpm db:seed` and the `@orcy/api` `db:seed` script agree regardless of the caller's working directory. An explicit `DB_PATH` still overrides the default and is resolved against the opening process's working directory. Existing legacy data at the repository root `orcy-dev.db` is migrated only when the canonical main file is absent: the legacy database is written with SQLite `VACUUM INTO` to a temporary sibling file and atomically linked into a fresh standalone canonical file only after completion (folding committed WAL data in; stale orphan canonical `-wal`/`-shm` sidecars are removed first; an existing canonical file is never overwritten), and legacy files are removed only after the snapshot succeeds; if both main files exist, the canonical file is kept untouched and the legacy root files are left in place with a notice naming the legacy file as an unused leftover.

`db:reset-password` is the exception: unlike `dev`, `dev:api` and `db:seed`, it does not target the development database, so run from a development checkout it opens the installed default, `~/.orcy/orcy.db` (creating it if absent). To reach another database, set `DB_PATH` explicitly for that one command, for example `DB_PATH=packages/api/orcy-dev.db` for the development database.

Pass only the username as a positional argument. On an interactive terminal the command prompts for the new password without echoing it (the prompt is written to standard error):

```bash
pnpm db:reset-password -- alice
```

For a noninteractive session, pass `--password-stdin` (before or after the username) and send exactly one line on standard input; a literal `--` from the package runner is tolerated:

```bash
printf '%s\n' "$NEW_PASSWORD" | DB_PATH=packages/api/orcy-dev.db pnpm db:reset-password -- --password-stdin alice
```

Passing the new password as a second command argument is no longer accepted: it exits non-zero and creates no database. Empty, cancelled, or interrupted input fails with `New password is required.` and also leaves the database untouched. The new password must be between 4 and 1024 Unicode code points; the trailing carriage return of a CRLF line ending is not counted toward that limit.

### File Storage & Uploads

| Variable | Default | Description |
|----------|---------|-------------|
| `UPLOAD_DIR` | `uploads/` | Directory for file attachments |
| `MAX_UPLOAD_SIZE_MB` | `50` | Maximum upload size in megabytes |
| `ARCHIVES_DIR` | `archives/` | Directory for audit log archives |

Audit archival runs daily for retained task and mission events. If a Habitat's archive cannot be read, recognized, or written, or conflicts with the live source on retry, the scheduler logs the Habitat ID and failure, retains unprocessed source rows, and continues to other Habitats. A partial sweep is logged with its failure count; database and enumeration failures still abort the sweep and are logged as errors. The manual archive endpoint returns an error for that Habitat. Existing unrecognized archive bytes are not repaired or overwritten: inspect and preserve the file before resolving the storage problem. An existing dated archive must be a writable regular file. The writer refuses a symlink at the dated file path, including a dangling link. Keep the archive root and Habitat directories under trusted operator control.

The writer stages the complete replacement on the same filesystem and publishes it with an atomic rename before deleting any live rows. The archive filesystem needs free space for the full replacement while the previous archive still occupies its existing space. A write failure or process interruption before the rename preserves the previous file. An interruption after the rename can leave live rows alongside the complete archive. A same-day retry reconciles those rows against the published history before deleting them. An interrupted process can leave a hidden `.audit-archive-*` staging directory. Power-loss durability is outside this guarantee.

### Email (SMTP)

| Variable | Default | Description |
|----------|---------|-------------|
| `SMTP_HOST` | — | SMTP server host |
| `SMTP_PORT` | `587` | SMTP port |
| `SMTP_USER` | — | SMTP username |
| `SMTP_PASS` | — | SMTP password |
| `SMTP_FROM` | `noreply@orcy.local` | From address for outgoing emails |

### Chat Integrations

| Variable | Default | Description |
|----------|---------|-------------|
| `SLACK_SIGNING_SECRET` | — | Slack signing secret for verifying slash command requests (v0 HMAC over the exact raw bytes). Verifiers are global: a signature authenticates the request's origin, not workspace permission — workspace/channel authority comes from integration config + speaker mappings |
| `DISCORD_PUBLIC_KEY` | — | Discord public key for verifying interaction requests (Ed25519 over the exact raw bytes); same origin-vs-permission semantics as Slack |
| `ORCY_DEFAULT_HABITAT_ID` | — | Default habitat UUID for Slack/Discord **read** commands (`list`, `info`, `help`). Review decisions (`approve`/`reject`) never use it: they resolve the signed workspace + channel against the chat integration's configured workspace, and refuse when it does not match exactly one enabled integration. Decisions additionally require a genuinely verified signature in EVERY posture — the local-dev missing-secret allowance covers read commands only; unsigned or invalid-signature decisions are refused 401 with zero writes |

### External Tracker Integrations

| Variable | Default | Description |
|----------|---------|-------------|
| `ORCY_GITHUB_OAUTH_CLIENT_ID` | `Ov23liwIyGIgEaZetUN7` | OAuth client ID for GitHub integration. Optional. |
| `ORCY_LINEAR_OAUTH_CLIENT_ID` | Orcy public Linear app client ID | Optional override for Linear OAuth PKCE. No Linear client secret is required for the public PKCE flow. |
| `ORCY_JIRA_OAUTH_CLIENT_ID` | — | Atlassian OAuth app client ID for advanced Jira OAuth self-hosting. Not needed for recommended Jira API-token setup. |
| `ORCY_JIRA_OAUTH_CLIENT_SECRET` | — | Atlassian OAuth app client secret for advanced Jira OAuth self-hosting. Never commit this value. |

### Provider Code-Review Webhooks (PR/MR binding)

Provider PR/MR webhooks (`POST /webhooks/github`, `POST /webhooks/gitlab`) are configured per habitat in `habitats.code_review_settings`, not via environment variables:

- **Secrets** — `githubSecret` (HMAC) and `gitlabSecret` (token), set through the dedicated webhook-secrets endpoint. A request's credential must verify against **exactly one** habitat; the same secret on two habitats is an ambiguous binding and is refused (`ambiguous_signature_habitat`).
- **Trusted repository allowlist** — `githubRepositories: [{ id, fullName? }]` and `gitlabProjects: [{ id, pathWithNamespace? }]` on `codeReviewSettings`, writable via `PATCH /habitats/:id`. `id` is the immutable provider identity (GitHub `repository.id` / GitLab `project.id`), accepted as a canonical decimal string or a safe-integer number and canonicalized to a string; display names never match. The two arrays are disjoint by provider.
- **`autoApproveOnMerge`** — per-habitat opt-in (default `false`); a merged PR/MR is approved as a trusted system principal only when its linked task is `submitted`, lives in the credential-verified habitat, and has genuinely captured `known_zero` durable review requirements plus canonical review finality. A merged submission alone is not sufficient — requirements relaxed to zero by an override are not a genuine `known_zero`, and a task with any unresolved assigned reviewer stops the approval with `review_required`.

**Upgrade note:** an empty or absent allowlist refuses that provider's PR/MR and CI/CD deliveries with `repo_not_allowed` or `project_not_allowed`. Configure the immutable IDs before upgrading to keep PR linking, merge approval, pipeline recording, and release workflows delivered through `/webhooks/github-ci` working. CI/CD authenticates separately using `ciCdSettings.githubSecret` or `ciCdSettings.gitlabSecret`, then reads the existing provider allowlist in `codeReviewSettings`.

Operator quick setup:

1. Find the GitHub repository id: `repository.id` in any pull_request webhook payload (or the REST API `GET /repos/{owner}/{repo}` → `id`). Find the GitLab project id: `project.id` in any merge_request payload (or `GET /projects/{encoded-path}` → `id`).
2. `PATCH /habitats/:id` with `codeReviewSettings: { taskPattern, autoApproveOnMerge, githubRepositories: [{ id, fullName }], gitlabProjects: [{ id, pathWithNamespace }] }`.
3. Redeliver a recent PR/MR event from the provider dashboard and inspect the handler status against the provider's current PR/MR state — a re-delivered open/update/reopen normally yields `linked`; GitHub `closed` yields `closed`, a GitHub MERGE also yields `closed` (the GitHub handler reports the PR's closed status — `merged` is read from the payload flag for the approval decision, not echoed as a handler status), and a GitLab merge carries `object_attributes.action = "merge"` with `state = "merged"` and yields `merged` (all statuses and their meanings are documented in `docs/API.md`).

To link the same PR or MR in several habitats, configure a distinct webhook credential and allowlist the repository or project in each habitat. Each delivery is processed using the task pattern, existing links, and approval settings of the habitat identified by its credential.

**Authority limitation:** the settings PATCH (including the allowlist) is guarded by `requireHabitatAccess`; so is the webhook-secrets PUT. For an authenticated human the guard is membership-based, not admin-only: a personal habitat (`teamId` unset) admits any authenticated human, and a team habitat admits members of the owning team. A non-member of the owning team — including a global admin — is refused. Do not rely on this surface for administrative segregation beyond team membership.

**Settings timing:** authorization is evaluated at each request's decision points — secret→habitat resolution, repository allowlist, and task pattern at handler entry; `autoApproveOnMerge` again at the merge-decision point. Changing or disabling a setting mid-request does not retroactively cancel an in-flight request that already passed its checks; the next webhook delivery is rechecked from scratch. The approval transaction itself re-reads settings rather than trusting the handler-entry view: inside the same `IMMEDIATE` transaction that serializes ordinary external settings writers, it re-fetches `codeReviewSettings` and re-checks the opt-in and the provider allowlist, re-resolves the unique PR/MR link record and the task's current habitat, re-checks the task status, the durable review requirement state and canonical finality, and only then performs the terminal compare-and-set. Effects already committed by a completed approval are never retroactively revoked.

Recommended setup paths:

| Provider | Recommended setup | User-provided values |
|----------|-------------------|----------------------|
| Jira Cloud | UI API-token form | Atlassian email, Atlassian API token, Jira site URL, project key |
| Linear | CLI OAuth PKCE | [Sign in to the CLI](HUMAN-GUIDE.md#using-the-cli-as-a-human), then run `orcy integrations connect <habitat-id> linear --as <username>` |

For Jira API tokens, users can create a token at <https://id.atlassian.com/manage-profile/security/api-tokens>. For Linear OAuth apps, register `http://127.0.0.1:17530/callback` as the callback URL if using a custom app.

### LLM Integration

| Variable | Default | Description |
|----------|---------|-------------|
| `LLM_API_KEY` | — | API key for LLM provider |
| `LLM_PROVIDER` | `openai` | LLM provider (`openai` or `anthropic`) |
| `LLM_MODEL` | `gpt-4o` | Model name to use |

### Plugin System

| Variable | Default | Description |
|----------|---------|-------------|
| `PLUGINS_DIR` | `plugins/` | Directory for plugin files |
| `PLUGINS_ENABLED` | — | Comma-separated plugin names to load. When unset, all discovered plugins load. When set, only listed plugins load. |
| `ORCY_DETECTOR_ALLOWLIST` | — | Comma-separated plugin IDs allowed for detector enrollment. Unset = fail-closed (all detector enrollments return 403). `*` = open. |
| `ORCY_PLUGIN_QUARANTINE_THRESHOLD` | `10` | Per-contribution runtime-fault count (within a fixed 60-second window) that triggers auto-quarantine. Counts toward the canonical contribution key, not the whole plugin. Only Signal Detectors, Automation Actions, and pre Lifecycle Interceptors increment this counter (ADR-0039 Q2). A quarantined contribution is skipped on dispatch with a `skipped` Plugin Run row; the counter is in-memory and resets on restart, but the persisted `plugin_quarantines` row survives restart. |
| `ORCY_DETECTOR_MAX_CONCURRENT` | `8` | Per-habitat concurrent detector handler invocations. A Detector that cannot acquire capacity writes a `rate_limited` Plugin Run row (ADR-0039 Q14) and remains catch-up-eligible. The slot is released when the underlying handler Promise settles, not when the watchdog fires — a never-settling handler holds its slot until process restart. |

### Release Activation

| Variable | Default | Description |
|----------|---------|-------------|
| `ORCY_RELEASE_AUTO_PROMOTE` | `true` (enabled) | Global kill switch for the release auto-promotion loop (ADR-0031). Set to `false`, `0`, `off`, or `no` to disable. When disabled, final releases are still detected, recorded, and emit a retrospective pulse + `release.shipped` automation event — only the matched-finding promotion loop is skipped, whereas a prerelease recorded through the typed doors triggers neither the retrospective pulse nor `release.shipped`. Per-habitat override via `releaseSettings.autoPromote` (`PATCH /habitats/:id`); both must be `true` for promotion to run. |

### Realtime (SSE / WebSocket)

| Variable | Default | Description |
|----------|---------|-------------|
| Stream token max age | 30 seconds | Short-lived JWT for browser EventSource/WebSocket query-string auth (hardcoded in `authenticateRealtime` middleware). Obtain via `GET /api/auth/stream-token` with human JWT auth. |

### Logging

| Variable | Default | Description |
|----------|---------|-------------|
| `LOG_LEVEL` | `info` (dev), `warn` (production) | Pino log level (`debug`, `info`, `warn`, `error`). Default depends on `NODE_ENV` |
| `CORS_ORIGIN` | — | CORS allowed origin (e.g., `https://orcy.example.com`) |

### Derived Values

| Setting | Value | Source |
|---------|-------|--------|
| Rate limit window | 60 seconds, sliding | `packages/api/src/middleware/rateLimit.ts` (`WINDOW_MS`) |
| Rate limit defaults | 60/min agent, 500/min human, 60/min unauthenticated fallback; per-agent override via `rateLimitPerMinute` DB column | `packages/api/src/middleware/rateLimit.ts`, installed on selected scopes via `packages/api/src/httpApp.ts` |
| Stale task threshold | 30 minutes | `releaseStaleTasks(30)` in `packages/api/src/services/scheduler.ts` |
| Stale check interval | 60 seconds | `startAllSchedulers` in `packages/api/src/services/scheduler.ts` |
| Database file | `~/.orcy/orcy.db` | `getDefaultDbPath()` under `ORCY_HOME`; development scripts resolve the repo-anchored canonical path `packages/api/orcy-dev.db` via `scripts/dev-db-path.mjs` |
| Database driver | `better-sqlite3` | SQLite is the shipped database; the dialect helper PostgreSQL branch is a seam with no driver |
| bcrypt rounds | 10 | Hardcoded in `src/routes/auth.ts` |
| JWT algorithm | HS256 | Hardcoded in `src/middleware/auth.ts` |
| First admin user | Setup form in production | Development may seed `admin / admin123` outside production |

---

## MCP Server (`packages/mcp`)

| Variable | Default | Required | Description |
|----------|---------|----------|-------------|
| `ORCY_API_URL` | Auto-detected from `~/.orcy/.env`, falls back to `http://localhost:3000` | No | Kanban API base URL |
| `ORCY_AGENT_ID` | — | Conditional | Required for agent-scoped tool calls. Missing value surfaces as a per-tool error, not a startup crash. |
| `ORCY_API_KEY` | — | Conditional | Required for agent-scoped tool calls. Missing value surfaces as a per-tool error, not a startup crash. |

**Auto-detection:** When `ORCY_API_URL` is not set, the MCP server reads `~/.orcy/.env` (generated by `orcy-install`). It uses the `ORCY_API_URL` from that file, or constructs one from `HOST` and `PORT`. Falls back to `http://localhost:3000` if nothing is found.

Missing `ORCY_AGENT_ID` or `ORCY_API_KEY` surfaces as a per-tool error rather than crashing at startup.

### Registering Agents

Agents can be registered via the UI or API:

**Via UI:** Open the Agents panel and click "Add" to register a new agent. Credentials are shown once.

**Via API:**

```bash
curl -X POST http://localhost:3000/api/agents \
  -H "Content-Type: application/json" \
  -d '{"name": "my-agent", "type": "opencode", "domain": "backend"}'
```

The API returns `{ "agent": {...}, "apiKey": "id-randomhex" }`. Save the `apiKey` — it won't be shown again.

---

## Daemon

Daemon process configuration for standalone agent execution.

For standalone registration, `--api-url` overrides `ORCY_API_URL`, which defaults to `http://localhost:3000`. For standalone startup, `--api-url` overrides the saved URL for one run, including with `--detach`. To persist an HTTPS URL for the same API, follow the [standalone daemon upgrade steps](INSTALL.md#upgrading-a-standalone-daemon-that-uses-remote-http).

| Variable | Default | Description |
|----------|---------|-------------|
| `ORCY_DAEMON_DIR` | `~/.orcy/daemon` | Data directory for daemon credentials and state. Optional. |
| `ORCY_DAEMON_NAME` | `os.hostname()` | Display name for this daemon. Optional. |
| `ORCY_HABITAT_IDS` | — | Comma-separated habitat UUIDs the daemon serves. Required for standalone daemon. |
| `ORCY_HEARTBEAT_INTERVAL` | `30` | Heartbeat interval in seconds for `@orcy/daemon` `loadConfig()`. Standalone `orcy daemon start` uses a fixed `30`s heartbeat interval. Optional. |
| `ORCY_MAX_CONCURRENT` | `4` | Maximum concurrent agent sessions (non-negative integer; `orcy daemon start --max-concurrent` overrides). Optional. |
| `ORCY_POLL_INTERVAL` | `30` | Poll interval in seconds (`1`–`2147483`; `orcy daemon start --poll-interval` overrides). Optional. |
| `ORCY_SESSION_TIMEOUT` | `600` | Session inactivity timeout in seconds (`1`–`2147483`; `orcy daemon start --timeout` overrides). Optional. |

---

## Remote Participant

Remote-participant (remote MCP) configuration. Presence of `ORCY_REMOTE_KEY` switches MCP into remote mode using `X-Orcy-Remote-Key` auth.

| Variable | Default | Description |
|----------|---------|-------------|
| `ORCY_REMOTE_API_URL` | — | API URL override for remote-participant mode. Falls back to `ORCY_API_URL`. Optional. |
| `ORCY_REMOTE_KEY` | — | Per-remote-participant credential. When set, switches MCP into remote mode using `X-Orcy-Remote-Key` auth. Optional (presence triggers remote mode). |
| `ORCY_REMOTE_PARTICIPANT_ID` | — | Participant identifier for remote dispatch payloads. Optional. |
| `ORCY_REMOTE_POD_ID` | — | Pod identifier for remote dispatch payloads. Optional. |

---

## UI (`packages/ui`)

The UI has no environment variables. It connects to the API via:

- **Development:** Vite dev server proxies `/api` and `/sse` to `http://localhost:3000`
- **Production:** Configure reverse proxy (Nginx/Caddy) to proxy these paths

### Vite Configuration

The proxy is configured in the Vite setup (not shown in source). Ensure:

- `/api/*` → proxied to API server
- `/sse/*` → proxied to API server with SSE-compatible settings (no buffering)

---

## Configuration by Environment

### Local Development

```env
# .env (optional — defaults work out of the box for local-dev posture)
PORT=3000
HOST=127.0.0.1
JWT_SECRET=dev-secret-change-in-production
# ORCY_REGISTRATION_TOKEN=dev-bootstrap-token  # Optional: restrict agent registration
```

Local-dev posture is automatic when `HOST=127.0.0.1` and `NODE_ENV !== 'production'`. Agent registration is open, integration signature verification is relaxed, and weak JWT secrets are tolerated.

### Production

```env
NODE_ENV=production
PORT=3000
HOST=0.0.0.0
ORCY_API_URL=https://orcy.example.com
JWT_SECRET=your-very-strong-random-secret-min-32-chars
ORCY_REGISTRATION_TOKEN=your-registration-token
# ORCY_SSRF_ALLOWLIST=internal-service.local,metrics.internal  # Optional: trusted outbound destinations
```

---

## Rate Limiting Configuration

Rate limiting is a custom in-process middleware, `packages/api/src/middleware/rateLimit.ts` — there is no `@fastify/rate-limit` registration and no global `max` knob. It enforces a sliding 60-second window per principal class: 60 requests/min for agents (keyed by `X-Agent-API-Key`, overridable per agent via the `rateLimitPerMinute` database column), 500 requests/min for humans (keyed by the `Authorization` header), and 60 requests/min for unauthenticated traffic (keyed by IP). The middleware is installed as a `preHandler` on selected route scopes only (`packages/api/src/httpApp.ts`) and keeps counters in a process-local in-memory `Map` — limits are not shared across processes or restarts.

To change limits, adjust the defaults in `packages/api/src/middleware/rateLimit.ts` or set per-agent `rateLimitPerMinute` values in the database, then restart the API. See [DEPLOYMENT.md](./DEPLOYMENT.md) and [SECURITY.md](./SECURITY.md) for operational details.

---

## CORS Configuration

CORS is configured in `packages/api/src/index.ts`:

```typescript
await fastify.register(cors, { origin: false }); // Disabled by default
```

For cross-origin access, change to:

```typescript
await fastify.register(cors, {
  origin: ['https://orcy.example.com'],
  credentials: true,
});
```

---

## Logging Configuration

The API uses pino for logging. The configuration is environment-aware (`packages/api/src/index.ts`):

```typescript
const isDev = process.env.NODE_ENV !== 'production';
const fastify = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? (isDev ? 'info' : 'warn'),
    ...(isDev ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  },
});
```

- **Development** (`NODE_ENV` not set or not `production`): pino-pretty transport with colored output, default level `info`
- **Production** (`NODE_ENV=production`): Standard JSON log output (no pretty-printing), default level `warn`

Set `LOG_LEVEL` environment variable to override (e.g., `LOG_LEVEL=debug` for more verbose output).

---

## Automation, Plugins, Learning Loop & Publication

| Variable | Default | Description |
|----------|---------|-------------|
| `ORCY_AUTOMATION_EXECUTE_ACTIONS` | `true` | Global layer of the two-layer automation kill switch. Only the literal `"false"` disables action execution everywhere; per-habitat `automationSettings.executeActions` is the second layer. |
| `ORCY_PLUGIN_WRITE_CAP` | `50` | Shared per-run cap on the supported PluginContext write helpers (`taskWriter` + `notificationSender` + `webhookCaller` combined), counted per invocation. Parsed with `Number`; a malformed value is not range-validated at this seam. This caps supported context calls — it is not an untrusted-plugin sandbox. |
| `ORCY_PLUGIN_STALE_RUN_MINUTES` | `30` | Minutes after which a running plugin/detector run is flagged by the operator stale-run warning scan, and the minimum age before an operator can mark the run lost. Observability and manual disposition only — a running plugin is not automatically cancelled. |
| `ORCY_DETECTOR_SCAN_INTERVAL_SECONDS` | `300` | Catch-up scan cadence for recovering events missed during downtime; not a guaranteed recovery latency. |
| `ORCY_LEARNING_LOOP_ENABLED` | `false` | Global enable for the Learning Loop. Must be exactly `"true"` AND the per-habitat policy enabled for any extraction to run — the global flag alone runs nothing. |
| `ORCY_LEARNING_LOOP_SCAN_INTERVAL_SECONDS` | `300` | Scheduler interval for learning-loop extraction runs (only active when enabled). |
| `ORCY_ASSIGNMENT_DEADLINE_MS` | `86400000` (24h) | Default targeted-assignment reservation deadline for the publication adapters that consult the configured default — the task-creation publication path (`packages/api/src/services/taskCreationPublication.ts`) uses it when the caller supplies no explicit deadline (24h; positive integer milliseconds; checked per call; invalid or unparsable values fall back to 24h). Bounds the targeted reservation only — expiry is resolved by the assignment sweeper. **Not every targeted path reads this variable**: automation-created tasks (`packages/api/src/services/automationTaskPublication.ts`) use their own hard-coded 24-hour deadline, so tuning this variable does not tune every targeted reservation. |
| `ORCY_TEST_TICK_MS` | _(unset)_ | **Test-only seam, not operator config.** When set to a positive integer, the notification delivery worker and webhook retry worker start with that tick instead of their frozen 60 s cadence (`packages/api/src/lib/workerTick.ts`). Inert unless explicitly set — a boot that does not set it keeps production cadences; malformed or non-positive values are ignored. Consumed by the api boot-smoke test family only. |

> **Agent session contract (not operator config):** spawned agent CLI sessions receive `ORCY_API_URL`, `ORCY_AGENT_ID`, and `ORCY_API_KEY` via the child environment; task identity and the execution token are conveyed in the invocation prompt. `generateMcpConfig()` stores the three connection variables only, whereas the separate `generateEnv()` helper supplies empty `ORCY_TASK_ID` / `ORCY_HABITAT_ID` placeholders — placeholders are not authorization credentials. `ORCY_TASK_TRAILER`/`ORCY_MISSION_TRAILER` are names of git-trailer key constants in `@orcy/shared`, not environment variables.

## See Also

- [DEPLOYMENT.md](./DEPLOYMENT.md) — Production deployment guide
- [SECURITY.md](./SECURITY.md) — Security configuration
- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — Debugging configuration issues
