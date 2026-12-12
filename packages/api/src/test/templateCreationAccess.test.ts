import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { getTemplatesByHabitatId } from "../repositories/template.js";

let app: HttpRuntimeHandle;
let habitatId: string;
let member: string;
let outsider: string;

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
  teamMemberRepo.addMember({ teamId: team.id, userId: "member", role: "member" });
  habitatId = habitatRepo.createHabitat({ name: "Private team", teamId: team.id }).id;
  member = token("member");
  outsider = token("outsider");
});

afterAll(async () => {
  await app?.close();
  await closeDb();
});

describe.each(["/api/v1", "/api"])("templateCreationAccess at %s", (prefix) => {
  function send(
    path: string,
    auth: string,
    method: "POST" | "DELETE" | "PUT",
    payload?: Record<string, unknown>,
  ) {
    return app.inject({
      url: prefix + path, method, payload,
      headers: { authorization: `Bearer ${auth}` },
    });
  }

  it("allows only a member to persist a team template", async () => {
    const path = `/habitats/${habitatId}/templates`;
    const body = { name: "Example " + prefix, titlePattern: "Example task" };
    const before = getTemplatesByHabitatId(habitatId);
    expect((await send(path, outsider, "POST", body)).statusCode).toBe(403);
    expect(getTemplatesByHabitatId(habitatId)).toEqual(before);
    expect((await send(path, member, "POST", {})).statusCode).toBe(400);
    const allowed = await send(path, member, "POST", body);
    expect(allowed.statusCode).toBe(201);
    expect(getTemplatesByHabitatId(habitatId)).toContainEqual(expect.objectContaining({
      id: allowed.json().template.id, habitatId, createdBy: "member",
    }));
  });
});
