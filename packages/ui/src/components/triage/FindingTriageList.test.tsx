import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import type { FindingTriageView } from "../../types/index.js";

let mockFindings: FindingTriageView[] = [];
vi.mock("../../hooks/useTriage.js", () => ({
  useFindingTriage: () => ({ data: mockFindings, isLoading: false, error: null }),
}));

import { FindingTriageList } from "./FindingTriageList.js";

function makeFinding(overrides: Partial<FindingTriageView> = {}): FindingTriageView {
  return {
    id: "f1", habitatId: "hab-1", pulseId: "p1", clusterKey: "cluster-1", findingKind: "bug",
    status: "open", bucket: null, targetRelease: null, targetReleaseType: null,
    correctiveMissionId: null, triageMissionId: null, corroboratingPulseIds: [],
    admittedByTriageMissionId: null, admittedByInvestigationTaskId: null,
    recurrenceOfId: null, legacyLineageRepairRequired: false, routeFingerprint: null,
    activatedAt: null, activatedByType: null, activatedById: null, activationCause: null,
    activationReleaseId: null, triagedByType: null, triagedById: null, triagedAt: null,
    resolvedByType: null, resolvedById: null, resolvedAt: null, resolutionNote: null,
    metadata: {}, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function expectPulses(key: string, count: number, listed: string[] | null) {
  const row = screen.getByRole("button", { name: new RegExp(key) });
  expect(row).toHaveTextContent(`bug · ${count} pulse(s)`);
  fireEvent.click(row);
  const block = screen.queryByText("Corroborating pulses")?.parentElement;
  const items = block ? within(block).getAllByRole("listitem").map((li) => li.textContent) : null;
  expect(items).toEqual(listed);
}

describe("FindingTriageList", () => {
  afterEach(() => cleanup());

  it("counts the source once plus distinct separate corroborators and lists each once", () => {
    mockFindings = [
      makeFinding({ id: "f1", clusterKey: "legacy-one", corroboratingPulseIds: ["p1", "p2", "p2"] }),
      makeFinding({ id: "f2", clusterKey: "legacy-two", corroboratingPulseIds: ["p1", "p2", "p3", "p2", null as unknown as string] }),
      makeFinding({ id: "f3", clusterKey: "canonical", corroboratingPulseIds: ["p2", "p3"] }),
      makeFinding({ id: "f4", clusterKey: "solo", corroboratingPulseIds: [] }),
    ];
    render(<FindingTriageList habitatId="hab-1" />);

    expectPulses("legacy-one", 2, ["p2"]);
    expectPulses("legacy-two", 3, ["p2", "p3"]);
    expectPulses("canonical", 3, ["p2", "p3"]);
    expectPulses("solo", 1, null);
  });
});
