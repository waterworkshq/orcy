import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ScheduledTasksTab } from "./ScheduledTasksTab.js";

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ScheduledTasksTab habitatId="hab-1" />
    </QueryClientProvider>,
  );
  return client;
}

const sampleTask = {
  id: "st-1",
  habitatId: "hab-1",
  templateId: null,
  name: "Weekly Sprint",
  description: "Create weekly sprint feature",
  scheduleType: "cron",
  cronExpression: "0 9 * * 1",
  intervalMinutes: null,
  scheduledAt: null,
  timezone: "UTC",
  missionTitle: "Sprint {{date}}",
  missionDescription: "Weekly sprint",
  missionPriority: "medium",
  missionLabels: ["sprint"],
  missionDomain: null,
  handlerKey: null,
  tasksTemplate: [],
  enabled: true,
  lastRunAt: "2025-01-01T09:00:00Z",
  nextRunAt: "2025-01-06T09:00:00Z",
  runCount: 5,
  lastCreatedMissionId: "feat-100",
  createdBy: "user-1",
  createdAt: "2024-12-01T00:00:00Z",
  updatedAt: "2025-01-01T09:00:00Z",
};

let releasePending: (() => void) | null = null;

afterEach(() => {
  releasePending?.();
  releasePending = null;
  cleanup();
  vi.unstubAllGlobals();
});

describe("Scheduled Tasks read feedback", () => {
  it("shows unavailable state with Retry and no Add/empty wording on 503, then renders rows on retry", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/scheduled-tasks")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json({ scheduledTasks: [sampleTask] });
        }
        if (url.endsWith("/templates")) return Response.json({ templates: [] });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/scheduled tasks unavailable/i);
    expect(screen.queryByText(/No scheduled tasks configured/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add scheduled task/i })).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry scheduled tasks/i }));

    expect(await screen.findByText("Weekly Sprint")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add scheduled task/i })).toBeInTheDocument();
  });

  it("shows genuine empty state after retry succeeds with empty list", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/scheduled-tasks")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json({ scheduledTasks: [] });
        }
        if (url.endsWith("/templates")) return Response.json({ templates: [] });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/scheduled tasks unavailable/i);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry scheduled tasks/i }));

    expect(
      await screen.findByText("No scheduled tasks configured. Create one to automate recurring work."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add scheduled task/i })).toBeInTheDocument();
  });

  it("shows genuine empty state and Add Scheduled Task on a successful empty read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/scheduled-tasks")) return Response.json({ scheduledTasks: [] });
        if (url.endsWith("/templates")) return Response.json({ templates: [] });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(
      await screen.findByText("No scheduled tasks configured. Create one to automate recurring work."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add scheduled task/i })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves loading state while read is pending", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url: string) =>
          new Promise<Response>((resolve) => {
            if (url.endsWith("/templates")) {
              resolve(Response.json({ templates: [] }));
              return;
            }
            releasePending = () => resolve(Response.json({ scheduledTasks: [] }));
          }),
      ),
    );

    mount();

    expect(screen.getByText("Loading scheduled tasks...")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
