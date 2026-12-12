import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PluginsTab } from "./PluginsTab.js";

const mockListEnrollments = vi.fn();
const mockListLoaded = vi.fn();
const mockListRuns = vi.fn();
const mockUpdateEnrollment = vi.fn();
const mockDeleteEnrollment = vi.fn();
const mockNotifySuccess = vi.fn();
const mockNotifyError = vi.fn();

vi.mock("../../../api/index.js", () => ({
  api: {
    plugins: {
      listEnrollments: (...args: unknown[]) => mockListEnrollments(...args),
      listLoaded: (...args: unknown[]) => mockListLoaded(...args),
      listRuns: (...args: unknown[]) => mockListRuns(...args),
      updateEnrollment: (...args: unknown[]) => mockUpdateEnrollment(...args),
      deleteEnrollment: (...args: unknown[]) => mockDeleteEnrollment(...args),
    },
  },
}));

vi.mock("../../../lib/toast.js", () => ({
  notify: {
    success: (...args: unknown[]) => mockNotifySuccess(...args),
    error: (...args: unknown[]) => mockNotifyError(...args),
  },
}));

vi.mock("../../ui/ToggleSwitch.js", () => ({
  ToggleSwitch: ({ checked, onChange }: any) => (
    <button
      data-testid={`toggle-${checked}`}
      onClick={() => onChange(!checked)}
      aria-label="toggle-enabled"
    />
  ),
}));

vi.mock("../../ui/Button.js", () => ({
  Button: ({ children, onClick, loading, variant }: any) => (
    <button data-testid={`btn-${variant}`} onClick={onClick} disabled={loading}>
      {children}
    </button>
  ),
}));

