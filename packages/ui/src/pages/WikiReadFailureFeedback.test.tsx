import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { WikiPage } from "./WikiPage.js";

type Mode = "ok" | "fail" | "empty";

const page = {
  id: "p1",
  habitatId: "h1",
  title: "Runbook",
  content: "Existing body",
  parentId: null,
  tags: ["ops"],
  status: "published",
  slug: "runbook",
  currentVersionNumber: 3,
  createdBy: "author",
  lastUpdatedBy: "author",
  lastUpdatedAt: "2026-01-01T00:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  links: [],
};

const versions = [
  { id: "v2", versionNumber: 2, title: "Runbook", content: "Second body", editSummary: "Second pass", editedBy: "author", createdAt: "2026-01-02T00:00:00Z" },
  { id: "v1", versionNumber: 1, title: "Runbook", content: "First body", editSummary: "First pass", editedBy: "author", createdAt: "2026-01-01T00:00:00Z" },
];

const links = [{ id: "l1", targetType: "task", targetId: "t1", linkNote: null, dangling: false }];

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const unavailable = () => json({ error: "unavailable" }, 503);

interface StubState {
  list: Mode;
  search: Mode;
  versions: Mode;
  links: Mode;
  searchHits: Array<{ id: string; title: string; excerpt?: string }>;
}

function stubFetch(state: StubState) {
  const fetcher = vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
    const url = String(input);
    if (url.includes("/wiki/search")) {
      if (state.search === "fail") return unavailable();
      if (state.search === "empty") return json({ results: [] });
      return json({ results: state.searchHits });
    }
    if (url.endsWith("/links")) {
      if (state.links === "fail") return unavailable();
      if (state.links === "empty") return json({ links: [] });
      return json({ links });
    }
    if (url.endsWith("/versions")) {
      if (state.versions === "fail") return unavailable();
      if (state.versions === "empty") return json({ versions: [] });
      return json({ versions });
    }
    if (url.endsWith("/wiki/pages/p1")) return json({ page });
    if (url.endsWith("/wiki/pages")) {
      if (state.list === "fail") return unavailable();
      if (state.list === "empty") return json({ pages: [] });
      return json({ pages: [page] });
    }
    if (url.endsWith("/api/habitats/h1")) return json({ habitat: { name: "Habitat" } });
    return json({ cadence: { enabled: false }, context: {} });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

function mount(state: StubState, entry: string) {
  const fetcher = stubFetch(state);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/habitats/:habitatId/wiki" element={<WikiPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, fetcher };
}

const baseState = (overrides: Partial<StubState> = {}): StubState => ({
  list: "ok",
  search: "ok",
  versions: "ok",
  links: "ok",
  searchHits: [{ id: "p9", title: "Deploy notes", excerpt: "how to deploy" }],
  ...overrides,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------- page list

it("surfaces a failed page-list read and lists the pages after a successful retry", async () => {
  const state = baseState({ list: "fail" });
  mount(state, "/habitats/h1/wiki");

  expect((await screen.findByRole("alert")).textContent).toMatch(/failed to load the page list/i);
  expect(screen.queryByText(/No wiki pages yet/i)).toBeNull();

  state.list = "ok";
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));

  expect(await screen.findByText("Runbook")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("keeps the genuine empty page-list message when the read succeeds with no pages", async () => {
  mount(baseState({ list: "empty" }), "/habitats/h1/wiki");

  expect(await screen.findByText(/No wiki pages yet/i)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps cached pages visible and flags a failed page-list refresh", async () => {
  const state = baseState();
  const { client } = mount(state, "/habitats/h1/wiki");
  expect(await screen.findByText("Runbook")).toBeTruthy();

  state.list = "fail";
  await client.invalidateQueries({ queryKey: ["wiki", "pages", "h1"], exact: true });

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/failed to refresh/i));
  expect(screen.getByText("Runbook")).toBeTruthy();
});

// ------------------------------------------------------------------- search

it("surfaces a failed search and shows the hits after a successful retry", async () => {
  const state = baseState({ search: "fail" });
  mount(state, "/habitats/h1/wiki");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });

  expect((await screen.findByRole("alert")).textContent).toMatch(/failed to load search results/i);
  expect(screen.queryByText(/No pages matched the search/i)).toBeNull();

  state.search = "ok";
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));

  expect(await screen.findByText("Deploy notes")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("keeps the genuine empty-search message when the search succeeds with no hits", async () => {
  mount(baseState({ search: "empty" }), "/habitats/h1/wiki");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });

  expect(await screen.findByText(/No pages matched the search/i)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps cached search hits visible and flags a failed search refresh", async () => {
  const state = baseState();
  const { client } = mount(state, "/habitats/h1/wiki");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });
  expect(await screen.findByText("Deploy notes")).toBeTruthy();

  state.search = "fail";
  await client.invalidateQueries({ queryKey: ["wiki", "search", "h1", "deploy"], exact: true });

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/failed to refresh/i));
  expect(screen.getByText("Deploy notes")).toBeTruthy();
});

