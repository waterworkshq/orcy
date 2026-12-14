import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, initTestDb } from "../db/index.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";

const cliRoot = join(import.meta.dirname, "..", "..", "..", "cli");
let app: HttpRuntimeHandle, baseUrl: string, home: string, apiKey: string, habitatId: string;
const ids: string[] = [];

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

async function list(...flags: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", join(cliRoot, "src/index.ts"), "mission", "list", habitatId, ...flags], {
    cwd: cliRoot, env: { PATH: process.env.PATH, HOME: home, ORCY_API_URL: baseUrl, ORCY_API_KEY: apiKey },
  });
  return JSON.parse(stdout);
}

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const port = await freePort();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;
  home = mkdtempSync(join(tmpdir(), "orcy-cli-mission-list-"));
  apiKey = agentRepo.createAgent({ name: "paging", type: "claude-code", domain: "fullstack", capabilities: [] }).plainApiKey;
  habitatId = habitatRepo.createHabitat({ name: "paging" }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "done" }).id;
  for (const title of ["one", "two", "three"]) {
    const m = missionRepo.createMission({ habitatId, columnId, title, priority: "high", createdBy: "system" });
    ids.push(missionRepo.updateMission(m.id, { status: "done", isArchived: true }).mission.id);
  }
}, 120_000);
afterAll(async () => { await app?.close(); await closeDb(); if (home) rmSync(home, { recursive: true, force: true }); });

it("pages archived missions with --offset", async () => {
  const page = (b: any) => [b.total, b.missions.map((m: { id: string }) => m.id)];
  const first = await list("--is-archived", "--limit", "2");
  const later = await list("--is-archived", "--limit", "2", "--offset", "2");
  expect([first, later].map(page)).toEqual([[3, ids.slice(0, 2)], [3, ids.slice(2)]]);
  expect(await list("--status", "done", "--priority", "high", "--is-archived", "--limit", "2", "--offset", "2")).toEqual(later);
}, 60_000);
