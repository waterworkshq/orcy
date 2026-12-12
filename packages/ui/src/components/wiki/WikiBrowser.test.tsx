import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { WikiBrowser } from "./WikiBrowser.js";
import type { WikiPage } from "../../types/index.js";

const page = (overrides: Partial<WikiPage>): WikiPage => ({
  id: "p1",
  habitatId: "h1",
  title: "Published Ops",
  content: "Body",
  parentId: null,
  tags: ["ops"],
  status: "published",
  slug: "published-ops",
  currentVersionNumber: 1,
  createdBy: "author",
  lastUpdatedBy: "author",
  lastUpdatedAt: "2026-01-01T00:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...overrides,
});

const pages: WikiPage[] = [
  page({ id: "p1", title: "Published Ops", status: "published", tags: ["ops"], slug: "published-ops" }),
  page({ id: "p2", title: "Draft Ops", status: "draft", tags: ["ops"], slug: "draft-ops" }),
  page({ id: "p3", title: "Published Notes", status: "published", tags: ["notes"], slug: "published-notes" }),
  page({ id: "p4", title: "Draft Notes", status: "draft", tags: ["notes"], slug: "draft-notes" }),
];

const searchHits = [{ id: "s1", slug: "deploy-notes", title: "Deploy notes", excerpt: "how to deploy", rank: 1 }];

type Mode = "ok" | "fail";

interface StubState {
  list: Mode;
  search: Mode;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const unavailable = () => json({ error: "unavailable" }, 503);

function stubFetch(state: StubState) {
  const fetcher = vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
    const url = String(input);
    if (url.includes("/wiki/search")) {
      if (state.search === "fail") return unavailable();
      return json({ results: searchHits });
    }
    if (url.endsWith("/wiki/pages")) {
      if (state.list === "fail") return unavailable();
      return json({ pages });
    }
    return json({});
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

function mount(state: StubState) {
  const fetcher = stubFetch(state);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/habitats/h1/wiki"]}>
        <WikiBrowser habitatId="h1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, fetcher };
}

const baseState = (overrides: Partial<StubState> = {}): StubState => ({
  list: "ok",
  search: "ok",
  ...overrides,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function selects() {
  const [status, tag] = screen.getAllByRole("combobox") as HTMLSelectElement[];
  return { status, tag };
}

it("filters the tree by status and tag when no search is showing", async () => {
  mount(baseState());
  await screen.findByText("Published Ops");

  const { status, tag } = selects();
  fireEvent.change(status, { target: { value: "draft" } });
  await waitFor(() => expect(screen.queryByText("Published Ops")).toBeNull());
  expect(screen.getByText("Draft Ops")).toBeTruthy();
  expect(screen.getByText("Draft Notes")).toBeTruthy();

  fireEvent.change(tag, { target: { value: "ops" } });
  expect(screen.getByText("Draft Ops")).toBeTruthy();
  expect(screen.queryByText("Draft Notes")).toBeNull();
  expect(screen.queryByText("Published Notes")).toBeNull();
});

it("disables the tree filters during search, notes the published scope, and restores the tree filters after clearing", async () => {
  const { fetcher } = mount(baseState());
  await screen.findByText("Published Ops");

  const { status, tag } = selects();
  fireEvent.change(status, { target: { value: "draft" } });
  fireEvent.change(tag, { target: { value: "ops" } });
  expect(screen.getByText("Draft Ops")).toBeTruthy();
  expect(screen.queryByText("Published Ops")).toBeNull();

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });
  expect(await screen.findByText("Deploy notes")).toBeTruthy();

  // While searching, the tree filters do not apply: they must not look active.
  expect(status.disabled).toBe(true);
  expect(tag.disabled).toBe(true);
  expect(screen.getByText(/Search covers published pages/)).toBeTruthy();
  expect(status.value).toBe("draft");
  expect(tag.value).toBe("ops");

  // The search request carries text and paging only — no status or tag.
  const searchCalls = fetcher.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes("/wiki/search"));
  expect(searchCalls.length).toBeGreaterThan(0);
  for (const call of searchCalls) {
    const params = new URL(call, "http://localhost").searchParams;
    expect([...params.keys()].toSorted()).toEqual(["limit", "offset", "q"]);
    expect(params.get("q")).toBe("deploy");
  }

  // Clearing the search brings back the tree with the prior filters intact.
  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "" } });
  expect(await screen.findByText("Draft Ops")).toBeTruthy();
  expect(screen.queryByText("Published Ops")).toBeNull();
  expect(screen.queryByText("Published Notes")).toBeNull();
  expect(screen.queryByText("Draft Notes")).toBeNull();
  expect(status.disabled).toBe(false);
  expect(tag.disabled).toBe(false);
  expect(status.value).toBe("draft");
  expect(tag.value).toBe("ops");
  expect(screen.queryByText(/Search covers published pages/)).toBeNull();
});

it("clears the search with the clear button and restores the filtered tree", async () => {
  mount(baseState());
  await screen.findByText("Published Ops");

  const { status, tag } = selects();
  fireEvent.change(status, { target: { value: "draft" } });
  fireEvent.change(tag, { target: { value: "ops" } });
  const input = screen.getByPlaceholderText<HTMLInputElement>(/Search pages/i);
  fireEvent.change(input, { target: { value: "deploy" } });
  expect(await screen.findByText("Deploy notes")).toBeTruthy();
  expect(screen.queryByText("Draft Ops")).toBeNull();

  // The icon-only button is the only button in the search input wrapper.
  fireEvent.click(within(input.parentElement!).getByRole("button"));
  expect(input.value).toBe("");

  expect(await screen.findByText("Draft Ops")).toBeTruthy();
  expect(screen.queryByText("Deploy notes")).toBeNull();
  expect(screen.queryByText("Published Ops")).toBeNull();
  expect(screen.queryByText("Published Notes")).toBeNull();
  expect(screen.queryByText("Draft Notes")).toBeNull();
  expect(status.disabled).toBe(false);
  expect(tag.disabled).toBe(false);
  expect(status.value).toBe("draft");
  expect(tag.value).toBe("ops");
});

it("keeps the failed-search state while searching", async () => {
  mount(baseState({ search: "fail" }));
  await screen.findByText("Published Ops");

  fireEvent.change(screen.getByPlaceholderText(/Search pages/i), { target: { value: "deploy" } });

  expect((await screen.findByRole("alert")).textContent).toMatch(/failed to load search results/i);
  expect(screen.queryByText(/No pages matched the search/i)).toBeNull();
  const { status, tag } = selects();
  expect(status.disabled).toBe(true);
  expect(tag.disabled).toBe(true);
  expect(screen.getByText(/Search covers published pages/)).toBeTruthy();
});

it("keeps the failed-list state with the filters enabled and no search note", async () => {
  mount(baseState({ list: "fail" }));

  expect((await screen.findByRole("alert")).textContent).toMatch(/failed to load the page list/i);
  const { status, tag } = selects();
  expect(status.disabled).toBe(false);
  expect(tag.disabled).toBe(false);
  expect(screen.queryByText(/Search covers published pages/)).toBeNull();
});
