# Installation Guide

## Prerequisites

| Tool | Version | Purpose |
|------|---------|---------|
| Node.js | 24 (LTS) or 26 (Current) | Runtime (24 is the development default) |
| pnpm | Pinned by `packageManager` | Package manager (development uses Corepack; `install.sh` runs the source-pinned pnpm via Corepack or `npx` without installing a global pnpm) |

Use a stable release from **24.24.0** or **26.15.0** within those two majors. Prefer the latest patch. After switching Node, reinstall dependencies and rebuild under the selected version. The [runtime matrix](TESTING.md#runtime-support-matrix) lists tested patches, browser evidence and bootstrap limitations.

## Two Workflows

This project has two distinct workflows that share no state — different ports, different databases, different directories.

| | **Development** (contributors) | **Production** (end users) |
|---|---|---|
| API port | `3000` | `4000` (configurable) |
| UI | `5173` (Vite dev server, proxies to API) | Served by API at `/app/` |
| Database | `packages/api/orcy-dev.db` (repo-local, shared by dev API and `pnpm db:seed`) | `~/.orcy/orcy.db` |
| Runtime | `tsx watch` (source, hot-reload) | `node dist/` via systemd |
| Setup | `pnpm setup && pnpm dev` | `orcy-install` (or `install.sh`) |

---

## Production Install (End User)

> ## ⚠️ Prerelease — "Production" Here Means End-User Install, Not Production Workload
>
> This section describes installing Orcy for **end-user self-hosted use** — running it on your own machine or server for personal projects, experiments, or internal tools.
>
> **Orcy is in active prerelease (`0.x`).** Schema, APIs, MCP tool shapes, CLI commands, and on-disk formats may change between releases without a migration path. Your data, integrations, and configurations are **not guaranteed to survive an upgrade**. Pin your version, snapshot your data, and do not use prerelease Orcy for customer-facing production workloads.
>
> We are working toward a stable `1.0` release. See the project [README](../README.md#️-prerelease--not-production-ready) for the full disclaimer.

One command installs the CLI, API, MCP server, and Web UI:

```bash
curl -fsSL https://raw.githubusercontent.com/waterworkshq/orcy/main/install.sh | bash
```

(Prefer to build from a git checkout instead? See [Developer Setup (from source)](#developer-setup-from-source) below.)

**What happens:**

1. Verifies Node.js 24 (LTS) from 24.24.0 or 26 (Current) from 26.15.0 before downloading
2. Downloads the latest source from GitHub
3. Runs the source-pinned pnpm via Corepack (or an ephemeral `npx` fallback) without installing a global pnpm
4. Builds all packages (CLI, API, MCP, UI)
5. Installs into `~/.orcy/` with compiled binaries and bundled UI
6. Creates PATH shims in `~/.orcy/bin/`
7. Generates `~/.orcy/.env` with JWT secrets
8. Optionally installs systemd/launchd service

**After install**, restart your terminal or `source ~/.bashrc` and run:

```bash
orcy --help
```

### Interactive Installer

Run the installer directly for a guided setup:

```bash
orcy-install
```

The wizard walks you through component selection, MCP client registration, agent instruction patching, and skill deployment.

### Non-interactive mode

```bash
orcy-install --yes --components=cli,api,mcp
```

### Start the production system

```bash
orcy serve start        # Starts API on :4000 (foreground)
orcy serve start --detach  # Background daemon with PID file
```

The API serves the Web UI at **<http://127.0.0.1:4000/app>**.

On first run (fresh production database), create the first admin account in the setup form:

| Login | Value |
|-------|-------|
| URL | `http://127.0.0.1:4000/app` |
| Setup | Create the first admin user in the UI |

Development mode may seed `admin` / `admin123`; production installs do not rely on default credentials.

### What Gets Installed

```
~/.orcy/
├── bin/                 # PATH shims: orcy, orcy-api, orcy-mcp
├── node_modules/        # Runtime packages: the selected @orcy components, the @orcy packages they load, and their registry dependencies
├── src/                 # Source archive (used by orcy-install update)
├── ui/                  # Built Web UI bundle
├── run/                 # PID files (for orcy serve --detach)
├── logs/                # API logs
├── orcy.db            # SQLite database (auto-created)
├── .env                 # API configuration (JWT secrets, ports)
├── credentials.json     # Registered agent credentials
└── install-manifest.json  # Tracked files for clean uninstall
```

### Lifecycle Commands

| Command | Purpose |
|---------|---------|
| `orcy-install` | Interactive setup wizard |
| `orcy-install doctor` | Verify PATH, binaries, API reachable and ready, configs; exits `1` on any `FAIL` |
| `orcy-install update` | Re-download source, rebuild, re-install |
| `orcy-install uninstall` | Remove components (preserves DB + .env) |
| `orcy-install list` | Show what's installed and where |
| `orcy-install service install` | Install systemd/launchd auto-start unit |
| `orcy-install service uninstall` | Remove the auto-start service and its wrapper |

`orcy-install update` requires Node.js 24 (LTS) from 24.24.0 or 26 (Current)
from 26.15.0, the same requirement as a fresh install. It checks the running
Node version first and, on an unsupported version, refuses with exit status
1 before downloading or changing anything.

Updates merge Orcy's runtime dependencies into `~/.orcy/package.json`.
When a manifest recorded endpoint intent, `orcy-install update` replays it
into `~/.orcy/.env` (backing the previous file up first): the managed
`PORT`/`HOST`/`ORCY_API_URL` values follow the intent, while existing
`JWT_SECRET` and `ORCY_REGISTRATION_TOKEN` values are preserved — including
assignments written with whitespace before `=`, which the API's dotenv
loader accepts — and secrets that are missing are generated. Older manifests
without recorded intent do not replay the endpoint and leave `.env` alone.
Uninstall retains a preexisting or user-edited manifest and removes an
unchanged manifest with a matching installer hash. Older installer versions
could record a fresh hash after merging earlier user edits. A matching legacy
hash cannot reveal those edits.

Update and the installation wizard share a per-user transaction lock at
`~/.orcy-install.lock`. If another installer owns it, wait for that run to
finish and retry. An interrupted run can leave its lock behind. Remove it
only after verifying that the installer and any child processes have
stopped, then follow any journal recovery instructions on the next run.

When `~/.orcy/install-journal.json` is present on disk, the installation wizard
clears it automatically only when `~/.orcy/install-manifest.json` carries a
matching `committedJournalId` (a post-commit leftover whose manifest write
already completed). Clearly interrupted journals require interactive recovery
(`Resume`, `Roll back`, or `Abort`) or `--recover` in non-interactive mode.
If a journal lacks a transaction ID alongside an existing manifest and cannot
prove uncommitted work via entries absent from that manifest, or if a journal's
completed entries overlap committed manifest entries (withholding automatic
rollback: viable resume is allowed when safe, while non-viable overlapping
journals are held for manual reconciliation), or if either
`~/.orcy/install-journal.json` or `~/.orcy/install-manifest.json` is malformed
or unreadable, the wizard preserves both ledgers and installed artifacts
untouched and reports manual inspection and recovery guidance instead of
automatically clearing or rolling back. The same refusal applies when no
journal exists but an existing `~/.orcy/install-manifest.json` is malformed
or unreadable: the wizard opens no journal and changes nothing, and instead
names the manifest path and asks for manual repair or removal before re-running.

When recovery rolls back an interrupted install that recorded service
artifacts, the wizard first confirms service teardown — a successful
stop/disable or bootout, or a service the manager confirms is absent. If
teardown is denied or cannot be confirmed, recovery reverses nothing: the
service definition, wrapper, runtime and the original journal stay in place,
the run reports an incomplete rollback and exits nonzero without starting a
fresh install. Resolve the service-manager error and run the same recovery
command again; it retries from the retained state. More generally, a
recovery whose rollback is incomplete for any reason keeps the journal, does
not start a fresh install, and exits nonzero.

If the service manager refuses setup, `orcy-install service install` exits
with status 1. During wizard setup, a manager refusal leaves the packages
installed and the wizard reports that service startup failed. During
`orcy-install update`, a service installation or startup failure exits with
status 1 unless a later recorded replay starts the service successfully.
A legacy `~/.kanban` migration skips service setup when its manifest lists
components without the API. Packages and other applied steps stay in place.
If the update reports the service failure, resolve the manager error and run
`orcy-install service install` again.

When the managed API service is already running, `orcy-install update` replaces
the installed runtime but does not restart the running process automatically.
The update output reports whether a new API process was activated or the
previous process is still running the old version, and prints the platform
activation command when a restart or reload is needed. Stopped or unloaded
services still start on update, and clean installs are unchanged.

To activate the updated API after `orcy-install update`, run the command for
your platform as the user account that owns the service (the update already
rewrote the wrapper, unit file, and plist for the new version):

- **Linux (systemd user unit `orcy-api`, `~/.config/systemd/user/orcy-api.service`):**
  ```bash
  systemctl --user restart orcy-api
  ```
- **macOS (launchd label `ai.orcy.api`, `~/Library/LaunchAgents/ai.orcy.api.plist`):**
  unload the already-loaded job and bootstrap it again:
  ```bash
  launchctl bootout gui/$(id -u)/ai.orcy.api
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.orcy.api.plist
  ```

On macOS, launchd runs the installed wrapper at
`~/.orcy/bin/orcy-api-wrapper`. The wrapper uses the Node executable that ran
the installer and starts the API from `~/.orcy` so it can load the installed
`.env`.

### Uninstall safety: service teardown

Full uninstall and `orcy-install service uninstall` wait for the user service
manager to stop and disable the systemd unit or unload the launchd job. A
confirmed missing service is safe to clean up. If teardown cannot be confirmed,
the command exits 1 and reports the failed operation. The runtime, service
definition, and install manifest stay available for retry. Run the same
command again after resolving the manager error, using the account that
installed the service and its user session. A missing service manager or an
unavailable user session can block cleanup even when no service files are visible.

### Uninstall safety: blocked agent deletion preserves user data

`uninstall --purge` deactivates the registered agent via the self-delete API
before removing `.env`, `orcy.db`, and `credentials.json`. If the API
**refuses** the deletion with one of three fixed typed codes —
`deletion_blocked_review_in_flight` (the agent still has work under review),
`deletion_blocked_budget` (the agent's own transition budget is exhausted),
or `AGENT_TEARDOWN_REFERENCES_REMAIN` (an internal teardown invariant: the
deletion rolled back with the agent still registered — report it; an admin
investigates) — the uninstaller **stops the
purge and preserves all three files plus the install manifest**: the agent is
still registered, and the preserved credential is what is needed to retry
self-deletion or diagnose the still-registered agent. These guarantees cover
the server teardown and the listed purge files; earlier uninstall steps may
already have removed managed artifacts. They are not a rollback of the whole
uninstall. The console names the blocker and the remedy:
an administrator resolves the blocked tasks and deletes the agent with the
admin route (`DELETE /api/agents/<id>` — admins are unmetered), after which a
retry can finish the remaining local cleanup (per its own exit outcome —
file removals may still fail and keep the manifest for another retry). **Exit status:** a blocked uninstall
exits `1` (as does any uninstall whose file removals failed — the manifest
is kept for retry); a normal uninstall — including the unreachable-API case,
which keeps the pre-existing warn + manual-cleanup policy — exits `0`.

Known limitation, deliberate: only the three fixed typed codes above stop
the purge. An unknown or non-JSON `409` body keeps the legacy behavior (warn
and continue per the purge decision) — the refusal-preservation contract
does not cover untyped refusals.

### Uninstall safety: purge deletion failures

If `uninstall --purge` cannot remove one of `.env`, `orcy.db`, or
`credentials.json` (for example, permissions or a file held by another
process), the console names the file it could not remove, does not list it
as removed, the command exits `1`, and the install manifest is kept for
retry. Files already removed stay removed — there is no rollback. Resolve
the cause and run the same command again: the retry removes the remaining
file and, when everything else succeeds, exits `0` and removes the manifest.
A purge target that is already absent is not a failure.

---

## Developer Setup (from source)

For contributors working on the code:

```bash
git clone https://github.com/waterworkshq/orcy.git
cd orcy
pnpm install
pnpm build

# Create .env with auto-generated secrets
pnpm setup

# Start both API and UI with hot-reload (single command)
pnpm dev
```

- API with hot-reload: **<http://127.0.0.1:3000>**
- UI dev server (proxies `/api` to API): **<http://localhost:5173>**
- Database: `packages/api/orcy-dev.db` (repo-local, canonical for the development API and `pnpm db:seed`, separate from production)

### Individual commands

```bash
pnpm dev:api            # API only (port 3000, tsx watch)
pnpm dev:ui             # UI only (port 5173, Vite dev server)
pnpm dev:cli            # CLI from source
pnpm db:seed            # Write sample data to canonical packages/api/orcy-dev.db (the same file the dev API reads)
```

---

## Environment Variables

### API Server

| Variable | Dev default | Prod default | Description |
|----------|-------------|--------------|-------------|
| `PORT` | `3000` | `4000` | HTTP server port |
| `HOST` | `127.0.0.1` | `127.0.0.1` | Bind address |
| `DB_PATH` | `packages/api/orcy-dev.db` (absolute via `scripts/dev-db-path.mjs`) | `~/.orcy/orcy.db` | SQLite database path |
| `JWT_SECRET` | — | — | JWT signing key (required in production) |
| `ORCY_REGISTRATION_TOKEN` | — | — | Token for agent registration (required in production) |
| `ORCY_API_URL` | `http://localhost:3000` | `http://localhost:4000` | Public URL for webhooks |
| `NODE_ENV` | `development` | `production` | `production` enables security hardening |
| `LOG_LEVEL` | `info` | `warn` | Pino log level |
| `CORS_ORIGIN` | (disabled) | (disabled) | CORS allowed origin |

### MCP Server

| Variable | Description |
|----------|-------------|
| `ORCY_API_URL` | Orcy API base URL (optional — auto-detected from `~/.orcy/.env`, falls back to `http://localhost:3000`) |
| `ORCY_AGENT_ID` | Agent UUID |
| `ORCY_API_KEY` | Agent API key |

---

## Register an AI Agent

If you ran `orcy-install` with the MCP component and had the API running, registration happened automatically.

To register manually:

```bash
curl -X POST http://localhost:4000/api/agents \
  -H "Content-Type: application/json" \
  -d '{"name": "my-agent", "type": "opencode", "domain": "fullstack"}'
```

If `ORCY_REGISTRATION_TOKEN` is set in `~/.orcy/.env`:

```bash
curl -X POST http://localhost:4000/api/agents \
  -H "Content-Type: application/json" \
  -H "x-registration-token: <token-from-.env>" \
  -d '{"name": "my-agent", "type": "opencode", "domain": "fullstack"}'
```

Save the returned `apiKey` — it's shown only once.

---

## MCP Configuration

The `orcy-install` wizard can automatically register the MCP server with supported agent clients:

- **Claude Code** (project `.mcp.json`)
- **Claude Desktop** (`~/.config/Claude/claude_desktop_config.json`)
- **Cursor** (`~/.cursor/mcp.json`)
- **Gemini Antigravity** (`~/.gemini/antigravity/mcp_config.json`)
- **Kilo Code** (`~/.kilocode/mcp.json`)
- **Codex (OpenAI)** (`~/.codex/config.toml`)
- **OpenCode** (`~/.config/opencode/opencode.json`)

Run the wizard and select which agents to configure:

```bash
orcy-install
```

Or configure non-interactively:

```bash
orcy-install --yes --components=mcp --mcp-clients=claude-code,gemini-antigravity,kilo
```

## Skill Files

The installer can deploy skill files for agents that support them. Skills teach your AI agent how to use Orcy's CLI and MCP tools.

Skill roots:

- `~/.claude/skills/` — Claude Code, Claude Desktop
- `~/.kilo/skills/` — Kilo Code
- `~/.codex/skills/` — OpenAI Codex

Four skills are available:

- **orcy-overview** — Habitat → Mission → Task → Subtask hierarchy, authentication
- **orcy-cli-usage** — Shell command reference for the `orcy` CLI
- **orcy-mcp-usage** — MCP dispatch tool reference (all 22 tools + actions)
- **orcy-pulse** — Mission signal board reference

### Agent Instruction Files

The installer can patch `~/AGENTS.md`, `~/CLAUDE.md`, and `~/.claude/CLAUDE.md` with a fenced block (between `<!-- orcy:start -->` and `<!-- orcy:end -->`) telling agents how to use Orcy. Re-running the installer updates the block in place without touching the rest of the file.



---

## CLI — Detailed Reference

### Daemon Control

```bash
orcy serve start              # Start API + UI (blocks)
orcy serve start --detach     # Background with PID
orcy serve start --open       # Open browser
orcy serve status             # Check running
orcy serve stop               # Stop background process
```

The web UI can also manage same-machine autonomous mode:

1. Open **Habitat Settings → Worktree** to see the saved repository path, branch prefix, and cleanup preference. They can’t be changed from that screen, and no CLI or API write accepts them yet.
2. Open **Agents** or the **Orcy Pod** drawer and use the **Daemons** section.
3. Click **Set Up Autonomous Mode** to detect local CLIs, register daemon-owned agents, and start the in-process daemon engine.

Use the CLI daemon when you need persisted local credentials, detached background operation outside the API process, or a daemon running on a different machine from the API server.

### Daemon Control

```bash
orcy daemon detect                     # Detect supported AI CLIs on this machine
orcy daemon register --api-url http://localhost:4000 --habitat-ids <ids>  # Register daemon with API, save credentials
orcy daemon start                      # Start daemon (foreground, blocks)
orcy daemon start --detach             # Start daemon in background
orcy daemon stop                       # Stop running daemon
orcy daemon status                     # Show daemon ID, agents, registration info
```

#### Autonomous Mode Setup

The daemon lets AI CLIs work tasks autonomously without manual session management:

1. **Ensure CLIs are installed** — `orcy daemon detect` or the UI setup wizard shows which CLIs are found
2. **Worktree settings** — each habitat needs `gitWorktreeSettings` (repo path, branch prefix) so the daemon knows where to create workspaces. No supported write saves them yet: **Habitat Settings → Worktree** shows them, but they can’t be changed from that screen, and no CLI or API route accepts them. Daemon worktree sessions (both the standalone daemon and the API's in-process daemon) require absolute POSIX paths starting with `/` for both the repository and worktree paths; native Windows drive paths are refused.
3. **Register the daemon** — `orcy daemon register --api-url http://localhost:4000 --habitat-ids <id1,id2>` or the UI setup wizard creates daemon identity and managed agents
4. **Start the daemon** — `orcy daemon start` or the UI **Start** button begins the poll loop: claim tasks, spawn CLIs, monitor sessions, report progress
5. **Monitor** — `orcy daemon status` shows CLI daemon state; the UI **Daemons** section shows online/offline state and active sessions

Check foreground startup output or `~/.orcy/logs/daemon.log` for the effective polling cap, local setting, and registered server quota. `orcy daemon start` honors `--max-concurrent`, `--poll-interval`, and `--timeout` (overriding `ORCY_MAX_CONCURRENT`, `ORCY_POLL_INTERVAL`, and `ORCY_SESSION_TIMEOUT`), falls back to the built-in defaults (`4`, `30`, `600`) when omitted, and preserves that precedence in `--detach` mode. The API enforces its persisted registration quota separately. A cap of `unknown` means local polling can claim work but the server quota was unavailable.

If `--max-concurrent` cannot be parsed as a number, startup warns that the daemon will run without claiming work and reports a local bound of zero. When `--max-concurrent` is omitted, `ORCY_MAX_CONCURRENT` requires a non-negative integer (`0` runs without claiming work). `--poll-interval` / `ORCY_POLL_INTERVAL` and `--timeout` / `ORCY_SESSION_TIMEOUT` require a positive integer number of seconds (`1`–`2147483`); invalid effective values fail startup with a diagnostic before launching. Standalone `orcy daemon start` sends heartbeats on a fixed 30-second interval (`ORCY_HEARTBEAT_INTERVAL` is not used by `orcy daemon start`).

**Daemon credentials** for the standalone CLI daemon are stored in `~/.orcy/daemon/credentials.json` (mode 600). Agent API keys are shown once at registration — store them if needed. The UI in-process daemon keeps generated agent keys in API process memory so it can start immediately without writing credential files; if the API restarts, register a new UI daemon or use the standalone CLI daemon for persisted credentials.

#### Upgrading a standalone daemon that uses remote HTTP

The updated standalone daemon requires HTTPS for remote registration, startup, and daemon API requests, including configurations saved before the upgrade. HTTP remains available on `localhost`, `127.0.0.1`, and `[::1]`. Registration uses `--api-url`, then `ORCY_API_URL`, then `http://localhost:3000`. Startup uses `--api-url` or the URL saved at registration.

1. Configure a TLS reverse proxy for the same Orcy API and make its certificate trusted on the daemon host. Use the final HTTPS base URL, including its path prefix if any, such as `https://orcy.example.com/orcy`. Serve the daemon routes directly at that URL because the standalone daemon refuses redirects.
2. Try the endpoint with `orcy daemon start --api-url https://orcy.example.com/orcy`. This applies to the current run only, including when you add `--detach`.
3. For a persistent change, stop the daemon and update just the `apiUrl` field in `~/.orcy/daemon/credentials.json` (or `credentials.json` in `ORCY_DAEMON_DIR`). Keep the file private. When moving to a different Orcy instance, register with its HTTPS URL to obtain credentials from that instance.
4. Start again without `--api-url`. Verify that startup reports `Daemon running` in the foreground or `Daemon started` for `--detach`. For a detached daemon, check `orcy daemon status` and review `~/.orcy/logs/daemon.log` for startup recovery errors.

**Environment variables:**

| Variable | Default | Description |
|----------|---------|-------------|
| `ORCY_API_URL` | `http://localhost:3000` | Standalone registration URL when `--api-url` is omitted. Use `http://localhost:4000` for a local installer production serve or the final HTTPS URL for a remote API. |
| `ORCY_REGISTRATION_TOKEN` | — | Registration auth token |
| `ORCY_DAEMON_NAME` | hostname | Daemon display name |
| `ORCY_DAEMON_DIR` | `~/.orcy/daemon` | Data directory for credentials |
| `ORCY_HABITAT_IDS` | Stored registration habitats | Optional comma-separated override for habitats to poll |
| `ORCY_MAX_CONCURRENT` | `4` | Max concurrent sessions |
| `ORCY_POLL_INTERVAL` | `30` | Seconds between claim attempts |
| `ORCY_SESSION_TIMEOUT` | `600` | Seconds of inactivity before session kill |

### Board Operations

```bash
orcy habitat list                           # List all habitats
orcy habitat summary <id>                   # Activity summary
orcy habitat metrics <id>                   # Performance metrics
orcy habitat find <name>                    # Search by name
orcy habitat get-settings <id>              # View settings
orcy habitat help                           # Full subcommand list
```

### Feature Operations

```bash
orcy mission list <habitat-id>              # List missions in a habitat
orcy mission create <habitat-id> <title>    # Create a mission
orcy mission get-context <mission-id>       # Full mission detail
orcy mission archive <mission-id>           # Archive a mission
orcy mission help                           # Full subcommand list
```

### Task Operations

```bash
orcy task list-in-mission <mission-id>    # List tasks in a mission
orcy task create-in-mission <mission-id> <title>  # Create a task
orcy task get-context <task-id>           # Full task detail
orcy task claim <task-id>                 # Claim a task (prints task.executionToken)
orcy task start <task-id> --execution-token <token>   # Start claimed task (token from claim)
orcy task submit <task-id> --execution-token <token>  # Submit for review
orcy task complete <task-id>              # Complete (gated)
orcy task approve <task-id>               # Approve (review authorization)
orcy task reject <task-id> --reason <why> # Reject back for rework (review authorization)
orcy task release <task-id> --execution-token <token> # Release claim
orcy task fail <task-id> <reason> --execution-token <token>  # Mark failed
orcy task add-dependency <task-id> <dep-id>  # Add dependency
orcy task help                            # Full subcommand list
```

`--execution-token` carries the claim-pinned `task.executionToken` printed by
`orcy task claim`. On tokened tasks the four mutations (start/submit/release/
fail) require it — missing or stale tokens return `409 EPOCH_MISMATCH`. Legacy
pre-token tasks work without it. The token is never cached or read from
env/files; a new CLI session must re-enter it explicitly.

### Agent Operations

```bash
orcy agent list                           # List all agents
orcy agent register <name> <type> <domain>  # Register a new agent
orcy agent get-stats                      # Agent performance (requires ORCY_AGENT_ID)
orcy agent help                           # Full subcommand list
```

### Message & Subscription Operations

```bash
orcy message send <habitatId> <subject> <body> --to-agent-name <name>  # Send agent message (or --to-agent-id <id>)
# Real-time Habitat events: GET /sse/habitats/<board-id>/stream (authenticated SSE; no CLI subscribe toggle)
orcy admin list-webhooks <habitatId> --as <username>                 # List webhooks (requires signed-in administrator account)
```

## seed the Database (Optional)

```bash
pnpm db:seed
```

A repository script, run from the root of a source checkout with `pnpm db:seed` (or from `packages/api` with `pnpm db:seed`). It creates a sample board "Sprint 24" with 10 tasks across domains and 2 agents in `packages/api/orcy-dev.db`, the same canonical development database the development API opens (resolved via `scripts/dev-db-path.mjs`, never `~/.orcy/orcy.db`). Existing legacy data at the repository root `orcy-dev.db` is migrated when the canonical main file is absent: the legacy database is written with SQLite `VACUUM INTO` to a temporary sibling file and atomically linked into a fresh standalone canonical file only after completion (folding committed WAL data in; stale orphan canonical `-wal`/`-shm` sidecars are removed first; an existing canonical file is never overwritten), and legacy files are removed only after the snapshot succeeds; when both main files exist, the canonical file is kept untouched and the legacy root files are left in place with a notice naming the legacy file as an unused leftover. A second run against an already-seeded database fails closed before writing because it already contains seeded agents, leaving every table unchanged; concurrent seed runs are serialized by a SQLite file lock (`<db>.lock.db`) so the second run refuses after the first commits; reset the development database first for a fresh seed.

## Troubleshooting

Run `orcy-install doctor` to verify your installation:

```bash
orcy-install doctor
```

It checks:

- `~/.orcy/` exists
- Binaries are on PATH
- API is reachable and ready (a recovery-only API is reported as a failure); each API probe (`GET /health`, `GET /ready`) gives up after 10 seconds
- `.env` and credentials are present
- Install manifest is intact

`orcy-install doctor` exits with status `1` when any check reports `FAIL` (including a missing `~/.orcy/`, an unreachable or recovery-only API, a timed-out probe or an inactive service) and `0` when checks are `OK` or only `WARN` (including a readiness `404`).

### Common Issues

**`orcy: command not found`** — Restart your terminal or run `source ~/.bashrc`.

**Port already in use** — Change the port via `orcy serve start --port <port>` or edit `~/.orcy/.env`.

**Registration token mismatch** — The token in `~/.orcy/.env` must match the running API server's `ORCY_REGISTRATION_TOKEN`.

**Agent doesn't see orcy tools**
Run `orcy-install` and select the MCP component + your agent clients. The installer writes the correct config for each client.

## Manual MCP Configuration (if not using the installer)

### Claude Code (`.mcp.json` in project root)

```json
{
  "mcpServers": {
    "orcy": {
      "command": "orcy-mcp",
      "env": {
        "ORCY_AGENT_ID": "<agent-uuid>",
        "ORCY_API_KEY": "<api-key>"
      }
    }
  }
}
```

`ORCY_API_URL` is optional — the MCP server auto-detects it from `~/.orcy/.env` (created by the installer), falling back to `http://localhost:3000`. Override it in `env` if your API is on a remote host or custom port.

You will need to get the ORCY_AGENT_ID and ORCY_API_KEY from the running webui yourself by registering your agent there and adding the proper credentials while configuring the mcp settings for them if you're configuring an agent manually or ask your agent to get that from the running API server.

### Other Agents

See `docs/SKILL.md` for configuration details for Claude Desktop, Cursor, Gemini Antigravity, Kilo Code, Codex, and OpenCode.

## MCP Server Reference

The MCP stdio server exposes the tools in `ALL_TOOLS` (currently 22) — 17 consolidated dispatch tools (each routing an `action` parameter to domain operations) plus 5 standalone/context tools. Task batch operations (assign, set-priority, delete) and assigned-reviewer approve/reject live under `orcy_habitat_task`; the CLI also serves `orcy task approve`/`reject`, and review decisions have HTTP routes. The actor/role limits are action-specific (see SKILL.md). Webhooks, templates, and scheduled tasks are managed through authenticated HTTP/UI — no MCP management dispatch exists for them; route-specific access applies (e.g. template GET accepts an agent key, mutations are human-authenticated). The dispatch table in [SKILL.md](SKILL.md) is the authority; highlights:

| Tool | Covers |
|------|--------|
| `orcy_habitat` | list, find, get-settings, summary, metrics, get-health, get-health-history, predictions, bottlenecks, agent-quality, get-rules, update-rules, evaluate-rules |
| `orcy_habitat_mission` | list, create, delete, archive, unarchive, get-context, get-comments, add-comment, link-code, list-code-evidence, correct-code-evidence-link, mark-not-applicable, clear-not-applicable, report-gap, resolve-gap, get-audit-bundle |
| `orcy_habitat_task` | list-in-mission, create-in-mission, update, delete, claim, start, submit, complete, approve, reject, release, retry, fail, get-context, get-events, get-comments, add-comment, get-time-report, get-blocked-status, get-approval-status, add-dependency, remove-dependency, get-quality-checklist, update-quality-checklist-item, validate-quality-gates, list-subtasks, create-subtask, delete-subtask, log-effort, list-effort, get-effort-report, correct-effort-entry, link-code, list-code-evidence, correct-code-evidence-link, mark-not-applicable, clear-not-applicable, report-gap, resolve-gap, get-audit-bundle, batch-assign, batch-set-priority, batch-delete |
| `orcy_habitat_agent` | register, list, heartbeat, get-stats |
| `orcy_suggest` | suggest-next-task |
| `orcy_habitat_message` | send, get-messages |
| `orcy_pulse` | post, check, promote, react |
| `orcy_habitat_subscription` | subscribe, unsubscribe |
| `orcy_sprint` | list, get, get_active, get_metrics, get_burndown, get_carry_over, create, update, delete, start, complete, cancel, add_mission, remove_mission |
| `orcy_review` | list_rules, create_rule, update_rule, delete_rule, list_reviewers, add_reviewer, remove_reviewer |
| `orcy_habitat_skill` | get, refresh, contribute |
| `orcy_notification` | get_inbox, get_history, get_delivery, ack, snooze, clear, get_subscriptions |
| `orcy_automation` | list, get, simulate, list_runs, get_rule_runs |
| `orcy_wiki` | search, get_page, list_pages, get_authoring_context, create_page, save_version, restore_version, update_metadata, add_link, remove_link, mark_no_update_needed, trigger_refresh, get_signal_surface |
| `orcy_learning` | list_accepted, get |
| `orcy_triage` | investigate, top_issues, resolution_lookup, insert_deferred_mission, map_orphan_mission, set_focus_mission |
| `orcy_worktree` | get-worktree |
| `orcy_instructions` | Agent skill guide (plus `orcy_pulse_instructions`, `orcy_wiki_instructions`, `orcy_get_workflow_context`, `orcy_get_failure_context`) |

Build manually (if not using the installer):

```bash
pnpm build:mcp
node packages/mcp/dist/index.js
```
