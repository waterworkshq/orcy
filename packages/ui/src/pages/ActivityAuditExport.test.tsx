import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { ActivityPage } from "./ActivityPage.js";
import { toast } from "sonner";

vi.mock("../hooks/useSSE.js", () => ({ useSSE: () => {} }));
vi.mock("../lib/useHabitatData.js", () => ({
  EVENTS_PAGE_SIZE: 50,
  useHabitatAnomalies: () => ({ data: { anomalies: [] } }),
  useHabitatEventsInfinite: () => ({ data: { pages: [{ events: [], total: 0 }] } }),
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Navigation() {
  const navigate = useNavigate();
  return <><button onClick={() => navigate("/habitats/hab-2/activity")}>Other Habitat</button>
    <button onClick={() => navigate("/habitats/hab-1/activity")}>Original Habitat</button></>;
}

it("opens the audit export from the Habitat Activity route with named controls", () => {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  const trigger = screen.getByRole("button", { name: "Export Audit Log" });
  trigger.focus();
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog", { name: "Export Audit Log" })).toBeTruthy();
  for (const name of ["Format", "From", "To", "Actions (comma-separated)", "Actor Type"]) {
    expect(screen.getByLabelText(name)).toBeTruthy();
  }
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog", { name: "Export Audit Log" })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it.each(["escape", "backdrop"])("completes a pending export after %s dismissal without duplicate requests", async (dismissal) => {
  let resolve!: (response: Response) => void;
  const fetchMock = vi.fn(() => new Promise<Response>((done) => { resolve = done; }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("URL", class extends URL { static createObjectURL = vi.fn(() => "blob:test"); static revokeObjectURL = vi.fn(); });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
  if (dismissal === "escape") fireEvent.keyDown(document, { key: "Escape" });
  else fireEvent.click(screen.getByRole("dialog").previousElementSibling!);
  expect(screen.queryByRole("dialog", { name: "Export Audit Log" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  expect((screen.getByRole("button", { name: "Exporting..." }) as HTMLButtonElement).disabled).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () => { resolve(new Response("id\n", { headers: { "X-Audit-Result-Truncated": "false", "X-Audit-Result-Partial": "false" } })); });
  expect(click).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog", { name: "Export Audit Log" })).toBeNull();
});

it("reports a failed export after the dialog is dismissed", async () => {
  let resolve!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { resolve = done; })));
  const error = vi.spyOn(toast, "error");
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
  fireEvent.keyDown(document, { key: "Escape" });
  await act(async () => { resolve(new Response(JSON.stringify({ error: "Access denied" }), { status: 403 })); });
  expect(error).toHaveBeenCalledWith("Access denied", expect.anything());
});

it.each(["success", "error"])("aborts a cancelled request and ignores its late %s during a retry", async (late) => {
  const resolvers: Array<(response: Response) => void> = [];
  const signals: AbortSignal[] = [];
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return new Promise<Response>((resolve) => { resolvers.push(resolve); });
  }));
  vi.stubGlobal("URL", class extends URL { static createObjectURL = vi.fn(() => "blob:test"); static revokeObjectURL = vi.fn(); });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const error = vi.spyOn(toast, "error");
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  fireEvent.change(screen.getByLabelText("Actions (comma-separated)"), { target: { value: "created" } });
  fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel export" }));
  expect(signals[0].aborted).toBe(true);
  expect((screen.getByRole("button", { name: /^Export$/ }) as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByLabelText("Actions (comma-separated)") as HTMLInputElement).value).toBe("created");
  fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
  await act(async () => { resolvers[0](late === "error"
    ? new Response(JSON.stringify({ error: "late error" }), { status: 403 })
    : new Response("old", { headers: { "X-Audit-Result-Truncated": "false", "X-Audit-Result-Partial": "false" } })); });
  expect(error).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
  expect((screen.getByRole("button", { name: "Exporting..." }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { resolvers[1](new Response("id\n", { headers: { "X-Audit-Result-Truncated": "false", "X-Audit-Result-Partial": "false" } })); });
  expect(click).toHaveBeenCalledTimes(1);
});

it("does not let a cancelled late success close a dialog opened after the retry finished", async () => {
  const replies: Array<(response: Response) => void> = [];
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { replies.push(resolve); })));
  vi.stubGlobal("URL", class extends URL { static createObjectURL = vi.fn(() => "blob:test"); static revokeObjectURL = vi.fn(); });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel export" }));
  fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
  const response = () => new Response("id\n", { headers: { "X-Audit-Result-Truncated": "false", "X-Audit-Result-Partial": "false" } });
  await act(async () => { replies[1](response()); });
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  await act(async () => { replies[0](response()); });
  expect(click).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog", { name: "Export Audit Log" })).toBeTruthy();
});

it("restores all defaults after closing an idle export dialog", () => {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  for (const [name, value] of [["Format", "jsonl"], ["From", "2026-01-01"], ["To", "2026-02-01"], ["Actions (comma-separated)", "created"], ["Actor Type", "human"]]) {
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  for (const [name, value] of [["Format", "csv"], ["From", ""], ["To", ""], ["Actions (comma-separated)", ""], ["Actor Type", ""]]) {
    expect((screen.getByLabelText(name) as HTMLInputElement).value).toBe(value);
  }
});

it("does not reopen an old dialog when navigating back to its Habitat", () => {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Navigation /><Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  fireEvent.click(screen.getByRole("button", { name: "Other Habitat", hidden: true }));
  fireEvent.click(screen.getByRole("button", { name: "Original Habitat" }));
  expect(screen.queryByRole("dialog", { name: "Export Audit Log" })).toBeNull();
});

it.each([false, true])("suppresses a retired Habitat export (failure=%s)", async (failure) => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => { resolve = done; });
  let signal!: AbortSignal;
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => { signal = init.signal!; return pending; }));
  const create = vi.fn();
  vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = vi.fn(); });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const success = vi.spyOn(toast, "success");
  const error = vi.spyOn(toast, "error");
  const warning = vi.spyOn(toast, "warning");
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/habitats/hab-1/activity"]}>
    <Navigation /><Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
  fireEvent.click(screen.getByRole("button", { name: "Other Habitat", hidden: true }));
  expect(signal.aborted).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Export Audit Log" }));
  await act(async () => { resolve(failure
    ? new Response(JSON.stringify({ error: "Old Habitat refusal" }), { status: 403 })
    : new Response("id\n", { headers: { "X-Audit-Result-Truncated": "false", "X-Audit-Result-Partial": "false" } })); });
  expect(create).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
  expect(warning).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "Export Audit Log" })).toBeTruthy();
});
