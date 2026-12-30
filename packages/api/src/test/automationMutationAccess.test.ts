import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import * as rules from "../repositories/automationRule.js";
import { bearer, humanJwt } from "./helpers/httpAuth.js";
import { startRouteTestApp } from "./helpers/routeTestHarness.js";

let handle: Awaited<ReturnType<typeof startRouteTestApp>> | undefined;
let app: NonNullable<typeof handle>["app"];
let habitatId: string;
let member: string;
let outsider: string;

beforeAll(async () => {
  handle = await startRouteTestApp({ catalog: [], env: {}, foreignKeys: false });
  app = handle.app;
  const org = organizationRepo.createOrganization({ name: "Test", slug: "test-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "Team", slug: "test-team" });
  teamMemberRepo.addMember({ teamId: team.id, userId: "member", role: "member" });
  habitatId = habitatRepo.createHabitat({ name: "Private team", teamId: team.id }).id;
  member = humanJwt({ sub: "member", username: "member", role: "editor", expiresIn: "1h" });
  outsider = humanJwt({ sub: "outsider", username: "outsider", role: "editor", expiresIn: "1h" });
});

afterAll(async () => {
  await handle?.close();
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
      headers: bearer(auth),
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
