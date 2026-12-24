// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import App from "../App.js";
import { api } from "../api/index.js";
import { ApiError, request } from "../api/transport.js";
import { AuthPage } from "../components/auth/AuthPage.js";
import { SessionStateProvider, useAccountSession } from "./sessionState.js";
import { useHabitatStore } from "../store/habitatStore.js";
import { useModalStore } from "../store/modalStore.js";

/**
 * Criterion → witness in this file (cross-file and documentation rows live in the PR body):
 * #786 first 401 TOKEN_EXPIRED retires the session and shows /login, no prompt → "automatically retires session and navigates to /login on %s without a prompt"
 * #786 retirement clears the token, cancels the old query client, resets stores, closes the modal → "automatically retires session and navigates to /login on %s without a prompt"
 * #786 unsent input is discarded and not restored after sign-in → "discards unsent input on the protected page and does not restore it after re-sign-in"
 * #786 natural expiry and revocation take the same recovery → "automatically retires session and navigates to /login on %s without a prompt"
 * #786 a 401 with another code, or a non-401, does not retire the session → "does not retire session on non-qualifying 401 or non-401 responses"
 * #818 a 401 UNAUTHORIZED/INVALID_TOKEN leaves token, session and page in place (manual Logout recovers) → "does not retire session on 401 with code %s"
 * #786 a qualifying response sent under an earlier session does not retire a newer session → "ignores a stale 401 TOKEN_EXPIRED response that arrives after a newer sign-in"
 * #786 a missing token still redirects directly to /login → "redirects directly to /login when token is missing"
 */

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type FetchHandler = (init?: RequestInit) => Response | Promise<Response>;

/** Answers the app's own URLs; per-URL overrides win. */
const APP_FETCH_DEFAULTS: Record<string, FetchHandler> = {
  "/api/auth/setup-status": () => jsonResponse({ needsSetup: false }),
  "/api/habitats": () => jsonResponse({ habitats: [] }),
  "/api/users/me/teams": () => jsonResponse({ teams: [] }),
  "/api/auth/me": () =>
    jsonResponse({ user: { id: "u1", username: "alice", role: "admin" } }),
  "/api/agents": () => jsonResponse({ agents: [] }),
};

function stubAppFetch(overrides: Record<string, FetchHandler> = {}) {
  const handlers: Record<string, FetchHandler> = { ...APP_FETCH_DEFAULTS, ...overrides };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const handler = handlers[String(input)];
      return handler ? handler(init) : jsonResponse({});
    }),
  );
}

