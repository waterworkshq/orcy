import { StrictMode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EditMissionForm } from "./EditMissionForm.js";
import type { MissionWithProgress } from "../../types/index.js";

const mockMutateAsync = vi.fn();
const habitatMode = vi.hoisted(() => ({ value: "release" as "release" | "feature" }));
vi.mock("../../lib/useHabitatData.js", () => ({
  useHabitat: () => ({
    data: { habitat: { id: "b1", name: "B", roadmapSettings: { scoringAlgorithm: "fanout", mode: habitatMode.value } } },
  }),
  useUpdateMission: () => ({ mutateAsync: mockMutateAsync, isPending: false }),
}));
vi.mock("../../lib/toast.js", () => ({
  notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
// No RichTextEditor mock: Description must be proven on the real editable element.

const baseMission = {
  id: "m1", habitatId: "b1", columnId: "c1", title: "Original title", description: "<p>desc</p>",
  acceptanceCriteria: "", priority: "high" as const, labels: ["x", "y"],
  status: "in_progress" as const, displayOrder: 0, dependsOn: [], blocks: [],
  dueAt: null, slaMinutes: null, slaDeadlineAt: null, createdBy: "u1",
  createdAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:00:00.000Z", version: 3,
  actualMinutes: null, plannedMinutes: null, planningAccuracy: null, completedAt: null,
  isArchived: false, sprintId: null, releaseGateType: "minor" as const,
  releaseGateVersion: "v0.25", releaseDeadlineType: "patch" as const,
  releaseDeadlineVersion: "v0.26",
  progress: { total: 0, pending: 0, claimed: 0, inProgress: 0, submitted: 0, approved: 0, done: 0, failed: 0, rejected: 0, percentage: 0 },
} as MissionWithProgress;

function renderForm(overrides: Partial<MissionWithProgress> = {}, onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <EditMissionForm open onClose={onClose} mission={{ ...baseMission, ...overrides }} />
    </QueryClientProvider>,
  );
}

describe("EditMissionForm visible labels as accessible names (#256)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMutateAsync.mockResolvedValue({});
    habitatMode.value = "release";
  });
  afterEach(() => cleanup());

  it("normal mode: standard fields and the real rich-text Description are named by their visible labels; release fields stay hidden", () => {
    habitatMode.value = "feature";
    renderForm();
    expect(screen.getByRole("dialog", { name: "Edit mission" })).toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Original title");
    const description = screen.getByRole("textbox", { name: "Description" });
    expect(description.getAttribute("contenteditable")).toBe("true");
    expect(description.getAttribute("aria-multiline")).toBe("true");
    expect(description).toHaveTextContent("desc");
    expect(screen.getByLabelText("Description")).toBe(description);
    expect(screen.getByLabelText("Priority")).toHaveProperty("value", "high");
    expect(screen.getByLabelText("Labels (comma-separated)")).toHaveProperty("value", "x, y");
    expect(screen.getByLabelText("Due date")).toHaveProperty("type", "datetime-local");
    expect(screen.getByLabelText("SLA minutes")).toHaveProperty("type", "number");
    expect(screen.queryByLabelText("Release Gate")).toBeNull();
    expect(screen.queryByLabelText("Gate Version")).toBeNull();
    expect(screen.queryByLabelText("Release Deadline")).toBeNull();
    expect(screen.queryByLabelText("Deadline Version")).toBeNull();
  });

  it("release mode: shown gate/deadline type and version controls are named by their visible labels", () => {
    renderForm();
    expect(screen.getByLabelText("Release Gate")).toHaveProperty("tagName", "SELECT");
    expect(screen.getByLabelText("Release Gate")).toHaveProperty("value", "minor");
    expect(screen.getByLabelText("Gate Version")).toHaveProperty("value", "v0.25");
    expect(screen.getByLabelText("Release Deadline")).toHaveProperty("tagName", "SELECT");
    expect(screen.getByLabelText("Release Deadline")).toHaveProperty("value", "patch");
    expect(screen.getByLabelText("Deadline Version")).toHaveProperty("value", "v0.26");
    expect(screen.getByRole("combobox", { name: "Release Gate" })).toBe(screen.getByLabelText("Release Gate"));
  });

  it("visible labels natively activate their controls", () => {
    renderForm();
    // jsdom has no pointer-focus sequence, so prove native association directly:
    // label.control identity plus activation-click forwarding to the control.
    const titleLabel = screen.getByText("Title", { selector: "label" }) as HTMLLabelElement;
    const title = screen.getByLabelText("Title");
    expect(titleLabel.control).toBe(title);
    const titleClick = vi.fn();
    title.addEventListener("click", titleClick);
    titleLabel.click();
    expect(titleClick).toHaveBeenCalledTimes(1);
    const priorityLabel = screen.getByText("Priority", { selector: "label" }) as HTMLLabelElement;
    const priority = screen.getByLabelText("Priority");
    expect(priorityLabel.control).toBe(priority);
    const priorityClick = vi.fn();
    priority.addEventListener("click", priorityClick);
    priorityLabel.click();
    expect(priorityClick).toHaveBeenCalledTimes(1);
  });

  it("clicking the Description label focuses the rich-text editor", () => {
    renderForm();
    fireEvent.click(screen.getByText("Description", { selector: "label" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Description" }));
  });

  it("field ids are unique per form instance", () => {
    habitatMode.value = "feature";
    renderForm();
    renderForm();
    const titles = screen.getAllByLabelText("Title");
    expect(titles).toHaveLength(2);
    expect(titles[0].id).not.toBe(titles[1].id);
    const titleLabels = screen.getAllByText("Title", { selector: "label" }) as HTMLLabelElement[];
    expect(titleLabels.map((label) => label.control)).toEqual(titles);
  });

  it("editing through the label-found Title control preserves the save payload", async () => {
    const onClose = vi.fn();
    renderForm({}, onClose);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "  Typed  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(1));
    expect(mockMutateAsync.mock.calls[0][0]).toMatchObject({ title: "Typed", version: 3 });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

function captureUnmountTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pendingById = new Map<unknown, () => void>();
  let capturing = false;
  let nextId = 1;

  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    if (capturing && timeout === 1 && typeof handler === "function") {
      const fakeId = { __tiptapDestroyTimer: nextId++ };
      pendingById.set(fakeId, () => {
        (handler as (...a: unknown[]) => void)(...args);
      });
      return fakeId as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(handler as (...a: unknown[]) => void, timeout, ...args);
  }) as unknown as typeof setTimeout);
  const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
    id?: ReturnType<typeof setTimeout>,
  ) => {
    if (id !== undefined && pendingById.has(id)) {
      pendingById.delete(id);
      return;
    }
    return realClearTimeout(id);
  }) as typeof clearTimeout);

  return {
    runCaptured<T>(fn: () => T): { result: T; callbacks: Array<() => void> } {
      capturing = true;
      try {
        const result = fn();
        const callbacks = [...pendingById.values()];
        pendingById.clear();
        return { result, callbacks };
      } finally {
        capturing = false;
      }
    },
    restore() {
      capturing = false;
      pendingById.clear();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    },
  };
}

