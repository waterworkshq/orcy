import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as hooks from "../repositories/webhookSubscription.js";

let app: HttpRuntimeHandle;
let habitatId: string;
let member: string;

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
});

afterAll(async () => {
  await app?.close();
  await closeDb();
});

describe.each(["/api/v1", "/api"])("portableWebhookDestination at %s", (prefix) => {
  function send(path: string) {
    return app.inject({
      url: prefix + path,
      headers: { authorization: `Bearer ${member}` },
    });
  }

  it("omits the whole destination and leaves delivery configuration intact", async () => {
    const url = "https://user:fake@synthetic.invalid/path-token?key=query-token#fragment-token";
    hooks.createWebhookSubscriptionRecord({
      id: prefix, habitatId, name: "Sample", url, secret: "local-only",
      format: "standard", events: [], headers: { Authorization: "synthetic", Accept: "text/plain" },
    });
    const path = `/habitats/${habitatId}/export`;
    const result = await send(path + "?include=webhooks");
    expect(result.statusCode).toBe(200);
    expect(result.json().habitat.webhooks).toContainEqual(expect.objectContaining({
      url: "[REDACTED]", headers: { Authorization: "[REDACTED]", Accept: "text/plain" },
    }));
    expect(result.body).not.toMatch(/synthetic|path-token|query-token|fragment-token|local-only/);
    const defaults = await send(path);
    expect(defaults.json().habitat.webhooks).toEqual(result.json().habitat.webhooks);
    expect((await send(path + "?include=columns")).json().habitat.webhooks).toEqual([]);
    expect(hooks.listWebhookSubscriptionRecords(habitatId)).toContainEqual(
      expect.objectContaining({ id: prefix, url, enabled: 1 }),
    );
  });
});
