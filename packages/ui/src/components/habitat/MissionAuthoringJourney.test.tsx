import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { SessionStateProvider, useAccountSession } from "../../lib/sessionState.js";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { MissionDetailPage } from "../../pages/MissionDetailPage.js";
import { queryKeys } from "../../lib/queryKeys.js";
import type { MissionWithProgress } from "../../types/index.js";
import { CreateMissionForm } from "./CreateMissionForm.js";
import { EditMissionForm } from "./EditMissionForm.js";
import { notify } from "../../lib/toast.js";

const state = vi.hoisted(() => ({ mode: "release" as "release" | "feature", ready: true }));
vi.mock("../../lib/useHabitatData.js", async (load) => {
  const actual = await load<typeof import("../../lib/useHabitatData.js")>();
  return { ...actual,
    useTemplates: () => ({ data: { templates: [] } }),
    useHabitat: () => ({ data: state.ready ? { habitat: { id: "h1", roadmapSettings: { mode: state.mode } },
      columns: [{ id: "c1", name: "Backlog", isTerminal: false }], missions: [] } : undefined }),
  };
});
vi.mock("../../lib/toast.js", () => ({ notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("../ui/RichTextEditor.js", () => ({ RichTextEditor: ({ content, onChange, placeholder }: { content: string; onChange: (value: string) => void; placeholder?: string }) =>
  <textarea data-testid="draft-description" placeholder={placeholder} value={content} onChange={(event) => onChange(event.target.value)} /> }));

const base = {
  id: "m1", habitatId: "h1", columnId: "c1", title: "Original", description: "desc", acceptanceCriteria: "",
  priority: "high", labels: ["old"], status: "in_progress", displayOrder: 0, dependsOn: [], blocks: [],
  dueAt: null, slaMinutes: null, slaDeadlineAt: null, createdBy: "u1", createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z", version: 3, actualMinutes: null, plannedMinutes: null,
  planningAccuracy: null, completedAt: null, isArchived: false, sprintId: null,
  releaseGateType: "minor", releaseGateVersion: "v1.0", releaseDeadlineType: null, releaseDeadlineVersion: null,
  progress: { total: 0, pending: 0, claimed: 0, inProgress: 0, submitted: 0, approved: 0, done: 0,
    failed: 0, rejected: 0, percentage: 0 },
} as MissionWithProgress;
const fetchMock = vi.fn<typeof fetch>();
let writes: Array<{ url: string; method: string; data: Record<string, unknown> }>;
let failure: { code: string; message: string } | undefined;
let client: QueryClient;
beforeEach(() => {
  state.mode = "release";
  state.ready = true;
  writes = [];
  failure = undefined;
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  fetchMock.mockImplementation(async (input, init) => {
    const data = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    writes.push({ url: String(input), method: init?.method ?? "GET", data });
    if (failure) return new Response(JSON.stringify({ error: failure.message, code: failure.code }), { status: 409 });
    return new Response(JSON.stringify({ mission: { ...base, ...data, version: 4 } }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); });
function RetireSession() {
  const session = useAccountSession();
  return <button onClick={() => session.logout()}>Retire session</button>;
}
function wrapper({ children }: { children: ReactNode }) {
  return <SessionStateProvider><RetireSession /><QueryClientProvider client={client}>{children}</QueryClientProvider></SessionStateProvider>;
}
function field(label: string): HTMLInputElement | HTMLSelectElement {
  const element = screen.getByText(label, { selector: "label" }).parentElement?.querySelector("input, select");
  if (!element) throw new Error(`Missing visible field ${label}`);
  return element as HTMLInputElement | HTMLSelectElement;
}
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

describe("Mission authoring real transport journeys", () => {
  // GROUND: T3+T4+T5 Step 1 journey 1; PRD M2 (Create undefined omission, no POST version);
  // DESIGN §2 field table (labels split/trim/filter-empty omitted when empty).
  it("Create preserves POST-only fields and omitted empty optionals", async () => {
    render(<CreateMissionForm open onClose={vi.fn()} habitatId="h1" />, { wrapper });
    fireEvent.change(screen.getByPlaceholderText("Mission title"), { target: { value: "  New Mission  " } });
    fireEvent.change(field("Labels"), { target: { value: " a, , b " } });
    fireEvent.change(screen.getByPlaceholderText("What defines done for this mission"), { target: { value: "  Criteria  " } });
    fireEvent.click(screen.getByRole("button", { name: "Create Mission" }));
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0]).toEqual({ url: "/api/habitats/h1/missions", method: "POST",
      data: { columnId: "c1", title: "New Mission", priority: "medium", labels: ["a", "b"], acceptanceCriteria: "Criteria" } });
  });
  // GROUND: T3+T4+T5 Step 1 journey 2; PRD M4 (feature-mode hiding intact);
  // DESIGN §2 (feature mode hides release authoring; Create never submits an inapplicable version).
  it("feature-mode Create hides release authoring and omits stale release keys", async () => {
    const view = render(<CreateMissionForm open onClose={vi.fn()} habitatId="h1" />, { wrapper });
    fireEvent.change(field("Release Gate"), { target: { value: "minor" } });
    fireEvent.change(field("Gate Version"), { target: { value: "v2.0" } });
    fireEvent.change(field("Release Deadline"), { target: { value: "patch" } });
    fireEvent.change(field("Deadline Version"), { target: { value: "v3.0" } });
    state.mode = "feature";
    view.rerender(<CreateMissionForm open onClose={vi.fn()} habitatId="h1" />);
    expect(screen.queryByText("Release Gate")).toBeNull();
    expect(screen.queryByText("Release Deadline")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Mission title"), { target: { value: "Feature Mission" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Mission" }));
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].data).not.toHaveProperty("releaseGateType");
    expect(writes[0].data).not.toHaveProperty("releaseGateVersion");
    expect(writes[0].data).not.toHaveProperty("releaseDeadlineType");
    expect(writes[0].data).not.toHaveProperty("releaseDeadlineVersion");
  });
  // GROUND: T3+T4+T5 Step 1 journey 3 (expected RED: current [open, mission] reset effect);
  // PRD M5 (refetch of same open Mission keeps draft and captured baseline version);
  // DESIGN §3 (new prop object/version for same open id does not reset draft or version).
  it("Edit keeps dirty input AND opening version after same-id refetch", async () => {
    const view = render(<EditMissionForm open onClose={vi.fn()} mission={base} />, { wrapper });
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "  Typed  " } });
    view.rerender(<EditMissionForm open onClose={vi.fn()} mission={{ ...base, title: "Server", version: 4 }} />);
    expect((screen.getByDisplayValue("Typed") as HTMLInputElement).value).toBe("  Typed  ");
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0]).toMatchObject({ url: "/api/missions/m1", method: "PATCH", data: { title: "Typed", version: 3 } });
  });
  // GROUND: T3+T4+T5 Step 1 journey 4 (expected RED: unconditional Gate Version input, no null pair);
  // PRD M4 (version control only when type selected; clearing type clears pair at serialization);
  // DESIGN §2/§4 (clearing a type makes its version null even if stale text remains; wrap in type condition).
  it("clearing a release type hides its version control and PATCH clears the pair", async () => {
    render(<EditMissionForm open onClose={vi.fn()} mission={base} />, { wrapper });
    fireEvent.change(field("Release Gate"), { target: { value: "" } });
    expect(screen.queryByText("Gate Version")).toBeNull();
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].data).toMatchObject({ releaseGateType: null, releaseGateVersion: null });
  });
  // GROUND: T3+T4+T5 Step 1 journey 5 (expected RED: unconditional Deadline Version input, no null pair);
  // PRD M4; DESIGN §2/§4 — same pairing rule for the deadline control.
  it("clearing a release deadline hides its version control and PATCH clears the pair", async () => {
    render(<EditMissionForm open onClose={vi.fn()} mission={{ ...base, releaseDeadlineType: "patch", releaseDeadlineVersion: "v2.0" }} />, { wrapper });
    fireEvent.change(field("Release Deadline"), { target: { value: "" } });
    expect(screen.queryByText("Deadline Version")).toBeNull();
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].data).toMatchObject({ releaseDeadlineType: null, releaseDeadlineVersion: null });
  });
  // GROUND: T3+T4+T5 Step 1 journey 6 (expected RED: current Edit PATCHes hidden prefilled release values);
  // PRD M4 (feature-mode hiding is not permission to delete an existing hidden gate);
  // DESIGN §2 (Edit omits all release keys when release controls are hidden).
  it("feature-mode Edit does not silently clear hidden persisted release fields", async () => {
    state.mode = "feature";
    render(<EditMissionForm open onClose={vi.fn()} mission={base} />, { wrapper });
    expect(screen.queryByText("Release Gate")).toBeNull();
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].data).not.toHaveProperty("releaseGateType");
    expect(writes[0].data).not.toHaveProperty("releaseGateVersion");
    expect(writes[0].data).not.toHaveProperty("releaseDeadlineType");
    expect(writes[0].data).not.toHaveProperty("releaseDeadlineVersion");
  });
  it("unresolved Habitat data keeps Edit release fields out of the PATCH", async () => {
    state.ready = false;
    render(<EditMissionForm open onClose={vi.fn()} mission={base} />, { wrapper });
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].data).not.toHaveProperty("releaseGateType");
    expect(writes[0].data).not.toHaveProperty("releaseGateVersion");
    expect(writes[0].data).not.toHaveProperty("releaseDeadlineType");
    expect(writes[0].data).not.toHaveProperty("releaseDeadlineVersion");
  });
  // GROUND: T3+T4+T5 Step 1 journey 7; PRD M5 (close/reopen or identity change reinitializes);
  // DESIGN §3 (sessionKey = open/closed + selected id; those triggers reset, refetch does not).
  it("close/reopen and identity change capture a fresh baseline, unlike refetch", async () => {
    const close = vi.fn();
    const view = render(<EditMissionForm open onClose={close} mission={base} />, { wrapper });
    view.rerender(<EditMissionForm open={false} onClose={close} mission={{ ...base, title: "Server", version: 4 }} />);
    view.rerender(<EditMissionForm open onClose={close} mission={{ ...base, title: "Server", version: 4 }} />);
    await waitFor(() => expect(screen.getByDisplayValue("Server")).toBeTruthy());
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].data.version).toBe(4);
    view.rerender(<EditMissionForm open onClose={close} mission={{ ...base, id: "m2", title: "Other", version: 8 }} />);
    await waitFor(() => expect(screen.getByDisplayValue("Other")).toBeTruthy());
    save();
    await waitFor(() => expect(writes.length).toBe(2));
    expect(writes[1]).toMatchObject({ url: "/api/missions/m2", data: { title: "Other", version: 8 } });
  });
  // GROUND: T3+T4+T5 Step 1 journey 8 (expected RED after conflict: current reset effect discards the draft);
  // PRD M3 (typed VERSION_CONFLICT vs other guard errors preserved) + M5 (draft survives conflict/refetch);
  // DESIGN §3/§4 (form keeps its draft/version after conflict; no generic 409 fallback).
  it.each([
    ["VERSION_CONFLICT", "Version conflict", "This mission was edited elsewhere — refresh and try again"],
    ["MISSION_GATE_CLEAR_BLOCKED", "Activate the corrective Mission first", "Activate the corrective Mission first"],
  ])("preserves typed %s feedback through the actual transport", async (code, message, expected) => {
    failure = { code, message };
    const view = render(<EditMissionForm open onClose={vi.fn()} mission={base} />, { wrapper });
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "Typed" } });
    save();
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(expected));
    view.rerender(<EditMissionForm open onClose={vi.fn()} mission={{ ...base, title: "Server", version: 4 }} />);
    expect(screen.getByDisplayValue("Typed")).toBeTruthy();
    save();
    await waitFor(() => expect(writes.length).toBe(2));
    expect(writes[1].data.version).toBe(3);
  });
  it("retired Create sessions emit no success or close continuation", async () => {
    let resolveWrite!: (response: Response) => void;
    const close = vi.fn();
    fetchMock.mockImplementationOnce(async (input, init) => {
      const data = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      writes.push({ url: String(input), method: init?.method ?? "GET", data });
      return new Promise<Response>((resolve) => { resolveWrite = resolve; });
    });
    render(<CreateMissionForm open onClose={close} habitatId="h1" />, { wrapper });
    fireEvent.change(screen.getByPlaceholderText("Mission title"), { target: { value: "Deferred Mission" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Mission" }));
    await waitFor(() => expect(writes.length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Retire session" }));
    await act(async () => { resolveWrite(new Response(JSON.stringify({ mission: base }), { status: 200 })); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(close).not.toHaveBeenCalled();
    expect(notify.success).not.toHaveBeenCalled();
  });
});

// Real MissionDetailPage + EditMissionForm over a held-back PATCH transport:
// a save result may close/report only the presentation that started it.
describe("Mission edit stale save (real MissionDetailPage)", () => {
  class FakeEventSource {
    addEventListener() {}
    removeEventListener() {}
    close() {}
  }
  let serverMission: MissionWithProgress;
  let patchWrites: Array<Record<string, unknown>>;
  let patchMode: "hold-success" | "hold-conflict" | "hold-success-then-hold-conflict" | "success" | "conflict";
  let settlePatch: (() => void) | undefined;
  let patchSettlers: Array<() => void>;

  beforeEach(() => {
    serverMission = { ...base };
    patchWrites = [];
    patchMode = "success";
    patchSettlers = [];
    // Settles the oldest held PATCH, so concurrent held saves settle in order.
    settlePatch = () => { patchSettlers.shift()?.(); };
    localStorage.removeItem("orcy_token");
    vi.stubGlobal("EventSource", FakeEventSource);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "PATCH" && url === "/api/missions/m1") {
        const data = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchWrites.push(data);
        const success = () => {
          serverMission = { ...base, ...data, title: String(data.title ?? base.title), version: 4 } as MissionWithProgress;
          return new Response(JSON.stringify({ mission: serverMission }), { status: 200 });
        };
        const conflict = () => new Response(
          JSON.stringify({ error: "Version conflict", code: "VERSION_CONFLICT" }), { status: 409 });
        if (patchMode === "hold-success") return new Promise<Response>((resolve) => { patchSettlers.push(() => resolve(success())); });
        if (patchMode === "hold-conflict") return new Promise<Response>((resolve) => { patchSettlers.push(() => resolve(conflict())); });
        if (patchMode === "hold-success-then-hold-conflict") {
          const settle = patchWrites.length === 1 ? success : conflict;
          return new Promise<Response>((resolve) => { patchSettlers.push(() => resolve(settle())); });
        }
        return patchMode === "conflict" ? conflict() : success();
      }
      if (url === "/api/missions/m1/details") {
        return new Response(JSON.stringify({
          mission: serverMission, tasks: [], events: [],
          progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
          dependencies: { dependsOn: [], blocks: [] },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
  });

  function renderPage() {
    return render(
      <MemoryRouter initialEntries={["/missions/m1"]}>
        <Routes><Route path="/missions/:id" element={<MissionDetailPage />} /></Routes>
      </MemoryRouter>, { wrapper });
  }
  async function openEdit() {
    fireEvent.click(screen.getByRole("button", { name: /^edit$/i }));
    return screen.findByDisplayValue("Original");
  }
  async function dismissAndReopenWithSecondDraft() {
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "First draft" } });
    save();
    await waitFor(() => expect(patchWrites).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openEdit();
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "Second draft" } });
  }
  async function dismissWithoutReopen() {
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "First draft" } });
    save();
    await waitFor(() => expect(patchWrites).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }

  it("stale success leaves the reopened form open with its draft and reports nothing", async () => {
    patchMode = "hold-success";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    await dismissAndReopenWithSecondDraft();
    await act(async () => { settlePatch?.(); });
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeTruthy();
    expect((screen.getByDisplayValue("Second draft") as HTMLInputElement).value).toBe("Second draft");
    // Suppressing dialog effects does not suppress cache reconciliation:
    // the successful first save is reflected in the details query data.
    await waitFor(() => {
      const data = client.getQueryData<{ mission: MissionWithProgress }>(queryKeys.missions.details("m1"));
      expect(data?.mission.title).toBe("First draft");
    });
    expect((screen.getByDisplayValue("Second draft") as HTMLInputElement).value).toBe("Second draft");
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    // The reopened draft still carries the baseline captured at reopen (v3),
    // so its next save conflicts against the server's v4 and reports in place.
    patchMode = "conflict";
    save();
    await waitFor(() => expect(patchWrites).toHaveLength(2));
    expect(patchWrites[1]).toMatchObject({ title: "Second draft", version: 3 });
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(
      "This mission was edited elsewhere — refresh and try again"));
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeTruthy();
    expect((screen.getByDisplayValue("Second draft") as HTMLInputElement).value).toBe("Second draft");
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("reopened editor's Save is enabled while the abandoned PATCH is held and sends its own PATCH", async () => {
    patchMode = "hold-success";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    await dismissAndReopenWithSecondDraft();
    const saveButton = screen.getByRole("button", { name: "Save Changes" }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);
    // A save from the reopened editor goes out while the first PATCH is held.
    save();
    await waitFor(() => expect(patchWrites).toHaveLength(2));
    expect(patchWrites[1]).toMatchObject({ title: "Second draft", version: 3 });
    // Settling the abandoned first save is silent and keeps the new draft open.
    await act(async () => { settlePatch?.(); });
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeTruthy();
    expect((screen.getByDisplayValue("Second draft") as HTMLInputElement).value).toBe("Second draft");
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    // Settling the reopened editor's own save closes it with the success toast.
    await act(async () => { settlePatch?.(); });
    await waitFor(() => expect(notify.success).toHaveBeenCalledTimes(1));
    expect(notify.success).toHaveBeenCalledWith("Mission updated");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("reopened editor's own held PATCH disables Save with a spinner until its conflict settle clears both", async () => {
    patchMode = "hold-success-then-hold-conflict";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    await dismissAndReopenWithSecondDraft();
    const saveButton = () => screen.getByRole("button", { name: "Save Changes" }) as HTMLButtonElement;
    expect(saveButton().disabled).toBe(false);
    save();
    await waitFor(() => expect(patchWrites).toHaveLength(2));
    expect(patchWrites[1]).toMatchObject({ title: "Second draft", version: 3 });
    // The reopened editor's own PATCH is in flight: Save disabled, spinner on.
    expect(saveButton().disabled).toBe(true);
    expect(saveButton().querySelector("svg.animate-spin")).not.toBeNull();
    // Settling the abandoned first save is silent and must not clear the
    // reopened editor's own pending state.
    await act(async () => { settlePatch?.(); });
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeTruthy();
    expect((screen.getByDisplayValue("Second draft") as HTMLInputElement).value).toBe("Second draft");
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    expect(saveButton().disabled).toBe(true);
    expect(saveButton().querySelector("svg.animate-spin")).not.toBeNull();
    // Its conflict settle keeps the dialog and draft, and clears pending.
    await act(async () => { settlePatch?.(); });
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(
      "This mission was edited elsewhere — refresh and try again"));
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeTruthy();
    expect((screen.getByDisplayValue("Second draft") as HTMLInputElement).value).toBe("Second draft");
    expect(saveButton().disabled).toBe(false);
    expect(saveButton().querySelector("svg.animate-spin")).toBeNull();
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("stale conflict leaves the reopened form open with its draft and reports nothing", async () => {
    patchMode = "hold-conflict";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    await dismissAndReopenWithSecondDraft();
    await act(async () => { settlePatch?.(); });
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeTruthy();
    expect((screen.getByDisplayValue("Second draft") as HTMLInputElement).value).toBe("Second draft");
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("dismissed without reopen: a late conflict still reports its toast and no dialog is open", async () => {
    patchMode = "hold-conflict";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    await dismissWithoutReopen();
    await act(async () => { settlePatch?.(); });
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(
      "This mission was edited elsewhere — refresh and try again"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("dismissed without reopen: a late success still reports its toast and no dialog is open", async () => {
    patchMode = "hold-success";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    await dismissWithoutReopen();
    await act(async () => { settlePatch?.(); });
    await waitFor(() => expect(notify.success).toHaveBeenCalledWith("Mission updated"));
    await waitFor(() => {
      const data = client.getQueryData<{ mission: MissionWithProgress }>(queryKeys.missions.details("m1"));
      expect(data?.mission.title).toBe("First draft");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("current success closes its own form and query data reflects the saved values", async () => {
    patchMode = "success";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "Saved title" } });
    save();
    await waitFor(() => expect(notify.success).toHaveBeenCalledWith("Mission updated"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => {
      const data = client.getQueryData<{ mission: MissionWithProgress }>(queryKeys.missions.details("m1"));
      expect(data?.mission.title).toBe("Saved title");
      expect(data?.mission.version).toBe(4);
    });
  });

  it("current conflict preserves the draft and shows actionable feedback", async () => {
    patchMode = "conflict";
    renderPage();
    await screen.findAllByText("Original");
    await openEdit();
    fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "Conflict draft" } });
    save();
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(
      "This mission was edited elsewhere — refresh and try again"));
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeTruthy();
    expect((screen.getByDisplayValue("Conflict draft") as HTMLInputElement).value).toBe("Conflict draft");
    expect(notify.success).not.toHaveBeenCalled();
  });
});
