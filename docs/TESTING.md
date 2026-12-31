# Testing Guide

This document covers the testing strategy, how to run tests, and how to write new tests for Orcy.

---

## Runtime support matrix

Use stable **Node 24.x from 24.24.0 or 26.x from 26.15.0**. Choose the latest patch in either line and reinstall after changing Node. Other majors and prereleases are outside the contract. The same floors apply to contributors. The source installer builds the full workspace before deploying the installer with production dependencies, so a dev-only engine restriction can also break a fresh installation.

| Surface | Contract and checks |
| --- | --- |
| Installed API | Compiled JavaScript and the production SQLite driver. A production-only install isolates runtime dependencies. It cannot build the source tree. |
| Bootstrap and development | The root engine range and `install.sh` enforce the same floors in majors 24 and 26. The six non-UI workspace manifests state the same range and the UI has no engine field. Use the root contract. Both version files select 24. Corepack reads `pnpm@10.34.8`. The bootstrapper can use pinned npx and retries a failed frozen install without freezing. The checks below never use that fallback. |
| CI | `lint-and-tests.yml` runs typecheck, oxlint, two default API shards on Node 24 (`--maxWorkers=4`, excluding the seven `test:production-migration` files derived from `packages/api/package.json` via `scripts/production-migration-files.mjs`), seven `workspace-part (...)` legs (root scripts, UI Vitest, CLI, installer, MCP/daemon/shared, Chrome habitat controls, serial extraction concurrency) aggregated under required `Workspace tests (Node 24)`, plus `Native compatibility (Node 26)` which rebuilds `better-sqlite3` and runs a native query (not the API Vitest suite — its API build/test steps are `if: matrix.shard`). `production-migration.yml` runs `test:production-migration` on floating 24/26 and exact floors 24.24.0/26.15.0, plus floor-only strict production-install native smoke and jsdom `Dialog.test.tsx`. Required contexts come from the `protect main` ruleset. |
| Simulated DOM | `@orcy/ui → jsdom@31.3.0` is the test environment. It requires `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0`, which both floors satisfy. Compare globals, focus, computed styles, events and cleanup in the UI suite. |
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

