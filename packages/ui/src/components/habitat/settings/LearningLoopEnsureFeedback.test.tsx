import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HabitatSettingsDialog } from "../HabitatSettingsDialog.js";
import { SessionStateProvider, useAccountSession } from "../../../lib/sessionState.js";
import { notify } from "../../../lib/toast.js";
import type {
  ExtractionAttemptRow,
  ExtractionRunDisposition,
  ExtractionWorkItemRow,
  LearningLoopPolicyRow,
  PublicHabitat,
} from "../../../types/index.js";

// Mock unrelated sibling settings tabs so HabitatSettingsDialog mounts only LearningLoopTab.
vi.mock("./GeneralTab.js", () => ({ GeneralTab: () => null }));
vi.mock("./NotificationsTab.js", () => ({ NotificationsTab: () => null }));
vi.mock("./ChatIntegrationsTab.js", () => ({ ChatIntegrationsTab: () => null }));
vi.mock("./RetryPolicyTab.js", () => ({ RetryPolicyTab: () => null }));
vi.mock("./AnomalyDetectionTab.js", () => ({ AnomalyDetectionTab: () => null }));
vi.mock("./AutoAssignTab.js", () => ({ AutoAssignTab: () => null }));
vi.mock("./PrioritizationTab.js", () => ({ PrioritizationTab: () => null }));
vi.mock("./AutomationTab.js", () => ({ AutomationTab: () => null }));
vi.mock("./ScheduledTasksTab.js", () => ({ ScheduledTasksTab: () => null }));
vi.mock("./ReviewRulesTab.js", () => ({ ReviewRulesTab: () => null }));
vi.mock("./IntegrationsTab.js", () => ({ IntegrationsTab: () => null }));
vi.mock("./WorktreeTab.js", () => ({ WorktreeTab: () => null }));
vi.mock("./RepositoryTab.js", () => ({ RepositoryTab: () => null }));
vi.mock("./PluginsTab.js", () => ({ PluginsTab: () => null }));
vi.mock("./TriageSettingsTab.js", () => ({ TriageSettingsTab: () => null }));
vi.mock("./RoadmapSettingsTab.js", () => ({ RoadmapSettingsTab: () => null }));
vi.mock("../ExportHabitatDialog.js", () => ({ ExportHabitatDialog: () => null }));
vi.mock("../ImportHabitatManifestDialog.js", () => ({ ImportHabitatManifestDialog: () => null }));

const habitatFixture: PublicHabitat = {
  id: "hab-1",
  name: "Test Habitat",
  description: "Mounted settings test habitat",
  columns: [],
  teamId: null,
  retrySettings: null,
  anomalySettings: null,
  autoAssignSettings: null,
  prioritizationSettings: null,
  remoteGovernanceSettings: null,
  automationSettings: null,
  codeReviewSettings: null,
  ciCdSettings: null,
  gitWorktreeSettings: null,
  wikiSettings: null,
  triageSettings: null,
  releaseSettings: null,
  roadmapSettings: null,
  lifecycleSettings: null,
  eventRetentionDays: null,
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-01T00:00:00Z",
};

const enabledPolicyFixture: LearningLoopPolicyRow = {
  id: "pol-1",
  habitatId: "hab-1",
  extractorKey: "builtin.pattern",
  enabled: true,
  sourceTypes: ["task_lifecycle_audit"],
  schedule: "*/5 * * * *",
  windowSeconds: 3600,
  lookbackSeconds: 86400,
  minConfidence: null,
  minSampleSize: null,
  config: {},
  version: 2,
  createdByType: "human",
  createdById: "user-1",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-01T00:00:00Z",
};

