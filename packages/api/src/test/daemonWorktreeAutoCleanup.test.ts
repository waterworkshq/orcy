import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { daemonSessions } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as daemonRepo from "../repositories/daemon.js";
import { claimTaskWithSession } from "../services/tasks/claimSession.js";
import { getSuggestionsForAgent } from "../services/taskSuggestion.js";
import * as daemonEngine from "../services/daemonEngine.js";
import * as pluginManager from "../plugins/pluginManager.js";
import {
  initDaemonWiring,
  getSessionManager,
  getClaimStrategy,
  releaseSessionManager,
  shutdownAllWiring,
} from "../daemon-wiring.js";
import { logger } from "../lib/logger.js";
import type { CliType } from "@orcy/shared/types";
import { assertBuiltCliReady } from "./helpers/builtCliReady.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function initRepo(repoPath: string): void {
  mkdirSync(repoPath, { recursive: true });
  git(["init", "-b", "main"], repoPath);
  git(["config", "user.email", "test@orcy.local"], repoPath);
  git(["config", "user.name", "Orcy Test"], repoPath);
  writeFileSync(join(repoPath, "README.md"), "# wire fixture\n", "utf8");
  git(["add", "."], repoPath);
  git(["commit", "-m", "init"], repoPath);
}

describe("daemon worktree auto-cleanup across embedded and standalone wiring", () => {
  let app: HttpRuntimeHandle;
  let baseUrl: string;
  let habitatId: string;
  let columnId: string;
  let scratchRoot: string;

  beforeAll(async () => {
    assertBuiltCliReady();
    ensureWorkspaceBuild(root, "shared");
    ensureWorkspaceBuild(root, "daemon");
    ensureWorkspaceBuild(root, "cli");
    await initDaemonWiring();

    const listener = createTcpServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as AddressInfo;
    await new Promise<void>((resolve) => listener.close(() => resolve()));

    app = await createHttpApplication();
    await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
    await app.finalize();
    await app.listen({ port, host: "127.0.0.1" });
    baseUrl = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await initTestDb();
    scratchRoot = mkdtempSync(join(tmpdir(), "orcy-wire-autoclean-"));
    habitatId = habitatRepo.createHabitat({ name: "Auto-cleanup wire habitat" }).id;
    columnId = columnRepo.createColumn({
      habitatId,
      name: "Todo",
      order: 0,
      requiresClaim: false,
    }).id;
  });

  afterEach(async () => {
    shutdownAllWiring();
    vi.restoreAllMocks();
    await closeDb();
    rmSync(scratchRoot, { recursive: true, force: true });
  });

  function seedTask(title: string): string {
    const mission = missionRepo.createMission({
      habitatId,
      columnId,
      title: `m-${title}`,
      createdBy: "user-1",
    });
    return taskRepo.createTask({ missionId: mission.id, title, createdBy: "user-1" }).id;
  }

  describe("embedded wiring", () => {
    it("honors autoCleanup: true, logs effect, preserves task branch, and allows same-task re-run", async () => {
      const repoPath = join(scratchRoot, "repo-embedded-on");
      const dataDir = join(scratchRoot, "data-embedded-on");
      initRepo(repoPath);

      const okCli = join(scratchRoot, "embedded-ok.mjs");
      writeFileSync(okCli, "#!/usr/bin/env node\nconsole.log('Embedded done.');\nprocess.exit(0);\n", {
        mode: 0o755,
      });

      habitatRepo.updateHabitat(habitatId, {
        gitWorktreeSettings: { repoPath, branchPrefix: "embedded/", autoCleanup: true },
      });
      const taskId = seedTask("Embedded auto-cleanup task");

      const reg = daemonEngine.registerHttpDaemon({
        name: "embedded-cleanup-test",
        hostname: "test",
        maxConcurrent: 1,
        daemonVersion: "in-process",
        habitatIds: [habitatId],
        detectedClis: [{ type: "claude-code", path: okCli }],
      });
      const agent = reg.agents[0]!;

      const infoSpy = vi.spyOn(logger, "info");
      const sm = getSessionManager(reg.daemonId, dataDir);
      const claimStrategy = getClaimStrategy({
        daemonId: reg.daemonId,
        isAgentOwnedByDaemon: (aid, did) => daemonRepo.isAgentOwnedByDaemon(aid, did),
        getHabitatById: (hid) => habitatRepo.getHabitatById(hid),
        getSuggestionsForAgent,
        claimTaskWithSession: (tid, input) => claimTaskWithSession(tid, input),
        getTaskById: (tid) => taskRepo.getTaskById(tid),
      });

      try {
        const claim1 = await claimStrategy.claimNext(agent.id, habitatId, reg.daemonId);
        expect(claim1).not.toBeNull();
        expect(claim1!.task.id).toBe(taskId);
        expect(claim1!.worktreeSettings?.autoCleanup).toBe(true);

        const session1 = await sm.startSession(
          claim1!,
          agent.id,
          agent.apiKey,
          agent.type as CliType,
          okCli,
          claim1!.daemonSessionId,
        );
        await expect.poll(() => sm.activeCount, { timeout: 5000 }).toBe(0);
        await expect
          .poll(() => daemonRepo.getSessionById(claim1!.daemonSessionId!)?.status, { timeout: 5000 })
          .toBe("completed");

        expect(existsSync(session1.workdir)).toBe(false);
        expect(git(["branch", "--list", `embedded/${taskId}`], repoPath).trim()).toBe(
          `embedded/${taskId}`,
        );
        const row1 = daemonRepo.getSessionById(claim1!.daemonSessionId!)!;
        expect(row1.lastProgress).toContain("Worktree removed:");
        expect(
          infoSpy.mock.calls.some((call) => String(call[1]).includes("Worktree removed:")),
        ).toBe(true);

        // Task was released back to pending on completed-no-submit, so a second session for the same Task claims and runs normally.
        const claim2 = await claimStrategy.claimNext(agent.id, habitatId, reg.daemonId);
        expect(claim2).not.toBeNull();
        expect(claim2!.task.id).toBe(taskId);

        const session2 = await sm.startSession(
          claim2!,
          agent.id,
          agent.apiKey,
          agent.type as CliType,
          okCli,
          claim2!.daemonSessionId,
        );
        await expect.poll(() => sm.activeCount, { timeout: 5000 }).toBe(0);
        await expect
          .poll(() => daemonRepo.getSessionById(claim2!.daemonSessionId!)?.status, { timeout: 5000 })
          .toBe("completed");
        expect(existsSync(session2.workdir)).toBe(false);
      } finally {
        releaseSessionManager(reg.daemonId);
      }
    });

    it("preserves worktree when autoCleanup is false", async () => {
      const repoOff = join(scratchRoot, "repo-embedded-off");
      const dataOff = join(scratchRoot, "data-embedded-off");
      initRepo(repoOff);

      const okCli = join(scratchRoot, "embedded-off.mjs");
      writeFileSync(okCli, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });

      habitatRepo.updateHabitat(habitatId, {
        gitWorktreeSettings: { repoPath: repoOff, branchPrefix: "embedded/", autoCleanup: false },
      });
      seedTask("Embedded preserve task");

      const regOff = daemonEngine.registerHttpDaemon({
        name: "embedded-off-test",
        hostname: "test",
        maxConcurrent: 1,
        daemonVersion: "in-process",
        habitatIds: [habitatId],
        detectedClis: [{ type: "claude-code", path: okCli }],
      });
      const smOff = getSessionManager(regOff.daemonId, dataOff);
      const claimOffStrategy = getClaimStrategy({
        daemonId: regOff.daemonId,
        isAgentOwnedByDaemon: (aid, did) => daemonRepo.isAgentOwnedByDaemon(aid, did),
        getHabitatById: (hid) => habitatRepo.getHabitatById(hid),
        getSuggestionsForAgent,
        claimTaskWithSession: (tid, input) => claimTaskWithSession(tid, input),
        getTaskById: (tid) => taskRepo.getTaskById(tid),
      });

      const claimOff = await claimOffStrategy.claimNext(
        regOff.agents[0]!.id,
        habitatId,
        regOff.daemonId,
      );
      const sessOff = await smOff.startSession(
        claimOff!,
        regOff.agents[0]!.id,
        regOff.agents[0]!.apiKey,
        "claude-code",
        okCli,
        claimOff!.daemonSessionId,
      );
      try {
        await expect.poll(() => smOff.activeCount, { timeout: 5000 }).toBe(0);
        await expect
          .poll(() => daemonRepo.getSessionById(claimOff!.daemonSessionId!)?.status, { timeout: 5000 })
          .toBe("completed");
        expect(existsSync(sessOff.workdir)).toBe(true);
        expect(daemonRepo.getSessionById(claimOff!.daemonSessionId!)?.lastProgress).toContain(
          "auto-cleanup disabled",
        );
      } finally {
        releaseSessionManager(regOff.daemonId);
      }
    });

    it("reports cleanup failure via logger.warn without breaking finality", async () => {
      const repoFail = join(scratchRoot, "repo-embedded-fail");
      const dataFail = join(scratchRoot, "data-embedded-fail");
      initRepo(repoFail);

      const lockCli = join(scratchRoot, "embedded-lock.mjs");
      writeFileSync(
        lockCli,
        `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
execFileSync("git", ["worktree", "lock", process.cwd()]);
process.exit(0);
`,
        { mode: 0o755 },
      );

      habitatRepo.updateHabitat(habitatId, {
        gitWorktreeSettings: { repoPath: repoFail, branchPrefix: "embedded/", autoCleanup: true },
      });
      seedTask("Embedded cleanup failure task");

      const regFail = daemonEngine.registerHttpDaemon({
        name: "embedded-fail-test",
        hostname: "test",
        maxConcurrent: 1,
        daemonVersion: "in-process",
        habitatIds: [habitatId],
        detectedClis: [{ type: "claude-code", path: lockCli }],
      });
      const warnSpy = vi.spyOn(logger, "warn");
      const smFail = getSessionManager(regFail.daemonId, dataFail);
      const claimFailStrategy = getClaimStrategy({
        daemonId: regFail.daemonId,
        isAgentOwnedByDaemon: (aid, did) => daemonRepo.isAgentOwnedByDaemon(aid, did),
        getHabitatById: (hid) => habitatRepo.getHabitatById(hid),
        getSuggestionsForAgent,
        claimTaskWithSession: (tid, input) => claimTaskWithSession(tid, input),
        getTaskById: (tid) => taskRepo.getTaskById(tid),
      });

      const claimFail = await claimFailStrategy.claimNext(
        regFail.agents[0]!.id,
        habitatId,
        regFail.daemonId,
      );
      const sessFail = await smFail.startSession(
        claimFail!,
        regFail.agents[0]!.id,
        regFail.agents[0]!.apiKey,
        "claude-code",
        lockCli,
        claimFail!.daemonSessionId,
      );
      try {
        await expect.poll(() => smFail.activeCount, { timeout: 5000 }).toBe(0);
        await expect
          .poll(() => daemonRepo.getSessionById(claimFail!.daemonSessionId!)?.status, { timeout: 5000 })
          .toBe("completed");
        expect(existsSync(sessFail.workdir)).toBe(true);
        expect(daemonRepo.getSessionById(claimFail!.daemonSessionId!)?.lastProgress).toContain(
          "Worktree cleanup failed",
        );
        expect(
          warnSpy.mock.calls.some((call) => String(call[1]).includes("Worktree cleanup failed")),
        ).toBe(true);
      } finally {
        git(["worktree", "unlock", sessFail.workdir], repoFail);
        releaseSessionManager(regFail.daemonId);
      }
    });
  });

  describe("standalone CLI wiring", () => {
    const cli = join(root, "packages/cli/dist/index.js");

    it("honors autoCleanup: true over real CLI daemon + HTTP API, logs effect, and completes a second session for the same task", async () => {
      const home = join(scratchRoot, "home-on");
      const dataDir = join(home, "data");
      const repoPath = join(scratchRoot, "repo-standalone-on");
      const cliBin = join(scratchRoot, "standalone-ok.mjs");
      const logPath = join(home, ".orcy/logs/daemon.log");
      initRepo(repoPath);

      writeFileSync(
        cliBin,
        "#!/usr/bin/env node\nconsole.log('Standalone done.');\nprocess.exit(0);\n",
        { mode: 0o700 },
      );

      habitatRepo.updateHabitat(habitatId, {
        gitWorktreeSettings: { repoPath, branchPrefix: "standalone/", autoCleanup: true },
      });
      const taskId = seedTask("Standalone same-task auto-cleanup");

      const registration = daemonEngine.registerHttpDaemon({
        name: "standalone-cleanup-test",
        hostname: "test",
        maxConcurrent: 1,
        daemonVersion: "1.0.0",
        habitatIds: [habitatId],
        detectedClis: [{ type: "claude-code", path: cliBin }],
      });

      const daemonModule = "@orcy/daemon";
      const { Store } = await import(daemonModule);
      new Store(dataDir).saveCredentials({
        ...registration,
        apiUrl: baseUrl,
        habitatIds: [habitatId],
        agents: registration.agents.map((a) => ({ ...a, binPath: cliBin })),
        registeredAt: new Date().toISOString(),
      });

      let output = "";
      const daemon = spawn(process.execPath, [cli, "daemon", "start", "--poll-interval", "1"], {
        env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: dataDir, ORCY_HABITAT_IDS: habitatId },
      });
      daemon.stdout.on("data", (chunk) => {
        output += chunk;
      });
      daemon.stderr.on("data", (chunk) => {
        output += chunk;
      });

      const closed = new Promise<number | null>((resolve) => {
        daemon.once("close", resolve);
      });

      try {
        await expect.poll(() => output, { timeout: 10_000 }).toContain("Daemon running");

        // Wait until at least two completed sessions have run for the same task.
        await expect
          .poll(
            () =>
              getDb()
                .select()
                .from(daemonSessions)
                .where(eq(daemonSessions.taskId, taskId))
                .all()
                .filter((s) => s.status === "completed").length,
            { timeout: 15_000 },
          )
          .toBeGreaterThanOrEqual(2);

        await expect.poll(() => output, { timeout: 5000 }).toContain("worktree removed:");
        // Stop daemon cleanly before inspecting final filesystem state.
        daemon.kill("SIGTERM");
        expect(await closed).toBe(0);

        const completedSessions = getDb()
          .select()
          .from(daemonSessions)
          .where(eq(daemonSessions.taskId, taskId))
          .all()
          .filter((s) => s.status === "completed");
        expect(completedSessions.length).toBeGreaterThanOrEqual(2);
        expect(completedSessions.every((s) => s.lastProgress?.includes("Worktree removed:"))).toBe(
          true,
        );

        const worktreePath = join(scratchRoot, `task-${taskId.slice(0, 8)}`);
        expect(existsSync(worktreePath)).toBe(false);
        expect(git(["branch", "--list", `standalone/${taskId}`], repoPath).trim()).toBe(
          `standalone/${taskId}`,
        );
        expect(existsSync(logPath)).toBe(false); // foreground mode writes to stdout/stderr
      } finally {
        if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
        await closed;
      }
    }, 20_000);

    it("preserves worktree when autoCleanup is false in standalone CLI daemon", async () => {
      const home = join(scratchRoot, "home-off");
      const dataDir = join(home, "data");
      const repoPath = join(scratchRoot, "repo-standalone-off");
      const cliBin = join(scratchRoot, "standalone-off.mjs");
      initRepo(repoPath);

      writeFileSync(
        cliBin,
        "#!/usr/bin/env node\nconsole.log('Standalone off done.');\nprocess.exit(0);\n",
        { mode: 0o700 },
      );

      habitatRepo.updateHabitat(habitatId, {
        gitWorktreeSettings: { repoPath, branchPrefix: "standalone/", autoCleanup: false },
      });
      const taskId = seedTask("Standalone auto-cleanup off");

      const registration = daemonEngine.registerHttpDaemon({
        name: "standalone-off-test",
        hostname: "test",
        maxConcurrent: 1,
        daemonVersion: "1.0.0",
        habitatIds: [habitatId],
        detectedClis: [{ type: "claude-code", path: cliBin }],
      });

      const daemonModule = "@orcy/daemon";
      const { Store } = await import(daemonModule);
      new Store(dataDir).saveCredentials({
        ...registration,
        apiUrl: baseUrl,
        habitatIds: [habitatId],
        agents: registration.agents.map((a) => ({ ...a, binPath: cliBin })),
        registeredAt: new Date().toISOString(),
      });

      let output = "";
      const daemon = spawn(process.execPath, [cli, "daemon", "start", "--poll-interval", "60"], {
        env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: dataDir, ORCY_HABITAT_IDS: habitatId },
      });
      daemon.stdout.on("data", (chunk) => {
        output += chunk;
      });
      daemon.stderr.on("data", (chunk) => {
        output += chunk;
      });

      const closed = new Promise<number | null>((resolve) => {
        daemon.once("close", resolve);
      });

      try {
        await expect.poll(() => output, { timeout: 10_000 }).toContain("Daemon running");
        await expect
          .poll(
            () =>
              getDb()
                .select()
                .from(daemonSessions)
                .where(eq(daemonSessions.taskId, taskId))
                .all()
                .find((s) => s.status === "completed"),
            { timeout: 10_000 },
          )
          .toBeDefined();

        const worktreePath = join(scratchRoot, `task-${taskId.slice(0, 8)}`);
        expect(existsSync(worktreePath)).toBe(true);
        await expect.poll(() => output, { timeout: 5000 }).toContain("worktree preserved:");
        expect(output).toContain("auto-cleanup disabled");

        daemon.kill("SIGTERM");
        expect(await closed).toBe(0);
      } finally {
        if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
        await closed;
      }
    }, 20_000);

    it("logs cleanup failure in standalone CLI daemon without breaking session finality", async () => {
      const home = join(scratchRoot, "home-fail");
      const dataDir = join(home, "data");
      const repoPath = join(scratchRoot, "repo-standalone-fail");
      const cliBin = join(scratchRoot, "standalone-lock.mjs");
      initRepo(repoPath);

      writeFileSync(
        cliBin,
        `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
execFileSync("git", ["worktree", "lock", process.cwd()]);
console.log("Locked standalone worktree.");
process.exit(0);
`,
        { mode: 0o700 },
      );

      habitatRepo.updateHabitat(habitatId, {
        gitWorktreeSettings: { repoPath, branchPrefix: "standalone/", autoCleanup: true },
      });
      const taskId = seedTask("Standalone cleanup failure");

      const registration = daemonEngine.registerHttpDaemon({
        name: "standalone-fail-test",
        hostname: "test",
        maxConcurrent: 1,
        daemonVersion: "1.0.0",
        habitatIds: [habitatId],
        detectedClis: [{ type: "claude-code", path: cliBin }],
      });

      const daemonModule = "@orcy/daemon";
      const { Store } = await import(daemonModule);
      new Store(dataDir).saveCredentials({
        ...registration,
        apiUrl: baseUrl,
        habitatIds: [habitatId],
        agents: registration.agents.map((a) => ({ ...a, binPath: cliBin })),
        registeredAt: new Date().toISOString(),
      });

      let output = "";
      const daemon = spawn(process.execPath, [cli, "daemon", "start", "--poll-interval", "60"], {
        env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: dataDir, ORCY_HABITAT_IDS: habitatId },
      });
      daemon.stdout.on("data", (chunk) => {
        output += chunk;
      });
      daemon.stderr.on("data", (chunk) => {
        output += chunk;
      });

      const closed = new Promise<number | null>((resolve) => {
        daemon.once("close", resolve);
      });

      const worktreePath = join(scratchRoot, `task-${taskId.slice(0, 8)}`);
      try {
        await expect.poll(() => output, { timeout: 10_000 }).toContain("Daemon running");
        await expect
          .poll(
            () =>
              getDb()
                .select()
                .from(daemonSessions)
                .where(eq(daemonSessions.taskId, taskId))
                .all()
                .find((s) => s.status === "completed"),
            { timeout: 10_000 },
          )
          .toBeDefined();

        expect(existsSync(worktreePath)).toBe(true);
        await expect.poll(() => output, { timeout: 5000 }).toContain("worktree cleanup failed:");
        const row = getDb()
          .select()
          .from(daemonSessions)
          .where(eq(daemonSessions.taskId, taskId))
          .get();
        expect(row?.status).toBe("completed");
        expect(row?.lastProgress).toContain("Worktree cleanup failed");

        daemon.kill("SIGTERM");
        expect(await closed).toBe(0);
      } finally {
        try {
          if (existsSync(worktreePath)) git(["worktree", "unlock", worktreePath], repoPath);
        } catch {}
        if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
        await closed;
      }
    }, 20_000);
  });
});
