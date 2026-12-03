import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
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
  pageParentId: string | null;
  failedReads: Set<string>;
  emptyVersionDetail: boolean;
  search: Mode;
  versions: Mode;
  links: Mode;
  searchHits: Array<{ id: string; title: string; excerpt?: string }>;
}

function stubFetch(state: StubState) {
  const fetcher = vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
    const url = String(input);
    const wikiRead = url.match(/\/habitats\/([^/]+)\/wiki(.*)$/);
    const [, habitatId, path] = wikiRead ?? [];
    const identity = `${habitatId}${path}`;
    if (wikiRead && state.failedReads.has(identity)) return unavailable();
    const versionDetail = path?.match(/^\/pages\/[^/]+\/versions\/(\d+)$/);
    if (versionDetail) {
      const version = versions.find((v) => v.versionNumber === Number(versionDetail[1]));
      if (!version) return json({ error: "missing version" }, 404);
      return json({ version: { ...version, content: state.emptyVersionDetail ? "" : `Detail ${identity}` } });
    }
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
    const pageDetail = path?.match(/^\/pages\/(p[12])$/);
    if (pageDetail) {
      const [, id] = pageDetail;
      return json({ page: { ...page, id, habitatId, parentId: state.pageParentId, title: id === "p1" && habitatId === "h1" ? page.title : `Runbook ${habitatId}/${id}` } });
    }
    if (url.endsWith("/wiki/pages")) {
      if (state.list === "fail") return unavailable();
      if (state.list === "empty") return json({ pages: [] });
      return json({ pages: [page, { ...page, id: "p2", title: "Parent runbook" }] });
    }
    if (/\/api\/habitats\/h[12]$/.test(url)) return json({ habitat: { name: "Habitat" } });
    return json({ cadence: { enabled: false }, context: {} });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

function mount(state: StubState, entry: string) {
  const fetcher = stubFetch(state);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let navigate: ReturnType<typeof useNavigate>;
  function MountedWiki() {
    navigate = useNavigate();
    return <WikiPage />;
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/habitats/:habitatId/wiki" element={<MountedWiki />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, fetcher, navigate: (path: string) => navigate(path) };
}

const baseState = (overrides: Partial<StubState> = {}): StubState => ({
  list: "ok",
  pageParentId: null,
  failedReads: new Set(),
  emptyVersionDetail: false,
  search: "ok",
  versions: "ok",
  links: "ok",
  searchHits: [{ id: "p9", title: "Deploy notes", excerpt: "how to deploy" }],
  ...overrides,
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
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

it("retries a cold page-viewer failure in place and preserves Back to browser", async () => {
  const read = "h1/pages/p1";
  const state = baseState({ failedReads: new Set([read]) });
  mount(state, "/habitats/h1/wiki?page=p1");

  expect(await screen.findByRole("button", { name: "Back to browser" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  state.failedReads.delete(read);
  fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Retry" }));

  expect(await screen.findByText("Existing body")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
});

it("shows connection guidance for a paused page read and resumes when online", async () => {
  onlineManager.setOnline(false);
  const { fetcher } = mount(baseState(), "/habitats/h1/wiki?page=p1");

  expect((await screen.findByRole("status")).textContent).toMatch(/waiting for a connection/i);
  expect(screen.getByRole("button", { name: "Back to browser" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/wiki/pages/p1"))).toBe(false);

  act(() => onlineManager.setOnline(true));
  expect(await screen.findByText("Existing body")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

it("keeps the page and open history on a failed refresh and scopes retry to the new page", async () => {
  const state = baseState();
  const { client, fetcher, navigate } = mount(state, "/habitats/h1/wiki?page=p1");
  await screen.findByText("Runbook");
  fireEvent.click(screen.getByRole("button", { name: /version history/i }));
  await screen.findByText("v2");

  state.failedReads.add("h1/pages/p1");
  await client.invalidateQueries({ queryKey: ["wiki", "page", "h1", "p1"], exact: true });
  expect(await screen.findByText(/failed to refresh this wiki page/i)).toBeTruthy();
  expect(screen.getByText("Existing body")).toBeTruthy();
  expect(screen.getByText("v2")).toBeTruthy();

  const next = "h2/pages/p2";
  state.failedReads.add(next);
  act(() => navigate("/habitats/h2/wiki?page=p2"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/failed to load this wiki page/i);
  expect(screen.queryByText("Existing body")).toBeNull();
  state.failedReads.delete(next);
  fetcher.mockClear();
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Runbook h2/p2")).toBeTruthy();
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/wiki/pages/p2"))).toHaveLength(1);
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/wiki/pages/p1"))).toBe(false);
});

it("recovers a cold parent-list failure to an empty success without losing the create draft", async () => {
  const state = baseState({ list: "fail" });
  const { fetcher } = mount(state, "/habitats/h1/wiki?page=new");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/failed to load parent page options/i);
  const title = screen.getByPlaceholderText("Page title…") as HTMLInputElement;
  fireEvent.change(title, { target: { value: "Draft title" } });
  fireEvent.change(screen.getByPlaceholderText(/Write page content/), { target: { value: "Draft body" } });
  const create = screen.getByRole<HTMLButtonElement>("button", { name: "Create page" });
  expect(create.disabled).toBe(false);

  state.list = "empty";
  fetcher.mockClear();
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["/api/habitats/h1/wiki/pages"]);
  const parent = screen.getByRole<HTMLSelectElement>("combobox", { name: "Parent page" });
  expect(parent.options).toHaveLength(1);
  expect(title.value).toBe("Draft title");
  expect(create.disabled).toBe(false);
});

it("shows the current parent while options are unavailable and restores its name on retry", async () => {
  const state = baseState({ list: "fail", pageParentId: "p2" });
  mount(state, "/habitats/h1/wiki?page=p1&edit=true");

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/failed to load parent page options/i);
  const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Parent page" });
  expect(select.value).toBe("p2");
  expect(select.selectedOptions[0].textContent).toBe("Current parent (name unavailable)");

  state.list = "ok";
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  await screen.findByRole("option", { name: "Parent runbook" });
  expect(select.value).toBe("p2");
  expect(select.selectedOptions[0].textContent).toBe("Parent runbook");
  expect(screen.queryByRole("option", { name: /name unavailable/i })).toBeNull();
});

it("retains a selected cached parent and the edit draft through a failed list refresh", async () => {
  const state = baseState();
  const { client, navigate } = mount(state, "/habitats/h1/wiki?page=p1&edit=true");
  const title = await screen.findByPlaceholderText<HTMLInputElement>("Page title…");
  await screen.findByRole("option", { name: "Parent runbook" });
  const parent = screen.getByRole<HTMLSelectElement>("combobox", { name: "Parent page" });
  fireEvent.change(parent, { target: { value: "p2" } });
  fireEvent.change(title, { target: { value: "Draft edit" } });

  state.failedReads.add("h1/pages");
  await client.invalidateQueries({ queryKey: ["wiki", "pages", "h1"], exact: true });
  expect(await screen.findByText(/failed to refresh parent page options/i)).toBeTruthy();
  expect(parent.value).toBe("p2");
  expect(title.value).toBe("Draft edit");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save metadata" }).disabled).toBe(false);

  act(() => navigate("/habitats/h2/wiki?page=p1&edit=true"));
  expect(await screen.findByDisplayValue("Runbook h2/p1")).toBeTruthy();
  expect(await screen.findByRole("option", { name: "Parent runbook" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("discloses a cold expanded-version failure and retries while keeping list content and restore available", async () => {
  const read = "h1/pages/p1/versions/2";
  const state = baseState({ failedReads: new Set([read]) });
  const { fetcher } = mount(state, "/habitats/h1/wiki?page=p1");
  fireEvent.click(await screen.findByRole("button", { name: /version history/i }));
  fireEvent.click(await screen.findByRole("button", { name: /v2\s*Second pass/i }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/failed to load version v2/i);
  expect(screen.getByText("Second body")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /restore/i }).disabled).toBe(false);

  state.failedReads.delete(read);
  fetcher.mockClear();
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(`Detail ${read}`)).toBeTruthy();
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["/api/habitats/h1/wiki/pages/p1/versions/2"]);
});

it.each([false, true])("retains cached version detail on a failed refresh (empty body: %s) and isolates the expanded version", async (emptyVersionDetail) => {
  const read = "h1/pages/p1/versions/2";
  const state = baseState({ emptyVersionDetail });
  const { client, fetcher } = mount(state, "/habitats/h1/wiki?page=p1");
  fireEvent.click(await screen.findByRole("button", { name: /version history/i }));
  fireEvent.click(await screen.findByRole("button", { name: /v2\s*Second pass/i }));

  const key = ["wiki", "versions", "h1", "p1", "view", 2];
  await waitFor(() => expect(client.getQueryState(key)?.status).toBe("success"));
  expect(screen.queryByRole("alert")).toBeNull();
  state.failedReads.add(read);
  await client.invalidateQueries({ queryKey: key, exact: true });
  expect(await screen.findByText(/failed to refresh version v2/i)).toBeTruthy();
  expect(screen.queryByText("Second body")).toBeNull();
  if (!emptyVersionDetail) expect(screen.getByText(`Detail ${read}`)).toBeTruthy();

  state.emptyVersionDetail = false;
  fetcher.mockClear();
  fireEvent.click(screen.getByRole("button", { name: /v1\s*First pass/i }));
  expect(await screen.findByText("Detail h1/pages/p1/versions/1")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["/api/habitats/h1/wiki/pages/p1/versions/1"]);
});
