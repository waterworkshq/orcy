import React, { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AnomalyDetectionTab, type AnomalyDetectionTabHandle } from "./AnomalyDetectionTab.js";
import { HabitatSettingsDialog } from "../HabitatSettingsDialog.js";
import type { AnomalySettings, PublicHabitat } from "../../../types/index.js";
import { notify } from "../../../lib/toast.js";

// Other tabs are outside this workflow; keep the mounted anomaly tab and saver real.
vi.mock("./GeneralTab.js", () => ({ GeneralTab: () => null }));
vi.mock("./NotificationsTab.js", () => ({ NotificationsTab: () => null }));
vi.mock("./ChatIntegrationsTab.js", () => ({ ChatIntegrationsTab: () => null }));
vi.mock("./RetryPolicyTab.js", () => ({ RetryPolicyTab: () => null }));
vi.mock("./AutoAssignTab.js", () => ({ AutoAssignTab: () => null }));
vi.mock("./PrioritizationTab.js", () => ({ PrioritizationTab: () => null }));
vi.mock("./AutomationTab.js", () => ({ AutomationTab: () => null }));
vi.mock("./ScheduledTasksTab.js", () => ({ ScheduledTasksTab: () => null }));
vi.mock("./ReviewRulesTab.js", () => ({ ReviewRulesTab: () => null }));
vi.mock("./IntegrationsTab.js", () => ({ IntegrationsTab: () => null }));
vi.mock("./WorktreeTab.js", () => ({ WorktreeTab: () => null }));
vi.mock("./RepositoryTab.js", () => ({ RepositoryTab: () => null }));
vi.mock("./PluginsTab.js", () => ({ PluginsTab: () => null }));
vi.mock("./LearningLoopTab.js", () => ({ LearningLoopTab: () => null }));
vi.mock("./TriageSettingsTab.js", () => ({ TriageSettingsTab: () => null }));
vi.mock("./RoadmapSettingsTab.js", () => ({ RoadmapSettingsTab: () => null }));
vi.mock("../../../lib/toast.js", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const settings: AnomalySettings = {
  enabled: true, scanIntervalMinutes: 9,
  thresholds: { staleInProgressMinutes: 121, rejectionRatePercent: 30, rejectionWindowTasks: 8, cycleTimeIncreasePercent: 65, backlogToAgentRatio: 3, agentOfflineMinutes: 25 },
  notifications: { email: false, sse: true, chat: false },
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("Anomaly Detection settings", () => {
  it("sends the same numeric values when saving enabled and disabled", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ habitat: { id: "h1" } }), { status: 200 }));
    const ref = createRef<AnomalyDetectionTabHandle>();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={settings} onUpdate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Scan Interval (min)"), { target: { value: "1e1" } });
    fireEvent.change(screen.getByLabelText("Rejection Rate (%)"), { target: { value: "5.5" } });
    await act(async () => { await ref.current!.save(); });
    fireEvent.click(screen.getAllByRole("switch")[0]);
    await act(async () => { await ref.current!.save(); });
    const enabled = JSON.parse(String(fetcher.mock.calls[0][1]!.body)).anomalySettings;
    const disabled = JSON.parse(String(fetcher.mock.calls[1][1]!.body)).anomalySettings;
    expect(enabled.scanIntervalMinutes).toBe(10);
    expect(enabled.thresholds.rejectionRatePercent).toBe(5.5);
    expect(disabled.scanIntervalMinutes).toBe(enabled.scanIntervalMinutes);
    expect(disabled.thresholds.rejectionRatePercent).toBe(enabled.thresholds.rejectionRatePercent);
  });
  it("blocks a fractional integer draft on an enabled save with field-level feedback and preserves the draft", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch");
    const ref = createRef<AnomalyDetectionTabHandle>();
    const onUpdate = vi.fn();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={settings} onUpdate={onUpdate} />);
    const scanInput = screen.getByLabelText("Scan Interval (min)") as HTMLInputElement;
    fireEvent.change(scanInput, { target: { value: "5.5" } });
    await act(async () => { await ref.current!.save(); });
    expect(fetcher).not.toHaveBeenCalled();
    expect(scanInput.value).toBe("5.5");
    expect(scanInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Enter a whole number between 1 and 60.")).toBeTruthy();
    expect(onUpdate).not.toHaveBeenCalled();
  });
  it("preserves valid edits while disabling with an invalid draft", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ habitat: { id: "h1" } }), { status: 200 }));
    const ref = createRef<AnomalyDetectionTabHandle>();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={settings} onUpdate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Scan Interval (min)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Stale In-Progress (min)"), { target: { value: "180" } });
    fireEvent.click(screen.getByLabelText("Email (high/critical only)"));
    fireEvent.click(screen.getAllByRole("switch")[0]);
    await act(async () => { await ref.current!.save(); });
    const patch = JSON.parse(String(fetcher.mock.calls[0][1]!.body)).anomalySettings;
    expect(patch.enabled).toBe(false);
    expect(patch.scanIntervalMinutes).toBeUndefined();
    expect(patch.thresholds.staleInProgressMinutes).toBe(180);
    expect(patch.notifications.email).toBe(true);
    expect(notify.success).toHaveBeenCalledWith(expect.stringContaining("invalid"));
  });
  it("disables without sending invalid hidden drafts", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ habitat: { id: "h1" } }), { status: 200 }));
    const ref = createRef<AnomalyDetectionTabHandle>();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={settings} onUpdate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Scan Interval (min)"), { target: { value: "" } });
    fireEvent.click(screen.getAllByRole("switch")[0]);
    await act(async () => { await ref.current!.save(); });
    const patch = JSON.parse(String(fetcher.mock.calls[0][1]!.body)).anomalySettings;
    expect(patch.enabled).toBe(false);
    expect(patch.scanIntervalMinutes).toBeUndefined();
  });
  it("omits out-of-range and fractional integer drafts while keeping valid fractional thresholds", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ habitat: { id: "h1" } }), { status: 200 }));
    const ref = createRef<AnomalyDetectionTabHandle>();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={settings} onUpdate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Scan Interval (min)"), { target: { value: "61" } });
    fireEvent.change(screen.getByLabelText("Rejection Window (tasks)"), { target: { value: "3.5" } });
    fireEvent.change(screen.getByLabelText("Backlog-to-Agent Ratio"), { target: { value: "2.5" } });
    fireEvent.click(screen.getAllByRole("switch")[0]);
    await act(async () => { await ref.current!.save(); });
    const patch = JSON.parse(String(fetcher.mock.calls[0][1]!.body)).anomalySettings;
    expect(patch.scanIntervalMinutes).toBeUndefined();
    expect(patch.thresholds.rejectionWindowTasks).toBeUndefined();
    expect(patch.thresholds.backlogToAgentRatio).toBe(2.5);
  });
  it("omits unsafe integer drafts when disabling", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ habitat: { id: "h1" } }), { status: 200 }));
    const ref = createRef<AnomalyDetectionTabHandle>();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={settings} onUpdate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Stale In-Progress (min)"), { target: { value: "9007199254740992" } });
    fireEvent.click(screen.getAllByRole("switch")[0]);
    await act(async () => { await ref.current!.save(); });
    const patch = JSON.parse(String(fetcher.mock.calls[0][1]!.body)).anomalySettings;
    expect(patch.thresholds.staleInProgressMinutes).toBeUndefined();
    expect(patch.notifications).toEqual(settings.notifications);
    expect(notify.success).toHaveBeenCalledWith(expect.stringContaining("invalid"));
  });
  it("saves through the mounted Habitat dialog and reopens off", async () => {
    const initial = { id: "h1", name: "Fixture", description: "", anomalySettings: settings } as PublicHabitat;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "PATCH") return new Response(JSON.stringify({ habitat: { ...initial, anomalySettings: { ...settings, ...JSON.parse(String(init.body)).anomalySettings } } }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });
    function Fixture() {
      const [habitat, setHabitat] = useState(initial);
      const [open, setOpen] = useState(true);
      return <><button onClick={() => setOpen(true)}>Reopen</button><HabitatSettingsDialog habitat={habitat} open={open} onClose={() => setOpen(false)} onUpdate={(updated) => { setHabitat(updated); setOpen(false); }} onDelete={() => {}} /></>;
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>);
    fireEvent.click(screen.getByText("Anomaly Detection"));
    fireEvent.click(screen.getAllByRole("switch")[0]);
    fireEvent.click(screen.getByText("Save Anomaly Settings"));
    await waitFor(() => expect(screen.queryByText("Save Anomaly Settings")).toBeNull());
    fireEvent.click(screen.getByText("Reopen"));
    fireEvent.click(screen.getByText("Anomaly Detection"));
    expect(screen.getAllByRole("switch")[0].getAttribute("aria-checked")).toBe("false");
  });

  it("saves an explicit disable with the existing settings and shows it off on reopen", async () => {
    let stored: AnomalySettings | null = settings;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      stored = { ...settings, ...JSON.parse(String(init?.body)).anomalySettings };
      return new Response(JSON.stringify({ habitat: { id: "h1", anomalySettings: stored } }), { status: 200 });
    });
    const ref = createRef<AnomalyDetectionTabHandle>();
    const onUpdate = vi.fn();
    const view = render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={stored} onUpdate={onUpdate} />);
    fireEvent.click(screen.getAllByRole("switch")[0]);
    await act(async () => { await ref.current!.save(); });
    expect(fetcher).toHaveBeenCalledWith("/api/habitats/h1", expect.objectContaining({ method: "PATCH" }));
    expect(stored).toEqual({ ...settings, enabled: false });
    expect(onUpdate).toHaveBeenCalled();
    view.unmount();
    render(<AnomalyDetectionTab habitatId="h1" boardAnomalySettings={stored} onUpdate={onUpdate} />);
    expect(screen.getAllByRole("switch")[0].getAttribute("aria-checked")).toBe("false");
  });

  it("reports a failed save without reporting success or updating the habitat", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: "Save failed" }), { status: 500 }));
    const ref = createRef<AnomalyDetectionTabHandle>();
    const onUpdate = vi.fn<(habitat: PublicHabitat) => void>();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={settings} onUpdate={onUpdate} />);
    fireEvent.click(screen.getAllByRole("switch")[0]);
    await act(async () => { await ref.current!.save(); });
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith("Save failed"));
    expect(notify.success).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("shows field constraints on invalid enabled save in mounted dialog, preserves draft, and saves after correction", async () => {
    const initial = { id: "h1", name: "Fixture", description: "", anomalySettings: settings } as PublicHabitat;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "PATCH") {
        return new Response(JSON.stringify({ habitat: { ...initial, anomalySettings: { ...settings, ...JSON.parse(String(init.body)).anomalySettings } } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    function Fixture() {
      const [habitat, setHabitat] = useState(initial);
      const [open, setOpen] = useState(true);
      return <HabitatSettingsDialog habitat={habitat} open={open} onClose={() => setOpen(false)} onUpdate={(updated) => { setHabitat(updated); setOpen(false); }} onDelete={() => {}} />;
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>);
    fireEvent.click(screen.getByText("Anomaly Detection"));

    const scanInput = screen.getByLabelText("Scan Interval (min)") as HTMLInputElement;
    const staleInput = screen.getByLabelText("Stale In-Progress (min)") as HTMLInputElement;
    const rejRateInput = screen.getByLabelText("Rejection Rate (%)") as HTMLInputElement;
    const backlogInput = screen.getByLabelText("Backlog-to-Agent Ratio") as HTMLInputElement;

    fireEvent.change(scanInput, { target: { value: "5.5" } });
    fireEvent.change(staleInput, { target: { value: "9007199254740992" } });
    fireEvent.change(rejRateInput, { target: { value: "101" } });
    fireEvent.change(backlogInput, { target: { value: "2.5" } });

    await act(async () => {
      fireEvent.click(screen.getByText("Save Anomaly Settings"));
    });

    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(0);
    expect(screen.getByText("Save Anomaly Settings")).toBeTruthy();
    expect(scanInput.value).toBe("5.5");
    expect(staleInput.value).toBe("9007199254740992");
    expect(rejRateInput.value).toBe("101");
    expect(backlogInput.value).toBe("2.5");
    expect(screen.getByText("Enter a whole number between 1 and 60.")).toBeTruthy();
    expect(screen.getByText("Enter a safe whole number of at least 10.")).toBeTruthy();
    expect(screen.getByText("Enter a number between 1 and 100.")).toBeTruthy();

    fireEvent.change(scanInput, { target: { value: "5.6" } });
    expect(screen.getByText("Enter a whole number between 1 and 60.")).toBeTruthy();

    fireEvent.change(scanInput, { target: { value: "15" } });
    expect(screen.queryByText("Enter a whole number between 1 and 60.")).toBeNull();
    fireEvent.change(staleInput, { target: { value: "180" } });
    fireEvent.change(rejRateInput, { target: { value: "35.5" } });
    fireEvent.click(screen.getByText("Save Anomaly Settings"));

    await waitFor(() => expect(screen.queryByText("Save Anomaly Settings")).toBeNull());
    const patchCalls = fetcher.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patchCalls).toHaveLength(1);
    const saved = JSON.parse(String(patchCalls[0][1]!.body)).anomalySettings;
    expect(saved.scanIntervalMinutes).toBe(15);
    expect(saved.thresholds.staleInProgressMinutes).toBe(180);
    expect(saved.thresholds.rejectionRatePercent).toBe(35.5);
    expect(saved.thresholds.backlogToAgentRatio).toBe(2.5);
  });

  it("recovers from a transport error in mounted dialog without losing the draft", async () => {
    const initial = { id: "h1", name: "Fixture", description: "", anomalySettings: settings } as PublicHabitat;
    let attempt = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "PATCH") {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: "Service unavailable" }), { status: 503 });
        }
        return new Response(JSON.stringify({ habitat: { ...initial, anomalySettings: { ...settings, ...JSON.parse(String(init.body)).anomalySettings } } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    function Fixture() {
      const [habitat, setHabitat] = useState(initial);
      const [open, setOpen] = useState(true);
      return <HabitatSettingsDialog habitat={habitat} open={open} onClose={() => setOpen(false)} onUpdate={(updated) => { setHabitat(updated); setOpen(false); }} onDelete={() => {}} />;
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>);
    fireEvent.click(screen.getByText("Anomaly Detection"));

    const rejRateInput = screen.getByLabelText("Rejection Rate (%)") as HTMLInputElement;
    fireEvent.change(rejRateInput, { target: { value: "42.5" } });
    fireEvent.click(screen.getByText("Save Anomaly Settings"));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Service unavailable"));
    expect(notify.error).toHaveBeenCalledWith("Service unavailable");
    expect(rejRateInput.value).toBe("42.5");
    expect(screen.getByText("Save Anomaly Settings")).toBeTruthy();

    fireEvent.change(rejRateInput, { target: { value: "101" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Save Anomaly Settings"));
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Enter a number between 1 and 100.")).toBeTruthy();

    fireEvent.change(rejRateInput, { target: { value: "42.5" } });
    fireEvent.click(screen.getByText("Save Anomaly Settings"));
    await waitFor(() => expect(screen.queryByText("Save Anomaly Settings")).toBeNull());
    expect(notify.success).toHaveBeenCalledWith("Anomaly detection settings saved");
  });

  it("saves an ordinary enable after starting with inherited defaults", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ habitat: { id: "h1" } }), { status: 200 }));
    const ref = createRef<AnomalyDetectionTabHandle>();
    render(<AnomalyDetectionTab ref={ref} habitatId="h1" boardAnomalySettings={null} onUpdate={vi.fn()} />);
    expect(screen.getAllByRole("switch")[0].getAttribute("aria-checked")).toBe("true");
    await act(async () => { await ref.current!.save(); });
    const request = fetcher.mock.calls[0][1]!;
    expect(JSON.parse(String(request.body)).anomalySettings).toMatchObject({ enabled: true, scanIntervalMinutes: 5 });
  });
});
