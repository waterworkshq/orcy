/**
 * F1 — ESM-safe compiled API startup smoke test.
 *
 * Proves the compiled API binary (`dist/index.js`) launched by `node` — matching
 * the installer shim (`exec node "${ORCY_HOME}/node_modules/@orcy/api/dist/index.js" "$@"`)
 * and the systemd unit — starts cleanly on a supported Node runtime without
 * `ERR_AMBIGUOUS_MODULE_SYNTAX` or `ReferenceError: __dirname is not defined`.
 *
 * Two subprocess modes are exercised:
 *  1. **Workspace branch** — launches from inside the repo so `getWorkspaceRoot()`
 *     finds `pnpm-workspace.yaml` and `initDb()` uses the workspace drizzle folder.
 *  2. **Installed-package fallback** — launches from a disposable copied package
 *     outside any pnpm workspace, forcing `initDb()` to resolve
 *     `productionMigrationFolder` (the branch that used CommonJS `__dirname`).
 *
 * Uses a prepared current-schema database (all migration SQL files applied +
 * `__drizzle_migrations` pre-populated) to isolate module/path correctness from
 * the journal-baseline repair owned by F2.
 */
import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { useCompiledApi } from "./compiledApiFixture.js";
import { createInstalledApiLayout } from "./compiledApiLayout.js";
import { join, resolve, dirname } from "node:path";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import net from "node:net";
import http from "node:http";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import jwt from "jsonwebtoken";
import { writeSqliteFixture } from "./helpers/writeSqliteFixture.js";
import {
  ADDITIVE_WATERMARK_TAG,
  ENFORCEMENT_MIGRATION_TAG,
  TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE,
} from "../db/stagedMigrations.js";
import {
  ADDITIVE_SCHEMA_VERSION,
  PREFLIGHT_VERSION,
  computeAnomalyQueryDigest,
} from "../services/findingTriagePreflight.js";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..", "..");
const compiledApi = useCompiledApi();
const DRIZZLE_DIR = join(PACKAGE_ROOT, "drizzle");

const STRONG_JWT = "f1-smoke-test-only-jwt-secret-0123456789abcdef0123456789abcdef";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getFreePort(): Promise<number> {
  return new Promise((resolveFn, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolveFn(port));
      } else {
        srv.close();
        reject(new Error("Could not determine free port"));
      }
    });
    srv.on("error", reject);
  });
}

/**
 * Execute migration SQL on a better-sqlite3 connection, suppressing the same
 * benign error class as the test helper `runMigrationSql` in `db/sqlJsTestSchema.ts`
 * (0000_schema.sql consolidates tables/columns that later migrations also touch).
 */
function applyMigrationSql(db: Database.Database, sqlText: string): void {
  const statements = sqlText
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    try {
      db.exec(stmt);
    } catch (err) {
      const msg = String((err as Error)?.message ?? err ?? "");
      if (
        !msg.includes("already exists") &&
        !msg.includes("no such table") &&
        !msg.includes("no such column") &&
        !msg.includes("no such index") &&
        !msg.includes("duplicate column name")
      ) {
        throw err;
      }
    }
  }
}

/**
 * Create a database with the FULL current schema by applying every migration
 * SQL file, then seed `__drizzle_migrations` with the journal-listed hashes so
 * the Drizzle `migrate()` is a no-op when the compiled binary boots. This
 * isolates F1's module/path correctness from the journal-baseline gap (N2)
 * owned by F2.
 */
function prepareCurrentSchemaDatabase(db: Database.Database): void {
  db.pragma("foreign_keys = ON");

  const schemaFile = join(DRIZZLE_DIR, "0000_schema.sql");
  if (existsSync(schemaFile)) {
    applyMigrationSql(db, readFileSync(schemaFile, "utf-8"));
  }
  const incremental = readdirSync(DRIZZLE_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f !== "0000_schema.sql")
    .toSorted();
  for (const file of incremental) {
    if (file === `${ENFORCEMENT_MIGRATION_TAG}.sql`) {
      // The enforcement migration's CHECK guard aborts without a clean
      // preflight attestation — mirror what the staged production runner
      // writes between the additive watermark and the enforcement stage:
      // schema version + preflight version + the pinned anomaly-query
      // contract digest (the guard verifies all of them).
      db.prepare(
        `INSERT OR REPLACE INTO migration_preflight_attestations
           (enforcement_migration_id, schema_version, preflight_version,
            anomaly_query_digest, clean, attested_at)
         VALUES (?, ?, ?, ?, 1, datetime('now'))`,
      ).run(
        ENFORCEMENT_MIGRATION_TAG,
        ADDITIVE_SCHEMA_VERSION,
        PREFLIGHT_VERSION,
        computeAnomalyQueryDigest(),
      );
    }
    applyMigrationSql(db, readFileSync(join(DRIZZLE_DIR, file), "utf-8"));
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL,
      created_at NUMERIC
    )
  `);
  const journalPath = join(DRIZZLE_DIR, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf-8"));
  const insertHash = db.prepare(
    "INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
  );
  for (const entry of journal.entries) {
    const sqlPath = join(DRIZZLE_DIR, `${entry.tag}.sql`);
    if (existsSync(sqlPath)) {
      const content = readFileSync(sqlPath, "utf-8");
      const hash = createHash("sha256").update(content).digest("hex");
      insertHash.run(hash, entry.when);
    }
  }
}

/**
 * F6 — Prepare a GENUINE legacy-ledger database: the consolidated `0000_schema`
 * baseline applied directly (so every baseline table already exists), a real
 * `__migrations` legacy ledger with a sentinel row, sentinel user data in a
 * real schema table + a dedicated sentinel table, and NO `__drizzle_migrations`.
 *
 * This is the exact state of a legitimate old database that must upgrade
 * through the compiled installed-package startup path. Without the F6 bridge,
 * `migrate()` sees an empty Drizzle ledger, treats the latest applied
 * migration as "none", and re-runs the non-idempotent `0000_schema.sql`
 * (`CREATE TABLE` — no `IF NOT EXISTS`), failing on the first duplicate table.
 */
function prepareLegacyLedgerDatabase(db: Database.Database): void {
  db.pragma("foreign_keys = ON");

  // Consolidated baseline only — every table in 0000_schema now exists.
  applyMigrationSql(db, readFileSync(join(DRIZZLE_DIR, "0000_schema.sql"), "utf-8"));

  // Legacy pre-Drizzle ledger with a sentinel row.
  db.exec(`
    CREATE TABLE __migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
  db.prepare("INSERT INTO __migrations (name, applied_at) VALUES (?, ?)").run(
    "legacy_baseline",
    "2025-01-01T00:00:00.000Z",
  );

  // Sentinel user data in a real 0000-schema table untouched by 0001–0053.
  db.prepare("INSERT INTO organizations (id, name, slug) VALUES (?, ?, ?)").run(
    "f6-sentinel-org",
    "F6 Sentinel Org",
    "f6-sentinel",
  );

  // Dedicated sentinel table — arbitrary user data that must survive the upgrade.
  db.exec(`
    CREATE TABLE __f6_sentinel (
      id INTEGER PRIMARY KEY,
      payload TEXT NOT NULL
    )
  `);
  db.prepare("INSERT INTO __f6_sentinel (id, payload) VALUES (?, ?)").run(
    1,
    "f6-preserved-payload",
  );

  // Deliberately do NOT create __drizzle_migrations — this is the legacy state.
  const hasDrizzle = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
    .get();
  expect(hasDrizzle).toBeUndefined();
}

