import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import { createAgent } from "../repositories/agent.js";
import { createTemplate, getTemplateById, getTemplatesByHabitatId } from "../repositories/template.js";
import { agentHeaders as buildAgentHeaders, bearer, humanJwt } from "./helpers/httpAuth.js";
import { startRouteTestApp } from "./helpers/routeTestHarness.js";

let handle: Awaited<ReturnType<typeof startRouteTestApp>> | undefined;
let app: NonNullable<typeof handle>["app"];
let habitatId: string;
let personalHabitatId: string;
let member: string;
let memberAdmin: string;
let outsider: string;
let outsiderAdmin: string;
let agentKey: string;

beforeAll(async () => {
  handle = await startRouteTestApp({ catalog: [], env: {}, foreignKeys: false });
  app = handle.app;
  const org = organizationRepo.createOrganization({ name: "Test", slug: "test-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "Team", slug: "test-team" });
  const other = teamRepo.createTeam({ organizationId: org.id, name: "Other Team", slug: "other-team" });
  teamMemberRepo.addMember({ teamId: team.id, userId: "member", role: "member" });
  teamMemberRepo.addMember({ teamId: team.id, userId: "member-admin", role: "member" });
  teamMemberRepo.addMember({ teamId: other.id, userId: "outsider", role: "member" });
  habitatId = habitatRepo.createHabitat({ name: "Private team", teamId: team.id }).id;
  personalHabitatId = habitatRepo.createHabitat({ name: "Personal" }).id;
  member = humanJwt({ sub: "member", username: "member", role: "editor", expiresIn: "1h" });
  memberAdmin = humanJwt({ sub: "member-admin", username: "member-admin", role: "admin", expiresIn: "1h" });
  outsider = humanJwt({ sub: "outsider", username: "outsider", role: "editor", expiresIn: "1h" });
  outsiderAdmin = humanJwt({ sub: "outsider-admin", username: "outsider-admin", role: "admin", expiresIn: "1h" });
  agentKey = createAgent({ name: "Template agent", type: "claude-code", domain: "fullstack" }).plainApiKey;
});

afterAll(async () => {
  await handle?.close();
});

describe.each(["/api/v1", "/api"])("Template access at %s", (prefix) => {
  function send(
    path: string,
    auth: string,
    method: "GET" | "POST" | "DELETE" | "PATCH",
    payload?: Record<string, unknown>,
  ) {
    return app.inject({
      url: prefix + path, method, payload,
      headers: bearer(auth),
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

  it("requires membership for Team template listing, usage, update and admin deletion", async () => {
    const template = createTemplate({ habitatId, name: "Team example", titlePattern: "Team", createdBy: "outsider" });
    const global = createTemplate({ habitatId: null, name: "Global example", titlePattern: "Global", createdBy: "seed" });
    const listPath = `/habitats/${habitatId}/templates`;
    const path = `/templates/${template.id}`;
    for (const auth of [outsider, outsiderAdmin]) {
      for (const [method, url, payload] of [
        ["GET", listPath, undefined],
        ["POST", `${path}/usage`, undefined],
        ["PATCH", path, { name: "Modified" }],
        ["PATCH", path, { requiredCapabilities: ["review"] }],
      ] as const) {
        const response = await send(url, auth, method, payload);
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ code: "BOARD_ACCESS_DENIED" });
        expect(response.json()).not.toHaveProperty("templates");
        expect(getTemplateById(template.id)).toEqual(template);
      }
    }
    const deniedDelete = await send(path, outsiderAdmin, "DELETE");
    expect(deniedDelete.statusCode).toBe(403);
    expect(deniedDelete.json().code).toBe("BOARD_ACCESS_DENIED");
    expect(getTemplateById(template.id)).toEqual(template);

    const memberDelete = await send(path, member, "DELETE");
    expect(memberDelete.statusCode).toBe(403);
    expect(memberDelete.json().code).toBe("INSUFFICIENT_PERMISSIONS");
    expect(getTemplateById(template.id)).toEqual(template);

    const agentHeaders = buildAgentHeaders(agentKey);
    const memberList = await send(listPath, member, "GET");
    const agentList = await app.inject({ method: "GET", url: prefix + listPath, headers: agentHeaders });
    for (const response of [memberList, agentList]) {
      expect(response.statusCode).toBe(200);
      expect(response.json().templates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: template.id }), expect.objectContaining({ id: global.id }),
      ]));
    }
    expect((await send(`${path}/usage`, member, "POST")).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST", url: `${prefix}${path}/usage`, headers: agentHeaders,
    })).statusCode).toBe(200);
    expect((await send(path, member, "PATCH", { name: "Renamed" })).statusCode).toBe(200);
    expect((await send(path, member, "PATCH", { requiredCapabilities: ["review"] })).statusCode).toBe(200);
    expect(getTemplateById(template.id)).toMatchObject({
      name: "Renamed", requiredCapabilities: ["review"], usageCount: 2,
    });
    expect((await send(path, memberAdmin, "DELETE")).statusCode).toBe(204);
    expect(getTemplateById(template.id)).toBeNull();
  });

  it("keeps personal and global templates available under their existing role rules", async () => {
    const personal = createTemplate({
      habitatId: personalHabitatId, name: "Personal example", titlePattern: "Personal", createdBy: "seed",
    });
    const global = createTemplate({ habitatId: null, name: "Global example", titlePattern: "Global", createdBy: "seed" });
    const defaultTemplate = createTemplate({
      habitatId, name: "Default example", titlePattern: "Default", createdBy: "seed", isDefault: true,
    });
    const listed = await send(`/habitats/${personalHabitatId}/templates`, outsider, "GET");
    expect(listed.statusCode).toBe(200);
    expect(listed.json().templates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: personal.id }), expect.objectContaining({ id: global.id }),
    ]));
    expect(listed.json().templates).not.toContainEqual(expect.objectContaining({ id: defaultTemplate.id }));
    const globalsOnly = await send("/habitats/unknown-habitat/templates", outsider, "GET");
    expect(globalsOnly.statusCode).toBe(200);
    expect(globalsOnly.json().templates).toContainEqual(expect.objectContaining({ id: global.id }));
    expect(globalsOnly.json().templates.every((row: { habitatId: string | null }) => row.habitatId === null)).toBe(true);
    for (const template of [personal, global]) {
      const path = `/templates/${template.id}`;
      expect((await send(`${path}/usage`, outsider, "POST")).statusCode).toBe(200);
      expect((await send(path, outsider, "PATCH", { name: "Updated" })).statusCode).toBe(200);
      expect(getTemplateById(template.id)).toMatchObject({ name: "Updated", usageCount: 1 });
      expect((await send(path, outsiderAdmin, "DELETE")).statusCode).toBe(204);
    }
    const refused = await send(`/templates/${defaultTemplate.id}`, memberAdmin, "DELETE");
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe("Cannot delete default template");
    expect(getTemplateById(defaultTemplate.id)).toEqual(defaultTemplate);
  });
});
