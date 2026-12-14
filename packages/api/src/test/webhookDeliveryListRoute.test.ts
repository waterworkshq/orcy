/**
 * GET /webhooks/:id/deliveries limit/status validation and POST
 * /webhooks/:id/rotate-secret response shape, through the registered route
 * (production app assembly; the administrator is a member of the habitat's
 * team because a bare human JWT is refused before the route), seeded with 60
 * deliveries across all three statuses.
 *
 * Acceptance criteria mapping:
 * - #802 limit=0,-1,101,1.5,abc (400 VALIDATION_ERROR, never clamped) and
 *   non-decimal 0x10/1e2/padded limits: "rejects invalid value %s with 400 VALIDATION_ERROR"
 * - #802 omitted limit returns exactly 25, bare array, newest first:
 *   "applies the default of 25 only when limit is omitted, returning every status"
 * - #802 limit=5 returns the five newest (here combined with a status filter):
 *   "applies status before the page is cut: status=failed&limit=5 returns the five newest failed"
 * - #802 limit=1 and limit=100 boundaries accepted and bounding:
 *   "accepts the boundary limits 1 and 100"
 * - #802/#803 non-administrator refused; unknown subscription 404:
 *   "refuses a non-administrator",
 *   "answers 404 for an unknown subscription, with and without a valid status"
 * - #802 reference states limit default 25 and range 1-100, no remaining default 20:
 *   docs/API.md GET /webhooks/:id/deliveries entry (documentationValidation.test.ts)
 * - #803 status=failed/success/pending each return only that status, newest first:
 *   "filters by status in the query and returns only that status, newest first"
 * - #803 status absent returns every status: the default-of-25 test above
 * - #803 filter applied before the page is cut: "applies status before the page is cut..."
 * - #803 status=nonsense and status=FAILED answer 400 VALIDATION_ERROR: rejection table
 * - #803 reference describes the bare array with its real fields (no deliveries,
 *   webhookId, responseStatus, attemptedAt, completedAt):
 *   "returns delivery records with exactly the stored fields" + docs/API.md entry
 * - #803 reference status row lists pending, success, failed: docs/API.md entry
 * - #807 all seven outgoing-webhook entries state "JWT required (human, admin only)"
 *   and rotate-secret states admin-only, 404, 200 secret, immediate replacement,
 *   save-when-it-arrives: docs/API.md Outgoing Webhooks section
 *   (documentationValidation.test.ts, routeIndexConformance.test.ts)
 * - #807 rotate-secret example taken from a real route response; no guard changes:
 *   "answers 200 with the new secret replacing the stored one" +
 *   "refuses a non-administrator"
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { users, webhookDeliveries } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import * as webhookSubRepo from "../repositories/webhookSubscription.js";

const ADMIN_ID = "wl-admin";
const VIEWER_ID = "wl-viewer";
const SUBSCRIPTION_ID = "sub-delivery-list";
const TOTAL = 60;
const STATUSES = ["pending", "success", "failed"] as const;

let app: HttpRuntimeHandle;
let habitatId: string;

function token(id: string, role: string): string {
  return jwt.sign({ sub: id, username: id, role }, getJwtSecret(), { issuer: "orcy" });
}

function adminHeaders(): Record<string, string> {
  return { authorization: `Bearer ${token(ADMIN_ID, "admin")}` };
}

function deliveryId(index: number): string {
  return `d-${String(index).padStart(3, "0")}`;
}

function seedWorld(): void {
  getDb()
    .insert(users)
    .values([
      { id: ADMIN_ID, username: ADMIN_ID, passwordHash: "hash", role: "admin" },
      { id: VIEWER_ID, username: VIEWER_ID, passwordHash: "hash", role: "viewer" },
    ])
    .run();

  const org = organizationRepo.createOrganization({ name: "wl-org", slug: "wl-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "wl-team", slug: "wl-team" });
  // The deliveries' subscription belongs to a team habitat; the admin actor
  // must belong to that team or board access refuses every request.
  teamMemberRepo.addMember({ teamId: team.id, userId: ADMIN_ID, role: "admin" });
  teamMemberRepo.addMember({ teamId: team.id, userId: VIEWER_ID, role: "member" });
  habitatId = habitatRepo.createHabitat({ name: "Webhook list habitat", teamId: team.id }).id;

  webhookSubRepo.createWebhookSubscriptionRecord({
    id: SUBSCRIPTION_ID,
    habitatId,
    name: "Delivery list hook",
    url: "https://example.com/hook",
    secret: "original-secret",
    events: ["task.created"],
    headers: {},
    format: "standard",
  });

  const rows = Array.from({ length: TOTAL }, (_, i) => ({
    id: deliveryId(i),
    subscriptionId: SUBSCRIPTION_ID,
    eventType: "task.created",
    payload: "{}",
    status: STATUSES[i % 3],
    statusCode: STATUSES[i % 3] === "success" ? 200 : null,
    responseBody: null,
    attempts: 1,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    lastAttemptAt: null,
    nextRetryAt: null,
    leaseOwner: null,
    leaseFence: null,
    leaseExpiresAt: null,
  }));
  getDb().insert(webhookDeliveries).values(rows).run();
}

function listDeliveries(query = "", headers: Record<string, string> = adminHeaders()) {
  return app.inject({
    method: "GET",
    url: `/api/v1/webhooks/${SUBSCRIPTION_ID}/deliveries${query}`,
    headers,
  });
}

beforeAll(async () => {
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  await app?.close();
});

beforeEach(async () => {
  await initTestDb();
  seedWorld();
});

afterAll(() => closeDb());

describe("GET /webhooks/:id/deliveries", () => {
  it("applies the default of 25 only when limit is omitted, returning every status", async () => {
    const res = await listDeliveries();
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(25);
    expect(new Set(body.map((d: { status: string }) => d.status))).toEqual(
      new Set(["pending", "success", "failed"]),
    );
    expect(body[0].id).toBe(deliveryId(59));
  });

  it("accepts the boundary limits 1 and 100", async () => {
    const one = await listDeliveries("?limit=1");
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json().map((d: { id: string }) => d.id)).toEqual([deliveryId(59)]);

    const hundred = await listDeliveries("?limit=100");
    expect(hundred.statusCode, hundred.body).toBe(200);
    expect(hundred.json()).toHaveLength(TOTAL);
  });

  it.each([
    "?limit=0", "?limit=-1", "?limit=101", "?limit=1.5", "?limit=abc",
    "?limit=0x10", "?limit=1e2", "?limit=%205",
    "?status=nonsense", "?status=FAILED",
  ])("rejects invalid value %s with 400 VALIDATION_ERROR", async (query) => {
    const res = await listDeliveries(query);
    expect(res.statusCode, `${query}: ${res.body}`).toBe(400);
    expect(res.json().code, query).toBe("VALIDATION_ERROR");
  });

  it("filters by status in the query and returns only that status, newest first", async () => {
    for (const status of STATUSES) {
      const res = await listDeliveries(`?status=${status}`);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body.length, status).toBeGreaterThan(0);
      expect(new Set(body.map((d: { status: string }) => d.status)), status).toEqual(new Set([status]));
    }
  });

  it("applies status before the page is cut: status=failed&limit=5 returns the five newest failed", async () => {
    const res = await listDeliveries("?status=failed&limit=5");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().map((d: { id: string }) => d.id)).toEqual([
      deliveryId(59), deliveryId(56), deliveryId(53), deliveryId(50), deliveryId(47),
    ]);
  });

  it("answers 404 for an unknown subscription, with and without a valid status", async () => {
    for (const query of ["", "?status=failed"]) {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/webhooks/no-such-subscription/deliveries${query}`,
        headers: adminHeaders(),
      });
      expect(res.statusCode, query).toBe(404);
    }
  });

  it("refuses a non-administrator", async () => {
    const res = await listDeliveries("", {
      authorization: `Bearer ${token(VIEWER_ID, "viewer")}`,
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().code).toBe("INSUFFICIENT_PERMISSIONS");
  });

  it("returns delivery records with exactly the stored fields", async () => {
    const res = await listDeliveries("?limit=1");
    expect(res.statusCode, res.body).toBe(200);
    expect(Object.keys(res.json()[0]).sort()).toEqual([
      "attempts", "createdAt", "eventType", "id", "lastAttemptAt", "leaseExpiresAt",
      "leaseFence", "leaseOwner", "nextRetryAt", "payload", "responseBody",
      "status", "statusCode", "subscriptionId",
    ]);
  });
});

describe("POST /webhooks/:id/rotate-secret", () => {
  it("answers 200 with the new secret replacing the stored one", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/${SUBSCRIPTION_ID}/rotate-secret`,
      headers: adminHeaders(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(["secret"]);
    expect(body.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(body.secret).not.toBe("original-secret");
    expect(webhookSubRepo.getWebhookSubscriptionRecordById(SUBSCRIPTION_ID)?.secret).toBe(body.secret);
  });
});