function withoutWindow<T>(fn: () => T): T {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    Reflect.deleteProperty(globalThis, "window");
    expect("window" in globalThis).toBe(false);
    return fn();
  } finally {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    }
  }
}

describe("EditMissionForm real rich-text editor teardown (#1309)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMutateAsync.mockResolvedValue({});
    habitatMode.value = "release";
  });
  afterEach(() => cleanup());

  it("destroys the real editor on unmount so a deferred 1 ms scheduleDestroy timer cannot touch a torn-down window", () => {
    const timers = captureUnmountTimers();
    const removeListenerSpy = vi.spyOn(window, "removeEventListener");
    try {
      const { unmount } = renderForm();
      expect(screen.getByRole("textbox", { name: "Description" })).toBeInTheDocument();

      const { callbacks } = timers.runCaptured(() => unmount());
      expect(callbacks.length).toBeGreaterThanOrEqual(1);

      const dragStartRemovals = removeListenerSpy.mock.calls.filter(([type]) => type === "dragstart").length;
      const dragEndRemovals = removeListenerSpy.mock.calls.filter(([type]) => type === "dragend").length;

      // Simulate Vitest tearing down jsdom globals before TipTap's 1 ms timer fires.
      withoutWindow(() => {
        for (const run of callbacks) run();
      });

      expect(dragStartRemovals).toBeGreaterThanOrEqual(1);
      expect(dragEndRemovals).toBeGreaterThanOrEqual(1);
    } finally {
      removeListenerSpy.mockRestore();
      timers.restore();
    }
  });

  it("preserves real editor label focus, editing, save payload, and clean teardown under React StrictMode", async () => {
    const timers = captureUnmountTimers();
    const removeListenerSpy = vi.spyOn(window, "removeEventListener");
    try {
      const onClose = vi.fn();
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { unmount } = render(
        <StrictMode>
          <QueryClientProvider client={qc}>
            <EditMissionForm open onClose={onClose} mission={{ ...baseMission, description: "" }} />
          </QueryClientProvider>
        </StrictMode>,
      );

      const description = screen.getByRole("textbox", { name: "Description" });
      expect(description.getAttribute("contenteditable")).toBe("true");
      expect(description.getAttribute("aria-multiline")).toBe("true");

      const updatedHtml = "<p>Updated under StrictMode</p>";
      // Paste before focusing: jsdom lacks getClientRects() used by ProseMirror's scrollToSelection.
      fireEvent.paste(description, {
        clipboardData: { getData: (type: string) => (type === "text/html" ? updatedHtml : "") },
      });
      expect(description.innerHTML).toBe(updatedHtml);

      fireEvent.click(screen.getByText("Description", { selector: "label" }));
      expect(document.activeElement).toBe(description);

      fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
      await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(1));
      expect(mockMutateAsync.mock.calls[0][0]).toMatchObject({
        description: updatedHtml,
        version: 3,
      });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

      const { callbacks } = timers.runCaptured(() => unmount());
      expect(callbacks.length).toBeGreaterThanOrEqual(1);
      withoutWindow(() => {
        for (const run of callbacks) run();
      });
      expect(removeListenerSpy.mock.calls.filter(([type]) => type === "dragstart").length).toBeGreaterThanOrEqual(1);
      expect(removeListenerSpy.mock.calls.filter(([type]) => type === "dragend").length).toBeGreaterThanOrEqual(1);
    } finally {
      removeListenerSpy.mockRestore();
      timers.restore();
    }
  });
});
