import { createRef } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RepositoryTab, type RepositoryTabHandle } from "./RepositoryTab.js";

const repository = { id: "r1", habitatId: "h1", provider: "github", providerBaseUrl: "https://github.com",
  externalId: null, repoSlug: "org/repo", displayName: "My Repo", localPath: "/srv/repo",
  verificationState: "unverified" as const, createdAt: "2024-01-01", updatedAt: "2024-01-01" };
const mockGet = vi.fn(async () => ({ repository }));
const mockUpdate = vi.fn(async (..._args: unknown[]) => ({ repository: { ...repository, displayName: null } }));
vi.mock("../../../api/index.js", () => ({ api: { codeEvidence: { getRepository: () => mockGet(), updateRepository: (...a: unknown[]) => mockUpdate(...a) } } }));
vi.mock("../../../lib/toast.js", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
describe("RepositoryTab clear", () => {
  beforeEach(() => vi.clearAllMocks()); afterEach(() => cleanup());
  it("sends null for a cleared Display Name", async () => {
    const ref = createRef<RepositoryTabHandle>();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><RepositoryTab ref={ref} habitatId="h1" onSavingChange={() => {}} /></QueryClientProvider>);
    const input = await screen.findByDisplayValue("My Repo");
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => { await ref.current!.save(); });
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    expect(mockUpdate.mock.calls[0][1]).toMatchObject({ displayName: null, providerBaseUrl: "https://github.com" });
    expect(JSON.parse(JSON.stringify(mockUpdate.mock.calls[0][1])).displayName).toBeNull();
  });
  it("omits nullable fields when saved before the repository loads", async () => {
    let release!: (value: { repository: typeof repository }) => void;
    mockGet.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const ref = createRef<RepositoryTabHandle>();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><RepositoryTab ref={ref} habitatId="h1" onSavingChange={() => {}} /></QueryClientProvider>);
    const saving = ref.current!.save();
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    const body = JSON.parse(JSON.stringify(mockUpdate.mock.calls[0][1]));
    expect(body).toEqual({});
    release({ repository }); await act(async () => { await saving; });
  });
});
