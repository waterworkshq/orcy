# Contributing to Orcy

Thank you for contributing! This guide covers setting up your dev environment, code conventions, and the PR process.

## Contribution model

- Anyone may open issues and submit fork-based pull requests for any area of the project. Opening an issue first is optional, not a contribution gate.
- External comments and reviews are welcome, but they are non-binding. Only the repository owner can authoritatively approve or merge PRs, push to this repository, create tags or releases, or grant access.
- Previous contributions do not automatically grant write, approval, or merge privileges.
- Reviews happen as maintainer time permits, without a guaranteed response time. Proposals may receive change requests, be declined, or be closed when stale.

## Security reports and secrets

Use **Security → Report a vulnerability** for suspected vulnerabilities. Do not disclose them through public issues or PRs. Never include real credentials, sensitive logs, or other secrets in a contribution.

---

## Prerequisites

| Tool | Version | Install |
|------|---------|---------|
| Node.js | 24 for development; 24 and 26 supported | [nodejs.org](https://nodejs.org) |
| pnpm | Pinned by `packageManager` | `corepack enable` |
| Docker Desktop | Latest | [docker.com](https://docker.com) (optional, for PostgreSQL/Redis) |

---

## Supported Node.js versions

Orcy supports the latest Node.js LTS major and the latest Current major. The current matrix is **Node 24 (LTS)** and **Node 26 (Current)**. Development uses the LTS pin in `.node-version` for fnm and `.nvmrc` for nvm; the root `engines.node` range states the supported majors and the lowest release of each line, and does not pin one exact release.

See the [runtime support matrix](docs/TESTING.md#runtime-support-matrix) for exact floors, measured versions and how to check a dependency update.

CI rebuilds `better-sqlite3` and runs a real in-memory query on every supported major. The default API shards and workspace test legs run on the LTS major (browser Playwright coverage in CI is the standalone habitat controls leg), while the focused production-migration suite runs on both floating majors and both exact Node floors.

The matrix rolls forward deliberately:

- When Node.js publishes a new stable Current major, add it to the CI matrix and update `engines.node`; it replaces the previous Current major after the native and production-migration checks pass.
- When a major is promoted to LTS, move `.node-version`, `.nvmrc`, and the full main suite to that major. The previous LTS leaves the matrix in the same update, once its replacement is green.
- Keep `.node-version`, `.nvmrc`, `engines.node`, `install.sh`, both workflow matrices, and the public install/deployment docs (`README.md`, `docs/INSTALL.md`, `docs/DEPLOYMENT.md`) in sync. Do not wait for an ABI mismatch or a failing local install before adding a future major.

---

## Development Setup

### 1. Install dependencies

Use your Node version manager to select the LTS pin: `fnm use` reads `.node-version`, while `nvm use` reads `.nvmrc`. Then install with the pnpm version pinned by Corepack:

```bash
corepack enable
corepack pnpm install
```

### 2. Start the API in dev mode

```bash
corepack pnpm dev:api
```

The API runs at `http://127.0.0.1:3000` with pino-pretty logging.

### 3. Start the UI in dev mode

```bash
corepack pnpm dev:ui
```

The UI runs at `http://localhost:5173` and proxies `/api` and `/sse` to the API.

### 4. Seed sample data (optional)

```bash
corepack pnpm db:seed
```

This creates a sample board (`Sprint 24`), 10 tasks across domains, and 2 agents. It writes them to `packages/api/orcy-dev.db`, the same canonical development database `pnpm dev` / `pnpm dev:api` opens (resolved as an absolute repo-anchored path via `scripts/dev-db-path.mjs`; a legacy root `orcy-dev.db` is written with `VACUUM INTO` to a temporary sibling file and atomically linked into canonical only after completion when canonical is absent). A second run against an already-seeded database fails closed before writing and leaves every table unchanged; concurrent seed runs are serialized by a SQLite file lock (`<db>.lock.db`).

---

## Optional notification query work check

Run `corepack pnpm --filter @orcy/api test:notification-query-work` to exercise the actual monitor reader against growing native SQLite history. This optional test requires a Unix C compiler (`cc`) and the SQLite headers bundled with `better-sqlite3`; it compiles an owned temporary observer extension and removes it afterward. The extension observes the existing host SQLite connection through its extension API, without linking a second SQLite library. The test checks exact results and SQLite VM-work growth rather than wall-clock thresholds. It is excluded from the default API suite and adds no runtime dependency.

---

## Project Structure

```
orcy/
├── packages/
│   ├── api/          # Fastify REST API (TypeScript)
│   ├── ui/           # React 19 SPA (Vite + TailwindCSS)
│   └── mcp/          # MCP stdio server for AI agents
├── docs/             # Documentation
├── scripts/          # Dev utilities (seed.ts)
└── package.json      # pnpm workspace root
```

Each package is self-contained with its own `package.json`, `tsconfig.json`, and build pipeline.

---

## Code Conventions

### TypeScript

- **Strict mode** is enabled across all packages
- Use ESM (`"type": "module"`) with `.js` extensions in imports (TypeScript ESM resolution)
- Never use `any` — use `unknown` and narrow with type guards
- Prefer `interface` for object types, `type` for unions/intersections

### API (`packages/api`)

- **Route files** handle HTTP parsing/validation only — delegate to services
- **Service files** contain business logic and SSE broadcasting
- **Repository files** use Drizzle ORM for data access
- **Validation** uses Zod schemas in `src/models/schemas.ts`
- **Errors** use the `AppError` class from `src/errors.ts` with `ErrorCodes`
- All route handlers use `async/await` with Fastify's typed request generics
- New endpoints go under `/api` prefix (registered in `src/index.ts`)

### UI (`packages/ui`)

- **State management** has a sharp boundary — see "State ownership" below.
- **Data fetching**: React Query (`@tanstack/react-query`) — the sole authority for durable server data.
- **Routing**: React Router v6 (`react-router-dom`)
- **Styling**: TailwindCSS with `class-variance-authority` for component variants
- **Components**:
  - Primitives go in `src/components/ui/` (Button, Badge, Card, Dialog)
  - Habitat-specific go in `src/components/habitat/` (Habitat, Column, TaskCard, StatsModal)
- **API client** is in `src/api/index.ts` — per-domain modules; canonical shapes only (`{ habitat, columns, missions }`, `{ missions, total }`, `{ mission }`). No `board`/`feature` aliases.
- **Types** are in `src/types/index.ts` — keep in sync with API models

#### State ownership

The UI has two stores with non-overlapping responsibilities. The boundary is
structural: durable server data and ephemeral UI state never share a slice.

| Concern | Owner | Where |
|---|---|---|
| Habitat, columns, active missions, mission detail, archived missions, tasks, agents, stats, durable activity | **React Query** | `packages/ui/src/lib/queryKeys.ts`, hooks under `src/hooks/` |
| Theme, presence, WIP alerts, UI selection (mission/task bulk select, collapsed columns), notifications, drag/reorder preview | **Zustand ephemeral slices** | `packages/ui/src/store/habitatStore.ts` |
| Recent SSE events (debug buffer) | **Zustand `recentSSEEvents`** | `packages/ui/src/store/slices/sseHandler.ts` |

Rules:

- **Never** put a Habitat/Column/Mission/Task/Agent durable projection in
  Zustand. If a screen needs server data, it reads it from a React Query
  hook (`useHabitat`, `useMission`, etc.). The Habitat board renders with
  an empty Zustand server-entity store — no `board`/`features` mirrors.
- **Never** write server data from an SSE handler into Zustand. The SSE
  registry's `server` projector patches or invalidates React Query keys
  only; the `ephemeral` projector is type-constrained to non-domain state
  (presence, WIP alerts, the recent-events debug buffer).
- **Never** dual-write on a mutation. The canonical mutation pattern is
  one server round-trip → one guarded cache patch via
  `patchMissionInHabitatDetail` / `patchColumnsInHabitatDetail` →
  `invalidateHabitatRepresentations` (background invalidation remains
  the reconciliation authority).
- **The Mission-list `search` parameter does not exist.** The repository
  has no defined search semantics and the route discards the parameter.
  Do not add it back without an end-to-end route + repository +
  query-key contract.
- **Drag intent is an overlay, not a cache replacement.** Tentative drag
  position lives in `useMissionDragMove`'s `previewByMission` until the
  move resolves; the canonical Query data is never snapshot-rolled back
  on failure.
- **Subscription generation is the staleness boundary.** A stale SSE
  generation performs no patch, invalidate, notification, or navigation
  effect (see `useSSE` and ADR-0040).

If you find yourself reaching for a Zustand field that doesn't fit the
table above, the answer is almost always "add a React Query key" or
"this state belongs on the server." If you genuinely need a new
ephemeral slice, add it explicitly to `habitatStore.ts`'s composition
with a narrow responsibility and update ADR-0040.

Stale paths that should not be referenced:

- `src/store/boardStore.ts` — does not exist; the store is
  `src/store/habitatStore.ts` and holds only ephemeral slices.
- `src/components/board/` — does not exist; habitat components are
  under `src/components/habitat/`.
- `useBoard`, `useFeature`, `BoardTasksFilters`, `boardId`, `features`,
  `featureCount`, `columnPagination`, `setBoard`, `setColumns`,
  `appendColumnFeatures`, `setColumnLoadingMore`, `clearColumnPagination`
  — all removed by the Habitat State Ownership initiative; do not
  reintroduce them.
- `POST /boards/:boardId/features` — does not exist; canonical paths are
  `/habitats/:habitatId/missions` and `/missions/:id/move`
  (with `expectedVersion`).

### MCP (`packages/mcp`)

- **Tool definitions** in `src/tools/index.ts` — 22 tools served by the MCP server (orcy_instructions, orcy_pulse_instructions, orcy_wiki_instructions, orcy_habitat, orcy_habitat_mission, orcy_habitat_task, orcy_habitat_agent, orcy_suggest, orcy_worktree, orcy_habitat_message, orcy_pulse, orcy_habitat_subscription, orcy_review, orcy_learning, orcy_sprint, orcy_habitat_skill, orcy_notification, orcy_automation, orcy_wiki, orcy_triage, orcy_get_failure_context, orcy_get_workflow_context)
- **API client** in `src/api.ts` — `KanbanApiClient` class wraps REST calls
- **Types** in `src/types.ts` — mirrors API response types
- **Entry point** in `src/index.ts` — wires MCP SDK to tool implementations

### General

- 2-space indentation
- Single quotes for strings
- No unused imports (enforced by TypeScript strict)
- No `console.log` in production code — use `fastify.log` in API, proper error handling elsewhere
- No comments unless explaining "why" — code should be self-documenting

---

## Available Commands

```bash
# Development
corepack pnpm dev:api        # Start API with hot reload
corepack pnpm dev:ui         # Start UI with HMR
corepack pnpm dev:mcp        # Start MCP server

# Building
corepack pnpm build          # Build all packages
corepack pnpm build:api      # Build API only
corepack pnpm build:ui       # Build UI only
corepack pnpm build:mcp      # Build MCP only

# Testing
corepack pnpm test           # Run root script tests + all workspace package `test` scripts (no Playwright or opt-in scripts)
corepack pnpm test:api       # Run default API Vitest suite
corepack pnpm --filter @orcy/mcp test  # Run MCP tests
corepack pnpm --filter @orcy/ui test   # Run UI Vitest suite (jsdom default; e2e/** excluded)

# Type checking
corepack pnpm typecheck      # TypeScript --noEmit for all packages

# Linting
corepack pnpm lint           # Lint all packages

# Database
# corepack pnpm db:migrate  # Not needed — migrations run automatically on API startup
corepack pnpm db:seed        # Write sample data to canonical packages/api/orcy-dev.db (same file the dev API reads)
```

For test selection, placement and focused commands beyond the root scripts above, see [docs/TESTING.md](docs/TESTING.md) — start at the [outcome-based decision table](docs/TESTING.md#outcome-based-decision-table) and [Continuous Integration](docs/TESTING.md#continuous-integration) to confirm which named CI job runs a test.
For full-app route/auth harness rules and line-scoped exceptions, see [Canonical test harness rules](docs/TESTING.md#canonical-test-harness-rules).

---

## Adding a New Feature (Mission)

Missions are the habitat-level cards. Each mission contains tasks that agents work on.

1. **Create a mission** via `POST /habitats/:habitatId/missions` or the UI
2. **Add tasks** to the mission via `POST /missions/:id/tasks`
3. **Optionally decompose** using AI via `POST /missions/:id/decompose`
4. Mission status is **auto-derived** from child task states
5. Missions move through columns via `POST /missions/:id/move` (requires
   `expectedVersion`; returns `409 VERSION_CONFLICT` on mismatch)

## Moving a Mission or Reordering Columns

Mission drag and column reorder both rely on optimistic-concurrency contracts. Do not roll your own.

- **Mission move** — single-flight per mission, latest-target coalescing.
  Use `useMissionDragMove(habitatId)` from `packages/ui/src/hooks/useMissionDragMove.ts`.
  The hook owns the per-mission in-flight ref, dispatches the queued
  latest target with the previous successful response's authoritative
  version, and surfaces `409 VERSION_CONFLICT` distinctly (never as a
  generic network failure) via `notifyVersionConflict`.
- **Column reorder** — one atomic OCC operation. Use
  `POST /habitats/:habitatId/columns/reorder` with
  `{ expectedOrder, desiredOrder }`. The server validates both arrays
  cover the same unique columns, compares `expectedOrder` to the current
  order inside one transaction, and returns `409 VERSION_CONFLICT`
  (with the current order) before any writes. Do not loop over columns
  with sequential PATCH calls — the prior loop and its compensation
  requests are removed and an interleaved actor can no longer be
  overwritten by compensation.

---

## Adding a New API Endpoint

1. **Define the Zod schema** in `packages/api/src/models/schemas.ts`
2. **Add repository functions** in `packages/api/src/repositories/` if needed
3. **Add service logic** in `packages/api/src/services/` if needed
4. **Create the route handler** in `packages/api/src/routes/`
5. **Register the route** in `packages/api/src/index.ts` under the `/api` prefix
6. **Update the API client** in `packages/ui/src/api/index.ts`
7. **Update types** in `packages/ui/src/types/index.ts`
8. **Write tests** in `packages/api/src/test/`

---

## Adding a New MCP Tool Action

The MCP server uses a **consolidated dispatch pattern**. New actions are added to the appropriate dispatch handler:

1. **Define the action** in the dispatch handler (e.g., `packages/mcp/src/tools/task-dispatch.ts` for task actions)
2. **Add to `ALL_TOOLS`** in `packages/mcp/src/tools/index.ts`
3. **Add the API client method** in `packages/mcp/src/api.ts`
4. **Add the type** in `packages/mcp/src/types.ts`
5. **Write tests** in `packages/mcp/src/tools.test.ts`
6. **Update SKILL.md** and **docs/API.md** with the new action documentation

---

## Adding a Database Migration

> **Important:** The Drizzle TypeScript schema files are the **single source of truth** for table/column/index declarations. Migration SQL files are authored artifacts — never edit a released migration. For the complete workflow, see [`docs/DATABASE.md` — Schema Workflow](./docs/DATABASE.md#schema-workflow).

**Quick summary:**

1. Edit the Drizzle schema in `packages/api/src/db/schema/` (e.g., `board.ts`, `cicd.ts`)
2. Generate the migration: `cd packages/api && corepack pnpm drizzle-kit generate --name <descriptive_name>`
3. Review the emitted SQL, journal entry, and snapshot
4. Update `packages/api/src/test/schemaValidation.test.ts` if table/index counts changed
5. Run tests and the production-migration gate: `corepack pnpm --filter @orcy/api test && corepack pnpm -r typecheck && corepack pnpm lint && corepack pnpm --filter @orcy/api test:production-migration`

**Two initialization paths:**

- **Test DBs** (`initTestDb()`) use the SQL.js schema built from `meta/_journal.json` in entry order. Unjournaled files and explicitly guarded production-only migrations are skipped; SQL.js without FTS5 uses the test fallback.
- **Production DBs** (`initDb()`) use the staged SQLite migration runner and the same journal, with production enforcement and upgrade handling enabled.

**Common mistakes to avoid:**

- Don't regenerate or replace `0000_schema.sql` — it is a frozen consolidated baseline; generate a new migration instead
- Don't overwrite `_journal.json` with a fresh single-entry journal — it would recreate the production journal gap
- Don't add indexes only in migration SQL — they must be in the Drizzle schema too
- Don't delete `drizzle/meta/` — Drizzle needs the snapshots and journal for future diffs

---

## Pull Request Process

External contributors use a fork. Maintainers with repository write access may instead branch in `origin`; the owner's direct-push workflow is unchanged.

1. **Fork and clone the repository**, then add the canonical repository as `upstream`:

   ```bash
   git clone https://github.com/<your-account>/orcy.git
   cd orcy
   git remote add upstream https://github.com/waterworkshq/orcy.git
   ```

2. **Create a feature branch** from current `upstream/main`:

   ```bash
   git fetch upstream
   git switch -c feature/short-description upstream/main
   ```

3. **Make your changes** following the code conventions above.
4. **Run checks before pushing**:

   ```bash
   corepack pnpm typecheck
   corepack pnpm lint
   corepack pnpm test
   ```

5. **Push to your fork and open a PR** with a clear description of what changed and why.
6. **Wait for workflow approval if requested.** Workflow runs from all external contributors require owner approval before they start, including runs from repeat contributors and newly triggered runs.
7. **Prepare the PR for merge:** keep it up to date with `main`, pass every required CI check, resolve review conversations, and obtain one authoritative owner approval. New commits dismiss stale approvals and require a fresh review.

Only the owner can authoritatively approve or merge the PR. Approval feedback from other readers is welcome but does not provide merge authorization.

> **Maintainer note:** Run external code locally only in a clean environment without personal credentials, even when CI is green.

### Production-migration safety

Database changes carry mandatory safety checks. External contributions are verified in GitHub Actions before merge. Owner direct pushes to `main` retain local pre-push prevention and independent hosted verification after the push.

**Local prevention for owner direct pushes (pre-push hook).** Fork contributors do not need to install this hook to submit a PR. A checkout-local `.git/hooks/pre-push`
hook runs the focused migration suites before any push to `refs/heads/main`
and blocks the push on failure. The suites read the working tree of the
checkout the push starts from, so the hook runs them only when that checkout
is the commit being pushed: its `HEAD` is the proposed commit, it holds
nothing staged, modified, or untracked, and no tracked file is hidden from
`git status` by `skip-worktree` or `assume-unchanged` (a sparse checkout sets
the former). Anything else is blocked with the reason rather than tested
against content Git will not push: a commit that is not checked out, a
checkout with uncommitted or hidden files, a deletion, or a repository with no
working tree at all. A pass names the commit it verified, so a gate that
names none comes from a stale install. Ignored files (installed dependencies,
build output) are the checkout's own and are not rebuilt; the hosted workflow
below remains the clean-environment verification. The hook's source is
committed at `hooks/pre-push`; install it into your checkout with
`bash scripts/install-hooks.sh` — `.git/hooks/` is never tracked by git
itself, so installation is per-machine and idempotent. Until installed, an
owner's direct `main` push has only post-push CI as its hosted verification;
the configured owner bypass deliberately permits that push. Other branch pushes
are not gated by this hook.

**Editing CI workflows.** The repository's gitignore excludes dot-directories,
with a root-anchored exception for `.github/` (`!/.github/`): new workflow
files are visible to a plain `git add .github/workflows/<file>.yml` — no
`-f` needed.

Run the same suites on demand:

```bash
corepack pnpm --filter @orcy/api test:production-migration
```

**Hosted verification (GitHub Actions).** The
`production-migration` workflow (`.github/workflows/production-migration.yml`)
re-runs the same suites from a clean checkout on every `main` push and pull
request. For external PRs it is part of the required pre-merge verification;
for owner direct `main` pushes it remains post-push verification.

**Branch ruleset and merges.** The active ruleset on `main` blocks branch
deletion and non-fast-forward (`--force`) pushes. Pull requests into `main`
need one approving review, all review threads resolved, and the status checks
required by the `protect main` ruleset, including the exact-floor jobs
`Production migration gate (Node 24.24.0)` and
`Production migration gate (Node 26.15.0)`; the `protect main` ruleset is the
authoritative list of required checks. External PRs must also satisfy the
freshness requirements above. Only the owner's GitHub user has an always-on
bypass, preserving direct pushes and releases.

The owner may override CI only for a demonstrated flake or infrastructure
failure after attempting a rerun; the reason must be recorded in the PR.
Genuine code or test failures must not be overridden.

The focused suites cover:

- journal/disk migration completeness and timestamp ordering
- production-driver fresh-database initialization and seed completion
- v0.29 and legacy-ledger data-preserving upgrades
- prerelease 0053 marker reconciliation and one-shot reset behavior
- compiled installed-package startup from an empty database

This gate is stronger than `drizzle-kit check`, which missed the journal gap
that blocked the original release.

### PR Title Format

- `feat: add X` — new feature
- `fix: resolve Y` — bug fix
- `docs: update Z` — documentation
- `refactor: reorganize W` — code restructuring
- `test: add tests for V` — test additions
- `chore: update deps` — maintenance

**No internal ticket tags in commit/PR messages.** Commit and PR messages (subject AND body) must not carry internal ticket or candidate IDs (`CS-53`, `PLG-7`, `TG-18`, `IMP-1`, `T10B`, `ADR-004`, etc.). `git-cliff` regenerates `CHANGELOG.md` from commit subjects on every release, so subject tags leak into the public changelog; body tags are noise. Reference internal ticket/candidate IDs only in the linked issue/PR description, never in the commit message.

---

## Debugging Tips

### API debugging

- API logs use pino-pretty — all requests are logged with method, path, status, and duration
- Set `LOG_LEVEL=debug` for verbose output
- The development API's database is `packages/api/orcy-dev.db`: the development scripts resolve it as an absolute repo-anchored path via `scripts/dev-db-path.mjs`, so `pnpm dev`, `pnpm dev:api` and `pnpm db:seed` all share that one file. It is not the installed `~/.orcy/orcy.db` — set `DB_PATH` explicitly to open another database, or inspect it with any SQLite tool
- Use `GET /health` to verify the API is running
- Use `GET /api/habitats/:id` to inspect a habitat's complete active
  mission collection (this is the unpaginated board state).

### UI debugging

- React DevTools for component state
- TanStack Query DevTools for the React Query cache (in dev builds)
- Browser Network tab for SSE events (look at `/sse/habitats/:id/stream`)
- Zustand DevTools integration available via `zustand/middleware` for the
  ephemeral slices (presence, wipAlerts, notifications, recentSSEEvents);
  durable server data does not appear there

### MCP debugging

- The MCP server runs on stdio — errors go to stderr
- Test individual tools with the MCP client or direct API calls
- Set `ORCY_API_URL` to point to a running API instance
- Check `ORCY_API_KEY` and `ORCY_AGENT_ID` are valid

### Database inspection

```bash
# Using sqlite3 CLI (if installed) — the canonical development database (dev API and db:seed);
# an installed instance keeps its database at ~/.orcy/orcy.db
sqlite3 packages/api/orcy-dev.db ".tables"
sqlite3 packages/api/orcy-dev.db "SELECT * FROM tasks LIMIT 5;"

# Or use a GUI tool like DB Browser for SQLite
```

---

## Release Process

Releases are maintainer-only. Do not manually create tags or GitHub releases.

Preview a release with `corepack pnpm release:dry`. Maintainers use:

- `corepack pnpm release:patch` for patch releases
- `corepack pnpm release:minor` for minor releases
- `corepack pnpm release:major` for major releases

These commands use `release-it` to bump versions, generate the changelog, tag and push the release, and create the GitHub release. Every release requires hand-written operator notes at `docs/releases/vX.Y.Z.md` before running the release command. See `AGENTS.md` for the repository's release conventions.
