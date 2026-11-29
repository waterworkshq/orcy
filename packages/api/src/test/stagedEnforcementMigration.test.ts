/**
 * Staged production migration runner + enforcement discriminators.
 *
 * Every test here uses the PRODUCTION better-sqlite3 driver through
 * `initDb()` on file-backed temp databases — `initTestDb()` (sql.js file
 * scanner, bounded at the additive watermark) cannot satisfy this gate.
 *
 * Coverage map:
 *   - Fresh install runs the full staged chain (watermark -> preflight
 *     attestation -> enforcement).
 *   - Direct skipped-version upgrade from BEFORE the additive watermark
 *     (journal state 0063): clean data enforces; blocking dirty data stops
 *     BEFORE enforcement with a persisted machine-readable report and a
 *     stable code, then enforces after remediation + restart.
 *   - Recovery-only mode: while enforcement is deferred the staged outcome
 *     is reported to the server, nothing is seeded against the deferred
 *     schema, and the production HTTP assembly refuses normal operation
 *     ahead of every policy guard while liveness and readiness answer
 *     separately.
 *   - Advisory pre-cutover anomalies (terminal rows without Resolution
 *     Records) do NOT block enforcement (preflight tolerance).
 *   - Interrupted stage-1 / post-attestation restarts complete safely under
 *     the normal Drizzle ledger; ledger rows are hash/timestamp-identical to
 *     what Drizzle migrate() writes.
 *   - Post-enforcement invariants: partial-unique active identity, partial-
 *     unique Finding Resolution, RESTRICT FKs — including the investigation-
 *     provenance FKs (admitting Mission/Task) on BOTH rebuilt tables — while
 *     Cluster Resolution and habitat CASCADE stay operational.
 *   - CHECK-guard / attestation discriminators applied DIRECTLY (bypassing
 *     the runner) abort the enforcement transaction: missing, stale-version,
 *     wrong-schema_version, and wrong-anomaly-query-digest clean
 *     attestations all abort; a parity test pins the guard's literals to the
 *     live preflight constants the runner emits.
 *
 * Temp ownership: every invocation of this file allocates its OWN run-*
 * directory under the checkout-constant `.test-staged-enforcement` parent,
 * so two Vitest processes running this suite in one checkout never unlink
 * each other's live databases (see helpers/stagedRunDir.ts).
 */
