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

type TipTapElement = HTMLElement & { editor?: { destroy(): void } };

const renderedEditors = new Set<{ destroy(): void }>();
let renderHandleIssue = false;

function readEditorHandle(el: Element): { destroy(): void } | null {
  const editor = (el as TipTapElement).editor;
  return editor && typeof editor.destroy === "function" ? editor : null;
}

function renderForm(overrides: Partial<MissionWithProgress> = {}, onClose = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <EditMissionForm open onClose={onClose} mission={{ ...baseMission, ...overrides }} />
    </QueryClientProvider>,
  );
  const nodes = view.container.querySelectorAll(".tiptap");
  const editor = nodes.length === 1 ? readEditorHandle(nodes[0]) : null;
  if (!editor || renderedEditors.has(editor)) renderHandleIssue = true;
  else renderedEditors.add(editor);
  return view;
}

describe("EditMissionForm visible labels as accessible names (#256)", () => {
  beforeEach(() => {
    renderedEditors.clear();
    renderHandleIssue = false;
    vi.clearAllMocks();
    mockMutateAsync.mockResolvedValue({});
    habitatMode.value = "release";
  });
  afterEach(() => {
    // @tiptap/react defers destruction via a 1 ms setTimeout, which can outlive
    // unmount and remove window listeners after jsdom teardown. Destroy the
    // exact real editors captured at render synchronously here without altering
    // RichTextEditor, and verify the live DOM matches those exact handles.
    const nodes = Array.from(document.querySelectorAll(".tiptap"));
    const liveEditors = new Set<{ destroy(): void }>();
    let invalidLiveHandle = false;
    for (const el of nodes) {
      const editor = readEditorHandle(el);
      if (!editor || liveEditors.has(editor)) invalidLiveHandle = true;
      else liveEditors.add(editor);
    }
    const capturedCount = renderedEditors.size;
    const mismatch =
      renderHandleIssue ||
      invalidLiveHandle ||
      liveEditors.size !== capturedCount ||
      [...renderedEditors].some((editor) => !liveEditors.has(editor));
    const toDestroy = new Set([...renderedEditors, ...liveEditors]);
    renderedEditors.clear();
    renderHandleIssue = false;
    let firstError: unknown;
    try {
      cleanup();
    } catch (err) {
      firstError = err;
    } finally {
      for (const editor of toDestroy) {
        try {
          editor.destroy();
        } catch (err) {
          firstError ??= err;
        }
      }
    }
    if (firstError !== undefined) throw firstError;
    if (mismatch) {
      throw new Error(
        `TipTap teardown handle mismatch: captured ${capturedCount} rendered handle(s), found ${liveEditors.size} unique live handle(s) across ${nodes.length} .tiptap node(s)`,
      );
    }
  });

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