function renderWithQC(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("PluginsTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListEnrollments.mockResolvedValue([]);
    mockListLoaded.mockResolvedValue({ plugins: [] });
    mockListRuns.mockResolvedValue([]);
  });

  afterEach(() => cleanup());

  it("renders three sections", async () => {
    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText("Available Plugins")).toBeTruthy();
      expect(screen.getByText("Enrolled Plugins")).toBeTruthy();
      expect(screen.getByText("Recent Plugin Runs")).toBeTruthy();
    });
  });

  it("renders enrollment rows with toggle and delete controls", async () => {
    const enrolledAt = "2024-01-01T00:00:00.000Z";
    mockListEnrollments.mockResolvedValue([
      {
        id: "e1",
        pluginId: "p1",
        contributionId: "c1",
        enabled: 1,
        enrolledAt,
      },
      {
        id: "e2",
        pluginId: "p2",
        contributionId: "c2",
        enabled: 0,
        enrolledAt: "2024-02-01T00:00:00.000Z",
      },
    ]);

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText("p1")).toBeTruthy();
      expect(screen.getByText("p2")).toBeTruthy();
      expect(screen.getByTestId("toggle-true")).toBeTruthy();
      expect(screen.getByTestId("toggle-false")).toBeTruthy();
      expect(screen.getByText(`enrolled ${new Date(enrolledAt).toLocaleString()}`)).toBeTruthy();
      expect(screen.getAllByLabelText("Remove enrollment")).toHaveLength(2);
    });
  });

  it("toggles enrollment enabled via the API", async () => {
    mockListEnrollments.mockResolvedValue([
      { id: "e1", pluginId: "p1", contributionId: "c1", enabled: 1, enrolledAt: "" },
    ]);
    mockUpdateEnrollment.mockResolvedValue({ id: "e1", enabled: 0 });

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => expect(screen.getByTestId("toggle-true")).toBeTruthy());

    fireEvent.click(screen.getByTestId("toggle-true"));

    await waitFor(() => {
      expect(mockUpdateEnrollment).toHaveBeenCalledWith("h1", "e1", { enabled: false });
      expect(mockNotifySuccess).toHaveBeenCalledWith("Enrollment updated");
    });
  });

  it("confirms and deletes an enrollment", async () => {
    mockListEnrollments.mockResolvedValue([
      { id: "e1", pluginId: "p1", contributionId: "c1", enabled: 1, enrolledAt: "" },
    ]);
    mockDeleteEnrollment.mockResolvedValue({ deleted: true });

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => expect(screen.getByLabelText("Remove enrollment")).toBeTruthy());

    fireEvent.click(screen.getByLabelText("Remove enrollment"));

    await waitFor(() => expect(screen.getByText("Confirm")).toBeTruthy());

    fireEvent.click(screen.getByText("Confirm"));

    await waitFor(() => {
      expect(mockDeleteEnrollment).toHaveBeenCalledWith("h1", "e1");
      expect(mockNotifySuccess).toHaveBeenCalledWith("Enrollment removed");
    });
  });

  it("identifies loaded and failed catalog entries by served id", async () => {
    mockListLoaded.mockResolvedValue({
      plugins: [
        {
          id: "loaded-plugin",
          version: "1.2.3",
          description: "Loaded description",
        },
        {
          id: "failed-plugin",
          version: "0.0.0",
          description: "",
          error: "Cannot load /home/operator/private/failed-plugin/index.js: boom",
        },
      ],
    });

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText("loaded-plugin")).toBeTruthy();
      expect(screen.getByText("failed-plugin")).toBeTruthy();
    });

    expect(screen.getByText("Available Plugins")).toBeTruthy();
    expect(screen.getByText("1.2.3")).toBeTruthy();
    expect(screen.getByText("Loaded description")).toBeTruthy();
    expect(screen.queryByText("(unnamed)")).toBeNull();
    expect(screen.queryByText("0.0.0")).toBeNull();
    expect(screen.queryByText(/private/)).toBeNull();
    expect(screen.queryByText(/boom/)).toBeNull();

    const failedHeading = screen.getByText("Failed to load");
    const failedId = screen.getByText("failed-plugin");
    expect(
      failedHeading.compareDocumentPosition(failedId) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The failed entry follows the available list
    expect(
      screen.getByText("loaded-plugin").compareDocumentPosition(failedHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("This plugin failed to load.")).toBeTruthy();
  });

  it("prefers name over served id for a loaded entry", async () => {
    mockListLoaded.mockResolvedValue({
      plugins: [
        {
          id: "loaded-plugin",
          name: "Friendly Plugin",
          version: "2.0.0",
          description: "Named description",
        },
      ],
    });

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText("Friendly Plugin")).toBeTruthy();
      expect(screen.getByText("2.0.0")).toBeTruthy();
      expect(screen.getByText("Named description")).toBeTruthy();
    });
    expect(screen.queryByText("loaded-plugin")).toBeNull();
  });

  it("falls back past empty-string name and id to the served identifier", async () => {
    mockListLoaded.mockResolvedValue({
      plugins: [
        {
          id: "fallback-plugin",
          name: "",
          version: "1.0.0",
          description: "Empty name description",
        },
        {
          id: "",
          pluginId: "plugin-id-fallback",
          name: "",
          version: "2.0.0",
          description: "Empty id description",
        },
      ],
    });

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText("fallback-plugin")).toBeTruthy();
      expect(screen.getByText("plugin-id-fallback")).toBeTruthy();
    });
    expect(screen.queryByText("(unnamed)")).toBeNull();
  });

  it("shows the empty state for an empty catalog", async () => {
    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText("No plugins loaded.")).toBeTruthy();
    });
    expect(screen.queryByText("Failed to load")).toBeNull();
  });

  it("keeps the error state for a failed catalog request", async () => {
    mockListLoaded.mockRejectedValue(new Error("catalog down"));

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText(/Failed to load plugins manifest: catalog down/)).toBeTruthy();
    });
    expect(screen.queryByText("No plugins loaded.")).toBeNull();
  });

  it("renders recent runs table rows", async () => {
    mockListRuns.mockResolvedValue([
      {
        id: "r1",
        pluginId: "p1",
        status: "failed",
        signalsEmitted: 0,
        error: "Boom",
        startedAt: "2024-01-01T00:00:00.000Z",
      },
      {
        id: "r2",
        pluginId: "p2",
        status: "succeeded",
        signalsEmitted: 3,
        error: null,
        startedAt: "2024-01-02T00:00:00.000Z",
      },
    ]);

    renderWithQC(<PluginsTab habitatId="h1" />);

    await waitFor(() => {
      expect(screen.getByText("failed")).toBeTruthy();
      expect(screen.getByText("Boom")).toBeTruthy();
      expect(screen.getByText("succeeded")).toBeTruthy();
      expect(screen.getByText("3")).toBeTruthy();
    });
  });
});
