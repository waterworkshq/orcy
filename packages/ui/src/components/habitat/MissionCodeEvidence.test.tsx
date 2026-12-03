import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MissionCodeEvidence } from "./MissionCodeEvidence.js";
import { TaskCodeEvidence } from "./TaskCodeEvidence.js";

const empty = { groups: [], activeGaps: [], warnings: [], completeness: { status: "unknown" }, summary: { activeLinks: 0 } };
const evidence = (title: string) => ({ ...empty, compatibility: { overrides: [{ classification: "canonical", storedTarget: { type: "task", id: "x" }, value: {} }], effectiveCompleteness: { status: "unknown" }, truncation: {} }, groups: [{ evidenceType: "branch", items: [{ linkId: title, title, url: null, verificationState: "verified", linkSources: [], confidence: null, status: "active" }] }] });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("opens the selected stored child through authenticated evidence requests and resets on Mission change", async () => {
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
  const fetcher = vi.fn(async (url: string) => {
    const body = url.includes("/missions/")
      ? { ...empty, tasks: url.includes("mission-one") ? [{ taskId: "x", title: "Plain" }, { taskId: "feat-x", title: "Prefixed" }] : [{ taskId: "x", title: "Other mission" }] }
      : evidence(url.includes("feat-feat-x") ? "Prefixed evidence" : "Plain evidence");
    return { ok: true, status: 200, json: async () => body };
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><MissionCodeEvidence missionId="mission-one" /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Plain" }));
  expect(await screen.findByText("Plain evidence")).toBeTruthy();
  expect(screen.queryByText("No code evidence linked")).toBeNull();
  expect(screen.getByText("No direct Mission code evidence linked")).toBeTruthy();
  for (const name of ["Link Evidence", "Mark Not Applicable", "Report Gap"]) {
    expect(screen.getAllByRole("button", { name })).toHaveLength(1);
  }
  expect(screen.queryByRole("button", { name: "Clear Not Applicable" })).toBeNull();
  expect(fetcher).toHaveBeenCalledWith("/api/tasks/feat-x/code-evidence", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer synthetic-token" }) }));
  fireEvent.click(screen.getByRole("button", { name: "Prefixed" }));
  expect(await screen.findByText("Prefixed evidence")).toBeTruthy();
  expect(fetcher).toHaveBeenCalledWith("/api/tasks/feat-feat-x/code-evidence", expect.anything());
  view.rerender(<QueryClientProvider client={client}><MissionCodeEvidence missionId="mission-two" /></QueryClientProvider>);
  await screen.findByRole("button", { name: "Other mission" });
  await waitFor(() => expect(screen.queryByText("Prefixed evidence")).toBeNull());
  view.rerender(<QueryClientProvider client={client}><MissionCodeEvidence missionId="mission-one" /></QueryClientProvider>);
  await screen.findByRole("button", { name: "Prefixed" });
  expect(screen.queryByText("Prefixed evidence")).toBeNull();
  expect(screen.queryByText("Plain evidence")).toBeNull();
  view.rerender(<QueryClientProvider client={client}><TaskCodeEvidence taskId="x" /></QueryClientProvider>);
  await screen.findByText("Plain evidence");
  for (const name of ["Link Evidence", "Mark Not Applicable", "Report Gap", "Clear Not Applicable"]) {
    expect(screen.getByRole("button", { name })).toBeTruthy();
  }
});
