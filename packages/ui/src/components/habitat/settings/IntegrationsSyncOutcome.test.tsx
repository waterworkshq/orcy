import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast as sonnerToast } from "sonner";
import { IntegrationsTab } from "./IntegrationsTab.js";
import type { IntegrationConnectionView } from "../../../types/index.js";

/**
 * Mounts the real Integrations tab with the real sync client transport and a
 * synthetic `fetch` that serves the production sync receipt shape, so these
 * tests pin the immediate Sync Now feedback to the served wire contract.
 */

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

function connection(): IntegrationConnectionView {
  return {
    id: "conn-1",
    habitatId: "hab-1",
    provider: "github",
    name: "Acme repository",
    authMethod: "pat",
    hasAccessToken: true,
    hasRefreshToken: false,
    hasWebhookSecret: false,
    tokenExpiresAt: null,
    externalAccountId: null,
    externalAccountName: null,
    externalTenantId: null,
    externalTenantName: null,
    externalBaseUrl: null,
    repositoryOwner: "acme",
    repositoryName: "repo",
    projectKey: null,
    teamId: null,
    providerConfig: {},
    enabled: true,
    pullEnabled: true,
    autoImport: false,
    webhookExternalId: null,
    lastSyncAt: null,
    lastSyncStatus: "never",
    lastSyncError: null,
    createdBy: "user-1",
    createdAt: "2026-05-25T10:00:00Z",
    updatedAt: "2026-05-25T10:00:00Z",
  };
}

interface ServedSyncReceipt {
  syncRunId: string;
  status: "success" | "partial" | "failed";
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  error?: string;
}

function mountWithServedSync(receipt: ServedSyncReceipt | Response) {
  const listCalls: string[] = [];
  const syncCalls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST" && path === "/api/integrations/conn-1/sync") {
        syncCalls.push(path);
        return receipt instanceof Response
          ? receipt.clone()
          : json(receipt);
      }
      if (path === "/api/habitats/hab-1/integrations") {
        listCalls.push(path);
        return json({ integrations: [connection()] });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
    }),
  );
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  render(
    <QueryClientProvider client={qc}>
      <IntegrationsTab habitatId="hab-1" />
    </QueryClientProvider>,
  );
  return { qc, listCalls, syncCalls };
}

