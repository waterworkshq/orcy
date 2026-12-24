import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReviewRulesTab } from "./ReviewRulesTab.js";
import { ChatIntegrationsTab } from "./ChatIntegrationsTab.js";
import { AutomationTab } from "./AutomationTab.js";
import { ScheduledTasksTab } from "./ScheduledTasksTab.js";

interface TabCase {
  name: string;
  renderTab: () => React.ReactElement;
  endpoint: string;
  emptyPayload: unknown;
  rowsPayload: unknown;
  rowText: string;
  emptyText: string;
  controlName: RegExp;
  loadingText: string;
  unavailablePattern: RegExp;
  staleText: string;
  retryName: RegExp;
}

const TABS: TabCase[] = [
  {
    name: "Review Rules",
    renderTab: () => <ReviewRulesTab habitatId="hab-1" />,
    endpoint: "/review-rules",
    emptyPayload: { reviewRules: [] },
    rowsPayload: {
      reviewRules: [
        {
          id: "rr-1",
          habitatId: "hab-1",
          name: "Backend Security Review",
          enabled: 1,
          priority: 10,
          matchDomain: "backend",
          matchLabels: ["security"],
          matchPriority: "high",
          assignmentStrategy: "domain_expert",
          requiredReviews: 2,
          antiSelfReview: 1,
          fixedReviewerIds: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    },
    rowText: "Backend Security Review",
    emptyText: "No review rules configured. Tasks will be approved without review.",
    controlName: /add rule/i,
    loadingText: "Loading review rules...",
    unavailablePattern: /review rules unavailable/i,
    staleText: "Could not refresh review rules. Showing last loaded rules; they may be out of date.",
    retryName: /retry review rules/i,
  },
  {
    name: "Chat Integrations",
    renderTab: () => <ChatIntegrationsTab habitatId="hab-1" />,
    endpoint: "/chat-integrations",
    emptyPayload: [],
    rowsPayload: [
      {
        id: "ci-1",
        habitatId: "hab-1",
        provider: "slack",
        webhookUrl: "https://hooks.slack.com/services/test",
        channelId: null,
        botToken: null,
        enabled: 1,
        events: ["task_created"],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    rowText: "https://hooks.slack.com/services/test",
    emptyText: "No chat integrations configured. Add one to push task events to Slack or Discord.",
    controlName: /add integration/i,
    loadingText: "Loading...",
    unavailablePattern: /chat integrations unavailable/i,
    staleText:
      "Could not refresh chat integrations. Showing last loaded integrations; they may be out of date.",
    retryName: /retry chat integrations/i,
  },
  {
    name: "Automation",
    renderTab: () => (
      <AutomationTab habitatId="hab-1" boardAutomationSettings={{ executeActions: true }} />
    ),
    endpoint: "/automation-rules",
    emptyPayload: [],
    rowsPayload: [
      {
        id: "ar-1",
        name: "Notify on Rejection",
        enabled: true,
        priority: 5,
        trigger: { type: "event", eventType: "task.rejected" },
        condition: { type: "always" },
        actions: [],
        cooldownSeconds: 300,
        maxRunsPerHour: 30,
        lastRunAt: null,
      },
    ],
    rowText: "Notify on Rejection",
    emptyText: "No automation rules yet",
    controlName: /^create$/i,
    loadingText: "Loading...",
    unavailablePattern: /automation rules unavailable/i,
    staleText:
      "Could not refresh automation rules. Showing last loaded rules; they may be out of date.",
    retryName: /retry automation rules/i,
  },
  {
    name: "Scheduled Tasks",
    renderTab: () => <ScheduledTasksTab habitatId="hab-1" />,
    endpoint: "/scheduled-tasks",
    emptyPayload: { scheduledTasks: [] },
    rowsPayload: {
      scheduledTasks: [
        {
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
        },
      ],
    },
    rowText: "Weekly Sprint",
    emptyText: "No scheduled tasks configured. Create one to automate recurring work.",
    controlName: /add scheduled task/i,
    loadingText: "Loading scheduled tasks...",
    unavailablePattern: /scheduled tasks unavailable/i,
    staleText: "Could not refresh scheduled tasks. Showing last loaded tasks; they may be out of date.",
    retryName: /^retry scheduled tasks$/i,
  },
];

let releasePending: (() => void) | null = null;

function mountTab(renderTab: () => React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{renderTab()}</QueryClientProvider>);
  return client;
}

function stubListFetch(endpoint: string, responder: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith(endpoint)) return responder();
      if (url.endsWith("/templates")) return Response.json({ templates: [] });
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
}

afterEach(() => {
  releasePending?.();
  releasePending = null;
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(TABS)("$name read feedback", (tab) => {
  it("shows unavailable state with Retry and no control or empty wording on 503, then renders rows on retry", async () => {
    let fail = true;
    stubListFetch(tab.endpoint, () =>
      fail
        ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
        : Response.json(tab.rowsPayload),
    );
    mountTab(tab.renderTab);

    expect(await screen.findByRole("alert")).toHaveTextContent(tab.unavailablePattern);
    expect(screen.queryByText(tab.emptyText)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: tab.controlName })).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: tab.retryName }));

    expect(await screen.findByText(tab.rowText)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: tab.controlName })).toBeInTheDocument();
  });

  it("keeps rows and actions with a stale-refresh notice when a later refetch fails, then clears it on retry", async () => {
    let fail = false;
    stubListFetch(tab.endpoint, () =>
      fail
        ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
        : Response.json(tab.rowsPayload),
    );
    const client = mountTab(tab.renderTab);

    expect(await screen.findByText(tab.rowText)).toBeInTheDocument();

    fail = true;
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(tab.staleText);
    expect(screen.queryByText(tab.unavailablePattern)).not.toBeInTheDocument();
    expect(screen.getByText(tab.rowText)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: tab.controlName })).toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: tab.retryName }));
    await vi.waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText(tab.rowText)).toBeInTheDocument();
  });

  it("disables Retry while fetching on a deferred retry (no duplicate request) and re-enables after a failed retry, retaining the notice", async () => {
    let fail = false;
    let calls = 0;
    const deferred: { release: (() => void) | null } = { release: null };
    let pendingFailure = false;
    stubListFetch(tab.endpoint, () => {
      calls += 1;
      if (pendingFailure) return new Promise<Response>((resolve) => { deferred.release = () => resolve(new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })); });
      return fail ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }) : Response.json(tab.rowsPayload);
    });
    const client = mountTab(tab.renderTab);
    expect(await screen.findByText(tab.rowText)).toBeInTheDocument();
    fail = true;
    await act(async () => { await client.invalidateQueries(); });
    expect(await screen.findByRole("alert")).toHaveTextContent(tab.staleText);
    pendingFailure = true;
    fireEvent.click(screen.getByRole("button", { name: tab.retryName }));
    await waitFor(() => expect(screen.getByRole("button", { name: tab.retryName })).toBeDisabled());
    const callsBefore = calls;
    (screen.getByRole("button", { name: tab.retryName }) as HTMLButtonElement).click();
    expect(calls).toBe(callsBefore);
    if (!deferred.release) throw new Error("deferred retry fetch never started");
    deferred.release();
    await waitFor(() => expect(screen.getByRole("button", { name: tab.retryName })).not.toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent(tab.staleText);
    expect(screen.getByText(tab.rowText)).toBeInTheDocument();
  });

  it("disables the first-read Retry while its retry fetch is pending (no duplicate request) and re-enables after it fails", async () => {
    let calls = 0;
    const deferred: { release: (() => void) | null } = { release: null };
    let pendingFailure = false;
    stubListFetch(tab.endpoint, () => {
      calls += 1;
      if (pendingFailure) return new Promise<Response>((resolve) => { deferred.release = () => resolve(new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })); });
      return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    });
    mountTab(tab.renderTab);
    expect(await screen.findByRole("alert")).toHaveTextContent(tab.unavailablePattern);
    pendingFailure = true;
    fireEvent.click(screen.getByRole("button", { name: tab.retryName }));
    await waitFor(() => expect(screen.getByRole("button", { name: tab.retryName })).toBeDisabled());
    if (tab.name === "Automation") expect(screen.queryByText(tab.emptyText)).not.toBeInTheDocument();
    const callsBefore = calls;
    (screen.getByRole("button", { name: tab.retryName }) as HTMLButtonElement).click();
    expect(calls).toBe(callsBefore);
    if (!deferred.release) throw new Error("deferred retry fetch never started");
    deferred.release();
    await waitFor(() => expect(screen.getByRole("button", { name: tab.retryName })).not.toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent(tab.unavailablePattern);
  });

  it("keeps the stale notice with Retry re-enabled after a failed retry of a stale refresh", async () => {
    let fail = false;
    stubListFetch(tab.endpoint, () =>
      fail ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }) : Response.json(tab.rowsPayload),
    );
    const client = mountTab(tab.renderTab);
    expect(await screen.findByText(tab.rowText)).toBeInTheDocument();
    fail = true;
    await act(async () => { await client.invalidateQueries(); });
    expect(await screen.findByRole("alert")).toHaveTextContent(tab.staleText);
    const retry = screen.getByRole("button", { name: tab.retryName });
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent(tab.staleText);
    expect(screen.getByText(tab.rowText)).toBeInTheDocument();
  });

  it("recovers to the genuine empty state after retry succeeds with empty data", async () => {
    let fail = true;
    stubListFetch(tab.endpoint, () =>
      fail
        ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
        : Response.json(tab.emptyPayload),
    );
    mountTab(tab.renderTab);

    expect(await screen.findByRole("alert")).toHaveTextContent(tab.unavailablePattern);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: tab.retryName }));

    expect(await screen.findByText(tab.emptyText)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: tab.controlName })).toBeInTheDocument();
  });

  it("shows genuine empty state and creation control on a successful empty read", async () => {
    stubListFetch(tab.endpoint, () => Response.json(tab.emptyPayload));
    mountTab(tab.renderTab);

    expect(await screen.findByText(tab.emptyText)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: tab.controlName })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves loading state while read is pending", () => {
    stubListFetch(
      tab.endpoint,
      () =>
        new Promise<Response>((resolve) => {
          releasePending = () => resolve(Response.json(tab.emptyPayload));
        }),
    );
    mountTab(tab.renderTab);

    expect(screen.getByText(tab.loadingText)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