it("keeps a cached empty search result, flags the failed refresh, and recovers on retry", async () => {
  const state = baseState({ search: "empty" });
  const { client } = mount(state, "/habitats/h1/wiki");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });
  expect(await screen.findByText(/No pages matched the search/i)).toBeTruthy();

  // A failed refresh must not restate a successful empty read as a cold failure.
  state.search = "fail";
  await client.invalidateQueries({ queryKey: ["wiki", "search", "h1", "deploy"], exact: true });

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/failed to refresh/i));
  expect(screen.getByText(/No pages matched the search/i)).toBeTruthy();

  // The receipt retries the same search key and clears once the read recovers.
  state.search = "ok";
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));

  expect(await screen.findByText("Deploy notes")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(screen.queryByText(/No pages matched the search/i)).toBeNull();
});

// ----------------------------------------------------------- version history

it("surfaces a failed version-history read and lists versions after a successful retry", async () => {
  const state = baseState({ versions: "fail" });
  mount(state, "/habitats/h1/wiki?page=p1");

  await screen.findByText("Runbook");
  fireEvent.click(screen.getByRole("button", { name: /version history/i }));

  expect((await screen.findByRole("alert")).textContent).toMatch(/failed to load version history/i);
  expect(screen.queryByText(/No version history/i)).toBeNull();

  state.versions = "ok";
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));

  expect(await screen.findByText("v2")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("keeps the genuine empty version-history message when the read succeeds with no versions", async () => {
  mount(baseState({ versions: "empty" }), "/habitats/h1/wiki?page=p1");

  await screen.findByText("Runbook");
  fireEvent.click(screen.getByRole("button", { name: /version history/i }));

  expect(await screen.findByText(/No version history/i)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps cached versions visible and flags a failed version-history refresh", async () => {
  const state = baseState();
  const { client } = mount(state, "/habitats/h1/wiki?page=p1");

  await screen.findByText("Runbook");
  fireEvent.click(screen.getByRole("button", { name: /version history/i }));
  expect(await screen.findByText("v2")).toBeTruthy();

  state.versions = "fail";
  await client.invalidateQueries({ queryKey: ["wiki", "versions", "h1", "p1"], exact: true });

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/failed to refresh/i));
  expect(screen.getByText("v2")).toBeTruthy();
});

// --------------------------------------------------------------- citations

it("surfaces a failed citation read and lists citations after a successful retry", async () => {
  const state = baseState({ links: "fail" });
  mount(state, "/habitats/h1/wiki?page=p1&edit=true");

  await screen.findByPlaceholderText("Page title…");

  expect((await screen.findByRole("alert")).textContent).toMatch(/failed to load citations/i);
  expect(screen.queryByText(/No citations yet/i)).toBeNull();

  state.links = "ok";
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));

  expect(await screen.findByText("t1")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("keeps the genuine empty-citation message when the read succeeds with no citations", async () => {
  mount(baseState({ links: "empty" }), "/habitats/h1/wiki?page=p1&edit=true");

  await screen.findByPlaceholderText("Page title…");

  expect(await screen.findByText(/No citations yet/i)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps cached citations visible and flags a failed citation refresh", async () => {
  const state = baseState();
  const { client } = mount(state, "/habitats/h1/wiki?page=p1&edit=true");

  await screen.findByPlaceholderText("Page title…");
  expect(await screen.findByText("t1")).toBeTruthy();

  state.links = "fail";
  await client.invalidateQueries({ queryKey: ["wiki", "page", "h1", "p1", "links"], exact: true });

  await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/failed to refresh/i));
  expect(screen.getByText("t1")).toBeTruthy();
});

// ------------------------------------------- inactive query identity isolation

it("does not let a failed page-list read take over an active search", async () => {
  const state = baseState({ list: "fail", search: "ok" });
  mount(state, "/habitats/h1/wiki");

  await screen.findByRole("alert");
  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });

  expect(await screen.findByText("Deploy notes")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("does not let a failed search take over the page-list identity after the search clears", async () => {
  const state = baseState({ search: "fail" });
  mount(state, "/habitats/h1/wiki");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });
  await screen.findByRole("alert");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "" } });

  expect(await screen.findByText("Runbook")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

// ------------------------------------------- policy + write preservation

it("keeps the search request scoped to text and paging, and the read paths write nothing", async () => {
  const { fetcher } = mount(baseState(), "/habitats/h1/wiki");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });
  expect(await screen.findByText("Deploy notes")).toBeTruthy();

  // The published-only search scope is decided by the backend; the client sends
  // text and paging only, and the tree filters never narrow the search request.
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "draft" } });

  const searchCalls = fetcher.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes("/wiki/search"));
  expect(searchCalls).toHaveLength(1);
  expect([...new URL(searchCalls[0], "http://localhost").searchParams.keys()].toSorted()).toEqual([
    "limit",
    "offset",
    "q",
  ]);
  expect(screen.getByText("Deploy notes")).toBeTruthy();

  const writes = fetcher.mock.calls.filter(([, options]) => {
    const method = (options as RequestInit | undefined)?.method;
    return method !== undefined && method !== "GET";
  });
  expect(writes).toHaveLength(0);
});
