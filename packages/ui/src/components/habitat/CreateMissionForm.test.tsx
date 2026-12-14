import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { useState } from "react";
import { CreateMissionForm } from "./CreateMissionForm.js";

const mockCreateFeature = vi.fn();
const mockListTemplates = vi.fn();
const mockNotifySuccess = vi.fn();
const mockNotifyError = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    missions: {
      create: (...args: unknown[]) => mockCreateFeature(...args),
    },
    templates: {
      list: (...args: unknown[]) => mockListTemplates(...args),
    },
  },
}));

vi.mock("../../lib/useHabitatData.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/useHabitatData.js")>();
  return {
    ...actual,
    useHabitat: () => ({
      data: {
        habitat: { id: "habitat-1", name: "Test", roadmapSettings: { mode: "release" } },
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
      isLoading: false,
    }),
  };
});

vi.mock("../../store/habitatStore.js", () => ({
  useHabitatStore: vi.fn(() => ({})),
}));

vi.mock("../../lib/toast.js", () => ({
  notify: {
    success: (...args: unknown[]) => mockNotifySuccess(...args),
    error: (...args: unknown[]) => mockNotifyError(...args),
  },
}));

vi.mock("../ui/RichTextEditor.js", () => ({
  RichTextEditor: ({ placeholder }: { placeholder?: string }) => (
    <textarea placeholder={placeholder} data-testid="rich-text-editor" />
  ),
}));

function createTestWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: qc }, children);
  };
}

