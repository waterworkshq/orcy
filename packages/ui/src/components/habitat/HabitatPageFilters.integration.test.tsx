import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { DrawerBridgeProvider } from "../layout/DrawerBridgeContext.js";
import { HabitatPage } from "./HabitatPage.js";

vi.mock("../../hooks/useSSE.js", () => ({ useSSE: () => {} }));
vi.mock("../../hooks/useSSENotifications.js", () => ({ useSSENotifications: () => {} }));
vi.mock("../../hooks/usePresence.js", () => ({ usePresence: () => {} }));
vi.mock("../../hooks/useMediaQuery.js", () => ({ useIsMobile: () => false }));

const habitatId = "board-1";
const habitatPath = `/api/habitats/${habitatId}`;
const column = { id: "todo", name: "Todo", habitatId, order: 0 };
const missions = [
  { id: "m1", title: "Alpha Mission", priority: "high", status: "in_progress", description: "Task planning" },
  { id: "m2", title: "Beta Mission", priority: "low", status: "review", description: "Second Mission" },
].map((mission) => ({
  ...mission,
  habitatId,
  columnId: column.id,
  labels: [],
  dependsOn: [],
  blocks: [],
  progress: { total: 0, percentage: 0 },
}));

const tasks = [
  { id: "t1", title: "Gated Task", status: "pending", priority: "high", assignedAgentId: null, gated: true },
  { id: "t2", title: "Ready Task", status: "pending", priority: "low", assignedAgentId: "a1", gated: false },
  { id: "t3", title: "Finished Task", status: "done", priority: "high", assignedAgentId: "a1", gated: false },
];
const candidates = [
  { id: "c1", sourceTitle: "GitHub candidate", provider: "github", reviewStatus: "new" },
  { id: "c2", sourceTitle: "Jira candidate", provider: "jira", reviewStatus: "new" },
];
const savedFilters = [
  { id: "sf1", name: "Blocked by Workflow", isBuiltin: true,
    filterConfig: { status: "pending", hasUnmetWorkflowGates: true } },
  { id: "sf2", name: "Legacy Task View", isBuiltin: false,
    filterConfig: { assignedAgentId: "unassigned", priority: "high", columnId: "old-column", search: "Task", hasUnmetWorkflowGates: "false" } },
  { id: "sf3", name: "Legacy Mixed View", isBuiltin: false,
    filterConfig: { status: "review", priority: "low", assignedAgentId: { id: "a1" }, search: ["Task"], isArchived: true } },
];

function CurrentLocation() {
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="Current URL">{useLocation().search}</output>
      <button type="button" onClick={() => navigate(-1)}>Go back</button>
    </>
  );
}

function mount(search = "", { allowTasks = true } = {}) {
  const requests: URL[] = [];
  localStorage.setItem("orcy_token", "fixture-token");
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input, "http://orcy.test");
    requests.push(url);
    const params = url.searchParams;
    switch (url.pathname) {
      case habitatPath:
        return Response.json({ habitat: { id: habitatId, name: "Filter Habitat" }, columns: [column], missions });
      case `${habitatPath}/tasks`: {
        if (!allowTasks || new Headers(init.headers).get("Authorization") !== "Bearer fixture-token") {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        const visible = tasks.filter((task) =>
          (!params.has("status") || params.get("status") === task.status) &&
          (!params.has("priority") || params.get("priority") === task.priority) &&
          (!params.has("search") || task.title.toLowerCase().includes(params.get("search")!.toLowerCase())) &&
          (!params.has("assignedAgentId") || (params.get("assignedAgentId") || null) === task.assignedAgentId) &&
          (params.get("hasUnmetWorkflowGates") !== "true" || task.gated));
        return Response.json({ tasks: visible, total: visible.length });
      }
      case `${habitatPath}/intake-candidates`: {
        const visible = candidates.filter((candidate) =>
          (!params.has("provider") || params.get("provider") === candidate.provider) &&
          (!params.has("reviewStatus") || params.get("reviewStatus") === candidate.reviewStatus));
        return Response.json({ candidates: visible, total: visible.length });
      }
      case `${habitatPath}/saved-filters`:
        return Response.json({ savedFilters });
      case "/api/agents":
        return Response.json({ agents: [{ id: "a1", name: "Agent One" }] });
      default:
        return Response.json({ missions: [], total: 0, pulses: [], insights: [], skills: [] });
    }
  }));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DrawerBridgeProvider>
        <MemoryRouter initialEntries={["/previous", `/habitats/${habitatId}${search}`]}>
          <Routes>
            <Route path="/previous" element={
              <>
                <h1>Previous page</h1>
                <Link to={`/habitats/${habitatId}?view=table&status=done`}>Open completed Tasks</Link>
              </>
            } />
            <Route path="/habitats/:habitatId" element={<><HabitatPage /><CurrentLocation /></>} />
          </Routes>
        </MemoryRouter>
      </DrawerBridgeProvider>
    </QueryClientProvider>,
  );
  return { requests, taskQueries: () => requests.filter((url) => url.pathname === `${habitatPath}/tasks`).map((url) => url.searchParams) };
}