describe("Expired and revoked session recovery (#786)", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("orcy_onboarding_completed", "true");
    useHabitatStore.setState(useHabitatStore.getInitialState(), true);
    useModalStore.getState().closeModal();
    history.replaceState({}, "", "/");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("redirects directly to /login when token is missing", async () => {
    stubAppFetch();

    render(<App />);

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/login");
    expect(localStorage.getItem("orcy_token")).toBeNull();
  });

  it.each([
    ["natural expiry", { error: "Token expired", code: "TOKEN_EXPIRED" }],
    ["session revocation", { error: "Session expired. Sign in again.", code: "TOKEN_EXPIRED" }],
  ])(
    "automatically retires session and navigates to /login on %s without a prompt",
    async (_label, errorBody) => {
      localStorage.setItem("orcy_token", "expired-jwt");
      useHabitatStore.setState({
        theme: "dark",
        selectedMissionId: "m-1",
        selectedTaskIds: ["t-1"],
        notifications: [{ id: "n-1", type: "info", taskId: "t-1", taskTitle: "Task 1", message: "Alice note", read: false, timestamp: "2026-12-13T00:00:00Z" }],
      });
      useModalStore.getState().openModal("t-1");

      const cancelSpy = vi.spyOn(QueryClient.prototype, "cancelQueries");
      const clearSpy = vi.spyOn(QueryClient.prototype, "clear");

      const expired = () => jsonResponse(errorBody, 401);
      stubAppFetch({
        "/api/habitats": expired,
        "/api/users/me/teams": expired,
        "/api/auth/me": expired,
        "/api/agents": expired,
      });

      render(<App />);

      expect(await screen.findByRole("heading", { name: "Sign In" })).toBeInTheDocument();
      expect(window.location.pathname).toBe("/login");
      expect(localStorage.getItem("orcy_token")).toBeNull();
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(clearSpy).toHaveBeenCalledTimes(1));
      expect(useModalStore.getState().isOpen).toBe(false);
      expect(useModalStore.getState().selectedTaskId).toBeNull();
      expect(useHabitatStore.getState().selectedMissionId).toBeNull();
      expect(useHabitatStore.getState().selectedTaskIds).toEqual([]);
      expect(useHabitatStore.getState().notifications).toEqual([]);
      expect(useHabitatStore.getState().theme).toBe("dark");
      expect(screen.queryByText(/session expired/i)).toBeNull();
    },
  );

  it("retires the session and shows /login when a mounted page's stream-token request answers TOKEN_EXPIRED", async () => {
    localStorage.setItem("orcy_token", "expired-jwt");
    history.replaceState({}, "", "/habitats/h1/activity");
    const EventSourceSpy = vi.fn(function () { return { addEventListener: vi.fn(), close: vi.fn() }; });
    vi.stubGlobal("EventSource", EventSourceSpy);
    const expired = () => jsonResponse({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401);
    stubAppFetch({ "/api/auth/stream-token": expired });

    render(<App />);

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/login");
    expect(localStorage.getItem("orcy_token")).toBeNull();
    expect(EventSourceSpy).not.toHaveBeenCalled();
  });

  it("discards unsent input on the protected page and does not restore it after re-sign-in", async () => {
    localStorage.setItem("orcy_token", "alice-expired");
    let expired = false;

    stubAppFetch({
      "/api/habitats": (init) => {
        if (init?.method === "POST" || expired) {
          return jsonResponse({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401);
        }
        return jsonResponse({ habitats: [] });
      },
      "/api/auth/login": () =>
        jsonResponse({ token: "bob-fresh", user: { id: "u2", username: "bob", role: "admin" } }),
    });

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "New Habitat" }));
    const nameInput = screen.getByPlaceholderText("Sprint 24") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Unsent draft habitat" } });
    expect(nameInput.value).toBe("Unsent draft habitat");

    expired = true;
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/login");

    expired = false;
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "bob" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));

    const newBtn = await screen.findByRole("button", { name: "New Habitat" });
    expect(window.location.pathname).toBe("/");
    fireEvent.click(newBtn);
    expect((screen.getByPlaceholderText("Sprint 24") as HTMLInputElement).value).toBe("");
  });

  it("does not retire session on non-qualifying 401 or non-401 responses", async () => {
    localStorage.setItem("orcy_token", "valid-jwt");
    stubAppFetch({
      "/api/auth/login": () =>
        jsonResponse({ error: "Invalid credentials", code: "INVALID_CREDENTIALS" }, 401),
      "/api/other-401": () => jsonResponse({ error: "Unauthorized" }, 401),
      "/api/attachments/other-401/download": () => jsonResponse({ error: "Unauthorized" }, 401),
      "/api/forbidden-403": () =>
        jsonResponse({ error: "Forbidden", code: "TOKEN_EXPIRED" }, 403),
    });

    render(<App />);
    await screen.findByRole("button", { name: "New Habitat" });

    await expect(api.auth.login({ username: "u", password: "wrong" })).rejects.toMatchObject({
      status: 401,
    });
    await expect(api.attachments.download("other-401")).rejects.toMatchObject({ status: 401 });
    await expect(request("/other-401")).rejects.toMatchObject({ status: 401 });
    await expect(request("/forbidden-403")).rejects.toMatchObject({ status: 403 });

    expect(localStorage.getItem("orcy_token")).toBe("valid-jwt");
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("button", { name: "New Habitat" })).toBeInTheDocument();
  });

  it.each([
    ["UNAUTHORIZED", { error: "Unauthorized", code: "UNAUTHORIZED" }],
    ["INVALID_TOKEN", { error: "Invalid token", code: "INVALID_TOKEN" }],
  ])("does not retire session on 401 with code %s", async (code, errorBody) => {
    localStorage.setItem("orcy_token", "stored-jwt-token");
    stubAppFetch({ "/api/other-401": () => jsonResponse(errorBody, 401) });

    render(<App />);
    await screen.findByRole("button", { name: "New Habitat" });

    await expect(request("/other-401")).rejects.toMatchObject({ status: 401, body: { code } });
    // Session stays active: a later request still sends the stored token.
    await request("/other-401").catch(() => {});
    const other401Calls = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => url === "/api/other-401");
    const followUpInit = other401Calls[other401Calls.length - 1]?.[1] as RequestInit;
    expect(other401Calls.length).toBeGreaterThanOrEqual(2);
    expect((followUpInit.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer stored-jwt-token",
    );

    expect(localStorage.getItem("orcy_token")).toBe("stored-jwt-token");
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("button", { name: "New Habitat" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Sign In" })).toBeNull();
  });

  it("ignores a stale 401 TOKEN_EXPIRED response that arrives after a newer sign-in", async () => {
    localStorage.setItem("orcy_token", "alice-jwt");
    const staleGate = deferred<Response>();

    stubAppFetch({
      "/api/auth/logout": () => jsonResponse({ success: true }),
      "/api/auth/login": () =>
        jsonResponse({ token: "bob-jwt", user: { id: "u2", username: "bob", role: "admin" } }),
      "/api/slow-alice": () => staleGate.promise,
      "/api/habitats": () =>
        jsonResponse({
          habitats:
            localStorage.getItem("orcy_token") === "bob-jwt"
              ? [{ id: "h-bob", name: "Bob Habitat", description: "", columns: [], teamId: null, createdAt: "", updatedAt: "" }]
              : [],
        }),
    });

    render(<App />);
    await screen.findByRole("button", { name: "New Habitat" });

    // Start an in-flight request under Alice's session
    const stalePromise = request("/slow-alice").catch((e) => e);

    // Log out and sign in as Bob
    fireEvent.click(screen.getByRole("button", { name: "User menu" }));
    fireEvent.click(screen.getByTestId("user-menu-logout"));
    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "bob" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));
    await screen.findByText("Bob Habitat");

    // Now Alice's earlier request answers 401 TOKEN_EXPIRED
    await act(async () => {
      staleGate.resolve(jsonResponse({ error: "Session expired. Sign in again.", code: "TOKEN_EXPIRED" }, 401));
    });
    const staleErr = await stalePromise;
    expect(staleErr).toBeInstanceOf(ApiError);
    expect((staleErr as ApiError).status).toBe(401);

    // Bob's newer session must stay active
    expect(localStorage.getItem("orcy_token")).toBe("bob-jwt");
    expect(window.location.pathname).toBe("/");
    expect(screen.getByText("Bob Habitat")).toBeInTheDocument();
  });

  it("completes a pending sign-in when an in-flight 401 TOKEN_EXPIRED retires an earlier token mid-login", async () => {
    localStorage.setItem("orcy_token", "alice-expired");
    history.replaceState({}, "", "/login");
    const staleGate = deferred<Response>();
    const loginGate = deferred<Response>();

    stubAppFetch({
      "/api/auth/login": () => loginGate.promise,
      "/api/slow-alice": () => staleGate.promise,
      "/api/habitats": () =>
        jsonResponse({
          habitats: [
            {
              id: "h-bob",
              name: "Bob Habitat",
              description: "",
              columns: [],
              teamId: null,
              createdAt: "",
              updatedAt: "",
            },
          ],
        }),
      "/api/auth/me": () => jsonResponse({ user: { id: "u2", username: "bob", role: "admin" } }),
    });

    render(<App />);

    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "bob" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });

    const stalePromise = request("/slow-alice").catch((e) => e);
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));
    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/auth/login")).toBe(true),
    );

    // Stale request answers 401 TOKEN_EXPIRED before login resolves.
    await act(async () => {
      staleGate.resolve(
        jsonResponse({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401),
      );
    });
    const staleErr = await stalePromise;
    expect(staleErr).toBeInstanceOf(ApiError);
    expect(localStorage.getItem("orcy_token")).toBeNull();

    // Now the pending sign-in resolves and must succeed.
    await act(async () => {
      loginGate.resolve(
        jsonResponse({
          token: "bob-jwt",
          user: { id: "u2", username: "bob", role: "admin" },
        }),
      );
    });

    expect(await screen.findByText("Bob Habitat")).toBeInTheDocument();
    expect(localStorage.getItem("orcy_token")).toBe("bob-jwt");
    expect(window.location.pathname).toBe("/");
  });

  it("still invalidates a pending sign-in when manual logout runs before login resolves", async () => {
    localStorage.setItem("orcy_token", "alice-jwt");
    const loginGate = deferred<Response>();

    stubAppFetch({ "/api/auth/login": () => loginGate.promise });

    function ManualLogoutTrigger() {
      const session = useAccountSession();
      return <button onClick={() => session.logout()}>Manual logout</button>;
    }

    render(
      <MemoryRouter initialEntries={["/login"]} useTransitions={false}>
        <SessionStateProvider>
          <ManualLogoutTrigger />
          <Routes>
            <Route path="/login" element={<AuthPage />} />
            <Route path="/" element={<p>Bob Workspace</p>} />
          </Routes>
        </SessionStateProvider>
      </MemoryRouter>,
    );

    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "bob" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));
    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/auth/login")).toBe(true),
    );

    fireEvent.click(screen.getByRole("button", { name: "Manual logout" }));
    expect(localStorage.getItem("orcy_token")).toBeNull();

    await act(async () => {
      loginGate.resolve(
        jsonResponse({
          token: "bob-jwt",
          user: { id: "u2", username: "bob", role: "admin" },
        }),
      );
    });

    expect(localStorage.getItem("orcy_token")).toBeNull();
    expect(screen.queryByText("Bob Workspace")).toBeNull();
  });
});