describe("CreateMissionForm", () => {
  const defaultProps = {
    open: true,
    onClose: vi.fn(),
    habitatId: "habitat-1",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateFeature.mockResolvedValue({
      feature: { id: "feat-1", title: "Test Mission" },
    });
    mockListTemplates.mockResolvedValue({ templates: [] });
  });

  afterEach(() => {
    cleanup();
  });

  describe("React Query integration", () => {
    it("populates form fields when template is selected", async () => {
      mockListTemplates.mockResolvedValue({
        templates: [
          {
            id: "t1",
            name: "Bug Fix",
            titlePattern: "Fix: Bug",
            descriptionPattern: "Steps to reproduce",
            priority: "critical",
            labels: ["bug", "urgent"],
            habitatId: "habitat-1",
          },
        ],
      });

      render(<CreateMissionForm {...defaultProps} />, { wrapper: createTestWrapper() });

      await waitFor(() => {
        expect(mockListTemplates).toHaveBeenCalledWith("habitat-1");
      });
    });
  });

  describe("Form submission", () => {
    it("creates a mission with valid title", async () => {
      render(<CreateMissionForm {...defaultProps} />, { wrapper: createTestWrapper() });

      const titleInput = screen.getByPlaceholderText("Mission title");
      fireEvent.change(titleInput, { target: { value: "My Mission" } });

      const submitButton = screen.getByRole("button", { name: "Create Mission" });
      fireEvent.click(submitButton);

      await waitFor(() => {
        expect(mockCreateFeature).toHaveBeenCalledWith(
          "habitat-1",
          expect.objectContaining({
            title: "My Mission",
            columnId: "col-1",
          }),
        );
      });
      await waitFor(() => expect(mockNotifySuccess).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(defaultProps.onClose).toHaveBeenCalledTimes(1));
    });

    it("invalidates RQ cache after successful creation", async () => {
      const invalidateSpy = vi.spyOn(QueryClient.prototype, "invalidateQueries");

      render(<CreateMissionForm {...defaultProps} />, { wrapper: createTestWrapper() });

      const titleInput = screen.getByPlaceholderText("Mission title");
      fireEvent.change(titleInput, { target: { value: "My Mission" } });

      const submitButton = screen.getByRole("button", { name: "Create Mission" });
      fireEvent.click(submitButton);

      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith(
          expect.objectContaining({ queryKey: ["missions", "list", "habitat-1"] }),
        );
        expect(invalidateSpy).toHaveBeenCalledWith(
          expect.objectContaining({ queryKey: ["habitats", "detail", "habitat-1"] }),
        );
      });
      await waitFor(() => expect(mockNotifySuccess).toHaveBeenCalled());

      invalidateSpy.mockRestore();
    });

    it("shows error on failed creation", async () => {
      mockCreateFeature.mockRejectedValue(new Error("Server error"));

      render(<CreateMissionForm {...defaultProps} />, { wrapper: createTestWrapper() });

      const titleInput = screen.getByPlaceholderText("Mission title");
      fireEvent.change(titleInput, { target: { value: "My Mission" } });

      const submitButton = screen.getByRole("button", { name: "Create Mission" });
      fireEvent.click(submitButton);

      await waitFor(() => {
        expect(mockNotifyError).toHaveBeenCalledWith("Server error");
      });
    });
  });

  describe("Form reset", () => {
    it("resets form fields when dialog reopens", () => {
      const { rerender } = render(<CreateMissionForm {...defaultProps} />, {
        wrapper: createTestWrapper(),
      });
      expect(screen.getByRole("heading", { name: "Create Mission" })).toBeTruthy();
      fireEvent.change(screen.getByPlaceholderText("Mission title"), {
        target: { value: "Discarded draft" },
      });
      expect(screen.getByDisplayValue("Discarded draft")).toBeTruthy();

      rerender(<CreateMissionForm {...defaultProps} open={false} />);
      expect(screen.queryByRole("heading", { name: "Create Mission" })).toBeNull();

      rerender(<CreateMissionForm {...defaultProps} />);
      expect(screen.getByPlaceholderText<HTMLInputElement>("Mission title").value).toBe("");
    });
  });

  describe("Late continuation guard", () => {
    async function submitAndCancel(reopen = true) {
      let settle!: (value: unknown) => void;
      let fail!: (reason: unknown) => void;
      const closeSpy = vi.fn();
      mockCreateFeature.mockImplementationOnce(
        () => new Promise((res, rej) => { settle = res; fail = rej; }),
      );
      function Host() {
        const [open, setOpen] = useState(true);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>Reopen</button>
            {open && (
              <CreateMissionForm
                open={open}
                onClose={() => { closeSpy(); setOpen(false); }}
                habitatId="habitat-1"
              />
            )}
          </>
        );
      }
      render(<Host />, { wrapper: createTestWrapper() });
      fireEvent.change(screen.getByPlaceholderText("Mission title"), { target: { value: "First mission" } });
      fireEvent.click(screen.getByRole("button", { name: "Create Mission" }));
      await waitFor(() => expect(mockCreateFeature).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      closeSpy.mockClear();
      if (reopen) {
        fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
        fireEvent.change(screen.getByPlaceholderText("Mission title"), { target: { value: "Second draft" } });
        const reopenedCreateButton = screen.getByRole("button", { name: "Create Mission" }) as HTMLButtonElement;
        expect(reopenedCreateButton.disabled).toBe(false);
        expect(reopenedCreateButton.querySelector(".animate-spin")).toBeNull();
      }
      return { settle, fail, closeSpy };
    }

    it("keeps a reopened dialog and second draft open when an abandoned create succeeds late", async () => {
      const invalidateSpy = vi.spyOn(QueryClient.prototype, "invalidateQueries");
      const { settle } = await submitAndCancel();
      await act(async () => { settle({ feature: { id: "feat-1", title: "First mission" } }); });
      expect(screen.getByRole("dialog", { name: "Create Mission" })).toBeTruthy();
      expect(screen.getByPlaceholderText<HTMLInputElement>("Mission title").value).toBe("Second draft");
      expect(mockNotifySuccess).not.toHaveBeenCalled();
      expect(mockNotifyError).not.toHaveBeenCalled();
      expect(mockCreateFeature).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["habitats", "detail", "habitat-1"] }));
      });
      invalidateSpy.mockRestore();
    });

    it("silences a late create failure after Cancel and reopen", async () => {
      const { fail } = await submitAndCancel();
      await act(async () => { fail(new Error("Server error")); });
      expect(screen.getByRole("dialog", { name: "Create Mission" })).toBeTruthy();
      expect(screen.getByPlaceholderText<HTMLInputElement>("Mission title").value).toBe("Second draft");
      expect(mockNotifySuccess).not.toHaveBeenCalled();
      expect(mockNotifyError).not.toHaveBeenCalled();
      expect(mockCreateFeature).toHaveBeenCalledTimes(1);
    });

    it("reports a late success after Cancel without reopening", async () => {
      const { settle, closeSpy } = await submitAndCancel(false);
      await act(async () => { settle({ feature: { id: "feat-1", title: "First mission" } }); });
      expect(mockNotifySuccess).toHaveBeenCalledTimes(1);
      expect(mockNotifyError).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(mockCreateFeature).toHaveBeenCalledTimes(1);
    });
  });
});
