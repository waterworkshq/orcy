import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { initDb, getDb } from "../packages/api/src/db/index.js";
import { agents } from "../packages/api/src/db/schema/agent.js";
import { habitats } from "../packages/api/src/db/schema/habitat.js";
import { createHabitat } from "../packages/api/src/services/habitatService.js";
import { createMission } from "../packages/api/src/services/missionService.js";
import { createTask } from "../packages/api/src/services/taskService.js";
import { createAgent } from "../packages/api/src/services/agentService.js";
import { applyDevDbMigrationDisposition, canonicalDevDbPath } from "./dev-db-path.mjs";

interface SeededData {
  agents: string[];
  hasHabitat: boolean;
}

function releaseSeedLock(lockPath: string): void {
  try {
    if (readFileSync(lockPath, "utf8").trim() === String(process.pid)) unlinkSync(lockPath);
  } catch {
    // Lock already gone.
  }
}

function acquireSeedLock(lockPath: string): () => void {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      const release = () => releaseSeedLock(lockPath);
      process.once("exit", release);
      return () => {
        process.removeListener("exit", release);
        release();
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      let owner = NaN;
      try {
        owner = Number(readFileSync(lockPath, "utf8").trim());
      } catch {
        // Racing cleanup; retry.
      }
      let ownerAlive = false;
      if (Number.isInteger(owner) && owner > 0) {
        try {
          process.kill(owner, 0);
          ownerAlive = true;
        } catch (killError) {
          ownerAlive = (killError as NodeJS.ErrnoException)?.code === "EPERM";
        }
      }
      if (ownerAlive) {
        throw new Error(
          `another seed is already running for ${lockPath.replace(/\.seed\.lock$/, "")} (pid ${owner})`,
          { cause: error },
        );
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Another run cleaned it up first.
      }
    }
  }
  throw new Error(`could not acquire seed lock ${lockPath}`);
}

async function readExistingSeededData(dbPath: string): Promise<SeededData | null> {
  if (!existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const existing = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const agentRows = existing
        .prepare("SELECT name FROM agents WHERE name IN ('claude-dev', 'codex-dev')")
        .all() as Array<{ name: string }>;
      const habitatRows = existing
        .prepare("SELECT name FROM habitats WHERE name = 'Sprint 24'")
        .all() as unknown[];
      return { agents: agentRows.map((row) => row.name), hasHabitat: habitatRows.length > 0 };
    } finally {
      existing.close();
    }
  } catch {
    // Missing schema/corrupt/unreadable file: let initDb handle (and report) it.
    return null;
  }
}

function refuseSeededData(dbPath: string, seeded: SeededData, afterInit: boolean): void {
  const parts: string[] = [];
  if (seeded.agents.length > 0) {
    parts.push(`seeded agents (${[...new Set(seeded.agents)].join(", ")})`);
  }
  if (seeded.hasHabitat) parts.push('seeded habitat "Sprint 24"');
  if (parts.length === 0) return;
  const state = afterInit
    ? "initDb already ran before this backstop check, so migrations/default rows may have been applied."
    : "the database was not modified by this run.";
  console.error(
    `ERROR: ${dbPath} already contains ${parts.join(" and ")}; refusing to seed again — ${state} ` +
      "Reset the development database first for a fresh seed.",
  );
  process.exit(1);
}

async function seed() {
  // Explicit DB_PATH always wins (tests and one-off databases); unset defaults to
  // the repository-local development database, never the installed ~/.orcy/orcy.db.
  const explicitDbPath = process.env.DB_PATH;
  if (explicitDbPath === "") {
    console.error("ERROR: DB_PATH must not be empty (unset it to seed the canonical development database).");
    process.exit(1);
  }
  const dbPath = explicitDbPath ?? canonicalDevDbPath;
  if (dbPath === canonicalDevDbPath) applyDevDbMigrationDisposition();
  const releaseLock = acquireSeedLock(`${dbPath}.seed.lock`);
  try {
    await seedDatabase(dbPath);
  } finally {
    releaseLock();
  }
}

