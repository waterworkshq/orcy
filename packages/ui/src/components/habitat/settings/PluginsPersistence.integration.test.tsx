import { randomBytes } from "node:crypto";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GlassToaster } from "../../ui/Toast.js";
import { PluginsTab } from "./PluginsTab.js";

// Bridge the real browser transport (fetch -> transport.ts -> pluginsApi)
// to the registered Fastify pluginRoutes + registerErrorHandler + SQL.js DB.
const loadApi = (path: string): Promise<any> =>
  import(/* @vite-ignore */ `${process.cwd()}/../api/src/${path}.ts`);

let app: any;
let db: any;
let habitatId: string;
let emptyHabitatId: string;
let memberToken: string;
let outsiderToken: string;
let enabledEnrollment: any;
let disabledEnrollment: any;
let succeededRun: any;
let failedRun: any;
let requests: Array<{ method: string; url: string; body?: string; status: number }>;

beforeEach(async () => {
  const [fastify, zod, jwt, auth, pluginRoutesMod, errors, orgs, teams, members, habitats, enrollmentRepo, runRepo, schema] =
    await Promise.all([
      import("../../../../../api/node_modules/fastify/fastify.js"),
      import("../../../../../api/node_modules/fastify-type-provider-zod/dist/esm/index.js"),
      import(/* @vite-ignore */ `${process.cwd()}/../api/node_modules/jsonwebtoken/index.js`),
      loadApi("middleware/jwt-verification"),
      loadApi("routes/plugins"),
      loadApi("errors/plugin"),
      loadApi("repositories/organization"),
      loadApi("repositories/team"),
      loadApi("repositories/teamMember"),
      loadApi("repositories/habitat"),
      loadApi("repositories/pluginEnrollment"),
      loadApi("repositories/pluginRun"),
      loadApi("db/schema/index"),
    ]);

  db = await loadApi("db/index");
  await db.initTestDb();

  const secret = randomBytes(32).toString("hex");
  auth.setJwtSecret(secret);
  const signToken = (id: string) =>
    jwt.default.sign({ sub: id, username: id, role: "editor" }, secret, { issuer: "orcy" });

  const now = new Date().toISOString();
  for (const id of ["member", "outsider"]) {
    db.getDb()
      .insert(schema.users)
      .values({
        id,
        username: id,
        displayName: id,
        passwordHash: "unused",
        role: "editor",
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  const org = orgs.createOrganization({ name: "Plugin Org", slug: "plugin-org" });
  const team = teams.createTeam({ organizationId: org.id, name: "Plugin Team", slug: "plugin-team" });
  members.addMember({ teamId: team.id, userId: "member", role: "member" });

  habitatId = habitats.createHabitat({ name: "Plugin Habitat", teamId: team.id }).id;
  emptyHabitatId = habitats.createHabitat({ name: "Empty Habitat", teamId: team.id }).id;

  const createdEnabled = enrollmentRepo.create({
    habitatId,
    pluginId: "detector-alpha",
    contributionId: "alpha-check",
    contributionKind: "signalDetector",
    enabled: 1,
    enrolledBy: "member",
  });
  enabledEnrollment = createdEnabled;

  disabledEnrollment = enrollmentRepo.create({
    habitatId,
    pluginId: "interceptor-beta",
    contributionId: "beta-guard",
    contributionKind: "lifecycleInterceptor",
    enabled: 0,
    enrolledBy: "member",
  });

  // Stamp distinct enrollment timestamps so exact date formatting is verified per row.
  const { eq } = await import("../../../../../api/node_modules/drizzle-orm/index.js");
  db.getDb()
    .update(schema.pluginEnrollments)
    .set({ enrolledAt: "2025-03-10T09:15:30.000Z" })
    .where(eq(schema.pluginEnrollments.id, enabledEnrollment.id))
    .run();
  db.getDb()
    .update(schema.pluginEnrollments)
    .set({ enrolledAt: "2025-04-22T14:45:00.000Z" })
    .where(eq(schema.pluginEnrollments.id, disabledEnrollment.id))
    .run();
  enabledEnrollment = enrollmentRepo.getById(enabledEnrollment.id);
  disabledEnrollment = enrollmentRepo.getById(disabledEnrollment.id);

  const startedOk = runRepo.startRun({
    habitatId,
    pluginId: "detector-alpha",
    contributionId: "alpha-check",
    contributionKind: "signalDetector",
    triggerEventId: "evt-ok",
    triggerType: "pulseCreated",
    startedAt: "2025-05-01T10:00:00.000Z",
  });
  succeededRun = runRepo.finishRun(startedOk.id, "succeeded", 2);

  const startedFail = runRepo.startRun({
    habitatId,
    pluginId: "interceptor-beta",
    contributionId: "beta-guard",
    contributionKind: "lifecycleInterceptor",
    triggerEventId: "evt-fail",
    triggerType: "taskTransition",
    startedAt: "2025-05-02T11:30:00.000Z",
  });
  failedRun = runRepo.finishRun(startedFail.id, "failed", 0, "Detector timed out after 5000ms");

  app = fastify.default({ logger: false });
  app.setValidatorCompiler(zod.validatorCompiler);
  app.setSerializerCompiler(zod.serializerCompiler);
  await errors.registerErrorHandler(app);
  await app.register(pluginRoutesMod.pluginRoutes, { prefix: "/api" });
  await app.ready();

  memberToken = signToken("member");
  outsiderToken = signToken("outsider");
  localStorage.setItem("orcy_token", memberToken);

  requests = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
    const method = options.method ?? "GET";
    const body = typeof options.body === "string" ? options.body : undefined;
    const response = await app.inject({
      method,
      url,
      headers: options.headers,
      payload: body,
    });
    requests.push({ method, url, body, status: response.statusCode });
    return new Response(response.body, {
      status: response.statusCode,
      statusText: response.statusMessage,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(async () => {
  cleanup();
  await app?.close();
  db?.closeDb();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountPluginsTab(targetHabitatId = habitatId) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={client}>
      <PluginsTab habitatId={targetHabitatId} />
      <GlassToaster />
    </QueryClientProvider>,
  );
  return { client, ...result };
}

describe("Habitat PluginsTab persistence and real transport", () => {
  it("renders served enrollments (enabled=1, enabled=0, enrolledAt) and runs (including failed) from authenticated API responses", async () => {
    mountPluginsTab();

    // Enrollments section: both rows appear with distinct switch state and exact enrolledAt dates.
    const enrolledSection = screen
      .getByRole("heading", { name: /Enrolled Plugins/i })
      .closest("section") as HTMLElement;
    const alphaText = await within(enrolledSection).findByText("detector-alpha");
    const alphaRow = alphaText.closest("div.rounded-md") as HTMLElement;
    expect(alphaRow).toBeTruthy();
    expect(within(alphaRow).getByText("alpha-check")).toBeTruthy();
    expect(within(alphaRow).getByText(`enrolled ${new Date(enabledEnrollment.enrolledAt).toLocaleString()}`)).toBeTruthy();
    const alphaSwitch = within(alphaRow).getByRole("switch");
    expect(alphaSwitch.getAttribute("aria-checked")).toBe("true");

    const betaText = await within(enrolledSection).findByText("interceptor-beta");
    const betaRow = betaText.closest("div.rounded-md") as HTMLElement;
    expect(betaRow).toBeTruthy();
    expect(within(betaRow).getByText("beta-guard")).toBeTruthy();
    expect(within(betaRow).getByText(`enrolled ${new Date(disabledEnrollment.enrolledAt).toLocaleString()}`)).toBeTruthy();
    const betaSwitch = within(betaRow).getByRole("switch");
    expect(betaSwitch.getAttribute("aria-checked")).toBe("false");

    // Runs section: succeeded and failed runs appear with status, signals, error, and startedAt.
    const runsSection = screen.getByRole("heading", { name: /Recent Plugin Runs/i }).closest("section") as HTMLElement;
    const rows = await within(runsSection).findAllByRole("row");
    // header + 2 data rows
    expect(rows).toHaveLength(3);

    const failedRow = within(runsSection).getByText("failed").closest("tr") as HTMLElement;
    expect(failedRow).toBeTruthy();
    expect(within(failedRow).getByText("interceptor-beta")).toBeTruthy();
    expect(within(failedRow).getByText("Detector timed out after 5000ms")).toBeTruthy();
    expect(within(failedRow).getByText(new Date(failedRun.startedAt).toLocaleString())).toBeTruthy();

    const succeededRow = within(runsSection).getByText("succeeded").closest("tr") as HTMLElement;
    expect(succeededRow).toBeTruthy();
    expect(within(succeededRow).getByText("detector-alpha")).toBeTruthy();
    expect(within(succeededRow).getByText("2")).toBeTruthy();
    expect(within(succeededRow).getByText(new Date(succeededRun.startedAt).toLocaleString())).toBeTruthy();

    // Verify real API request paths were used and returned 200 bare arrays.
    expect(requests).toContainEqual(
      expect.objectContaining({ method: "GET", url: `/api/habitats/${habitatId}/plugins/enrollments`, status: 200 }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({ method: "GET", url: `/api/habitats/${habitatId}/plugins/runs?limit=20`, status: 200 }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({ method: "GET", url: "/api/plugins", status: 200 }),
    );

    // Clicking the enabled row's switch proposes disable ({ enabled: false }).
    // The served route persists it: success is reported, the array is
    // refetched, and the switch follows the served row.
    fireEvent.click(alphaSwitch);
    expect(await screen.findByText("Enrollment updated")).toBeTruthy();
    await waitFor(() => {
      expect(alphaSwitch.getAttribute("aria-checked")).toBe("false");
    });
    expect(requests).toContainEqual({
      method: "PATCH",
      url: `/api/habitats/${habitatId}/plugins/enrollments/${enabledEnrollment.id}`,
      body: JSON.stringify({ enabled: false }),
      status: 200,
    });
  });

  it("keeps the enrollment and surfaces the refusal when a member who is not an administrator removes it", async () => {
    // Removal is administrator-only on the served route; this session is a
    // team member without the admin role.
    mountPluginsTab();

    const enrolledSection = screen
      .getByRole("heading", { name: /Enrolled Plugins/i })
      .closest("section") as HTMLElement;
    const betaRow = (await within(enrolledSection).findByText("interceptor-beta")).closest(
      "div.rounded-md",
    ) as HTMLElement;
    fireEvent.click(within(betaRow).getByLabelText("Remove enrollment"));
    fireEvent.click(await within(betaRow).findByRole("button", { name: "Confirm" }));

    expect(await screen.findByText("Insufficient permissions")).toBeTruthy();
    expect(screen.queryByText("Enrollment removed")).toBeNull();
    expect(within(enrolledSection).getByText("interceptor-beta")).toBeTruthy();
    expect(within(enrolledSection).getByText("beta-guard")).toBeTruthy();
    expect(requests).toContainEqual({
      method: "DELETE",
      url: `/api/habitats/${habitatId}/plugins/enrollments/${disabledEnrollment.id}`,
      status: 403,
    });
  });

  it("preserves genuinely empty states on a habitat with no enrollments or runs", async () => {
    mountPluginsTab(emptyHabitatId);

    expect(await screen.findByText("No plugins loaded.")).toBeTruthy();
    expect(
      await screen.findByText("No plugin enrollments. Create enrollments via the API or plugin manager."),
    ).toBeTruthy();
    expect(await screen.findByText("No plugin runs recorded.")).toBeTruthy();
    expect(screen.queryByText(/Failed to load/i)).toBeNull();
  });

  it("renders independent failure states when individual queries fail", async () => {
    // 1) Outsider receives 403 from real habitat-scoped routes while global /plugins stays 200.
    localStorage.setItem("orcy_token", outsiderToken);
    mountPluginsTab();

    expect(await screen.findByText("No plugins loaded.")).toBeTruthy();
    expect(
      await screen.findByText(/Failed to load enrollments: You do not have access to this habitat/i),
    ).toBeTruthy();
    expect(
      await screen.findByText(/Failed to load runs: You do not have access to this habitat/i),
    ).toBeTruthy();
    cleanup();

    // 2) Only runs fails (500) while enrollments and loaded succeed.
    localStorage.setItem("orcy_token", memberToken);
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      if (url.includes("/plugins/runs")) {
        return new Response(JSON.stringify({ error: "Run store unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(url, options);
    });
    mountPluginsTab();

    expect(await screen.findByText("detector-alpha")).toBeTruthy();
    expect(await screen.findByText("No plugins loaded.")).toBeTruthy();
    expect(await screen.findByText(/Failed to load runs: Run store unavailable/i)).toBeTruthy();
    expect(screen.queryByText(/Failed to load enrollments/i)).toBeNull();
    expect(screen.queryByText("No plugin runs recorded.")).toBeNull();
    cleanup();

    // 3) Only enrollments fails (500) while runs and loaded succeed.
    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      if (url.includes("/plugins/enrollments")) {
        return new Response(JSON.stringify({ error: "Enrollment query failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(url, options);
    });
    mountPluginsTab();

    expect(await screen.findByText("failed")).toBeTruthy();
    expect(await screen.findByText("No plugins loaded.")).toBeTruthy();
    expect(
      await screen.findByText(/Failed to load enrollments: Enrollment query failed/i),
    ).toBeTruthy();
    expect(screen.queryByText(/Failed to load runs/i)).toBeNull();
    expect(screen.queryByText(/No plugin enrollments/i)).toBeNull();
    cleanup();

    // 4) Only catalog (/plugins) fails (500) while enrollments and runs succeed.
    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      if (url === "/api/plugins") {
        return new Response(JSON.stringify({ error: "Catalog unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(url, options);
    });
    mountPluginsTab();

    expect(await screen.findByText("alpha-check")).toBeTruthy();
    expect(await screen.findByText("failed")).toBeTruthy();
    expect(
      await screen.findByText(/Failed to load plugins manifest: Catalog unavailable/i),
    ).toBeTruthy();
    expect(screen.queryByText(/Failed to load enrollments/i)).toBeNull();
    expect(screen.queryByText(/Failed to load runs/i)).toBeNull();
    cleanup();

    // 5) Malformed non-array enrollments/runs responses render failure states instead of fake empty states.
    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      if (url.includes("/plugins/enrollments")) {
        return new Response(JSON.stringify({ enrollments: [] }), { status: 200 });
      }
      if (url.includes("/plugins/runs")) {
        return new Response(JSON.stringify({ runs: [] }), { status: 200 });
      }
      return realFetch(url, options);
    });
    mountPluginsTab();

    expect(
      await screen.findByText(/Failed to load enrollments: Invalid plugin enrollments response/i),
    ).toBeTruthy();
    expect(
      await screen.findByText(/Failed to load runs: Invalid plugin runs response/i),
    ).toBeTruthy();
    expect(screen.queryByText(/No plugin enrollments/i)).toBeNull();
    expect(screen.queryByText("No plugin runs recorded.")).toBeNull();
    cleanup();

    // 6) Arrays containing malformed non-object members fail closed instead of dropping invalid rows.
    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      if (url.includes("/plugins/enrollments")) {
        return new Response(JSON.stringify([null]), { status: 200 });
      }
      if (url.includes("/plugins/runs")) {
        return new Response(JSON.stringify(["bad-run-row"]), { status: 200 });
      }
      if (url === "/api/plugins") {
        return new Response(JSON.stringify({ plugins: [42] }), { status: 200 });
      }
      return realFetch(url, options);
    });
    mountPluginsTab();

    expect(
      await screen.findByText(/Failed to load plugins manifest: Invalid plugins catalog response/i),
    ).toBeTruthy();
    expect(
      await screen.findByText(/Failed to load enrollments: Invalid plugin enrollments response/i),
    ).toBeTruthy();
    expect(
      await screen.findByText(/Failed to load runs: Invalid plugin runs response/i),
    ).toBeTruthy();
  });

  it("executes permitted toggle/refetch and delete/refetch against an authorized synthetic HTTP handler and reports errors without false success", async () => {
    // Seed a faithful served array of enrollments & runs matching the real API schema.
    let storeEnrollments = [
      { ...enabledEnrollment },
      { ...disabledEnrollment },
    ];
    const storeRuns = [{ ...failedRun }];
    const syntheticLog: Array<{ method: string; url: string; body?: unknown }> = [];
    let failNextPatch = false;

    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      const method = options.method ?? "GET";
      const rawBody = typeof options.body === "string" ? options.body : undefined;
      const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      syntheticLog.push({ method, url, body: parsedBody });

      if (method === "GET" && url === "/api/plugins") {
        return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
      }
      if (method === "GET" && url === `/api/habitats/${habitatId}/plugins/enrollments`) {
        return new Response(JSON.stringify(storeEnrollments), { status: 200 });
      }
      if (method === "GET" && url === `/api/habitats/${habitatId}/plugins/runs?limit=20`) {
        return new Response(JSON.stringify(storeRuns), { status: 200 });
      }
      if (method === "PATCH" && url.startsWith(`/api/habitats/${habitatId}/plugins/enrollments/`)) {
        if (failNextPatch) {
          return new Response(JSON.stringify({ error: "Forbidden by policy" }), { status: 403 });
        }
        const id = url.split("/").pop();
        storeEnrollments = storeEnrollments.map((row) =>
          row.id === id ? { ...row, enabled: parsedBody.enabled ? 1 : 0 } : row,
        );
        const updated = storeEnrollments.find((row) => row.id === id);
        return new Response(JSON.stringify(updated), { status: 200 });
      }
      if (method === "DELETE" && url.startsWith(`/api/habitats/${habitatId}/plugins/enrollments/`)) {
        const id = url.split("/").pop();
        storeEnrollments = storeEnrollments.filter((row) => row.id !== id);
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Unexpected route" }), { status: 500 });
    });

    mountPluginsTab();

    const enrolledSection = screen
      .getByRole("heading", { name: /Enrolled Plugins/i })
      .closest("section") as HTMLElement;
    const alphaRow = (await within(enrolledSection).findByText("detector-alpha")).closest(
      "div.rounded-md",
    ) as HTMLElement;
    const alphaSwitch = within(alphaRow).getByRole("switch");
    expect(alphaSwitch.getAttribute("aria-checked")).toBe("true");

    // 1) Toggle enabled -> disabled: sends { enabled: false }, shows success, refetches array, switch updates to false.
    const betaRowInitial = (await within(enrolledSection).findByText("interceptor-beta")).closest(
      "div.rounded-md",
    ) as HTMLElement;
    const betaSwitchInitial = within(betaRowInitial).getByRole("switch");
    const initialGetCount = syntheticLog.filter(
      (r) => r.method === "GET" && r.url === `/api/habitats/${habitatId}/plugins/enrollments`,
    ).length;

    fireEvent.click(alphaSwitch);
    // Only the clicked row's switch is disabled while in-flight; sibling rows remain interactive.
    expect((betaSwitchInitial as HTMLButtonElement).disabled).toBe(false);

    expect(await screen.findByText("Enrollment updated")).toBeTruthy();
    await waitFor(() => {
      const getCountAfter = syntheticLog.filter(
        (r) => r.method === "GET" && r.url === `/api/habitats/${habitatId}/plugins/enrollments`,
      ).length;
      expect(getCountAfter).toBeGreaterThan(initialGetCount);
      expect(alphaSwitch.getAttribute("aria-checked")).toBe("false");
    });
    expect(syntheticLog).toContainEqual({
      method: "PATCH",
      url: `/api/habitats/${habitatId}/plugins/enrollments/${enabledEnrollment.id}`,
      body: { enabled: false },
    });

    // 2) Rejection on subsequent toggle: shows error, no false success, switch stays false.
    failNextPatch = true;
    fireEvent.click(alphaSwitch);
    expect(await screen.findByText("Forbidden by policy")).toBeTruthy();
    expect(alphaSwitch.getAttribute("aria-checked")).toBe("false");

    // 3) Delete disabled enrollment: confirms, sends DELETE, refetches, row disappears.
    const betaRow = (await within(enrolledSection).findByText("interceptor-beta")).closest(
      "div.rounded-md",
    ) as HTMLElement;
    fireEvent.click(within(betaRow).getByLabelText("Remove enrollment"));
    fireEvent.click(await within(betaRow).findByRole("button", { name: "Confirm" }));

    expect(await screen.findByText("Enrollment removed")).toBeTruthy();
    await waitFor(() => {
      expect(within(enrolledSection).queryByText("interceptor-beta")).toBeNull();
    });
    expect(within(enrolledSection).getByText("detector-alpha")).toBeTruthy();
    expect(syntheticLog).toContainEqual({
      method: "DELETE",
      url: `/api/habitats/${habitatId}/plugins/enrollments/${disabledEnrollment.id}`,
      body: undefined,
    });
  });
});
