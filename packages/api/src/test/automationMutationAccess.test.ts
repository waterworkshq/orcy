import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as rules from "../repositories/automationRule.js";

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
  await initTestDb({ foreignKeys: false });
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

describe.each(["/api/v1", "/api"])("automationMutationAccess at %s", (prefix) => {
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

  it.each(["update", "enable", "disable", "delete"])("checks the stored Habitat for %s", async (action) => {
    const rule = rules.createAutomationRule({
      habitatId, name: "Example", createdBy: "member", enabled: action === "disable",
      trigger: { type: "event", eventType: "task.rejected" },
      condition: { type: "always" }, actions: [],
    });
    const path = `/automation-rules/${rule.id}`;
    const mutate = (auth: string) => {
      if (action === "delete") return send(path, auth, "DELETE");
      if (action === "update") return send(path, auth, "PUT", { name: "Updated" });
      return send(path + "/" + action, auth, "POST");
    };
    const before = rules.getAutomationRuleById(rule.id);
    expect((await mutate(outsider)).statusCode).toBe(403);
    expect(rules.getAutomationRuleById(rule.id)).toEqual(before);
    expect((await mutate(member)).statusCode).toBe(200);
    const after = rules.getAutomationRuleById(rule.id);
    if (action === "delete") expect(after).toBeFalsy();
    else if (action === "update") expect(after?.name).toBe("Updated");
    else expect(after?.enabled).toBe(action === "enable");
  });
});