The browser compatibility and controls coverage in this repository runs on **Google Chrome** (`channel: "chrome"` in Playwright config, using system Chrome on CI's `ubuntu-latest`). The workspace CI job runs the standalone controls config via `corepack pnpm --filter @orcy/ui test:e2e:habitat-controls`. `packages/ui/e2e/runtime/runtime-matrix.spec.ts` is one of the six specs selected by `packages/ui/playwright.habitat-controls.config.ts` (matched by its bare `runtime-matrix.spec.ts` `testMatch` entry — Playwright prepends `**/` to basenames). There is **no Playwright config file inside `packages/ui/e2e/runtime/`** and `runtime-matrix.spec.ts` runs on the config's default `chromium` (`channel: "chrome"`) setup rather than selecting `firefox` or `webkit` itself — so engine/browser runs follow `playwright.habitat-controls.config.ts` (`chromium` with `channel: "chrome"`). Use the config-backed commands below to run all six standalone controls or `runtime-matrix.spec.ts` specifically.

Local evidence on Linux x64, 2026-12-21 (versions exercised on that date only, not a new support floor; the Firefox and WebKit measurements in that run are **historical evidence from a multi-engine harness run**, not an engine matrix selected by current `playwright.habitat-controls.config.ts`): Node 24.24.0, Corepack pnpm 10.34.8, Playwright 1.66.0, Chromium 160.0.8195.19, Firefox 162.0 and WebKit 27.2. Evaluating engines other than current config selection outside CI requires Playwright's host libraries (`playwright install-deps` requires elevated package installation — only maintainers on an authorized machine should run that); record missing host libraries as a matrix limitation rather than claiming that engine ran.

Run from the repository root with a supported Node release, Corepack pnpm and installed dependencies on a checkout with Google Chrome available (CI builds `@orcy/shared` before running habitat controls):

```sh
corepack pnpm --version
corepack pnpm --filter @orcy/shared build

# Full standalone controls config — what CI runs (all six specs in the config's testMatch):
corepack pnpm --filter @orcy/ui test:e2e:habitat-controls

# Just the runtime-matrix spec under that same config:
corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts runtime-matrix.spec.ts --workers=1

# Print the selected spec/test list without booting a browser or server:
corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts --list
```

The isolated fixture builds through the repository `packages/ui/vite.config.ts` with its real `@tailwindcss/vite` plugin and production source scanning, overridden only to emit one self-contained JS chunk and one CSS asset for in-page injection. It fails before mounting if the CSS is not Tailwind 4 output, still has unresolved directives, or lacks required generated utilities (including light/dark fixture classes, focus ring and font aliases, and utilities from production components the fixture does not import). It then asserts that light and dark computed backgrounds are non-transparent and differ. The same guard is negatively tested against non-Tailwind CSS, a shell missing required utilities, and an unresolved import.

The fixture uses the real `useHabitatStore` theme slice and mounts the real production `App` for boot checks. It covers computed background color, `.dark`, stored `orcy_theme` and the store theme across toggles; focus visibility (computed input/button focus rings) and focus wrapping in both directions; Escape and focus return; keyboard Enter activation of the Add Column control; and an intercepted column creation POST payload echoed through the dialog's `onAdd` callback. Theme boot coverage uses the real production store and `App`: explicit stored `light` and `dark` selections are restored on load and reload without theme storage writes, while absent, invalid or inaccessible storage defaults to dark without rewriting storage. The theme slice hydrates from `orcy_theme` before first paint, `ThemeInitializer` synchronizes `html.dark` with the store instead of forcing or persisting a theme, explicit toggles persist one write, and session state replacement retains the current theme. Orcy still has no user-facing theme switch.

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

Start with the regression the change must catch, then pick the **least expensive boundary that can observe that failure**. A test earns a more expensive layer only by detecting a failure the cheaper layer cannot produce. Discovery (what files a runner can find), default local script selection (what `pnpm test` or a package `test` script runs), and CI execution (which named job or leg actually runs the file) are three different things.

1. **Name the failing behavior first.** Describe the input, action and observable outcome that would fail without the change. Separate **regression pins** (new assertions that fail on the unpatched base) from **preservation controls** (existing contracts that pass before and after your change and must stay green). When citing a passing test as evidence for a new fix, say which role it plays; a control that already passed on base is not a reproduction.
2. **Find the existing owner suite before creating a file.** Search `packages/<pkg>` for tests of the same service, route, component or command, and read their imports and hooks.
3. **Query reusable exports.** From the repository root, run `node scripts/test-helpers.mjs` with intent keywords (`node scripts/test-helpers.mjs http auth`, `node scripts/test-helpers.mjs route`, `node scripts/test-helpers.mjs native db`) and check its limits and blind spots below. Only an exported symbol you can import is shared reuse — never copy-paste a non-exported local helper from a sibling test file. Read the export and at least one real consumer to confirm lifecycle fit.
4. **Prefer extending a compatible owner.** Add input permutations with `it.each` (or subtests in `node:test`) inside the suite that already owns the fixture and entry point. Use the [rules below](#when-to-extend-add-a-file-or-separate-the-environment) to decide when a new file or separate environment is justified instead.
5. **Reuse immutable inputs; isolate mutable state.** Reuse setup code, cached schema/template bytes, compiled bundles and module mocks, while giving each test private mutable rows, temp directories, server sockets or query caches. Preserve Vitest module isolation and ownership-scoped cleanup.
6. **Verify actual reach before claiming coverage.** Check the runner's `include`/`exclude`, the package script's `--exclude` flags, Playwright `testMatch`/`testIgnore`, and which CI job runs that selection. For a file not run by default CI, name the explicit opt-in command and say why CI does not run it — never assume a test runs somewhere because it exists on disk.

This section is contributor guidance. It does not add a merge gate, a required per-test metadata field, or a file-movement requirement. Required merge gates come from the `protect main` branch ruleset (see [Continuous Integration](#continuous-integration)).

### Discover and reuse existing test helpers

Run discovery from the **repository root** (or pass `--root <repo>` / `--roots <dir1,dir2>`). The script reads source files with `node:fs` only — it does not boot a DB, start servers, compile TypeScript or run tests.

```bash
# Intent words are case-insensitive AND-matched substrings.
node scripts/test-helpers.mjs http auth
node scripts/test-helpers.mjs route
node scripts/test-helpers.mjs native db
node scripts/test-helpers.mjs make task

# Pure JSON array on stdout for tooling/agents; --limit bounds result count (default 30).
node scripts/test-helpers.mjs route app --json
```

Each result carries `symbol`, `file`, `line`, `signature`, `summary` (first non-empty content line of the JSDoc block ending on the line immediately above the declaration, stripped of leading `*` and whitespace, or `""`), `group`, `modulePath`, `importHint`, `importHintBase` and `exampleImporters` (up to two locale-sorted `.test.ts` files under the scan roots' `importHintBase` directories that import that symbol by a named non-type import — static text match only, so an empty `exampleImporters` does **not** prove a helper is unused when callers use namespace imports, subpaths outside those bases, or non-`.test.ts` callers). Exit code is `0` on success **including zero matches** (which prints a notice, or `[]` with `--json`) and `1` on invalid arguments/flags.

**How `importHint` works.** `importHint` is relative to `importHintBase`, printed as `import: <importHint> (from <importHintBase>)`:

- API `helpers` and `factories` groups use `importHintBase = packages/api/src/test`, e.g. `./helpers/httpAuth.js` and `./factories/task.js`. That is the exact import specifier for a test directly in `packages/api/src/test/`. From a deeper file such as `packages/api/src/test/factories/factories.test.ts`, adjust `../` for the depth (and `../../db/index.js` for `src/db`).
- Installer `helpers` use `importHintBase = packages/installer/test`, so `./helpers/setup.js` works directly in `packages/installer/test/`.
- MCP `mcp` group uses `importHintBase = packages/mcp/src/test`, so `./wireBuild.js` works in `packages/mcp/src/test/`; from `packages/mcp/src/__tests__/`, import `../test/wireBuild.js` instead. Always end TypeScript import specifiers with `.js` (ESM convention), not `.ts`.

**Default scan roots (four):**

| Root | Group | `importHintBase` |
| --- | --- | --- |
| `packages/api/src/test/helpers` | `helpers` | `packages/api/src/test` |
| `packages/api/src/test/factories` | `factories` | `packages/api/src/test` |
| `packages/installer/test/helpers` | `installer` | `packages/installer/test` |
| `packages/mcp/src/test` | `mcp` | `packages/mcp/src/test` |

**What the CLI does and does not index** (rules in `scripts/test-helpers.mjs`; tests in `scripts/test-helpers.test.mjs`):

- Files skipped everywhere: `*.test.*` / `*.spec.*`, `*.d.ts`, `*GlobalSetup*` (case-insensitive), `compiledApi*` basenames, `*cases.ts` / `*Cases.ts`, and anything inside a `fixtures/`, `node_modules/` or `dist/` subdirectory under a scan root. Non-`.ts` files (such as `.mjs` preloads) are skipped too.
- Export forms indexed: top-level `export function`, `export async function`, `export const`, and single-line `export { a, b as c }` (with or without `from`, skipping `type` specifiers). Pure barrel re-exports are deduplicated to the defining module, so `makeTask` points to `factories/task.js` (which `factories/index.js` also re-exports at runtime).
- Export forms **not** indexed even though importable: `export type`/`interface`, `export class`, `export default`, `export let`/`var`, `export * from`, multiline `export { ... }`, destructured `export const { a } = ...`, and non-top-level declarations.
- Query matching is substring **AND** over `symbol + " " + summary + " " + fileStem` (file basename without extension, e.g. `nativeTestDb`, not parent directory names). Consequences:
  - Parent-directory words like `helpers` do not match unless they appear in symbol/summary/filename.
  - Concept synonyms not present in those three fields miss. For example `task factory` returns nothing for `makeTask` (symbol `makeTask`, stem `task`, and many factory builders have an empty JSDoc summary); `make task` or `makeTask` finds `makeTask` (and `makeTask` also matches `makeTaskEvent` — pick the symbol you want from the list).
  - When a query returns zero matches, retry with 1–2 words from the symbol itself, or browse the four root directories directly.

**Reusable exports the CLI does not surface (check these manually):**

- `packages/mcp/src/__tests__/__fixtures__/mock-client.ts` exports `createMockClient()` — outside the default roots. Returns an object of `vi.fn()` method mocks for `KanbanApiClient`. Build a fresh instance per test in `beforeEach` (as `packages/mcp/src/__tests__/tools/pulse-experience.test.ts` does) so mock implementations never leak between tests.
- `packages/ui/e2e/helpers.ts` exports `ADMIN`, `login`, `authenticatePage`, `createHabitat`, `createMission`, `archiveMission`, `moveMission`, `unarchiveMission`, `deleteHabitat`, `withHabitat` and `publishTask` — outside the default roots and **only for server-backed Playwright specs** (default `playwright.config.ts` run via `run-e2e.js` or standalone with API running). `withHabitat(token, request, name, fn)` creates a Habitat and deletes it after `fn` (on failure it logs a warning and rethrows your original error). `login`/`withHabitat` retry HTTP `429` up to four times with backoff; unit tests for that retry behavior live in `packages/ui/e2e.helpers.test.ts`. Never import `login` or `createHabitat` from these helpers into the server-free standalone controls specs — those configs start no API server.
- `packages/api/src/test/compiledApiFixture.ts` exports `useCompiledApi()` and `compiledApiLayout.ts` / `compiledApiArtifact.ts` provide layout/artifact seams — `compiledApi*` basenames are excluded from discovery. `useCompiledApi()` returns `{ distDir, entrypoint }`, arranges a private workspace layout from the run's shared compiled API artifact in `beforeAll`, and cleans it in `afterAll` without compiling per file (consumed via `compiledApiGlobalSetup.ts`; see `packages/api/src/test/compiledStartup.test.ts`). Because it reads `dist/`-style compiled output, use it for compiled-artifact consumers, not ordinary service tests.
- Child-process worker entrypoints under `packages/api/src/test/fixtures/` (e.g. `f4-lock-holder.mjs`, `role-admin-race-worker.mjs`, `role-admin-exit-worker.mjs`, `agentReviewDecisionRaceWorker.mjs`, `extraction-rerun-worker.ts`) are excluded `fixtures/` files. They are entry scripts for `child_process.fork` / `spawn`, not libraries to import into your test's module registry. `.mjs` workers named above (`role-admin-race-worker.mjs`, `agentReviewDecisionRaceWorker.mjs`, `domainAssignmentRaceWorker.mjs`) receive `useCompiledApi().distDir` as their first argument and load compiled production modules from it via `pathToFileURL` with `execArgv: []`.
- `packages/installer/test/helpers/transaction-cli-preload.mjs` is a `.mjs` preload passed to a spawned Node child via `process.execPath, ["--import", preload, entry, ...args]` (consumer: `packages/installer/test/transaction-cli.test.ts`). It controls external commands and pauses the compiled installer CLI at filesystem barriers while real installer code runs against a disposable `HOME`.
- UI jsdom helpers: there is **no shared `renderWithProviders` module** in `packages/ui/src/` — UI suites import `render`/`screen` directly from `@testing-library/react` and compose `MemoryRouter` / `QueryClientProvider` wrappers locally. Do not invent an import path for one; write the smallest local wrapper in your file.

**Self-contained tracked guidance.** Everything above lives in tracked repository files (`docs/TESTING.md` and `CONTRIBUTING.md` are both tracked by git), and every path, export and command above works from a clean `origin/main` checkout without untracked local notes, local hooks or machine-specific global files.

### When to extend, add a file, or separate the environment

**Extend the existing owner suite when all of these hold:**

- The existing suite already exercises the same entry point and boundary (pure function, SQL.js repository/service, HTTP route, CLI command or mounted component).
- Your case differs by input, actor, state or expected outcome — express it as another `it` or an `it.each` row rather than a parallel setup file.
- Mock boundaries are compatible: `vi.mock` factories are per-file and must stay compatible. If the mocked module has grown, extend the factory (spread `await importOriginal()` and override only what you need) rather than replacing it with a partial object that omits exports other imports use — a mock factory that omits a runtime export breaks every importer of that export at module load time. Keep shared mock state explicit: Vitest 5.1.2 defaults `clearMocks: true` (clears call counts before each test) but `restoreMocks: false`, `mockReset: false`, `unstubGlobals: false` and `unstubEnvs: false` — custom state objects and `mockImplementation` overrides persist across tests in the file unless reset.
- Your fixture lifecycle matches its hooks. In particular, never change a `beforeEach` database/app init to `beforeAll` to "save boots" just to squeeze your case in — `beforeAll` shares mutable database rows across tests in the file. For helpers that allow one open handle per file (`startRouteTestApp`, `openNativeTestDb`), prefer a file-level `beforeAll`/`afterAll` only when every test in the file is already written to tolerate shared rows (and create uniquely identified rows per test); otherwise open/close per test.

**Create a new file in the same package (no new environment/config) when:**

- It owns a distinct behavior or subsystem with its own fixture lifecycle, and folding it into an unrelated file would couple `beforeEach` cost or shared seed state.
- It needs a conflicting module-level `vi.mock` replacement: mocks are file-scoped, and Vitest's default `isolate: true` gives each file a fresh module registry. Putting incompatible module mocks in separate files is cleaner and safer than `vi.doMock` gymnastics inside one file.
- It belongs to an existing special cohort already selected by a dedicated script or config (e.g. a native template-DB cohort, a real-TCP wire cohort or a performance opt-in file) — match that cohort's selection rules and script entry so CI reaches it.
- For Playwright: a new component needs its own server-free Vite-bundled browser fixture. Put the spec under `packages/ui/e2e/` and wire **both** selectors deliberately (see [Playwright configs and selectors](#playwright-configs-and-selectors)): add it to the target config's `testMatch` and, if it must not also run under default `playwright.config.ts`, add a matching `testIgnore` regex there; add the file path to `packages/ui/tsconfig.e2e.json` `include` so `typecheck:e2e` checks it.

**Separate the environment, config or runner when the runtime itself must change:**

- **Prefer a per-file environment pragma over a new config.** In `@orcy/ui`, `vitest.config.ts` sets `environment: 'jsdom'` for all tests; a pure logic test opts into Node with `// @vitest-environment node` on line 1 (pattern in `packages/ui/src/lib/habitatMutations.versionConflict.test.ts` and `packages/ui/src/store/slices/uiSlice.test.ts`). A pragma is sufficient — do not add a second Vitest config just to change DOM vs Node.
- **Different runner:** real browser pages, native keyboard traversal, downloads or computed CSS belong in Playwright (`@playwright/test`), never under Vitest `include` paths. Vitest + Testing Library covers component logic without a real browser. `packages/ui/vitest.config.ts` excludes `e2e/**` and `packages/ui/playwright.config.ts` ignores `playwright.seeded.safety.test.ts`, which is why the seeded safety suite has its own `vitest.safety.config.ts` (node environment) and script `test:e2e:seeded:safety` — it cannot run under either default config.
- **Exclusive servers, ports, DB or feature-flag environment:** use the dedicated harness pattern (`playwright.seeded.config.ts`) instead of reusing `playwright.config.ts`, which starts servers with `reuseExistingServer: true` against a shared DB file.
- **Excluded from default parallel runs:** a test that spawns nested Vitest runs, benchmarks absolute wall-clock latency, or contends for an exclusive machine resource cannot run reliably in the default parallel API shards. Put it in a named script (`packages/api/package.json` has four such scripts) with an explicit serial/worker setting and an honest CI story: some excluded files have their own CI leg (`test:extraction-concurrency`), while others (`test:perf`, `test:notification-query-work`, `test:staged-overlap`) are **local opt-in only and not run by any CI workflow**. Do not add an exclusion without naming who runs it.
- **Different Node major or strict install mode:** production native-ABI and migration guarantees belong in the `production-migration.yml` matrix or the `Native compatibility (Node 26)` smoke job rather than new ad-hoc local runners.

This guide authorizes **no mass file moves** and introduces **no new test runner**.

#### Package ownership

Workspace packages are `packages/*` per `pnpm-workspace.yaml` (`plugins/*` are **not** workspace packages). Use the scoped package name in filters (`@orcy/api`, not `api`) and enter pnpm through `corepack pnpm`.

| Package / surface | pnpm filter (from root) | Test location and runner | What belongs here |
| --- | --- | --- | --- |
| `@orcy/api` | `corepack pnpm --filter @orcy/api ...` | `packages/api/src/test/**/*.test.ts` — Vitest (`packages/api/vitest.config.ts`, node env, `globals: true`). `test` script adds `--exclude` for four named files. | API routes/middleware/auth, services, Drizzle repositories, SQL.js and native SQLite DB behavior, migrations (`initDb`), wire/TCP tests, cross-process races, API perf/staged opt-ins. |
| `@orcy/shared` | `corepack pnpm --filter @orcy/shared ...` | `packages/shared/src/**/*.test.ts` (`src/__tests__/` and `src/*.test.ts`) — `test` script is `vitest run src` (default node env, no Vitest config file). | Pure domain types, constants, duration/semver/URL config parsing, cross-package utilities with no DB or HTTP server. Also `test` is run by CI leg `mcp daemon shared`. |
| `@orcy/mcp` | `corepack pnpm --filter @orcy/mcp ...` | Both `packages/mcp/src/__tests__/**/*.test.ts` and `packages/mcp/src/test/**/*.test.ts` — `test` is plain `vitest run` (default `include`, so both directories and `.spec.ts` are matched; see `packages/mcp/vitest.config.ts` `globalSetup`). | MCP tool/dispatch handlers with `createMockClient`, dispatch registries and SKILL/doc consistency (`dispatchDocsConsistency.test.ts`), and MCP stdio/HTTP wire tests with real client/server processes. |
| `@orcy/ui` | `corepack pnpm --filter @orcy/ui ...` | `packages/ui/src/**/*.test.{ts,tsx}` plus root-level `packages/ui/*.test.ts` (`e2e.helpers.test.ts`) — `vitest run --passWithNoTests`, default `environment: 'jsdom'`, `include` is Vitest's default glob, `exclude` is `['e2e/**', 'node_modules/**', 'dist/**']`. Playwright specs live separately in `packages/ui/e2e/`. | Pure view/state logic (Node pragma), mounted React component behavior (jsdom), SSE/query cache reconciliation; Playwright standalone controls and server-backed E2E under `e2e/` (not Vitest). |
| `@orcy/cli` | `corepack pnpm --filter @orcy/cli ...` | `packages/cli/test/**/*.test.ts` — Vitest (`include: ["test/**/*.test.ts"]`, `environment: "node"`, `fileParallelism: false`, `globalSetup` `test/cliBuildGlobalSetup.ts`). | Commander command/action options and request mapping (`createProgram()` in-process parser tests with mocked client), and built CLI entry subprocess tests against loopback HTTP stubs (`test/entry.test.ts`). |
| `@orcy/daemon` | `corepack pnpm --filter @orcy/daemon ...` | `packages/daemon/test/**/*.test.ts` — Vitest (`include: ["test/**/*.test.ts"]`, `fileParallelism: false`, `globalSetup` `ensure-workspace-build.mjs` for `@orcy/shared`). | Daemon session/poll/workdir/config/state logic and daemon seam interface compliance. |
| `@orcy/installer` | `corepack pnpm --filter @orcy/installer ...` | `packages/installer/test/**/*.test.ts` — Vitest (`include: ["test/**/*.test.ts"]`, `fileParallelism: false`, `globalSetup` `ensure-workspace-build.mjs` for `@orcy/shared`). `typecheck` uses `tsc --noEmit -p tsconfig.test.json`. | Wizard/lifecycle/manifest/update/uninstall logic under a hermetic temp `HOME` (`helpers/setup.ts`), plus real `install.sh` subprocess suites (`install-sh-bootstrap.test.ts`) and package-manager boundary guard. |
| Root `scripts/` and repo harness | `corepack pnpm test:scripts` | `scripts/*.test.mjs` — Node's built-in `node:test` runner (`node --test scripts/*.test.mjs`, preceded by `node scripts/ensure-workspace-build.mjs` in `test:scripts`). | Root `.mjs`/`.ts` dev/ops scripts (`reset-password.ts`, `seed.ts`, `dev-db-path.mjs`), `run-e2e.js` supervisor/port ownership, discovery CLI (`test-helpers.mjs`), installer/hook helper scripts. |
| Browser E2E (`packages/ui/e2e`) | `corepack pnpm --filter @orcy/ui test:e2e:habitat-controls` (or local opt-in scripts below) | Playwright configs in `packages/ui/` (`playwright.habitat-controls.config.ts`, `playwright.config.ts`, `playwright.seeded.config.ts`, `e2e/visual/playwright.visual.config.ts`). | Real Chromium/Chrome page behavior: native keyboard focus/Tab order, downloads to disk, computed CSS, mobile viewport gestures, real SSE network roundtrips (`board-ux.spec.ts`), isolated seeded Learning Loop flow. |

### Outcome-based decision table

Pick the row for the failure you need to catch. Links jump to the full reference (path, nearest examples, exports, focused commands, CI reach, isolation/teardown and escalation triggers). For Playwright config details also see [Playwright configs and selectors](#playwright-configs-and-selectors).

| Regression the change must catch | Boundary | Escalate to a stronger boundary when… | Normal CI reach (`lint-and-tests.yml` / `production-migration.yml`) |
| --- | --- | --- | --- |
| Pure branching, transition rules, classification, duration/semver parsing, data-shape mapping | [Pure domain logic (in-memory)](#pure-domain-logic-in-memory) | Behavior depends on executed SQL, FK constraints, transactions, middleware or Zod parsing at a route | API files: `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)` (required). `@orcy/shared`: `workspace-part (mcp daemon shared)` under `Workspace tests (Node 24)` (required) |
| Repository/service SQL semantics, joins, cascades, ordinary CRUD on Drizzle schema (no native file/WAL/migration claim) | [SQL.js in-memory database (initTestDb)](#sqljs-in-memory-database-inittestdb) | Needs `better-sqlite3` file storage/WAL, non-default FK pin consistency, guarded migration tags (`0068`/`0090`) or FTS5 | API shards on Node 24 (required) |
| Native `better-sqlite3` persistence, file-backed pragmas, serialized `serialize()` DB bytes or cross-driver parity without testing migration execution itself | [Private native SQLite](#private-native-sqlite-opennativetestdb-and-native-initdb) | Change touches migration SQL, journal, ledger bridge, preflight/enforcement or upgrade from an older schema (→ fresh migration); cross-process lock races (→ concurrency) | API shards on Node 24 (required). Native load smoke on Node 26: `Native compatibility (Node 26)` (required) |
| Journal/disk migration parity, `0000` baseline + chain upgrades, legacy `__migrations` bridge, staged enforcement/preflight, compiled `dist/index.js` boot on an empty/prepared DB | [Fresh production migration and upgrade chains](#fresh-production-migration-and-upgrade-chains) | Already at `initDb` on private temp DB — never `initTestDb` (skips `0068`/`0090` tags) or `openNativeTestDb` (memoized migrated template) | Four required `Production migration gate (…)` contexts (Node `24`, `26`, `24.24.0`, `26.15.0`). Floor jobs also run strict prod install smoke + `Dialog.test.tsx` |
| Route auth (`401`/`403`/`404`), Zod validation, `AppError` mapping, middleware chain and full app plugin assembly | [HTTP injection: full-app route harness](#http-injection-full-app-route-harness-startroutetestapp) | Needs a real TCP socket/SSE stream/HTTP keep-alive (→ real TCP); multi-connection write serialization on native SQLite (→ crash & concurrency) | API shards on Node 24 (required). Enforced by `testHarnessGuard.test.ts` — see [Canonical test harness rules](#canonical-test-harness-rules) |
| One Fastify route plugin's handler/validation/hooks in isolation without full app assembly | [HTTP injection: bare-Fastify plugin slice and handler capture](#http-injection-bare-fastify-plugin-slice-and-handler-capture) | Cross-plugin auth/error plugin interplay or root-registered error handler behavior (→ `startRouteTestApp`); real socket (→ TCP) | API shards on Node 24 (required) |
| Real HTTP socket/SSE framing, MCP stdio JSON-RPC protocol, spawned process exit codes/stdout/stderr, loading compiled `dist/` entry points | [Real TCP, MCP stdio, and built CLI processes](#real-tcp-mcp-stdio-and-built-cli-processes) | Parser permutations that don't need a process/socket — move down to pure unit / in-process parser tests | API wire files: API shards (Node 24). MCP wire files: `workspace-part (mcp daemon shared)`. CLI `entry.test.ts`: `workspace-part (cli)` (all required via `Workspace tests (Node 24)` or shard contexts) |
| Cross-connection CAS races, SQLite writer locks/`SQLITE_BUSY`, `busy_timeout` bounds, crash/worker failure cleanup | [Crash, concurrency, and multi-process lock ownership](#crash-concurrency-and-multi-process-lock-ownership) | `Promise.all` on one sql.js connection or two sync calls on one event loop **cannot** prove concurrency — use forked processes on native DB files | Most race files: API shards (Node 24). `extractionRerunConcurrency.test.ts`: `workspace-part (extraction concurrency)` (required). `stagedEnforcementOverlap` is **not in CI** — opt-in `corepack pnpm --filter @orcy/api run test:staged-overlap` |
| UI state transitions, Zustand slice logic, error/conflict classification, pure view helpers | [UI pure Node logic](#ui-pure-node-logic) | State change also drives rendered DOM, `localStorage` or React event handlers (→ mounted jsdom) | `workspace-part (ui)` under `Workspace tests (Node 24)` (required) |
| React component rendering, conditional UI, labels/roles, component JS focus-return/Tab-wrap handlers, Escape/IME keydown logic, transport+route integration in jsdom | [Mounted jsdom component tests](#mounted-jsdom-component-tests) | Native Tab traversal, Space-to-click synthesis, real download-to-disk, computed CSS focus rings, viewport pointer actionability (→ Playwright) | `workspace-part (ui)` (required). `Dialog.test.tsx` also runs in floor `Production migration gate (Node 24.24.0)` and `(Node 26.15.0)` (required) |
| Real Chrome keyboard Tab order/focus, native Space/Enter activation, invalid nested interactive DOM, computed CSS, downloads, mobile viewport gestures, real SSE over network | [Playwright browser suites and standalone controls](#playwright-browser-suites-and-standalone-controls) | Pure state/handlers already proven cheaper — don't push permutations into a browser | `test:e2e:habitat-controls` (six standalone specs): `workspace-part (habitat controls)` (required). Default `playwright.config.ts` E2E, seeded E2E and visual controls are **not in CI** — local commands listed in reference |
| Root script CLI flags/stdin/PTY, `run-e2e.js` process-group cleanup & port selection, discovery CLI behavior | [Root scripts (node:test runner)](#root-scripts-nodetest-runner) | Logic moves into a typed package module — cover pure logic in that package's Vitest suite and keep a thin script-entry witness | `workspace-part (root scripts)` under `Workspace tests (Node 24)` (required) |
| Installer wizard/manifest/update/uninstall steps, service-install command selection, `install.sh` bootstrap, root script pnpm pin | [Installer tests (@orcy/installer)](#installer-tests-orcyinstaller) | Real compiled CLI crossing filesystem barriers (preload pattern) or real shell script — keep separate from `setup.js` child_process mock | `workspace-part (installer)` (required). `root-package-manager-boundary.test.ts` also runs in all four `Production migration gate (…)` jobs (required) |
| Absolute workflow overhead benchmarks, native SQLite VM-work growth on large history, two-process staged-migration overlap | [Separate performance and opt-in workloads](#separate-performance-and-opt-in-workloads) | Prefer correctness assertions or VM-work/query-work bounds in default tests over wall-clock gates in CI | `test:perf`, `test:notification-query-work` and `test:staged-overlap` are **local opt-in only — not run by any CI workflow**. (`test:extraction-concurrency` *is* in CI — see concurrency row) |

### Boundary reference

Import paths in bullets below assume a test file directly in `packages/api/src/test/` for `@orcy/api` unless noted otherwise. Every file and export named was checked against the tracked tree; where a local harness pattern has no shared export, that is stated explicitly so you do not chase a nonexistent helper.

#### Pure domain logic (in-memory)

- **Path & runner:** API pure tests in `packages/api/src/test/` (`packages/api/vitest.config.ts`: `environment: "node"`, `include: ["src/test/**/*.test.ts"]`, no `setupFiles`); shared pure tests in `packages/shared/src/` (`test` script `vitest run src`, Vitest default node env and default `include` `**/*.{test,spec}.?(c|m)[jt]s?(x)`). `@orcy/shared` must be built before API tests that import it (`ensure-workspace-build.mjs` handles missing `dist` output; rebuild after editing).
- **Nearest examples:** `packages/api/src/test/claim.test.ts` (`validateTransition` transition matrix — imports no DB), `packages/api/src/test/auditTimeBounds.test.ts` (`matchesFilters`, `resolveTimeBounds` with `type` fixtures), `packages/shared/src/__tests__/duration.test.ts` (`parseDurationWindow`), and factory reuse in `packages/api/src/test/commentHelper.test.ts` (`makeAgent`).
- **Reusable exports:**
  - In-memory struct factories from `packages/api/src/test/factories/` (`makeTask` from `./factories/task.js`, or `makeTask`, `makeMission`, `makeHabitat`, `makeColumn`, `makeAgent`, `makeTaskEvent`, `makeArtifact`, `mockRequest`, `mockReply` from `./factories/index.js`). **These build plain TypeScript structs with placeholder foreign keys** (e.g. `makeTask` defaults `missionId: 'mission-1'` with an `as Task` cast) — they are **not DB seed rows**. Inserting them into a FK-enforced database without parent rows violates foreign keys. Use repositories (`createTask` from `repositories/taskCrud.js`, `habitatRepo.createHabitat`, etc.) to seed DB rows. `helpers/taskFixtures.ts` `updateTaskFixtureForTests` is a privileged legacy field writer pinned by a boundary guard, not a general builder.
  - `mockRequest` / `mockReply` from `./factories/mockRequest.js` create plain request/reply stand-ins (`mockReply` exposes `sent`); use only for isolated handler-shape calls, knowing they skip Fastify middleware.
  - Discovery queries: `node scripts/test-helpers.mjs make task`, `node scripts/test-helpers.mjs mock` (`mockRequest`, `mockReply`).
- **Local focused commands:**
  - `corepack pnpm --filter @orcy/api test src/test/claim.test.ts`
  - `corepack pnpm --filter @orcy/api test src/test/claim.test.ts -t "only pending"` (`-t` matches test name pattern)
  - `corepack pnpm --filter @orcy/shared exec vitest run src/__tests__/duration.test.ts` — use `exec vitest run` for `@orcy/shared` single files because `test` already passes positional `src`, and Vitest ORs positional filters (`src` alone matches every shared test).
- **CI reach:** API files run in `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)` (both required by `protect main`) via `pnpm --filter @orcy/api test --shard=... --maxWorkers=4`. Shared files run in `workspace-part (mcp daemon shared)` (`pnpm --filter @orcy/mcp --filter @orcy/daemon --filter @orcy/shared test`), aggregated into required `Workspace tests (Node 24)`.
- **Isolation & teardown:** Vitest 5.1.2 defaults `pool: "forks"` and `isolate: true` (fresh child process and module registry per test file; `packages/api/vitest.config.ts` does not override them). Cross-file `process.env` does not leak by default, but **intra-file** state does: `clearMocks: true` clears mock call history only; `mockImplementation`/`mockResolvedValue` overrides, `vi.spyOn` wrappers (`restoreMocks` is `false`), `process.env` writes (`unstubEnvs` is `false`), `vi.stubGlobal` (`unstubGlobals` is `false`) and mutable fixture objects survive into later tests in the file. Reset custom state in `afterEach` or construct fresh per test (`beforeEach` / inside `it`). Tests in one file run sequentially by default (`concurrent` defaults `false`) — `it.concurrent` is what opts into concurrency.
- **Reason to escalate:** pure tests stub repositories or pass plain objects, so they cannot detect wrong SQL column names, Drizzle query builder output, FK violations, transaction rollback gaps, or HTTP serialization differences. Escalate only the specific cases that exercise those mechanisms; keep input permutations here.

#### SQL.js in-memory database (initTestDb)

- **Path & runner:** `packages/api/src/test/**/*.test.ts` in `@orcy/api` Vitest using `sql.js` (WASM SQLite in memory). `initTestDb()` lives in `packages/api/src/db/index.ts`; schema construction is `packages/api/src/db/sqlJsTestSchema.ts`.
- **Nearest examples:** `packages/api/src/test/contributorDocsExample.test.ts` (service + repository + DB roundtrip), `packages/api/src/test/workflowServiceRecovery.test.ts` (service chain + recovery rows on `initTestDb`/`getDb`), `packages/api/src/test/factories/factories.test.ts` (factory shapes, no DB — note contrast).
- **Reusable exports:** `initTestDb`, `closeDb`, `getDb`, `isDatabaseInitialized` from `../db/index.js` (verified exports in `packages/api/src/db/index.ts`); repositories for DB-seeding rows (`habitatRepo.createHabitat` from `../repositories/habitat.js`, `columnRepo.createColumn` from `../repositories/column.js`, `missionRepo.createMission` from `../repositories/mission.js`, `createTask` from `../repositories/taskCrud.js`, `agentRepo.createAgent` from `../repositories/agent.js`). Fixture helpers: `armAttachFault`/`disarmAttachFault`/`createChecklistSnapshot` in `helpers/checklistAttachFault.ts` (`node scripts/test-helpers.mjs checklist` or `fault`) and `writeSqliteFixture` is native SQLite — see the next section. `helpers/taskFixtures.ts` `updateTaskFixtureForTests` (`./helpers/taskFixtures.js`) is for explicit authority-field fixture seeding only.
- **Local focused command:** `corepack pnpm --filter @orcy/api test src/test/contributorDocsExample.test.ts` (add more paths as extra positional args to select several specific files — positional filters are OR'd substrings).
- **CI reach:** Default `pnpm --filter @orcy/api test` runs in `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)` (required on Node 24). Doc-example guards `documentationValidation.test.ts` and `contributorDocsExample.test.ts` also run here.
- **Isolation & teardown:**
  - Standard cadence for per-test DB isolation: `beforeEach(async () => { await initTestDb(); })` and `afterEach(() => { closeDb(); })`. Keep `beforeEach`/`afterEach` cadence: moving to `beforeAll` shares mutable DB rows across tests in the file.
  - Three module-level caches in `db/index.ts` (`_sqlFactory`, `_adminHash`, `_snapshot`) are scoped per file by Vitest's per-file module registry. Cold call builds schema + seeds admin/templates and stores exported bytes in `_snapshot`; later calls in the same file run `new SQL.Database(_snapshot)` (fresh byte copy per test) and skip migration replay. `closeDb()` closes the connection and clears `_sqlite`/`_drizzleDb` but **intentionally does not clear `_snapshot`** (or `_sqlFactory`/`_adminHash`). Do not call `clearTestDbCache()` per test — the source comment explicitly warns that defeats the snapshot optimization.
  - **What schema SQL.js gets:** `createSqlJsTestSchema` reads `drizzle/meta/_journal.json` entries in order (unjournaled `.sql` files are ignored) and skips tags in `ENFORCEMENT_MIGRATION_TAGS` (`packages/api/src/db/enforcementMigrationTags.ts`: `0068_finding_triage_lifecycle_enforcement` and `0090_documented_enum_check_constraints`). Statements failing with `no such module: fts5` disable FTS5 and skip later `wiki_pages_fts` statements (search tests must assert the LIKE fallback, not FTS5 behavior). Other SQL errors **throw** (`runMigrationSql` only catches the FTS5 module error). For runs of two or more files where at least one file explicitly imports `initTestDb`, `compiledApiGlobalSetup` may pass prebuilt schema bytes through `ORCY_TEST_SQLJS_SCHEMA` (`prepareSqlJsTestSchema` in `packages/api/src/test/sqlJsTestSchemaSetup.ts`); `initTestDb` loads those bytes when set. Seeding adds the default `admin` user (cached bcrypt hash) and global templates (`seedDefaultUser` + `seedGlobalTemplates` run on cold build).
  - **`PRAGMA foreign_keys` default and opt-out (`db/index.ts`):** `initTestDb(options?: { foreignKeys?: boolean })` defaults to `PRAGMA foreign_keys = ON` on **both** the cold build and `_snapshot` restore paths, reads the pragma back after applying (including after `export()` on cold build), and closes any previously open `_sqlite` handle before replacing it on repeat calls without `closeDb()`. Synthetic-ID fixtures that intentionally insert FK children without parent rows opt out with `initTestDb({ foreignKeys: false })`; keep a FK-negative control in tests that assert constraint rejection or `ON DELETE CASCADE`. `startRouteTestApp` and `openNativeTestDb` likewise default to `foreignKeys: true` and verify the pragma on every open.
  - **Backend limits:** `sql.js` is one in-memory connection in one JS thread — not `better-sqlite3`, not WAL on disk, no multi-process locks, no FTS5 in this build, and sql.js errors lack better-sqlite3's `SqliteError` `.name`/`.code` (unwrap `RepositoryError.cause` and match `cause.message` where code mapping is under test). Driver `run()` return values also differ across backends and mocks, so assert state via a SELECT/read-back query (or `(result as { changes?: number } | undefined)?.changes`) rather than a hardcoded raw `run()` return shape.
- **Reason to escalate:** use this for ordinary relational logic and SQL correctness. Escalate to `openNativeTestDb` for native file persistence; to `test:production-migration` / `initDb` for migration chains or the skipped `0068`/`0090` enforcement guarantees; to native forked workers for lock contention; to HTTP injection when the contract is a route.

#### Private native SQLite (openNativeTestDb and native initDb)

- **Path & runner:** `packages/api/src/test/` under `@orcy/api` Vitest, using `better-sqlite3` via `initDb` on real files in private temp directories.
- **Nearest examples:** `packages/api/src/test/nativeTestDb.test.ts` (self-tests: sequential isolated opens, owned temp dir removal + idempotent double close, `PRAGMA foreign_keys` pin and full migration journal preserved), `packages/api/src/test/subtaskTimestampsFileDb.test.ts` (feature consumer using `openNativeTestDb`), and `packages/api/src/test/roleFoundationWriterPrimitives.test.ts` (runs the same writer-primitive assertions against both `initTestDb` and native `initDb` on a temp file).
- **Reusable exports:**
  - `openNativeTestDb(options?: { foreignKeys?: boolean })` from `./helpers/nativeTestDb.js` → `{ dbFile, tempDir, close() }` (`NativeTestDbHandle`). Discovery: `node scripts/test-helpers.mjs native db`.
  - `writeSqliteFixture(path, populate)` from `./helpers/writeSqliteFixture.js` — populates an in-memory `better-sqlite3` DB via callback and writes serialized bytes to `path` with `writeFileSync(..., { flag: "wx" })`: **`"wx"` is exclusive creation, so `path` must not already exist** (and any parent dir must already exist). Pass a fresh filename inside your owned temp dir. Discovery: `node scripts/test-helpers.mjs sqlite`.
  - `initDb(dbPath)`, `closeDb`, `getDb` from `../db/index.js` for suites that specifically need a direct `initDb` connection (e.g. raw `better-sqlite3` alongside Drizzle).
- **Local focused command:** `corepack pnpm --filter @orcy/api test src/test/nativeTestDb.test.ts src/test/subtaskTimestampsFileDb.test.ts` (two explicit file paths and no broad `src` positional, so Vitest's OR'd substring filters match just these named files).
- **CI reach:** Included by default `test` → `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)` (required). Note `Native compatibility (Node 26)` in `lint-and-tests.yml` only rebuilds `better-sqlite3` and runs a `SELECT 1` load smoke — it does **not** run these suites on Node 26 (verified in hosted job steps on base `9d59f770`); Node 26 execution of DB suites comes from `production-migration.yml`'s `test:production-migration` command, which only selects its named migration files.
- **Isolation & teardown:**
  - `openNativeTestDb` lazily builds one template DB per module registry via `initDb`, checks `PRAGMA integrity_check` (`"ok"`) and `PRAGMA foreign_key_check` (empty), runs `PRAGMA wal_checkpoint(TRUNCATE)` and `closeDb()`, verifies no non-empty `-wal` remains, caches file bytes, then for each open writes fresh bytes to `<mkdtemp orcy-native-test-*>/orcy.db` and opens via `initDb(dbFile)`. WAL is flushed into the copied file before caching.
  - `foreignKeys` defaults to `true`; the helper runs `PRAGMA foreign_keys = ON|OFF` and reads it back, throwing if the pin didn't take.
  - **One open handle per module registry/process.** Calling `openNativeTestDb()` while a DB connection is open (or another open is in flight) throws `"Cannot call openNativeTestDb() while a database connection is already initialized"`. Always `await handle.close()` in `afterEach` or `finally` (`close()` is idempotent and removes only that handle's `tempDir`).
  - Never use `openNativeTestDb` for migration-chain or journal tests (its own header forbids it: template builds migrations once per file and per-open reopens run `initDb` against an already-current ledger).
  - For direct `initDb(dbFile)` suites: create `dbFile` inside a per-suite or per-case `mkdtempSync` temp dir, and `closeDb()` before `rmSync(tempDir, { recursive: true, force: true })` so `-wal`/`-shm` files aren't left behind or unlinked under a live handle (`roleFoundationStorageMigration.test.ts` pattern). Note `initDb` sets `journal_mode = WAL`, `foreign_keys = ON` and `busy_timeout = 5000` on its connection, runs staged production migrations, and seeds default admin only when `NODE_ENV !== "production"` plus global templates always.
  - Synchronous `better-sqlite3` on one event loop cannot hold two overlapping write locks (see `f4BusyTimeout.test.ts` header). For real lock contention use forked workers (concurrency boundary).
- **Reason to escalate:** use this boundary to prove native driver/file semantics without paying full migration replay on every test. Escalate to fresh production migration tests for migration/ledger/preflight behavior, and to cross-process concurrency tests for write-lock serialization.

#### Fresh production migration and upgrade chains

- **Path & runner:** `packages/api/src/test/` on `@orcy/api` Vitest + real `better-sqlite3` (`initDb`) and spawned compiled `node` binaries. The exact production-migration gate script (`packages/api/package.json` `test:production-migration`) selects exactly these files:
  - `src/test/migrationCompletenessGuard.test.ts`
  - `src/test/enumCheckConstraints.test.ts`
  - `src/test/productionMigrationChain.test.ts`
  - `src/test/f3QuarantineResetFreeze.test.ts`
  - `src/test/pluginQuarantineProductionMigration.test.ts`
  - `src/test/compiledStartup.test.ts`
  - `src/test/webhookRetryBootSmoke.test.ts`
  Other migration suites such as `roleFoundationMigration.test.ts` and `roleFoundationStorageMigration.test.ts` are not in `test:production-migration` — they run in default API `test` on Node 24. Local `pnpm --filter @orcy/api test` still runs the seven `test:production-migration` files; in CI, `lint-and-tests.yml` excludes the list derived by `scripts/production-migration-files.mjs` from the Node 24 API shards so `production-migration.yml` owns all CI executions across its four required Node jobs.
- **Nearest examples:** `packages/api/src/test/productionMigrationChain.test.ts` (fresh and upgrade chains on `better-sqlite3`), `packages/api/src/test/migrationCompletenessGuard.test.ts` (journal/disk completeness), `packages/api/src/test/stagedEnforcementMigration.test.ts` (staged enforcement/preflight on per-invocation `run-*` dirs), `packages/api/src/test/compiledStartup.test.ts` (compiled `dist/index.js` launched by `node` in workspace branch and standalone copied-package fallback branch).
- **Reusable exports:**
  - `initDb(dbPath)` and `closeDb()` from `../db/index.js` (`initDb` uses the staged production runner `runStagedProductionMigrations` from `packages/api/src/db/stagedMigrations.ts`, plus legacy `__migrations` → `__drizzle_migrations` bridging and prerelease marker reconciliation — none of which `initTestDb` reproduces).
  - `allocateStagedRunDir(parent)` and `recoverStaleRuns(parent)` from `./helpers/stagedRunDir.js` (`node scripts/test-helpers.mjs staged`): allocate a unique `run-*` child dir per invocation with ownership tracking and clean only stale owned `run-*` siblings. `stagedEnforcementMigration.test.ts` uses this so overlapping runs never `rmSync` a shared parent directory out from under each other.
  - For compiled consumers: `useCompiledApi()` from `./compiledApiFixture.js` (arranges private layout from the run-scoped compiled artifact via `beforeAll`/`afterAll`; never compiles inside the file — `compiledApiGlobalSetup.ts` skips compilation entirely when no selected file imports the compiled seam).
  - Legacy pre-migration DB construction is done locally per suite with raw `better-sqlite3` SQL inserts or selected `.sql` application (see `roleFoundationStorageMigration.test.ts`), not a shared builder. Hand-written `.sql` files in `packages/api/drizzle/` are the migration source of truth for schema (`0000_schema.sql` is frozen — never regenerate); keep Drizzle schema exports in `src/db/schema/` aligned and update `schemaValidation.test.ts` if table/index structure contracts change (see `CONTRIBUTING.md` "Adding a Database Migration" — link below).
- **Local focused commands:**
  - Exact gate command: `corepack pnpm --filter @orcy/api test:production-migration`
  - Focused non-excluded migration file: `corepack pnpm --filter @orcy/api test src/test/productionMigrationChain.test.ts`
  - Owner local pre-push gate (only for direct pushes to `main` after installing hooks): `bash scripts/install-hooks.sh` (installs `hooks/pre-push`; also checks package-manager boundary and requires clean `HEAD` checkout).
- **CI reach:** `.github/workflows/production-migration.yml` (`pull_request` and `push` to `main`) runs `pnpm --filter "@orcy/api..." build`, `pnpm --filter @orcy/api typecheck`, `pnpm --filter @orcy/api test:production-migration` and `root-package-manager-boundary.test.ts` across matrix entries `'24'`, `'26'`, `'24.24.0'` and `'26.15.0'`. All four check names — `Production migration gate (Node 24)`, `Production migration gate (Node 26)`, `Production migration gate (Node 24.24.0)`, `Production migration gate (Node 26.15.0)` — are required contexts. The two exact-floor jobs additionally run `Verify production dependencies at the Node floor` (strict `--prod --frozen-lockfile --config.engine-strict=true` in a fresh `git archive HEAD` tree) and `Exercise jsdom at the Node floor` (`Dialog.test.tsx`). Local `hooks/pre-push` runs only when pushing `refs/heads/main` and never on feature-branch pushes.
- **Isolation & teardown:** use a private `mkdtempSync` directory per case/run (`os.tmpdir()` or owned `run-*` subdir via `allocateStagedRunDir`), never a fixed shared DB filename across parallel files. `closeDb()` before deleting `.db`, `.db-wal` and `.db-shm`. Compiled smoke tests spawn `node` with explicit child env (`DB_PATH` inside the owned temp dir, `NODE_ENV=production` where production admission is under test), poll `/health` with a bounded deadline and terminate/await child exit in cleanup (`compiledStartup.test.ts`). Never point `DB_PATH` at a developer's real `~/.orcy/orcy.db` or `packages/api/orcy-dev.db`.
- **Reason to escalate (why this is mandatory for schema/migration changes):** `drizzle-kit check` validates snapshot file format, not chain parity; `initTestDb` skips guarded `0068`/`0090` tags and FTS5; `openNativeTestDb` memoizes one migrated template; Drizzle `migrate()` also selects pending entries by `created_at`/`when` (stale high timestamps suppress newer entries) and `__drizzle_migrations.hash` is not unique. Only a real `initDb`/staged-runner upgrade from historical schema states proves ledger hashes, `when` ordering, preflight attestation/deferral and trigger/FK enforcement.

#### HTTP injection: full-app route harness (startRouteTestApp)

- **Path & runner:** `packages/api/src/test/**/*.test.ts` in `@orcy/api` Vitest (`app.inject` on a Fastify app from `createHttpApplication` in `packages/api/src/httpApp.ts`, backed by `initTestDb()` SQL.js).
- **Nearest examples:**
  - `packages/api/src/test/routeTestHarness.test.ts` — self-tests for `startRouteTestApp` and `httpAuth` (FK pin, env/DB restoration on idempotent close, second-open rejection).
  - `packages/api/src/test/portableWebhookDestination.test.ts` — feature pilot using `startRouteTestApp` + `humanJwt`/`bearer`: opens one handle in `beforeAll` (`startRouteTestApp({ catalog: [], env: {}, foreignKeys: false })` — `foreignKeys: false` deliberate for its fixture), closes in `afterAll` with `await handle?.close()`, uses `describe.each` over `/api/v1` and `/api` prefixes and `app.inject`.
- **Reusable exports:**
  - `startRouteTestApp(options?: { env?: Record<string, string | undefined>; catalog?: ...; appOptions?: ...; foreignKeys?: boolean })` from `./helpers/routeTestHarness.js` → `{ app, request(method, url, headers?, payload?), close() }`. `foreignKeys` defaults to `true` (pins ON and verifies read-back after `finalize()`). `appOptions` merges over `{ logger: false }`. Discovery: `node scripts/test-helpers.mjs route` (or `route app --json`).
  - `humanJwt(options?)`, `bearer(token)`, `humanHeaders(options?)`, `agentHeaders(apiKey)` from `./helpers/httpAuth.js` (`humanHeaders`/`humanJwt` return/mint human Bearer JWTs; `agentHeaders` returns `{ "x-agent-api-key": apiKey }`; `humanJwt` uses server `getJwtSecret()` and issuer `"orcy"`, default `role: "editor"`, default `expiresIn: "1h"` unless `expiresIn: null`, named options beat `claims` bag, `sessionVersion` emitted only when passed). Discovery: `node scripts/test-helpers.mjs http auth` returns all four exports.
- **Local focused command:** `corepack pnpm --filter @orcy/api test src/test/portableWebhookDestination.test.ts` (or `src/test/routeTestHarness.test.ts`).
- **CI reach:** Default API `test` → `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)` (required). Enforced by `packages/api/src/test/testHarnessGuard.test.ts` (shipped in [#1220](https://github.com/waterworkshq/orcy/issues/1220)) with its activation rule in [Canonical test harness rules](#canonical-test-harness-rules) and shrinking baseline in `packages/api/src/test/fixtures/test-harness-legacy-baseline.json`. Non-full-app classes (bare-Fastify plugin slices, DB-only/service tests, pure unit tests) are outside that full-app scope and do not need to boot `startRouteTestApp`.
- **Isolation & teardown:**
  - **One open `startRouteTestApp` handle per file at a time.** A second call while a handle is open rejects. Two valid shapes in an existing suite:
    - Per-file handle: `beforeAll` open + `afterAll` `await handle?.close()` (as in `portableWebhookDestination.test.ts`), when tests can run sequentially with unique IDs/rows.
    - Per-test handle: `beforeEach` open + `afterEach` `await handle?.close()` when tests need a fresh DB and app state per test (costs a `startRouteTestApp` boot and `initTestDb` snapshot per test).
  - `close()` is idempotent and memoized: it closes the Fastify app, calls `closeDb()` (closing the shared `initTestDb` DB singleton), and restores every key in `options.env` to its exact prior set-or-unset value. Do **not** mix `startRouteTestApp` with a manually opened `createHttpApplication`/`initTestDb` app in the same file without strict serial close ordering — `closeDb()` acts on the shared DB singleton.
  - Rate-limit buckets (`packages/api/src/middleware/rateLimit.ts`, summarized in `httpAuth.ts` header): verified Bearer JWTs on non-`/sse/` routes are bucketed per token (`human:<sha256>`, 500 requests / 60 s), `/sse/` routes at 60 / 60 s, and missing or unverifiable credentials fall back to `ip:` / `unusable:<ip>` at 60 / 60 s. `humanJwt()` uses a fresh random `jti` per call so distinct tokens get distinct buckets — do not hardcode one shared token string across a large loop, pass explicit `jti` when testing one bucket deliberately, and keep unauthenticated `401` table loops within the IP bucket budget.
- **Reason to escalate:** `inject` exercises routing, preHandlers/middleware, Zod validation, service+DB and error mapping without a listening socket — ideal for permission matrices. Escalate to real TCP when testing socket-level HTTP parsing, streaming/SSE framing or keep-alive, and to native cross-process tests when testing lock/CAS races (`.inject` here shares one SQL.js connection, so `Promise.all` on `app.inject` cannot prove write-lock serialization).

#### HTTP injection: bare-Fastify plugin slice and handler capture

- **Path & runner:** `packages/api/src/test/` in `@orcy/api` Vitest.
- **Nearest examples:**
  - `packages/api/src/test/effortRoutes.test.ts` — real `Fastify({ logger: false })` slice with `app.setValidatorCompiler(validatorCompiler)` and `app.setSerializerCompiler(serializerCompiler)` (`fastify-type-provider-zod`), a scoped `app.register(async (f) => { f.addHook("preHandler", perAgentRateLimit); await f.register(effortRoutes); ... })` encapsulation block, `initTestDb()`/`closeDb()` hooks, and `app.inject(...)` calls.
  - `captureRoutes()` handler-capture tests: `packages/api/src/test/daemonRoutes.test.ts`, `packages/api/src/test/codeEvidenceRoutes.test.ts`, `packages/api/src/test/auditBundleRoutes.test.ts`.
- **Reusable exports:** there is **no shared `createSliceApp` helper** in `packages/api/src/test/helpers/` — write the smallest local `buildApp()` per slice file (like `effortRoutes.test.ts`). Import `Fastify` from `fastify` and `validatorCompiler`/`serializerCompiler` from `fastify-type-provider-zod`. For `AppError` status/body mapping, register `registerErrorHandler` from `../errors/plugin.js` (`packages/api/src/errors/plugin.ts`) on the **root** Fastify instance (`await registerErrorHandler(app)`), not a sibling/child scope — `httpApp.ts` registers it on the root instance (`await registerErrorHandler(fastify)`); encapsulation otherwise prevents it from catching child route errors. Prefer `humanHeaders`/`agentHeaders` (`./helpers/httpAuth.js`) over locally signing tokens with a hardcoded secret (`effortRoutes.test.ts` has a legacy local `jwt.sign` helper).
- **Local focused command:** `corepack pnpm --filter @orcy/api test src/test/effortRoutes.test.ts`.
- **CI reach:** Default API `test` → `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)` (required). Bare-Fastify slices are explicitly outside the full-app `startRouteTestApp` rule in [Canonical test harness rules](#canonical-test-harness-rules).
- **Isolation & teardown:** build a fresh `Fastify` instance per suite or test, close with `await app.close()` **before** `closeDb()` in `afterEach`/`finally` so Fastify hooks/requests drain before the DB connection closes. Restore `process.env` keys or mock implementations you changed yourself (Vitest defaults do not restore them). In `captureRoutes` tests, clear captured route maps/mocks between tests.
- **Reason to escalate (and `captureRoutes` ceiling):** `captureRoutes` builds a fake object with `post`/`patch`/`get`/etc. recording callbacks and calls handlers directly — it bypasses Fastify's lifecycle, `preHandler` hooks (auth, rate limits), Zod request validation, serializer/compiler behavior and error-handler mapping. Use it only for handler-argument wiring you do not need middleware for; escalate to a real `Fastify().inject` slice or `startRouteTestApp` as soon as a middleware, validation or error-mapping behavior is part of the claim.

#### Real TCP, MCP stdio, and built CLI processes

- **Path & runner:**
  - API listening-socket tests: `packages/api/src/test/` (`app.listen({ port: 0, host: "127.0.0.1" })` or HTTP server on `127.0.0.1` port `0`) under `@orcy/api` Vitest.
  - MCP tests: `packages/mcp/src/test/` (wire suites + `wireBuild.ts` + `wireGlobalSetup.ts`) and `packages/mcp/src/__tests__/` (dispatch/unit/doc suites) — both run under `@orcy/mcp` `vitest run`. `packages/mcp/vitest.config.ts` `globalSetup` is `src/test/wireGlobalSetup.ts` only: it ensures `@orcy/shared` via `ensureWorkspaceBuild` for a known non-wire selection, and compiles `shared`/`daemon`/`api`/`mcp` once per run (including `shared`, so cold wire runs do not build `shared` twice) when the selection includes wire consumers — or when the selection cannot be narrowed (listing fails or returns empty, which fails safe into the wire build) — setting `WIRE_BUILD_DONE_ENV` so per-file `buildWireTargets` calls become no-ops. Both compiled consumers also call `assertWireBuildReady()` before `buildWireTargets` in `beforeAll`.
  - CLI tests: `packages/cli/test/` (`@orcy/cli` Vitest, `fileParallelism: false`, `globalSetup` `test/cliBuildGlobalSetup.ts` builds the selected target fresh once per run with `--workspace-concurrency=1 --noEmitOnError`, chains built-CLI watch reruns FIFO, and publishes watch build errors via `test/cliBuildReady.ts` `assertBuiltCliReady()`).
- **Nearest examples:**
  - Real TCP API: `packages/api/src/test/realtimeAuth.test.ts` (`.listen({ port: 0 ... })` auth cases over HTTP), `packages/api/src/test/httpAssemblyLifecycle.test.ts` and `packages/api/src/test/taskSuggestionCapabilitiesWire.test.ts` (listening-port wire calls).
  - MCP stdio + HTTP: `packages/mcp/src/test/mcpDispatchWire.test.ts` (MCP SDK `Client` + `StdioClientTransport` against a spawned MCP server and `node:http` `createServer` API stub; covers malformed parameter rejection, recovery to next valid dispatch, and non-JSON body failure redaction — "once, without quoting the body") and `packages/mcp/src/test/automationInspectionWire.test.ts` (spawned process + MCP `Client` + `node:net` / HTTP servers, `mkdtemp` + `rm` cleanup).
  - Built CLI: `packages/cli/test/entry.test.ts` (`beforeAll` calls `assertBuiltCliReady()` to reject a failed `globalSetup` build instead of running stale `dist/`, starts a loopback `node:http` server on `127.0.0.1` port `0` recording method/url/body, spawns `process.execPath` on built `dist` entry with a temp `HOME`, checks exit codes/stdout/stderr and non-JSON response body redaction).
- **Reusable exports:**
  - MCP wire build seam from `./wireBuild.js` (in `packages/mcp/src/test`): `buildWireTargets(packageDir: string): void`, `WIRE_BUILD_DONE_ENV` (`"ORCY_MCP_WIRE_BUILD_DONE"`), and `assertWireBuildReady(): void` with `WIRE_BUILD_ERROR_KEY` (`"orcyMcpWireBuildError"`). Discovery: `node scripts/test-helpers.mjs build wire`. A wire test file calls `assertWireBuildReady()` then `buildWireTargets(MCP_PKG)` at the start of `beforeAll` before spawning servers (see `packages/mcp/src/test/automationInspectionWire.test.ts`, where `MCP_PKG` is the `packages/mcp` root): `assertWireBuildReady()` throws the `project.provide`/`inject` error published by `wireGlobalSetup` after a failed watch rebuild, and `buildWireTargets` runs `corepack pnpm ... build --noEmitOnError` for `shared`/`daemon`/`api`/`mcp` only when `WIRE_BUILD_DONE_ENV !== "1"` (so after `wireGlobalSetup` has run it returns immediately). `wireBuild.ts` also documents why commands omit a `--` separator: pnpm forwards `--` literally to the child command.
  - Daemon standalone fixture helpers from `./helpers/standaloneDaemonFixture.js`: `createDaemonFaultProxy(upstreamBaseUrl: string)`, `createWorkerHabitat(name: string, workerSource: string, root: string)` (sets up a scratch git repo and worker files under `root`, which the caller owns and removes) and `waitingWorkerSource(exitMarker: string, ...)` (`node scripts/test-helpers.mjs standalone` finds all three). Consumers: `packages/api/src/test/daemonTerminalOutcomeCli.test.ts` and `packages/api/src/test/daemonTerminalOutcomeWire.test.ts`.
  - CLI wire server from `./helpers/cliWire.js` (in `packages/api/src/test/helpers`): `startCliWireServer(options?: { home?: string; onLog?: (line: string) => void })` → `{ app, baseUrl, home, run, close }` (`node scripts/test-helpers.mjs cli wire` finds it; self-tests in `packages/api/src/test/cliWire.test.ts`). It boots the full app through `startRouteTestApp`, listens on `127.0.0.1:0` and returns the bound `baseUrl`, which it reads from Fastify's "Server listening at …" log line because `HttpRuntimeHandle.listen()` exposes no address — so no test probes a port first. It creates a disposable `HOME`, and `server.run(command, args, { cwd, env?, timeout?, stdin?, onStderr?, onExit? })` runs one child over a minimal `PATH`/`HOME`/`ORCY_API_URL` environment and reports `{ code, stdout, stderr }` (a child that dies by signal rejects). `close()` ends children still running (`SIGTERM`, then `SIGKILL`), removes `home`, and closes the app and DB; every step runs even when an earlier one fails, and `close()` then rejects with that first error. The helper builds nothing: each test file names its own entry (source, built or installed), which is what lets `ensureApiTestBuildGlobalSetup.ts` decide from the selected file's text whether to build the CLI — keep built and installed entry paths in the test file, never in a shared helper. Consumers: `habitatReadsCliWire`, `missionListCliWire`, `taskUpdateCliWire`, `taskPublicationCliWire`, `clientReplayPolicyWire` and `humanOperatorCliWire` under `packages/api/src/test/`.
  - Standard Node primitives (`node:http` `createServer`, `node:net` `createServer` for free-port probing when needed, `child_process.spawn`/`fork`) — prefer binding port `0` and reading `server.address().port` instead of probe-then-bind races; the assembled runtime hides its server, so its wire tests take the address from `startCliWireServer`.
- **Local focused commands:**
  - `corepack pnpm --filter @orcy/api test src/test/realtimeAuth.test.ts`
  - `corepack pnpm --filter @orcy/mcp test src/test/mcpDispatchWire.test.ts` (`mcpDispatchWire.test.ts` runs the source entrypoint via `tsx` and only ensures `@orcy/shared`; selecting a `wireBuild.js` consumer such as `src/test/notificationSelfServiceWire.test.ts` triggers the run-level four-package `wireGlobalSetup` build once)
  - `corepack pnpm --filter @orcy/cli test test/entry.test.ts` (`corepack` must be on `PATH` — Node 24 contract provides it)
- **CI reach:** API wire files in default `test` → API shards on Node 24 (required). MCP wire files → `workspace-part (mcp daemon shared)` (`test` is plain `vitest run` with no exclusions) under required `Workspace tests (Node 24)`. CLI `entry.test.ts` → `workspace-part (cli)` under required `Workspace tests (Node 24)` (CI pre-builds `pnpm --filter @orcy/cli... build`, and `test/cliBuildGlobalSetup.ts` builds `@orcy/cli...` fresh once per run before workers start).
- **Isolation & teardown:**
  - Bind loopback only (`127.0.0.1`), port `0` for ephemeral allocation. Never leave a server listening after `afterAll` — close servers with a callback promise and close client transports/sockets (`client.close()` for MCP `Client`, `transport.close()` where separate, abort keep-alive fetches) so `server.close()` can finish.
  - Spawn children with an explicit scrubbed `env` (set `DB_PATH` to an owned temp DB, `HOME`/`ORCY_HOME` to owned temp dirs, `ORCY_API_URL` to your ephemeral server — never inherit an env pointing at `~/.orcy/orcy.db` or a real dev server). Capture stderr into a bounded tail buffer for failure diagnostics.
  - Kill children you started (`SIGTERM`, then bounded `SIGKILL` if unresponsive) and **await their `exit`/`close` event in `finally`/`afterAll`** before `rmSync` of temp dirs. Bound every readiness wait so a dead child fails fast rather than hanging until suite timeout (`localRoleAdministrationSerialization.test.ts` rejects pending waits on early worker exit).
  - Never run parallel ad-hoc `tsc`/`pnpm build` commands writing the same `dist/` tree from concurrently running `it` blocks — rely on the run-scoped coordinators (`wireGlobalSetup`, `compiledApiGlobalSetup`) so spawned API/MCP/CLI children never link half-written output.
- **Reason to escalate (what this buys that injection does not):** process exit codes and signal disposition, stdout vs stderr contract, stdio framing and MCP protocol serialization, real TCP keep-alive/SSE streaming, and module resolution from compiled `dist/` output. Pure flag/action permutations belong in in-process unit tests (see [PR 2](#pr-2-cli-parser-vs-terminal-behavior)).

#### Crash, concurrency, and multi-process lock ownership

- **Path & runner:** `packages/api/src/test/` with worker entrypoints in `packages/api/src/test/fixtures/`, run under `@orcy/api` Vitest. Note API `test` excludes `extractionRerunConcurrency.test.ts` and `stagedEnforcementOverlap.test.ts` from the default parallel run.
- **Nearest examples:**
  - `packages/api/src/test/localRoleAdministrationSerialization.test.ts` (default `test` included): `fork` workers (`fixtures/role-admin-race-worker.mjs` on `useCompiledApi().distDir` with `execArgv: []`, `fixtures/role-admin-exit-worker.mjs`) over a real file DB created by `initDb` in `mkdtempSync(join(tmpdir(), "role-admin-race-"))`; worker early exit rejects pending IPC waits; harness self-tests verify killed/reaped workers; header distinguishes forced stale-read test 1 from true simultaneous in-reservation races (tests 2–4).
  - `packages/api/src/test/f4BusyTimeout.test.ts` (`fork` of `fixtures/f4-lock-holder.mjs` holding external write lock on native DB file; proves `PRAGMA busy_timeout` = 5000 on `initDb` connection, bounded wait-and-succeed on short lock, and surfaced `SQLITE_BUSY` past bound; `afterEach` `closeDb()` + DB file cleanup).
  - `packages/api/src/test/agentReviewDecisionRace.test.ts` (uses `fixtures/agentReviewDecisionRaceWorker.mjs` on `useCompiledApi().distDir` with `execArgv: []`; `approve ∥ reject` yields exactly one terminal transition and event; also tests wedged-child SIGKILL bounded teardown and already-exited child fail-fast).
  - Opt-in: `packages/api/src/test/extractionRerunConcurrency.test.ts` (`test:extraction-concurrency`, two worker processes allocating monotonic rerun generations) and `packages/api/src/test/stagedEnforcementOverlap.test.ts` (`test:staged-overlap`, spawns two concurrent Vitest child processes of `stagedEnforcementMigration.test.ts` staggered by ~2 s).
- **Reusable exports:**
  - No shared `runRace` library export exists — write a small local owned-worker harness (`OwnedWorker` in `localRoleAdministrationSerialization.test.ts` is local, non-exported) with IPC `READY`/`GO` barriers, message queues, early-exit rejection and idempotent `dispose()`. Reuse fixture worker entrypoints from `src/test/fixtures/` by path (`join(import.meta.dirname, "fixtures", "<worker>")`) or write a minimal new entry script under `fixtures/` for a new subsystem (never import a worker entrypoint module into the test process).
  - Run-dir helpers `allocateStagedRunDir` / `recoverStaleRuns` from `./helpers/stagedRunDir.js` when sharing a parent run root across overlapping runs (`node scripts/test-helpers.mjs staged`).
  - For Drizzle read-then-write allocations inside a transaction, use `{ behavior: "immediate" }` so the write reservation is taken up front rather than Drizzle's default `DEFERRED` transaction (tracked examples: `packages/api/src/repositories/claimAuthority.ts`, `packages/api/src/repositories/agent.ts`).
  - Verify callback dispatch setup where relevant: dispatch worker tests must call `registerCreationDispatchAdapters()` (from `../services/taskCreationDispatchAdapters.js`) before `runDispatchWorkerPass()` (`workflowServiceRecovery.test.ts` pattern).
- **Local focused commands:**
  - Default-included race suites: `corepack pnpm --filter @orcy/api test src/test/localRoleAdministrationSerialization.test.ts src/test/f4BusyTimeout.test.ts`
  - Extraction concurrency (opt-in script, CI-reached): `corepack pnpm --filter @orcy/api run test:extraction-concurrency` (`vitest run src/test/extractionRerunConcurrency.test.ts --fileParallelism=false`)
  - Staged overlap (opt-in script, **not in CI**): `corepack pnpm --filter @orcy/api run test:staged-overlap` — note this spawns nested Vitest processes and has a long internal budget (`vi.setConfig({ testTimeout: 600_000 })` inside the file); run it alone, never parallel with another heavy run on the same checkout.
- **CI reach:**
  - Default-included race files run in `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)` under `--maxWorkers=4` — your tests run alongside other CPU-heavy files, so never gate correctness on wall-clock deadlines or assume single-process timing.
  - `extractionRerunConcurrency.test.ts` is excluded from default API `test` and runs in its own `workspace-part (extraction concurrency)` leg via `pnpm --filter @orcy/api run test:extraction-concurrency` after `pnpm --filter @orcy/api... build` — required through `Workspace tests (Node 24)`.
  - `stagedEnforcementOverlap.test.ts` is excluded from default API `test` and **not referenced by `.github/workflows/` or `hooks/pre-push`** — it runs only when someone explicitly runs `test:staged-overlap`. Any correctness guarantee that must block merges belongs in a CI-selected suite (with overlap *mechanism* tested inside CI-reached suites rather than relying on a non-CI script).
- **Isolation & teardown:**
  - Native file DB per suite/run in an owned temp dir; parent opens `initDb(dbPath)` for seeding then `closeDb()`s or keeps only short transactions before starting workers — never hold an open write transaction in the parent while workers contend. Each forked worker opens its **own** `better-sqlite3` connection in its own process (pass `dbPath` string over IPC, never a DB handle).
  - Track every forked child in an owned collection. On any assertion failure or early child exit, reject pending waits, `SIGKILL` remaining workers, `await` all child exits in `finally` (and again defensively in `afterEach`/`afterAll`), then `closeDb()` and `rmSync` only your owned run/temp directory.
  - **Self-spawn safety:** if a test spawns a runner process (like `stagedEnforcementOverlap.test.ts`), its child command must target a fixed, smaller child file that never includes the spawning file itself (or uses an explicit non-recursive guard env/arg that fails closed), with bounded worker count and hard child timeouts — never spawn `pnpm test` on a glob that can match the spawning test.
  - Prove interleavings with IPC messages, barrier files or a test-owned seam hook (like `localRoleAdministrationSerialization.test.ts`'s ledger-version write seam) — **never `setTimeout` sleeps as synchronization and never `elapsed < X ms` timing thresholds as correctness assertions**. Do not use retry-to-green (`--retry` or loop-until-pass) to hide a race.
  - **Anti-false-pass control:** give racing actors valid standing to reach the guarded write, and assert the loser's failure is the intended conflict code, not an earlier denial. `localRoleAdministrationSerialization.test.ts` makes both actors governors of the same habitat explicitly so the loser hits the ledger CAS instead of failing `AUTHORIZATION_DENIED` before reaching the lock — if both actors 403'd, the race assertions would pass without testing concurrency at all. Likewise assert final row counts/state in the DB, not just that a promise rejected.
- **Reason to escalate:** reserve this boundary for genuine cross-connection/cross-process interleavings, lock/busy-timeout semantics, fencing and crash cleanup. Sequential `beforeEach` DB tests and single-connection `.inject()` tests already catch non-atomic pre-check logic (wrong state transitions, missing `WHERE expectedVersion`, bad conflict codes) far more cheaply — pin the sequential contract there and keep only the genuine races here.

#### UI pure Node logic

- **Path & runner:** `packages/ui/src/**/*.test.ts` (and non-rendering `.test.tsx`) under `@orcy/ui` `vitest run --passWithNoTests`. `packages/ui/vitest.config.ts` defaults `environment: 'jsdom'`, has `globals` unset (`false` in Vitest defaults), has **no `setupFiles`** (the old `vitest.setup.ts` global board mock was removed), sets `globalSetup: ['../../scripts/ensure-workspace-build.mjs']` and `exclude: ['e2e/**', 'node_modules/**', 'dist/**']`. Opt a pure logic file into Node with `// @vitest-environment node` as line 1 — no new config file needed.
- **Nearest examples:**
  - `packages/ui/src/lib/habitatMutations.versionConflict.test.ts` (`// @vitest-environment node` + `isVersionConflict` from `./habitatMutations.js` — table-driven classification of `409` `VERSION_CONFLICT` vs guard codes and non-`ApiError` throwables).
  - `packages/ui/src/store/slices/uiSlice.test.ts` (`// @vitest-environment node` + `createUiSlice` — fresh `set` mock and slice per test in `beforeEach`).
  - `packages/ui/src/lib/task-helpers.test.ts` and `packages/ui/e2e.helpers.test.ts` (latter lives at package root, outside `e2e/`, so `e2e/**` exclude does not catch it — tests `e2e/helpers.ts` `login`/`withHabitat` over `node:http` with Playwright's `request` client and mocked backoff timer).
- **Reusable exports:** the pure function or slice factory itself (`isVersionConflict` from `./habitatMutations.js`, `createUiSlice` from `./uiSlice.js`); pure shared helpers from `@orcy/shared` (`globalSetup` ensures `@orcy/shared` `dist` exists). There is **no shared UI fixture-helper package** — construct plain typed input objects in your file and do not import API `factories/` across package boundaries (API factories use DB-shaped types and vitest config roots of `@orcy/api`).
- **Local focused command:** `corepack pnpm --filter @orcy/ui test src/lib/habitatMutations.versionConflict.test.ts` (or `src/store/slices/uiSlice.test.ts`). Avoid passing directory names like `src` alongside a file path (Vitest ORs positional substring filters).
- **CI reach:** `workspace-part (ui)` leg in `lint-and-tests.yml` runs `pnpm --filter @orcy/shared build` then `pnpm --filter @orcy/ui test` — aggregated into required `Workspace tests (Node 24)`. `Typecheck (all packages)` runs `@orcy/ui` `tsc --noEmit`, which includes `src/**/*` and typechecks these files. (`Lint (oxlint)` runs `oxlint packages/*/src`, so `packages/ui/src` files are linted while package-root `e2e.helpers.test.ts` is outside `packages/*/src` — note where lint looks.)
- **Isolation & teardown:**
  - `globals` is `false`, so import `{ describe, it, expect, vi, beforeEach, afterEach }` from `"vitest"` explicitly rather than relying on globals.
  - Construct fresh slice stores/inputs per test in `beforeEach` (as `uiSlice.test.ts` does with a fresh `set = vi.fn()` per test). `clearMocks: true` clears mock calls only; `vi.mocked(fn).mockReturnValue` overrides, module-level arrays and store singletons leak across `it` blocks unless reset.
  - `vi.stubGlobal`, fake timers (`vi.useFakeTimers()`) and `process.env` changes must be undone in `afterEach` (`vi.unstubAllGlobals()`, `vi.useRealTimers()`, restore env) because `unstubGlobals`/`unstubEnvs`/`restoreMocks` are all `false` by default.
  - Do not touch `window`, `document` or `localStorage` in a `node`-pragma file; if a helper genuinely needs DOM APIs (or its transitive imports read `window` at module load), put the test in jsdom instead of stubbing a fake DOM in pure logic tests.
- **Reason to escalate:** choose this seam for state machines, reducers/slices and classifiers with no DOM. Escalate to mounted jsdom when the regression lives in React rendering, hook lifecycles, DOM event handlers or `localStorage` integration; escalate to Playwright when only a real browser keyboard/layout engine exposes it.

#### Mounted jsdom component tests

- **Path & runner:** `packages/ui/src/**/*.test.tsx` (and DOM `.test.ts`) under `@orcy/ui` Vitest with default `environment: 'jsdom'` (`jsdom@31.3.0` in lockfile; `jsdom` requires `^22.22.2 || ^24.15.0 || >=26.0.0`, satisfied by both Node floors). `// @vitest-environment jsdom` pragma is optional (default is already jsdom) and harmless (`Dialog.test.tsx` omits it; `LoginForm.test.tsx` includes it).
- **Nearest examples:**
  - `packages/ui/src/components/ui/Dialog.test.tsx` — Escape/IME (`isComposing`, `keyCode 229`), backdrop click, the Dialog's **own JS** Tab/Shift+Tab wrap handlers, focus return to trigger on Escape, nested-dialog stack; calls `cleanup()` in `afterEach` and imports `@testing-library/jest-dom/vitest`.
  - `packages/ui/src/components/auth/LoginForm.test.tsx` — `MemoryRouter` wrapper, `beforeEach(vi.clearAllMocks)` + `afterEach(() => cleanup())`, accessible label queries.
  - `packages/ui/src/components/habitat/Habitat.drag.test.tsx` — captures dnd-kit handlers to invoke drag logic directly with controlled mocks (`moveMock` via `vi.hoisted`).
  - `packages/ui/src/components/habitat/AuditExportModal.served.test.tsx` — a jsdom **crossing** test: mounts the real `AuditExportModal` with production `api/transport.ts` over a real HTTP socket to a real `Fastify` instance serving `auditExportRoutes` and a real test DB, comparing the `URL.createObjectURL` Blob against an independent request to the same route. Loads `@orcy/api` sources through runtime-computed dynamic import so UI `tsc` `rootDir` (`src`) stays respected (TS6059 fence).
- **Reusable exports:**
  - `@testing-library/react`: `render`, `screen`, `fireEvent`, `waitFor`, `cleanup` (and `act` where driving non-Testing-Library updates). **`@testing-library/user-event` is not installed** in `@orcy/ui` (`packages/ui/package.json` has no such dependency) — do not import it.
  - `import '@testing-library/jest-dom/vitest';` in **each** test file that uses DOM matchers (`toBeInTheDocument`, `toHaveClass`, `toBeVisible`, etc.) — there is no global `setupFiles` importing it.
  - `MemoryRouter` from `react-router-dom`; `QueryClient` + `QueryClientProvider` from `@tanstack/react-query` (create a fresh `new QueryClient({ defaultOptions: { queries: { retry: false } } })` per test so retries and cached queries don't bleed across tests).
  - No shared `renderWithProviders` helper module exists — write a tiny local `renderWith...` wrapper in your file when repeated setup would otherwise dominate. Zustand slices can be driven via the store or props (ephemeral state in `habitatStore.ts` vs React Query server data boundary is described in `CONTRIBUTING.md`).
- **Local focused command:** `corepack pnpm --filter @orcy/ui test src/components/ui/Dialog.test.tsx`.
- **CI reach:** Every non-excluded file here runs in `workspace-part (ui)` (`pnpm --filter @orcy/ui test`) under required `Workspace tests (Node 24)`. Only the explicitly named `Dialog.test.tsx` also runs in `production-migration.yml` `Exercise jsdom at the Node floor` (required floor contexts `Production migration gate (Node 24.24.0)` and `Production migration gate (Node 26.15.0)`); other new `.test.tsx` files do **not** run on Node 26 CI jobs unless explicitly added to a workflow. `Typecheck (all packages)` checks `src/**/*.tsx` types.
- **Isolation & teardown:**
  - Call `afterEach(() => cleanup())` (or `afterEach(() => { cleanup(); ... })`) in every file that calls `render`. With `globals: false` and no `setupFiles`, do not rely on Testing Library's global-`afterEach` auto-cleanup hook — both `Dialog.test.tsx` and `LoginForm.test.tsx` clean up explicitly.
  - Also clean per-test browser-ish stubs in `afterEach`: `vi.unstubAllGlobals()` for stubbed `fetch`/`localStorage` getters, restore prototype patches (`Element.prototype.scrollIntoView`, `matchMedia`, `ResizeObserver` mocks), clear `QueryClient` (`queryClient.clear()`) or discard it with a fresh client per test, and `vi.useRealTimers()` after fake timers (`waitFor` interacts poorly with fake timers unless timers are advanced deliberately).
  - Mock factories must include every runtime export consumers import (see module-mock rule above); `vi.hoisted` is for bindings referenced inside `vi.mock` factories (`Habitat.drag.test.tsx` `moveMock`).
- **Reason to escalate (jsdom limits):** jsdom implements DOM APIs and `document.activeElement`, but it is **not a browser layout or user-interaction engine**. `fireEvent.keyDown(el, { key: "Tab" })` dispatches a synthetic event only — it does **not** move focus to the next tabbable element; it passes in `Dialog.test.tsx` only because `Dialog.tsx` itself calls `.focus()` in its keydown handler. Likewise jsdom does not synthesize a button `click` from `Space`, compute real Tailwind layout/overflow or focus-ring geometry, or model native file-download saving. Escalate to Playwright for native Tab order, Space/Enter default activation, computed focus styles, real download bytes on disk and viewport pointer hit-testing.

#### Playwright browser suites and standalone controls

- **Path & runner:** Playwright specs (`*.spec.ts`) under `packages/ui/e2e/` run by `@playwright/test` — never by Vitest (`packages/ui/vitest.config.ts` excludes `e2e/**`). Four configs select disjoint-except-one sets of specs; full selector table and commands are in [Playwright configs and selectors](#playwright-configs-and-selectors) and `### Playwright Configuration` under Test Configuration. Default local runs use system Google Chrome (`channel: "chrome"`).
- **Nearest examples:**
  - Standalone controls (no API/DB/listening server; component code bundled in memory with Vite `build({ ..., write: false })` and HTTP stubbed via `page.route`):
    - `packages/ui/e2e/habitat-signals-controls.spec.ts` — bundles `HabitatPulsePanel` via a virtual module entry (`configFile: false`), stubs `page.route("**/*", ...)` with JSON, mounts into `page.setContent('<div id="root"></div>')` + `page.addScriptTag({ content: chunk.code, type: "module" })`, then asserts `locator("button button")` count `0` and real `page.keyboard.press("Tab")` / `Enter` / `Space` focus and `aria-expanded` behavior.
    - `packages/ui/e2e/mobile-column-scroll.spec.ts` — real `<Habitat>` mobile branch at `390x844`, swipe vs vertical gesture checks, desktop control check.
    - `packages/ui/e2e/audit-export-download.spec.ts` — real `AuditExportModal` in Chrome with recorded served route bytes and `page.route` interception; asserts downloaded file bytes read from disk (`csv`/`json`/`jsonl` × populations via nested loops), refused-export reason and account-changed late-arrival suppression. Companion transport+route proof at cheaper seam: `packages/ui/src/components/habitat/AuditExportModal.served.test.tsx` (jsdom).
    - `packages/ui/e2e/runtime/runtime-matrix.spec.ts` — mounts the real production `App` (Tailwind CSS guard, light/dark theme boot/persistence without storage rewrites, focus visibility and controls, POST payload callback).
  - Server-backed default config specs: `packages/ui/e2e/board-ux.spec.ts` (explicitly tests what mocked unit tests cannot: API mutation → real SSE network delivery → React Query reconcile → DOM update; header points to `Habitat.drag.test.tsx` for dnd-kit unit-level handler simulation), `packages/ui/e2e/habitat.spec.ts`, `packages/ui/e2e/extraction-ux.spec.ts` and `packages/ui/e2e/mobile-column-scroll.spec.ts`.
  - Seeded isolated flow: `packages/ui/e2e/learning-loop-seeded.spec.ts` (Learning Loop opt-in flow against its own servers — see [Seeded Learning Loop flow](#seeded-learning-loop-flow-isolated-harness)).
- **Reusable exports & local harness rule:**
  - For **server-backed** specs on `playwright.config.ts`: `packages/ui/e2e/helpers.ts` exports `login`, `authenticatePage`, `createHabitat`, `createMission`, `withHabitat` (creates and cleans up a Habitat even on scenario throw), `deleteHabitat` and related API helpers. Prefer `withHabitat` so fixtures don't accumulate in the DB. Note `helpers.ts` already retries `429` up to four times with backoff — still don't write tests that rely on rate-limit bursts without intent.
  - For **standalone** controls (`playwright.habitat-controls.config.ts` has no `webServer`): do **not** import `login`/`createHabitat` from `helpers.ts` — there is no server to answer them. There is **no exported shared Vite-bundle fixture harness** for standalone specs; each of the standalone specs keeps its own small local `entry` string + `vite.build` + `page.route` block. Reusing that established local pattern in one spec file (rather than creating a new cross-file helper abstraction for two call sites) is intentional — keep the local fixture minimal and clean up what your spec creates. Playwright itself provides `test`, `expect` from `@playwright/test` (import from `@playwright/test`, not `vitest`).
- **Local focused commands:**
  - Six standalone controls: `corepack pnpm --filter @orcy/ui test:e2e:habitat-controls`
  - One standalone spec: `corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts habitat-signals-controls.spec.ts`
  - List selected tests without starting servers or opening a browser: `corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts --list` (works for any `-c` config; `--list` collects only).
  - Default server-backed specs: `node run-e2e.js` from repo root (see [Running E2E tests](#e2e-tests) — POSIX only). Requires Google Chrome for `channel: "chrome"` (`run-e2e.js` runs `node packages/ui/install-browser.js` for its browser setup; standalone Playwright CLI commands expect system Chrome present). Also build `@orcy/shared` first on a fresh checkout for specs that import it (`corepack pnpm --filter @orcy/shared build` — CI does this before habitat controls).
- **CI reach:** **Only** `test:e2e:habitat-controls` runs in CI — `workspace-part (habitat controls)` leg (`build: pnpm --filter @orcy/shared build`, `test: pnpm --filter @orcy/ui test:e2e:habitat-controls`) aggregated into required `Workspace tests (Node 24)`. Verified hosted evidence on base `9d59f770` ([run 51989460123, job 160744070251](https://github.com/waterworkshq/orcy/actions/runs/51989460123/job/160744070251)): `test:e2e:habitat-controls` ran and passed (parallel workers — config does not pin `workers`). **Not run by any CI workflow:** default `playwright.config.ts` specs (`board-ux`, `extraction-ux`, `habitat`, plus `mobile-column-scroll`), `test:e2e:seeded` (`learning-loop-seeded`), `test:e2e:seeded:safety`, `typecheck:e2e`, and `e2e/visual` controls — these are explicit local opt-in commands. If a regression must block merges in CI, place it in a config CI selects (habitat controls or Vitest) rather than only in `board-ux.spec.ts` or `playwright.config.ts`.
- **Isolation & teardown:**
  - Playwright gives each test a fresh isolated browser context and `page` by default; routes registered with `page.route(...)` are scoped to that page. If you create extra `browser.newContext()` instances manually, close them (`await context.close()`) in `afterEach`/`finally` or test teardown; don't leave detached pages open across tests.
  - Standalone fixtures bundle into memory (`write: false`) — never write fixture builds into tracked `packages/ui/src` or committed baseline paths. Refuse uncontrolled temp/output paths (follow `playwright.seeded.config.ts` / `playwright.visual.config.ts` ownership checks for directory cleanup).
  - Avoid `.only` / `test.only` in commits: `playwright.config.ts`, `playwright.seeded.config.ts` and `playwright.visual.config.ts` set `forbidOnly: !!process.env.CI`, so focused tests fail CI outright (habitat controls config does not set `forbidOnly`, but `.only` silently skips sibling cases — never commit it).
  - Do not use `page.waitForTimeout(ms)` sleeps for state sync — assert with Playwright's auto-retrying `expect(locator)...` / `toBeVisible` / `toBeFocused` / `toHaveAttribute`. For offscreen or covered elements, Playwright's actionability check ("receives pointer events") can time out: fix the layout/viewport or scroll the element into view; use `{ force: true }` only when intentionally testing handler logic without hit-testing and say why in a comment (never substitute `dispatchEvent('click')` when the point of the test is real user clickability).
- **Reason to escalate:** Playwright is the only seam here with a real browser's HTML parser/DOM behavior, tabbable focus engine, default keyboard activation, CSS layout/viewport geometry and native download manager. Keep business-rule permutations in pure Node/jsdom; use Playwright for a small number of high-signal end-to-end UI witnesses.

#### Root scripts (node:test runner)

- **Path & runner:** `scripts/*.test.mjs`, executed by Node's built-in test runner (`node:test`) via root `package.json` script `"test:scripts": "node scripts/ensure-workspace-build.mjs && node --test scripts/*.test.mjs"`. `.mjs` files import Node builtins (`node:test`, `node:assert/strict`, `node:child_process`, `node:fs`, `node:path`, `node:os`, `node:crypto`, `node:module`) with plain ESM imports — no Vitest, no TypeScript compiler on the `.mjs` file itself.
- **Nearest examples:**
  - `scripts/reset-password.test.mjs` — CLI flag/stdin/PTY tests against `scripts/reset-password.ts` via `tsx` loader, real SQLite DB readback with `better-sqlite3`, template DB reuse + per-case copy, scrubbed env allowlist (`BASE_ENV` passes only `PATH`, `TMPDIR`, `LANG`, `SHELL` plus explicit `HOME`/`DB_PATH`/`NODE_ENV`), inline Python `pty.openpty()` helper for real TTY tests.
  - `scripts/run-e2e-ownership.test.mjs` and `scripts/run-e2e-api-port.test.mjs` — copy `run-e2e.js` into a temporary fixture tree with stubbed `pnpm`/process shims to verify process-group cleanup, failure exit codes and port/`DB_PATH` propagation without starting real servers.
  - `scripts/test-helpers.test.mjs` — tests `scripts/test-helpers.mjs` discovery behavior and flags.
- **Reusable exports:** none shared as an importable test-helper library (these tests use local functions `runCli`, `makeCase`, `runPty` and Node `node:test` hooks `test`, `before`, `after` plus subtests `await t.test(...)`). Keep local helpers inside the one `.test.mjs` file that owns them. Note `scripts/*.test.mjs` resolve the repo root via `resolve('.')` in `reset-password.test.mjs` — **run from the repository root**, not from `scripts/` or another cwd. Also note `reset-password.test.mjs` picks `scratchBase = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir()`: it creates unique `mkdtempSync` subdirectories inside that parent, so concurrent checkouts get unique case dirs, but disk space in that parent is shared.
- **Local focused commands:**
  - Full root-script gate (with `@orcy/shared` missing-output build first): `corepack pnpm test:scripts`
  - One file: `node --test scripts/reset-password.test.mjs` (when running `node --test` directly on a fresh checkout, build `@orcy/shared` first with `corepack pnpm --filter @orcy/shared build` because `scripts/*.test.mjs` spawn scripts importing workspace `dist/` — `ensure-workspace-build.mjs` is what `test:scripts` normally runs for you).
  - Do not pass a single filename as an argument after `corepack pnpm test:scripts <file>`: `test:scripts` already ends with `node --test scripts/*.test.mjs`, so your extra path would be appended **in addition to** the expanded glob and all root script tests would still run. Use `node --test scripts/<name>.test.mjs` for one file.
- **CI reach:** `workspace-part (root scripts)` leg (`build: pnpm --filter @orcy/shared build`, `test: pnpm test:scripts`) under required `Workspace tests (Node 24)` on Node 24. Root `pnpm test` also runs `test:scripts` locally before `corepack pnpm -r test`. Coverage gaps to know: `scripts/*.mjs` are not typechecked by `tsc` (`scripts/` is outside package `tsconfig` `include` and `.mjs` isn't in TS `include` globs) and `pnpm lint` (`oxlint packages/*/src`) does not scan `scripts/` — the executable `node --test` assertions and your own input validation are the checks on root `.mjs` tests.
- **Isolation & teardown:**
  - `node --test` runs each matched `.test.mjs` file in its own child Node process by default — top-level `before`/`after` hooks run per file. Within one file, prefer sequential subtests (or pass `{ concurrency: false }` to `test` when mutating process-global state or ports) rather than unbounded parallel subtests hitting one DB/server.
  - Bind `HOME`, `TMPDIR`, `DB_PATH` to per-case `mkdtempSync` directories and pass a **scrubbed child `env`** built from an allowlist (like `reset-password.test.mjs` `BASE_ENV`) so ambient `DB_PATH`, `ORCY_HOME`, `NODE_ENV` or credentials cannot steer the script under test at a real user DB.
  - Give every child `spawn`/`spawnSync` an explicit finite `timeout` and `killSignal` (e.g. `'SIGKILL'`) and clean temp dirs in `finally` or `t.after(...)` only after child processes have exited. For background servers, bind `127.0.0.1` port `0` and close in `after`/`finally` (see `scripts/run-e2e-ownership.test.mjs` fixture design for testing cleanup failures with shims rather than real leaked processes).
  - Never create files in `~/.orcy`, `packages/api/orcy-dev.db` or the real repository root DB paths; check `git status --short` stays clean of untracked DB artifacts after runs.
- **Reason to escalate:** use this boundary for script entry-point contracts (argv parsing, stdin/TTY admission, signal and exit codes, filesystem locks/atomic links, supervisor cleanup). When reusable logic lives in a package module (`packages/cli/src/program.ts`, a service, or `scripts/`-adjacent pure logic), test pure permutations in that package's Vitest suite where TypeScript and `tsc` also check them, and keep only a few subprocess witnesses here.

#### Installer tests (@orcy/installer)

- **Path & runner:** `packages/installer/test/**/*.test.ts` — `@orcy/installer` Vitest (`packages/installer/vitest.config.ts`: `environment: "node"`, `globals: true`, `include: ["test/**/*.test.ts"]`, `fileParallelism: false`, `globalSetup: ["../../scripts/ensure-workspace-build.mjs"]`). `fileParallelism: false` runs test files one at a time (`maxWorkers` constrained to 1 by Vitest for file parallelism), while Vitest's default `isolate: true` still gives each file a fresh module registry.
- **Nearest examples:**
  - Hermetic installer module suites using `setup.js`: `packages/installer/test/atomic-write.test.ts` (imports `"./helpers/setup.js"` then `{ orcyHome, manifestPath }` from `"./helpers/setup.js"` **before** `../src/atomic-write.js` and `../src/manifest.js`), `packages/installer/test/agent-deletion-blocker.test.ts`, `packages/installer/test/characterizes-idempotency.test.ts`.
  - Real shell bootstrap (deliberately **no** `setup.js`): `packages/installer/test/install-sh-bootstrap.test.ts` — its header explains why: `setup.ts` mocks `node:child_process` globally, which would break spawning `sh` on real `install.sh`. It runs the real `install.sh` in a temp `HOME` with a `PATH` of recorded stubs plus symlinks to real `node`/coreutils and forbidden-command traps (contract includes `describe("install.sh — supported Node.js preflight")` and `describe("install.sh / node-support.ts — Node preflight parity")`). Mentioned sibling `packages/installer/test/clean-install.test.ts` runs the real package manager.
  - Real compiled CLI subprocess with barrier preload: `packages/installer/test/transaction-cli.test.ts` (spawns `process.execPath` with `["--import", preload, entry, ...args]` using `helpers/transaction-cli-preload.mjs` and explicit disposable `HOME`/journal barrier env).
  - `packages/installer/test/uninstall-service-stop.test.ts` and `packages/installer/test/root-package-manager-boundary.test.ts` (the latter imports `./helpers/setup.js` and strips `corepack pnpm` pairs from root `package.json` scripts to assert zero bare `pnpm` tokens; supports `ORCY_ROOT_PKG_JSON_OVERRIDE` fixture seam).
- **Reusable exports:**
  - `packages/installer/test/helpers/setup.ts` (`./helpers/setup.js` — in CLI default scan root `installer`): side-effect harness exports `tempHome()`, `orcyHome()`, `manifestPath()`, `readManifest()`, `countEntries(predicate)`, `createAgentConfigDir()`, `createPatchFile(name)`, `defaultSkillRoot()`, `setExecHook(fn | null)`, `execLog()`, `setNodeVersion(version | undefined)` and `repoPin()`. Discovery: `node scripts/test-helpers.mjs tempHome` or `node scripts/test-helpers.mjs setExecHook` (query by exact symbol name always matches `symbol`).
  - `packages/installer/test/helpers/transaction-cli-preload.mjs` — child-process preload only (not importable into tests as helpers; pass via `["--import", preload]` to spawned Node).
- **Local focused commands:**
  - `corepack pnpm --filter @orcy/installer test test/atomic-write.test.ts`
  - `corepack pnpm --filter @orcy/installer exec vitest run test/install-sh-bootstrap.test.ts -t 'supported Node.js preflight'`
  - Boundary guard alone: `corepack pnpm --filter @orcy/installer exec vitest run test/root-package-manager-boundary.test.ts`
  - On a **fresh checkout** the global setup builds `@orcy/shared` when its `dist/` output is missing; non-`setup.js` suites (and type/const imports from `@orcy/shared` outside the mock) resolve `@orcy/shared` through its `dist/`.
- **CI reach:**
  - Default: `workspace-part (installer)` leg in `lint-and-tests.yml` (`build: pnpm --filter @orcy/shared build`, `test: pnpm --filter @orcy/installer test`) under required `Workspace tests (Node 24)`.
  - `root-package-manager-boundary.test.ts` **also** runs in `production-migration.yml` `Package-manager boundary guard` step on all four `Production migration gate (…)` jobs (all four required contexts) and in installed local `hooks/pre-push` for `main` pushes.
  - Typecheck runs in `Typecheck (all packages)` via `pnpm -r typecheck`, where `@orcy/installer` runs `tsc --noEmit -p tsconfig.test.json` (its dedicated test tsconfig — unlike most packages, installer `typecheck` explicitly targets test types). `Lint (oxlint)` lints `packages/installer/src` (package `test/` is outside `packages/*/src` — installer tests are verified by Vitest and `tsc -p tsconfig.test.json`, not by `pnpm lint`).
- **Isolation & teardown:**
  - **Import order is load-bearing:** `ORCY_PATHS` in `@orcy/shared` is an `as const` value computed at module load, and installer modules capture derived constants at module load (`MANIFEST_PATH` in `manifest.ts`, credentials paths, `PID_FILE`/`WRAPPER_SCRIPT` in `service-installer.ts`). `setup.ts` registers `vi.mock("@orcy/shared", ...)` pointing `ORCY_HOME`/`ORCY_PATHS` at its temp home and sets `process.env.HOME` at module top level. Therefore import `./helpers/setup.js` **before any runtime `../src/...` installer import** (`import type ...` is erased by TypeScript and harmless before it).
  - What `setup.ts` does per file (module top level): creates `M.home = mkdtempSync(join(os.tmpdir(), "orcy-install-test-"))` and `M.orcyHome = <home>/.orcy`, saves and redirects `process.env.HOME`, stubs `globalThis.fetch` (returns fixture agent for `/api/agents`, ok for `/health`, `404` otherwise), mocks `node:child_process` `execSync`/`execFileSync` (records every call into `execLog`; known commands stubbed — `tar` seeds a fake source tree, `curl` writes fake archive, `pnpm`/`npm`/`systemctl`/`launchctl`/`id`/`corepack`/`npx` handled — and **throws `"test execSync: unhandled command: ..."` on any unhandled external command** rather than letting it touch the host), and stubs `@clack/prompts`.
  - Hooks registered by `setup.ts`: `beforeEach` sets `nodeVersion = undefined`, clears `execLog` and deletes/recreates `.orcy` plus known agent-config subdirs (`.claude`, `.bashrc`, `.zshrc`, `.config`, etc.) inside the temp home — it does **not** reset `M.execHook`! Always call `setExecHook(null)` in your test's `afterEach`/`finally` after setting an exec hook so overrides don't leak to later tests. `afterAll` removes the entire `M.home` and restores prior `process.env.HOME` and `globalThis.fetch`.
  - Tests needing real child processes (`install-sh-bootstrap.test.ts`, `transaction-cli.test.ts`, `clean-install.test.ts`) must **not** rely on `setup.js`'s global `child_process` mock — they bind their own temp `HOME`, stub `PATH` bins or preload hooks, and clean up their own directories.
  - Platform boundary: Linux CI runs Linux paths — macOS `launchctl` state detection and platform-specific filesystem behaviors aren't proven by Linux CI. Use stubs/recorded logs for cross-platform command strings and label unexecuted real-platform claims explicitly.
- **Reason to escalate:** pure decision helpers (path/argv/version preflight checks exported from `src/`) can be unit-tested without a wizard state machine; hermetic `setup.js` covers most installer module behavior with real `node:fs` against a temp home. Escalate to real `sh` subprocess (`install-sh-bootstrap.test.ts`) for shell bootstrap/pin/fail-closed behavior, or compiled CLI + `--import` preload (`transaction-cli.test.ts`) for real Node CLI execution crossing filesystem barriers.

#### Separate performance and opt-in workloads

- **Path & runner:** `packages/api/src/test/` files deliberately excluded from the default API `test` script. The default `test` script is `vitest run --exclude src/test/perfWorkflow.test.ts --exclude src/test/stagedEnforcementOverlap.test.ts --exclude src/test/perfNotificationDeliveryQuery.test.ts --exclude src/test/extractionRerunConcurrency.test.ts`. Each `--exclude` file has its own dedicated script — `perfWorkflow`, `perfNotificationDeliveryQuery` and `stagedEnforcementOverlap` are **local-only opt-ins not run by any CI workflow**, while `extractionRerunConcurrency` runs in its own required CI leg (documented under [Crash, concurrency, and multi-process lock ownership](#crash-concurrency-and-multi-process-lock-ownership)).
- **Nearest examples and their dedicated scripts:**
  - `packages/api/src/test/perfWorkflow.test.ts` — script `"test:perf": "vitest run src/test/perfWorkflow.test.ts --fileParallelism=false"`. Absolute wall-clock timing benchmarks (`performance.now()` deltas on workflow-gate claim path and failure bundle/subscriber work). Wall-clock assertions under parallel CPU contention are why it is excluded — don't treat historical millisecond numbers from past runs as expected values on your machine.
  - `packages/api/src/test/perfNotificationDeliveryQuery.test.ts` — script `"test:notification-query-work": "vitest run src/test/perfNotificationDeliveryQuery.test.ts --maxWorkers=1 --no-file-parallelism"`. Exercises the real notification monitor reader against growing native SQLite history. Requires a Unix C compiler (`cc`) and the SQLite headers bundled with `better-sqlite3` to compile an owned temporary observer extension (observes SQLite VM work through the extension API on the existing host connection without linking a second SQLite library; removes the extension afterward). Asserts exact query results and VM-work growth rather than wall-clock thresholds. Related fixtures: `src/test/fixtures/notification-query-startup.mjs` and `notification-query-stmt-status.c`.
  - `packages/api/src/test/stagedEnforcementOverlap.test.ts` — script `"test:staged-overlap": "vitest run src/test/stagedEnforcementOverlap.test.ts"`. Not a latency benchmark: it spawns two overlapping Vitest invocations of `src/test/stagedEnforcementMigration.test.ts` (staggered to land module load inside the first run's window) to prove per-invocation `run-*` directory ownership prevents one run from unlinking another's live database (the historical shared-`rmSync` incident) and leaves no residue in the shared parent dir. Uses `allocateStagedRunDir`/`recoverStaleRuns` from `helpers/stagedRunDir.ts` in the child suite. Excluded because it costs roughly two full staged chains; `vi.setConfig({ testTimeout: 600_000 })` budgets nested child runs.
- **Reusable exports:**
  - `allocateStagedRunDir` / `recoverStaleRuns` (`./helpers/stagedRunDir.js`, `node scripts/test-helpers.mjs staged`) for overlap-safe run dirs. `perfWorkflow.test.ts` and `perfNotificationDeliveryQuery.test.ts` use suite-local setup (`initDb` / `initTestDb` and owned temp dirs) — no shared benchmark harness export exists. For benchmark methodology on this repo, also compare against the published measured baselines cited by `CONTRIBUTING` / issue [#1230](https://github.com/waterworkshq/orcy/issues/1230) rather than hand-keeping result tables in docs.
  - Prefer VM-work, query-count, statement or complexity bounds over wall-clock assertions for new correctness-adjacent performance regressions — the `notification-query-work` test shows how to assert exact rows plus growth of work instead of milliseconds.
- **Local focused commands:**
  - `corepack pnpm --filter @orcy/api run test:perf`
  - `corepack pnpm --filter @orcy/api run test:notification-query-work` (needs `cc` + bundled SQLite headers on Linux; document that dependency in any issue/PR note when you run it)
  - `corepack pnpm --filter @orcy/api run test:staged-overlap` (run alone on the machine)
  - Note: `corepack pnpm --filter @orcy/api test src/test/perfWorkflow.test.ts` **will not run** `perfWorkflow.test.ts` — the `test` script's `--exclude` removes it from Vitest's file set before positional filters apply. You must invoke its dedicated script (or `exec vitest run src/test/perfWorkflow.test.ts --fileParallelism=false` explicitly).
- **CI reach:** **None of `test:perf`, `test:notification-query-work` or `test:staged-overlap` runs in `.github/workflows/` or `hooks/pre-push`.** They are local opt-in only — results belong in the PR body as measured evidence on named trees (with baseline and candidate on identical conditions, not assumed merge-gate passes). By contrast `test:extraction-concurrency` runs in `workspace-part (extraction concurrency)` under required `Workspace tests (Node 24)`. Neither `pnpm test` nor `corepack pnpm -r test` runs any of these separate `test:*` scripts.
- **Isolation & teardown:** run serially on a quiet host — keep `--fileParallelism=false` / `--maxWorkers=1 --no-file-parallelism` in the commands and never loosen them to parallelize a benchmark. Give `notification-query-work` an owned temp output dir for the compiled `.so`/extension and DB, and remove temporary extension/DB artifacts in `afterAll`/`finally` even on assertion failure (existing test cleans its temporary observer extension). Close DB handles (`closeDb()`) before deleting temp dirs. When reporting measurements, record exact base and candidate commit SHAs, Node version (`process.version` and `process.versions.modules`), command, sample counts and raw numbers — and compare identical workload coverage on both sides.
- **Reason to escalate (why separate from default tests):** absolute wall-clock thresholds flake under shared-runner contention and slow down PR feedback with false failures, while nested full-suite spawns multiply host load (and runaway self-spawning tests can exhaust host memory/CPU). Keep merge-blocking assertions deterministic and workload-bounded; opt into heavier benchmarks/overlap experiments explicitly with measured before/after evidence.

### Worked examples: three realistic PRs

Each walkthrough keeps **regression pins** (must fail without the change) distinct from **preservation controls** (already pass without the change and guard what you must not break). Names and paths are real suites at current `main`; use `--list` or focused commands on your checkout to confirm selection before pushing.

#### PR 1: Permission refusal vs concurrent write

**Scenario.** A PR fixes a hole in local role administration: an actor without governor authority on a Habitat/team scope could pass a pre-check on one endpoint, or role grants were checked outside the write reservation so two concurrent governors could double-apply an assignment. Real routes and codes live in `packages/api/src/routes/` and `localRoleAdministration.test.ts`/`localRoleAdministrationRoutes.test.ts`: e.g. `POST /api/v1/role-assignments` returns `201` with `body.assignment` (`state: "active"`, `version: 1`) on success, denials return `403 AUTHORIZATION_DENIED`, unauthenticated returns `401`, missing targets return `404` (this suite pins `404` before governor `403` for missing typed principal — pin your route's own specified order), and stale scope versions return `409 GOVERNANCE_VERSION_CONFLICT`.

**Step 1 — Find owner suites and helpers.**

- Permission owner today: [`packages/api/src/test/localRoleAdministrationRoutes.test.ts`](../packages/api/src/test/localRoleAdministrationRoutes.test.ts) — already covers the permission and CAS matrix, including `member/viewer/outsider denied 403 AUTHORIZATION_DENIED; missing team 404 for anyone`, `governor assigns to agent; regrant revokes old row and mints a fresh ID`, and `stale scope version CAS → 409 GOVERNANCE_VERSION_CONFLICT, nothing written`.
- Concurrent write owner today: [`packages/api/src/test/localRoleAdministrationSerialization.test.ts`](../packages/api/src/test/localRoleAdministrationSerialization.test.ts) — already covers two-actor cross-process concurrent grants, revoke-vs-issue, custody-vs-issue, plus worker-exit harness proofs, using `fixtures/role-admin-race-worker.mjs` (compiled `distDir`) and `fixtures/role-admin-exit-worker.mjs`.
- Run discovery for helper reuse before adding setup:
  - `node scripts/test-helpers.mjs http auth` → `humanJwt`, `bearer`, `humanHeaders`, `agentHeaders` (`./helpers/httpAuth.js`)
  - `node scripts/test-helpers.mjs route` → `startRouteTestApp` (`./helpers/routeTestHarness.js`)
- Check first which harness the owner file uses. `localRoleAdministrationRoutes.test.ts` currently boots its own `createHttpApplication` on `initTestDb` (`beforeEach`/`afterEach`) and logs in users via `/api/auth/login`. **Do not mix a second app lifecycle into that file** — `startRouteTestApp.close()` calls the global `closeDb()`, which would close the shared `initTestDb` database under the file's other app. Extend the existing suite with its own harness when extending that owner, or put a new canonical-harness file alongside it using `startRouteTestApp` + `httpAuth` (see [Canonical test harness rules](#canonical-test-harness-rules) and [HTTP injection: full-app route harness](#http-injection-full-app-route-harness-startroutetestapp)).

**Step 2 — Which cases belong together, and which do not.**

- **Belong together in the permission/route owner suite (HTTP injection on SQL.js):** table of actor types vs expected outcome on `POST /api/v1/role-assignments` (and `POST /api/v1/teams/:teamId/role-definitions`): governor (`201`/`204` expected success), viewer/member/outsider (`403 AUTHORIZATION_DENIED`), unauthenticated (`401`), missing scope/principal (`404` per route's pinned order), and input-shape denials (`400` — unknown keys/type errors per schema). Add them as `it`/`it.each` rows in the one owner suite because they share `seedGrant()`-style setup and differ only in actor/input.
- **Also belong together in cheap unit tests (optional, only if your PR changes the permission predicate itself):** pure/DB-client authorization checks via `evaluatePermissionsWithClient` from `../services/localAuthorization.js` — covers branch combinations without route boilerplate, while 2–3 HTTP cases prove the route actually calls the guard (negative control: denial leaves `role_assignments` and `governance_audit` unchanged, not just status `403`).
- **Belong in a separate serialization suite (native file DB + forked processes):** the cases where **two actors commit overlapping writes at the same time** (concurrent grant-vs-grant on same tuple, revoke-vs-issue, custody/delete-vs-issue). Keep them in the serialization file (`localRoleAdministrationSerialization.test.ts` or a sibling in the same cohort) — never in the `inject()` file.
  - Why: `inject()` on `initTestDb` runs against one in-memory `sql.js` connection on one thread. Even `await Promise.all([reqA, reqB])` serializes synchronous SQLite work on one connection; there are no two writer connections and no cross-process WAL file locks to contend for. A test there labelled "concurrent" can never observe a lost update caused by multi-connection locking.

**Step 3 — Regression pins vs preservation controls.**

For the permission regression (say non-governor member could create an assignment):

- **Regression pin (fails on unpatched base):** new row in the permission matrix: non-governor `member` calls `POST /api/v1/role-assignments` → `expect(statusCode).toBe(403)` with `code`/`error` carrying `AUTHORIZATION_DENIED`, and read-back query confirms zero new `role_assignments` rows and zero new `governance_audit` rows. Reach control: verify a governor using the **same request body** gets `201` (proves body, IDs and `expectedScopeVersion` were valid and the `403` came from actor authorization, not a malformed fixture — otherwise a broken body would `400`/`404` and a loose assertion would lie).
- **Preservation controls (already pass on base; keep green):**
  - Governor create succeeds and writes active assignment (`201`, `state === "active"`) — `governor assigns to agent...` test.
  - Missing scope/principal still returns `404` in the route's specified order (`missing typed principal 404 before governor 403` — `documentationValidation` isn't the guard here; this existing route test is).
  - Stale `expectedScopeVersion` from a single sequential caller still returns `409 GOVERNANCE_VERSION_CONFLICT` with nothing written (`stale scope version CAS → 409...` test) — note this is **sequential CAS**, not a race proof.

For the concurrency regression (say a pre-check outside the transaction allowed both of two simultaneous grants to commit):

- **Regression pin (fails on unpatched base, intermittently without forced interleaving — so force the interleaving):** fork two worker processes on separate native `better-sqlite3` connections to one temp WAL DB file; use a test-owned seam gate or IPC `GO` barrier so both complete their pre-lock read before either commits its write. Assert from parent via read-only DB query and worker IPC replies: **exactly one** grant committed (one active assignment row in that tuple, ledger version bumped exactly once), one winner success, and loser rejected with the **specific version/CAS conflict code** (e.g. `GOVERNANCE_VERSION_CONFLICT`) — never `AUTHORIZATION_DENIED`, never a generic `Error` timeout. Re-run the same interleaving under the patched code to confirm deterministic ordering by the reservation's CAS.
  - Reach/anti-false-pass control: both workers run as authorized governors of that habitat (`localRoleAdministrationSerialization.test.ts` lines 55–58 comment: otherwise loser fails `AUTHORIZATION_DENIED` before reaching the CAS and the test passes for the wrong reason). Also assert the gated hook was actually entered by both workers (barrier message count) before releasing the gate.
- **Preservation controls (already pass on base; keep green):**
  - `stale-expectation under cross-process visibility...` — note its own header: its gate sits **before** the command opens its reservation, so it proves cross-process WAL visibility plus stale-CAS refusal of a command that runs entirely after the peer's commit, **not** simultaneous read-under-contention. Keep that distinction in its description — don't cite it alone as proof two simultaneous writes serialized.
  - Sequential grant → regrant/revoke still produces expected state (`revoke → 204 retained row` in the route suite; harness cleanup negative controls in the serialization suite proving early-exiting/wedged workers fail fast and are reaped, not leaked).

**Step 4 — Commands and CI reach.**

- Permission suite: `corepack pnpm --filter @orcy/api test src/test/localRoleAdministrationRoutes.test.ts` → runs in one of `API shard 1/2 (Node 24)` / `API shard 2/2 (Node 24)` (required). Also run `corepack pnpm --filter @orcy/api typecheck` (`tsc --noEmit` includes `src/test`).
- Serialization suite: `corepack pnpm --filter @orcy/api test src/test/localRoleAdministrationSerialization.test.ts` (default `test` includes it — local serial check while debugging with `--no-file-parallelism` is fine, but it must also pass under default parallel shards) → runs in API shards on Node 24 (required, with `--maxWorkers=4`). Full local API check before handoff: `corepack pnpm --filter @orcy/api test`.
- Never add `expect(durationMs).toBeLessThan(500)` or retry-until-green loops to "stabilize" the race test; force the interleaving and assert committed DB invariants.

#### PR 2: CLI parser vs terminal behavior

**Scenario.** A PR changes password input admission in `scripts/reset-password.ts` — e.g. tightens `--password-stdin` argument placement around `--` or changes the password length boundary — while promising not to break interactive hidden prompts or positional-password refusal.

**What the module actually does (from `scripts/reset-password.ts`).**

- `parseArgs` (lines 124–145) is **not exported**, and the bottom of the file immediately runs `(async () => { const parsed = parseArgs(process.argv.slice(2)); ... })()` on import with no main-module guard. So you cannot `import { parseArgs }` in a test without executing the whole CLI. Contrast `packages/cli/src/program.ts` which **does** export `createProgram()` (`export function createProgram(): Command` with `enablePositionalOptions()` so subcommands keep their own `--version`) — there in-process parser tests work without spawning.
- `parseArgs` skips literal `--`, sets `passwordStdin` on `--password-stdin`, throws `UNKNOWN_OPTION` on any other `-` flag, collects positionals and throws `POSITIONAL_REFUSAL` on two or more positionals (so passwords never belong on argv).
- `admitPassword(parsed)` (lines 212–229) branches in this exact order: if `parsed.passwordStdin && !process.stdin.isTTY` → `readLineFromStdin()`; **else if `process.stdin.isTTY`** → `promptHiddenPassword()` (even when `--password-stdin` was passed in a TTY!); else throws `NO_TTY`. Then checks empty and min length (`password.length < 4`).
- Only **after** `admitPassword` resolves does the IIFE `await import('../packages/api/src/db/index.js')` and `initDb()` (lines 236–239). Rejected input must fail **before** opening or creating any SQLite DB or loading the native `better-sqlite3` binding — already pinned by `rejected inputs never load the database module or native SQLite binding`.

**Step 1 — Discovery, owner and reusable seams.**

- Owner file for both layers: `scripts/reset-password.test.mjs` (runs in `test:scripts` via `node --test scripts/*.test.mjs`). It already owns both the non-PTY `runCli` helper and the PTY `runPty` helper (`PY_PTY_HELPER` Python script opening `pty.openpty()` with child `stdin` and `stderr` attached to the PTY slave and `stdout` kept on a separate pipe).
- `node scripts/test-helpers.mjs` does not scan `scripts/` or `reset-password.ts` — `parseArgs` and `admitPassword` are private anyway, so discovery finds no helper to import and you reuse the owner file's local `makeCase`/`runCli`/`runPty`/`readState` setup by **extending that file** (per worker rules, local non-exported helpers in another file are not imported — same file keeps them cohesive).
- If your parser change were in `@orcy/cli` instead: reuse `createProgram()` from `../src/program.js` in-process (`packages/cli/test/task-commands.test.ts` pattern: `await createProgram().parseAsync(["node", "orcy", ...argv])` with commander `exitOverride()`/configured action mocks as in that file), so parser permutations run without any subprocess at all.

**Step 2 — Which cases belong together.**

Put both groups in `scripts/reset-password.test.mjs` (they share template DB and temp-case helpers and pin one script's public contract), but keep them in **separate `test(...)` blocks and use different transport harnesses**:

- **Group A — parser / pipe-stdin cases (non-TTY `spawnSync` pipes, no PTY):**
  - Flag placement permutations around literal `--` using one parent `test` with subtests `await t.test(...)` — model on the existing six `invocations` at `scripts/reset-password.test.mjs` lines 224–229 (`['--password-stdin', 'admin']`, `['admin', '--password-stdin']`, `['--', '--password-stdin', 'admin']`, `['--password-stdin', '--', 'admin']`, `['admin', '--', '--password-stdin']`, `['--password-stdin', '--password-stdin', 'admin']`). Note what they actually pin: `--` is ignored by `parseArgs`, so `-- --password-stdin admin` still treats `--password-stdin` as the flag (`passwordStdin: true`), while ≥2 positionals refuse — read `parseArgs` rather than guessing conventional POSIX `--` stop-parsing semantics (`parseArgs` deliberately treats `--` as a no-op token, and these tests pin that exact behavior!). If a PR intends to change that, its regression pin changes these expected outcomes deliberately and updates the contract.
  - Length and line-ending boundaries in pipe stdin: 1024 code points accepted vs 1025 rejected (CRLF, EOF CR, cross-chunk CR, astral characters — existing tests at lines 254 and 328), plus min-length and empty-stdin cases.
  - Non-TTY misuse matrix (table-driven args/env): unknown option, missing username, two positionals (secret in argv — assert secret appears in **neither** `result.stdout` nor `result.stderr` nor `args`), `--password-stdin` omitted on non-TTY stdin, and the admission-before-DB-load negative control (`rejected inputs never load the database module...`) plus DB byte-identity check (`failure paths leave password hash, updated_at, session version, and user count byte-identical`).
  - Why pipes instead of PTY for Group A: `spawnSync` with `input` is deterministic and fast (no terminal line discipline inserting `\r\n` or kernel ECHO), so 15–30 argv/stdin permutations add milliseconds each instead of terminal readiness handshakes.
- **Group B — interactive TTY terminal cases (`runPty` real PTY, small number of high-signal tests):**
  - Existing witnesses to keep and, if PR touches prompt behavior, make discriminating: `interactive TTY prompt is hidden, on stderr, and resets the password` (asserts `result.master` matches `/New password:/`, `result.master` and `result.stdout` never contain the secret, `result.stdout` does not contain the prompt and does contain `Password reset for user 'admin'.`, and post-reset `bcrypt.compareSync(secret, after.user.passwordHash)` is true with `sessionVersion` incremented), `interactive TTY --password-stdin uses the hidden prompt and never echoes the password` (pins the TTY + `--password-stdin` branch above), `interactive TTY ignores escape sequences and control keys instead of appending them`, `interactive TTY backspace removes a whole astral character`, and `interactive TTY empty, short, and interrupted input fail safely without creating a database`.
  - Add a new PTY case here **only** for terminal-specific behavior (e.g. PR changes Ctrl-C handling at prompt or Escape-sequence filtering during raw input). Parser permutations do not belong in Group B.

**Step 3 — Regression pins vs preservation controls for this PR.**

Suppose the PR fixes `parseArgs` mistakenly treating a misplaced flag after `--` as username/positional, and also adjusts raw-mode cleanup:

- **Regression pins (fail on unpatched base):**
  - One new subtest in Group A's table for the specific broken argv vector, asserting non-zero exit, the specific refusal message (`Unknown option...` or `Passwords must not be passed...` — exact string from `reset-password.ts` constants, not loose regex `/error/i` that matches unrelated errors), no password echoed in stdout/stderr, and no database file created when input is refused before admission. Prove reach with an adjacent control argv in the same test that **succeeds** (`status === 0`) with the same secret so you know refusal was caused by the flag vector, not a broken script invocation.
  - If raw-mode/signal cleanup is also part of the fix: one Group B PTY case that fails on base — e.g. interrupting input (`\x03` / SIGINT per existing `interactive TTY empty, short, and interrupted input fail safely...` pattern) and asserting non-zero exit plus byte-identical prior password hash / unchanged `sessionVersion` and no leaked prompt text on stdout.
- **Preservation controls (already pass on base; do not weaken them):**
  - Group A's existing `--password-stdin` accepted boundary (`1024` code points with CRLF/astral), non-TTY `NO_TTY` refusal, `/proc/<pid>/cmdline` non-leak check (`keeps the password out of /proc/<pid>/cmdline...`) and `DB_PATH`/default-home DB selection tests all still pass. If you intentionally changed `--` semantics, update those specific pin expectations explicitly and explain why in the PR — never delete the assertions.
  - Group B's hidden-prompt-on-stderr, escape/control-key filtering and backspace tests already pass on base and are **preservation controls** for an argv parser fix — list them by exact title in the PR `[test-evidence]` `Preserve` field rather than calling them reproductions of the parser bug.

**Step 4 — What extra failure the PTY terminal test catches (and vice versa).**

- **Only PTY catches:** kernel terminal ECHO leaking typed secrets into the master stream when `input.setRawMode(true)` or raw-mode restoration breaks; prompt emitted on `stdout` instead of `stderr` (`promptHiddenPassword` writes `output.write('New password: ')` to `process.stderr` — pipe tests only pass `input` and capture strings without a TTY, so they never exercise `process.stdin.isTTY` true paths at all); `readline.emitKeypressEvents` decoding of multi-byte escape sequences (`str.startsWith('\x1b')`), `key.ctrl`/`key.meta` flags, backspace over surrogate pairs; SIGINT/SIGTERM handler behavior attached during raw prompt (`process.once('SIGINT', onSignal)` etc.). A pipe test cannot catch echo leaks because pipes don't echo.
- **Only cheap non-PTY / parser cases catch (or catch economically):** combinatorial permutations of `--`, repeated flags, positional count, NUL/CR/LF chunk splits and 1024/1025-code-point boundaries. Running those 30 permutations through `pty.openpty()` adds slow `wait_for` prompt-polling deadlines and host PTY contention with **zero** additional failure coverage, while skipping them because "PTY covers it" leaves parser regressions untested.
- For `@orcy/cli` proper: pure parser permutations with `createProgram()` catch option binding errors (e.g. root `--version` swallowing subcommand `--version` — pinned also at CLI entry level in `packages/cli/test/entry.test.ts` `gives a subcommand its own --version...`); spawning `dist` entry catches packaging/`#!/usr/bin/env node` entry/export failures that in-process `createProgram()` never loads.

**Step 5 — Commands and CI reach.**

- Root script suite file: `node --test scripts/reset-password.test.mjs` from repository root (build `@orcy/shared` first on fresh checkout with `corepack pnpm --filter @orcy/shared build`), or full gate `corepack pnpm test:scripts`. CI: `workspace-part (root scripts)` leg under required `Workspace tests (Node 24)`.
- CLI package parser / entry tests (if touching `@orcy/cli`): `corepack pnpm --filter @orcy/cli test test/task-commands.test.ts` and `corepack pnpm --filter @orcy/cli test test/entry.test.ts` → `workspace-part (cli)` under required `Workspace tests (Node 24)`; `Typecheck (all packages)` checks CLI `test/**/*.ts` Note `packages/cli/tsconfig.json` `include` is `src/**/*` only, so `@orcy/cli` `typecheck` (`tsc --noEmit`) checks CLI source, **not** `packages/cli/test/` — the Vitest run exercises CLI test behavior while `tsc` checks source types (same `src/**/*`-only `include` in `@orcy/daemon`; see [Type checking](#type-checking) for exact per-package reach).

#### PR 3: UI state vs real keyboard focus

**Scenario.** A PR refactors a habitat panel's disclosure button and its inner `Post` action (or fixes a keyboard accessibility bug where Tab lands on the wrong control or nested `<button>` markup makes Enter/Space trigger the wrong action). This uses the exact component and invariants already pinned by `packages/ui/e2e/habitat-signals-controls.spec.ts` (`HabitatPulsePanel`) — adapt the same layering to your component.

**Step 1 — Find the owner suites and reusable exports.**

- UI state / classification seam: pure functions and slices in `packages/ui/src/` — e.g. `packages/ui/src/lib/habitatMutations.versionConflict.test.ts` (`isVersionConflict` with `// @vitest-environment node`) and `packages/ui/src/store/slices/uiSlice.test.ts` (`createUiSlice` with fresh slice per test). If state lives in component props/state rather than an exported pure helper, the owner is a mounted jsdom test next to the component (e.g. `Dialog.test.tsx` or a colocated `<Component>.test.tsx`). `HabitatPulsePanel` itself already has **two** real owner suites — use both rather than creating a third file: mounted jsdom [`packages/ui/src/components/habitat/HabitatPulsePanel.test.tsx`](../packages/ui/src/components/habitat/HabitatPulsePanel.test.tsx) (`renders separate disclosure and Post buttons`, `keeps disclosure and composer activation independent`, `exposes the composer as a named modal dialog, traps focus, and closes on Escape`) and the browser control `packages/ui/e2e/habitat-signals-controls.spec.ts` (native keyboard traversal).
- Standalone browser keyboard owner: `packages/ui/e2e/habitat-signals-controls.spec.ts` — already mounts `HabitatPulsePanel` in real Chrome with no server and tests `Tab` → disclosure focused, `Tab` → Post focused, `Enter` → opens, `Cancel` pointer click → closes, `focus()` + `Space` → closes (`aria-expanded="false"`), `Enter` → reopens.
- Discovery:
  - `node scripts/test-helpers.mjs` has **no UI roots** — for `@orcy/ui` search tracked files under `packages/ui/src/` and `packages/ui/e2e/` (for example `git grep -n "HabitatPulsePanel" -- packages/ui`) and read colocated test imports.
  - Pure UI exports are imported directly (`import { isVersionConflict } from './habitatMutations.js'`, `import { createUiSlice } from './uiSlice.js'`). For jsdom import `render`/`screen`/`fireEvent`/`cleanup` from `@testing-library/react` and `@testing-library/jest-dom/vitest`; for Playwright import `test`/`expect` from `@playwright/test`. There is no shared UI `renderWithProviders` export (see [Mounted jsdom component tests](#mounted-jsdom-component-tests)) and no shared browser-fixture bundler export for standalone specs (keep the small local Vite `build({ write: false })` + `page.route` fixture pattern in the spec that owns it).

**Step 2 — Which cases belong together.**

- **UI state cases belong together in pure Node (`// @vitest-environment node`) when logic is a pure function/slice:**
  - Table-driven mappings (`it.each`) of error codes to race-vs-guard classification (like `habitatMutations.versionConflict.test.ts`'s `raceCodes` vs `guardCodes` and wrong-status/non-`ApiError` cases), or slice state transitions (open id selection, selection toggling — `uiSlice.test.ts` model).
  - Why here: dozens of permutations run with no DOM construction and no React render, and `tsc` in `Typecheck (all packages)` checks every input/output type against the real exported signature. Keep these in one file colocated with the module.
- **Component state/DOM-property cases belong together in mounted jsdom (`packages/ui/src/components/habitat/HabitatPulsePanel.test.tsx` for this panel, or your component's colocated `<Component>.test.tsx`):**
  - Extend `HabitatPulsePanel.test.tsx` for cases that require React rendering, props, React Query invalidation or `onSuccess`/`onError` timing: separate disclosure and Post buttons (`renders separate disclosure and Post buttons`), click/handler independence (`keeps disclosure and composer activation independent`), `aria-modal="true"` dialog semantics and programmatic focus trap (`exposes the composer as a named modal dialog, traps focus, and closes on Escape` — note how it works: it calls `.focus()` on `Cancel`, dispatches synthetic `fireEvent.keyDown(document, { key: "Tab" })`, and asserts `document.activeElement` moved to `Finding` **because the component's keydown handler moved it**), pending-post Cancel/backdrop behavior, mutation error/draft retention and toast-once semantics — all already covered by named tests in that file. Add only the missing state/branch case as an `it` or `it.each` row; do not create a parallel `HabitatPulsePanel.extra.test.tsx` with its own copy of `renderPanel` setup.
- **Real browser keyboard cases belong together in the standalone Playwright control (`habitat-signals-controls.spec.ts` or the matching control spec for your component):**
  - Keep native Tab traversal order (`page.keyboard.press("Tab")` → `await expect(disclosure).toBeFocused()` → `Tab` → `await expect(post).toBeFocused()`), native Enter/Space activation semantics (`Space` toggles disclosure once, doesn't double-fire via nested handlers), absence of invalid nested interactive markup (`page.locator("button button")).toHaveCount(0)`), and cross-control independence (Space on disclosure doesn't fire Post) together in this one spec.
  - Why together here: they test one coherent user journey on one mounted fixture — splitting each keypress into its own browser file would repay the Vite bundle + page mount cost per assertion for no new failure signal.
  - If you add a **new** standalone spec for a different component rather than extending `habitat-signals-controls.spec.ts`: (1) put `packages/ui/e2e/<name>.spec.ts` in place; (2) add its basename to `testMatch` in `packages/ui/playwright.habitat-controls.config.ts` (Playwright prepends `**/` to bare basenames — verified in Playwright `createFileMatcher`); (3) add a matching regex to `testIgnore` in `packages/ui/playwright.config.ts` so default server config doesn't also collect it (unless intentional overlap like `mobile-column-scroll.spec.ts` is explicitly wanted); (4) add the `e2e/<name>.spec.ts` path to `packages/ui/tsconfig.e2e.json` `include` and run `corepack pnpm --filter @orcy/ui typecheck:e2e` locally. Adding a new standalone spec edits those config/tsconfig entries in that PR; this testing guide itself changes none of them.

**Step 3 — Regression pins vs preservation controls for this PR.**

- **Regression pins (new — must fail on unpatched base):**
  - If the bug is DOM structure / native keyboard order (e.g. nested button or roving focus bug): the new assertion in `habitat-signals-controls.spec.ts` — real `page.keyboard.press("Tab")` landing on the expected element (`await expect(...).toBeFocused()`), `locator("button button")` count `0` for the bad markup, and native `Space` producing **one** `aria-expanded` flip rather than two. Run this spec on base without your fix and confirm it fails with `numFailedTests >= 1` while unrelated existing assertions still pass; then run with the fix. (On CI, this file executes in `habitat controls` leg.)
  - If the PR also changes a pure classification/state function (say which `409` codes open a conflict prompt): one `it.each` row in the pure Node suite using the concrete error body `new ApiError(...)` that returns the wrong boolean on base and right boolean on head — a cheap deterministic regression witness alongside the browser witness.
- **Preservation controls (already pass on base — keep and cite them, don't claim they reproduce the bug):**
  - Existing `habitat-signals-controls.spec.ts` assertions that already pass on base (`Enter` opening Post Habitat Signal heading, `Cancel` click closing panel, disclosure `aria-expanded` toggling false then true).
  - Existing pure classification controls in `habitatMutations.versionConflict.test.ts`: guard codes (`MISSION_GATE_CLEAR_BLOCKED` etc.) still return `false` (do not reclassify non-race `409` guards as conflicts just because you fixed `VERSION_CONFLICT`), non-`409` and non-`ApiError` inputs still return `false` — these are exact negative controls preventing an over-broad fix.
  - `HabitatPulsePanel.test.tsx` preservation controls that already pass on base: `keeps disclosure and composer activation independent` (proving click activation on one button doesn't trigger the other), `exposes the composer as a named modal dialog, traps focus, and closes on Escape` (component-level Tab wrap and Escape close), and the post-failure draft-retention/toast tests (`keeps the composer open with its draft and message when its own post fails`, `toasts exactly once when a post fails after the composer closes without reopening`). These pin handler and state semantics in jsdom; they do **not** prove Chromium's Tab key reaches the right button on its own.
  - Generic focus-stack patterns also remain pinned by `Dialog.test.tsx` if your refactor touches shared dialog code (`restores focus to the triggering control when a single Dialog closes on Escape`, `closes only the nested Dialog on Escape, restores outer Dialog focus, then closes outer Dialog on next Escape`, IME `isComposing` Escape guard) — already green on base, and runs at both exact Node floors in CI.

**Step 4 — What extra failure the expensive test detects (and what belongs cheaper).**

- **Pure Node state test catches:** wrong classification table, missing guard code, inverted boolean, slice reducer state mutation — in milliseconds, typechecked by `tsc`. **Cannot catch:** wrong JSX nesting, wrong `tabIndex`/`disabled` attribute on rendered element, event handler wired to the wrong element.
- **Mounted jsdom catches:** wrong prop→attribute wiring (`aria-expanded`), wrong button disabled while submitting, `Escape` handler ignoring `isComposing` (`Dialog.test.tsx` pins this!), programmatic `.focus()` calls in custom handlers. **Cannot catch:** whether pressing Tab in a real browser reaches that element in visual/DOM order (jsdom `fireEvent.keyDown` never performs default focus movement), whether `Space` keyup synthesizes a native button click, whether an outer `<button>` auto-closes or causes nested-button event double-firing in Chrome's HTML parser / React DOM layout, or whether a computed focus outline is invisible (`runtime/runtime-matrix.spec.ts` checks computed focus visibility in real Chrome).
- **Real browser Playwright control catches:** actual sequential `page.keyboard.press("Tab")` focus landing in Chromium's tabbable engine, native `Enter` click synthesis and `Space` activation behavior (exactly once — a classic bug when both `onKeyDown` custom logic and native `click` fire), DOM structure (`button button` selector count) and `aria-expanded` state after real key events. It costs Vite bundling and Chrome page lifecycle (~seconds per file, parallel workers by default in habitat controls config) — which is why you write **one** coherent journey per component behavior, not 40 permutations.

**Step 5 — Commands, typecheck reach and CI reach.**

```bash
# Fresh-checkout prerequisite for UI tests (globalSetup also checks shared output):
corepack pnpm --filter @orcy/shared build

# UI pure Node + mounted jsdom (Vitest, local focused):
corepack pnpm --filter @orcy/ui test src/lib/habitatMutations.versionConflict.test.ts src/store/slices/uiSlice.test.ts
corepack pnpm --filter @orcy/ui test src/components/ui/Dialog.test.tsx

# Standalone browser control (needs Google Chrome on PATH; no API server booted):
corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts habitat-signals-controls.spec.ts
# Verify selection without launching Chrome:
corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts --list
```

- CI reach: pure Node and jsdom suites run in `workspace-part (ui)` under required `Workspace tests (Node 24)` (and `Typecheck (all packages)` + `Lint (oxlint)` on `src`). `Dialog.test.tsx` also runs in floor `Production migration gate (Node 24.24.0)` and `(Node 26.15.0)`. `habitat-signals-controls.spec.ts` runs in `workspace-part (habitat controls)` under required `Workspace tests (Node 24)`. `typecheck:e2e` is **local-only** on current CI — run it yourself and mention it in PR verification if you added/changed an `e2e/` spec, and remember its `tsconfig.e2e.json` `include` is an explicit list, not a glob.

### Advisory reviewer prompt

Use this prompt when reviewing a PR that adds or changes tests (paste into a review comment, PR discussion or agent review task). It is **advisory only**: it does not require a metadata trailer on every test, does not mandate test counts, and is not an automated status check or branch ruleset rule.

> **Test review (advisory) — answer briefly in the PR summary or review reply:**
>
> 1. **Changed behavior & witness role:** What exact regression does this change fix or introduce, and which **named test** is the **regression pin** that fails on the base without the source fix? Which listed tests are **preservation controls** that already pass on base? (For docs/config-only changes with no runtime behavior change, say so and name the validation command that checks the change.) Does each new test fail for the intended reason rather than a broken fixture, and is there a positive/reach control showing the intended path actually ran (for denials: side effects unchanged in DB, not just a `4xx` status)?
> 2. **Nearest existing coverage:** Which existing owner suite was considered, and what did `node scripts/test-helpers.mjs <intent words>` return? If a new file was added instead of extending an owner, cite the specific incompatibility (module mock conflict, lifecycle/hook mismatch, different environment/config/runner, or distinct fixture cohort).
> 3. **Unique boundary:** Which boundary in the [outcome-based decision table](#outcome-based-decision-table) does each test layer use, and what specific failure does any costlier layer (native DB, fork workers, real TCP/process, browser Playwright) detect that the cheaper layer cannot? Are pure/parser/state permutations kept at the cheapest layer instead of repeated through process/browser startup?
> 4. **Helper reuse & module mocks:** Which shared exports are imported (with paths), and which setup is intentionally local (one-line reason)? Were module mock factories extended (`importOriginal` + partial override) rather than narrowed so unrelated imports still resolve, and is no non-exported local helper copied from a sibling test file? Are in-memory `factories/*` structs kept out of FK-enforced DB seeding?
> 5. **Actual CI reach:** Which exact CI job, workspace leg or production-migration context executes each added/changed file on a PR? Confirm `include`/`exclude`, package script `--exclude`, Playwright `testMatch`/`testIgnore`, and `tsconfig` `include` all allow it (and for `packages/ui/e2e/` new files: added to `tsconfig.e2e.json` `include` if `typecheck:e2e` should check it). If it runs only via an opt-in command not selected by required CI, name that command and state explicitly why it is opt-in.
> 6. **Marginal setup cost & determinism:** How many extra app boots, DB migrations/builds, server sockets or child processes does the PR add per file vs per test? Are hooks (`beforeEach` vs `beforeAll`) and teardown ownership sound (no shared mutable rows leaked, no `rmSync` of shared parent dirs, children killed and awaited, temp env/`HOME`/`DB_PATH` restored, mock `clearMocks` vs `mockReset`/`restoreMocks`/`unstub*` differences respected)? Confirm there are **no wall-clock thresholds in correctness tests**, no `test.only`/`.skip` slipped in without tracking, and no retry-to-green masking real failures.

---

## Canonical test harness rules

Activation stanza (`t3-orchestrate` `dispatch.md` Phase 2): this section is the repository's committed harness activation rule.

- **Activated scope:** full-app API route/auth tests — new or modified `.test.ts` files under `packages/api/src/test/` that construct a full `createHttpApplication` app.
- **Required harness:** for this activated scope and test class, the required harness is `startRouteTestApp` + `httpAuth`, with line-scoped exceptions only via the marker below and only for the 5 documented categories.
- **Non-activated carve-outs (never pushed onto full-app boot unnecessarily):**
  - Bare-`Fastify` plugin-slice tests: local minimal `Fastify` slice `buildApp()` with `validatorCompiler`/`serializerCompiler` (and root `registerErrorHandler` for `AppError` mapping) — see [bare-Fastify plugin slice](#http-injection-bare-fastify-plugin-slice-and-handler-capture).
  - DB-only / service integration tests without an HTTP app: local `initTestDb`/`closeDb` or `openNativeTestDb` — see [`initTestDb`](#sqljs-in-memory-database-inittestdb) and [native SQLite](#private-native-sqlite-opennativetestdb-and-native-initdb).
  - Pure unit tests: pure in-memory `factories/*` structs and plain objects — never `factories/*` structs for DB FK rows.
- **Canonical helper modules:**
  - `packages/api/src/test/helpers/httpAuth.ts` — exports `humanJwt`, `bearer`, `humanHeaders`, `agentHeaders`.
  - `packages/api/src/test/helpers/routeTestHarness.ts` — exports `startRouteTestApp` (sequential one-open-handle-per-file lifecycle, explicit `foreignKeys` pin defaulting to `true` and verified by read-back).
- **Discovery command (run from repo root):** `node scripts/test-helpers.mjs <query words> --json` (e.g. `node scripts/test-helpers.mjs http auth --json`, `node scripts/test-helpers.mjs route app --json`).
- **Guard file and command:** `packages/api/src/test/testHarnessGuard.test.ts`, executed by `corepack pnpm --filter @orcy/api test` and normal CI API shards (`API shard 1/2 (Node 24)`, `API shard 2/2 (Node 24)`).
- **Baseline ratchet:** `packages/api/src/test/fixtures/test-harness-legacy-baseline.json` lists grandfathered legacy files only (`jwtSignLegacyFiles`, `httpAppLegacyFiles`, `helperFiles`); listed files stay exempt (including any new calls they add) until migrated off — never add new files to baseline (shrink-only, and growth is review-enforced only).
- **Exact line-scoped marker syntax:** `// harness-exception: <token> — <reason>` on the offending line or immediately above it.
  - `<token>` is one of `auth-failure`, `pure-unit`, `alternate-runtime`, `benchmark`, `shim`.
  - Delimiter is ` — ` (em-dash with spaces only — ` - ` hyphen is rejected); `<reason>` has ≥10 non-whitespace characters (trailing `*/` ignored).
  - Exceptions are line-scoped only (same line or immediately above), never file-wide; a file-level exemption array or a marker 5 lines away exempts nothing.

Decision map by test class (full contracts in the [Boundary reference](#boundary-reference)):

| Test class | Activated (`startRouteTestApp` + `httpAuth` required)? | Canonical helpers / local-setup rule | Discovery command (from repo root) |
| --- | --- | --- | --- |
| Pure unit | No | Pure functions + in-memory `factories/*` structs (`makeTask` etc.) — placeholder FK ids, **not DB seeds** | `node scripts/test-helpers.mjs make task --json` |
| DB/service integration (no HTTP app) | No | `initTestDb`/`closeDb` or `openNativeTestDb`; seed FK rows via repositories, never `factories/*` | `node scripts/test-helpers.mjs native db --json` |
| Bare-`Fastify` plugin slice | No | Local `Fastify` `buildApp()` slice + root `registerErrorHandler` + `httpAuth` headers (`effortRoutes.test.ts` pattern) | `node scripts/test-helpers.mjs http auth --json` |
| Full-app route/wire (`createHttpApplication`) | **Yes** | `startRouteTestApp` + `humanJwt`/`bearer`/`humanHeaders`/`agentHeaders`; line-scoped marker only for the 5 tokens above | `node scripts/test-helpers.mjs route app --json` |
| Cross-process / E2E (forks, real TCP, CLI/MCP wire) | Only if a file constructs full `createHttpApplication` | Owned temp `DB_PATH`/`HOME`, port `0`, bounded kill + awaited `exit` in `finally`; API CLI wire suites use `startCliWireServer`, which wraps `startRouteTestApp` ([concurrency](#crash-concurrency-and-multi-process-lock-ownership), [wire](#real-tcp-mcp-stdio-and-built-cli-processes)) | `node scripts/test-helpers.mjs standalone --json` |

`factories/*` (`packages/api/src/test/factories/`) build plain TypeScript structs with placeholder foreign keys — never DB seed rows for FK-enforced tables (insert parent/child rows via repositories).
Run discovery before writing local setup: only exported symbols returned by `node scripts/test-helpers.mjs` are shared reuse — never copy non-exported helpers from sibling test files.
Cross-process workers and wire children are outside the `startRouteTestApp` requirement by construction, but unmarked `jsonwebtoken` signing or `httpApp.js` imports in `.test.ts` files still fail `testHarnessGuard.test.ts` outside baseline (the guard walks `.test.ts` files only — helper and worker `.ts`/`.mjs` modules are outside its walk).

## Running Tests

On a fresh checkout, the root test scripts and the CLI, UI, Daemon, MCP, and API test entry points build missing Shared output. The API suite also checks the Daemon and API builds, and the CLI build when a selected test file uses the built CLI. The helper checks compiled JavaScript and declarations for production TypeScript sources before reusing output. After editing `@orcy/shared` or `@orcy/daemon`, rebuild it (`corepack pnpm --filter @orcy/shared build`, likewise for `@orcy/daemon`) before running tests in a package that consumes it.

### All tests

From the repository root:

```bash
corepack pnpm test
```

Root `test` is `corepack pnpm test:scripts && corepack pnpm -r test`. It runs root script tests (`scripts/*.test.mjs` after `ensure-workspace-build.mjs`) and then every workspace package's `test` script (`@orcy/api`, `@orcy/cli`, `@orcy/daemon`, `@orcy/installer`, `@orcy/mcp`, `@orcy/shared`, `@orcy/ui`). Use `corepack pnpm` and scoped package filters (`@orcy/api`, `@orcy/ui`, …) so every nested invocation resolves the repository's pinned `pnpm@10.34.8` (`package.json` `packageManager`); CI enters the same way via Corepack.

It does **not** run:

- Playwright suites (`test:e2e:habitat-controls`, `test:e2e:seeded`, default `playwright.config.ts`, visual controls) — run those explicitly.
- The separate scripts behind API `test` exclusions (`test:perf`, `test:notification-query-work`, `test:staged-overlap`, `test:extraction-concurrency`) — note `test:extraction-concurrency` *is* run by CI as its own leg even though `pnpm test` skips it.
- The explicit seven-file `test:production-migration` command as a separate pass on other Node majors (those seven `.test.ts` files do run inside `@orcy/api`'s default `test` on your local Node version).
- `typecheck:e2e` or `test:e2e:seeded:safety` (separate UI scripts).

### Fresh checkout build prerequisites

Workspace packages resolve each other through built `dist/` output (`exports` maps point at `dist/`, and TypeScript declarations resolve from `dist/*.d.ts`), not `src/`. The fresh-checkout paragraph above is the summary; per-package global setups add these specifics:

- `@orcy/ui`, `@orcy/daemon` and `@orcy/installer` set `globalSetup` to `../../scripts/ensure-workspace-build.mjs`. Its default export calls `ensureWorkspaceBuild` with no package arguments, which defaults to building **only `@orcy/shared`** when its required outputs are missing.
- `@orcy/cli` sets `globalSetup` to `test/cliBuildGlobalSetup.ts` (replacing `ensure-workspace-build.mjs` and the four per-file `beforeAll` `@orcy/cli...` builds in `daemon-start`, `daemon-transport`, `entry`, and `error-handler`). It builds one fresh target with `--workspace-concurrency=1 --noEmitOnError` (`@orcy/cli...` for built-CLI or unknown selections, `@orcy/daemon...` for daemon-dependent unit selections, `@orcy/shared` otherwise), forwards `SIGTERM` on cancellation, chains watch reruns FIFO, and gates the four built-CLI hooks through `test/cliBuildReady.ts` `assertBuiltCliReady()` (`project.provide`/`inject`) so a failed watch recompile keeps watch alive without consuming stale `dist/`. Shared `dist/` directories are still written in place, so keep `workspace-concurrency=1`.
- `@orcy/mcp` `vitest.config.ts` `globalSetup` is `["src/test/wireGlobalSetup.ts"]` (the wire coordinator absorbs the shared prerequisite rather than running `ensure-workspace-build.mjs` separately):
  - It deletes any inherited `WIRE_BUILD_DONE_ENV` first and never trusts an ambient/stale marker. A known, non-empty selection with no `wireBuild.js` import in file text calls `ensureWorkspaceBuild` for `@orcy/shared` only; a selection with a wire consumer — or an uncertain selection (listing rejects or returns empty) — builds `shared`/`daemon`/`api`/`mcp` once via `buildWireTargets` in one topological pnpm build. Vitest 5 itself skips `globalSetup` on `vitest run` when a filter matches zero files.
  - Failure and watch policy: initial build failures abort before tests run and print compiler `stdout`/`stderr` diagnostics. In watch sessions a failed rebuild publishes its combined `stdout`+`stderr` diagnostics via `project.provide` and keeps watch alive: both compiled consumers fail in `beforeAll` via `assertWireBuildReady()` before `buildWireTargets` or any `API`/`MCP` `dist` spawn, so neither compiled wire consumer runs against prior wire `dist` output. The error clears only after a successful rebuild; unchanged/manual and test-only reruns keep it. Non-wire tests are not gated by this guard.
  - Emission limits and remaining watch risks (distinguished): `--noEmitOnError` suppresses emission on diagnostics for the failing `tsc` invocation only — it does not guarantee complete files, atomic publication, last-good outputs or cross-package rollback. Earlier packages in the topological build (`shared`, `daemon`, …) can already have emitted newer `dist` before a later package fails, and interrupted in-place writes or deleted sources can leave partial or orphaned files. Deletion can trip the guard when `tsc` reports unresolved-import or other diagnostics, but not every imported-source deletion produces a diagnostic — a clean compile clears the guard while `tsc` still leaves orphaned `dist` files on disk. Non-wire tests never call `assertWireBuildReady` — `mcpDispatchWire.test.ts` (spawns source via `tsx`) and unit tests are ungated and can read whatever mixed or older `@orcy/shared` `dist` state a failed wire rebuild left on disk. `dist/` is written in place by one topological build; cross-process and other-package writers are not serialized here (keep `.npmrc` `workspace-concurrency=1`).
- `@orcy/api` `vitest.config.ts` `globalSetup` is `["src/test/ensureApiTestBuildGlobalSetup.ts", "src/test/compiledApiGlobalSetup.ts"]`, run in order:
  - `src/test/ensureApiTestBuildGlobalSetup.ts` checks `shared`/`daemon`/`api` for missing outputs. It rebuilds `@orcy/cli` (`--noEmitOnError`) before workers spawn when the selection uses the built CLI or is empty or cannot be listed. This rebuild runs even when `cli/dist` is warm. CLI-consumer watch reruns also rebuild it.
  - `src/test/compiledApiGlobalSetup.ts` compiles and atomically publishes one shared compiled-API artifact only when a selected file imports the compiled seam (and prepares SQL.js schema bytes for eligible multi-file runs).
- Two limits of `scripts/ensure-workspace-build.mjs` (`ensureWorkspaceBuild`):
  - It checks **required output presence and a non-empty JS entry** (`index.js` — or `SHARED_EXPORTS` for `shared`, whose `index.js` and `types/index.js` must contain bytes; declarations remain presence-only — and, for `shared`/`daemon`/`api`/`cli`, a `.js` + `.d.ts` pair for every non-test `.ts` under `src`), **not freshness against source edits**. After editing a dependency's TypeScript, rebuild it with the commands in the paragraph above before running dependent tests.
  - It has **no cross-builder lock**; two cold runs that find output missing can build it simultaneously.

Prebuilding does not stop concurrent runs from colliding: `@orcy/cli` and MCP wire setups also rebuild targets even when warm. `workspace-concurrency=1` only serializes packages within one recursive `pnpm` command. Independent shells, watch sessions rebuilding on later reruns, and external builds can still rewrite `dist/` under active readers (for example daemon or installer tests during an MCP wire build, or CLI tests during an API run's CLI rebuild). By default, run one command to completion at a time with no concurrent watch or build in that checkout. For overlapping one-shot focused runs on POSIX, the opt-in [isolated focused test runner](#opt-in-isolated-focused-tests) (`test:isolated`) isolates exact package `.test.ts` files for `daemon`/`installer`/`mcp`/`api`/`cli`; it does not cover watch sessions, `ui`/`shared`/root packages, special nested/perf/install suites, or runs that rely on live `dist/`. For any other overlap, use separate disposable checkouts (or worktrees), each with its own `node_modules` install and built outputs.

### Vitest filter and selection rules

Verified against the locked Vitest `5.1.2` sources:

| Package | Vitest `include` / script selection | Exclusions that silently narrow discovery |
| --- | --- | --- |
| `@orcy/api` | `vitest.config.ts` `include: ["src/test/**/*.test.ts"]` | Only `.test.ts` **under `src/test/`** (not `.spec.ts`, not `src/*.test.ts` outside `test/`). Plus the package `test` script's four `--exclude` files (`perfWorkflow`, `stagedEnforcementOverlap`, `perfNotificationDeliveryQuery`, `extractionRerunConcurrency`). `test:watch` excludes only `perfNotificationDeliveryQuery.test.ts` and omits the other three `--exclude`s — don't use `test:watch` as proof of CI default selection. |
| `@orcy/cli`, `@orcy/daemon`, `@orcy/installer` | `include: ["test/**/*.test.ts"]` | Only `.test.ts` under `test/` (files placed under `src/` or named `.spec.ts` are not picked up). |
| `@orcy/mcp` | `test` is plain `vitest run` — Vitest default `include` `["**/*.{test,spec}.?(c\|m)[jt]s?(x)"]` | Default Vitest excludes only (`**/node_modules/**`, `**/.git/**` and defaults merged in — none point at `src/`). Both `src/__tests__/` and `src/test/` are selected. |
| `@orcy/shared` | `test` script is `vitest run src` (Vitest default `include`) | Positional `src` in the script limits files to paths containing `src`. |
| `@orcy/ui` | `test` script is `vitest run --passWithNoTests` — Vitest default `include` | `vitest.config.ts` `exclude: ['e2e/**', 'node_modules/**', 'dist/**']` — so `packages/ui/e2e/*.spec.ts` and `packages/ui/e2e/playwright.seeded.safety.test.ts` are never Vitest tests here, while package-root `packages/ui/e2e.helpers.test.ts` (outside `e2e/` dir) IS. `--passWithNoTests` means a mistyped filename pattern exits `0` with **zero tests run** — always check the printed test count when running UI focused commands. |

Rules for passing file paths and flags:

- **Pass Vitest flags directly after `test` — no extra `--` separator.** CI runs `pnpm --filter @orcy/api test --shard=${{ matrix.shard }} --maxWorkers=4` (no `--`) and `wireBuild.ts` explicitly comments that pnpm forwards `--` literally to the child command. `corepack pnpm --filter @orcy/api test -- --reporter=verbose` forwards a literal `--` token before the flag, so Vitest treats `--reporter=verbose` (or `--grep`) as a positional file filter. Drop the `--`.
- **Positional filters are case-insensitive substring matches OR'd together** (`filterTestFiles` uses `patterns.some(p => testFile.includes(...))` on paths relative to the package directory, applied after config `include`/`exclude` and script `--exclude`). Consequences:
  - `test src/test/a.test.ts src/test/b.test.ts` selects either file.
  - `test claim.test` is a substring filter and can also match `claimAuthority.test.ts` — pass the package-relative path `src/test/claim.test.ts` and check the printed file list.
  - Appending a second path after a script that already has a positional directory (`@orcy/shared` `vitest run src`) ORs with that directory and still runs everything. For `@orcy/shared` focused files use `corepack pnpm --filter @orcy/shared exec vitest run src/__tests__/duration.test.ts`.
  - Positional filters do **not** override `exclude` or `--exclude`. To run an excluded file, use its dedicated script (`test:perf`, `test:notification-query-work`, `test:staged-overlap`, `test:extraction-concurrency`) or an explicit `exec vitest run <exact-path>` (for `test:perf` still pass `--fileParallelism=false`).
- **Name pattern flag is `-t` / `--testNamePattern` — Vitest has no `--grep` option.** `-t` matches against the full test name joined with `" > "` (suite names + test name). Interpolated `$field` values in titles do not include surrounding quotes.
- **Line-number filter is `<path>:<line>` (single line only).** Passing a `:` in a CLI filter auto-enables `includeTaskLocation`. `path:260` works when line 260 is a declaration location Vitest can match; line ranges `path:10-20` throw `RangeLocationFilterProvidedError` and a nonexistent file throws `LocationFilterFileNotFoundError`. Use `-t` when you want to match by title instead of a line number that shifts as you edit.
- **Sharding:** `--shard=1/2` and `--shard=2/2` partition collected test files between two runs, so every file selected by default `test` executes in exactly one of `API shard 1/2 (Node 24)` or `API shard 2/2 (Node 24)`. `--shard` works for CI sharding; run locally without `--shard` when you want the whole package file set in one report.

### API tests only

```bash
corepack pnpm --filter @orcy/api test        # default vitest run with the package's --exclude flags
corepack pnpm test:api                       # root alias for corepack pnpm --filter @orcy/api test
```

### MCP tests only

```bash
corepack pnpm --filter @orcy/mcp test
```

Runs `vitest run` over both `packages/mcp/src/__tests__/` and `packages/mcp/src/test/` (selecting the `wireBuild` wire consumers triggers `wireGlobalSetup`'s four-package `shared`/`daemon`/`api`/`mcp` build even when warm).

### Opt-in isolated focused tests

For one-shot focused runs that may overlap other test invocations, use:

```bash
node scripts/isolated-test.mjs --package <daemon|installer|mcp|api|cli> -- <test file...>
corepack pnpm test:isolated -- --package <daemon|installer|mcp|api|cli> -- <test file...>
```

It copies bounded tracked package/public inputs (plus untracked non-ignored package source/test edits) into a private workspace whose `dist/` starts empty; the existing package global setups build privately, and the runner removes its own `run-*` root on exit. Prerequisites: installed `node_modules`, a git checkout, POSIX process groups (Windows refused), and explicit `.test.ts` file filters from the selected package (package-relative, cwd-relative, or absolute; package path wins collisions). Ordinary focused/full/watch commands and `.npmrc` are unchanged; watch sessions, unsupported packages (`ui`/`shared`/root), special nested/perf/install suites, and concurrent runs that rely on live `dist/` remain serialized (`workspace-concurrency=1`). Default work base is an owner-checked directory under `os.tmpdir()`; an explicit `ORCY_ISOLATED_WORK_BASE` must be outside the checkout, not under `dist`/`node_modules`, and free of symlink redirects. Tracked symlinks and non-regular inputs are refused, and filters accept exact `.test.ts` paths only (line-suffixed filters, globs and arbitrary flags are refused).

### UI tests

```bash
corepack pnpm --filter @orcy/ui test
```

Runs Vitest over `packages/ui` (default `jsdom` environment, `e2e/**` excluded). Pure Node files carry `// @vitest-environment node` on line 1. Standalone Chrome browser controls run separately:

```bash
corepack pnpm --filter @orcy/ui test:e2e:habitat-controls
```

### UI browser E2E tests

See [E2E Tests](#playwright-configs-and-selectors) below for every Playwright config and selector. Quick commands:

```bash
# Server-backed default Playwright config via repo wrapper (POSIX only).
# Builds API, seeds a per-run temp DB, starts API + Vite dev server, runs Playwright, cleans up its processes/DB:
node run-e2e.js

# Or run default Playwright config directly (needs built API dist + UI dist when no servers are already listening;
# webServer has reuseExistingServer: true and does not run scripts/seed.ts for you):
corepack pnpm --filter @orcy/api build
corepack pnpm --filter @orcy/ui build
corepack pnpm --filter @orcy/ui exec playwright test
```

### Type checking

```bash
corepack pnpm typecheck
```

Runs `corepack pnpm -r typecheck` (`tsc --noEmit`, with installer using `-p tsconfig.test.json`) after CI's `Build shared and daemon (type dependencies)` step (`pnpm --filter "@orcy/daemon..." build`). Typecheck depends on built workspace declarations — on a fresh checkout build `@orcy/shared` and `@orcy/daemon` first (`corepack pnpm --filter "@orcy/daemon..." build`).

**Do not assume `typecheck` checks every test file.** Verified per-package `tsconfig` reach:

| Package | `typecheck` script | Test files typechecked by `typecheck`? |
| --- | --- | --- |
| `@orcy/api` | `tsc --noEmit` | **Yes** for `src/test/**/*.test.ts` (`tsconfig.json` `include` is `["src/**/*", "db/**/*"]`). |
| `@orcy/shared` | `tsc --noEmit` | **Yes** (`include: ["src/**/*"]` covers `src/__tests__/` and `src/*.test.ts`). |
| `@orcy/ui` | `tsc --noEmit` | **Yes** for `src/**/*` (including `.test.tsx` under `src`). **No** for `packages/ui/e2e/` or root `packages/ui/e2e.helpers.test.ts` (`rootDir` is `src`, `include` is `src/**/*`) — run `corepack pnpm --filter @orcy/ui typecheck:e2e` locally for files listed in `tsconfig.e2e.json` `include`, and `corepack pnpm --filter @orcy/ui exec tsc --noEmit -p e2e/visual/tsconfig.json` for visual files. |
| `@orcy/installer` | `tsc --noEmit -p tsconfig.test.json` | **Yes** (`tsconfig.test.json` `include` is `["src/**/*", "test/**/*"]`). |
| `@orcy/mcp` | `tsc --noEmit` | **Mostly no.** `tsconfig.json` has `exclude: ["node_modules", "dist", "src/**/*.test.ts"]` plus an explicit `files` array naming specific contract test files — only test files named in that `files` array are typechecked; other `.test.ts` files in `src/__tests__/` and `src/test/` are excluded from `tsc`. Vitest also strips types without typechecking, so run both behavior tests and careful local type review when changing MCP tests. |
| `@orcy/cli`, `@orcy/daemon` | `tsc --noEmit` | **No** for `test/` (`tsconfig.json` `include` is `["src/**/*"]` only). Their `test/**/*.test.ts` run in Vitest (which strips types) but are outside `tsc` in CI. |

`Typecheck (all packages)` in CI is a required context (`lint-and-tests.yml`), and `production-migration.yml` also runs `pnpm --filter @orcy/api typecheck` on all four migration jobs.

### Linting

```bash
corepack pnpm lint
```

Root `lint` is `oxlint packages/*/src`. It lints only `packages/*/src` — **not** `packages/ui/e2e/`, `packages/*/test/` (`cli`, `daemon`, `installer`), `scripts/` or `.github/`. `Lint (oxlint)` is a required CI context running this same command. Keep code clean inside those directories too rather than assuming lint caught an issue there.

---

## API Unit Tests

API unit and integration tests live in `packages/api/src/test/` and must end in `.test.ts` to match `vitest.config.ts` `include: ["src/test/**/*.test.ts"]`. Config highlights (`packages/api/vitest.config.ts`):

- `environment: "node"`, `globals: true` (global `describe`/`it`/`beforeEach`/`expect` work, though importing from `"vitest"` is equally common).
- `deps.optimizer.ssr` is enabled for Drizzle modules (`drizzle-orm`, `sqlite-core`, `better-sqlite3`, `sql-js` optimized; `sql.js` and `better-sqlite3` excluded) so Drizzle's bundled modules are shared across isolated workers.
- `globalSetup` runs `ensureApiTestBuildGlobalSetup.ts` then `compiledApiGlobalSetup.ts` — see [Fresh checkout build prerequisites](#fresh-checkout-build-prerequisites). There is no `setupFiles` entry in `packages/api/vitest.config.ts`.

Choose your test boundary from the [outcome-based decision table](#outcome-based-decision-table) and [Boundary reference](#boundary-reference) rather than assuming every API test needs a database.

### Running with verbose output

```bash
corepack pnpm --filter @orcy/api test --reporter=verbose
```

(No `--` before `--reporter`; add a package-relative file path first if you only want one file's verbose output.)

### Running a single test file

```bash
corepack pnpm --filter @orcy/api test src/test/claim.test.ts
# Equivalent explicit vitest invocation (bypasses the package script's --exclude flags, which only matters for the four excluded files):
corepack pnpm --filter @orcy/api exec vitest run src/test/claim.test.ts
```

Both load `packages/api/vitest.config.ts` (so `globalSetup` build coordination still applies). Use the package `test` form so the same four `--exclude` rules as CI's default suite apply.

### Running tests matching a pattern

```bash
# By test name (-t / --testNamePattern):
corepack pnpm --filter @orcy/api test src/test/claim.test.ts -t "only pending tasks can be claimed"

# By declaration line (single line number; no ranges):
corepack pnpm --filter @orcy/api test src/test/scheduledTaskHistoryUpgrade.test.ts:260
```

Vitest 5 joins suite and test names with `" > "` for `-t` matching and strips surrounding quotes from interpolated `$field` values. Vitest's name filter flag is `-t` / `--testNamePattern` (it does not offer a `--grep` flag). Prefer `-t` or an explicit file path over a bare word like `"claim"`, which also matches many files whose paths contain `claim`.

---

## Writing API Tests

### Test database choices and isolation

There is **no single database convention for every API test**. Pick the cheapest database boundary that can observe your regression (full rules in [Boundary reference](#boundary-reference)):

| Need | Use | Do **not** use it for |
| --- | --- | --- |
| Pure function / parser / state transition with no SQL execution | No DB at all (pure Vitest test, `factories/*` plain structs only if struct defaults fit — they are **not** DB rows) | Requiring `initTestDb()` "just in case" adds a WASM/schema boot to tests that never touch `getDb()` |
| Ordinary repository/service SQL, relations, cascades, pagination | `initTestDb()` + `closeDb()` (SQL.js) | Proving native `better-sqlite3` file/WAL/lock behavior, FTS5, `0068`/`0090` guarded migration tags or production ledger/bridge behavior |
| Full-app route/auth test via `.inject()` | `startRouteTestApp` + `httpAuth` (wraps `initTestDb` with one-handle lifecycle, env restore and verified FK pin) | Multi-connection write-lock races or bare plugin-slice unit tests that don't need full app assembly |
| Native file-backed `better-sqlite3` state without testing migration replay per test | `openNativeTestDb()` (`./helpers/nativeTestDb.js`, `await handle.close()` cleanup) | Migration-chain/journal tests, or opening a second handle while one is already open in the same file |
| Migration SQL, journal, ledger bridge, staged preflight/enforcement, compiled startup | `initDb(dbPath)` on a private `mkdtempSync` temp `.db` file (production `better-sqlite3` path) | Sharing one fixed DB path across concurrent files, or relying on SQL.js `initTestDb()` to apply guarded enforcement tags |
| Cross-process write locks, `SQLITE_BUSY`, CAS races, crash cleanup | `initDb` on an owned temp file opened independently by forked child processes (`fixtures/*worker*`) | `Promise.all` of `.inject()` or sync queries on one connection/thread |

#### How `initTestDb()` and `closeDb()` actually behave

`initTestDb()` (`packages/api/src/db/index.ts`) creates an isolated in-memory `sql.js` SQLite database with the test schema, the seeded `admin` user (bcrypt password `admin123`, cached hash) and global templates. Standard per-test hooks:

```typescript
import { afterEach, beforeEach } from "vitest";
import { initTestDb, closeDb } from "../db/index.js";

beforeEach(async () => {
  await initTestDb();
});

afterEach(() => {
  closeDb();
});
```

- **Snapshot model (`_sqlFactory`, `_adminHash`, `_snapshot`):** the first `initTestDb()` in a file's module registry builds schema + seeds and exports `_snapshot` bytes; subsequent calls construct `new SQL.Database(_snapshot)` (copying bytes into a fresh mutable DB) so rows written by one test don't persist into the next. `closeDb()` closes `_sqlite` and clears `_drizzleDb`/`_sqlite` — it deliberately leaves `_snapshot`, `_sqlFactory` and `_adminHash` cached for the next call in the same file. Vitest's default per-file process/module isolation (`pool: "forks"`, `isolate: true`) scopes each file's `_snapshot` to that file.
- **Never move `initTestDb()` to `beforeAll` just to save boots.** `beforeEach` restores clean snapshot bytes per test; `beforeAll` shares one mutable database across every `it` in the file, so an insert or status update in test 1 silently changes test 2's preconditions (and `--sequence.shuffle` then changes outcomes). Do not call `clearTestDbCache()` in hooks either — that re-runs cold schema builds every test and defeats the cache (`db/index.ts` source comment warns against this explicitly).
- **`PRAGMA foreign_keys` defaults to `ON` on both cold and restore calls:** `foreign_keys` is a connection-level pragma not stored in exported snapshot bytes, so `initTestDb(options?: { foreignKeys?: boolean })` applies and verifies it on both the cold build (re-verified after `export()`) and every `_snapshot` restore (default `true`). Only synthetic-ID fixtures that omit parent rows should pass `{ foreignKeys: false }`:
  - `startRouteTestApp` (default `true`) and `openNativeTestDb` (default `true`) share the same `{ foreignKeys?: boolean }` convention and verify the pragma on each open.
  - Write a negative FK control (a write that must fail with a FK constraint error when `foreign_keys = ON`) so a test asserting `ON DELETE CASCADE` or FK rejection cannot pass with FK accidentally OFF.
- **Schema applied by SQL.js differs from production `initDb`:**
  - `createSqlJsTestSchema` (`packages/api/src/db/sqlJsTestSchema.ts`) reads `drizzle/meta/_journal.json` in entry order (unjournaled `.sql` files are not applied), splits on `--> statement-breakpoint` and executes statements on sql.js.
  - It skips every tag in `ENFORCEMENT_MIGRATION_TAGS` (`packages/api/src/db/enforcementMigrationTags.ts`): `0068_finding_triage_lifecycle_enforcement` and `0090_documented_enum_check_constraints` — so preflight attestation, dirty-data orphan handling, staged enforcement and those guarded constraints **cannot be proven with `initTestDb()`**. Use `initDb` / `test:production-migration` for those (`stagedEnforcementMigration.test.ts`, `enumCheckConstraints.test.ts` / production migration suites — check which suite drives `initDb` for enum checks before adding assertions to SQL.js).
  - When sql.js reports `no such module: fts5`, FTS5-dependent statements (`wiki_pages_fts`) are skipped and FTS-dependent code uses its LIKE fallback. Only non-FTS5 errors throw. Test the fallback honestly and label the FTS5 path as requiring native driver coverage.
  - For multi-file runs with at least two selected files and at least one file explicitly importing `initTestDb`, `sqlJsTestSchemaSetup.ts` may prebuild the unseeded schema once per Vitest run and point `initTestDb` at those bytes via `ORCY_TEST_SQLJS_SCHEMA` (seed admin + templates still run per cold open).

### Test Structure

Import Vitest functions explicitly (or rely on `@orcy/api`'s `globals: true` — both work). Keep assertions on observable outcomes rather than mocking internals when a real seam is cheap. This block uses the real `validateTransition(from: TaskStatus, to: TaskStatus): boolean` export (`src/services/tasks/helpers.ts`, re-exported via `../services/tasks/index.js`) with invalid pairs taken from `packages/api/src/test/claim.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { validateTransition } from "../services/tasks/index.js";
import type { TaskStatus } from "../models/index.js";

describe("validateTransition", () => {
  const invalidPairs: ReadonlyArray<readonly [TaskStatus, TaskStatus]> = [
    ["pending", "done"],
    ["approved", "in_progress"],
    ["submitted", "pending"],
  ];

  it.each(invalidPairs)("rejects transition %s -> %s", (from, to) => {
    expect(validateTransition(from, to)).toBe(false);
  });

  it("allows pending -> claimed", () => {
    expect(validateTransition("pending", "claimed")).toBe(true);
  });
});
```

Put positive and negative cases for one behavior together in one `it.each` / table block (or sibling `it` rows in one `describe`) rather than one file per input pair — as `claim.test.ts` does with its full-lifecycle and `invalidPairs` groups.

### Testing Service Functions

Services that operate on repositories and the current database can be tested directly against `initTestDb()`. Seed rows through repositories (or service entry points) so foreign keys, defaults and versions are real, and assert both state transitions and refusal codes.

[`packages/api/src/test/contributorDocsExample.test.ts`](../packages/api/src/test/contributorDocsExample.test.ts) runs this exact flow in CI (and `documentationValidation.test.ts` checks the imports and `createTask`/`claimTask` call shapes in this block below — keep its imports from `../services/taskService.js` and flat `createTask({...})` fields intact when editing):

```typescript
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initTestDb, closeDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as agentRepo from "../repositories/agent.js";
import { createTask, claimTask } from "../services/taskService.js";

describe("Task claiming", () => {
  beforeEach(async () => {
    await initTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  it("creates a Mission-based Task and claims it once", () => {
    const habitat = habitatRepo.createHabitat({ name: "Test habitat" });
    columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      title: "Test mission",
      createdBy: "test-user",
    });
    const agent = agentRepo.createAgent({
      name: "agent-1",
      type: "claude-code",
      domain: "fullstack",
    }).agent;
    const secondAgent = agentRepo.createAgent({
      name: "agent-2",
      type: "claude-code",
      domain: "fullstack",
    }).agent;

    const task = createTask({ missionId: mission.id, title: "Test task", createdBy: "test-user" });
    const result = claimTask(task.id, agent.id);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.task.status).toBe("claimed");
      expect(result.task.assignedAgentId).toBe(agent.id);
    }
    expect(claimTask(task.id, secondAgent.id)).toEqual({ success: false, reason: "already_claimed" });
  });
});
```

Note on formatting inside the guarded block above: `documentationValidation.test.ts` matches `createTask({...})` and `claimTask(a, b)` with regexes that read up to the first `}` / `)`, so keep each `createTask({ ... })` and `claimTask(...)` call's arguments free of nested braces and keep `claimTask` arguments shaped like `task.id` and `agent.id` (or string literals like `'task-1'` / `'agent-1'`) — the exact block above is written to satisfy those checks (`createTask` keys `missionId`, `title`, `createdBy` are all required fields of `createTask`). Keep the MCP client class name matching `packages/mcp/src/api.ts` (`KanbanApiClient`) — `documentationValidation` checks that naming in `CONTRIBUTING.md` and top-level docs and also checks `CONTRIBUTING.md` database path wording.

### Testing with Mocked SSE

When unit-testing a service's *call* to SSE (rather than real SSE delivery to a browser), you can mock the broadcaster module (`packages/api/src/sse/broadcaster.ts` has one runtime export, `sseBroadcaster`, an `SSEBroadcaster` instance with `publish`, `subscribe` and `getSubscriberCount`):

```typescript
import { afterEach, vi } from "vitest";

vi.mock("../sse/broadcaster.js", () => ({
  sseBroadcaster: {
    publish: vi.fn(),
    subscribe: vi.fn(() => vi.fn()),
    getSubscriberCount: vi.fn(() => 0),
  },
}));

afterEach(() => {
  // clearMocks defaults true (call counts clear), but implementations set with
  // mockReturnValue/mockImplementation on module-level mocks persist unless reset:
  vi.restoreAllMocks();
});
```

- `subscribe` in the mock returns an unsubscribe function (`vi.fn()`) because real subscribers unregister.
- Add any other `sseBroadcaster` method your import graph calls to the mock object (or spread `await importOriginal()` if you need the real instance with one method overridden) so no caller hits `undefined is not a function`.
- Mocking `sseBroadcaster.publish` proves only that your service called the broadcaster — it does **not** prove SSE events reach clients or update React Query caches. For that use real-socket API tests (e.g. `packages/api/src/test/realtimeAuth.test.ts`) or server-backed browser E2E (`packages/ui/e2e/board-ux.spec.ts` — local Playwright run) according to what contract broke.

---

## MCP Unit Tests

### Structure

MCP tests live in **two** directories, and `packages/mcp` `test` (`vitest run`) discovers `.test.ts` in both:

- `packages/mcp/src/__tests__/` — tool/handler unit tests (`tools/*.test.ts`), dispatch tests, type-contract tests and doc-consistency guards. Shared mock client: `src/__tests__/__fixtures__/mock-client.ts`.
- `packages/mcp/src/test/` — real stdio/TCP wire tests and client contract tests plus `wireBuild.ts` and `wireGlobalSetup.ts` (the only MCP directory `node scripts/test-helpers.mjs` scans by default).

For pure tool-handler logic, mock the API client (`createMockClient`) and call the tool handler function directly. Example from `packages/mcp/src/__tests__/tools/pulse-experience.test.ts` (import paths below are exact for a test file in `packages/mcp/src/__tests__/tools/`):

```typescript
import { beforeEach, describe, expect, it } from "vitest";
import { pulsePost } from "../../tools/pulse.js";
import { createMockClient } from "../__fixtures__/mock-client.js";

describe("pulsePost — experience signalType", () => {
  let client: ReturnType<typeof createMockClient>;

  beforeEach(() => {
    client = createMockClient();
    client.postPulse.mockResolvedValue({ pulse: { id: "pulse-1" } });
  });

  it("throws when signalType=experience but experience param missing", async () => {
    await expect(
      pulsePost(client, {
        missionId: "m-1",
        signalType: "experience",
        subject: "hit a wall",
      }),
    ).rejects.toThrow(/experience is required/i);
    // Negative reach control: validation failed before any API write went out.
    expect(client.postPulse).not.toHaveBeenCalled();
  });

  it("posts experience signal with auto-stamped metadata", async () => {
    await pulsePost(client, {
      missionId: "m-1",
      taskId: "t-1",
      signalType: "experience",
      experience: "stuck",
      subject: "Hit unexpected API rate limit after 5 retries",
    });

    expect(client.postPulse).toHaveBeenCalledTimes(1);
    const call = client.postPulse.mock.calls[0];
    expect(call[0]).toBe("m-1");
    expect(call[1].signalType).toBe("experience");
    expect(call[1].metadata).toMatchObject({
      implicit: true,
      experience: "stuck",
      timing: "mid_task",
    });
  });
});
```

`packages/mcp/src/tools.ts` and a `boardClaimTask` export do not exist — do not import from `../src/tools.js`. Tool handlers live in per-domain modules under `packages/mcp/src/tools/` (e.g. `tools/pulse.ts` `pulsePost`, and dispatch handlers composed by `packages/mcp/src/tools/index.ts` `ALL_TOOLS`). The MCP API client class is `KanbanApiClient` in `packages/mcp/src/api.ts`.

Focused commands (from repository root):

```bash
corepack pnpm --filter @orcy/mcp test src/__tests__/tools/pulse-experience.test.ts
corepack pnpm --filter @orcy/mcp test src/test/mcpDispatchWire.test.ts   # real MCP stdio wire suite
```

CI reach: `workspace-part (mcp daemon shared)` leg (`pnpm --filter @orcy/mcp --filter @orcy/daemon --filter @orcy/shared test`) under required `Workspace tests (Node 24)`. `Typecheck (all packages)` typechecks only the test files explicitly listed in `packages/mcp/tsconfig.json` `files` — all other MCP `.test.ts` files are excluded by `exclude: [..., "src/**/*.test.ts"]` and only run in Vitest (which strips types). Changing a tool or action also implicates registries and docs guarded by `packages/mcp/src/__tests__/tools/dispatchDocsConsistency.test.ts` (runs in the same MCP Vitest suite) and skill-doc sync — `dispatchDocsConsistency.test.ts` checks [`docs/SKILL.md`](SKILL.md), [`packages/installer/skills/orcy-mcp-usage/SKILL.md`](../packages/installer/skills/orcy-mcp-usage/SKILL.md) and [`packages/installer/skills/orcy-pulse/SKILL.md`](../packages/installer/skills/orcy-pulse/SKILL.md) against the tool/action registries and instructions text (see [Adding a New MCP Tool Action](../CONTRIBUTING.md#adding-a-new-mcp-tool-action)). Also watch the **wire-vs-backend parameter naming trap**: a mocked-client unit test that passes arguments matching what the handler *should* accept can hide a mismatch between MCP wire schema names and backend route body keys — verify new wire parameters with at least one wire/integration test that crosses the real handler → API-client boundary (or explicit wire→backend mapping test) rather than relying solely on mocked-client calls.

### Key patterns

- Group related cases per tool/action with `describe` (or dispatch table loops), and construct a **fresh** `createMockClient()` per test in `beforeEach` — do not share one mutable `client` whose `mockResolvedValue` implementations carry over.
- Test three things separately and assert negative reach on failure: invalid input rejected **without** calling the client (`expect(client.someMethod).not.toHaveBeenCalled()`), valid input calls the expected client method with exact translated arguments (`toHaveBeenCalledWith` / `mock.calls[0]`), and client failure/non-JSON error surfaces as an MCP error without leaking raw sensitive response bodies (see `mcpDispatchWire.test.ts` non-JSON body test).
- Typecheck caveat: Vitest strips types. A handler test calling `fn(client, args as any)` with a wrong-shaped literal compiles and passes Vitest if the handler reads only fields that exist at runtime. Use exact types and avoid `as` casts on input payloads (or validate via the real tool schema) so tests don't pin a shape production validation rejects.

---

## E2E Tests

Browser tests use Playwright (`@playwright/test`, locked `1.66.1`). **Different Playwright configs select different spec files and start (or do not start) completely different backends.** Always name which config you are running.

### Setup

- `playwright.config.ts` is the shared-server default config (Chromium project pinned to system Google Chrome via `channel: "chrome"`, `workers: 1`, `fullyParallel: false`, `retries: 0`, `trace: "on-first-retry"`). It configures two `webServer` entries with `reuseExistingServer: true` and a 30 s startup timeout:
  - API: `node <abs path to packages/api/dist/index.js>`, readiness `url: http://127.0.0.1:<apiPort>/health`, `env` sets `PORT` and `DB_PATH` to `<repo root>/.e2e-db/orcy.db` (resolved from `path.resolve(__dirname, "../../.e2e-db/orcy.db")` with `__dirname = packages/ui`).
  - UI: `vite preview --port 5173` (`node packages/ui/node_modules/vite/bin/vite.js preview --port 5173`), readiness `http://localhost:5173/app/`, serving built `packages/ui/dist/`.
  - Because `reuseExistingServer: true` is set, Playwright **reuses** any already-healthy server at those URLs instead of starting its own — and when it *does* start its own API it points at `<repo>/.e2e-db/orcy.db` without running `scripts/seed.ts`. Mixing an unrelated dev server on port 3000 or 5173 with a standalone Playwright run can attach your browser to the wrong backend; prefer `run-e2e.js` (which owns per-run processes and DB and fails on port collision for its own chosen port).
- `playwright.habitat-controls.config.ts` (the six standalone controls) has **no `webServer` and no API/database** — each spec bundles its component(s) in memory with Vite and stubs HTTP with `page.route` (or `https://orcy.test` origin interception in `runtime-matrix.spec.ts`). It sets `use: { browserName: "chromium", channel: "chrome" }` and does not pin `workers` (Playwright defaults apply).
- `playwright.seeded.config.ts` is a fully self-owned isolated harness (dedicated ports, private `mkdtemp` DB root, `reuseExistingServer: false`, global teardown). Details in [Seeded Learning Loop flow](#seeded-learning-loop-flow-isolated-harness).
- `e2e/visual/playwright.visual.config.ts` matches only `*.visual.ts` for screenshot/computed-style controls (no committed baselines; see [Visual and interaction regression controls](#visual-and-interaction-regression-controls)).

### Running

```bash
# Recommended way to run the default shared-server E2E suite locally (from repo root, POSIX only):
node run-e2e.js

# Pick a specific API port (beats exported PORT; PORT beats default 3000):
node run-e2e.js --api-port 4100
```

What `node run-e2e.js` actually does (source `run-e2e.js`):

1. Refuses Windows (`process.platform === 'win32'` — needs POSIX process groups) and resolves the API port from `--api-port <port>`, then `PORT`, then default `3000`; rejects `5173` (reserved for UI). Exports `PORT` for all children and the Playwright config.
2. Creates a unique per-run DB directory `<repo>/.e2e-db/run-XXXXXX` via `mkdtempSync` and sets `process.env.DB_PATH` to `<runDir>/kanban.db` (not the shared `<repo>/.e2e-db/orcy.db`).
3. Runs `pnpm build:api` (so you do not need a pre-existing API build for `run-e2e.js`), installs the Playwright browser via `node packages/ui/install-browser.js`, starts `node packages/api/dist/index.js` and polls `/health` on `127.0.0.1:<apiPort>`.
4. Seeds that DB with `pnpm exec tsx scripts/seed.ts` (which inherits `DB_PATH`) and starts the **Vite dev server** (`pnpm --filter ui dev --base /app/`) on port `5173` — `run-e2e.js` does not run `vite build` or `vite preview`, so `packages/ui` `build` (`vite build`) is not needed for `run-e2e.js` itself.
5. Runs `pnpm exec playwright test` inside `packages/ui` (loading `playwright.config.ts`), then in `finally` kills owned process groups (and remaining processes in those process groups; descendants that detached into a new session are outside that boundary) and removes only that run's `runDir`. Preserves the Playwright exit code (or fails on cleanup failure if Playwright passed; SIGINT exits `130`).

Standalone Playwright CLI (`corepack pnpm --filter @orcy/ui exec playwright test [args]`) runs `playwright.config.ts` with its `webServer` lifecycle (`reuseExistingServer: true`): when ports are free it starts `packages/api/dist/index.js` on `<repo>/.e2e-db/orcy.db` and `vite preview` on `packages/ui/dist`, which is why standalone CLI runs need `corepack pnpm build:api` and `corepack pnpm build:ui` first and do not seed sample data via `scripts/seed.ts`. Standalone configs have their own lifecycles and never go through `run-e2e.js`'s supervisor.

### Playwright configs and selectors

Confirmed from current config files, Playwright `1.66.1` matching rules and hosted CI logs. Two matching rules explain surprising overlaps:

- `testMatch` defaults to `["**/*.@(spec|test).?(c|m)[jt]s?(x)"]` when omitted; `testDir` is searched recursively.
- Playwright's `createFileMatcher` prepends `**/` to every string pattern that does not already start with `**/` (`"runtime-matrix.spec.ts"` → `"**/runtime-matrix.spec.ts"`). So a bare basename in `testMatch` matches that file in **any** subdirectory under `testDir`. Regexes in `testIgnore` are tested against file paths directly.

Selection comes from config `testMatch`/`testIgnore` patterns over `packages/ui/e2e/`, not from file counts. Two non-`*.spec.ts` test files live alongside the specs: `playwright.seeded.safety.test.ts` (a Vitest file — ignored by default Playwright via `testIgnore` and excluded from UI Vitest by `e2e/**`, selected only by `vitest.safety.config.ts`) and `visual/surfaces.visual.ts` (matched only by `.visual.ts` under the visual config). Use each config's `--list` command to print its exact current selection:

| Config (from `packages/ui/`) | `testMatch` / `testIgnore` effect on current tree | Selected specs in current tree | Local command | CI job / reach |
| --- | --- | --- | --- | --- |
| `playwright.habitat-controls.config.ts` (script `test:e2e:habitat-controls`) | `testMatch` lists six basenames (last two appended via `.flat()`); no `webServer` | **Six standalone browser specs:** `e2e/habitat-signals-controls.spec.ts`, `e2e/sprint-card-controls.spec.ts`, `e2e/workflow-parallel-gates.spec.ts`, `e2e/runtime/runtime-matrix.spec.ts`, `e2e/audit-export-download.spec.ts`, `e2e/mobile-column-scroll.spec.ts` | `corepack pnpm --filter @orcy/ui test:e2e:habitat-controls` or `corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts <spec>` | **In CI (required via `Workspace tests (Node 24)`):** `workspace-part (habitat controls)` runs `pnpm --filter @orcy/ui test:e2e:habitat-controls`. Hosted proof on base `9d59f770` ([job 160744070251](https://github.com/waterworkshq/orcy/actions/runs/51989460123/job/160744070251)): `test:e2e:habitat-controls` passed on Chrome (reconciles with these exact six files — static per-file declaration cross-check recorded in PR evidence; verify live selection with `--list`). |
| `playwright.config.ts` (default — no `test:*` script alias; run via `node run-e2e.js` or `exec playwright test`) | Default `testMatch`; `testIgnore` regexes ignore `runtime-matrix.spec.ts`, `learning-loop-seeded.spec.ts`, `playwright.seeded.safety.test.ts`, `habitat-signals-controls.spec.ts`, `sprint-card-controls.spec.ts`, `workflow-parallel-gates.spec.ts` **plus** appended `audit-export-download.spec.ts` | **Selected specs (default config):** `e2e/board-ux.spec.ts`, `e2e/extraction-ux.spec.ts`, `e2e/habitat.spec.ts`, **`e2e/mobile-column-scroll.spec.ts`** — note `mobile-column-scroll.spec.ts` is selected by **both** configs (intentional overlap in current config: it is not in `testIgnore`) | `node run-e2e.js` (wrapper) or `corepack pnpm --filter @orcy/ui exec playwright test -c playwright.config.ts --list` then `... playwright test -c playwright.config.ts <spec>` | **Not run by any CI workflow.** To run a Playwright regression in required CI, place it in a habitat-control spec (and selector rules above) or prove it in Vitest, or explicitly propose a CI change in its own issue — never assume default Playwright runs on PRs. |
| `playwright.seeded.config.ts` (script `test:e2e:seeded`) | `testMatch: "learning-loop-seeded.spec.ts"` only | **One spec:** `e2e/learning-loop-seeded.spec.ts` | `corepack pnpm --filter @orcy/ui test:e2e:seeded` (build workspace first — block below) | **Not run by any CI workflow.** Local explicit opt-in only. |
| `vitest.safety.config.ts` (script `test:e2e:seeded:safety` — Vitest, not Playwright) | `include: ["e2e/playwright.seeded.safety.test.ts"]`, `environment: "node"` | `e2e/playwright.seeded.safety.test.ts` (a Vitest file under `e2e/` — excluded from UI Vitest by `e2e/**` and ignored by default Playwright by `testIgnore`) | `corepack pnpm --filter @orcy/ui test:e2e:seeded:safety` | **Not run by any CI workflow** (runs locally or when explicitly invoked). |
| `e2e/visual/playwright.visual.config.ts` (no package script alias) | `testDir: "."`, `testMatch: /.*\.visual\.ts$/` | `e2e/visual/surfaces.visual.ts` | See [Visual and interaction regression controls](#visual-and-interaction-regression-controls) for baseline env vars and commands | **Not run by any CI workflow** (by design — baselines are not committed). |

Typecheck reach for Playwright files:

- `packages/ui` `typecheck` (`tsc --noEmit`, run in CI `Typecheck (all packages)`) covers `src/**/*` only — **not** `e2e/` and not `playwright*.config.ts`.
- `corepack pnpm --filter @orcy/ui typecheck:e2e` runs `tsc --noEmit -p tsconfig.e2e.json`. `packages/ui/tsconfig.e2e.json` has an **explicit `include` path list**, not `e2e/**/*`: it lists config files, `e2e/runtime/*` and individual spec filenames. If you add a new `.spec.ts` under `packages/ui/e2e/` (or a new top-level helper/config there), add its exact path to `tsconfig.e2e.json` `include` — otherwise `typecheck:e2e` silently skips your new file. (At the time of writing, `mobile-column-scroll.spec.ts` is also not listed in `tsconfig.e2e.json` `include` — typecheck the files you touch and flag the config omission to maintainers rather than assuming it was typechecked.) `typecheck:e2e` itself is not invoked by current CI workflows — run it locally and report it.

Discovery commands (no browser or server boot — `--list` only collects tests and prints titles/files):

```bash
corepack pnpm --filter @orcy/ui exec playwright test -c playwright.habitat-controls.config.ts --list
corepack pnpm --filter @orcy/ui exec playwright test -c playwright.config.ts --list
corepack pnpm --filter @orcy/ui exec playwright test -c playwright.seeded.config.ts --list
corepack pnpm --filter @orcy/ui exec playwright test -c e2e/visual/playwright.visual.config.ts --list
```

### Seeded Learning Loop flow (isolated harness)

The Learning Loop browser flow (policy enable → dry run → ensure run → accept/reject review → reload durability) runs under `packages/ui/playwright.seeded.config.ts`, which owns every resource it touches: separate ports (API `3147`, UI preview `5147` from `seeded.harness.constants.ts`, `reuseExistingServer: false`), a fresh per-config-evaluation `mkdtempSync` run root under the OS temp dir with prefix `orcy-seeded-e2e-` for its `DB_PATH` (`orcy-seeded.db`), `workers: 1`, `channel: "chrome"` and global teardown `playwright.seeded.teardown.ts`.

```bash
# Prerequisites: built workspace packages — API webServer runs dist/index.js, UI webServer runs
# vite preview (vite.e2e.seeded.config.ts wrapping production config) serving packages/ui/dist/,
# and API runtime imports @orcy/shared and @orcy/daemon dist. Also needs system Google Chrome
# (channel: "chrome" — no extra Playwright browser download needed on a host with Chrome).
corepack pnpm --filter @orcy/shared build
corepack pnpm --filter @orcy/daemon build
corepack pnpm --filter @orcy/api build
corepack pnpm --filter @orcy/ui build

corepack pnpm --filter @orcy/ui test:e2e:seeded
```

Honest boundary (from `packages/ui/e2e/learning-loop-seeded.spec.ts` and `playwright.seeded.config.ts` comments): review-queue/detail/decision operations are exercised through the live HTTP contract via Playwright's request context because no review UI is mounted; the browser drives the mounted settings controls (policy toggle, dry run, ensure, run history).

Environment pinning and cleanup:

- The API child env in `playwright.seeded.config.ts` pins `HOST: "127.0.0.1"`, `NODE_ENV: "development"`, `PORT: "3147"`, `DB_PATH` inside `RUN_ROOT` and `ORCY_LEARNING_LOOP_ENABLED: "true"` (the feature opt-in is local to this test server; production default stays off). It sets `reuseExistingServer: false` so it refuses to attach to an unrelated process already on those ports — pick other work if ports `3147`/`5147` are occupied rather than killing unknown processes.
- `playwright.seeded.teardown.ts` deletes **only** the `RUN_ROOT` recorded in main-process `metadata` after checking it is a direct child of `os.tmpdir()` whose basename starts with `orcy-seeded-e2e-` and has a non-empty suffix. Its comment notes explicitly this is a shape check on harness metadata (defense in depth), not an ownership proof for arbitrary caller-supplied prefixed dirs. Failed cleanup is left for OS temp cleanup with a log line rather than deleting broader paths.

Harness safety and type checks (local commands — **not selected by current GitHub Actions workflows**):

```bash
# Safety suite (Vitest, node environment — no browser, servers or workspace builds required by
# vitest.safety.config.ts itself). Proves hostile env (ORCY_SEEDED_E2E_RUN_ROOT, DB_PATH, HOME,
# TEST_WORKER_INDEX, HOST, NODE_ENV) cannot steer run root/DB/API child posture, every config
# evaluation allocates a fresh non-empty mkdtemp root, teardown refuses non-owned paths, and
# Playwright --list discovery collects the seeded spec only in the dedicated config. It probes
# --list (no servers booted) and cleans up the run root the probe allocated even on failure.
corepack pnpm --filter @orcy/ui test:e2e:seeded:safety

# Typecheck e2e harness files (only paths in tsconfig.e2e.json include — add new files there):
corepack pnpm --filter @orcy/ui typecheck:e2e
```

### Writing E2E Tests

Match the test style of the **specific Playwright config** the spec runs under.

For **server-backed** specs on default `playwright.config.ts`, use `packages/ui/e2e/helpers.ts` (`login`, `authenticatePage`, `createMission`, `withHabitat` — exported from `./helpers` — note `.ts` extensionless relative import is what `habitat.spec.ts` uses under Playwright's transform; `./helpers.ts` also works via `allowImportingTsExtensions` in `tsconfig.e2e.json`). `authenticatePage(page, token)` must run **before** `page.goto(...)` so the page has the auth token in browser storage. This is the real flow from `packages/ui/e2e/habitat.spec.ts` (`18.1: create habitat, create mission, verify it appears in column`):

```typescript
import { test, expect } from "@playwright/test";
import { login, authenticatePage, createMission, withHabitat } from "./helpers";

test("newly created Mission appears in its Habitat column", async ({ page, request }) => {
  const { token } = await login(request);
  await authenticatePage(page, token);

  await withHabitat(token, request, `E2E Board ${Date.now()}`, async ({ habitatId, columns }) => {
    const title = `E2E Mission ${Date.now()}`;
    const { mission } = await createMission(request, token, habitatId, title, columns[0].id);

    await page.goto(`/app/habitats/${habitatId}`);
    const card = page.getByTestId(`column-${columns[0].id}`).getByTestId(`feature-card-${mission.id}`);
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card).toContainText(title);
  });
});
```

`withHabitat` deletes the created Habitat in its own `finally`-style cleanup on both success and throw (see [Discover and reuse existing test helpers](#discover-and-reuse-existing-test-helpers) for its exact failure-handling behavior). Remember default `playwright.config.ts` is **not run by CI** — pair browser-only assertions with Vitest coverage where the contract can be proven below the browser layer.

For **standalone browser controls** on `playwright.habitat-controls.config.ts`, do not call `login`/`page.goto("/habitats/...")` against a live server — there is no server. Follow the in-memory Vite bundle + `page.route` + `page.setContent` pattern in `packages/ui/e2e/habitat-signals-controls.spec.ts` and drive real keyboard/mouse events (`page.keyboard.press(...)`, `getByRole(...).click()`).

### Debugging E2E Tests

Run from the repository root with the **explicit `-c` config** you want (otherwise `-c` defaults to `packages/ui/playwright.config.ts` when run inside `packages/ui` and picks up its `webServer`):

```bash
# Headed browser (specify config and spec to keep the loop small):
corepack pnpm --dir packages/ui exec playwright test -c playwright.habitat-controls.config.ts habitat-signals-controls.spec.ts --headed

# Playwright Inspector (debug mode forces workers to 1):
corepack pnpm --dir packages/ui exec playwright test -c playwright.config.ts habitat.spec.ts --debug

# Trace on every run (overrides config trace: "on-first-retry"):
corepack pnpm --dir packages/ui exec playwright test -c playwright.habitat-controls.config.ts --trace on
```

---

## Test Patterns

Battle-tested idioms used across the codebase. Each pattern cites only verified consumer files that use that mechanism (no hand-maintained usage counts). Remember: `vi.mock` calls are hoisted by Vitest to the top of the file, so references inside a `vi.mock` factory must use `vi.hoisted(...)` bindings, imported modules or values created inside the factory itself.

### Module-Level Mocking with `vi.hoisted()`

**When to use:** You need a mutable mock bag accessible inside `vi.mock()` factories (which run at hoist time, before normal module imports and top-level initializers).

**How:** `vi.hoisted()` runs its callback at hoist time so its return value is safe to reference inside `vi.mock()` factories. Prefer partial override with `importOriginal` when callers import several exports from the mocked module.

```typescript
import { vi } from "vitest";

const mocks = vi.hoisted(() => ({
  agentService: { createAgent: vi.fn() },
  taskService: { claimTask: vi.fn() },
  daemonRepo: { createDaemon: vi.fn(), updateDaemonHeartbeat: vi.fn() },
}));

vi.mock("../services/agentService.js", () => mocks.agentService);
vi.mock("../services/tasks/index.js", () => mocks.taskService);
vi.mock("../repositories/daemon.js", () => mocks.daemonRepo);
```

Used by: [`packages/api/src/test/daemonRoutes.test.ts`](../packages/api/src/test/daemonRoutes.test.ts), [`packages/api/src/test/boardService.test.ts`](../packages/api/src/test/boardService.test.ts), [`packages/daemon/test/poll-loop.test.ts`](../packages/daemon/test/poll-loop.test.ts) (all three call `vi.hoisted(`). Verify each mocked path is still the module the code under test imports — renaming a service file leaves the old `vi.mock` path mocking nothing.

### React Component Testing (jsdom + Testing Library)

**When to use:** Testing React components without a browser — rendering, props/labels/roles, conditional DOM and component event handlers.

**How:** `@orcy/ui` `vitest.config.ts` already defaults `environment: 'jsdom'` (an explicit `// @vitest-environment jsdom` pragma is optional). Because `globals` is `false` and there is no global `setupFiles`, import `afterEach` from `vitest`, call `cleanup()` yourself, and import `@testing-library/jest-dom/vitest` for DOM matchers.

```tsx
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { LoginForm } from './LoginForm.js';

afterEach(() => {
  cleanup();
});

describe('LoginForm', () => {
  it('renders username and password input fields', () => {
    render(<LoginForm onSubmit={vi.fn()} error={null} />, { wrapper: MemoryRouter });
    expect(screen.getByLabelText('Username')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
  });
});
```

Nearest examples: [`packages/ui/src/components/auth/LoginForm.test.tsx`](../packages/ui/src/components/auth/LoginForm.test.tsx) (this exact form/props pattern) and [`packages/ui/src/components/ui/Dialog.test.tsx`](../packages/ui/src/components/ui/Dialog.test.tsx). For pure logic files that don't render DOM, prefer `// @vitest-environment node` instead (see [UI pure Node logic](#ui-pure-node-logic)).

### Mock Builder with Partial Overrides

**When to use:** Testing functions that take complex collaborator objects or large domain types where each test changes only a field or two.

**How:** A `makeX(overrides)` helper returns sensible defaults and spreads `...overrides` last. For typed domain structs use `Partial<T>` plus a documented cast when defaults omit derived fields — and remember placeholder foreign keys are not DB rows.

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

Used by: `makeManager` in [`packages/shared/src/__tests__/daemon-poll.test.ts`](../packages/shared/src/__tests__/daemon-poll.test.ts) (exact `overrides?: Partial<ISessionManager>` signature above) and exported shared struct builders in [`packages/api/src/test/factories/task.ts`](../packages/api/src/test/factories/task.ts) (`export function makeTask(overrides: Partial<Task> = {}): Task` with `...overrides` spread — importable via `./factories/task.js` or `./factories/index.js`). `ISessionManager` type import for the local helper: `import type { ISessionManager } from "@orcy/shared/types";` (see consumer file for its exact type import specifier).

### Interface Compliance Testing

**When to use:** Verifying that a class genuinely conforms to a shared interface contract (catches drift between implementation and `@orcy/shared` types), paired with a runtime surface check that types alone can't assert.

**How:** Compile-time `expectTypeOf<Impl>().toMatchTypeOf<IInterface>()` (Vitest strips types at runtime, so pair with real `tsc` — check whether your package's `typecheck` actually includes that test file; `@orcy/daemon` `tsconfig.json` `include` is `src/**/*` so `expectTypeOf` inside `packages/daemon/test/` is **not** checked by `tsc` in CI — run `tsc` or put compile-time contract checks where a `tsconfig` reaches them) plus runtime assertions on instance members.

```typescript
import { expectTypeOf, it, expect, vi } from "vitest";
import type { ISessionManager, ISessionUpdater } from "@orcy/shared/types";
import { SessionManager } from "../src/session/manager.js";

const mockUpdater: ISessionUpdater = {
  updateSession: vi.fn().mockResolvedValue(undefined),
};

it("satisfies ISessionManager at compile time", () => {
  expectTypeOf<SessionManager>().toMatchTypeOf<ISessionManager>();
});

it("exposes activeCount as a number and methods on the instance", () => {
  const sm = new SessionManager({
    sessionUpdater: mockUpdater,
    apiUrl: "",
    dataDir: "/tmp",
    sessionTimeoutSeconds: 60,
  });
  expect(typeof sm.activeCount).toBe("number");
  expect(typeof sm.getSession).toBe("function");
  expect(typeof sm.terminateSession).toBe("function");
});
```

Used by: [`packages/daemon/test/interface-compliance.test.ts`](../packages/daemon/test/interface-compliance.test.ts) (constructor options and `expectTypeOf` call above come from this file) and [`packages/daemon/test/factory.test.ts`](../packages/daemon/test/factory.test.ts); also [`packages/api/src/test/daemon-seam.test.ts`](../packages/api/src/test/daemon-seam.test.ts) uses `expectTypeOf` in `@orcy/api` (where `tsc --noEmit` **does** typecheck `src/test`). Note the compile-time `expectTypeOf` assertion only bites if some `tsc` invocation actually includes the file.

### Route Capture / Handler Isolation

**When to use:** Unit-testing a route handler's inner closure when you deliberately do not want to exercise Fastify's router, hooks or middleware pipeline.

**How:** A local `captureRoutes()` builds a fake `FastifyInstance` whose `.post()` / `.patch()` / `.get()` / `.put()` / `.delete()` methods record handlers by method + path. Tests then pull a handler out of the map and invoke it with mocked `req`/`reply`.

```typescript
import type { FastifyInstance } from "fastify";

type Handler = (req: unknown, reply: unknown) => unknown;

function captureRoutes(register: (app: FastifyInstance) => void): Map<string, Handler> {
  const routes = new Map<string, Handler>();
  const record =
    (method: string) =>
    (path: string, optsOrHandler: unknown, handler?: Handler) => {
      const h = (typeof handler === "function" ? handler : optsOrHandler) as Handler;
      routes.set(`${method} ${path}`, h);
    };
  const fake = {
    post: record("POST"),
    patch: record("PATCH"),
    get: record("GET"),
    put: record("PUT"),
    delete: record("DELETE"),
  } as unknown as FastifyInstance;
  register(fake);
  return routes;
}
```

Used by (files defining/calling a local `captureRoutes` helper): [`packages/api/src/test/daemonRoutes.test.ts`](../packages/api/src/test/daemonRoutes.test.ts), [`packages/api/src/test/codeEvidenceRoutes.test.ts`](../packages/api/src/test/codeEvidenceRoutes.test.ts), [`packages/api/src/test/auditBundleRoutes.test.ts`](../packages/api/src/test/auditBundleRoutes.test.ts) (adapting their local route registration signature to your target route function).

**Limits:** fake-route capture never runs `preHandler` arrays, middleware auth/rate-limit hooks, Zod schemas/compilers or `setErrorHandler` error mapping, and Fastify `preHandler` options forms (`fastify.post(path, { preHandler }, handler)` vs `fastify.post(path, handler)`) must be handled explicitly if your route uses them. For anything touching middleware, validation or `AppError` mapping, use a real `Fastify` slice (`app.inject` in `packages/api/src/test/effortRoutes.test.ts`) or `startRouteTestApp` — see [HTTP injection: bare-Fastify plugin slice](#http-injection-bare-fastify-plugin-slice-and-handler-capture).

### Workflow Gate Evaluation Tests (v0.20)

**When to use:** Testing gate satisfaction logic per gate type, join threshold evaluation and idempotency of gate updates.

**Two distinct seams — don't confuse them:**

1. **Pure join logic (no DB, no mocks):** `evaluateJoin(totalGates: number, satisfiedGates: number, config: JoinConfig): boolean` and `type JoinConfig = { mode: JoinMode; n?: number }` are exported from `packages/api/src/repositories/workflow.ts` (`evaluateJoin` is also tested in `packages/api/src/test/workflowRepo.test.ts`). In `workflow.ts` source `evaluateJoin` switches on `config.mode`: `"all_of"` → `satisfiedGates === totalGates`, `"any_of"` → `satisfiedGates >= 1`, `"n_of"` → `satisfiedGates >= (config.n ?? 1)` (note default quorum when `n` is omitted is `1`, not `0` or `total` — pinned in the table below).

```typescript
import { describe, expect, it } from "vitest";
import { evaluateJoin, type JoinConfig } from "../repositories/workflow.js";

const cases: ReadonlyArray<{ total: number; satisfied: number; config: JoinConfig; expected: boolean }> = [
  { total: 2, satisfied: 1, config: { mode: "all_of" }, expected: false },
  { total: 2, satisfied: 2, config: { mode: "all_of" }, expected: true },
  { total: 3, satisfied: 0, config: { mode: "any_of" }, expected: false },
  { total: 3, satisfied: 1, config: { mode: "any_of" }, expected: true },
  { total: 3, satisfied: 2, config: { mode: "n_of", n: 2 }, expected: true },
  { total: 3, satisfied: 1, config: { mode: "n_of", n: 2 }, expected: false },
  { total: 3, satisfied: 1, config: { mode: "n_of" }, expected: true }, // config.n ?? 1 default
];

describe("evaluateJoin", () => {
  it.each(cases)("total=$total satisfied=$satisfied mode=$config.mode -> $expected", ({ total, satisfied, config, expected }) => {
    expect(evaluateJoin(total, satisfied, config)).toBe(expected);
  });
});
```

2. **Subscriber-capture unit tests with mocked emitter (tests hook wiring, not persistence):** capture the callback passed to `onTransition` inside a `vi.hoisted` holder, and invoke it with a full `TransitionHookOpts` payload. `TransitionHook` itself is a **local non-exported `type`** in `packages/api/src/services/tasks/transition-emitter.ts` (line 424 has `type TransitionHook = (opts: ...) => void`, not `export type`) — so never `import type { TransitionHook }` (fails `tsc` in `src/test` with TS2459); derive the options type via `Parameters<typeof ...onTransition>[0]` instead. Verified required fields: `taskId`, `action: TaskAction`, `habitatId`, `actorType: string`, `actorId: string` (`eventId`, `oldStatus`, `newStatus`, `reason`, `metadata`, `task` optional). Also remember partial module mocks must include every runtime export the code under test imports from `transition-emitter.js` (`emitTransition`, `onTransition`, `isRecalcDebounceEnabled`, etc. — if code calls `emitTransition` inside the test, keep the real one via `await importOriginal()` and override only `onTransition`).

Self-contained example using the mocked `onTransition` to register a spy callback (adapt the body inside the registered callback to your service's hook handler):

```typescript
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onTransition } from "../services/tasks/transition-emitter.js";

type TransitionHookOpts = Parameters<typeof onTransition>[0];

const captured = vi.hoisted(() => ({
  hooks: [] as Array<(opts: TransitionHookOpts) => void>,
}));

vi.mock("../services/tasks/transition-emitter.js", () => ({
  onTransition: vi.fn((hook: (opts: TransitionHookOpts) => void) => {
    captured.hooks.push(hook);
    return () => {};
  }),
}));

describe("onTransition hook capture", () => {
  beforeEach(() => {
    captured.hooks.length = 0;
  });

  it("captures a registered hook and receives typed transition payloads", () => {
    const seen: string[] = [];
    onTransition((opts) => {
      seen.push(`${opts.taskId}:${opts.action}`);
    });

    expect(captured.hooks).toHaveLength(1);
    const payload: TransitionHookOpts = {
      taskId: "task-1",
      action: "completed",
      habitatId: "h1",
      actorType: "user",
      actorId: "u1",
    };
    captured.hooks[0](payload);
    expect(seen).toEqual(["task-1:completed"]);
  });
});
```

This compiles under the repo's TypeScript settings (`strict: true`; root `tsconfig.json` does not enable `noUncheckedIndexedAccess` — still guard or assert length before indexing if your package tsconfig changes). In your real service test, omit the manual `onTransition(...)` call inside `it` and instead import the service module so its own registration runs at import time and pushes its handler into `captured.hooks`; invoke `captured.hooks[0](payload)` (or guard with `const hook = captured.hooks[0]; expect(hook).toBeDefined()`). Partial module mocks that omit runtime exports imported by other modules in the graph throw at import time (`workflowService.test.ts` also mocks `db/index.js` and `repositories/workflow.js` partially — extend mock factories rather than narrowing them). Import `type { onTransition }` (`import type` of a value binding is legal TypeScript and `typeof` query on it produces the function type without runtime import).

**Gate types and exact `TaskAction` strings:** `TaskAction` is the string union exported from `packages/api/src/services/tasks/transition-emitter.ts` (includes `"claimed"`, `"started"`, `"submitted"`, `"approved"`, `"rejected"`, `"completed"`, `"released"`, `"failed"`, `"created"`, `"updated"`, `"deleted"`, `"delegated"`, etc. — `EVENT_ACTION_FOR` in that same file maps each `TaskAction` to its event action). For workflow gates: `on_complete` fires on `"completed"` transition, `on_approve` on `"approved"`, `on_fail` on `"failed"`/`"rejected"`/`"released"` (all three pinned by `fires on_fail gate on 'failed'/'rejected'/'released'` cases in `workflowServiceRecovery.test.ts` — `"completed"` is the task completion action string, not `"complete"` or `"done"`), `on_signal` on pulse creation with matching `signalType`/`matchConfig` (captured via `onPulseCreated` in `workflowService.test.ts`), and `on_manual` via `manualUnblockGate()`. Join modes are `"all_of"`, `"any_of"`, `"n_of"` (with `config.n` quorum, default `1`).

Check file setup before assuming a suite is DB-free from its name: `packages/api/src/test/workflowGateEvaluator.test.ts` **does** call `initTestDb()`, and `workflowService.test.ts` mocks `../db/index.js` and partial repository methods — copy `evaluateJoin` above for pure join thresholds and `workflowServiceRecovery.test.ts` below for real DB/handler integration rather than assuming a file's name tells you whether it uses a database.

### Recovery Lifecycle Integration Tests (v0.20)

**When to use:** Testing end-to-end recovery spawning, redemption and depth cap enforcement across services and database transactions.

**How:** Use real SQL.js storage (`initTestDb` + `closeDb`), re-initialize the workflow service hooks per test (`initWorkflowService()` in `beforeEach` after `initTestDb()`, as `packages/api/src/test/workflowServiceRecovery.test.ts` does — not once per process), attach a workflow with `attachWorkflow(missionId, habitatId, definition, {}, createdBy)` and fire real transitions with `emitTransition(taskId, action, habitatId, payload)` from `../services/tasks/transition-emitter.js`. If your flow reaches dispatch worker passes, also call `registerCreationDispatchAdapters()` (from `../services/taskCreationDispatchAdapters.js`) before `runDispatchWorkerPass()` (from `../services/creationDispatchWorker.js`) — both imports are verified in `workflowServiceRecovery.test.ts`.

The test below is condensed from `packages/api/src/test/workflowServiceRecovery.test.ts` (`spawns a recovery task with variables substituted and agentSelector applied` plus its `sampleHandler` / `setupHabitat` / `setupMission` helpers inlined and imports included — verify import depth for your file's location):

```typescript
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getDb, initTestDb, closeDb } from "../db/index.js";
import { tasks, taskWorkflowGates } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as agentRepo from "../repositories/agent.js";
import * as taskCrudRepo from "../repositories/taskCrud.js";
import {
  attachWorkflow,
  initWorkflowService,
  MAX_RECOVERY_DEPTH,
} from "../services/workflowService.js";
import { emitTransition, type TaskAction } from "../services/tasks/transition-emitter.js";
import type { WorkflowFailureHandlerConfig, WorkflowTemplateDefinition } from "../models/index.js";

describe("recovery spawning integration", () => {
  beforeEach(async () => {
    await initTestDb();
    initWorkflowService();
  });

  afterEach(() => {
    closeDb();
  });

  it("spawns a templated recovery task linked to the upstream gate at depth + 1", () => {
    const habitat = habitatRepo.createHabitat({ name: "Test Habitat" });
    const col = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: col.id,
      title: "Test Mission",
      createdBy: "human-1",
    });
    const failingAgent = agentRepo.createAgent({ name: "alice-bot", type: "claude-code", domain: "general" }).agent;
    const failedTask = taskCrudRepo.createTask({ missionId: mission.id, title: "Original Task", createdBy: "test" });
    getDb().update(tasks).set({ assignedAgentId: failingAgent.id }).where(eq(tasks.id, failedTask.id)).run();
    const downstream = taskCrudRepo.createTask({ missionId: mission.id, title: "Downstream", createdBy: "test" });

    const failureHandler: WorkflowFailureHandlerConfig = {
      recoveryTaskTemplate: {
        title: "Recover: {{failedTaskTitle}}",
        description:
          "Investigate failure of {{failedTaskId}} by {{failedAgentName}}. Reason: {{failureReason}}",
      },
      agentSelector: { requiredCapabilities: ["debugging"], requiredDomain: "backend" },
    };
    const definition: WorkflowTemplateDefinition = {
      gates: [{ upstreamTaskKey: failedTask.id, downstreamTaskKey: downstream.id, gateType: "on_fail" }],
      failureHandler,
    };
    attachWorkflow(mission.id, habitat.id, definition, {}, "test-author");

    emitTransition(failedTask.id, "failed" as TaskAction, habitat.id, {
      actorType: "system",
      actorId: "test-harness",
      reason: "tests exploded",
      metadata: { reason: "tests exploded" },
    });

    const recoveryTasks = getDb().select().from(tasks).where(eq(tasks.title, "Recover: Original Task")).all();
    expect(recoveryTasks).toHaveLength(1);
    const recovery = recoveryTasks[0];
    expect(recovery.description).toContain(failedTask.id);
    expect(recovery.description).toContain("alice-bot");
    expect(recovery.description).toContain("tests exploded");
    expect(recovery.requiredCapabilities).toEqual(["debugging"]);
    expect(recovery.requiredDomain).toBe("backend");
    expect(recovery.createdBy).toBe("workflow-recovery");

    const gates = getDb()
      .select()
      .from(taskWorkflowGates)
      .where(eq(taskWorkflowGates.upstreamTaskId, failedTask.id))
      .all();
    expect(gates[0].satisfied).toBe(true);
    expect(gates[0].recoveryTaskId).toBe(recovery.id);
    expect(gates[0].recoveryDepth).toBeLessThan(MAX_RECOVERY_DEPTH);
  });
});
```

For depth-cap, redemption and notification cases, read `workflowServiceRecovery.test.ts` and `workflowServiceRedemption.test.ts` directly rather than extrapolating from this one case (`MAX_RECOVERY_DEPTH` cap asserts **no** new recovery task is spawned once depth reaches the cap). Do not adapt a non-DB mock harness for recovery logic that depends on transactions, foreign keys and real hook registration. `initTestDb()` defaults to `PRAGMA foreign_keys = ON` on both cold and restore paths (opt out with `{ foreignKeys: false }` only for synthetic fixtures lacking parent rows); keep asserting rows/cascades through queries as `workflowServiceRecovery.test.ts` does.

Used by: [`packages/api/src/test/workflowServiceRecovery.test.ts`](../packages/api/src/test/workflowServiceRecovery.test.ts), [`packages/api/src/test/workflowServiceRedemption.test.ts`](../packages/api/src/test/workflowServiceRedemption.test.ts), [`packages/api/src/test/workflowAuditNotifications.test.ts`](../packages/api/src/test/workflowAuditNotifications.test.ts) — all three combine `initTestDb`, `initWorkflowService` and `emitTransition` in one file (verified by import/source check).

### Self-Reporting Flow Tests (v0.20)

**When to use:** Testing the experience-signal path across two packages: MCP tool handler stamping metadata (`packages/mcp`) and API skill ingestion / category classification (`packages/api`).

**How:** Split cleanly across package boundaries instead of crossing package imports in one test file:

- In `@orcy/mcp` (`packages/mcp/src/__tests__/tools/pulse-experience.test.ts` pattern — verified imports `pulsePost` from `../../tools/pulse.js` and `createMockClient` from `../__fixtures__/mock-client.js`): call `pulsePost(client, { missionId: "m-1", taskId: "t-1", signalType: "experience", experience: "stuck", subject: "…" })` and assert `client.postPulse` received `signalType: "experience"` with `metadata` matching `{ implicit: true, experience: "stuck", timing: "mid_task" }` (`toMatchObject`). Pass `missionId` — `pulsePost` validates scope (`missionId` required in the verified call shape).
- In `@orcy/api` (`packages/api/src/test/habitatSkillExperience.test.ts` pattern): test pure mapping with `classifyExperienceToCategory(category)` from `../services/habitatSkillService.js` (exported pure function — no DB needed for classification assertions), or test DB persistence via `ingestExperienceSignal` on `initTestDb()` (which requires seeding a real Habitat and rows first — `habitatSkillExperience.test.ts` uses `setupHabitat()`).

```typescript
import { describe, expect, it } from "vitest";
import { classifyExperienceToCategory } from "../services/habitatSkillService.js";

describe("classifyExperienceToCategory", () => {
  it.each([
    ["stuck", "pitfall"],
    ["confused", "pitfall"],
    ["backtrack", "pitfall"],
    ["surprised", "domain_knowledge"],
    ["ambiguous", "domain_knowledge"],
    ["sidetracked", "anti_patterns"],
    ["smooth", "pattern"],
  ] as const)("maps %s to %s", (category, expected) => {
    expect(classifyExperienceToCategory(category)).toBe(expected);
  });
});
```

Category mapping above is copied from the `expectedMapping` assertion in `packages/api/src/test/habitatSkillExperience.test.ts` (`sidetracked → anti_patterns` is the non-obvious one). Verify `classifyExperienceToCategory`'s input parameter type (`ExperienceCategory`) accepts the `as const` string literals in your file — they match the keys of `expectedMapping` (`Record<ExperienceCategory, string>`).

Used by: [`packages/mcp/src/__tests__/tools/pulse-experience.test.ts`](../packages/mcp/src/__tests__/tools/pulse-experience.test.ts) (MCP side) and [`packages/api/src/test/habitatSkillExperience.test.ts`](../packages/api/src/test/habitatSkillExperience.test.ts) (API side).

### Performance Benchmark Tests (v0.20)

**When to use:** Explicit local measurement of workflow-gate overhead on claim and failure-bundle paths — not as a default PR merge assertion.

**How:** `packages/api/src/test/perfWorkflow.test.ts` times operations with `performance.now()` deltas over controlled gate/task populations. It is excluded from default `pnpm --filter @orcy/api test` via `--exclude` because absolute latency assertions flake under parallel CPU contention. Run it explicitly and serially:

```bash
corepack pnpm --filter @orcy/api run test:perf
```

See [Separate performance and opt-in workloads](#separate-performance-and-opt-in-workloads) for `test:notification-query-work` (SQL VM-work growth — preferred model over wall-clock) and `test:staged-overlap` (two-process migration overlap, not latency). Do not hand-copy historical millisecond results from old runs into new claims; benchmark on your own base/head pair under the same method and environment.

---

## Test Configuration

### Vitest Configuration

Use each package's `test` script so its filters and build `globalSetup` apply. Keep Vitest on one version across the workspace: every package declares `vitest` `^5.1.2` and the lockfile resolves `5.1.2` (`pnpm-lock.yaml`). `pnpm-lock.yaml` can carry more than one `vitest@5.1.2(...)` peer-snapshot key (for example due to differing `jiti` or `@types/node` peer contexts across packages); that is lockfile resolution detail, not a served-behavior regression, and package.json does not force a single override for it. The workspace declares no coverage script (`packages/api` and `packages/ui` `package.json` have no `test:coverage` script); `@vitest/coverage-v8` may appear in `pnpm-lock.yaml` only because pnpm retains an optional peer.

- **`-t` / `--testNamePattern`:** Vitest 5 matches against the full name joined with `" > "`; interpolated `$field` values in titles do not carry surrounding quotes. Pass a package-relative file path before `-t` so you only run that suite.
- **Location filter:** `src/test/scheduledTaskHistoryUpgrade.test.ts:260` selects by single-line location (`:260` is the `it("upgrades actual legacy history without rewriting evidence and reopens idempotently", ...)` declaration line — verified on current `main`; if lines shift after your edit, check line number with a text search or use `-t`). Ranges like `:260-270` are rejected by Vitest 5.
- **Sequential execution vs parallelism:**
  - Tests inside a file run sequentially by default (`concurrent` option defaults `false`); `it.concurrent` opts into concurrent tests. `{ concurrent: false }` is unnecessary noise unless overriding a suite-level `describe.concurrent` default.
  - Files run in parallel by default (`fileParallelism` defaults `true` unless a package config sets `fileParallelism: false`, as CLI, daemon and installer do). To serialize files from CLI pass `--no-file-parallelism` (Vitest's own option description for `fileParallelism` explicitly documents `--no-file-parallelism`; its config alias `--fileParallelism=false` also works and is what `test:perf` and `test:extraction-concurrency` scripts use) and/or `--maxWorkers=1`. Serializing files does **not** disable `isolate: true` module-registry isolation per file.
- **Mocks & globals defaults (Vitest 5.1.2 `configDefaults`):**
  - `clearMocks: true` — mock call history is cleared automatically before each test (unlike Vitest 4 defaults where people assumed otherwise — here it is `true`).
  - `restoreMocks: false`, `mockReset: false` — `vi.spyOn` wrappers and `mockImplementation`/`mockResolvedValue` overrides are **not** restored or reset automatically between tests. Call `vi.restoreAllMocks()` in `afterEach` when using `vi.spyOn`, or explicitly reset custom mock state. Do not call `vi.resetAllMocks()` casually on module mock functions you configured in `beforeEach` if `beforeEach` order or later tests rely on implementations — reset deliberately per test.
  - `unstubEnvs: false`, `unstubGlobals: false` — `vi.stubEnv` and `vi.stubGlobal` persist unless you call `vi.unstubAllEnvs()` / `vi.unstubAllGlobals()` (or restore manually).
  - `isolate: true` and `pool: "forks"` — child process per file by default, fresh module registry and fresh `process.env` object per file (so cross-file `process.env` mutations don't leak by default; mutations within one file leak across its `it` blocks).
- **In jsdom tests (`@orcy/ui`):** import `@testing-library/jest-dom/vitest` for DOM matchers (no global `setupFiles` does it for you), call `cleanup()` in `afterEach`, use `vi.stubGlobal` for getter-only globals such as `localStorage` and call `vi.unstubAllGlobals()` in `afterEach`. Use `// @vitest-environment node` on line 1 for pure logic files to skip jsdom entirely.

**API package (`packages/api`):**

- **Parallelism:** `fileParallelism` defaults to `true` and `pool`/`isolate` use Vitest defaults (`forks`, isolated). Vitest runs each file with a fresh module registry so each file's `initTestDb()` `_snapshot` cache is independent. CI runs API shards with `--maxWorkers=4`. Do not disable file parallelism for the whole package to "fix" DB test interference — fix shared-path/ambient-DB leaks with per-test/per-file temp dirs (`mkdtempSync`) and owned cleanup instead.
- **Files excluded from default API `test` (four `--exclude` flags in `packages/api/package.json`):**
  - `src/test/perfWorkflow.test.ts` → `corepack pnpm --filter @orcy/api run test:perf` (`--fileParallelism=false`)
  - `src/test/stagedEnforcementOverlap.test.ts` → `corepack pnpm --filter @orcy/api run test:staged-overlap` (local opt-in, not in CI)
  - `src/test/perfNotificationDeliveryQuery.test.ts` → `corepack pnpm --filter @orcy/api run test:notification-query-work` (`--maxWorkers=1 --no-file-parallelism`, needs `cc` + SQLite headers; local opt-in, not in CI)
  - `src/test/extractionRerunConcurrency.test.ts` → `corepack pnpm --filter @orcy/api run test:extraction-concurrency` (`--fileParallelism=false`; **runs in CI** in `workspace-part (extraction concurrency)`)
- **Why no `setupFiles` in `packages/api/vitest.config.ts`:** test-DB lifecycle lives in `initTestDb()` / explicit hooks in each test file rather than an automatic per-file setup script that would open databases for pure unit tests. Note `globalSetup` (two entries, run **once per Vitest invocation** before workers spawn, to coordinate builds/artifacts) is different from `setupFiles` (which would run **per test file** inside workers) — `packages/api` uses the former and not the latter.

### Playwright Configuration

See [Playwright configs and selectors](#playwright-configs-and-selectors) for the complete config inventory, exact selected spec files and CI reach. Summary of `packages/ui/playwright.config.ts` (the file at `packages/ui/playwright.config.ts`, used when `-c` is omitted):

- `testDir: "./e2e"` with Playwright default `testMatch` (`**/*.@(spec|test).?(c|m)[jt]s?(x)`), and `testIgnore` excluding seeded, runtime-matrix, signals/sprint/workflow-controls, audit-export and safety-test paths (`mobile-column-scroll.spec.ts` is **not** ignored).
- Single project `chromium` using `channel: "chrome"` (system Google Chrome, not bundled Chromium binary alone).
- `fullyParallel: false`, `workers: 1` (sequential), `forbidOnly: !!process.env.CI`, `retries: 0`, `trace: "on-first-retry"`, `reporter: "list"`, `baseURL: http://localhost:5173`.
- Two `webServer` entries with `reuseExistingServer: true` and `timeout: 30_000` — API `dist/index.js` on `PORT` (default `3000`, must not be `5173`) with `DB_PATH` `<repo>/.e2e-db/orcy.db`, and `vite preview --port 5173` on `http://localhost:5173/app/`.
- **Not run by any CI workflow.** Only `playwright.habitat-controls.config.ts` is invoked by CI (leg `habitat controls`).

---

## Continuous Integration

### Live CI workflows and required checks

The repository has two workflow files on `main`, triggered on `pull_request` targeting `main` and `push` to `main`, with `permissions: contents: read`. `.github/workflows/` is the authoritative configuration (linked files: [`lint-and-tests.yml`](../.github/workflows/lint-and-tests.yml) and [`production-migration.yml`](../.github/workflows/production-migration.yml)). Run or link to those tracked workflow definitions rather than adding a duplicate "all-in-one" CI workflow file.

Shared setup facts across jobs (from the live YAML):

- `actions/checkout@v7` and `actions/setup-node@v7` (no `cache: pnpm` — explicit Corepack pin is preferred over setup-node's pnpm store cache).
- Corepack activation derives the version from root `packageManager` (`corepack enable` then `corepack prepare "$(node -p "require('./package.json').packageManager")" --activate`); jobs on Node versions that may not bundle Corepack first run `command -v corepack >/dev/null 2>&1 || npm install -g corepack@0.34.2`. That is the only place workflows use `npm` — every package operation goes through the pinned `pnpm`.
- Dependency install is `pnpm install --frozen-lockfile`; DB-touching test jobs run `pnpm --filter @orcy/api rebuild better-sqlite3` and a `SELECT 1` load smoke before building and running tests.
- Concurrency: both workflows declare the same `concurrency` block, and each group starts with the workflow name, so the two never share one. Pull-request runs share one concurrency group per PR ref with `cancel-in-progress: true` (a newer push cancels superseded PR runs); `push` runs on `main` use `github.run_id` in the group with `cancel-in-progress: false` so queued/in-flight `main` verification runs are never replaced by later pushes.

#### `lint-and-tests.yml` (`name: lint-and-tests`)

| Job id (`name` / check run title) | Matrix / legs | Build & test commands (after common setup) | Check name and required status |
| --- | --- | --- | --- |
| `typecheck` — `Typecheck (all packages)` | Node `'24'` | `pnpm --filter "@orcy/daemon..." build`, then `pnpm -r typecheck` (per-package reach table above applies — `typecheck` skips most non-`src` test files outside API/shared/UI-`src`/installer). | `Typecheck (all packages)` — **required** |
| `lint` — `Lint (oxlint)` | Node `'24'` | `pnpm lint` (`oxlint packages/*/src` only). | `Lint (oxlint)` — **required** |
| `test` — `API shard 1/2 (Node 24)`, `API shard 2/2 (Node 24)` | Matrix includes `{name: "API shard 1/2", node: "24", shard: "1/2"}`, `{name: "API shard 2/2", node: "24", shard: "2/2"}` (`fail-fast: false`) | `pnpm --filter @orcy/api rebuild better-sqlite3` + native smoke; for legs with `matrix.shard`: `pnpm --filter '@orcy/api...' build` then `node scripts/production-migration-files.mjs --exclude-lines` followed by `pnpm --filter @orcy/api test --shard=<shard> --maxWorkers=4 "${migration_excludes[@]}"` (default API `test` excluding its four opt-in/dedicated files plus the seven `test:production-migration` files owned by `production-migration.yml`, sharded by file hash). | `API shard 1/2 (Node 24)` and `API shard 2/2 (Node 24)` — both **required** |
| `test` — `Native compatibility (Node 26)` | Matrix third entry `{name: "Native compatibility", node-version: "26"}` — **no `shard`** | Steps with `if: matrix.shard` (`Build API and workspace dependencies` and `Run API shard`) are **skipped**; this leg only rebuilds `better-sqlite3` and runs the `SELECT 1` native load smoke. (Verified in hosted job `160744070053` steps on base `9d59f770`.) | `Native compatibility (Node 26)` — **required** |
| `workspace-parts` — `workspace-part (…)` | Seven matrix legs (`fail-fast: false`), each Node `'24'`, each runs `Rebuild better-sqlite3` + smoke, `Build what this leg's tests load` (`matrix.build`) then `Run leg tests` (`matrix.test`), then a `Covers …` step that echoes the leg's `covers`, the `<package> <script>` pairs it was told to run | `root scripts`: build `shared`, test `pnpm test:scripts`. `ui`: build `shared`, test `pnpm --filter @orcy/ui test`. `cli`: build `pnpm --filter @orcy/cli... build`, test `pnpm --filter @orcy/cli test`. `installer`: build `shared`, test `pnpm --filter @orcy/installer test`. `mcp daemon shared`: build `shared`, test `pnpm --filter @orcy/mcp --filter @orcy/daemon --filter @orcy/shared test`. `habitat controls`: build `shared`, test `pnpm --filter @orcy/ui test:e2e:habitat-controls`. `extraction concurrency`: build `pnpm --filter @orcy/api... build`, test `pnpm --filter @orcy/api run test:extraction-concurrency`. | Leg check runs are named `workspace-part (<leg name>)` — they are **not** individually named `Workspace tests (Node 24)`. |
| `workspace-tests` — `Workspace tests (Node 24)` | `needs: workspace-parts`, `if: always()` | Checks out, lists the jobs of its own run (`gh api` on `actions/runs/<run id>/jobs`; the job grants itself `permissions.actions: read`), runs `node scripts/workspace-gate.mjs` on that listing, then one `jq` step over `${{ toJSON(needs) }}`. The gate fails unless every suite the workspace owes (root `test:scripts`, each package's `test` except the API's, the Habitat browser control and the serial extraction proof) ran in exactly one leg whose job and `Run leg tests` step both succeeded, each leg named by its `Covers` step. The `jq` step fails unless `has("workspace-parts")` and `all(.[]; .result == "success")` so every one of the seven legs must succeed and a missing aggregate input cannot pass vacuously. | `Workspace tests (Node 24)` — **required** (the single context covering all seven workspace legs) |

#### `production-migration.yml` (`name: production-migration`)

Single job `gate` (`name: Production migration gate (Node ${{ matrix.node-version }})`) with `matrix.node-version: ['24', '26']` plus `include` entries `24.24.0` (`floor: true`) and `26.15.0` (`floor: true`) (`fail-fast: false`):

- Common steps: `Build shared (type dependency)` (`pnpm --filter @orcy/shared build`), `Typecheck API` (`pnpm --filter @orcy/api typecheck`), `Build API (with workspace dependencies)` (`pnpm --filter "@orcy/api..." build`), `Production migration gate` (`pnpm --filter @orcy/api test:production-migration`) and `Package-manager boundary guard` (`pnpm --filter @orcy/installer exec vitest run test/root-package-manager-boundary.test.ts`).
- Floor-only steps (`if: matrix.floor` — run on `24.24.0` and `26.15.0` only): `Verify production dependencies at the Node floor` (extracts `git archive HEAD` to a temp dir, runs `pnpm install --prod --frozen-lockfile --config.engine-strict=true` there, rebuilds `better-sqlite3` and executes a native query) and `Exercise jsdom at the Node floor` (`pnpm --filter @orcy/ui exec vitest run src/components/ui/Dialog.test.tsx`). Floor workspace installs also set `npm_config_engine_strict: true` during install.
- Check names — all four **required**: `Production migration gate (Node 24)`, `Production migration gate (Node 26)`, `Production migration gate (Node 24.24.0)`, `Production migration gate (Node 26.15.0)`.

#### Required status checks vs optional local checks

At the base commit of this guidance, `gh api repos/waterworkshq/orcy/rules/branches/main` (`required_status_checks` rule in `protect main`) lists these required check contexts: `Typecheck (all packages)`, `Lint (oxlint)`, `API shard 1/2 (Node 24)`, `API shard 2/2 (Node 24)`, `Workspace tests (Node 24)`, `Native compatibility (Node 26)` and the four `Production migration gate (...)` contexts above. The `protect main` ruleset is **authoritative** (`CONTRIBUTING.md` "Production-migration safety") — read it rather than hardcoding this list into automation if rules change. Merge into `main` via PR additionally requires one authoritative owner approval and all review threads resolved per `CONTRIBUTING.md`.

Local pre-PR checks matching CI coverage (run on a supported Node 24 release with `corepack pnpm`):

```bash
# From repository root — install deps first on a fresh checkout (corepack pnpm install --frozen-lockfile).
corepack pnpm --filter "@orcy/daemon..." build
corepack pnpm typecheck
corepack pnpm lint

# Focused suites first while iterating, then broader package scripts:
corepack pnpm test:scripts
corepack pnpm --filter @orcy/api test
corepack pnpm --filter @orcy/ui test
corepack pnpm --filter @orcy/cli test
corepack pnpm --filter @orcy/installer test
corepack pnpm --filter @orcy/mcp --filter @orcy/daemon --filter @orcy/shared test
corepack pnpm --filter @orcy/api run test:extraction-concurrency
corepack pnpm --filter @orcy/ui test:e2e:habitat-controls   # needs system Google Chrome

# Mandatory when touching migrations, Drizzle schema, DB boot or production startup:
corepack pnpm --filter @orcy/api test:production-migration

# Optional local browser E2E not run in CI (POSIX only; run-e2e.js builds API itself):
node run-e2e.js
```

Local `hooks/pre-push` (`bash scripts/install-hooks.sh` to install into `.git/hooks/pre-push`) gates **only** direct pushes to `refs/heads/main` from a clean, unhidden `HEAD` checkout matching the pushed commit: it runs `test:production-migration` and `root-package-manager-boundary.test.ts`. Branch pushes to origin are not gated by this hook — GitHub Actions on the PR is their hosted verification. Owners also keep explicit rules in `CONTRIBUTING.md` about when an override is allowed (never for genuine code/test failures, and never as a way to make flaky tests "pass").

Documentation guards that run inside the API shards on every PR and check these contributor docs directly: `packages/api/src/test/documentationValidation.test.ts` (pins `### Testing Service Functions` block shape, `KanbanApiClient` naming and canonical DB paths in `CONTRIBUTING.md`) and `packages/api/src/test/contributorDocsExample.test.ts` (executes the documented service claim flow on `initTestDb`). If you change those sections, run both locally with `corepack pnpm --filter @orcy/api test src/test/documentationValidation.test.ts src/test/contributorDocsExample.test.ts` — do not hand-edit assertions around them to silence a failure without verifying your prose is accurate.

### Reconcile test discovery with CI ownership (local, advisory)

Local static check for new tests that CI would miss or run twice. Run from the repository root on an installed checkout (`yaml` is a root devDependency — `corepack pnpm install --frozen-lockfile` first on a fresh checkout):

```bash
node scripts/test-owners.mjs
node scripts/test-owners.mjs --base origin/main          # merge-base vs working tree
node scripts/test-owners.mjs --base origin/main --head HEAD --json
```

Flags: `--root <dir>`, `--base <ref>` (compare against `git merge-base`), `--head <ref>` (audit a commit instead of the working tree), `--path <repoRel>` (repeatable filter), `--json`.

It never executes target configs, scripts or tests and never boots Vitest/Playwright/DBs. Per file it reports `category` (`ci`, `opt-in`, `unowned`, `unknown`), `discoveredBy`, `selectedBy`, `normalCiOwners`/`ciSelections`, `optInReason` and `overlaps.expected`/`unexpected`. Expected repeats are distinct Node versions of one command, distinct commands on disjoint Node versions (when every leg's Node version is known), and overlaps with the targeted proof steps (`Package-manager boundary guard`, `Exercise jsdom at the Node floor`); duplicate legs, shard `--exclude` drift and other overlapping `exec` commands are unexpected. With `--base` it also reports `selectorChanges` (scripts, config selectors, trigger `on`, job `if`/matrix and test steps), `transitions` (`added`/`modified`/`deleted`/`renamed`/`selector-driven`) and `newFindings` (`lost-ci-owner` and new findings). It reuses `scripts/production-migration-files.mjs` and `scripts/workspace-gate.mjs` (`workspaceGate` is a structural leg check reported alongside `runsOnMainStatus` — `runs`, `does-not-run` or `uncertain` from `lint-and-tests.yml` triggers — without implying execution or synthesizing green for `if: false` or unsupported `if` legs), runs in no workflow and keeps existing checks and narrower harness guards unchanged. Exit `0` even with findings (no `--strict`); exit `1` on bad arguments, option-like refs, or unreadable root/`--head`. Unreachable `merge-base` (shallow or non-git) gives `comparison.status: "unknown"` plus a complete head audit.

Limitations:

- `execution` is always `"not-observed"` and `caseCoverage` `"unknown (not executed)"`: skips and `--passWithNoTests` green exits never imply execution.
- Static ceiling — outside this repo's literal shapes selectors are `unknown` (never guessed clean): literal Vitest `test.include`/`exclude`/`environment` (no `root`/`dir`/`projects`; `!` entries, elements containing commas such as `{a,b}` because array items split on naive commas, and inline strings containing `]` fail closed, while surviving literal strings go to Node `path.matchesGlob` so multiline `[ab]` classes and comma-free `{a}` match natively; multiline arrays with another field on the closing `]` line fail closed; bare `--passWithNoTests` only (`=false` is unmodeled); option values starting with `-` and missing or `!` `--exclude` or other unmodeled runner flags fail closed), Playwright `testDir`/`testMatch`/`testIgnore` literals + single-line `config.testMatch|testIgnore = [...];` (`testDir` assignment, `.push`, missing `;` or multiline fail closed; trailing `//` comment OK), primitive matrix axes + `include` capped at 256 pre-expansion legs (larger matrices and `matrix.exclude` are unknown), job/step `if` in `{absent, matrix.<key>, false}` (jobs with `if: false` are skipped; `if: always()` on non-test jobs is ignored), and `push`/`pull_request` main-trigger reach: literal `branches` lists credit main only with exact `'main'` after fail-closed checks (any `!` negation or `\` escape anywhere returns `unknown` even with `'main'`; literal non-main lists and tag-only pushes are skipped and never credited); unfamiliar filters (branch globs without `'main'`, `+`/`{}` patterns without exact `'main'`, `branches-ignore`, `paths`/`paths-ignore`, `types`) are unknown unless an independent unconditional main trigger exists. Unsupported CI commands/flags and uncertain conditional legs are not counted as confirmed owners or overlaps.
- CI shell and pnpm subset: `\\\n` continuations in workflow steps are joined only to spot test intent — each test-potential segment abstains as `unknown` (non-test build continuations are ignored); `|`/`;`/`<`/`>` operators and `VAR=...`/`env` prefixes fail closed per segment in both CI steps and expanded CI package-script bodies. `node` preload/value flags before `--test` (`--import`, `-r`, `--loader`, `--input-type`, `--env-file`, etc.) are skipped to locate `--test`, while any other pre-`--test` node flag (`--test-shard`, `--test-only`, `--test-name-pattern`, etc.) abstains as `unknown` rather than being stripped (flags after `--test` face the strict parser); a non-flag script path before `--test` is not treated as a node test run. `pnpm --filter` takes exact package names/dirs (including `./dir`) and `!` exclusions (`!./dir` normalized): `...`, globs, mixed valid+invalid filters and negated-only non-recursive selections abstain without crediting partial matches. Recursive (`-r`/`--recursive`) negated-only uncertainty excludes negated packages (and root when `!orcy` excludes it); non-recursive negated-only filters conservatively also keep root `""` uncertain, so a negated package file without confirmed CI owners can become `unknown` (never confirmed clean). General pnpm filter graphs, shell quoting and script-body `\\\n` joining are not implemented.
- Unknowns stay visible: global `unknowns` and `path: null` findings are never stripped by `--path` (also listed under `Selector unknowns` in text output), and with `--path` the `summary` counts are computed from the filtered files. Human output prints an explicit `... N more omitted` line when long lists are capped. Files without a confirmed CI owner become `unknown` (not `opt-in` or `unowned`) when CI ownership is uncertain — files with confirmed CI owners stay `ci`.
- Snapshot confinement: git trees read only `100644`/`100755` blobs via `ls-tree` + bounded `git cat-file --batch` (no `archive`/`export-ignore`/`export-subst` effects), materialized as exclusive non-symlink regular files in a private temp mirror that helpers also read. Symlinks, non-regular files, unreadable directories and selector files >2 MiB or over batch budget are never followed or read: they are reported in `unknowns` (symlink candidates are always `unknown`, and symlinked directories under `.github`/`packages`/`scripts` mark their scope uncertain).

### Advisory CI performance report (local, read-only)

Lightweight, advisory comparison of existing GitHub Actions run metadata and optional Vitest job logs for `main` and `pull_request` heads separately. It implements the #1291 reporting surface for #1248: no new CI jobs, workflows, required gates, schedules, notifications, hosted load, extra suite launches, spending or timing assertions. Findings never gate merges; the command exits `0` on a completed report (even with findings or missing telemetry) and `1` only on bad arguments/inputs or an insufficient baseline build.

Collect a bounded snapshot first (read-only; one jobs page and explicit run IDs; logs are optional and capped at 5 MiB each):

```bash
# Run IDs chosen explicitly by the maintainer; save one directory per snapshot.
gh api repos/waterworkshq/orcy/actions/runs/<runId> > snapshot/run-<runId>.json
gh api "repos/waterworkshq/orcy/actions/runs/<runId>/jobs?per_page=100" > snapshot/jobs-<runId>.json
# Optional, only for the jobs being inspected:
gh run view --repo waterworkshq/orcy --job <jobId> --log > snapshot/logs/job-<jobId>.log

node scripts/ci-performance-report.mjs --input snapshot --baseline baseline.json --format md
node scripts/ci-performance-report.mjs --input snapshot --baseline baseline.json --format json --out report.json
```

- **Reuse existing evidence only.** The script performs no network calls, runs no commands/suites and reads at most 200 runs per input, 100 jobs per run, 32 MiB per JSON file, 5 MiB per log (oversized logs are marked `log_truncated`), 2,000 baseline file rows, 10 slow files by default (`--top-files`), 20 per-file timing findings and 500 missing-telemetry entries. Run metadata and logs can be supplied as a directory (layout above) or a snapshot JSON (`{ schema, required_contexts?, runs: [{ run, jobs, logs? }] }`). Collection cost is bounded by the explicit run list and one `jobs?per_page=100` page per run; a listing with `total_count` above the saved jobs is marked incomplete.
- **Cohorts, samples and noise.** Reports compare only clean, completed, successful, attempt-1 runs with the full expected job set and matching workflow topology, separately for `main` (`push`) and `pull_request`. The default baseline minimum is 5 clean runs per cohort/workflow and 3 logged runs for suite/file medians (`--write-baseline` refuses a smaller cohort); the current window defaults to the latest 5 clean runs (`--current-window`). A timing delta is flagged only when it exceeds the absolute floor, 15% of baseline median and 1.5× the baseline MAD-derived noise (`config.noise` in the report). Coverage counts are exact: any case/skip delta is reported as `coverage_change`, suppresses service attribution for the affected suite/job, and is never treated as a speedup or slowdown.
- **Queue vs service vs coverage vs incomplete.** Jobs report queue, exec, setup and test seconds; suites report Vitest duration, case/skip counts and slow files; runs report elapsed required/full, critical-path job, max queue and runner seconds. Timing findings carry an attribution (`queue`, `service`, `coverage`) and component, plus an owner-response line. Cancelled, failed and rerun runs are listed separately and excluded from cohorts; failed runs also expose first actionable failure marker vs first required failure completion from logs/metadata. Missing jobs/logs/summaries, truncated logs and insufficient baseline suite samples stay visible as telemetry gaps — missing execution is never counted as zero or a speedup.
- **Baseline refresh and redaction.** The report never rewrites a baseline; refresh is explicit only via `--write-baseline <path>` (record the source run IDs in the report/receipt and review regressions before accepting a refresh). Raw logs, branch names, URLs, runner names, emails/tokens and non-test paths are never emitted; only validated repo-relative test paths, job names, ids/SHAs and aggregates are kept. Retain the baseline JSON and redacted report only, not raw log downloads, and keep evidence outside repository commits.
- **Test discovery cost disclosure.** `scripts/ci-performance-report.test.mjs` satisfies `scripts/*.test.mjs`, so the existing `pnpm test:scripts` (`node --test scripts/*.test.mjs`) already runs it in `workspace-part (root scripts)` under required `Workspace tests (Node 24)` — no new CI job/workflow, but its local smoke cost is ~81 ms / 12 in-process tests / ~34 MiB peak on the maintainer host (no subprocesses or wall-clock assertions). Removing or relocating the test is the only way to exclude it from that auto-discovery; the report script itself remains inert unless invoked.
- **Opt-out and rollback.** Nothing runs automatically: opt out by not invoking the script. Rollback is `git revert` of the commit adding `scripts/ci-performance-report.mjs`, `scripts/ci-performance-report.test.mjs` and this section; no workflow/ruleset state is touched. Evidence and replay scenarios for #1291 are recorded outside the worktree in the round evidence directory, with the reproducible report supplied to #1248.
