import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import { startCliWireServer, type CliWireServer } from "./helpers/cliWire.js";

const cliRoot = join(import.meta.dirname, "..", "..", "..", "cli");
let server: CliWireServer, apiKey: string, habitatId: string;
const ids: string[] = [];

async function list(...flags: string[]) {
  const { code, stdout, stderr } = await server.run(process.execPath, ["--import", "tsx", join(cliRoot, "src/index.ts"), "mission", "list", habitatId, ...flags], {
    cwd: cliRoot, env: { ORCY_API_KEY: apiKey },
  });
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout);
}

beforeAll(async () => {
  server = await startCliWireServer();
  apiKey = agentRepo.createAgent({ name: "paging", type: "claude-code", domain: "fullstack", capabilities: [] }).plainApiKey;
  habitatId = habitatRepo.createHabitat({ name: "paging" }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "done" }).id;
  for (const title of ["one", "two", "three"]) {
    const m = missionRepo.createMission({ habitatId, columnId, title, priority: "high", createdBy: "system" });
    missionRepo.updateMission(m.id, { status: "done", isArchived: true });
    ids.push(m.id);
  }
}, 120_000);
afterAll(() => server?.close());

it("pages archived missions with --offset", async () => {
  const page = (b: any) => [b.total, b.missions.map((m: { id: string }) => m.id)];
  const first = await list("--is-archived", "--limit", "2");
  const later = await list("--is-archived", "--limit", "2", "--offset", "2");
  expect([first, later].map(page)).toEqual([[3, ids.slice(0, 2)], [3, ids.slice(2)]]);
  expect(await list("--status", "done", "--priority", "high", "--is-archived", "--limit", "2", "--offset", "2")).toEqual(later);
}, 60_000);