async function clickSyncNow() {
  const button = await screen.findByRole("button", { name: /sync now/i });
  expect(button).toBeEnabled();
  fireEvent.click(button);
  return button;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Integrations sync outcome feedback", () => {
  it("reports the served success counts, including zeros, and refreshes the list", async () => {
    const success = vi.spyOn(sonnerToast, "success");
    const warning = vi.spyOn(sonnerToast, "warning");
    const error = vi.spyOn(sonnerToast, "error");
    const { listCalls } = mountWithServedSync({
      syncRunId: "run-1",
      status: "success",
      createdCount: 3,
      updatedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });

    await clickSyncNow();

    await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
    expect(success.mock.calls[0][0]).toBe("Synced: 3 created, 1 updated, 0 skipped, 0 failed");
    expect(warning).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    await waitFor(() => expect(listCalls).toHaveLength(2));
  });

  it("distinguishes a partial sync and shows the failed count while staying in flight until it settles", async () => {
    const success = vi.spyOn(sonnerToast, "success");
    const warning = vi.spyOn(sonnerToast, "warning");
    const error = vi.spyOn(sonnerToast, "error");
    let settleSync: (value: Response) => void = () => {
      throw new Error("sync was not requested");
    };
    const pendingSync = new Promise<Response>((resolve) => {
      settleSync = resolve;
    });
    const listCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === "POST" && path === "/api/integrations/conn-1/sync") {
          return pendingSync;
        }
        if (path === "/api/habitats/hab-1/integrations") {
          listCalls.push(path);
          return json({ integrations: [connection()] });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
      }),
    );
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    render(
      <QueryClientProvider client={qc}>
        <IntegrationsTab habitatId="hab-1" />
      </QueryClientProvider>,
    );

    const button = await clickSyncNow();
    await waitFor(() => expect(button).toBeDisabled());

    settleSync(
      json({
        syncRunId: "run-2",
        status: "partial",
        createdCount: 2,
        updatedCount: 1,
        skippedCount: 1,
        failedCount: 3,
      }),
    );

    await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
    expect(warning.mock.calls[0][0]).toBe(
      "Sync partially completed: 2 created, 1 updated, 1 skipped, 3 failed",
    );
    expect(success).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    await waitFor(() => expect(button).toBeEnabled());
    await waitFor(() => expect(listCalls).toHaveLength(2));
  });

  it("reports a failed provider request as an error with all-zero counts, the server's detail, and a refresh", async () => {
    const success = vi.spyOn(sonnerToast, "success");
    const warning = vi.spyOn(sonnerToast, "warning");
    const error = vi.spyOn(sonnerToast, "error");
    // Served shape when listIssues rejects before any issue is counted.
    const { listCalls } = mountWithServedSync({
      syncRunId: "run-3",
      status: "failed",
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: "GitHub request failed: 403 rate limit exceeded",
    });

    await clickSyncNow();

    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(error.mock.calls[0][0]).toBe("Sync failed: 0 created, 0 updated, 0 skipped, 0 failed");
    expect(error.mock.calls[0][1]).toMatchObject({
      description: "GitHub request failed: 403 rate limit exceeded",
    });
    expect(success).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    await waitFor(() => expect(listCalls).toHaveLength(2));
  });

  it("reports per-issue failures with nonzero counts and no provider detail as an actionable error", async () => {
    const error = vi.spyOn(sonnerToast, "error");
    // Served shape when individual issues fail: failedCount is nonzero and no provider-level error exists.
    mountWithServedSync({
      syncRunId: "run-4",
      status: "failed",
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 4,
      failedCount: 1,
    });

    await clickSyncNow();

    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(error.mock.calls[0][0]).toBe("Sync failed: 0 created, 0 updated, 4 skipped, 1 failed");
    expect(error.mock.calls[0][1]).toMatchObject({
      description: "Check the connection settings and try again.",
    });
  });

  it.each(["", "   "])(
    "falls back to actionable failure feedback when a now-empty error text arrives (%j)",
    async (emptyError) => {
      const error = vi.spyOn(sonnerToast, "error");
      mountWithServedSync({
        syncRunId: "run-5",
        status: "failed",
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 1,
        error: emptyError,
      });

      await clickSyncNow();

      await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error.mock.calls[0][0]).toBe("Sync failed: 0 created, 0 updated, 0 skipped, 1 failed");
      expect(error.mock.calls[0][1]).toMatchObject({
        description: "Check the connection settings and try again.",
      });
    },
  );

  it("reports a served partial sync without attaching a description", async () => {
    const warning = vi.spyOn(sonnerToast, "warning");
    mountWithServedSync({
      syncRunId: "run-6",
      status: "partial",
      createdCount: 1,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 1,
    });

    await clickSyncNow();

    await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
    expect(warning.mock.calls[0][1]?.description).toBeUndefined();
  });

  it("shows a pull that stopped at the provider page cap as a warning carrying the server's reason", async () => {
    const success = vi.spyOn(sonnerToast, "success");
    const warning = vi.spyOn(sonnerToast, "warning");
    const error = vi.spyOn(sonnerToast, "error");
    // Served shape when the adapter stops at its page cap: nothing failed, so the
    // note is the only thing telling the operator the run is incomplete.
    const note =
      "Stopped at Orcy's 100-page sync limit with more issues still at the provider; counts cover only the fetched issues. Syncing again starts from the first page.";
    mountWithServedSync({
      syncRunId: "run-7",
      status: "partial",
      createdCount: 100,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: note,
    });

    await clickSyncNow();

    await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
    expect(warning.mock.calls[0][0]).toBe(
      "Sync partially completed: 100 created, 0 updated, 0 skipped, 0 failed",
    );
    expect(warning.mock.calls[0][1]).toMatchObject({ description: note });
    expect(success).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps non-2xx feedback and does not refresh on a failed request", async () => {
    const success = vi.spyOn(sonnerToast, "success");
    const error = vi.spyOn(sonnerToast, "error");
    const { listCalls } = mountWithServedSync(
      new Response(JSON.stringify({ error: "Pull sync is disabled for this connection" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const button = await clickSyncNow();

    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(error.mock.calls[0][0]).toBe("Pull sync is disabled for this connection");
    expect(success).not.toHaveBeenCalled();
    await waitFor(() => expect(button).toBeEnabled());
    expect(listCalls).toHaveLength(1);
  });
});