async function seedDatabase(dbPath: string) {
  const existingSeeded = await readExistingSeededData(dbPath);
  if (existingSeeded) refuseSeededData(dbPath, existingSeeded, false);
  await initDb(dbPath);
  const db = getDb();
  console.log(`Using database: ${dbPath}`);

  const seededAgents = db
    .select({ name: agents.name })
    .from(agents)
    .all()
    .map((row) => row.name)
    .filter((name) => name === "claude-dev" || name === "codex-dev");
  const seededHabitat = db
    .select({ name: habitats.name })
    .from(habitats)
    .all()
    .some((row) => row.name === "Sprint 24");
  refuseSeededData(dbPath, { agents: seededAgents, hasHabitat: seededHabitat }, true);

  const { habitat, columns } = createHabitat({
    name: "Sprint 24",
    description: "Q2 2026 Sprint - Agent Kanban development",
    defaultColumns: true,
  });

  console.log(`Created habitat: ${habitat.name} (${habitat.id})`);
  console.log(`Created ${columns.length} columns:`);
  columns.forEach((c: { name: string; id: string }) => console.log(`  - ${c.name} (${c.id})`));

  const backlogColumn = columns.find(
    (c: { name: string }) => c.name === "Backlog" || c.name === "Todo",
  )!;

  const mission = createMission({
    habitatId: habitat.id,
    columnId: backlogColumn.id,
    title: "Phase 1 — Core Platform",
    description: "Build the foundational monorepo, task lifecycle, MCP server, and kanban UI.",
    priority: "high",
    labels: ["phase-1"],
    createdBy: "system",
  });

  console.log(`Created mission: ${mission.title} (${mission.id})`);

  const tasks = [
    {
      title: "Set up project monorepo structure",
      description:
        "Initialize pnpm workspaces with api, ui, and mcp packages. Configure TypeScript, ESLint, and build tooling.",
      priority: "high" as const,
      labels: ["setup", "devops"],
      requiredDomain: "devops",
    },
    {
      title: "Implement task state machine",
      description:
        "Build the core task lifecycle state machine with all transitions: pending→claimed→in_progress→submitted→approved→done. Include rejection handling.",
      priority: "critical" as const,
      labels: ["backend", "core"],
      requiredDomain: "backend",
    },
    {
      title: "Build atomic task claiming with SQLite",
      description:
        "Implement transaction-based atomic claiming using BEGIN IMMEDIATE + SELECT FOR UPDATE. Ensure zero double-claims under concurrent load.",
      priority: "critical" as const,
      labels: ["backend", "database"],
      requiredDomain: "backend",
    },
    {
      title: "Create MCP server with all 6 tools",
      description:
        "Build the MCP stdio server with orcy_list_tasks, orcy_claim_task, orcy_update_task_status, orcy_submit_task, orcy_get_task_context, orcy_release_task, and orcy_heartbeat tools.",
      priority: "high" as const,
      labels: ["backend", "mcp"],
      requiredDomain: "backend",
    },
    {
      title: "Design database schema for all entities",
      description:
        "Design SQLite schema for habitats, columns, missions, tasks, agents, task_events, and task_dependencies. Include all indexes and foreign keys.",
      priority: "high" as const,
      labels: ["backend", "database"],
      requiredDomain: "backend",
    },
    {
      title: "Implement SSE real-time habitat updates",
      description:
        "Add Server-Sent Events endpoint for real-time habitat updates. Publish task.created, task.moved, task.claimed, task.updated events.",
      priority: "medium" as const,
      labels: ["backend", "frontend"],
      requiredDomain: "frontend",
    },
    {
      title: "Build React kanban board UI",
      description:
        "Create the React kanban board with drag-and-drop using dnd-kit. Columns, task cards, task detail panel, and agent status indicators.",
      priority: "high" as const,
      labels: ["frontend", "ui"],
      requiredDomain: "frontend",
    },
    {
      title: "Write Phase 1 unit tests",
      description:
        "Write vitest unit tests for: state machine transitions, atomic claim race conditions, invalid transition rejection, event audit logging.",
      priority: "medium" as const,
      labels: ["testing", "backend"],
      requiredDomain: "backend",
    },
    {
      title: "Create agent skill template (SKILL.md)",
      description:
        "Write the SKILL.md template for Claude Code / Codex / OpenCode agents. Include startup sequence, task claiming rules, MCP tool usage examples.",
      priority: "low" as const,
      labels: ["docs"],
      requiredDomain: null,
    },
  ];

  const createdTasks: Array<{ id: string; title: string }> = [];
  for (const taskInput of tasks) {
    const task = createTask({
      missionId: mission.id,
      ...taskInput,
      createdBy: "system",
    });
    createdTasks.push({ id: task.id, title: task.title });
    console.log(`Created task: ${task.title} (${task.priority})`);
  }

  createTask({
    missionId: mission.id,
    title: "Implement stale task detection background job",
    description:
      "Build background job that runs every 60 seconds to detect and release tasks that have been idle for more than 30 minutes.",
    priority: "high",
    labels: ["backend", "core"],
    requiredDomain: "backend",
    createdBy: "system",
  });

  const { agent: agent1, plainApiKey: key1 } = createAgent({
    name: "claude-dev",
    type: "claude-code",
    domain: "backend",
    capabilities: ["typescript", "nodejs", "react", "sql"],
  });

  const { agent: agent2, plainApiKey: key2 } = createAgent({
    name: "codex-dev",
    type: "codex",
    domain: "frontend",
    capabilities: ["typescript", "react", "css", "html"],
  });

  console.log("\nAgents created:");
  console.log(`  ${agent1.name} (${agent1.type}) - domain: ${agent1.domain}`);
  console.log(`  ${agent2.name} (${agent2.type}) - domain: ${agent2.domain}`);

  console.log("\nAPI Keys (save these - shown only once):");
  console.log(`  ${agent1.name}: ${key1}`);
  console.log(`  ${agent2.name}: ${key2}`);

  console.log("\nSeed complete!");
  console.log(`Habitat ID: ${habitat.id}`);
  console.log(`API running at: http://127.0.0.1:${process.env.PORT ?? "3000"}`);
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
