import { randomBytes } from "node:crypto";
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../../api/index.js";
import { queryKeys } from "../../lib/queryKeys.js";
import { notify } from "../../lib/toast.js";
import { GlassToaster } from "../ui/Toast.js";
import { toast } from "sonner";
import type { PrioritizationSettings, PublicHabitat } from "../../types/index.js";
import { HabitatSettingsDialog } from "./HabitatSettingsDialog.js";

// As in the Habitat export integration test, bridge the real browser transport
// to registered Fastify routes and a disposable SQL.js database.
const loadApi = (path: string): Promise<any> =>
  import(/* @vite-ignore */ `${process.cwd()}/../api/src/${path}.ts`);
const initial: PrioritizationSettings = {
  enabled: false,
  evaluateIntervalMinutes: 5,
  fallbackToManual: true,
  rules: [{
    id: "overdue",
    name: "Overdue tasks",
    enabled: true,
    condition: { type: "overdue", byDays: 2 },
    action: { type: "set_priority", value: "high" },
    priority: 0,
  }],
};

let app: any;
let db: any;
let habitats: any;
let habitatId: string;
let agentKey: string;
let memberToken: string;
let outsiderToken: string;
let requests: Array<{ method: string; url: string; status: number; body?: RequestInit["body"] }>;

beforeEach(async () => {
  const [fastify, zod, jwt, auth, rules, habitatRoutes, errors, orgs, teams, members, agents, schema] =
    await Promise.all([
      import("../../../../api/node_modules/fastify/fastify.js"),
      import("../../../../api/node_modules/fastify-type-provider-zod/dist/esm/index.js"),
      import(/* @vite-ignore */ `${process.cwd()}/../api/node_modules/jsonwebtoken/index.js`),
      loadApi("middleware/jwt-verification"), loadApi("routes/prioritization"),
      loadApi("routes/habitats"), loadApi("errors/plugin"), loadApi("repositories/organization"),
      loadApi("repositories/team"), loadApi("repositories/teamMember"), loadApi("repositories/agent"),
      loadApi("db/schema/index"),
    ]);
  db = await loadApi("db/index");
  habitats = await loadApi("repositories/habitat");
  await db.initTestDb();
  const secret = randomBytes(32).toString("hex");
  auth.setJwtSecret(secret);
  const token = (id: string) => jwt.default.sign(
    { sub: id, username: id, role: "editor" }, secret, { issuer: "orcy" },
  );
  const now = new Date().toISOString();
  for (const id of ["member", "outsider"]) {
    db.getDb().insert(schema.users).values({
      id, username: id, displayName: id, passwordHash: "unused", role: "editor",
      createdAt: now, updatedAt: now,
    }).run();
  }
  const org = orgs.createOrganization({ name: "Fixture", slug: "fixture" });
  const team = teams.createTeam({ organizationId: org.id, name: "Team", slug: "team" });
  members.addMember({ teamId: team.id, userId: "member", role: "member" });
  habitatId = habitats.createHabitat({ name: "Fixture", teamId: team.id }).id;
  habitats.updateHabitat(habitatId, { prioritizationSettings: initial, eventRetentionDays: 19 });
  agentKey = agents.createAgent({ name: "agent", type: "codex", domain: "ops" }).plainApiKey;

  app = fastify.default({ logger: false });
  app.setValidatorCompiler(zod.validatorCompiler);
  app.setSerializerCompiler(zod.serializerCompiler);
  await errors.registerErrorHandler(app);
  await app.register(rules.prioritizationRoutes, { prefix: "/api" });
  await app.register(habitatRoutes.habitatRoutes, { prefix: "/api" });
  await app.ready();

  memberToken = token("member");
  localStorage.setItem("orcy_token", memberToken);
  outsiderToken = token("outsider");
  requests = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const method = options.method ?? "GET";
    const response = await app.inject({ method, url, headers: options.headers, payload: options.body });
    requests.push({ method, url, status: response.statusCode, body: options.body });
    return new Response(response.body, { status: response.statusCode });
  });
});