function currentParams() {
  return new URLSearchParams(screen.getByLabelText("Current URL").textContent ?? "");
}

function switchTo(view: "board" | "table" | "intake") {
  fireEvent.click(screen.getByTestId(`view-toggle-${view}`));
}

async function applySavedView(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "Views" }));
  fireEvent.click(await screen.findByText(name));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.removeItem("orcy_token");
});

describe("Habitat view filters", () => {
  it("offers Mission filters on Board and suppresses unsupported Task criteria from old URLs", async () => {
    const { taskQueries } = mount("?assignedAgentId=a1&tab=activity");
    await screen.findByText("Alpha Mission");
    expect(screen.getByText("Beta Mission")).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "All Agents" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "high" }));
    expect(screen.getByText("Alpha Mission")).toBeInTheDocument();
    expect(screen.queryByText("Beta Mission")).not.toBeInTheDocument();
    expect(taskQueries()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByText("Beta Mission")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "review" }));
    expect(screen.getByText("Beta Mission")).toBeInTheDocument();
    expect(screen.queryByText("Alpha Mission")).not.toBeInTheDocument();
    expect(currentParams().get("assignedAgentId")).toBe("a1");
    expect(currentParams().get("tab")).toBe("activity");
  });

  it("keeps Missions visible for legacy Task-only statuses", async () => {
    mount("?status=pending");
    expect(await screen.findByText("Alpha Mission")).toBeInTheDocument();
    expect(screen.getByText("Beta Mission")).toBeInTheDocument();
  });

  it("uses URL criteria in the scoped Table request and only renders returned Tasks", async () => {
    const { taskQueries } = mount("?view=table&status=done&priority=high&assignedAgentId=a1&search=Finished");
    expect(await screen.findByText("Finished Task")).toBeInTheDocument();
    expect(screen.queryByText("Gated Task")).not.toBeInTheDocument();
    expect(screen.queryByText("Ready Task")).not.toBeInTheDocument();
    expect(Object.fromEntries(taskQueries().at(-1)!)).toEqual({
      status: "done", priority: "high", assignedAgentId: "a1", search: "Finished",
    });
  });

  it("updates results from the single Table search and preserves navigation on clear", async () => {
    const { taskQueries } = mount("?view=table&tab=activity&status=review&priority=bad&assignedAgentId=a1&assignedAgentId=a2");
    await screen.findByText("Ready Task");
    expect(Object.fromEntries(taskQueries().at(-1)!)).toEqual({});
    expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();

    const search = screen.getByPlaceholderText("Search tasks...");
    fireEvent.change(search, { target: { value: "G" } });
    fireEvent.change(search, { target: { value: "Gated" } });
    await waitFor(() => expect(screen.queryByText("Ready Task")).not.toBeInTheDocument());
    expect(await screen.findByText("Gated Task")).toBeInTheDocument();
    expect(taskQueries().map((params) => params.get("search"))).toEqual([null, "Gated"]);

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(await screen.findByText("Ready Task")).toBeInTheDocument();
    expect(currentParams().get("tab")).toBe("activity");
    expect(currentParams().get("view")).toBe("table");
  });

  it("replaces typing history and leaves Back available for navigation", async () => {
    mount("?view=table&tab=activity");
    await screen.findByText("Ready Task");
    const search = screen.getByPlaceholderText("Search tasks...");
    fireEvent.change(search, { target: { value: "G" } });
    fireEvent.change(search, { target: { value: "Gated" } });
    await waitFor(() => expect(currentParams().get("search")).toBe("Gated"));

    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(await screen.findByRole("heading", { name: "Previous page" })).toBeInTheDocument();
  });

  it("sends a discrete filter immediately with the pending search text", async () => {
    const { taskQueries } = mount("?view=table");
    await screen.findByText("Ready Task");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    fireEvent.change(screen.getByPlaceholderText("Search tasks..."), { target: { value: "Ready" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Task status" }), { target: { value: "pending" } });
    await act(async () => {});

    expect(taskQueries().map((params) => Object.fromEntries(params))).toEqual([
      {}, { search: "Ready", status: "pending" },
    ]);
  });

  it("clears selections from the previous result set when Table criteria change", async () => {
    mount("?view=table");
    await screen.findByText("Ready Task");
    fireEvent.click(screen.getByTestId("select-t2"));
    expect(screen.getByText("1 task selected")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: "Task status" }), { target: { value: "done" } });
    await waitFor(() => expect(screen.queryByText("Ready Task")).not.toBeInTheDocument());
    expect(await screen.findByText("Finished Task")).toBeInTheDocument();
    expect(screen.queryByText("1 task selected")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(await screen.findByTestId("select-t2")).not.toBeChecked();
  });

  it("does not carry a Table selection into a remounted filtered view", async () => {
    mount("?view=table");
    await screen.findByText("Ready Task");
    fireEvent.click(screen.getByTestId("select-t2"));
    expect(screen.getByText("1 task selected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    fireEvent.click(await screen.findByRole("link", { name: "Open completed Tasks" }));
    expect(await screen.findByText("Finished Task")).toBeInTheDocument();
    expect(screen.queryByText("Ready Task")).not.toBeInTheDocument();
    expect(screen.queryByText("1 task selected")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(await screen.findByTestId("select-t2")).not.toBeChecked();
  });

  it("applies the built-in workflow predicate when switching from Board to Table", async () => {
    const { taskQueries } = mount("?tab=activity");
    await screen.findByText("Alpha Mission");
    await applySavedView("Blocked by Workflow");
    expect(screen.getByText("Some saved filters do not apply to this view.")).toBeInTheDocument();
    expect(screen.getByText("Alpha Mission")).toBeInTheDocument();
    switchTo("table");
    expect(await screen.findByText("Gated Task")).toBeInTheDocument();
    expect(screen.queryByText("Ready Task")).not.toBeInTheDocument();
    expect(Object.fromEntries(taskQueries().at(-1)!)).toEqual({
      status: "pending", hasUnmetWorkflowGates: "true",
    });
    expect(currentParams().get("tab")).toBe("activity");

    switchTo("board");
    expect(await screen.findByText("Beta Mission")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Blocked by workflow" })).not.toBeInTheDocument();
    switchTo("table");
    expect(await screen.findByText("Gated Task")).toBeInTheDocument();
  });

  it("keeps compatible legacy saved predicates across views and sends the unassigned sentinel", async () => {
    const { taskQueries } = mount("?tab=activity");
    await screen.findByText("Alpha Mission");
    await applySavedView("Legacy Task View");
    expect(screen.getByText("Alpha Mission")).toBeInTheDocument();
    expect(screen.queryByText("Beta Mission")).not.toBeInTheDocument();

    switchTo("table");
    expect(await screen.findByText("Gated Task")).toBeInTheDocument();
    expect(screen.queryByText("Finished Task")).not.toBeInTheDocument();
    expect(Object.fromEntries(taskQueries().at(-1)!)).toEqual({
      priority: "high", assignedAgentId: "", search: "Task",
    });

    await applySavedView("Legacy Mixed View");
    expect(await screen.findByText("Ready Task")).toBeInTheDocument();
    expect(screen.queryByText("Gated Task")).not.toBeInTheDocument();
    expect(Object.fromEntries(taskQueries().at(-1)!)).toEqual({ priority: "low" });

    switchTo("board");
    expect(await screen.findByText("Beta Mission")).toBeInTheDocument();
    expect(screen.queryByText("Alpha Mission")).not.toBeInTheDocument();
  });

  it("keeps only Intake candidate filters usable and restores compatible criteria on return", async () => {
    const { requests, taskQueries } = mount("?view=intake&status=pending&priority=low&columnId=old-column");
    const github = await screen.findByRole("button", { name: /GitHub candidate/ });
    expect(github).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Views" })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Search (features|tasks)/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "low" })).not.toBeInTheDocument();
    expect(taskQueries()).toHaveLength(0);
    const provider = screen.getAllByRole("combobox").find((select) =>
      within(select).queryByRole("option", { name: "All providers" }))!;
    fireEvent.change(provider, { target: { value: "github" } });
    expect(await screen.findByRole("button", { name: /GitHub candidate/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Jira candidate/ })).not.toBeInTheDocument();
    expect(requests.filter((url) => url.pathname === `${habitatPath}/intake-candidates`).at(-1)?.search)
      .toBe("?reviewStatus=new&provider=github");

    switchTo("table");
    expect(await screen.findByText("Ready Task")).toBeInTheDocument();
    expect(screen.queryByText("Gated Task")).not.toBeInTheDocument();
    expect(Object.fromEntries(taskQueries().at(-1)!)).toEqual({ status: "pending", priority: "low" });
  });

  it("focuses the active search field by keyboard and preserves the scoped access error", async () => {
    const { taskQueries } = mount("", { allowTasks: false });
    await screen.findByText("Alpha Mission");
    fireEvent.keyDown(document.body, { key: "/" });
    expect(screen.getByPlaceholderText("Search features...")).toHaveFocus();
    switchTo("table");
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: "/" });
    expect(screen.getByPlaceholderText("Search tasks...")).toHaveFocus();
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load tasks");
    expect(screen.queryByText("Gated Task")).not.toBeInTheDocument();
    expect(taskQueries()).toHaveLength(1);
  });
});
