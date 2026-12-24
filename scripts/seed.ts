import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { initDb, getDb } from "../packages/api/src/db/index.js";
import { agents } from "../packages/api/src/db/schema/agent.js";
import { habitats } from "../packages/api/src/db/schema/habitat.js";
import { createHabitat } from "../packages/api/src/services/habitatService.js";
import { createMission } from "../packages/api/src/services/missionService.js";
import { createTask } from "../packages/api/src/services/taskService.js";
import { createAgent } from "../packages/api/src/services/agentService.js";
import { canonicalDevDbPath, migrateLegacyDevDb, withDevDbLock } from "./dev-db-path.mjs";

async function seed() {
  // Explicit DB_PATH always wins (tests and one-off databases); unset defaults to
  // the repository-local development database, never the installed ~/.orcy/orcy.db.
  const explicitDbPath = process.env.DB_PATH;
  if (explicitDbPath === "") {
    throw new Error("DB_PATH must not be empty (unset it to seed the canonical development database).");
  }
  const dbPath = explicitDbPath ?? canonicalDevDbPath;
  const absDbPath = resolve(dbPath);
  if (explicitDbPath && !existsSync(dirname(dbPath))) {
    throw new Error(`database directory does not exist: ${dirname(dbPath)}`);
  }
  await withDevDbLock(absDbPath, async () => {
    if (absDbPath === canonicalDevDbPath) migrateLegacyDevDb();
    await initDb(dbPath);
    const db = getDb();
    console.log(`Using database: ${dbPath}`);

    // Fail-closed preflight before any seed write: a second or concurrent run against
    // seeded rows must leave habitat/mission/task/agent counts unchanged.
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
    const seededData: string[] = [];
    if (seededAgents.length > 0) seededData.push(`seeded agents (${[...new Set(seededAgents)].join(", ")})`);
    if (seededHabitat) seededData.push('seeded habitat "Sprint 24"');
    if (seededData.length > 0) {
      throw new Error(
        `${dbPath} already contains seeded agents or sample data (${seededData.join(" and ")}); ` +
          "leaving database unchanged. Reset the development database first for a fresh seed.",
      );
    }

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
  });
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
