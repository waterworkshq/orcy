import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { ProviderIntegrationPanel } from "./ProviderIntegrationPanel.js";
import type { IntegrationConnectionView } from "../../../types/index.js";

/**
 * The connection panel is the durable readback of a sync: the toast is gone by
 * the next visit, and only the connection's persisted last-sync state remains.
 */

const CAPPED_NOTE =
  "Stopped at Orcy's 100-page sync limit with more issues still at the provider; counts cover only the fetched issues.";

function connection(overrides: Partial<IntegrationConnectionView> = {}): IntegrationConnectionView {
  return {
    id: "conn-1",
    habitatId: "hab-1",
    provider: "linear",
    name: "Linear",
    authMethod: "api_key",
    hasAccessToken: true,
    hasRefreshToken: false,
    hasWebhookSecret: false,
    tokenExpiresAt: null,
    externalAccountId: null,
    externalAccountName: null,
    externalTenantId: null,
    externalTenantName: null,
    externalBaseUrl: null,
    repositoryOwner: null,
    repositoryName: null,
    projectKey: null,
    teamId: "team",
    providerConfig: {},
    enabled: true,
    pullEnabled: true,
    autoImport: false,
    webhookExternalId: null,
    lastSyncAt: "2026-05-25T10:00:00Z",
    lastSyncStatus: "partial",
    lastSyncError: CAPPED_NOTE,
    createdBy: "user-1",
    createdAt: "2026-05-25T10:00:00Z",
    updatedAt: "2026-05-25T10:00:00Z",
    ...overrides,
  };
}

function mount(view: IntegrationConnectionView) {
  render(
    <ProviderIntegrationPanel
      connection={view}
      syncing={false}
      onSync={vi.fn()}
      onToggleEnabled={vi.fn()}
      onDisconnect={vi.fn()}
      providerLabel="Linear"
    />,
  );
}

afterEach(cleanup);

describe("ProviderIntegrationPanel last-sync readback", () => {
  it("shows a page-capped sync as Partial with the persisted reason beside it", () => {
    mount(connection());

    expect(screen.getByText("Partial")).toBeInTheDocument();
    expect(screen.getByText(CAPPED_NOTE)).toBeInTheDocument();
  });

  it("shows a clean sync as Success with no reason line", () => {
    mount(connection({ lastSyncStatus: "success", lastSyncError: null }));

    expect(screen.getByText("Success")).toBeInTheDocument();
    expect(screen.queryByText(CAPPED_NOTE)).not.toBeInTheDocument();
  });
});