function makeWorkItem(overrides: Partial<ExtractionWorkItemRow> = {}): ExtractionWorkItemRow {
  return {
    id: "wi-1",
    habitatId: "hab-1",
    policyId: "pol-1",
    extractorKey: "builtin.pattern",
    extractorVersion: 1,
    policyVersion: 2,
    windowFrom: "2026-08-10T00:00:00Z",
    windowTo: "2026-08-10T01:00:00Z",
    sourceBoundaryTokens: {},
    logicalWorkKey: "lwk-1",
    deliveryMode: "manual",
    rerunGeneration: 0,
    supersedesWorkId: null,
    freshReason: null,
    status: "succeeded",
    completedByAttemptId: "att-1",
    policySnapshot: {},
    createdAt: "2026-08-10T01:00:00Z",
    updatedAt: "2026-08-10T01:01:00Z",
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<ExtractionAttemptRow> = {}): ExtractionAttemptRow {
  return {
    id: "att-1",
    workItemId: "wi-1",
    attemptNo: 1,
    parentAttemptId: null,
    deliveryMode: "manual",
    leaseOwner: "extraction:human:user-1:1",
    leaseGeneration: 1,
    leaseExpiresAt: "2026-08-10T01:05:00Z",
    sourceSnapshot: [],
    status: "succeeded",
    candidateCount: 0,
    persistedCount: 0,
    deduplicatedCount: 0,
    error: null,
    startedAt: "2026-08-10T01:00:00Z",
    completedAt: "2026-08-10T01:01:00Z",
    createdAt: "2026-08-10T01:00:00Z",
    updatedAt: "2026-08-10T01:01:00Z",
    ...overrides,
  };
}

function AccountSwitcher({ onRef }: { onRef: (switchFn: () => void) => void }) {
  const session = useAccountSession();
  React.useEffect(() => {
    onRef(() => {
      const attempt = session.beginAuthentication();
      session.completeAuthentication(attempt, "other-account-token");
    });
  }, [session, onRef]);
  return null;
}

function mountSettings(onSwitchRef?: (switchFn: () => void) => void) {
  return render(
    <SessionStateProvider>
      {onSwitchRef && <AccountSwitcher onRef={onSwitchRef} />}
      <HabitatSettingsDialog
        habitat={habitatFixture}
        open={true}
        onClose={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
      />
    </SessionStateProvider>,
  );
}

async function openLearningLoopAndTriggerEnsure() {
  const tabButton = await screen.findByRole("button", { name: "Learning Loop" });
  fireEvent.click(tabButton);

  const ensureButton = await screen.findByRole("button", {
    name: "Ensure run for builtin.pattern",
  });
  await waitFor(() => expect(ensureButton).toBeEnabled());
  fireEvent.click(ensureButton);

  const confirmDialog = await screen.findByRole("dialog", { name: "Ensure Extraction" });
  const confirmButton = within(confirmDialog).getByRole("button", { name: "Ensure" });
  fireEvent.click(confirmButton);
}

describe("Learning Loop Ensure mounted settings outcome feedback", () => {
  let notifySuccessSpy: ReturnType<typeof vi.spyOn>;
  let notifyInfoSpy: ReturnType<typeof vi.spyOn>;
  let notifyWarningSpy: ReturnType<typeof vi.spyOn>;
  let notifyErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.setItem("orcy_token", "alice-token");
    notifySuccessSpy = vi.spyOn(notify, "success").mockImplementation(() => "toast-success");
    notifyInfoSpy = vi.spyOn(notify, "info").mockImplementation(() => "toast-info");
    notifyWarningSpy = vi.spyOn(notify, "warning").mockImplementation(() => "toast-warning");
    notifyErrorSpy = vi.spyOn(notify, "error").mockImplementation(() => "toast-error");
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reports skipped/disabled without false completion or inferring enable switch and refreshes queries", async () => {
    let policyFetches = 0;
    let runFetches = 0;
    let ensureCalls = 0;

    const skippedDisposition: ExtractionRunDisposition = {
      kind: "skipped",
      reason: "disabled",
      policyId: "pol-1",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies") && (!init?.method || init.method === "GET")) {
          policyFetches++;
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs") && (!init?.method || init.method === "GET")) {
          runFetches++;
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return Response.json({ result: skippedDisposition });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyInfoSpy).toHaveBeenCalledTimes(1);
    });

    const message = String(notifyInfoSpy.mock.calls[0]?.[0] ?? "");
    expect(message).toMatch(/skipped/i);
    expect(message).toMatch(/disabled/i);
    expect(message).toMatch(/no new work ran/i);
    expect(message).not.toMatch(/completed/i);
    expect(message).not.toMatch(/ORCY_LEARNING_LOOP_ENABLED|global|per-habitat|policy switch/i);

    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(notifyWarningSpy).not.toHaveBeenCalled();
    expect(notifyErrorSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);

    await waitFor(() => {
      expect(policyFetches).toBeGreaterThanOrEqual(2);
      expect(runFetches).toBeGreaterThanOrEqual(2);
    });
  });

  it("reports executed full success with zero findings as success and refreshes queries", async () => {
    let policyFetches = 0;
    let runFetches = 0;
    let ensureCalls = 0;

    const executedZeroDisposition: ExtractionRunDisposition = {
      kind: "executed",
      workItem: makeWorkItem({ status: "succeeded" }),
      attempt: makeAttempt({ status: "succeeded", candidateCount: 0, persistedCount: 0 }),
      outcome: "succeeded",
      sources: [
        {
          sourceType: "task_lifecycle_audit",
          completeness: "complete",
          observationCount: 0,
          warnings: [],
          watermarkAdvanced: true,
        },
      ],
      candidates: { emitted: 0, validated: 0, persisted: 0, deduplicated: 0, rejected: 0 },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          policyFetches++;
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          runFetches++;
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return Response.json({ result: executedZeroDisposition });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifySuccessSpy).toHaveBeenCalledTimes(1);
    });

    const message = String(notifySuccessSpy.mock.calls[0]?.[0] ?? "");
    expect(message).toMatch(/completed/i);
    expect(message).toMatch(/0 findings/i);

    expect(notifyInfoSpy).not.toHaveBeenCalled();
    expect(notifyWarningSpy).not.toHaveBeenCalled();
    expect(notifyErrorSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);

    await waitFor(() => {
      expect(policyFetches).toBeGreaterThanOrEqual(2);
      expect(runFetches).toBeGreaterThanOrEqual(2);
    });
  });

  it("reports partial execution as warning without false completion", async () => {
    let ensureCalls = 0;
    let runFetches = 0;

    const partialDisposition: ExtractionRunDisposition = {
      kind: "executed",
      workItem: makeWorkItem({ status: "partial" }),
      attempt: makeAttempt({ status: "partial", candidateCount: 2, persistedCount: 1 }),
      outcome: "partial",
      sources: [
        {
          sourceType: "task_lifecycle_audit",
          completeness: "partial",
          observationCount: 3,
          warnings: ["source_unavailable"],
          watermarkAdvanced: false,
        },
      ],
      candidates: { emitted: 2, validated: 1, persisted: 1, deduplicated: 0, rejected: 1 },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          runFetches++;
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return Response.json({ result: partialDisposition });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyWarningSpy).toHaveBeenCalledTimes(1);
    });

    const message = String(notifyWarningSpy.mock.calls[0]?.[0] ?? "");
    expect(message).toMatch(/partial/i);
    expect(message).not.toMatch(/completed/i);
    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);
    await waitFor(() => expect(runFetches).toBeGreaterThanOrEqual(2));
  });

  it("reports failed disposition as error without false completion", async () => {
    let ensureCalls = 0;
    let runFetches = 0;

    const failedDisposition: ExtractionRunDisposition = {
      kind: "failed",
      workItem: makeWorkItem({ status: "failed" }),
      attempt: makeAttempt({ status: "failed", error: "Extractor crashed" }),
      stage: "extractor_throw",
      error: "Extractor crashed",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          runFetches++;
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return Response.json({ result: failedDisposition });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyErrorSpy).toHaveBeenCalledTimes(1);
    });

    const message = String(notifyErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(message).toMatch(/failed/i);
    expect(message).toMatch(/Extractor crashed/);
    expect(message).not.toMatch(/completed/i);
    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);
    await waitFor(() => expect(runFetches).toBeGreaterThanOrEqual(2));
  });

  it("reports deduplicated known non-success (failed attempt) as error without inventing success", async () => {
    let ensureCalls = 0;

    const dedupeFailedDisposition: ExtractionRunDisposition = {
      kind: "deduplicated",
      workItem: makeWorkItem({ status: "failed" }),
      attempt: makeAttempt({ status: "failed", error: "Prior adapter failure" }),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return Response.json({ result: dedupeFailedDisposition });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyErrorSpy).toHaveBeenCalledTimes(1);
    });

    const [message, options] = notifyErrorSpy.mock.calls[0] ?? [];
    expect(String(message)).toMatch(/deduplicated/i);
    expect(String(message)).toMatch(/failed/i);
    expect(String(message)).toMatch(/no new run started/i);
    expect(String(message)).not.toMatch(/completed|succeeded/i);
    expect(options).toEqual({ description: "Prior adapter failure" });
    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);
  });

  it("reports deduplicated with missing attempt (pending work) without inventing success", async () => {
    let ensureCalls = 0;

    const dedupeMissingAttemptDisposition: ExtractionRunDisposition = {
      kind: "deduplicated",
      workItem: makeWorkItem({ status: "pending", completedByAttemptId: null }),
      attempt: null,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return Response.json({ result: dedupeMissingAttemptDisposition });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyInfoSpy).toHaveBeenCalledTimes(1);
    });

    const message = String(notifyInfoSpy.mock.calls[0]?.[0] ?? "");
    expect(message).toMatch(/deduplicated/i);
    expect(message).toMatch(/pending/i);
    expect(message).toMatch(/no attempt/i);
    expect(message).toMatch(/no new run started/i);
    expect(message).not.toMatch(/completed|succeeded/i);
    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);
  });

  it("reports deduplicated with missing attempt (failed work) as error without inventing success", async () => {
    let ensureCalls = 0;

    const dedupeMissingAttemptFailedDisposition: ExtractionRunDisposition = {
      kind: "deduplicated",
      workItem: makeWorkItem({ status: "failed", completedByAttemptId: null }),
      attempt: null,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return Response.json({ result: dedupeMissingAttemptFailedDisposition });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyErrorSpy).toHaveBeenCalledTimes(1);
    });

    const message = String(notifyErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(message).toMatch(/deduplicated/i);
    expect(message).toMatch(/failed/i);
    expect(message).toMatch(/no new run started/i);
    expect(message).not.toMatch(/completed|succeeded/i);
    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);
  });

  it("reports deduplicated running, partial, and previously succeeded work without calling notify.success", async () => {
    const cases: Array<{
      name: string;
      disposition: ExtractionRunDisposition;
      expectedSpy: () => ReturnType<typeof vi.spyOn>;
      expectedText: RegExp;
    }> = [
      {
        name: "running",
        disposition: {
          kind: "deduplicated",
          workItem: makeWorkItem({ status: "running" }),
          attempt: makeAttempt({ status: "running" }),
        },
        expectedSpy: () => notifyInfoSpy,
        expectedText: /running/i,
      },
      {
        name: "partial",
        disposition: {
          kind: "deduplicated",
          workItem: makeWorkItem({ status: "partial" }),
          attempt: makeAttempt({ status: "partial" }),
        },
        expectedSpy: () => notifyWarningSpy,
        expectedText: /partial/i,
      },
      {
        name: "succeeded",
        disposition: {
          kind: "deduplicated",
          workItem: makeWorkItem({ status: "succeeded" }),
          attempt: makeAttempt({ status: "succeeded" }),
        },
        expectedSpy: () => notifyInfoSpy,
        expectedText: /already succeeded/i,
      },
    ];

    for (const c of cases) {
      vi.clearAllMocks();
      let ensureCalls = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/extraction/policies")) {
            return Response.json({ policies: [enabledPolicyFixture] });
          }
          if (url.endsWith("/extraction/runs")) {
            return Response.json({ runs: [] });
          }
          if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
            ensureCalls++;
            return Response.json({ result: c.disposition });
          }
          throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
        }),
      );

      mountSettings();
      await openLearningLoopAndTriggerEnsure();

      const spy = c.expectedSpy();
      await waitFor(() => {
        expect(spy).toHaveBeenCalledTimes(1);
      });

      const message = String(spy.mock.calls[0]?.[0] ?? "");
      expect(message).toMatch(/deduplicated/i);
      expect(message).toMatch(c.expectedText);
      expect(message).toMatch(/no new run started/i);
      expect(notifySuccessSpy).not.toHaveBeenCalled();
      expect(ensureCalls).toBe(1);
      cleanup();
    }
  });

  it("preserves thrown transport and HTTP error feedback without false completion", async () => {
    let ensureCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          return new Response(JSON.stringify({ error: "Authentication required" }), { status: 401 });
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyErrorSpy).toHaveBeenCalledTimes(1);
    });

    expect(notifyErrorSpy).toHaveBeenCalledWith("Authentication required");
    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);
  });

  it("preserves thrown network transport rejection without false completion", async () => {
    let ensureCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Response.json({ policies: [enabledPolicyFixture] });
        }
        if (url.endsWith("/extraction/runs")) {
          return Response.json({ runs: [] });
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          ensureCalls++;
          throw new TypeError("Failed to fetch");
        }
        throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    mountSettings();
    await openLearningLoopAndTriggerEnsure();

    await waitFor(() => {
      expect(notifyErrorSpy).toHaveBeenCalledTimes(1);
    });

    expect(notifyErrorSpy).toHaveBeenCalledWith("Failed to fetch");
    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(ensureCalls).toBe(1);
  });

  it("ignores late Ensure settlement after account switch", async () => {
    let resolveEnsure!: (res: Response) => void;
    const ensurePromise = new Promise<Response>((resolve) => {
      resolveEnsure = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/extraction/policies")) {
          return Promise.resolve(Response.json({ policies: [enabledPolicyFixture] }));
        }
        if (url.endsWith("/extraction/runs")) {
          return Promise.resolve(Response.json({ runs: [] }));
        }
        if (url.endsWith("/extraction/policies/pol-1/ensure") && init?.method === "POST") {
          return ensurePromise;
        }
        return Promise.reject(new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`));
      }),
    );

    let switchAccount!: () => void;
    mountSettings((fn) => {
      switchAccount = fn;
    });

    await openLearningLoopAndTriggerEnsure();

    act(() => {
      switchAccount();
    });

    await act(async () => {
      resolveEnsure(
        Response.json({
          result: {
            kind: "skipped",
            reason: "disabled",
            policyId: "pol-1",
          } satisfies ExtractionRunDisposition,
        }),
      );
      await ensurePromise;
    });

    expect(notifySuccessSpy).not.toHaveBeenCalled();
    expect(notifyInfoSpy).not.toHaveBeenCalled();
    expect(notifyWarningSpy).not.toHaveBeenCalled();
    expect(notifyErrorSpy).not.toHaveBeenCalled();
  });
});
