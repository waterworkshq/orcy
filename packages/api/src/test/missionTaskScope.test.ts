import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { missions } from "../db/schema/index.js";
import { createColumn } from "../repositories/column.js";
import { createTask } from "../repositories/task.js";
import { createMissionEvent } from "../repositories/events/event-feature.js";

let app: HttpRuntimeHandle;
let habitatId: string;
let reader: string;

function token(id: string) {
  return jwt.sign({ sub: id, username: id, role: "editor" }, getJwtSecret(), {
    expiresIn: "1h", issuer: "orcy",
  });
}

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const org = organizationRepo.createOrganization({ name: "Test", slug: "test-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "Team", slug: "test-team" });
  habitatId = habitatRepo.createHabitat({ name: "Private team", teamId: team.id }).id;
  reader = token("outsider");
});

afterAll(async () => {
  await app?.close();
  await closeDb();
});

describe.each(["/api/v1", "/api"])("missionTaskScope at %s", (prefix) => {
  function send(path: string) {
    return app.inject({
      url: prefix + path,
      headers: { authorization: `Bearer ${reader}` },
    });
  }

  it("uses only the resolved Mission for every Task count and list", async () => {
    const id = prefix === "/api" ? "one" : "two";
    const other = habitatRepo.createHabitat({ name: "Personal" });
    function seed(key: string, target: string) {
      const column = createColumn({ habitatId: target, name: key });
      getDb().insert(missions).values({
        id: key, habitatId: target, columnId: column.id, title: key, createdBy: "member",
      }).run();
      createMissionEvent({ missionId: key, actorType: "human", actorId: "member", action: "created" });
      return createTask({ missionId: key, title: key, createdBy: "member" });
    }
    const own = seed(id, other.id);
    const foreign = seed("miss-" + id, habitatId);
    const legacy = seed("mission-legacy-" + id, other.id);
    expect((await send("/missions/miss-" + id + "/tasks")).statusCode).toBe(403);
    for (const [key, task] of [[id, own], ["legacy-" + id, legacy]] as const) {
      const path = "/missions/" + key;
      for (const suffix of ["/tasks", "/progress", "/details", ""]) {
        const result = await send(path + suffix);
        expect(result.statusCode).toBe(200);
        expect(result.body).not.toContain(foreign.id);
        const data = result.json();
        if (suffix === "/tasks" || suffix === "/details") {
          expect(data.tasks).toEqual([expect.objectContaining({ id: task.id })]);
        }
        if (suffix === "/progress" || suffix === "/tasks") expect(data.total).toBe(1);
        else expect(data.mission.progress.total).toBe(1);
        if (suffix === "/details") {
          expect(data.progress.total).toBe(1);
          expect(data.mission.id).toBe(task.missionId);
          expect(data.events).toEqual([
            expect.objectContaining({ missionId: task.missionId, action: "created" }),
          ]);
        }
      }
    }
  });
});