/**
 * Launch a compiled API entrypoint with `node`, poll `/health` until ready,
 * optionally run caller probes against the live base URL, then SIGTERM and
 * assert exit code 0, reporting the observed {code, signal, timedOut} receipt
 * plus captured stdout/stderr on failure. Cleanup on every path awaits both
 * the observed exit and close (bounded, explicit failure on timeout). The
 * caller owns temp-file cleanup. Resolves with the captured stdout/stderr so
 * callers can assert on what the process logged. A probe receives the base URL
 * and a reader for the output captured so far.
 */
async function launchAndWaitForHealth(
  entrypoint: string,
  env: NodeJS.ProcessEnv,
  probes?: (baseUrl: string, output: () => string) => Promise<void>,
): Promise<{ stdout: string; stderr: string }> {
  const port = parseInt(env.PORT!, 10);
  const child = spawn(process.execPath, [entrypoint], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString();
  });

  // ONE spawn-time exit observation and ONE close observation, registered
  // immediately after spawn — before any kill — and reused everywhere below
  // (readiness premature-exit check, shutdown receipt, finally cleanup). No
  // overlapping per-stage listeners: every waiter resolves from this single
  // registration.
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: string | null = null;
  const exitObserved = new Promise<[number | null, string | null]>((resolveExit) => {
    child.on("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      resolveExit([code, signal]);
    });
  });
  const closeObserved = new Promise<void>((resolveClose) => {
    child.on("close", () => resolveClose());
  });

  // primaryError/hasError capture the FIRST failure directly (falsy-safe):
  // the body catch records without throwing, the finally cleanup runs on
  // every path and never throws over a recorded primary, and the single
  // rethrow happens only after finally completes.
  let primaryError: unknown;
  let hasError = false;
  try {
    const HEALTH_TIMEOUT = 30_000;
    const deadline = Date.now() + HEALTH_TIMEOUT;
    let ready = false;

    while (Date.now() < deadline) {
      if (exited) {
        throw new Error(
          `Compiled API exited prematurely (code=${exitCode}, signal=${exitSignal}) ` +
            `before reaching readiness.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        );
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          const body = (await res.json()) as { status?: string };
          if (body.status === "ok") {
            ready = true;
            break;
          }
        }
      } catch {
        // Server not ready yet — keep polling.
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    if (!ready) {
      throw new Error(
        `Compiled API did not reach the /health readiness point within ` +
          `${HEALTH_TIMEOUT}ms.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }

    if (probes) {
      await probes(`http://127.0.0.1:${port}`, () => stdout + stderr);
    }

    // Shutdown receipt, from the single spawn-time exit observation. The
    // graceful wait is a bounded race: if the 10 s grace expires, timedOut is
    // marked, SIGKILL escalates, and the race resolves — never an unbounded
    // hang — with the real exit event still winning the race when it fires.
    const shutdown = await new Promise<{
      code: number | null;
      signal: string | null;
      timedOut: boolean;
    }>((resolveExit) => {
      const grace = setTimeout(() => {
        child.kill("SIGKILL");
        resolveExit({ code: null, signal: null, timedOut: true });
      }, 10_000);
      exitObserved.then(([code, signal]) => {
        clearTimeout(grace);
        resolveExit({ code, signal, timedOut: false });
      });
      child.kill("SIGTERM");
    });

    expect(
      shutdown.code,
      `clean SIGTERM shutdown required (pid=${child.pid} port=${port}); ` +
        `receipt: ${JSON.stringify(shutdown)}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    ).toBe(0);
  } catch (bodyFailure) {
    // Record — don't swallow — the primary body/probe/assertion failure.
    hasError = true;
    primaryError = bodyFailure;
  } finally {
    // Cleanup on EVERY path: force if not yet exited, then await BOTH the
    // observed exit and close (single spawn-time promises, bounded by the
    // 5 s ceiling, with the cutoff timer cleared on either outcome). A
    // cutoff is an explicit cleanup failure, never a silent success, and
    // never replaces the recorded primary failure.
    let cutoff: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!exited) {
        child.kill("SIGKILL");
      }
      const CUTOFF_MS = 5_000;
      const both = await Promise.race([
        Promise.all([exitObserved, closeObserved]).then(() => "observed" as const),
        new Promise<"cutoff">((resolveCutoff) => {
          cutoff = setTimeout(() => resolveCutoff("cutoff"), CUTOFF_MS);
        }),
      ]);
      if (both === "cutoff") {
        const cutoffFailure = new Error(
          `cleanup failed: exit/close not both observed within ${CUTOFF_MS}ms ` +
            `(pid=${child.pid} exited=${exited})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        );
        if (!hasError) {
          hasError = true;
          primaryError = cutoffFailure;
        } else {
          console.error("cleanup failure (primary failure preserved):", cutoffFailure);
        }
      }
    } catch (cleanupFailure) {
      if (!hasError) {
        hasError = true;
        primaryError = cleanupFailure;
      } else {
        // Primary failure wins; the cleanup diagnostic is reported, not
        // thrown over it.
        console.error("cleanup failure (primary failure preserved):", cleanupFailure);
      }
    } finally {
      clearTimeout(cutoff);
    }
  }
  if (hasError) throw primaryError;
  return { stdout, stderr };
}

/**
 * Walk upward from `start` and assert no ancestor contains
 * `pnpm-workspace.yaml` — proving the workspace migration branch cannot fire.
 */
