# Testing Guide

This document covers the testing strategy, how to run tests, and how to write new tests for Orcy.

---

## Runtime support matrix

Use stable **Node 24.x from 24.24.0 or 26.x from 26.15.0**. Choose the latest patch in either line and reinstall after changing Node. Other majors and prereleases are outside the contract. The same floors apply to contributors. The source installer builds the full workspace before deploying the installer with production dependencies, so a dev-only engine restriction can also break a fresh installation.

| Surface | Contract and checks |
| --- | --- |
| Installed API | Compiled JavaScript and the production SQLite driver. A production-only install isolates runtime dependencies. It cannot build the source tree. |
| Bootstrap and development | The root engine range and `install.sh` enforce the same floors in majors 24 and 26. The six non-UI workspace manifests state the same range and the UI has no engine field. Use the root contract. Both version files select 24. Corepack reads `pnpm@10.34.8`. The bootstrapper can use pinned npx and retries a failed frozen install without freezing. The checks below never use that fallback. |
| CI | `lint-and-tests.yml` runs typecheck, lint, API shards, workspace and Chrome controls on floating 24, with a native query on 24 and 26. `production-migration.yml` keeps both floating majors and adds both exact floors, with strict production and workspace installs, a production query and a jsdom dialog test at the floors. All four run migration and compiled startup. |
| Simulated DOM | `@orcy/ui → jsdom@31.3.0` is the test environment. It requires `^22.22.2 || ^24.15.0 || >=26.0.0`, which both floors satisfy. Compare globals, focus, computed styles, events and cleanup in the UI suite. |
| Browsers | No new minimum approved. Keep current CSS compatibility. The [Tailwind 4 requirements](https://tailwindcss.com/docs/compatibility) of Chrome 111, Firefox 128 and Safari 16.4 are candidates for maintainer review before any cutover. |

### Local evidence

Linux x64, 2026-12-12, public base `00b57d75`, Corepack pnpm 10.34.8. Each version had four independent frozen installs (production and workspace, each with engine enforcement off and on). The floor rows are the current minimum releases.

| Node | Modules ABI | Installs | Native query in production / workspace | API build and migration including compiled startup | UI build and jsdom Dialog |
| --- | ---: | --- | --- | --- | --- |
| 24.0.0 (below floor) | 137 | 4/4 | pass / pass | pass, 34/34 | pass, 20/20 |
| 24.22.1 (below floor) | 137 | 4/4 | pass / pass | pass, 34/34 | pass, 20/20 |
| 24.24.0 (floor) | 137 | 4/4 | pass / pass | pass, 34/34 | pass, 20/20 |
| 26.0.0 (below floor) | 147 | 4/4 | pass / pass | pass, 34/34 | pass, 20/20 |
| 26.13.1 (below floor) | 147 | 4/4 | pass / pass | pass, 34/34 | pass, 20/20 |
| 26.15.0 (floor) | 147 | 4/4 | pass / pass | pass, 34/34 | pass, 20/20 |

No engine refusals at the measured base, before this raise. In each strict installation, all declared Node ranges matched (150 of 449 installed production manifests declared one, 425 of 871 workspace manifests). Pre-build bin links warned about missing workspace output and pnpm skipped esbuild's install script. Builds succeeded without changing the allowlist. The 16 stubbed bootstrap preflight cases of that base passed per row, including its two floors, adjacent unsupported majors, release candidates, malformed and missing Node. These checks stop short of installing user services or testing an unfrozen retry.

### Reproduction

Select each exact Node above with Corepack available on PATH. The below-floor rows were measured under the range of that base; with the current range pnpm refuses their two strict installs below with `ERR_PNPM_UNSUPPORTED_ENGINE`, the expected result on a Node below the floors. Use a fresh source copy for each install below, with no parent workspace or shared native output. Disable pnpm's side-effects cache with `export npm_config_side_effects_cache=false`.

```sh
node -p '[process.version, process.versions.modules]'
corepack pnpm --version
corepack pnpm install --prod --frozen-lockfile
corepack pnpm install --prod --frozen-lockfile --config.engine-strict=true
corepack pnpm install --frozen-lockfile
corepack pnpm install --frozen-lockfile --config.engine-strict=true
```

After each install, inspect the installed manifests (the semver path below is specific to this lockfile). For a mismatch run `corepack pnpm -r why <package>` to record the introducing path. Run the native check in both dependency sets.

```sh
node <<'JS'
const fs = require('node:fs');
const semver = require('./node_modules/.pnpm/semver@7.8.6/node_modules/semver');
const files = fs.globSync('node_modules/.pnpm/*/node_modules/{*,@*/*}/package.json');
if (!files.length) throw Error('No installed packages found');
for (const file of files) {
  const {name, version, engines} = JSON.parse(fs.readFileSync(file));
  if (engines?.node && !semver.satisfies(process.version, engines.node)) {
    console.error(name, version, engines.node);
    process.exitCode = 1;
  }
}
JS
corepack pnpm --filter @orcy/api rebuild better-sqlite3
(cd packages/api && node -e '
  const db = new (require("better-sqlite3"))(":memory:");
  const row = db.prepare("SELECT 6*7 AS answer, sqlite_version() AS sqlite").get();
  db.close();
  require("node:assert/strict").equal(row.answer, 42);
  console.log(row, Object.keys(require.cache).filter(p => p.endsWith(".node")));
')
```

The default SQLite queries passed in the production and workspace installs with engine enforcement off. Those logs record the result but do not identify the loaded binary on each Node version. Check the path printed above before attributing a result to a packaged prebuild.

A separate forced source build in each strict production copy of that base returned 42 with SQLite 3.54.1 on all six versions. To reproduce it, use matching Node headers and the node-gyp bundled with the pinned pnpm. Select the compiled binding explicitly so a missing build fails the check.

```sh
gyp="${COREPACK_HOME:-$HOME/.cache/node/corepack}/v1/pnpm/10.34.8/dist/node_modules/node-gyp/bin/node-gyp.js"
(cd packages/api/node_modules/better-sqlite3 && node "$gyp" rebuild --release --force_build=1)
(cd packages/api && node -e '
  const path = require("node:path");
  const root = path.dirname(require.resolve("better-sqlite3/package.json"));
  const nativeBinding = path.join(root, "build/Release/better_sqlite3.node");
  const db = new (require("better-sqlite3"))(":memory:", { nativeBinding });
  const row = db.prepare("SELECT 6*7 AS answer, sqlite_version() AS sqlite").get();
  db.close();
  require("node:assert/strict").equal(row.answer, 42);
  console.log(process.version, nativeBinding, row);
')
```

Run the application checks in the full workspace.

```sh
corepack pnpm --filter '@orcy/api...' build
corepack pnpm --filter @orcy/api test:production-migration
corepack pnpm --filter @orcy/installer exec vitest run test/install-sh-bootstrap.test.ts -t 'supported Node.js preflight'
corepack pnpm --filter @orcy/ui build
corepack pnpm --filter @orcy/ui exec vitest run src/components/ui/Dialog.test.tsx
```

### Browser verification

The workspace CI job runs the runtime fixture in Chrome through `corepack pnpm --filter @orcy/ui test:e2e:habitat-controls`. The default application suite excludes this server-free fixture. Use the dedicated directory command below to run the same check in all three Playwright engines.

Local evidence on Linux x64, 2026-12-21 (versions exercised only, not a new support floor): Node 24.24.0, Corepack pnpm 10.34.8, Playwright 1.66.0, Chromium 160.0.8195.19, Firefox 162.0 and WebKit 27.2. WebKit on Linux also needs Playwright's host libraries (`playwright install-deps` requires elevated package installation); record missing host libraries as a matrix limitation rather than claiming that engine ran.

The isolated fixture builds through the repository `packages/ui/vite.config.ts` with its real `@tailwindcss/vite` plugin and production source scanning, overridden only to emit one self-contained JS chunk and one CSS asset for in-page injection. It fails before mounting if the CSS is not Tailwind 4 output, still has unresolved directives, or lacks required generated utilities (including light/dark fixture classes, focus ring and font aliases, and utilities from production components the fixture does not import). It then asserts that light and dark computed backgrounds are non-transparent and differ. The same guard is negatively tested against non-Tailwind CSS, a shell missing required utilities, and an unresolved import.

The fixture uses the real `useHabitatStore` theme slice and mounts the real production `App` for boot checks. It covers computed background color, `.dark`, stored `orcy_theme` and the store theme across toggles; focus visibility (computed input/button focus rings) and focus wrapping in both directions; Escape and focus return; keyboard Enter activation of the Add Column control; and an intercepted column creation POST payload echoed through the dialog's `onAdd` callback. Theme boot coverage uses the real production store and `App`: explicit stored `light` and `dark` selections are restored on load and reload without theme storage writes, while absent, invalid or inaccessible storage defaults to dark without rewriting storage. The theme slice hydrates from `orcy_theme` before first paint, `ThemeInitializer` synchronizes `html.dark` with the store instead of forcing or persisting a theme, explicit toggles persist one write, and session state replacement retains the current theme. Orcy still has no user-facing theme switch.

```sh
corepack pnpm --filter @orcy/ui exec playwright install chromium firefox webkit
corepack pnpm --filter @orcy/ui exec playwright test -c e2e/runtime --browser=all --workers=1
```

For each proposed minimum and the preceding release, record browser build and OS. Use real Safari on macOS as WebKit cannot certify Safari. In a disposable Habitat check dark styling and readable contrast, add a column, drag a Mission across columns and reload to check persistence. Open a dialog by keyboard, cycle Tab and Shift+Tab, press Escape and check focus returns. Exact browser boundaries and other OS/architecture combinations remain unverified.

**Proposed review rule.** Maintainers review the matrix on each new Current release, LTS promotion or incompatible dependency. Follow [the Node rollover policy](../CONTRIBUTING.md#supported-nodejs-versions). Require explicit approval before narrowing either floor or browser coverage. Publish upgrade instructions, align manifests, pins, preflight, workflows and install docs together, and repeat the matrix. Roll back incompatible tooling with its lockfile.

### Visual and interaction regression controls

`packages/ui/e2e/visual/` holds deterministic visual controls for the five #729 surface groups: Habitat board and Mission cards; Mission detail and settings; Dashboard and workflow graph; Wiki and rich text; and Agent registration plus mobile navigation. The fixture mounts the real UI components in a Vite browser bundle with disposable synthetic data and intercepted `/api` responses; no API, database, listening port or seeded database is used. Every surface is covered at 1440×900 desktop and 390×844 mobile, in dark (`.dark` on `<html>`) and light (no `.dark` class, matching the existing `themeSlice`) themes.

The fixture bundles through the repository `packages/ui/vite.config.ts` (including the real `@tailwindcss/vite` plugin and the app's production source base), overriding only the output for in-page injection: `base: "/"`, a single self-contained JS chunk and `write: false`. The harness fails the run if the generated CSS is missing Tailwind output, still contains unresolved `@tailwind`/`@import`/`@config`/`@source` directives, or lacks the safelisted font utilities and a production-source utility from a component the fixture does not import; tests also assert that generated utilities apply to computed styles in the DOM.

The harness fixes time with Playwright `page.clock.setFixedTime` at `2026-06-15T12:00:00.000Z`, pins UTC/`en-US`, emulates `prefers-reduced-motion: reduce`, waits for `document.fonts.ready` plus `document.fonts.check` for Manrope and Space Grotesk (the repository `public/fonts/*.woff2` files are served by the route stub), and uses `animations: "disabled"`, `caret: "hide"`, `scale: "css"`, `maxDiffPixels: 0` (threshold `0.2`). Each test pairs screenshots with computed style, focus, layout/overflow and real interaction checks: board horizontal/vertical scroll, truncation, badges, live pointer drag/drop or column switching; Mission task status, edit validation, tab reachability, stacked dialog Escape/focus return; chart contrast, tooltip contrast/content, DAG node geometry/connector alignment and gate panel; wiki headings/lists/links/code blocks and rich-text editor focus/toolbar; Agent registration form validation/success and mobile navigation touch targets/no-clipped-actions checks.

**Prerequisites and commands.** Run from the repository root with a supported Node 24 release and the repository's Corepack pnpm; frozen install and an `@orcy/shared` build are required because the fixture imports the same compiled workspace package as the app:

```sh
node -v
corepack pnpm --version
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @orcy/shared build

# Compare against a baseline directory. Missing or changed screenshots fail; nothing is written.
ORCY_VISUAL_BASELINE_DIR="/path/to/tailwind-3-baselines" \
ORCY_VISUAL_OUTPUT_DIR="$(mktemp -d)" \
  corepack pnpm --filter @orcy/ui exec playwright test \
    --config e2e/visual/playwright.visual.config.ts surfaces.visual.ts

# Typecheck the visual test files.
corepack pnpm --filter @orcy/ui exec tsc --noEmit -p e2e/visual/tsconfig.json

# Demonstrate drift detection without editing production CSS or shared baselines.
# If ORCY_VISUAL_BASELINE_DIR is set, the demo also verifies its hashes stay unchanged.
ORCY_VISUAL_BASELINE_DIR="/path/to/tailwind-3-baselines" \
  node packages/ui/e2e/visual/drift-demo.mjs
```

Ordinary runs set `updateSnapshots: "none"`, so baselines are never replaced automatically and Playwright's `-u`/`--update-snapshots` flags are rejected unless explicitly enabled. Baselines are not committed: `ORCY_VISUAL_BASELINE_DIR` defaults to the gitignored `packages/ui/e2e/visual/.baselines/tailwind-3` and is usually supplied explicitly per checkout. `ORCY_VISUAL_OUTPUT_DIR` defaults to a fresh unique directory per process; if set explicitly it must be new/empty and separate from the baseline directory so concurrent runs cannot collide. To capture into a fresh directory (after reviewing every expected difference), opt in explicitly; update mode requires an explicit baseline directory and refuses non-empty directories unless `ORCY_VISUAL_REPLACE_BASELINES=1` is also set:

```sh
ORCY_VISUAL_BASELINE_DIR="$(mktemp -d)" \
ORCY_VISUAL_OUTPUT_DIR="$(mktemp -d)" \
ORCY_VISUAL_UPDATE_BASELINES=1 \
  corepack pnpm --filter @orcy/ui exec playwright test \
    --config e2e/visual/playwright.visual.config.ts surfaces.visual.ts
```

**Reproducing the Tailwind 3 baseline.** The canonical v3 baseline was captured from commit `a3a943d4` (the visual-controls commit before the Tailwind 4 tooling merge). Build an isolated worktree at that commit and capture into a disposable baseline directory, then compare the current tree against it:

```sh
V3_ROOT="$(mktemp -d)"
V3_TREE="$V3_ROOT/orcy-v3"
V3_BASELINES="$V3_ROOT/baselines"
git worktree add --detach "$V3_TREE" a3a943d4
(
  cd "$V3_TREE"
  corepack pnpm install --frozen-lockfile
  corepack pnpm --filter @orcy/shared build
  ORCY_VISUAL_BASELINE_DIR="$V3_BASELINES" \
  ORCY_VISUAL_OUTPUT_DIR="$(mktemp -d "$V3_ROOT/output-XXXXXX")" \
  ORCY_VISUAL_UPDATE_BASELINES=1 \
    corepack pnpm --filter @orcy/ui exec playwright test \
      --config e2e/visual/playwright.visual.config.ts surfaces.visual.ts
)

# Compare the current branch against that captured v3 baseline (nothing written).
ORCY_VISUAL_BASELINE_DIR="$V3_BASELINES" \
ORCY_VISUAL_OUTPUT_DIR="$(mktemp -d)" \
  corepack pnpm --filter @orcy/ui exec playwright test \
    --config e2e/visual/playwright.visual.config.ts surfaces.visual.ts

git worktree remove --force "$V3_TREE"
```

Baseline PNG comparison uses the fixed Chrome/Linux x64/headless environment and bundled font files (`maxDiffPixels: 0`, threshold `0.2`); font rasterization can still vary with browser build, OS and installed fonts, so capture baselines in a matching environment when investigating screenshot pixels and regenerate them from commit `a3a943d4` rather than copying from another platform. Keep the shared v3 baseline read-only. When evaluating Tailwind 4, first run against the v3 baseline to list every screenshot/computed-style difference, then (only after reviewing and accepting each difference) capture a separate fresh v4 baseline directory with `ORCY_VISUAL_BASELINE_DIR=<fresh-dir> ORCY_VISUAL_OUTPUT_DIR=<fresh-dir> ORCY_VISUAL_UPDATE_BASELINES=1 ...`.

The drift demo leaves `packages/ui/src/styles/design-system.css` untouched: it captures a disposable baseline for the Mission desktop dark surface in an OS temporary directory, creates two disposable mutated copies of the stylesheet (`--primary` proves screenshot mismatch; `--on-surface` proves computed-style failure), passes each through `ORCY_VISUAL_DRIFT_CSS_FILE` to the fixture build, verifies that no tracked source or shared baseline (when `ORCY_VISUAL_BASELINE_DIR` is supplied) changed, and reruns the unmodified tree against the disposable baseline expecting pass. It therefore works before v4 parity is complete and never writes the shared read-only baseline; logs stay in its unique temporary scratch directory. No dependency or manifest changes were made for these controls; they use the already-declared `@playwright/test` 1.66.0, Vite 8 and workspace packages.

**Limits and remaining gaps (recorded on Tailwind 3, base `38df4621`):**

- Chromium only through system Chrome (`channel: "chrome"`, Linux x64, headless, device scale 1). Firefox, WebKit and real Safari are not exercised here; there is no touchscreen gesture coverage, and the tests use mounted components with mocked HTTP rather than the production `/app/` server, SSE or a seeded database. `page.clock.setFixedTime` fixes `Date` but not timers; Recharts' requestAnimationFrame animation is waited out before screenshots.
- Light theme is the absence of `.dark`; the design-system tokens are dark-first, so most surfaces are identical between themes (board release badges and wiki/rich-text links differ and are asserted). Theme persistence across reload is not part of this suite.
- Pre-existing visual gaps pinned or documented rather than fixed here (production source was out of scope): mobile board uses `ColumnSwiper` with a `flex-1 overflow-y-auto` child inside a non-flex `overflow-hidden` wrapper, so tall mobile columns clip instead of scrolling at 390×844 (desktop horizontal/vertical scrolling works); the 17-tab Habitat Settings strip overflows the 512px dialog horizontally (all tabs remain keyboard-focusable and activatable, pinned by the keyboard test and settings screenshot); legacy `hsl(var(--...))` declarations in `RichTextEditor.css` and workflow DAG SVG colors are invalid against the hex CSS custom properties, leaving rich-text wrapper/background styling and unsatisfied/failed DAG edge/node colors unresolved/unpainted (only satisfied edge/primary chart contrast is asserted); `--badge-*` pie slices sit around a 2:1 contrast floor (asserted ≥2); Agent dialog controls are 36–39px high (asserted ≥36, below the 44px touch guideline); settings tabs mount hidden panels' queries and require the fixture mocks to cover them.
- These controls start with screenshots only; they are not yet wired into a CI job or the default Playwright config (the dedicated config matches `*.visual.ts` so the shared e2e config does not collect them).

## Testing Strategy

| Layer | Framework | Location | Count |
|-------|-----------|----------|-------|
| API unit tests | Vitest | `packages/api/src/test/` | 201 files, ~3292 tests (+ 3 perf benchmarks run separately) |
| MCP unit tests | Vitest | `packages/mcp/src/__tests__/` | 29 files, ~508 tests |
| UI unit tests | Vitest | `packages/ui/src/` | 119 files, ~1477 tests |
| E2E tests | Playwright | `packages/ui/e2e/` | 1 spec |

### Test Pyramid

```
     ╱  E2E  ╲           ← Playwright (browser automation)
    ╱─────────╲
   ╱  API Unit ╲         ← Vitest (services, repos, state machine)
  ╱─────────────╲
 ╱  MCP Unit     ╲       ← Vitest (tool handlers)
╱─────────────────╲
```

---

## Running Tests

On a fresh checkout, the root test scripts and the CLI, UI, Daemon, MCP, and API test entry points build missing Shared output. The API suite also checks the Daemon and API builds, and the CLI build when a selected test file uses the built CLI. The helper checks compiled JavaScript and declarations for production TypeScript sources before reusing output. After editing `@orcy/shared` or `@orcy/daemon`, rebuild it (`corepack pnpm --filter @orcy/shared build`, likewise for `@orcy/daemon`) before running tests in a package that consumes it.

### All tests

```bash
pnpm test
```

### API tests only

```bash
pnpm test:api
# or
pnpm --filter api test
```

### MCP tests only

```bash
pnpm --filter mcp test
```

### UI tests

```bash
pnpm --filter ui test
```

### E2E tests

```bash
# Prerequisites: API and UI must be built
pnpm build:api
pnpm build:ui

# Run E2E tests (starts API and UI servers automatically)
node run-e2e.js
# or
cd packages/ui && pnpm exec playwright test
```

### Type checking

```bash
pnpm typecheck
```

### Linting

```bash
pnpm lint
```

---

## API Unit Tests

### Test Files

| File | Tests | Coverage |
|------|-------|----------|
| `packages/api/src/test/claim.test.ts` | Task lifecycle and claiming | Valid and invalid transitions, terminal states and claim rules |

### Running with verbose output

```bash
pnpm --filter api test -- --reporter=verbose
```

### Running a single test file

```bash
pnpm --filter @orcy/api exec vitest run src/test/claim.test.ts
```

### Running tests matching a pattern

```bash
pnpm --filter api test -- --grep "claim"
```

---

## Writing API Tests

### Test Database Setup (read this before writing a test)

Every API test that touches the database follows one convention — call `initTestDb()` in `beforeEach` and `closeDb()` in `afterEach`. This gives each test a fresh, isolated in-memory SQLite database (schema + seeded admin user + global templates):

```typescript
import { initTestDb, closeDb } from "../db/index.js";

beforeEach(async () => {
  await initTestDb();
});

afterEach(() => {
  closeDb();
});
```

**How `initTestDb()` stays fast (the snapshot model).** It used to rebuild the schema and re-bcrypt the seed user on every call (~97ms/test, which made the suite take ~190s). It now caches three things in `packages/api/src/db/index.ts`:

1. **`_adminHash`** — the bcrypt hash of the seed admin password, computed once. Safe to cache because it's only ever compared via `bcrypt.compare`, and bcrypt salts are embedded in the hash string.
2. **`_sqlFactory`** — the initialized sql.js WASM module, so WASM isn't recompiled per call.
3. **`_snapshot`** — bytes of a freshly-built + seeded DB. The first call in a file does the full migration + seed and captures the snapshot via `db.export()`; every subsequent call restores via `new SQL.Database(_snapshot)` (a cheap memcpy). Vitest isolates the module registry per file, so the snapshot is naturally scoped per file — the first test in a file pays the cold build, the rest restore from the snapshot.

This took the suite from ~190s to ~12s. **Do not** "optimize" by moving `initTestDb` to `beforeAll`, clearing the caches per test, or reverting to per-test migrations — all of these reintroduce the huge overhead.

**The `foreign_keys` gotcha.** `PRAGMA foreign_keys = ON` (set by the migrations, required for `ON DELETE CASCADE` to fire) is a *connection-level* pragma and is **not** stored in the DB snapshot bytes. `initTestDb()` re-enables it explicitly on every restored connection. If you ever add another DB-creation path for tests, set the pragma after opening the connection or cascade-delete tests will silently break.

### Test Structure

Tests use Vitest with `describe`/`it` blocks:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';

describe('MyFeature', () => {
  beforeEach(() => {
    // Reset state, reseed database, etc.
  });

  it('should do something', () => {
    const result = myFunction();
    expect(result).toBe(expected);
  });
});
```

### Testing Service Functions

Services can be tested directly since they operate on the SQLite database. `initTestDb()` already gives each test a clean schema + seeded admin user, so you only need to insert the specific rows your test exercises:

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initTestDb, closeDb } from '../db/index.js';
import * as habitatRepo from '../repositories/habitat.js';
import * as columnRepo from '../repositories/column.js';
import * as missionRepo from '../repositories/mission.js';
import * as agentRepo from '../repositories/agent.js';
import { createTask, claimTask } from '../services/taskService.js';

describe('Task claiming', () => {
  beforeEach(async () => {
    await initTestDb(); // fresh DB, no manual clearing needed
  });
  afterEach(() => closeDb());

  function seedTask() {
    const habitat = habitatRepo.createHabitat({ name: 'Test habitat' });
    columnRepo.createColumn({ habitatId: habitat.id, name: 'Todo', order: 0 });
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      title: 'Test mission',
      createdBy: 'test-user',
    });
    return createTask({
      missionId: mission.id,
      title: 'Test task',
      createdBy: 'test-user',
    });
  }

  function seedAgent(name: string) {
    return agentRepo.createAgent({
      name,
      type: 'claude-code',
      domain: 'fullstack',
    }).agent;
  }

  it('should claim a pending task', () => {
    const agent = seedAgent('agent-1');
    const task = seedTask();

    const result = claimTask(task.id, agent.id);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.task.status).toBe('claimed');
      expect(result.task.assignedAgentId).toBe(agent.id);
    }
  });

  it('should reject double-claiming', () => {
    const firstAgent = seedAgent('agent-1');
    const secondAgent = seedAgent('agent-2');
    const task = seedTask();
    claimTask(task.id, firstAgent.id);
    const result = claimTask(task.id, secondAgent.id);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.reason).toBe('already_claimed');
    }
  });
});
```

### Testing with Mocked SSE

When testing services that broadcast SSE events, you can mock the broadcaster:

```typescript
import { vi } from 'vitest';
import { sseBroadcaster } from '../sse/broadcaster.js';

vi.mock('../sse/broadcaster.js', () => ({
  sseBroadcaster: {
    publish: vi.fn(),
    subscribe: vi.fn(() => vi.fn()),
  },
}));
```

---

## MCP Unit Tests

### Structure

MCP tests mock the `KanbanApiClient` and test tool handler functions:

```typescript
import { describe, it, expect, vi } from 'vitest';
import { boardClaimTask } from '../src/tools.js';
import type { KanbanApiClient } from '../src/api.js';

function createMockClient() {
  return {
    listTasks: vi.fn(),
    claimTask: vi.fn(),
    startTask: vi.fn(),
    // ... other methods
  } as unknown as KanbanApiClient;
}

describe('board_claim_task', () => {
  it('returns success when claim succeeds', async () => {
    const client = createMockClient();
    client.claimTask.mockResolvedValue({ success: true, task: { id: 'task-1' } });

    const result = await boardClaimTask(client, { taskId: 'task-1' });
    expect(result.success).toBe(true);
    expect(client.claimTask).toHaveBeenCalledWith('task-1');
  });
});
```

### Key patterns

- Each tool has its own `describe` block
- Use `createMockClient()` to create a fresh mock for each test
- Test both success and failure paths
- Verify the correct API client method is called with correct arguments

---

## E2E Tests

### Setup

E2E tests use Playwright with a Chromium browser. The test config (`packages/ui/playwright.config.ts`) automatically starts the API and UI servers.

### Running

```bash
node run-e2e.js
```

The API port defaults to 3000. Select another port with `--api-port <port>`
(an exported `PORT` has the same effect; the flag wins when both are set):

```bash
node run-e2e.js --api-port 4100
```

The runner resolves the port once, before anything starts, and exports it for
the whole run — API startup, its `/health` readiness poll, the Playwright
`webServer` configuration and the Vite dev/preview `/api` + `/sse` proxies all
target the same endpoint. A healthy service on an unrelated port cannot satisfy
readiness for the selected port. The runner and standalone Playwright config
both reserve port 5173 for the UI and reject selecting it for the API before
starting either server. The standalone config reads the same `PORT` variable.
The seeded harness below keeps its own dedicated ports.

This wrapper requires POSIX process groups and refuses to run on Windows. It
cleans up the servers it starts and descendants that remain in their process
groups; descendants that create a separate session are outside that boundary.
The standalone Playwright and seeded harnesses have their own server lifecycle.

### Seeded Learning Loop flow (isolated harness)

The complete Learning Loop browser flow (policy enable → dry run → ensure run → accept/reject review → reload durability) runs under a dedicated config that owns every resource it touches — separate ports (API 3147 / UI preview 5147, `reuseExistingServer: false`), a per-invocation `mkdtemp` run root under the OS temp dir for its database (removed by the global teardown; no shell `rm`), and the global feature opt-in set only in the harness's API env.

```bash
# Prereqs: workspace builds (api serves dist/index.js, ui preview serves dist/);
# shared + daemon are built first — the api build/runtime imports their dist;
# plus Google Chrome — the dedicated config pins Playwright channel "chrome"
# (no additional Playwright browser download is needed).
corepack pnpm --filter @orcy/shared build
corepack pnpm --filter @orcy/daemon build
corepack pnpm --filter @orcy/api build
corepack pnpm --filter @orcy/ui build

corepack pnpm --filter @orcy/ui test:e2e:seeded
```

Honest boundary: review-queue/detail/decision operations are exercised through the live HTTP contract (Playwright's request context via the UI proxy) because no review UI is mounted; the browser drives the mounted settings controls (policy toggle, dry run, ensure, run history). See `packages/ui/playwright.seeded.config.ts` and `packages/ui/e2e/learning-loop-seeded.spec.ts`.

Harness safety and types are guarded independently of any browser run:

```bash
# Hostile-env proof: a preset ORCY_SEEDED_E2E_RUN_ROOT / DB_PATH / HOME /
# TEST_WORKER_INDEX cannot steer the run root or DB path; a hostile
# HOST=0.0.0.0 / NODE_ENV=production cannot steer the API child env; every
# config evaluation gets a fresh non-empty mkdtemp root, and a config
# returning an untrusted root is rejected before any cleanup tracking;
# teardown refuses every target outside the owned mkdtemp shape — a direct
# child of the OS temp dir whose name carries the exact `orcy-seeded-e2e-`
# prefix plus a unique suffix. That is a shape check on harness-internal
# metadata, not an ownership proof for arbitrary prefixed dirs; it deletes
# exactly the owned root, leaving siblings intact. The suite also probes
# Playwright discovery with `--list` (no servers booted): the default config
# collects neither seeded harness file, the dedicated config collects exactly
# the seeded spec (one test in one file), and the run root that probe
# allocates is deleted even when the CLI or an assertion fails.
corepack pnpm --filter @orcy/ui test:e2e:seeded:safety

# Typecheck the harness files (excluded from the src/ tsconfig by design).
corepack pnpm --filter @orcy/ui typecheck:e2e
```

### Writing E2E Tests

```typescript
import { test, expect } from '@playwright/test';

test.describe('Feature Name', () => {
  test('should do something', async ({ page }) => {
    await page.goto('/habitats/habitat-id');

    // Interact with the page
    await page.getByRole('button', { name: 'New Task' }).click();

    // Assert state
    await expect(page.getByText('Task created')).toBeVisible();
  });
});
```

### Debugging E2E Tests

Run these commands from the repository root.

```bash
# Run with headed browser
pnpm --dir packages/ui exec playwright test --headed

# Run with Playwright Inspector
pnpm --dir packages/ui exec playwright test --debug

# Generate trace for failed tests (already configured)
pnpm --dir packages/ui exec playwright test --trace on
```

---

## Test Patterns

Battle-tested idioms used across the codebase. Each snippet is pulled from a real test file.

### Module-Level Mocking with `vi.hoisted()`

**When to use:** You need a mock accessible inside a `vi.mock()` factory (factories run at hoist time, before imports).

**How:** `vi.hoisted()` runs its callback at hoist time so the returned object is visible inside `vi.mock()` factories.

```typescript
const mocks = vi.hoisted(() => ({
  agentService: { createAgent: vi.fn() },
  taskService: { claimTask: vi.fn() },
  daemonRepo: { createDaemon: vi.fn(), updateDaemonHeartbeat: vi.fn() },
}));
vi.mock("../services/agentService.js", () => mocks.agentService);
vi.mock("../services/tasks/index.js", () => mocks.taskService);
vi.mock("../repositories/daemon.js", () => mocks.daemonRepo);
```

Used by: [`packages/api/src/test/daemonRoutes.test.ts`](../packages/api/src/test/daemonRoutes.test.ts), [`packages/api/src/test/boardService.test.ts`](../packages/api/src/test/boardService.test.ts), [`packages/daemon/test/poll-loop.test.ts`](../packages/daemon/test/poll-loop.test.ts) — 50+ files use this.

### React Component Testing (jsdom + Testing Library)

**When to use:** Testing React components without a browser.

**How:** A `// @vitest-environment jsdom` pragma enables the DOM, then `@testing-library/react` drives the component through `render` / `screen` / `fireEvent` / `waitFor`.

```tsx
// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

it('renders username and password input fields', () => {
  render(<LoginForm onSubmit={vi.fn()} error={null} />, { wrapper: MemoryRouter });
  expect(screen.getByLabelText('Username')).toBeInTheDocument();
  expect(screen.getByLabelText('Password')).toBeInTheDocument();
});
```

Used by 107 test files under `packages/ui/src/`, e.g. [`LoginForm.test.tsx`](../packages/ui/src/components/auth/LoginForm.test.tsx).

### Mock Builder with Partial Overrides

**When to use:** Testing pure functions that take complex collaborator objects (managers, strategies, clients).

**How:** A `makeX(overrides?: Partial<IX>)` helper returns a fully-populated mock with sensible defaults; spread `...overrides` on top to mutate only the fields under test.

```typescript
function makeManager(overrides?: Partial<ISessionManager>): ISessionManager {
  return {
    activeCount: 0,
    activeSessions: [],
    getSession: () => undefined,
    startSession: vi.fn().mockResolvedValue({} as never),
    terminateSession: vi.fn(),
    shutdownAll: vi.fn(),
    ...overrides,
  };
}
```

Used by: [`daemon-poll.test.ts`](../packages/shared/src/__tests__/daemon-poll.test.ts), [`poll-loop.test.ts`](../packages/daemon/test/poll-loop.test.ts), [`taskSuggestion.test.ts`](../packages/api/src/test/taskSuggestion.test.ts) — 20+ files.

### Interface Compliance Testing

**When to use:** Verifying that a class genuinely conforms to a shared interface contract (catches drift between implementation and `@orcy/shared` types).

**How:** Compile-time `expectTypeOf<Impl>().toMatchTypeOf<IInterface>()` plus runtime method-surface checks (`typeof instance.method === 'function'`).

```typescript
it("satisfies ISessionManager at compile time", () => {
  expectTypeOf<SessionManager>().toMatchTypeOf<ISessionManager>();
});

it("exposes all ISessionManager methods", () => {
  const sm = new SessionManager({ sessionUpdater: mockUpdater, apiUrl: "", dataDir: "/tmp", sessionTimeoutSeconds: 60 });
  expect(typeof sm.getSession).toBe("function");
  expect(typeof sm.terminateSession).toBe("function");
  expect(typeof sm.shutdownAll).toBe("function");
});
```

Used by: [`interface-compliance.test.ts`](../packages/daemon/test/interface-compliance.test.ts), [`factory.test.ts`](../packages/daemon/test/factory.test.ts), [`daemon-seam.test.ts`](../packages/daemon/test/daemon-seam.test.ts).

### Route Capture / Handler Isolation

**When to use:** Testing Fastify route handlers without spinning up an HTTP server.

**How:** A `captureRoutes()` helper builds a fake `FastifyInstance` whose `.post()` / `.patch()` methods record `{ handler, preHandler }` pairs by path. Tests then extract a handler by path and invoke it directly.

```typescript
function captureRoutes(): Map<string, { handler: Function; preHandler?: any[] }> {
  const routes = new Map<string, { handler: Function; preHandler?: any[] }>();
  const fake = {
    post: vi.fn((path, opts, handler?) => routes.set(`POST ${path}`, { handler: handler ?? opts, preHandler: opts?.preHandler })),
    patch: vi.fn((path, opts, handler?) => routes.set(`PATCH ${path}`, { handler: handler ?? opts })),
    get: vi.fn(), delete: vi.fn(), put: vi.fn(),
  } as unknown as FastifyInstance;
  daemonRoutes(fake);
  return routes;
}
```

Used by: [`daemonRoutes.test.ts`](../packages/api/src/test/daemonRoutes.test.ts), [`effortRoutes.test.ts`](../packages/api/src/test/effortRoutes.test.ts), [`codeEvidenceRoutes.test.ts`](../packages/api/src/test/codeEvidenceRoutes.test.ts), [`auditBundleRoutes.test.ts`](../packages/api/src/test/auditBundleRoutes.test.ts) — 6+ route test files.

### Workflow Gate Evaluation Tests (v0.20)

**When to use:** Testing gate satisfaction logic per gate type, join spec evaluation, and idempotency of gate updates.

**How:** Mock the transition emitter's `onTransition` hook to capture the subscriber, then invoke it with controlled event payloads. Verify gate rows transition from `satisfied = false` to `satisfied = true` exactly once.

```typescript
// Capture the subscriber via mocked onTransition
const hooks: TransitionHook[] = [];
vi.mock("../services/tasks/transition-emitter.js", () => ({
  onTransition: (hook: TransitionHook) => { hooks.push(hook); return () => {}; },
}));

// Fire a transition and check gate state
hooks[0]({ taskId: "task-1", action: "completed", habitatId: "h1", /* ... */ });
expect(gate.satisfied).toBe(true);

// Fire again — idempotent (no error, no duplicate update)
hooks[0]({ taskId: "task-1", action: "completed", habitatId: "h1", /* ... */ });
expect(updateCallCount).toBe(1);
```

Used by: [`workflowService.test.ts`](../packages/api/src/test/workflowService.test.ts), [`workflowServiceRecovery.test.ts`](../packages/api/src/test/workflowServiceRecovery.test.ts), [`workflowServiceRedemption.test.ts`](../packages/api/src/test/workflowServiceRedemption.test.ts), [`workflowGateEvaluator.test.ts`](../packages/api/src/test/workflowGateEvaluator.test.ts).

**Evaluator unit tests (v0.26.0):** Pure function tests for `WorkflowGateEvaluator` — no DB, no mocks beyond a stub `GateConditionChecker`. Test action-to-gate-type mapping, signal/automation matching logic, condition-false skip, and the universal satisfied-skip rule. These complement the integration tests above by exercising matching logic in isolation.

**Per-gate-type patterns:**
- `on_complete` → fire `completed` action on upstream task
- `on_approve` → fire `approved` action
- `on_signal` → fire `onPulseCreated` with matching `signalType` + `matchConfig`
- `on_manual` → call `manualUnblockGate()` directly
- `on_fail` → fire `failed`/`rejected`/`released` action; verify recovery task spawned

**Join spec tests:** `all_of` (all gates must fire), `any_of` (any one), `n_of(k)` (quorum threshold). Test with `evaluateJoin(totalGates, satisfiedGates, config)` pure function directly.

### Recovery Lifecycle Integration Tests (v0.20)

**When to use:** Testing end-to-end recovery spawning, redemption, and depth cap enforcement.

**How:** Use real in-memory SQLite (`initTestDb`) + real `attachWorkflow` + real `initWorkflowService()` + `emitTransition()` to fire the real handler end-to-end. The heavy-mocking pattern from unit tests doesn't work for integration tests that need real DB + real recovery spawning.

```typescript
const db = await initTestDb();
const workflow = attachWorkflow(missionId, habitatId, definition, {}, "test");
initWorkflowService();

// Fire the real transition — triggers the full handler chain
emitTransition("failed-task-id", "failed", habitatId, { reason: "API timeout" });

// Verify recovery task spawned
const recoveryTask = db.select().from(tasks).where(eq(tasks.title, "Investigate Test Task failure")).get();
expect(recoveryTask).toBeDefined();
expect(recoveryTask!.status).toBe("pending");
```

**Depth cap test:** Create a gate with `recoveryDepth = 2`, fire failure event, verify NO recovery task spawned and `workflow.recovery_unrecoverable` notification emitted.

**Redemption test:** Approve the recovery task, verify original failed task's downstream `on_complete`/`on_approve` gates satisfied and `failureContexts.resolvedAt` set with `resolutionKind = "redeemed"`.

Used by: [`workflowServiceRecovery.test.ts`](../packages/api/src/test/workflowServiceRecovery.test.ts), [`workflowServiceRedemption.test.ts`](../packages/api/src/test/workflowServiceRedemption.test.ts), [`workflowAuditNotifications.test.ts`](../packages/api/src/test/workflowAuditNotifications.test.ts).

### Self-Reporting Flow Tests (v0.20)

**When to use:** Testing the end-to-end experience signal flow: MCP tool → API → pulse storage → skill ingestion.

**How:** Test the MCP `pulsePost` tool with `signalType: "experience"` + `experience` param, verify metadata auto-stamping, then verify `habitatSkillService.ingestExperienceSignal` routes the signal to the correct skill category.

```typescript
// MCP tool stamps metadata.implicit, metadata.experience, metadata.timing
await pulsePost(client, {
  signalType: "experience",
  experience: "stuck",
  taskId: "task-1",
  subject: "Confused by the auth middleware",
});

// Skill ingestion maps category → skill type
// stuck → pitfall, surprised → domain_knowledge, smooth → pattern
expect(skillSignal.skillCategory).toBe("pitfall");
expect(skillSignal.sourceSignalType).toBe("experience");
```

**Category mapping tests:** All 7 categories (`stuck`, `confused`, `backtrack`, `surprised`, `ambiguous`, `sidetracked`, `smooth`) map correctly. Note: `sidetracked → anti_patterns`.

Used by: [`pulse-experience.test.ts`](../packages/mcp/src/__tests__/tools/pulse-experience.test.ts), [`habitatSkillExperience.test.ts`](../packages/api/src/test/habitatSkillExperience.test.ts), [`failureContextService.test.ts`](../packages/api/src/test/failureContextService.test.ts).

### Performance Benchmark Tests (v0.20)

**When to use:** Verifying that workflow gates add zero measurable overhead to the claim path and that subscriber cost is negligible for non-workflow tasks.

**How:** Time `claimTask` with and without workflow gates on a large gate set (100 gates). Measure `FailureBundle` construction time. The benchmarks use `performance.now()` deltas.

**Results (from workflow performance verification):**
- Claim path overhead: zero measurable on SQLite (the EXISTS subquery is indexed)
- FailureBundle construction: ~1.2ms average (20 events + 50 signals + 10 retries)
- Subscriber early-filter: near-zero (single indexed lookup: "is this task in an active workflow?")

**Not part of the default `test` run.** These are absolute-latency benchmarks whose assertions flake under parallel/CPU-contended execution (local dev or CI). They live in `packages/api/src/test/perfWorkflow.test.ts` and are **excluded** from `pnpm test` (via the `test` script's `--exclude` flag). Run them explicitly and serially:

```bash
pnpm --filter api test:perf
```

Used by: [`perfWorkflow.test.ts`](../packages/api/src/test/perfWorkflow.test.ts).

**Key insight:** The `areAllWorkflowGatesSatisfied` guard uses an EXISTS subquery indexed on `downstream_task_id`, making it O(log n) regardless of gate count. Non-workflow tasks skip the query entirely (no rows in `task_workflow_gates`).

---

## Test Configuration

### Vitest Configuration

Use each package's `test` script so its filters and build setup apply. Keep Vitest on one version across the workspace. The lockfile resolves it under more than one snapshot key, because the UI package's vite takes `jiti` 1.x through `@vitejs/plugin-react`, the other packages' vite takes `jiti` 2.x, and the root differs from the packages by the `@types/node` patch version; that is accepted — every key is the same Vitest release, so a peer-line rewrite in the lockfile alone is not a served-behavior regression, and no override forces one instance. The workspace declares no coverage provider and no script runs coverage. The lockfile still resolves `@vitest/coverage-v8` as Vitest's optional peer, because pnpm keeps a locked optional peer in an incremental install and only a lockfile built from scratch drops it. To see the keys, run `grep -nE "^  vitest@[0-9.]+\(" pnpm-lock.yaml` (the package entry ends in a colon and stays out).

- Vitest 5 matches `-t` against the full name joined with ` > `. Interpolated strings in `$field` titles no longer include surrounding quotes. For a single test, pass its package-relative path and declaration line, e.g. `corepack pnpm --filter @orcy/api test src/test/scheduledTaskHistoryUpgrade.test.ts:260`. The build coordinator selects the file and Vitest selects the test within it.
- Use `{ concurrent: false }` for suites that require serial execution. Mock call history clears before each test. Keep hoisted mocks at module scope and await asynchronous assertions.
- In jsdom tests, import `@testing-library/jest-dom/vitest` for DOM matchers. Use `vi.stubGlobal` for getter-only globals such as `localStorage` and call `vi.unstubAllGlobals()` in `afterEach`.

**API package (`packages/api`):**

- **Parallelism:** `fileParallelism` defaults to `true` (vitest's default). Files run concurrently, which is why the snapshot-based `initTestDb()` matters — vitest isolates the module registry per file, so each file's `_drizzleDb` singleton is independent and the snapshot is scoped per file. No need to disable parallelism.
- **Perf benchmarks excluded from the default run:** `pnpm test` excludes `src/test/perfWorkflow.test.ts` (via the `test` script's `--exclude` flag) because its timing assertions flake under parallel CPU contention. Run it serially with `pnpm --filter api test:perf`.
- **Why no `setupFiles`:** the test-DB setup lives inside `initTestDb()` itself (see [Test Database Setup](#test-database-setup-read-this-before-writing-a-test)) rather than a global setup file, so each test file remains self-contained and the snapshot cache is scoped correctly per file.

### Playwright Configuration

Located at `packages/ui/playwright.config.ts`:

- Test directory: `./e2e`
- Browser: Chromium only
- Workers: 1 (sequential)
- Auto-starts API and UI servers for tests

---

## Continuous Integration

### Recommended CI Pipeline

```yaml
# Example GitHub Actions workflow
name: CI
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v7
        with:
          node-version: '24'
      - run: |
          corepack enable
          corepack prepare "$(node -p "require('./package.json').packageManager")" --activate
      - run: pnpm install --frozen-lockfile
      - run: pnpm typecheck
      - run: pnpm lint
      - run: pnpm test
```
