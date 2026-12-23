import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { MissionCommunicationBoard } from "./MissionCommunicationBoard.js";
import type { MissionComment, Pulse } from "../../types/index.js";

const listByMission = vi.fn();
const postPulse = vi.fn();
const listComments = vi.fn();
const createComment = vi.fn();
const me = vi.fn();
const notifyError = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    auth: { me: (...args: unknown[]) => me(...args) },
    pulse: {
      listByMission: (...args: unknown[]) => listByMission(...args),
      post: (...args: unknown[]) => postPulse(...args),
    },
    missionComments: {
      list: (...args: unknown[]) => listComments(...args),
      create: (...args: unknown[]) => createComment(...args),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

vi.mock("../../lib/toast.js", () => ({
  notify: {
    success: vi.fn(), warning: vi.fn(), info: vi.fn(), promise: vi.fn(),
    error: (...args: unknown[]) => notifyError(...args),
  },
}));

vi.mock("./PulseSignalCard.js", () => ({
  PulseSignalCard: ({ pulse }: { pulse: Pulse }) => <div>{pulse.subject}</div>,
}));

vi.mock("./PulseReplyThread.js", () => ({
  PulseReplyThread: () => null,
}));

function pulse(partial: Pick<Pulse, "id" | "createdAt" | "subject">): Pulse {
  return {
    missionId: "m1",
    habitatId: "h1",
    scope: "mission",
    fromType: "human",
    fromId: "u1",
    toType: null,
    toId: null,
    signalType: "finding",
    body: "body",
    taskId: null,
    replyToId: null,
    linkedTaskId: null,
    metadata: {},
    pinned: 0,
    isAuto: false,
    ...partial,
  };
}

function comment(partial: Pick<MissionComment, "id" | "createdAt" | "content">): MissionComment {
  return {
    missionId: "m1",
    authorType: "human",
    authorId: "u1",
    parentId: null,
    updatedAt: partial.createdAt,
    ...partial,
  };
}

function renderBoard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MissionCommunicationBoard missionId="m1" />
    </QueryClientProvider>,
  );
}

