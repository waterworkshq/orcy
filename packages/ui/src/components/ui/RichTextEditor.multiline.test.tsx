import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RichTextEditor } from "./RichTextEditor.js";
import { CreateMissionForm } from "../habitat/CreateMissionForm.js";

// No RichTextEditor mock in this file: multiline semantics must be pinned on
// the real Tiptap/ProseMirror editable element, in the shared control and in
// a real mounted caller (Create Mission) that passes no ariaLabelledBy (#657).
const mockCreateMutateAsync = vi.fn();

vi.mock("../../lib/useHabitatData.js", () => ({
  useTemplates: () => ({}),
  useHabitat: () => ({
    data: {
      habitat: { id: "habitat-1", name: "Test", roadmapSettings: { mode: "feature" } },
      columns: [
        {
          id: "col-1",
          name: "Backlog",
          isTerminal: false,
          habitatId: "habitat-1",
          order: 0,
          wipLimit: null,
          autoAdvance: false,
          requiresClaim: false,
          nextColumnId: null,
        },
      ],
      missions: [],
    },
  }),
  useCreateMission: () => ({ mutateAsync: mockCreateMutateAsync, isPending: false }),
}));

vi.mock("../../lib/toast.js", () => ({
  notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const multipleParagraphs = "<p>First paragraph</p><p>Second paragraph</p>";

function editableElement(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".tiptap");
  if (!el) throw new Error("real Tiptap editable element not rendered");
  return el;
}

describe("RichTextEditor aria-multiline (#657)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateMutateAsync.mockResolvedValue({});
  });
  afterEach(() => cleanup());

  it("shared editor without a custom label: multiple paragraphs expose aria-multiline on the actual textbox", () => {
    const { container } = render(
      <RichTextEditor content={multipleParagraphs} onChange={vi.fn()} />,
    );
    const editor = editableElement(container);
    expect(editor.getAttribute("role")).toBe("textbox");
    expect(screen.getByRole("textbox")).toBe(editor);
    expect(editor.getAttribute("contenteditable")).toBe("true");
    expect(editor.getAttribute("aria-multiline")).toBe("true");
    // No label was supplied, so no naming attribute is invented (#657 is
    // multiline semantics only; no broad relabeling).
    expect(editor.getAttribute("aria-labelledby")).toBeNull();
    expect(editor.querySelectorAll("p")).toHaveLength(2);
    expect(editor).toHaveTextContent("First paragraph");
    expect(editor).toHaveTextContent("Second paragraph");
  });

  it("shared editor with ariaLabelledBy: existing #651 naming is preserved and multiline stays exposed", () => {
    const { container } = render(
      <>
        <span id="desc-label">Description</span>
        <RichTextEditor
          content={multipleParagraphs}
          onChange={vi.fn()}
          ariaLabelledBy="desc-label"
        />
      </>,
    );
    const editor = screen.getByRole("textbox", { name: "Description" });
    expect(editor).toBe(editableElement(container));
    expect(editor.getAttribute("aria-labelledby")).toBe("desc-label");
    expect(editor.getAttribute("aria-multiline")).toBe("true");
    expect(editor.getAttribute("contenteditable")).toBe("true");
  });

  it("read-only rendering: the textbox role persists, so multiline semantics remain appropriate", () => {
    const { container } = render(
      <RichTextEditor content={multipleParagraphs} onChange={vi.fn()} editable={false} />,
    );
    const editor = editableElement(container);
    expect(editor.getAttribute("role")).toBe("textbox");
    expect(screen.getByRole("textbox")).toBe(editor);
    expect(editor.getAttribute("contenteditable")).toBe("false");
    expect(editor.getAttribute("aria-multiline")).toBe("true");
    expect(editor.querySelectorAll("p")).toHaveLength(2);
  });

  it("editable transitions: multiline semantics survive read-only <-> editable rerenders", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <RichTextEditor content={multipleParagraphs} onChange={onChange} editable={false} />,
    );
    const editor = editableElement(container);
    expect(editor.getAttribute("contenteditable")).toBe("false");
    expect(editor.getAttribute("aria-multiline")).toBe("true");

    rerender(<RichTextEditor content={multipleParagraphs} onChange={onChange} editable={true} />);
    expect(editableElement(container).getAttribute("contenteditable")).toBe("true");
    expect(editableElement(container).getAttribute("aria-multiline")).toBe("true");
    expect(screen.getByRole("textbox")).toBe(editableElement(container));

    rerender(<RichTextEditor content={multipleParagraphs} onChange={onChange} editable={false} />);
    expect(editableElement(container).getAttribute("contenteditable")).toBe("false");
    expect(editableElement(container).getAttribute("aria-multiline")).toBe("true");
    expect(screen.getByRole("textbox")).toBe(editableElement(container));
  });

  it("editable editor remains focusable (editing surface preserved)", () => {
    const { container } = render(
      <RichTextEditor content={multipleParagraphs} onChange={vi.fn()} />,
    );
    const editor = editableElement(container);
    fireEvent.click(editor);
    editor.focus();
    expect(document.activeElement).toBe(editor);
  });

  it("real Create Mission: Description and Acceptance Criteria textboxes expose multiline semantics without a custom label", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <CreateMissionForm open onClose={vi.fn()} habitatId="habitat-1" />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("dialog", { name: "Create Mission" })).toBeInTheDocument();
    const editors = Array.from(container.querySelectorAll<HTMLElement>(".tiptap"));
    expect(editors).toHaveLength(2);
    for (const editor of editors) {
      expect(editor.getAttribute("role")).toBe("textbox");
      expect(editor.getAttribute("contenteditable")).toBe("true");
      expect(editor.getAttribute("aria-multiline")).toBe("true");
    }
    // Untouched placeholder paragraphs identify the two mounted callers:
    // Description first, Acceptance Criteria second.
    expect(editors[0]!.innerHTML).toContain("Mission description");
    expect(editors[1]!.innerHTML).toContain("What defines done for this mission");
  });

  it("real Create Mission submit is preserved with the real editors mounted", async () => {
    const onClose = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <CreateMissionForm open onClose={onClose} habitatId="habitat-1" />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByPlaceholderText("Mission title"), {
      target: { value: "  Multiline mission  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Mission" }));
    await waitFor(() => expect(mockCreateMutateAsync).toHaveBeenCalledTimes(1));
    expect(mockCreateMutateAsync.mock.calls[0][0]).toMatchObject({
      title: "Multiline mission",
      columnId: "col-1",
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("real Create Mission submits distinct HTML from both real editors", async () => {
    const onClose = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <CreateMissionForm open onClose={onClose} habitatId="habitat-1" />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByPlaceholderText("Mission title"), {
      target: { value: "  Mission with content  " },
    });
    const descriptionParagraph = container.querySelector('[data-placeholder="Mission description"]');
    const criteriaParagraph = container.querySelector('[data-placeholder="What defines done for this mission"]');
    const descriptionEditor = descriptionParagraph?.closest<HTMLElement>('[contenteditable="true"]');
    const criteriaEditor = criteriaParagraph?.closest<HTMLElement>('[contenteditable="true"]');
    if (!descriptionEditor || !criteriaEditor) throw new Error("Expected both editable mission fields");

    const descriptionHtml = "<p>Ship the dashboard</p><p>Include activity metrics</p>";
    const criteriaHtml = "<p>Review approved</p><p>Metrics verified</p>";
    for (const [editor, html] of [
      [descriptionEditor, descriptionHtml],
      [criteriaEditor, criteriaHtml],
    ] as const) {
      fireEvent.paste(editor, {
        clipboardData: { getData: (type: string) => (type === "text/html" ? html : "") },
      });
      expect(editor.innerHTML).toBe(html);
    }

    fireEvent.click(screen.getByRole("button", { name: "Create Mission" }));
    await waitFor(() => expect(mockCreateMutateAsync).toHaveBeenCalledTimes(1));
    expect(mockCreateMutateAsync.mock.calls[0][0]).toMatchObject({
      title: "Mission with content",
      columnId: "col-1",
      description: descriptionHtml,
      acceptanceCriteria: criteriaHtml,
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