afterEach(async () => {
  cleanup();
  toast.dismiss();
  await app?.close();
  db?.closeDb();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const button = (name: string) => screen.getByRole("button", { name });
const engine = () => screen.getByRole("switch", { name: "Enable Prioritization Engine" });
const interval = () => screen.getByLabelText("Evaluate Interval (min)");
async function save() {
  const saveButton = button("Save Prioritization Rules");
  await waitFor(() => expect(saveButton).toHaveProperty("disabled", false));
  fireEvent.click(saveButton);
}

function mountSettings() {
  function Fixture() {
    const [habitat, setHabitat] = useState<PublicHabitat | null>(null);
    return <>
      <button onClick={async () => setHabitat((await api.habitats.get(habitatId)).habitat)}>
        Open Habitat Settings
      </button>
      {habitat && <HabitatSettingsDialog
        habitat={habitat}
        open
        onClose={() => setHabitat(null)}
        onUpdate={() => setHabitat(null)}
        onDelete={vi.fn()}
      />}
    </>;
  }
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Fixture />
      <GlassToaster />
    </QueryClientProvider>,
  );
  return client;
}

async function openPrioritization() {
  fireEvent.click(button("Open Habitat Settings"));
  fireEvent.click(await screen.findByRole("button", { name: "Prioritization" }));
}

describe("Habitat Prioritization persistence", () => {
  it("saves changed rules and enabled state, then reopens from a fresh Habitat read", async () => {
    mountSettings();
    await openPrioritization();
    expect(engine().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(engine());
    fireEvent.change(interval(), { target: { value: "12" } });
    fireEvent.click(button("Advanced Mode (JSON)"));
    const changedRules = [{ ...initial.rules[0], name: "Escalate overdue work" }];
    fireEvent.change(screen.getByTestId("prio-rules-editor"), {
      target: { value: JSON.stringify(changedRules) },
    });
    const enabled = { ...initial, enabled: true, evaluateIntervalMinutes: 12, rules: changedRules };
    const before = habitats.getHabitatById(habitatId);
    await save();
    expect(await screen.findByText("Prioritization rules saved")).toBeTruthy();
    expect(requests).toContainEqual(expect.objectContaining({
      method: "PUT", url: `/api/habitats/${habitatId}/rules`, status: 200,
    }));
    expect(await api.habitats.getPrioritizationRules(habitatId)).toEqual({ rules: enabled });
    expect(habitats.getHabitatById(habitatId)).toEqual({
      ...before, updatedAt: expect.any(String), prioritizationSettings: enabled,
    });

    await openPrioritization();
    expect(engine().getAttribute("aria-checked")).toBe("true");
    expect(interval()).toHaveProperty("value", "12");
    expect(screen.getByText("Escalate overdue work")).toBeTruthy();
    fireEvent.click(engine());
    await save();
    await waitFor(() => expect(screen.getAllByText("Prioritization rules saved")).toHaveLength(2));
    const disabled = { ...enabled, enabled: false };
    expect(await api.habitats.getPrioritizationRules(habitatId)).toEqual({ rules: disabled });
    expect(habitats.getHabitatById(habitatId)).toEqual({
      ...before, updatedAt: expect.any(String), prioritizationSettings: disabled,
    });
    await openPrioritization();
    expect(engine().getAttribute("aria-checked")).toBe("false");
  });

  it("loads served defaults before the first save and preserves all default rules", async () => {
    habitats.updateHabitat(habitatId, { prioritizationSettings: null });
    const { rules: defaults } = await api.habitats.getPrioritizationRules(habitatId);
    let failRead!: (error: Error) => void;
    const readRules = vi.spyOn(api.habitats, "getPrioritizationRules")
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));

    const client = mountSettings();
    await openPrioritization();
    expect(screen.getByText("Loading prioritization rules…")).toBeTruthy();
    const saveButton = button("Save Prioritization Rules");
    expect(saveButton).toHaveProperty("disabled", true);
    await act(async () => failRead(new Error("Fixture read unavailable")));
    expect(await screen.findByText("Failed to load prioritization rules.")).toBeTruthy();
    expect(saveButton).toHaveProperty("disabled", true);
    fireEvent.click(saveButton);
    expect(requests.filter(({ method }) => method === "PUT")).toEqual([]);
    expect(habitats.getHabitatById(habitatId).prioritizationSettings).toBeNull();

    fireEvent.click(button("Retry"));
    const enabledToggle = await screen.findByRole("switch", { name: "Enable Prioritization Engine" });
    expect(enabledToggle.getAttribute("aria-checked")).toBe(String(defaults.enabled));
    expect(readRules).toHaveBeenCalledTimes(2);
    expect(interval()).toHaveProperty("value", String(defaults.evaluateIntervalMinutes));
    expect(screen.getByText(defaults.rules[0]!.name)).toBeTruthy();

    readRules.mockRejectedValueOnce(new Error("Fixture refresh unavailable"));
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.habitats.prioritizationRules(habitatId) });
    });
    expect(await screen.findByText("Failed to load prioritization rules.")).toBeTruthy();
    expect(saveButton).toHaveProperty("disabled", true);
    expect(screen.queryByLabelText("Evaluate Interval (min)")).toBeNull();
    fireEvent.click(saveButton);
    expect(requests.filter(({ method }) => method === "PUT")).toEqual([]);
    expect(habitats.getHabitatById(habitatId).prioritizationSettings).toBeNull();

    fireEvent.click(button("Retry"));
    await screen.findByLabelText("Evaluate Interval (min)");
    expect(readRules).toHaveBeenCalledTimes(4);
    fireEvent.change(interval(), { target: { value: "12" } });
    await save();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const expected = { ...defaults, evaluateIntervalMinutes: 12 };
    expect(await api.habitats.getPrioritizationRules(habitatId)).toEqual({ rules: expected });
    expect(habitats.getHabitatById(habitatId).prioritizationSettings).toEqual(expected);
  });

  it("preserves edited rules and interval through a failed fallback refresh and retry", async () => {
    habitats.updateHabitat(habitatId, { prioritizationSettings: null });
    const { rules: defaults } = await api.habitats.getPrioritizationRules(habitatId);
    const readRules = vi.spyOn(api.habitats, "getPrioritizationRules");
    const client = mountSettings();
    await openPrioritization();
    await screen.findByRole("switch", { name: "Enable Prioritization Engine" });
    const saveButton = button("Save Prioritization Rules");
    expect(readRules).toHaveBeenCalledTimes(1);

    const changedRules = [
      { ...defaults.rules[0]!, name: "Edited fallback rule" },
      ...defaults.rules.slice(1),
    ];
    const draftJson = JSON.stringify(changedRules);
    fireEvent.change(interval(), { target: { value: "12" } });
    fireEvent.click(button("Advanced Mode (JSON)"));
    fireEvent.change(screen.getByTestId("prio-rules-editor"), { target: { value: draftJson } });

    const queryKey = queryKeys.habitats.prioritizationRules(habitatId);
    await act(async () => { await client.invalidateQueries({ queryKey }); });
    expect(readRules).toHaveBeenCalledTimes(2);
    expect(interval()).toHaveProperty("value", "12");
    expect(screen.getByTestId("prio-rules-editor")).toHaveProperty("value", draftJson);

    readRules.mockRejectedValueOnce(new Error("Fixture refresh unavailable"));
    await act(async () => {
      await client.invalidateQueries({ queryKey });
    });
    expect(await screen.findByText("Failed to load prioritization rules.")).toBeTruthy();
    expect(saveButton).toHaveProperty("disabled", true);
    expect(screen.queryByLabelText("Evaluate Interval (min)")).toBeNull();
    expect(screen.queryByTestId("prio-rules-editor")).toBeNull();
    fireEvent.click(saveButton);
    expect(requests.filter(({ method }) => method === "PUT")).toEqual([]);
    expect(habitats.getHabitatById(habitatId).prioritizationSettings).toBeNull();

    fireEvent.click(button("Retry"));
    await screen.findByLabelText("Evaluate Interval (min)");
    expect(readRules).toHaveBeenCalledTimes(4);
    expect(interval()).toHaveProperty("value", "12");
    expect(screen.getByTestId("prio-rules-editor")).toHaveProperty("value", draftJson);
    await save();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const expected = { ...defaults, evaluateIntervalMinutes: 12, rules: changedRules };
    expect(requests.filter(({ method }) => method === "PUT").map((request) => ({
      ...request, body: JSON.parse(String(request.body)),
    }))).toEqual([{
      method: "PUT", url: `/api/habitats/${habitatId}/rules`, status: 200,
      body: expected,
    }]);
    expect(await api.habitats.getPrioritizationRules(habitatId)).toEqual({ rules: expected });
    expect(habitats.getHabitatById(habitatId).prioritizationSettings).toEqual(expected);
  });

  it("keeps invalid and refused saves visible and retries the preserved draft", async () => {
    const success = vi.spyOn(notify, "success");
    mountSettings();
    await openPrioritization();
    const before = habitats.getHabitatById(habitatId);
    fireEvent.click(engine());
    fireEvent.change(interval(), { target: { value: "2.5" } });
    await save();
    expect(screen.getByText(/positive whole number/)).toBeTruthy();
    expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);

    fireEvent.change(interval(), { target: { value: "12" } });
    fireEvent.click(button("Advanced Mode (JSON)"));
    const editor = screen.getByTestId("prio-rules-editor");
    const invalidJson = JSON.stringify([{ ...initial.rules[0], action: { type: "unsupported" } }]);
    fireEvent.change(editor, { target: { value: invalidJson } });
    await save();
    await waitFor(() => expect(requests.at(-1)?.status).toBe(400));
    expect(await screen.findByTestId("prio-validation-error")).toHaveProperty(
      "textContent", "Invalid rules payload",
    );

    expect(interval()).toHaveProperty("value", "12");
    expect(screen.getByTestId("prio-rules-editor")).toHaveProperty("value", invalidJson);
    expect(habitats.getHabitatById(habitatId)).toEqual(before);

    const changedRules = [{ ...initial.rules[0], name: "Edited rule after validation refusal" }];
    const draftJson = JSON.stringify(changedRules);
    fireEvent.change(editor, { target: { value: draftJson } });
    localStorage.setItem("orcy_token", outsiderToken);
    await save();
    await waitFor(() => expect(requests.at(-1)?.status).toBe(403));
    expect(await screen.findByTestId("prio-validation-error")).toHaveProperty(
      "textContent", "You do not have access to this habitat",
    );
    expect(interval()).toHaveProperty("value", "12");
    expect(screen.getByTestId("prio-rules-editor")).toHaveProperty("value", draftJson);
    expect(success).not.toHaveBeenCalled();
    expect(habitats.getHabitatById(habitatId)).toEqual(before);

    const url = `/api/habitats/${habitatId}/rules`;
    const headers = { "x-agent-api-key": agentKey };
    expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url, headers, payload: { enabled: true } })).statusCode).toBe(401);
    expect((await app.inject({ method: "PUT", url, payload: { enabled: true } })).statusCode).toBe(401);
    expect(habitats.getHabitatById(habitatId)).toEqual(before);

    localStorage.setItem("orcy_token", memberToken);
    await save();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(success).toHaveBeenCalledExactlyOnceWith("Prioritization rules saved");
    const expected = { ...initial, enabled: true, evaluateIntervalMinutes: 12, rules: changedRules };
    const writes = requests.filter(({ method }) => method === "PUT");
    expect(writes.map(({ status }) => status)).toEqual([400, 403, 200]);
    expect(writes.slice(1).map((request) => ({
      ...request, body: JSON.parse(String(request.body)),
    }))).toEqual([403, 200].map((status) => ({
      method: "PUT", url, status, body: expected,
    })));
    expect(habitats.getHabitatById(habitatId)).toEqual({
      ...before, updatedAt: expect.any(String), prioritizationSettings: expected,
    });
  });
});