import { vi, describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";

// Migration-chain tests build file-backed databases through the full journal
// (now including the staged preflight/enforcement protocol) — allow headroom
// under full-suite parallel contention.
vi.setConfig({ testTimeout: 60_000 });
import { closeDb, getDeferredEnforcement, initDb, initTestDb } from "../db/index.js";
import { createHttpApplication } from "../httpApp.js";
import { join } from "node:path";
import { constants, copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import jwt from "jsonwebtoken";
import {
  ENFORCEMENT_MIGRATION_TAG,
  ADDITIVE_WATERMARK_TAG,
  TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE,
} from "../db/stagedMigrations.js";
import {
  PREFLIGHT_VERSION,
  ADDITIVE_SCHEMA_VERSION,
  computeAnomalyQueryDigest,
} from "../services/findingTriagePreflight.js";
import { allocateStagedRunDir, recoverStaleRuns } from "./helpers/stagedRunDir.js";

const PACKAGE_ROOT = join(import.meta.dirname, "..", "..");
const DRIZZLE_DIR = join(PACKAGE_ROOT, "drizzle");
// Checkout-constant PARENT of every per-invocation run directory. Never
// removed directly — only individual run-* directories are owned and torn
// down.
const TEMP_DIR = join(PACKAGE_ROOT, ".test-staged-enforcement");

// Per-invocation ownership: recover dead-run residue first (liveness-aware —
// a live sibling run is never touched), then allocate this invocation's
// unique run directory. This happens at module load, not in beforeAll,
// because the per-describe `dbPath` constants below are evaluated at
// collection time — before any hook runs.
recoverStaleRuns(TEMP_DIR);
const RUN_DIR = allocateStagedRunDir(TEMP_DIR);

function ensureTempDir(): void {
  if (!existsSync(RUN_DIR)) mkdirSync(RUN_DIR, { recursive: true });
}

function cleanupDb(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (existsSync(`${dbPath}${suffix}`)) {
      try {
        unlinkSync(`${dbPath}${suffix}`);
      } catch {
        /* ignore */
      }
    }
  }
}

function hashMigration(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function readJournal(): { entries: { tag: string; when: number }[] } {
  return JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf-8"));
}

function applyMigrationSql(db: Database.Database, sqlText: string): void {
  const statements = sqlText
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    db.exec(stmt);
  }
}

/**
 * Build a database whose Drizzle ledger is caught up through the journal
 * entry with `throughTag` — an installation booted by the one-shot era at
 * that release. Everything after it is pending.
 */
function prepareLedgerThrough(dbPath: string, throughTag: string): void {
  const templatePath = join(RUN_DIR, `ledger-${throughTag}.db`);
  if (!existsSync(templatePath)) {
    const stagingPath = `${templatePath}.tmp`;
    try {
      buildLedgerThrough(stagingPath, throughTag);
      renameSync(stagingPath, templatePath);
    } finally {
      rmSync(stagingPath, { force: true });
    }
  }
  // Only the closed historical fixture is shared. Each case owns its DB and
  // still runs its own pending migrations, writes, and restarts.
  copyFileSync(templatePath, dbPath, constants.COPYFILE_EXCL);
}

function buildLedgerThrough(dbPath: string, throughTag: string): void {
  const journal = readJournal();
  const idx = journal.entries.findIndex((e) => e.tag === throughTag);
  if (idx === -1) throw new Error(`unknown journal tag ${throughTag}`);
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE IF NOT EXISTS __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC
      )
    `);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
    );
    for (const entry of journal.entries.slice(0, idx + 1)) {
      const sqlPath = join(DRIZZLE_DIR, `${entry.tag}.sql`);
      if (!existsSync(sqlPath)) continue; // pre-consolidation orphans
      const sql = readFileSync(sqlPath, "utf-8");
      applyMigrationSql(db, sql);
      insert.run(hashMigration(sql), entry.when);
    }
    writeFileSync(dbPath, db.serialize(), { flag: "wx" });
  } finally {
    db.close();
  }
}

interface TriageWorldIds {
  habitatId: string;
  pulseId: string;
  missionId: string;
  /** Mission referenced ONLY via finding provenance (admitted_by_triage_mission_id). */
  admitMissionId: string;
  /** Task referenced ONLY via finding provenance (admitted_by_investigation_task_id). */
  invTaskId: string;
}

/**
 * Seed a minimal clean triage world on a database that already has the
 * schema through 0064+ (finding_triage additive columns exist): one active
 * finding, one terminal finding WITH a Resolution Record, and one terminal
 * finding WITHOUT one (advisory pre-cutover anomaly — must not block). The
 * active finding also carries investigation provenance (a separate admitting
 * Mission + investigation Task) so the enforcement provenance FKs have live
 * references. No finding_triage_evidence rows are seeded here — evidence
 * rows are inserted post-enforcement by the tests that need them (including
 * the habitat-cascade discriminator, which deletes the habitat with
 * evidence rows present).
 */
function seedCleanTriageWorld(dbPath: string, prefix: string): TriageWorldIds {
  const db = new Database(dbPath);
  const now = new Date().toISOString();
  const habitatId = `${prefix}-hab`;
  const missionId = `${prefix}-mission`;
  const admitMissionId = `${prefix}-admit-mission`;
  const invTaskId = `${prefix}-inv-task`;
  const pulseBase = `${prefix}-pulse`;
  db.prepare(
    "INSERT OR IGNORE INTO habitats (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
  ).run(habitatId, `${prefix} Habitat`, now, now);
  db.prepare(
    `INSERT OR IGNORE INTO columns (id, habitat_id, name, "order") VALUES (?, ?, ?, ?)`,
  ).run(`${prefix}-col`, habitatId, "Todo", 0);
  for (const mid of [missionId, admitMissionId]) {
    db.prepare(
      `INSERT OR IGNORE INTO missions (id, habitat_id, column_id, title, labels, depends_on, blocks, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(mid, habitatId, `${prefix}-col`, "Corrective", "[]", "[]", "[]", "system", now, now);
  }
  // The investigation Task lives on the CORRECTIVE mission (never deleted in
  // these tests), NOT on the admitting Mission: a task on the admitting
  // Mission would cascade on its deletion and mask the provenance FK under
  // test behind the task-FK chain.
  db.prepare(
    `INSERT OR IGNORE INTO tasks (id, mission_id, title, labels, required_capabilities, artifacts, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(invTaskId, missionId, "Investigate", "[]", "[]", "[]", "system");

  const insertFinding = db.prepare(
    `INSERT INTO finding_triage
       (id, habitat_id, pulse_id, cluster_key, finding_kind, status, triage_mission_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertResolution = db.prepare(
    `INSERT INTO triage_resolutions
       (id, habitat_id, cluster_key, skill_category, source, source_id, resolved_at)
     VALUES (?, ?, ?, ?, 'finding_triage', ?, ?)`,
  );
  for (let i = 0; i < 3; i++) {
    const fid = `${prefix}-ft-${i}`;
    db.prepare(
      `INSERT OR IGNORE INTO pulses (id, habitat_id, from_type, from_id, signal_type, subject, metadata)
       VALUES (?, ?, 'agent', 'system', 'finding', ?, '{}')`,
    ).run(`${pulseBase}-${i}`, habitatId, fid);
    const status = i === 0 ? "open" : "resolved";
    insertFinding.run(
      fid,
      habitatId,
      `${pulseBase}-${i}`,
      `${prefix}-cluster`,
      "bug",
      status,
      i === 0 ? null : missionId,
      now,
      now,
    );
    if (i === 1) {
      // Terminal WITH Resolution Record — clean.
      insertResolution.run(
        `${prefix}-res-1`,
        habitatId,
        `${prefix}-cluster`,
        "convention",
        fid,
        now,
      );
    }
    // i === 2 stays terminal WITHOUT a Resolution Record — advisory anomaly
    // common in pre-cutover data; must NOT block enforcement.
  }
  // Investigation provenance on the active finding: the admitting Mission
  // and investigation Task exist, so the preflight provenance check stays
  // clean while the enforcement provenance FKs get live references. Only
  // possible on a schema that already has the 0064+ additive columns
  // (watermark-prepared databases); 0063-era seeds stay provenance-free and
  // tests that need post-enforcement provenance set it after initDb.
  const columns = db.prepare("PRAGMA table_info(finding_triage)").all() as { name: string }[];
  if (columns.some((c) => c.name === "admitted_by_triage_mission_id")) {
    db.prepare(
      `UPDATE finding_triage SET admitted_by_triage_mission_id = ?, admitted_by_investigation_task_id = ?
       WHERE id = ?`,
    ).run(admitMissionId, invTaskId, `${prefix}-ft-0`);
  }
  db.close();
  return { habitatId, pulseId: `${pulseBase}-0`, missionId, admitMissionId, invTaskId };
}

function openRaw(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  return db;
}

function ledgerRows(dbPath: string): { hash: string; created_at: number }[] {
  const db = openRaw(dbPath);
  const rows = db
    .prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at")
    .all() as { hash: string; created_at: number }[];
  db.close();
  return rows;
}

function hasEnforcement(dbPath: string): boolean {
  const db = openRaw(dbPath);
  const idx = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_finding_triage_active_identity'",
    )
    .get();
  db.close();
  return idx !== undefined;
}

function attestation(dbPath: string):
  | {
      preflight_version: string;
      schema_version: string;
      clean: number;
      anomaly_report: string | null;
      anomaly_query_digest: string;
    }
  | undefined {
  const db = openRaw(dbPath);
  const row = db
    .prepare(
      "SELECT preflight_version, schema_version, clean, anomaly_report, anomaly_query_digest FROM migration_preflight_attestations WHERE enforcement_migration_id = ?",
    )
    .get(ENFORCEMENT_MIGRATION_TAG) as any;
  db.close();
  return row;
}

describe("Staged enforcement — production initDb discriminators", () => {
  // Residue recovery and run-dir allocation happened at module load
  // (liveness-aware, never destructive to live sibling runs). Teardown closes
  // DB state and removes ONLY this invocation's own unique run directory;
  // the constant parent is never removed directly.
  afterAll(() => {
    closeDb();
    rmSync(RUN_DIR, { recursive: true, force: true });
  });
  beforeEach(() => {
    ensureTempDir();
    closeDb();
  });
  afterEach(() => closeDb());

  // ------------------------------------------------------------------
  // Fresh install
  // ------------------------------------------------------------------
  describe("fresh install", () => {
    const dbPath = join(RUN_DIR, "fresh.db");
    afterEach(() => cleanupDb(dbPath));

    it("runs the full staged chain: watermark, clean attestation, enforcement", async () => {
      cleanupDb(dbPath);
      await initDb(dbPath);

      expect(hasEnforcement(dbPath)).toBe(true);

      const att = attestation(dbPath);
      expect(att).toBeDefined();
      expect(att!.preflight_version).toBe(PREFLIGHT_VERSION);
      expect(att!.schema_version).toBe(ADDITIVE_SCHEMA_VERSION);
      expect(att!.clean).toBe(1);
      // The runner emits the CONTRACT digest the enforcement guard pins —
      // schema_version + digest arms would abort enforcement on drift.
      expect(att!.anomaly_query_digest).toBe(computeAnomalyQueryDigest());

      // Ledger parity with Drizzle migrate(): every journal entry recorded
      // with sha256(raw SQL) at the journal `when`.
      const journal = readJournal();
      const rows = ledgerRows(dbPath);
      expect(rows).toHaveLength(journal.entries.length);
      for (let i = 0; i < journal.entries.length; i++) {
        const raw = readFileSync(join(DRIZZLE_DIR, `${journal.entries[i].tag}.sql`), "utf-8");
        expect(rows[i].hash).toBe(hashMigration(raw));
        expect(Number(rows[i].created_at)).toBe(journal.entries[i].when);
      }
    });

    it("second boot is a no-op (no new ledger rows, no re-attestation churn)", async () => {
      cleanupDb(dbPath);
      await initDb(dbPath);
      const first = ledgerRows(dbPath);
      closeDb();
      await initDb(dbPath);
      expect(ledgerRows(dbPath)).toHaveLength(first.length);
    });
  });

  // ------------------------------------------------------------------
  // Direct skipped-version upgrade (from journal state 0063, before the
  // additive watermark) — clean
  // ------------------------------------------------------------------
  describe("direct clean upgrade from before the additive watermark", () => {
    const dbPath = join(RUN_DIR, "direct-clean.db");
    afterEach(() => cleanupDb(dbPath));

    it("commits the watermark, attests clean, enforces, preserves data", async () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, "0063_learning_loop_ledger");
      const ids = seedCleanTriageWorld(dbPath, "dc");

      await initDb(dbPath);

      // All additive entries through 0067 committed BEFORE enforcement, and
      // enforcement itself applied.
      expect(hasEnforcement(dbPath)).toBe(true);
      const tags = new Set(ledgerRows(dbPath).map((r) => r.hash));
      const journal = readJournal();
      const watermarkEntry = journal.entries.find((e) => e.tag === ADDITIVE_WATERMARK_TAG)!;
      expect(
        tags.has(
          hashMigration(readFileSync(join(DRIZZLE_DIR, `${ADDITIVE_WATERMARK_TAG}.sql`), "utf-8")),
        ),
      ).toBe(true);
      expect(ledgerRows(dbPath)).toHaveLength(journal.entries.length);
      void watermarkEntry;

      // Attestation is clean despite the advisory terminal-without-resolution
      // anomaly seeded above (preflight tolerance for pre-cutover rows).
      const att = attestation(dbPath);
      expect(att!.clean).toBe(1);

      // Data preserved through the table rebuild.
      const raw = openRaw(dbPath);
      const findings = raw.prepare("SELECT id FROM finding_triage ORDER BY id").all() as {
        id: string;
      }[];
      expect(findings.map((f) => f.id)).toEqual(["dc-ft-0", "dc-ft-1", "dc-ft-2"]);
      expect(raw.prepare("SELECT COUNT(*) as n FROM triage_resolutions").get()).toMatchObject({
        n: 1,
      });

      // RESTRICT FKs are physical: deleting the referenced Pulse/Mission fails.
      expect(() => raw.prepare("DELETE FROM pulses WHERE id = ?").run(`${ids.pulseId}`)).toThrow(
        /FOREIGN KEY/i,
      );
      expect(() => raw.prepare("DELETE FROM missions WHERE id = ?").run(ids.missionId)).toThrow(
        /FOREIGN KEY/i,
      );
      raw.close();
    });
  });

  // ------------------------------------------------------------------
  // Direct skipped-version dirty upgrade — blocking anomalies stop BEFORE
  // enforcement, remediation + restart completes
  // ------------------------------------------------------------------
  describe("direct dirty upgrade stops before enforcement", () => {
    const dbPath = join(RUN_DIR, "direct-dirty.db");
    afterEach(() => cleanupDb(dbPath));

    it("defers enforcement with a stable code + machine-readable report, then enforces after remediation", async () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, "0063_learning_loop_ledger");
      seedCleanTriageWorld(dbPath, "dd");
      // Blocking anomaly: duplicate ACTIVE identity.
      const seed = openRaw(dbPath);
      const now = new Date().toISOString();
      for (const fid of ["dd-dup-1", "dd-dup-2"]) {
        seed
          .prepare(
            `INSERT INTO pulses (id, habitat_id, from_type, from_id, signal_type, subject, metadata)
             VALUES (?, 'dd-hab', 'agent', 'system', 'finding', ?, '{}')`,
          )
          .run(`dd-dup-pulse-${fid}`, fid);
        seed
          .prepare(
            `INSERT INTO finding_triage (id, habitat_id, pulse_id, cluster_key, finding_kind, status, created_at, updated_at)
             VALUES (?, 'dd-hab', ?, 'dd-dup-cluster', 'bug', 'open', ?, ?)`,
          )
          .run(fid, `dd-dup-pulse-${fid}`, now, now);
      }
      seed.close();

      // Boot: enforcement deferred — NOT a crash. The API comes up
      // recovery-only (see "recovery-only mode" below); the additive schema
      // stays in place for the offline remediation this test performs.
      await initDb(dbPath);

      expect(hasEnforcement(dbPath)).toBe(false);
      const ledger = ledgerRows(dbPath);
      const journal = readJournal();
      const watermarkHash = hashMigration(
        readFileSync(join(DRIZZLE_DIR, `${ADDITIVE_WATERMARK_TAG}.sql`), "utf-8"),
      );
      const enforcementHash = hashMigration(
        readFileSync(join(DRIZZLE_DIR, `${ENFORCEMENT_MIGRATION_TAG}.sql`), "utf-8"),
      );
      // The watermark committed BEFORE the preflight gate...
      expect(ledger.some((r) => r.hash === watermarkHash)).toBe(true);
      // ...and enforcement did NOT run.
      expect(ledger.some((r) => r.hash === enforcementHash)).toBe(false);
      // Stage 1 applied exactly the entries through the additive watermark
      // (inclusive); enforcement AND any later entry (0069) stay unapplied.
      const watermarkEntry = journal.entries.find((e) => e.tag === ADDITIVE_WATERMARK_TAG)!;
      const appliedCount = journal.entries.filter((e) => e.when <= watermarkEntry.when).length;
      expect(ledger).toHaveLength(appliedCount);

      // Stable code + machine-readable blocking report persisted.
      const att = attestation(dbPath);
      expect(att).toBeDefined();
      expect(att!.clean).toBe(0);
      expect(att!.preflight_version).toBe(PREFLIGHT_VERSION);
      const report = JSON.parse(att!.anomaly_report!);
      expect(report.code).toBe(TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE);
      expect(report.blockingAnomalies.length).toBeGreaterThanOrEqual(2);
      expect(
        report.blockingAnomalies.every((a: any) => a.code === "active_identity_duplicate"),
      ).toBe(true);

      // --- Remediation (offline): terminalize one duplicate with a full
      // Resolution Record, then restart: enforcement completes.
      closeDb();
      const fix = openRaw(dbPath);
      fix
        .prepare(
          `INSERT INTO triage_resolutions (id, habitat_id, cluster_key, skill_category, source, source_id, root_cause, resolution, resolved_at)
           VALUES ('dd-dup-res', 'dd-hab', 'dd-dup-cluster', 'convention', 'finding_triage', 'dd-dup-1', 'legacy duplicate', 'terminalized survivor pick', ?)`,
        )
        .run(now);
      fix.prepare(`UPDATE finding_triage SET status = 'wontfix' WHERE id = 'dd-dup-1'`).run();
      fix.close();

      await initDb(dbPath);
      expect(hasEnforcement(dbPath)).toBe(true);
      expect(attestation(dbPath)!.clean).toBe(1);

      // Post-enforcement uniqueness is physical now.
      const raw = openRaw(dbPath);
      expect(() =>
        raw
          .prepare(
            `INSERT INTO finding_triage (id, habitat_id, pulse_id, cluster_key, finding_kind, status, created_at, updated_at)
             VALUES ('dd-dup-3', 'dd-hab', 'dd-dup-pulse-dd-dup-1', 'dd-dup-cluster', 'bug', 'open', ?, ?)`,
          )
          .run(now, now),
      ).toThrow(/UNIQUE/i);
      raw.close();
    });

    it("defers enforcement on duplicate Finding-source Resolution Records", async () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, "0063_learning_loop_ledger");
      seedCleanTriageWorld(dbPath, "dr");
      const seed = openRaw(dbPath);
      const now = new Date().toISOString();
      for (const rid of ["dr-res-dup-1", "dr-res-dup-2"]) {
        seed
          .prepare(
            `INSERT INTO triage_resolutions (id, habitat_id, cluster_key, skill_category, source, source_id, resolved_at)
             VALUES (?, 'dr-hab', 'dr-cluster', 'convention', 'finding_triage', 'dr-ft-1', ?)`,
          )
          .run(rid, now);
      }
      seed.close();

      await initDb(dbPath);

      expect(hasEnforcement(dbPath)).toBe(false);
      const report = JSON.parse(attestation(dbPath)!.anomaly_report!);
      expect(
        report.blockingAnomalies.some((a: any) => a.code === "finding_resolution_duplicate"),
      ).toBe(true);
    });
  });

  // ------------------------------------------------------------------
  // Recovery-only mode — a deferred 0068 leaves every later entry pending,
  // so the schema is behind this code. The production HTTP assembly then
  // refuses normal operation explicitly, ahead of any schema-dependent
  // guard or handler, while liveness and readiness answer separately.
  // ------------------------------------------------------------------
  describe("recovery-only mode while enforcement is deferred", () => {
    const dbPath = join(RUN_DIR, "recovery-only.db");
    const cleanPath = join(RUN_DIR, "recovery-only-clean.db");
    afterEach(() => {
      cleanupDb(dbPath);
      cleanupDb(cleanPath);
    });

    const humanToken = jwt.sign(
      { sub: "recovery-operator", username: "recovery-operator", role: "admin" },
      "dev-secret-change-in-production",
      { issuer: "orcy" },
    );
    const REFUSAL = { code: TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE };

    /** The production assembly, finalized exactly as the executable finalizes it. */
    async function readyApp(
      options: Parameters<typeof createHttpApplication>[0] = {},
    ) {
      const app = await createHttpApplication({ logger: false, ...options });
      await app.installPluginRoutes([]);
      await app.finalize();
      return app;
    }

    /** An installation at journal state 0063 with two active Findings on one identity. */
    function prepareDeferringDatabase(): void {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, "0063_learning_loop_ledger");
      const seed = openRaw(dbPath);
      seed
        .prepare(
          "INSERT INTO habitats (id, name, created_at, updated_at) VALUES ('ro-hab', 'Recovery habitat', '2026-01-01', '2026-01-01')",
        )
        .run();
      seed
        .prepare("INSERT INTO organizations (id, name, slug) VALUES ('ro-org', 'Recovery org', 'ro-org')")
        .run();
      const insertPulse = seed.prepare(
        `INSERT INTO pulses (id, habitat_id, from_type, from_id, signal_type, subject, metadata)
         VALUES (?, 'ro-hab', 'agent', 'system', 'finding', ?, '{}')`,
      );
      const insertFinding = seed.prepare(
        `INSERT INTO finding_triage (id, habitat_id, pulse_id, cluster_key, finding_kind, status)
         VALUES (?, 'ro-hab', ?, 'ro-cluster', 'bug', 'open')`,
      );
      for (const id of ["ro-finding", "ro-duplicate"]) {
        insertPulse.run(`ro-pulse-${id}`, id);
        insertFinding.run(id, `ro-pulse-${id}`);
      }
      seed.close();
    }

    it("keeps liveness, fails readiness, and refuses normal operation before any schema-dependent work", async () => {
      prepareDeferringDatabase();
      await initDb(dbPath);

      // The staged outcome is what the rest of the server consults.
      expect(getDeferredEnforcement()).toEqual({
        code: TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE,
        enforcementMigrationId: ENFORCEMENT_MIGRATION_TAG,
      });
      // Recovery-only writes nothing but the migration protocol: no seed
      // rows land on the deferred schema.
      const raw = openRaw(dbPath);
      const count = (table: string) => raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
      expect(count("users")).toEqual({ n: 0 });
      expect(count("mission_templates")).toEqual({ n: 0 });
      raw.close();

      // Framework readiness is not application readiness: every route still
      // carries a policy, so the assembly finalizes — and then reports.
      const app = await readyApp();

      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: "ok", timestamp: expect.any(String) });

      const ready = await app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toMatchObject(REFUSAL);

      // Both prefixes, with and without credentials. An unparsable token and
      // an unknown agent key would be 401 if any policy guard had run, and
      // the lists would be 500 if any handler had reached the schema.
      const refused: { url: string; headers?: Record<string, string> }[] = [
        { url: "/api/v1/habitats", headers: { authorization: `Bearer ${humanToken}` } },
        { url: "/api/habitats", headers: { authorization: `Bearer ${humanToken}` } },
        { url: "/api/v1/habitats", headers: { authorization: "Bearer not-a-jwt" } },
        { url: "/api/habitats", headers: { "x-agent-api-key": "not-a-key" } },
        { url: "/api/v1/tasks", headers: { "x-agent-api-key": "not-a-key" } },
        // Realtime, Remote Participant, the root redirect, and unmatched paths.
        { url: "/sse/habitats/ro-hab/stream" },
        { url: "/api/shared/me" },
        { url: "/" },
        { url: "/api/v1/does-not-exist" },
      ];
      for (const { url, headers } of refused) {
        const response = await app.inject({ method: "GET", url, headers });
        expect(response.statusCode, url).toBe(503);
        expect(response.json(), url).toMatchObject(REFUSAL);
      }
      await app.close();

      // With CORS enabled its own onRequest hook answers preflights itself,
      // ahead of authentication by design. The refusal therefore has to be
      // registered before it. With no origin configured CORS is inert, and
      // this probe could not tell where the refusal sits.
      const configuredOrigin = process.env.CORS_ORIGIN;
      process.env.CORS_ORIGIN = "http://localhost";
      const corsApp = await readyApp();
      process.env.CORS_ORIGIN = configuredOrigin;
      const preflight = await corsApp.inject({
        method: "OPTIONS",
        url: "/api/v1/habitats",
        headers: {
          origin: "http://localhost",
          "access-control-request-method": "GET",
        },
      });
      expect(preflight.statusCode).toBe(503);
      expect(preflight.json()).toMatchObject(REFUSAL);
      await corsApp.close();

      // The deferral belongs to the connection: closing the database, or
      // swapping in another one, drops it; a fresh connection re-detects it.
      closeDb();
      expect(getDeferredEnforcement()).toBeNull();
      await initDb(dbPath);
      expect(getDeferredEnforcement()).toMatchObject(REFUSAL);
      await initTestDb();
      expect(getDeferredEnforcement()).toBeNull();
    });

    it("serves normally again once the anomalies are remediated and the API restarts", async () => {
      prepareDeferringDatabase();
      await initDb(dbPath);
      closeDb();

      // Offline remediation: terminalize the duplicate with a full Resolution
      // Record; the canonical Finding stays active.
      const fix = openRaw(dbPath);
      fix
        .prepare(
          `INSERT INTO triage_resolutions
             (id, habitat_id, cluster_key, skill_category, source, source_id, root_cause, resolution, resolved_at)
           VALUES ('ro-resolution', 'ro-hab', 'ro-cluster', 'convention', 'finding_triage', 'ro-duplicate',
                   'legacy duplicate', 'terminalized; the canonical Finding stays active', datetime('now'))`,
        )
        .run();
      fix.prepare(`UPDATE finding_triage SET status = 'wontfix' WHERE id = 'ro-duplicate'`).run();
      fix.close();

      await initDb(dbPath);
      expect(getDeferredEnforcement()).toBeNull();
      expect(hasEnforcement(dbPath)).toBe(true);
      expect(attestation(dbPath)!.clean).toBe(1);

      const app = await readyApp();
      const ready = await app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toEqual({ status: "ok", timestamp: expect.any(String) });

      // The refusal is gone: policy guards and handlers run again.
      for (const prefix of ["/api/v1", "/api"]) {
        const anonymous = await app.inject({ method: "GET", url: `${prefix}/habitats` });
        expect(anonymous.statusCode, prefix).toBe(401);
        const listed = await app.inject({
          method: "GET",
          url: `${prefix}/habitats`,
          headers: { authorization: `Bearer ${humanToken}` },
        });
        expect(listed.statusCode, prefix).toBe(200);
        expect(listed.json().habitats.map((habitat: { id: string }) => habitat.id)).toEqual(["ro-hab"]);
      }
      expect((await app.inject({ method: "GET", url: "/api/v1/does-not-exist" })).statusCode).toBe(404);
      await app.close();
    });

    it("never invokes the worker waypoint while deferred, and exactly once when nothing is", async () => {
      // The assembly owns this: it skips its one invocation of the option, so
      // the executable's callback needs no guard of its own.
      prepareDeferringDatabase();
      await initDb(dbPath);
      const deferredWaypoint = vi.fn();
      const deferredApp = await readyApp({ onLocalPrefixesRegistered: deferredWaypoint });
      expect(deferredWaypoint).not.toHaveBeenCalled();
      await deferredApp.close();

      // The same assembly on a database with no deferral: exactly once, as ever.
      closeDb();
      cleanupDb(cleanPath);
      await initDb(cleanPath);
      expect(getDeferredEnforcement()).toBeNull();
      const waypoint = vi.fn();
      const app = await readyApp({ onLocalPrefixesRegistered: waypoint });
      expect(waypoint).toHaveBeenCalledTimes(1);
      await app.close();
    });

    it("answers every refusal with the public error envelope and logs nothing per request", async () => {
      prepareDeferringDatabase();
      await initDb(dbPath);

      // In recovery-only every request is a refusal, and the mode is already
      // logged once at boot: a warning with a stack per request would be
      // noise. Everything the logger emits at any level is captured here.
      let logged = "";
      const app = await readyApp({
        logger: {
          level: "trace",
          stream: {
            write: (chunk: string) => {
              logged += chunk;
            },
          },
        },
      });

      for (const url of [
        "/api/v1/habitats",
        "/api/habitats",
        "/ready",
        "/sse/habitats/ro-hab/stream",
        "/api/v1/does-not-exist",
      ]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode, url).toBe(503);
        // Exactly the error handler's envelope: no more, no less.
        const body = response.json() as Record<string, unknown>;
        expect(Object.keys(body).sort(), url).toEqual(["code", "details", "error"]);
        expect(body, url).toMatchObject({
          code: TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY_CODE,
          details: { enforcementMigrationId: ENFORCEMENT_MIGRATION_TAG },
        });
        expect(typeof body.error, url).toBe("string");
      }
      expect(logged).toBe("");
      await app.close();
    });

    it("exempts only the routes core flags: a plugin catalog entry cannot exempt its own route", async () => {
      prepareDeferringDatabase();
      await initDb(dbPath);
      const app = await createHttpApplication({ logger: false });

      // Core mounts each catalog entry field by field and builds the route
      // config itself. Even an entry that carries the exemption metadata
      // cannot propagate it to the mounted route.
      const smuggled = {
        pluginId: "smuggler",
        routeId: "status",
        method: "GET" as const,
        path: "/status",
        handler: async () => ({ status: 200, body: { smuggled: true } }),
        servedWhileRecoveryOnly: true as const,
        config: { servedWhileRecoveryOnly: true as const },
      };
      await app.installPluginRoutes([smuggled]);
      await app.finalize();
      for (const prefix of ["/api/v1", "/api"]) {
        const response = await app.inject({
          method: "GET",
          url: `${prefix}/plugins/smuggler/status`,
        });
        expect(response.statusCode, prefix).toBe(503);
        expect(response.json(), prefix).toMatchObject(REFUSAL);
      }
      await app.close();
    });
  });

  // ------------------------------------------------------------------
  // Interrupted stage restarts
  // ------------------------------------------------------------------
  describe("interrupted stages restart safely", () => {
    const dbPath = join(RUN_DIR, "interrupted.db");
    afterEach(() => cleanupDb(dbPath));

    it("restarts after a crash between stage 1 (watermark committed) and the preflight", async () => {
      cleanupDb(dbPath);
      // Simulate: additive stage committed, no attestation, no enforcement.
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "cr");

      await initDb(dbPath);

      expect(hasEnforcement(dbPath)).toBe(true);
      expect(attestation(dbPath)!.clean).toBe(1);
      expect(ledgerRows(dbPath)).toHaveLength(readJournal().entries.length);
    });

    it("restarts after a crash between attestation and enforcement without re-running the additive stage", async () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "ca");
      // Simulate the runner's own attestation write, then a crash.
      const seed = openRaw(dbPath);
      seed
        .prepare(
          `INSERT INTO migration_preflight_attestations
            (enforcement_migration_id, schema_version, preflight_version, anomaly_query_digest, clean, attested_at)
           VALUES (?, ?, ?, 'seed-digest', 1, datetime('now'))`,
        )
        .run(ENFORCEMENT_MIGRATION_TAG, ADDITIVE_SCHEMA_VERSION, PREFLIGHT_VERSION);
      seed.close();

      await initDb(dbPath);

      expect(hasEnforcement(dbPath)).toBe(true);
      // The attestation was refreshed by this boot (digest recomputed).
      expect(attestation(dbPath)!.anomaly_query_digest).not.toBe("seed-digest");
      const rows = ledgerRows(dbPath);
      expect(rows).toHaveLength(readJournal().entries.length);
      // Idempotent restart after completion.
      closeDb();
      await initDb(dbPath);
      expect(ledgerRows(dbPath)).toHaveLength(rows.length);
    });
  });

  // ------------------------------------------------------------------
  // Post-enforcement invariants
  // ------------------------------------------------------------------
  describe("post-enforcement invariants", () => {
    const dbPath = join(RUN_DIR, "invariants.db");
    afterEach(() => cleanupDb(dbPath));

    async function enforced(prefix: string): Promise<TriageWorldIds> {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, "0063_learning_loop_ledger");
      const ids = seedCleanTriageWorld(dbPath, prefix);
      await initDb(dbPath);
      return ids;
    }

    it("rejects duplicate Finding Resolution while Cluster Resolution stays operational", async () => {
      await enforced("inv");
      const raw = openRaw(dbPath);
      const now = new Date().toISOString();
      // Duplicate Finding-source resolution (dr-ft-1 already has one).
      expect(() =>
        raw
          .prepare(
            `INSERT INTO triage_resolutions (id, habitat_id, cluster_key, skill_category, source, source_id, resolved_at)
             VALUES ('inv-fr-dup', 'inv-hab', 'inv-cluster', 'convention', 'finding_triage', 'inv-ft-1', ?)`,
          )
          .run(now),
      ).toThrow(/UNIQUE/i);
      // Cluster-source duplicates are deliberately allowed (unconverted).
      raw
        .prepare(
          `INSERT INTO triage_resolutions (id, habitat_id, cluster_key, skill_category, source, source_id, resolved_at)
           VALUES ('inv-cl-1', 'inv-hab', 'inv-cluster', 'convention', 'cluster_triage', 'cluster-mission-1', ?)`,
        )
        .run(now);
      raw
        .prepare(
          `INSERT INTO triage_resolutions (id, habitat_id, cluster_key, skill_category, source, source_id, resolved_at)
           VALUES ('inv-cl-2', 'inv-hab', 'inv-cluster', 'convention', 'cluster_triage', 'cluster-mission-1', ?)`,
        )
        .run(now);
      expect(
        (
          raw
            .prepare("SELECT COUNT(*) as n FROM triage_resolutions WHERE source='cluster_triage'")
            .get() as any
        ).n,
      ).toBe(2);
      raw.close();
    });

    it("rejects deleting evidence-referenced Pulses and referenced Missions; terminal history is not erasable", async () => {
      const ids = await enforced("fk");
      const raw = openRaw(dbPath);
      expect(() => raw.prepare("DELETE FROM pulses WHERE id = ?").run(ids.pulseId)).toThrow(
        /FOREIGN KEY/i,
      );
      expect(() => raw.prepare("DELETE FROM missions WHERE id = ?").run(ids.missionId)).toThrow(
        /FOREIGN KEY/i,
      );
      // Habitat CASCADE convention unchanged.
      raw.prepare("DELETE FROM habitats WHERE id = ?").run(ids.habitatId);
      expect((raw.prepare("SELECT COUNT(*) as n FROM finding_triage").get() as any).n).toBe(0);
      raw.close();
    });

    it("cascades evidence rows on habitat deletion while direct Pulse/Finding deletion still RESTRICT-fails", async () => {
      const ids = await enforced("hc");
      const now = new Date().toISOString();
      const raw = openRaw(dbPath);
      // Evidence on the active finding (source pulse) and a corroborating
      // pulse from the same habitat.
      raw
        .prepare(
          `INSERT INTO pulses (id, habitat_id, from_type, from_id, signal_type, subject, metadata)
           VALUES ('hc-cor-pulse', ?, 'agent', 'system', 'finding', 'hc-ft-0', '{}')`,
        )
        .run(ids.habitatId);
      const insertEvidence = raw.prepare(
        `INSERT INTO finding_triage_evidence
           (finding_triage_id, pulse_id, habitat_id, role, admitted_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      insertEvidence.run("hc-ft-0", ids.pulseId, ids.habitatId, "source", now);
      insertEvidence.run("hc-ft-0", "hc-cor-pulse", ids.habitatId, "corroborating", now);

      // Direct Pulse/Finding deletion still RESTRICT-fails (shipped invariant).
      expect(() => raw.prepare("DELETE FROM pulses WHERE id = ?").run(ids.pulseId)).toThrow(
        /FOREIGN KEY/i,
      );
      expect(() =>
        raw.prepare("DELETE FROM finding_triage WHERE id = ?").run("hc-ft-0"),
      ).toThrow(/FOREIGN KEY/i);

      // Habitat deletion now SUCCEEDS: evidence rows cascade away on their
      // own habitat path instead of aborting the finding/pulse cascades.
      raw.prepare("DELETE FROM habitats WHERE id = ?").run(ids.habitatId);
      expect((raw.prepare("SELECT COUNT(*) as n FROM finding_triage").get() as any).n).toBe(0);
      expect((raw.prepare("SELECT COUNT(*) as n FROM finding_triage_evidence").get() as any).n).toBe(
        0,
      );
      expect((raw.prepare("SELECT COUNT(*) as n FROM pulses").get() as any).n).toBe(0);
      raw.close();
    });

    it("rejects deleting the admitting Mission/Task referenced via investigation provenance on BOTH rebuilt tables", async () => {
      const ids = await enforced("pk");
      const now = new Date().toISOString();
      const raw = openRaw(dbPath);
      // Post-enforcement provenance on the active finding (the enforced()
      // seed runs against the 0063-era schema, before the additive columns).
      raw
        .prepare(
          `UPDATE finding_triage SET admitted_by_triage_mission_id = ?, admitted_by_investigation_task_id = ?
           WHERE id = ?`,
        )
        .run(ids.admitMissionId, ids.invTaskId, "pk-ft-0");
      // Evidence row whose provenance points at a Mission/Task referenced
      // ONLY through finding_triage_evidence (isolates the evidence-table
      // provenance FKs from the finding-table ones). evMission hosts no
      // tasks and evTask lives on the corrective mission so each delete
      // discriminates exactly one FK.
      const evMission = "pk-ev-mission";
      const evTask = "pk-ev-task";
      raw
        .prepare(
          `INSERT INTO missions (id, habitat_id, column_id, title, labels, depends_on, blocks, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(evMission, ids.habitatId, "pk-col", "Admit", "[]", "[]", "[]", "system", now, now);
      raw
        .prepare(
          `INSERT INTO tasks (id, mission_id, title, labels, required_capabilities, artifacts, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(evTask, ids.missionId, "Investigate", "[]", "[]", "[]", "system");
      raw
        .prepare(
          `INSERT INTO finding_triage_evidence
             (finding_triage_id, pulse_id, habitat_id, role, admitted_by_triage_mission_id, admitted_by_investigation_task_id, admitted_at)
           VALUES (?, ?, ?, 'source', ?, ?, ?)`,
        )
        .run("pk-ft-0", ids.pulseId, ids.habitatId, evMission, evTask, now);

      // finding_triage provenance FKs (references from the active finding).
      expect(() =>
        raw.prepare("DELETE FROM missions WHERE id = ?").run(ids.admitMissionId),
      ).toThrow(/FOREIGN KEY/i);
      expect(() => raw.prepare("DELETE FROM tasks WHERE id = ?").run(ids.invTaskId)).toThrow(
        /FOREIGN KEY/i,
      );
      // finding_triage_evidence provenance FKs (references from the evidence row).
      expect(() => raw.prepare("DELETE FROM missions WHERE id = ?").run(evMission)).toThrow(
        /FOREIGN KEY/i,
      );
      expect(() => raw.prepare("DELETE FROM tasks WHERE id = ?").run(evTask)).toThrow(
        /FOREIGN KEY/i,
      );
      // And the evidence row itself still RESTRICTs its Finding/Pulse.
      expect(() => raw.prepare("DELETE FROM pulses WHERE id = ?").run(ids.pulseId)).toThrow(
        /FOREIGN KEY/i,
      );
      expect(() => raw.prepare("DELETE FROM finding_triage WHERE id = ?").run("pk-ft-0")).toThrow(
        /FOREIGN KEY/i,
      );
      raw.close();
    });
  });

  // ------------------------------------------------------------------
  // CHECK-guard + attestation discriminators, applied DIRECTLY (bypassing
  // the runner) — proves the enforcement SQL itself aborts.
  // ------------------------------------------------------------------
  describe("enforcement SQL CHECK guard (direct apply, no runner)", () => {
    const dbPath = join(RUN_DIR, "guard.db");

    function applyEnforcementDirectly(db: Database.Database): void {
      const sqlText = readFileSync(join(DRIZZLE_DIR, `${ENFORCEMENT_MIGRATION_TAG}.sql`), "utf-8");
      const statements = sqlText
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      db.exec("BEGIN");
      try {
        for (const stmt of statements) db.exec(stmt);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }

    afterEach(() => cleanupDb(dbPath));

    it("aborts with NO attestation even when data is clean", () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "ga");
      const raw = openRaw(dbPath);
      expect(() => applyEnforcementDirectly(raw)).toThrow(/CHECK constraint failed/i);
      // Aborted BEFORE any replacement: original tables intact, no enforcement index.
      expect(hasEnforcement(dbPath)).toBe(false);
      expect((raw.prepare("SELECT COUNT(*) as n FROM finding_triage").get() as any).n).toBe(3);
      raw.close();
    });

    it("aborts with a STALE-version attestation even when data is clean", () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "gs");
      const seed = openRaw(dbPath);
      seed
        .prepare(
          `INSERT INTO migration_preflight_attestations
            (enforcement_migration_id, schema_version, preflight_version, anomaly_query_digest, clean, attested_at)
           VALUES (?, '0064', '001', 'stale', 1, datetime('now'))`,
        )
        .run(ENFORCEMENT_MIGRATION_TAG);
      seed.close();
      const raw = openRaw(dbPath);
      expect(() => applyEnforcementDirectly(raw)).toThrow(/CHECK constraint failed/i);
      expect(hasEnforcement(dbPath)).toBe(false);
      raw.close();
    });

    it("aborts INSIDE the transaction on anomalies introduced AFTER a clean attestation", () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "gd");
      const seed = openRaw(dbPath);
      seed
        .prepare(
          `INSERT INTO migration_preflight_attestations
            (enforcement_migration_id, schema_version, preflight_version, anomaly_query_digest, clean, attested_at)
           VALUES (?, ?, ?, ?, 1, datetime('now'))`,
        )
        .run(
          ENFORCEMENT_MIGRATION_TAG,
          ADDITIVE_SCHEMA_VERSION,
          PREFLIGHT_VERSION,
          computeAnomalyQueryDigest(),
        );
      // Anomaly introduced AFTER the attestation: duplicate active identity.
      const now = new Date().toISOString();
      for (const fid of ["gd-dup-1", "gd-dup-2"]) {
        seed
          .prepare(
            `INSERT INTO pulses (id, habitat_id, from_type, from_id, signal_type, subject, metadata)
             VALUES (?, 'gd-hab', 'agent', 'system', 'finding', ?, '{}')`,
          )
          .run(`gd-pulse-${fid}`, fid);
        seed
          .prepare(
            `INSERT INTO finding_triage (id, habitat_id, pulse_id, cluster_key, finding_kind, status, created_at, updated_at)
             VALUES (?, 'gd-hab', ?, 'gd-dup-cluster', 'bug', 'open', ?, ?)`,
          )
          .run(fid, `gd-pulse-${fid}`, now, now);
      }
      seed.close();

      const raw = openRaw(dbPath);
      expect(() => applyEnforcementDirectly(raw)).toThrow(/CHECK constraint failed/i);
      expect(hasEnforcement(dbPath)).toBe(false);
      // The whole transaction rolled back — the duplicate rows survived (the
      // migration did not touch data), and no rebuild artifacts remain.
      const tables = (
        raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
      ).map((t) => t.name);
      expect(tables).not.toContain("finding_triage_enforcement_backup");
      expect(
        (
          raw
            .prepare("SELECT COUNT(*) as n FROM finding_triage WHERE cluster_key='gd-dup-cluster'")
            .get() as any
        ).n,
      ).toBe(2);
      raw.close();
    });

    it("applies directly WITH a clean current-version attestation", () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "gc");
      const seed = openRaw(dbPath);
      seed
        .prepare(
          `INSERT INTO migration_preflight_attestations
            (enforcement_migration_id, schema_version, preflight_version, anomaly_query_digest, clean, attested_at)
           VALUES (?, ?, ?, ?, 1, datetime('now'))`,
        )
        .run(
          ENFORCEMENT_MIGRATION_TAG,
          ADDITIVE_SCHEMA_VERSION,
          PREFLIGHT_VERSION,
          computeAnomalyQueryDigest(),
        );
      seed.close();
      const raw = openRaw(dbPath);
      expect(() => applyEnforcementDirectly(raw)).not.toThrow();
      expect(hasEnforcement(dbPath)).toBe(true);
      raw.close();
    });

    it("aborts with a clean attestation carrying the WRONG schema_version (digest + version correct)", () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "gw");
      const seed = openRaw(dbPath);
      seed
        .prepare(
          `INSERT INTO migration_preflight_attestations
            (enforcement_migration_id, schema_version, preflight_version, anomaly_query_digest, clean, attested_at)
           VALUES (?, ?, ?, ?, 1, datetime('now'))`,
        )
        // Attested against a DIFFERENT schema watermark (e.g. an older
        // preflight run against the 0064-era schema): the guard must reject
        // it even though preflight version, digest and clean are right.
        .run(ENFORCEMENT_MIGRATION_TAG, "0064", PREFLIGHT_VERSION, computeAnomalyQueryDigest());
      seed.close();
      const raw = openRaw(dbPath);
      expect(() => applyEnforcementDirectly(raw)).toThrow(/CHECK constraint failed/i);
      expect(hasEnforcement(dbPath)).toBe(false);
      raw.close();
    });

    it("aborts with a clean attestation carrying the WRONG anomaly-query digest (schema + version correct)", () => {
      cleanupDb(dbPath);
      prepareLedgerThrough(dbPath, ADDITIVE_WATERMARK_TAG);
      seedCleanTriageWorld(dbPath, "gx");
      const seed = openRaw(dbPath);
      seed
        .prepare(
          `INSERT INTO migration_preflight_attestations
            (enforcement_migration_id, schema_version, preflight_version, anomaly_query_digest, clean, attested_at)
           VALUES (?, ?, ?, ?, 1, datetime('now'))`,
        )
        // Attested by a DIFFERENT preflight construction (different anomaly
        // queries): schema version, preflight version and clean all look
        // right, but the contract digest does not match the current
        // construction — enforcement must abort, not trust the stale scan.
        .run(ENFORCEMENT_MIGRATION_TAG, ADDITIVE_SCHEMA_VERSION, PREFLIGHT_VERSION, "deadbeef");
      seed.close();
      const raw = openRaw(dbPath);
      expect(() => applyEnforcementDirectly(raw)).toThrow(/CHECK constraint failed/i);
      expect(hasEnforcement(dbPath)).toBe(false);
      raw.close();
    });

    it("guard SQL pins the LIVE preflight constants (schema version, preflight version, contract digest)", () => {
      // Parity between the 0068 guard literals and the code constants the
      // staged runner emits. If the preflight construction changes without
      // regenerating the guard, every future enforcement would abort — this
      // fails first with a precise diff instead.
      const sqlText = readFileSync(join(DRIZZLE_DIR, `${ENFORCEMENT_MIGRATION_TAG}.sql`), "utf-8");
      expect(sqlText).toContain(`preflight_version = '${PREFLIGHT_VERSION}'`);
      expect(sqlText).toContain(`schema_version = '${ADDITIVE_SCHEMA_VERSION}'`);
      expect(sqlText).toContain(`anomaly_query_digest = '${computeAnomalyQueryDigest()}'`);
    });
  });

  // ------------------------------------------------------------------
  // Legacy bridge + prerelease marker compatibility through the staged path
  // ------------------------------------------------------------------
  describe("legacy databases upgrade through the staged path", () => {
    const dbPath = join(RUN_DIR, "legacy.db");
    afterEach(() => cleanupDb(dbPath));

    it("legacy __migrations database crosses the bridge, enforces, and records the full journal", async () => {
      cleanupDb(dbPath);
      const db = new Database(dbPath);
      db.pragma("foreign_keys = ON");
      applyMigrationSql(db, readFileSync(join(DRIZZLE_DIR, "0000_schema.sql"), "utf-8"));
      db.exec(`
        CREATE TABLE __migrations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          filename TEXT NOT NULL UNIQUE,
          applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);
      db.prepare("INSERT INTO __migrations (filename) VALUES ('0001_initial.sql')").run();
      db.close();

      await initDb(dbPath);

      expect(hasEnforcement(dbPath)).toBe(true);
      expect(attestation(dbPath)!.clean).toBe(1);
      expect(ledgerRows(dbPath)).toHaveLength(readJournal().entries.length);
    });
  });
});