function assertNoWorkspaceAncestor(start: string): void {
  let dir = start;
  while (true) {
    expect(
      existsSync(join(dir, "pnpm-workspace.yaml")),
      `Unexpected pnpm-workspace.yaml at ${dir}`,
    ).toBe(false);
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("F1 — ESM-safe compiled API startup", () => {
  describe("compiled build output", () => {
    it("emits no CommonJS __dirname reference in the compiled db module", () => {
      const compiled = readFileSync(join(compiledApi.distDir, "db", "index.js"), "utf-8");
      expect(compiled).not.toContain("__dirname");
    });

    it("has the drizzle baseline beside the compiled dist directory", () => {
      const resolved = resolve(compiledApi.distDir, "..", "drizzle");
      expect(existsSync(resolved)).toBe(true);
      expect(existsSync(join(resolved, "0000_schema.sql"))).toBe(true);
    });
  });

  describe("workspace migration branch", () => {
    it("launches from the repo dist/ and reaches /health via the workspace drizzle folder", async () => {
      const tempDir = join(tmpdir(), `orcy-f1-ws-${process.pid}-${Date.now()}`);
      mkdirSync(tempDir, { recursive: true });

      try {
        const dbPath = join(tempDir, "smoke.db");
        const port = await getFreePort();
        writeSqliteFixture(dbPath, prepareCurrentSchemaDatabase);

        await launchAndWaitForHealth(compiledApi.entrypoint, {
          ...process.env,
          NODE_ENV: "production",
          DB_PATH: dbPath,
          PORT: String(port),
          HOST: "127.0.0.1",
          JWT_SECRET: STRONG_JWT,
          ORCY_REGISTRATION_TOKEN: "f1-smoke-test-only-token",
          HOME: tempDir,
          LOG_LEVEL: "error",
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  // The default logger sends every line through pino-pretty outside production
  // (`productionLogger` in src/httpApp.ts). No other case starts the compiled API
  // that way, so this pins the transport: a logger whose transport cannot start
  // prints no such line.
  describe("development logger", () => {
    it("prints the application's own lines through pino-pretty outside production", async () => {
      const tempDir = join(tmpdir(), `orcy-f1-devlog-${process.pid}-${Date.now()}`);
      mkdirSync(tempDir, { recursive: true });

      try {
        const dbPath = join(tempDir, "smoke.db");
        const port = await getFreePort();
        writeSqliteFixture(dbPath, prepareCurrentSchemaDatabase);

        // pino-pretty colourises these lines; the escape sequences are dropped before comparing.
        const escapeSequences = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
        const listening = new RegExp(
          `\\[\\d{2}:\\d{2}:\\d{2}\\.\\d{3}\\] INFO \\(\\d+\\): Server listening at http://127\\.0\\.0\\.1:${port}`,
        );

        const { stdout, stderr } = await launchAndWaitForHealth(
          compiledApi.entrypoint,
          {
            ...process.env,
            NODE_ENV: "development",
            DB_PATH: dbPath,
            PORT: String(port),
            HOST: "127.0.0.1",
            JWT_SECRET: STRONG_JWT,
            ORCY_REGISTRATION_TOKEN: "f1-smoke-test-only-token",
            HOME: tempDir,
            LOG_LEVEL: "info",
          },
          // pino-pretty writes from a worker thread, so the line can still be in flight when /health
          // answers, and a line in flight dies with the process. Wait for it instead of guessing a delay.
          async (_baseUrl, output) => {
            const deadline = Date.now() + 10_000;
            while (!listening.test(output().replace(escapeSequences, "")) && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          },
        );
        const plain = (stdout + stderr).replace(escapeSequences, "");
        expect(plain).toMatch(listening);
        expect(plain).not.toContain('"msg":"Server listening');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  describe("installed-package migration fallback", () => {
    it("launches from a copied package outside the workspace and reaches /health via productionMigrationFolder", async () => {
      const tempRoot = join(tmpdir(), `orcy-f1-inst-${process.pid}-${Date.now()}`);
      mkdirSync(tempRoot, { recursive: true });

      try {
        // Assemble inside the try so a failed copy still reaches the
        // finally's tempRoot cleanup.
        const installed = createInstalledApiLayout({ root: tempRoot });

        // Prove the workspace migration branch cannot fire from here.
        assertNoWorkspaceAncestor(tempRoot);

        // Prove the production drizzle folder exists in the copied layout.
        const installedDrizzle = installed.drizzleDir;
        expect(existsSync(installedDrizzle)).toBe(true);
        expect(existsSync(join(installedDrizzle, "0000_schema.sql"))).toBe(true);

        const dbPath = join(tempRoot, "smoke.db");
        const port = await getFreePort();
        writeSqliteFixture(dbPath, prepareCurrentSchemaDatabase);

        await launchAndWaitForHealth(installed.entrypoint, {
          ...process.env,
          NODE_ENV: "production",
          DB_PATH: dbPath,
          PORT: String(port),
          HOST: "127.0.0.1",
          JWT_SECRET: STRONG_JWT,
          ORCY_REGISTRATION_TOKEN: "f1-smoke-test-only-token",
          HOME: tempRoot,
          LOG_LEVEL: "error",
        });
      } finally {
        // rmSync unlinks symlinks without recursing into their targets
        // (Node uses lstat), so the real node_modules/ is never touched.
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 120_000);
  });

  // ------------------------------------------------------------------
  // F2a — Compiled installed-package with a GENUINELY EMPTY database
  // ------------------------------------------------------------------
  describe("compiled installed-package empty-database migration", () => {
    it("migrates an empty DB to readiness via the compiled binary, seeds templates, and leaves current schema", async () => {
      const tempRoot = join(tmpdir(), `orcy-f2a-empty-${process.pid}-${Date.now()}`);
      mkdirSync(tempRoot, { recursive: true });

      try {
        const installed = createInstalledApiLayout({ root: tempRoot });
        assertNoWorkspaceAncestor(tempRoot);

        const dbPath = join(tempRoot, "empty.db");
        // Deliberately do NOT call prepareCurrentSchemaDatabase.
        expect(existsSync(dbPath)).toBe(false);

        const port = await getFreePort();
        await launchAndWaitForHealth(installed.entrypoint, {
          ...process.env,
          NODE_ENV: "production",
          DB_PATH: dbPath,
          PORT: String(port),
          HOST: "127.0.0.1",
          JWT_SECRET: STRONG_JWT,
          ORCY_REGISTRATION_TOKEN: "f2a-empty-test-token",
          HOME: tempRoot,
          LOG_LEVEL: "error",
        });

        // The DB file now exists with the full migrated schema.
        expect(existsSync(dbPath)).toBe(true);
        const db = new Database(dbPath);

        // All journal entries recorded.
        const journal = JSON.parse(
          readFileSync(join(installed.drizzleDir, "meta", "_journal.json"), "utf-8"),
        );
        const migrationCount = (
          db.prepare("SELECT COUNT(*) as n FROM __drizzle_migrations").get() as { n: number }
        ).n;
        expect(migrationCount).toBe(journal.entries.length);

        // Representative post-consolidation tables exist.
        const tableExists = (name: string) =>
          db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
        for (const t of [
          "plugin_enrollments",
          "plugin_runs",
          "plugin_quarantines",
          "wiki_pages",
          "wiki_pages_fts",
          "workflows",
          "finding_triage",
          "releases",
        ]) {
          expect(tableExists(t)).toBeDefined();
        }

        // workflow_template column exists.
        const cols = db.prepare("PRAGMA table_info(mission_templates)").all() as { name: string }[];
        expect(cols.map((c) => c.name)).toContain("workflow_template");

        // Global templates were seeded.
        const templateCount = (
          db.prepare("SELECT COUNT(*) as n FROM mission_templates").get() as { n: number }
        ).n;
        expect(templateCount).toBeGreaterThan(0);

        db.close();
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 120_000);
  });

  // ------------------------------------------------------------------
  // F6 — Compiled installed-package legacy-ledger upgrade + idempotency
  // ------------------------------------------------------------------
  describe("compiled installed-package legacy-ledger upgrade", () => {
    it("upgrades a legacy __migrations database via the compiled binary, preserves sentinel data, records the bridged baseline, and is idempotent on reboot", async () => {
      const tempRoot = join(tmpdir(), `orcy-f6-legacy-${process.pid}-${Date.now()}`);
      mkdirSync(tempRoot, { recursive: true });

      try {
        const installed = createInstalledApiLayout({ root: tempRoot });

        // The copied package must be physically outside any pnpm workspace so
        // the workspace migration branch cannot fire.
        assertNoWorkspaceAncestor(tempRoot);

        const installedDrizzle = installed.drizzleDir;
        expect(existsSync(join(installedDrizzle, "0000_schema.sql"))).toBe(true);

        const journal = JSON.parse(
          readFileSync(join(installedDrizzle, "meta", "_journal.json"), "utf-8"),
        );
        const expectedMigrationCount = journal.entries.length;
        const baselineWhen = journal.entries[0].when;
        const baselineHash = createHash("sha256")
          .update(readFileSync(join(installedDrizzle, "0000_schema.sql"), "utf-8"))
          .digest("hex");

        const dbPath = join(tempRoot, "legacy.db");
        writeSqliteFixture(dbPath, prepareLegacyLedgerDatabase);

        const baseEnv = {
          ...process.env,
          NODE_ENV: "production",
          DB_PATH: dbPath,
          HOST: "127.0.0.1",
          JWT_SECRET: STRONG_JWT,
          ORCY_REGISTRATION_TOKEN: "f6-legacy-upgrade-token",
          HOME: tempRoot,
          LOG_LEVEL: "error",
        };

        // --- Boot 1: legacy -> upgraded ---------------------------------
        // Reaching /health proves the duplicate-CREATE-TABLE failure is gone:
        // without the bridge, migrate() re-runs 0000_schema.sql and throws on
        // the first already-existing table before the server becomes ready.
        const port1 = await getFreePort();
        await launchAndWaitForHealth(installed.entrypoint, {
          ...baseEnv,
          PORT: String(port1),
        });

        const db = new Database(dbPath);

        // Sentinel user data in a real schema table survived the upgrade.
        const org = db
          .prepare("SELECT id, name, slug FROM organizations WHERE id = ?")
          .get("f6-sentinel-org") as { name: string; slug: string } | undefined;
        expect(org?.slug).toBe("f6-sentinel");

        // Dedicated sentinel table + payload survived.
        const sentinel = db.prepare("SELECT payload FROM __f6_sentinel WHERE id = 1").get() as
          | { payload: string }
          | undefined;
        expect(sentinel?.payload).toBe("f6-preserved-payload");

        // Legacy ledger table is untouched by the bridge.
        const legacyLedger = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='__migrations'")
          .get();
        expect(legacyLedger).toBeDefined();
        const legacyRows = db.prepare("SELECT COUNT(*) as n FROM __migrations").get() as {
          n: number;
        };
        expect(legacyRows.n).toBe(1);

        // Drizzle ledger now records every journal entry: the bridged 0000
        // baseline plus every active entry applied by migrate().
        const migrationCount = db
          .prepare("SELECT COUNT(*) as n FROM __drizzle_migrations")
          .get() as { n: number };
        expect(migrationCount.n).toBe(expectedMigrationCount);

        // The BRIDGE (not migrate) recorded the 0000 baseline: migrate never
        // ran 0000, so its row can only exist because the bridge inserted it.
        const baselineRow = db
          .prepare("SELECT created_at FROM __drizzle_migrations WHERE hash = ? AND created_at = ?")
          .get(baselineHash, baselineWhen) as { created_at: number } | undefined;
        expect(baselineRow).toBeDefined();

        // Post-consolidation tables exist (migrate ran the 0027–0053 chain).
        const tableExists = (name: string) =>
          db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
        for (const t of ["plugin_enrollments", "plugin_quarantines", "wiki_pages", "releases"]) {
          expect(tableExists(t)).toBeDefined();
        }

        db.close();

        // --- Boot 2: idempotent reboot ----------------------------------
        const port2 = await getFreePort();
        await launchAndWaitForHealth(installed.entrypoint, {
          ...baseEnv,
          PORT: String(port2),
        });

        const db2 = new Database(dbPath);

        // Ledger did not grow — bridge INSERT OR IGNORE + migrate no-op.
        const migrationCount2 = db2
          .prepare("SELECT COUNT(*) as n FROM __drizzle_migrations")
          .get() as { n: number };
        expect(migrationCount2.n).toBe(expectedMigrationCount);

        // Sentinels still present after the second boot.
        const org2 = db2
          .prepare("SELECT slug FROM organizations WHERE id = ?")
          .get("f6-sentinel-org") as { slug: string } | undefined;
        expect(org2?.slug).toBe("f6-sentinel");
        const sentinel2 = db2.prepare("SELECT payload FROM __f6_sentinel WHERE id = 1").get() as
          | { payload: string }
          | undefined;
        expect(sentinel2?.payload).toBe("f6-preserved-payload");

        db2.close();
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 180_000);
  });

  // -------------------------------------------------------------------------
  // Recovery-only boot — a deferred enforcement migration (0068) leaves every
  // later entry pending, so the schema is behind the compiled code. Matched
  // native fixtures from the SAME pre-watermark ledger differ only by the
  // blocking rows, so every difference observed below is the deferral's. A
  // due webhook delivery (baseline tables only) rides in both fixtures: the
  // retry worker cannot claim it on the deferred schema, and must deliver it
  // on the first boot that is no longer recovery-only.
  // -------------------------------------------------------------------------
  describe("recovery-only boot (deferred enforcement migration)", () => {
    const HABITAT_ID = "recovery-habitat";
    const ORG_ID = "recovery-org";
    const CLUSTER_KEY = "recovery-cluster";
    const FINDING_ID = "recovery-finding";
    const DUP_FINDING_ID = "recovery-duplicate-finding";
    const DELIVERY_ID = "recovery-delivery-0001";
    const PAYLOAD = JSON.stringify({
      id: DELIVERY_ID,
      event: "webhook.delivery",
      data: { recovery: true },
    });
    /** One line per worker tick or boot pass that ran against a schema it cannot serve. */
    const SCHEMA_ERROR = /tick failed|no such table|no such column/gi;
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const token = jwt.sign({ sub: "recovery-operator", username: "recovery", role: "admin" }, STRONG_JWT, {
      issuer: "orcy",
    });

    /**
     * An installation last booted by the one-shot era at journal state 0063,
     * before the additive watermark. `dirty` adds a second active Finding on
     * the same identity — the blocking anomaly that defers enforcement.
     */
    function preparePreWatermarkDatabase(hookUrl: string, dirty: boolean) {
      return (db: Database.Database): void => {
        const journal = JSON.parse(
          readFileSync(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf-8"),
        ) as { entries: { tag: string; when: number }[] };
        const through = journal.entries.findIndex(
          (entry) => entry.tag === "0063_learning_loop_ledger",
        );
        expect(through).toBeGreaterThan(0);
        db.pragma("foreign_keys = ON");
        db.exec(`
          CREATE TABLE __drizzle_migrations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hash TEXT NOT NULL,
            created_at NUMERIC
          )
        `);
        const record = db.prepare(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
        );
        for (const entry of journal.entries.slice(0, through + 1)) {
          const sql = readFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf-8");
          for (const statement of sql
            .split("--> statement-breakpoint")
            .map((text) => text.trim())
            .filter(Boolean)) {
            db.exec(statement);
          }
          record.run(createHash("sha256").update(sql).digest("hex"), entry.when);
        }

        // Operator rows: every boot below must leave these exactly as seeded,
        // apart from the repair's own Resolution Record and its status change.
        db.exec(`INSERT INTO habitats (id, name) VALUES ('${HABITAT_ID}', 'Recovery habitat')`);
        db.exec(
          `INSERT INTO organizations (id, name, slug) VALUES ('${ORG_ID}', 'Recovery org', 'recovery-org')`,
        );
        const insertFinding = db.prepare(
          `INSERT INTO finding_triage (id, habitat_id, pulse_id, cluster_key, finding_kind, status)
           VALUES (?, ?, ?, ?, 'bug', 'open')`,
        );
        for (const id of dirty ? [FINDING_ID, DUP_FINDING_ID] : [FINDING_ID]) {
          db.prepare(
            `INSERT INTO pulses (id, habitat_id, from_type, from_id, signal_type, subject, metadata)
             VALUES (?, ?, 'agent', 'system', 'finding', ?, '{}')`,
          ).run(`pulse-${id}`, HABITAT_ID, id);
          insertFinding.run(id, HABITAT_ID, `pulse-${id}`, CLUSTER_KEY);
        }

        // The worker probe: attempts=1 + NULL next_retry_at is due immediately
        // once a retry worker can claim it.
        db.prepare(
          `INSERT INTO webhook_subscriptions
             (id, habitat_id, name, url, secret, events, headers, format, enabled)
           VALUES ('recovery-subscription', NULL, 'Recovery receiver', ?, NULL, '[]', '{}', 'standard', 1)`,
        ).run(hookUrl);
        db.prepare(
          `INSERT INTO webhook_deliveries
             (id, subscription_id, event_type, payload, status, attempts, next_retry_at)
           VALUES (?, 'recovery-subscription', 'webhook.delivery', ?, 'pending', 1, NULL)`,
        ).run(DELIVERY_ID, PAYLOAD);
      };
    }

    /** A local controlled receiver — no external endpoints are contacted. */
    async function startReceiver(): Promise<{
      port: number;
      received: string[];
      close: () => Promise<void>;
    }> {
      const received: string[] = [];
      const server = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
          const header = req.headers["x-kanban-delivery"];
          received.push(Array.isArray(header) ? header[0] : String(header));
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok");
        });
      });
      const port = await getFreePort();
      await new Promise<void>((resolveListen) => server.listen(port, "127.0.0.1", resolveListen));
      return {
        port,
        received,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.closeAllConnections();
            server.close(() => resolveClose());
          }),
      };
    }

    function bootEnv(
      root: string,
      dbPath: string,
      port: number,
      extra: NodeJS.ProcessEnv = {},
    ): NodeJS.ProcessEnv {
      return {
        ...process.env,
        NODE_ENV: "production",
        DB_PATH: dbPath,
        PORT: String(port),
        HOST: "127.0.0.1",
        JWT_SECRET: STRONG_JWT,
        ORCY_REGISTRATION_TOKEN: "recovery-only-test-token",
        ORCY_SSRF_ALLOWLIST: "127.0.0.1",
        ORCY_TEST_TICK_MS: "200",
        HOME: root,
        LOG_LEVEL: "error",
        // CORS enabled: its onRequest hook then answers preflights itself, so
        // the refusal has to be registered ahead of it to win.
        CORS_ORIGIN: "http://localhost",
        ...extra,
      };
    }

    /** Ledger position, attestation, and the seeded rows — read after a boot has exited. */
    function observe(dbPath: string, drizzleDir: string) {
      const journal = JSON.parse(
        readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf-8"),
      ) as { entries: { tag: string; when: number }[] };
      const hashOf = (tag: string) =>
        createHash("sha256").update(readFileSync(join(drizzleDir, `${tag}.sql`), "utf-8")).digest("hex");
      const watermarkWhen = journal.entries.find((entry) => entry.tag === ADDITIVE_WATERMARK_TAG)!.when;
      const db = new Database(dbPath, { readonly: true });
      try {
        const ledger = db
          .prepare("SELECT hash FROM __drizzle_migrations ORDER BY created_at")
          .all() as { hash: string }[];
        const attestation = db
          .prepare(
            "SELECT clean, anomaly_report FROM migration_preflight_attestations WHERE enforcement_migration_id = ?",
          )
          .get(ENFORCEMENT_MIGRATION_TAG) as { clean: number; anomaly_report: string } | undefined;
        return {
          ledger: ledger.length,
          ledgerThroughWatermark: journal.entries.filter((entry) => entry.when <= watermarkWhen).length,
          ledgerComplete: ledger.length === journal.entries.length,
          enforcementApplied: ledger.some((row) => row.hash === hashOf(ENFORCEMENT_MIGRATION_TAG)),
          attestation:
            attestation === undefined
              ? undefined
              : { clean: attestation.clean, code: JSON.parse(attestation.anomaly_report).code ?? null },
          habitat: db.prepare("SELECT id, name FROM habitats WHERE id = ?").get(HABITAT_ID),
          organization: db.prepare("SELECT id, slug FROM organizations WHERE id = ?").get(ORG_ID),
          findings: db
            .prepare("SELECT id, status FROM finding_triage ORDER BY id")
            .all() as { id: string; status: string }[],
          delivery: db
            .prepare("SELECT status, attempts FROM webhook_deliveries WHERE id = ?")
            .get(DELIVERY_ID),
        };
      } finally {
        db.close();
      }
    }

    /** Readiness on a boot that is not recovery-only. */
    async function expectReady(base: string): Promise<void> {
      const ready = await fetch(`${base}/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({ status: "ok", timestamp: expect.any(String) });
    }

    /**
     * Preserved normal-operation behavior, deliberately free of anything this
     * change introduces: both prefixes serve, the policy guards run again,
     * and the retry worker claims and delivers the due row.
     */
    async function expectNormalOperation(base: string, received: string[]): Promise<void> {
      for (const prefix of ["/api/v1", "/api"]) {
        const list = await fetch(`${base}${prefix}/habitats`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(list.status, `${prefix}/habitats`).toBe(200);
        const body = (await list.json()) as { habitats: { id: string }[] };
        expect(body.habitats.map((habitat) => habitat.id), `${prefix}/habitats`).toContain(HABITAT_ID);
      }
      // Unauthenticated requests reach the policy guard again.
      expect((await fetch(`${base}/api/v1/habitats`)).status).toBe(401);

      // Normal worker activity: the retry worker claims and delivers the due row.
      const deadline = Date.now() + 9_000;
      while (Date.now() < deadline && received.length === 0) await sleep(250);
      expect(received).toEqual([DELIVERY_ID]);
    }

    it("boots recovery-only on the deferred schema, then serves normally after an offline repair and restart", async () => {
      const tempRoot = join(tmpdir(), `orcy-recovery-${process.pid}-${Date.now()}`);
      mkdirSync(tempRoot, { recursive: true });
      const receiver = await startReceiver();

      try {
        // A plugin that records its own import: recovery-only installs an
        // empty catalog, so discovery must never reach it there — and must
        // again on the healthy boot.
        const pluginDir = join(tempRoot, "plugins");
        const pluginMarker = join(tempRoot, "plugin-loaded.marker");
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(
          join(pluginDir, "recovery-fixture.mjs"),
          `import { writeFileSync } from "node:fs";
// Load witness: runs only when plugin discovery imports this module.
writeFileSync(process.env.ORCY_TEST_PLUGIN_MARKER, "loaded");
export default {
  manifest: {
    id: "recovery-fixture",
    version: "0.0.1",
    description: "compiled recovery-only load-witness fixture plugin",
    contributions: [
      { kind: "customHttpRoute", scope: "system", routeId: "status", method: "GET", path: "/status", requires: [] },
    ],
  },
  httpHandlers: {
    status: async () => ({ status: 200, body: { fixture: true } }),
  },
};
`,
        );
        const pluginEnv = { PLUGINS_DIR: pluginDir, ORCY_TEST_PLUGIN_MARKER: pluginMarker };

        const installed = createInstalledApiLayout({ root: tempRoot });
        const dbPath = join(tempRoot, "recovery.db");
        writeSqliteFixture(
          dbPath,
          preparePreWatermarkDatabase(`http://127.0.0.1:${receiver.port}/hook`, true),
        );

        // --- Boot 1: enforcement deferred → recovery-only ------------------
        const refused = await launchAndWaitForHealth(
          installed.entrypoint,
          bootEnv(tempRoot, dbPath, await getFreePort(), pluginEnv),
          async (base) => {
            // Liveness is unchanged and says nothing about readiness.
            const health = await fetch(`${base}/health`);
            expect(health.status).toBe(200);
            expect(await health.json()).toEqual({ status: "ok", timestamp: expect.any(String) });

            const ready = await fetch(`${base}/ready`);
            expect(ready.status).toBe(503);
            expect(await ready.json()).toMatchObject({
              code: TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE,
            });

            // Both prefixes, with and without credentials: the refusal runs
            // ahead of every policy guard.
            for (const prefix of ["/api/v1", "/api"]) {
              const credentialSets: Record<string, string>[] = [
                { authorization: `Bearer ${token}` },
                {},
              ];
              for (const headers of credentialSets) {
                const response = await fetch(`${base}${prefix}/habitats`, { headers });
                expect(response.status, `${prefix}/habitats`).toBe(503);
                expect(await response.json(), `${prefix}/habitats`).toMatchObject({
                  code: TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE,
                });
              }
            }
            // Realtime, Remote Participant, the root redirect, and a CORS
            // preflight are refused the same way.
            for (const [url, init] of [
              ["/sse/habitats/any/stream", {}],
              ["/api/shared/me", {}],
              ["/", { redirect: "manual" }],
              [
                "/api/v1/habitats",
                {
                  method: "OPTIONS",
                  headers: {
                    origin: "http://localhost",
                    "access-control-request-method": "GET",
                  },
                },
              ],
            ] as const) {
              const response = await fetch(`${base}${url}`, init);
              expect(response.status, `${init.method ?? "GET"} ${url}`).toBe(503);
            }

            // Workers stay stopped: hold the process through several fast ticks.
            await sleep(3_000);
            expect(receiver.received).toEqual([]);
          },
        );
        expect((refused.stdout + refused.stderr).match(SCHEMA_ERROR) ?? []).toEqual([]);
        // No plugin was discovered or loaded.
        expect(existsSync(pluginMarker)).toBe(false);

        const deferred = observe(dbPath, installed.drizzleDir);
        // The ledger stopped at the additive watermark; enforcement and every
        // later entry are pending, and the deferral is durably attested.
        expect(deferred.ledger).toBe(deferred.ledgerThroughWatermark);
        expect(deferred.enforcementApplied).toBe(false);
        expect(deferred.attestation).toEqual({
          clean: 0,
          code: TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE,
        });
        // Operator rows are exactly as seeded, and the worker probe was never touched.
        expect(deferred).toMatchObject({
          habitat: { id: HABITAT_ID, name: "Recovery habitat" },
          organization: { id: ORG_ID, slug: "recovery-org" },
          findings: [
            { id: DUP_FINDING_ID, status: "open" },
            { id: FINDING_ID, status: "open" },
          ],
          delivery: { status: "pending", attempts: 1 },
        });

        // --- Offline repair, API stopped (the runbook): terminalize the
        // duplicate with a full Resolution Record; the survivor stays active.
        const repair = new Database(dbPath);
        repair
          .prepare(
            `INSERT INTO triage_resolutions
               (id, habitat_id, cluster_key, skill_category, source, source_id, root_cause, resolution, resolved_at)
             VALUES ('recovery-resolution', ?, ?, 'convention', 'finding_triage', ?,
                     'legacy duplicate', 'terminalized; the canonical Finding stays active', datetime('now'))`,
          )
          .run(HABITAT_ID, CLUSTER_KEY, DUP_FINDING_ID);
        repair.prepare(`UPDATE finding_triage SET status = 'wontfix' WHERE id = ?`).run(DUP_FINDING_ID);
        repair.close();

        // --- Boot 2: the retry advances the watermark and serves normally --
        const restarted = await launchAndWaitForHealth(
          installed.entrypoint,
          bootEnv(tempRoot, dbPath, await getFreePort(), pluginEnv),
          async (base) => {
            await expectReady(base);
            await expectNormalOperation(base, receiver.received);
            // Discovery runs again on the healthy boot: the fixture plugin is
            // mounted, and its fixed local-actor policy is what answers.
            const pluginRoute = await fetch(`${base}/api/v1/plugins/recovery-fixture/status`);
            expect(pluginRoute.status).toBe(401);
          },
        );
        expect((restarted.stdout + restarted.stderr).match(SCHEMA_ERROR) ?? []).toEqual([]);
        expect(existsSync(pluginMarker)).toBe(true);

        const repaired = observe(dbPath, installed.drizzleDir);
        expect(repaired.ledgerComplete).toBe(true);
        expect(repaired.enforcementApplied).toBe(true);
        expect(repaired.attestation).toEqual({ clean: 1, code: null });
        expect(repaired).toMatchObject({
          habitat: { id: HABITAT_ID, name: "Recovery habitat" },
          organization: { id: ORG_ID, slug: "recovery-org" },
          findings: [
            { id: DUP_FINDING_ID, status: "wontfix" },
            { id: FINDING_ID, status: "open" },
          ],
          delivery: { status: "success", attempts: 2 },
        });
      } finally {
        await receiver.close();
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 240_000);

    // A preservation control: everything here already held before recovery-only
    // existed, so this fixture must stay green across the change.
    it("boots normally on the matched clean fixture from the same ledger", async () => {
      const tempRoot = join(tmpdir(), `orcy-recovery-clean-${process.pid}-${Date.now()}`);
      mkdirSync(tempRoot, { recursive: true });
      const receiver = await startReceiver();

      try {
        const installed = createInstalledApiLayout({ root: tempRoot });
        const dbPath = join(tempRoot, "clean.db");
        writeSqliteFixture(
          dbPath,
          preparePreWatermarkDatabase(`http://127.0.0.1:${receiver.port}/hook`, false),
        );

        const booted = await launchAndWaitForHealth(
          installed.entrypoint,
          bootEnv(tempRoot, dbPath, await getFreePort()),
          async (base) => expectNormalOperation(base, receiver.received),
        );
        expect((booted.stdout + booted.stderr).match(SCHEMA_ERROR) ?? []).toEqual([]);

        const clean = observe(dbPath, installed.drizzleDir);
        expect(clean.ledgerComplete).toBe(true);
        expect(clean.enforcementApplied).toBe(true);
        expect(clean.attestation).toEqual({ clean: 1, code: null });
        expect(clean).toMatchObject({
          habitat: { id: HABITAT_ID, name: "Recovery habitat" },
          organization: { id: ORG_ID, slug: "recovery-org" },
          findings: [{ id: FINDING_ID, status: "open" }],
          delivery: { status: "success", attempts: 2 },
        });
      } finally {
        await receiver.close();
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 180_000);

    it("keeps 0090 and its successors pending until an offline enum repair and restart", async () => {
      const tempRoot = join(tmpdir(), `orcy-enum-recovery-${process.pid}-${Date.now()}`);
      mkdirSync(tempRoot, { recursive: true });
      const receiver = await startReceiver();

      try {
        const installed = createInstalledApiLayout({ root: tempRoot });
        const dbPath = join(tempRoot, "enum-recovery.db");
        writeSqliteFixture(dbPath, (db) => {
          preparePreWatermarkDatabase(`http://127.0.0.1:${receiver.port}/hook`, false)(db);
          db.prepare(
            `INSERT INTO users (id, username, password_hash, role)
             VALUES ('legacy-user', 'legacy', 'unused', 'legacy-role')`,
          ).run();
        });

        const headers = { authorization: `Bearer ${token}` };
        const auditPath = `/api/v1/habitats/${HABITAT_ID}/audit/schedules`;
        const journal = JSON.parse(
          readFileSync(join(installed.drizzleDir, "meta", "_journal.json"), "utf-8"),
        ) as { entries: { tag: string; when: number }[] };
        const enumIndex = journal.entries.findIndex((entry) => entry.tag === "0090_documented_enum_check_constraints");
        const expectedLedger = journal.entries.map(({ tag, when }) => ({
          hash: createHash("sha256").update(readFileSync(join(installed.drizzleDir, `${tag}.sql`))).digest("hex"),
          created_at: when,
        }));
        const ledger = (db: Database.Database) =>
          db.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY id").all();

        const deferred = await launchAndWaitForHealth(
          installed.entrypoint,
          bootEnv(tempRoot, dbPath, await getFreePort()),
          async (base) => {
            const health = await fetch(`${base}/health`);
            expect(health.status).toBe(200);
            const ready = await fetch(`${base}/ready`);
            const audit = await fetch(`${base}${auditPath}`, { headers });
            expect([ready.status, audit.status]).toEqual([503, 503]);
            const refusal = await ready.json();
            expect(refusal).toMatchObject({
              code: "ENUM_CHECK_ENFORCEMENT_DIRTY",
              error: expect.stringMatching(/back up.*migration_preflight_attestations.*restart/i),
              details: {
                enforcementMigrationId: journal.entries[enumIndex].tag,
                pendingMigrations: journal.entries.slice(enumIndex).map(({ tag }) => tag),
                blockingMigrations: expect.arrayContaining([
                  "0092_mission_only_template_receipts",
                  "0093_automation_event_approval",
                  "0094_audit_export_artifact_identity",
                  "0095_human_session_version",
                ]),
              },
            });
            expect(await audit.json()).toEqual(refusal);
            await sleep(3_000);
            expect(receiver.received).toEqual([]);
          },
        );
        expect((deferred.stdout + deferred.stderr).match(SCHEMA_ERROR) ?? []).toEqual([]);
        expect(observe(dbPath, installed.drizzleDir).delivery).toEqual({ status: "pending", attempts: 1 });

        const repair = new Database(dbPath);
        try {
          expect(ledger(repair)).toEqual(expectedLedger.slice(0, enumIndex));
          for (const [table, columns] of [
            ["daemon_instances", ["stop_intent"]],
            ["mission_only_template_receipts", ["identity"]],
            ["automation_rules", ["approved_event"]],
            ["audit_export_schedules", ["last_scheduled_for", "last_export_path"]],
          ] as const) {
            const observed = repair.prepare("SELECT name FROM pragma_table_info(?)").pluck().all(table);
            for (const column of columns) expect(observed, table).not.toContain(column);
          }
          expect(repair.prepare("SELECT role FROM users WHERE id = 'legacy-user'").get()).toEqual({ role: "legacy-role" });
          repair.prepare("UPDATE users SET role = 'editor' WHERE id = 'legacy-user'").run();
        } finally {
          repair.close();
        }

        const restarted = await launchAndWaitForHealth(
          installed.entrypoint,
          bootEnv(tempRoot, dbPath, await getFreePort()),
          async (base) => {
            await expectReady(base);
            const audit = await fetch(`${base}${auditPath}`, { headers });
            expect(audit.status).toBe(200);
            expect(await audit.json()).toEqual({ schedules: [] });
            await expectNormalOperation(base, receiver.received);
          },
        );
        expect((restarted.stdout + restarted.stderr).match(SCHEMA_ERROR) ?? []).toEqual([]);

        const upgraded = new Database(dbPath, { readonly: true });
        try {
          expect(ledger(upgraded)).toEqual(expectedLedger);
          expect(upgraded.prepare("SELECT role FROM users WHERE id = 'legacy-user'").get()).toEqual({ role: "editor" });
          expect(upgraded.pragma("foreign_key_check")).toEqual([]);
        } finally {
          upgraded.close();
        }
      } finally {
        await receiver.close();
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 180_000);
  });

  // -------------------------------------------------------------------------
  // Ticket 02 — the compiled executable must serve the characterized surface,
  // not just /health. One production boot with controlled temporary UI and
  // plugin inputs; representative probes across local current/deprecated API,
  // realtime, Remote Participant, verified ingress, fixture plugin,
  // root/static, and clean SIGTERM. A health-only rewiring of index.ts fails
  // here while the in-process characterization suite stays green.
  // -------------------------------------------------------------------------
  describe("characterized surface (Ticket 02)", () => {
    it("serves representative routes beyond /health with controlled UI/plugin inputs", async () => {
      const tempDir = join(tmpdir(), `orcy-char-surface-${process.pid}-${Date.now()}`);
      mkdirSync(tempDir, { recursive: true });

      try {
        // Controlled UI input.
        const uiDir = join(tempDir, "ui");
        mkdirSync(uiDir, { recursive: true });
        writeFileSync(join(uiDir, "index.html"), "<html>char-compiled-ui</html>", "utf8");

        // Controlled fixture System Plugin input, registered through the real
        // plugin discovery seams (PLUGINS_DIR → loadPlugins → staged install).
        // ADR-0050 shape: declared routeId + keyed handler; core mounts it under
        // both plugin namespaces with fixed local_actor policy.
        const pluginDir = join(tempDir, "plugins");
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(
          join(pluginDir, "char-fixture.mjs"),
          `export default {
  manifest: {
    id: 'char-fixture',
    version: '0.0.1',
    description: 'compiled surface characterization fixture plugin',
    contributions: [
      { kind: 'customHttpRoute', scope: 'system', routeId: 'status', method: 'GET', path: '/status', requires: [] },
    ],
  },
  httpHandlers: {
    status: async (request) => ({ status: 200, body: { fixture: true, actorType: request.actor?.type ?? null } }),
  },
};\n`,
          "utf8",
        );

        const dbPath = join(tempDir, "char.db");
        const port = await getFreePort();
        writeSqliteFixture(dbPath, prepareCurrentSchemaDatabase);

        await launchAndWaitForHealth(
          compiledApi.entrypoint,
          {
            ...process.env,
            NODE_ENV: "production",
            DB_PATH: dbPath,
            PORT: String(port),
            HOST: "127.0.0.1",
            JWT_SECRET: STRONG_JWT,
            ORCY_REGISTRATION_TOKEN: "char-compiled-only-token",
            ORCY_UI_PATH: uiDir,
            PLUGINS_DIR: pluginDir,
            HOME: tempDir,
            LOG_LEVEL: "error",
          },
          async (base) => {
            // redirect: "manual" — observe the 302 itself rather than following it.
            const root = await fetch(`${base}/`, { redirect: "manual" });
            expect(root.status).toBe(302);
            expect(root.headers.get("location")).toBe("/app/");

            const spa = await fetch(`${base}/app/`);
            expect(spa.status).toBe(200);
            expect(await spa.text()).toContain("char-compiled-ui");

            // Local API under both prefixes.
            expect((await fetch(`${base}/api/v1/habitats`)).status).toBe(401);
            expect((await fetch(`${base}/api/habitats`)).status).toBe(401);

            // Realtime + Remote Participant.
            expect((await fetch(`${base}/sse/habitats/char/stream`)).status).toBe(401);
            expect((await fetch(`${base}/api/shared/me`)).status).toBe(401);

            // Verified ingress under both prefixes: the compiled process runs
            // in production (remote) posture, so fail-closed rejection applies
            // even with no secrets configured — proving the route exists AND
            // enforces.
            for (const prefix of ["/api/v1", "/api"]) {
              const ingress = await fetch(`${base}${prefix}/webhooks/github`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-github-event": "ping" },
                body: "{}",
              });
              expect(ingress.status, `${prefix} ingress route`).toBe(401);
              expect(await ingress.json()).toEqual({ error: "Invalid or missing signature" });
            }

            // Fixture plugin routes: core-mounted under both plugin namespaces
            // with fixed local_actor policy (ADR-0050). Unauthenticated → 401
            // under both; the deprecated mirror alone carries Deprecation.
            for (const prefix of ["/api/v1", "/api"]) {
              const pluginRoute = await fetch(`${base}${prefix}/plugins/char-fixture/status`);
              expect(pluginRoute.status, `${prefix} plugin route`).toBe(401);
              const deprecation = pluginRoute.headers.get("deprecation");
              expect(deprecation, `${prefix} plugin deprecation header`).toBe(
                prefix === "/api" ? "true" : null,
              );
            }
          },
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, 180_000);
  });
});