describe("MissionCommunicationBoard", () => {
  beforeEach(() => {
    me.mockResolvedValue({ user: { id: "u1", username: "ada", role: "editor" } });
    listByMission.mockResolvedValue({
      items: [pulse({ id: "p1", createdAt: "2026-08-13T12:00:00.000Z", subject: "retry failed" })],
      total: 1,
    });
    listComments.mockResolvedValue({
      comments: [
        comment({ id: "c1", createdAt: "2026-08-13T11:00:00.000Z", content: "ship the fix" }),
      ],
      total: 1,
    });
    createComment.mockResolvedValue({
      comment: comment({ id: "c2", createdAt: "2026-08-13T13:00:00.000Z", content: "new note" }),
    });
    postPulse.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("hides auto Pulse by default and interleaves comments", async () => {
    renderBoard();
    await waitFor(() => {
      expect(listByMission).toHaveBeenCalledWith(
        "m1",
        expect.objectContaining({ isAuto: "false" }),
      );
    });
    expect(await screen.findByText("retry failed")).toBeInTheDocument();
    expect(screen.getByText("ship the fix")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /communication/i })).toBeInTheDocument();
    expect(screen.getByText(/advisory feedback/i)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/comment/i)).toBeInTheDocument();
    expect(screen.getByText("Post Signal")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit comment" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete comment" })).toBeInTheDocument();
  });

  it("posts a comment from All and keeps Pulse-only mode without a comment composer", async () => {
    renderBoard();
    const box = await screen.findByPlaceholderText(/comment/i);
    fireEvent.change(box, { target: { value: "new note" } });
    fireEvent.click(screen.getByRole("button", { name: /post comment/i }));
    await waitFor(() => {
      expect(createComment).toHaveBeenCalledWith("m1", { content: "new note" });
    });

    fireEvent.click(screen.getByRole("button", { name: /^pulse$/i }));
    expect(screen.getByText("retry failed")).toBeInTheDocument();
    expect(screen.queryByText("ship the fix")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/comment/i)).not.toBeInTheDocument();
    expect(screen.getByText("Post Signal")).toBeInTheDocument();
  });

  it("shows empty copy when both lists are empty", async () => {
    listByMission.mockResolvedValue({ items: [], total: 0 });
    listComments.mockResolvedValue({ comments: [], total: 0 });
    renderBoard();
    expect(await screen.findByText("No Pulse signals or comments yet")).toBeInTheDocument();
  });

  it("offers load more when another Pulse page exists", async () => {
    listByMission.mockResolvedValue({
      items: Array.from({ length: 20 }, (_, i) =>
        pulse({
          id: `p${i}`,
          createdAt: "2026-08-13T12:00:00.000Z",
          subject: i === 0 ? "retry failed" : `signal ${i}`,
        }),
      ),
      total: 21,
    });
    renderBoard();
    expect(await screen.findByRole("button", { name: /load more/i })).toBeInTheDocument();
  });

  it("offers load more when another Comments page exists", async () => {
    listComments.mockResolvedValue({
      comments: Array.from({ length: 50 }, (_, i) =>
        comment({
          id: `c${i}`,
          createdAt: "2026-08-13T11:00:00.000Z",
          content: `comment ${i}`,
        }),
      ),
      total: 51,
    });
    renderBoard();
    const loadMoreBtn = await screen.findByRole("button", { name: /load more/i });
    expect(loadMoreBtn).toBeInTheDocument();

    fireEvent.click(loadMoreBtn);
    await waitFor(() => {
      expect(listComments).toHaveBeenCalledWith("m1", { limit: 50, offset: 50 });
    });
  });

  it("renders error message and retry button when query fails, and retries on click", async () => {
    listByMission.mockRejectedValue(new Error("Network connection lost"));
    renderBoard();

    expect(await screen.findByText("Network connection lost")).toBeInTheDocument();
    expect(screen.queryByText("No Pulse signals or comments yet")).not.toBeInTheDocument();

    const retryBtn = screen.getByRole("button", { name: /retry/i });
    expect(retryBtn).toBeInTheDocument();

    listByMission.mockResolvedValue({
      items: [pulse({ id: "p1", createdAt: "2026-08-13T12:00:00.000Z", subject: "retry succeeded" })],
      total: 1,
    });

    fireEvent.click(retryBtn);
    expect(await screen.findByText("retry succeeded")).toBeInTheDocument();
  });

  describe("Pulse composer session attribution", () => {
    function deferred<T>() {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    const EARLIER_TOAST = "An earlier Mission signal failed to post.";
    const EARLIER_NOTICE = "Posting an earlier signal...";
    const subjectInput = () => screen.getByPlaceholderText("Signal subject...");
    const submitButton = () => screen.getByRole("button", { name: "Post Finding" });
    const openComposer = () => fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    const closeComposer = () => fireEvent.keyDown(document, { key: "Escape" });
    const reopenWithDraft = (draft: string) => {
      openComposer();
      fireEvent.change(subjectInput(), { target: { value: draft } });
    };

    async function submitWhilePending(subject: string) {
      await screen.findByText("retry failed");
      openComposer();
      fireEvent.change(subjectInput(), { target: { value: subject } });
      fireEvent.click(submitButton());
      await screen.findByText("Posting...");
      expect(screen.queryByText(EARLIER_NOTICE)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
      expect(postPulse).toHaveBeenLastCalledWith("m1", { signalType: "finding", subject, body: undefined });
    }

    async function startEarlierPost() {
      const view = renderBoard();
      const earlier = deferred<unknown>();
      postPulse.mockReturnValue(earlier.promise);
      await submitWhilePending("Old subject");
      return { ...view, earlier };
    }

    it.each([
      ["without reopening", false],
      ["after reopening with a new draft", true],
    ])("toasts once and shows no inline error when an earlier post fails after the composer closes %s", async (_, reopen) => {
      const { earlier } = await startEarlierPost();
      closeComposer();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      const commentBox = screen.getByPlaceholderText(/comment/i);
      fireEvent.change(commentBox, { target: { value: "unrelated note" } });
      if (reopen) reopenWithDraft("New draft");
      earlier.reject(new Error("boom from earlier post"));
      await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
      if (!reopen) {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        reopenWithDraft("Later draft");
      }
      expect(notifyError.mock.calls).toEqual([[EARLIER_TOAST]]);
      expect(screen.queryByText("boom from earlier post")).not.toBeInTheDocument();
      expect(screen.queryByText(EARLIER_NOTICE)).not.toBeInTheDocument();
      expect(subjectInput()).toHaveValue(reopen ? "New draft" : "Later draft");
      expect(submitButton()).toBeEnabled();
      expect(commentBox).toHaveValue("unrelated note");
      expect(screen.getByText("retry failed")).toBeInTheDocument();
    });

    it.each([
      ["without reopening", false],
      ["after reopening with a new draft", true],
    ])("refreshes the Pulse list and raises no toast when an earlier post succeeds after the composer closes %s", async (_, reopen) => {
      const { earlier } = await startEarlierPost();
      closeComposer();
      if (reopen) reopenWithDraft("New draft");
      earlier.resolve({});
      await waitFor(() => expect(listByMission).toHaveBeenCalledTimes(2));
      expect(notifyError).not.toHaveBeenCalled();
      expect(screen.getByText("retry failed")).toBeInTheDocument();
      if (!reopen) {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        return;
      }
      expect(subjectInput()).toHaveValue("New draft");
      expect(screen.queryByText(EARLIER_NOTICE)).not.toBeInTheDocument();
      expect(submitButton()).toBeEnabled();
    });

    it("tells a reopened composer that an earlier signal is still posting without presenting it as its own, and sends no second request", async () => {
      await startEarlierPost();
      fireEvent.change(subjectInput(), { target: { value: "" } });
      closeComposer();
      openComposer();
      expect(screen.queryByText("Posting...")).not.toBeInTheDocument();
      expect(screen.getByText(EARLIER_NOTICE)).toBeInTheDocument();
      expect(subjectInput()).toHaveValue("");
      fireEvent.change(subjectInput(), { target: { value: "New draft" } });
      expect(submitButton()).toBeDisabled();
      fireEvent.click(submitButton());
      expect(postPulse).toHaveBeenCalledTimes(1);
      expect(subjectInput()).toHaveValue("New draft");
    });

    it.each([
      ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }))],
      ["Escape", closeComposer],
    ])("closes a reopened composer by %s while an earlier request is pending, without sending a second request", async (_, dismiss) => {
      await startEarlierPost();
      closeComposer();
      reopenWithDraft("New draft");
      expect(subjectInput()).toHaveValue("New draft");
      dismiss();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(postPulse).toHaveBeenCalledTimes(1);
    });

    it("keeps its own failed post inline with the draft and no toast, then closes on a successful second post", async () => {
      renderBoard();
      const first = deferred<unknown>();
      postPulse.mockReturnValueOnce(first.promise);
      await submitWhilePending("Keep me");
      first.reject(new Error("could not post"));
      expect(await screen.findByText("could not post")).toBeInTheDocument();
      expect(subjectInput()).toHaveValue("Keep me");
      expect(submitButton()).toBeEnabled();
      fireEvent.click(submitButton());
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(listByMission).toHaveBeenCalledTimes(2));
      expect(notifyError).not.toHaveBeenCalled();
    });

    it("starts the next session with the default signal, an empty draft and no error from the closed session", async () => {
      renderBoard();
      postPulse.mockRejectedValueOnce(new Error("stale failure"));
      openComposer();
      fireEvent.click(within(screen.getByRole("dialog", { name: "Post Signal" })).getByRole("button", { name: "Blocker" }));
      fireEvent.change(subjectInput(), { target: { value: "Sent and failed" } });
      fireEvent.click(screen.getByRole("button", { name: "Post Blocker" }));
      expect(await screen.findByText("stale failure")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      openComposer();
      expect(screen.queryByText("stale failure")).not.toBeInTheDocument();
      expect(subjectInput()).toHaveValue("");
      expect(submitButton()).toBeDisabled();
    });

    it.each([
      [false, 2],
      [true, 1],
    ])("attributes each of two sequential failures to its own request (second composer left open: %s)", async (secondOpen, toasts) => {
      renderBoard();
      const first = deferred<unknown>();
      postPulse.mockReturnValueOnce(first.promise);
      await submitWhilePending("First");
      closeComposer();
      first.reject(new Error("first failed"));
      await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
      const second = deferred<unknown>();
      postPulse.mockReturnValueOnce(second.promise);
      await submitWhilePending("Second");
      if (!secondOpen) closeComposer();
      second.reject(new Error("second failed"));
      if (secondOpen) {
        expect(await screen.findByText("second failed")).toBeInTheDocument();
        expect(subjectInput()).toHaveValue("Second");
      }
      await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(toasts));
      expect(notifyError.mock.calls).toEqual(Array.from({ length: toasts }, () => [EARLIER_TOAST]));
      expect(screen.queryByText("first failed")).not.toBeInTheDocument();
    });

    it.each([
      ["closed", false],
      ["open", true],
    ])("toasts once and does not crash when a post fails after the board unmounts with its composer %s", async (_, composerOpen) => {
      const { earlier, unmount } = await startEarlierPost();
      if (!composerOpen) closeComposer();
      unmount();
      earlier.reject(new Error("boom after unmount"));
      await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
      expect(notifyError.mock.calls).toEqual([[EARLIER_TOAST]]);
    });
  });
});

