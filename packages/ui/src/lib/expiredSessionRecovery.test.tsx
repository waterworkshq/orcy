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

function stubUploadXhr(opts: {
  status: number;
  responseText: string;
}) {
  const listeners: Record<string, EventListener> = {};
  const uploadListeners: Record<string, EventListener> = {};
  const instance = {
    status: opts.status,
    statusText: opts.status === 401 ? "Unauthorized" : "OK",
    responseText: opts.responseText,
    open: vi.fn(),
    setRequestHeader: vi.fn(),
    upload: {
      addEventListener: (event: string, fn: EventListener) => {
        uploadListeners[event] = fn;
      },
    },
    addEventListener: (event: string, fn: EventListener) => {
      listeners[event] = fn;
    },
    send: vi.fn(() => {
      Promise.resolve().then(() => listeners.load?.({} as Event));
    }),
  };
  function MockXHR() {
    return instance;
  }
  vi.stubGlobal("XMLHttpRequest", MockXHR);
  return instance;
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === "/api/auth/setup-status") {
          return jsonResponse({ needsSetup: false });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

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

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url === "/api/auth/setup-status") {
            return jsonResponse({ needsSetup: false });
          }
          if (url === "/api/habitats" || url === "/api/users/me/teams" || url === "/api/auth/me" || url === "/api/agents") {
            return jsonResponse(errorBody, 401);
          }
          return jsonResponse({});
        }),
      );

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

  it("discards unsent input on the protected page and does not restore it after re-sign-in", async () => {
    localStorage.setItem("orcy_token", "alice-expired");
    let expired = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/auth/setup-status") {
          return jsonResponse({ needsSetup: false });
        }
        if (url === "/api/auth/login" && init?.method === "POST") {
          return jsonResponse({
            token: "bob-fresh",
            user: { id: "u2", username: "bob", role: "admin" },
          });
        }
        if (url === "/api/habitats" && init?.method === "POST") {
          return jsonResponse({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401);
        }
        if (url === "/api/habitats") {
          if (expired) {
            return jsonResponse({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401);
          }
          return jsonResponse({ habitats: [] });
        }
        if (url === "/api/users/me/teams") {
          return jsonResponse({ teams: [] });
        }
        if (url === "/api/auth/me") {
          return jsonResponse({ user: { id: "u1", username: "alice", role: "admin" } });
        }
        if (url === "/api/agents") {
          return jsonResponse({ agents: [] });
        }
        return jsonResponse({});
      }),
    );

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

  it("recovers identically through requestBlob and uploadFile on 401 TOKEN_EXPIRED", async () => {
    localStorage.setItem("orcy_token", "expired-jwt");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === "/api/auth/setup-status") return jsonResponse({ needsSetup: false });
        if (url === "/api/habitats") return jsonResponse({ habitats: [] });
        if (url === "/api/users/me/teams") return jsonResponse({ teams: [] });
        if (url === "/api/auth/me") return jsonResponse({ user: { id: "u1", username: "alice", role: "admin" } });
        if (url === "/api/agents") return jsonResponse({ agents: [] });
        if (url === "/api/attachments/att-1/download") {
          return jsonResponse({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401);
        }
        return jsonResponse({});
      }),
    );

    render(<App />);
    await screen.findByRole("button", { name: "New Habitat" });

    const blobErr = await api.attachments.download("att-1").catch((e) => e);
    expect(blobErr).toBeInstanceOf(ApiError);
    expect((blobErr as ApiError).status).toBe(401);

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeInTheDocument();
    expect(localStorage.getItem("orcy_token")).toBeNull();

    // Sign back in by setting up a fresh mount for uploadFile path
    cleanup();
    localStorage.setItem("orcy_token", "expired-upload-jwt");
    history.replaceState({}, "", "/");
    stubUploadXhr({
      status: 401,
      responseText: JSON.stringify({ error: "Session expired. Sign in again.", code: "TOKEN_EXPIRED" }),
    });

    render(<App />);
    await screen.findByRole("button", { name: "New Habitat" });

    const uploadErr = await api.attachments
      .upload("task-1", new File(["hi"], "hi.txt", { type: "text/plain" }))
      .catch((e) => e);
    expect(uploadErr).toBeInstanceOf(ApiError);
    expect((uploadErr as ApiError).status).toBe(401);

    expect(await screen.findByRole("heading", { name: "Sign In" })).toBeInTheDocument();
    expect(localStorage.getItem("orcy_token")).toBeNull();
  });

  it("does not retire session on non-qualifying 401 or non-401 responses", async () => {
    localStorage.setItem("orcy_token", "valid-jwt");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === "/api/habitats") return jsonResponse({ habitats: [] });
        if (url === "/api/users/me/teams") return jsonResponse({ teams: [] });
        if (url === "/api/auth/me") return jsonResponse({ user: { id: "u1", username: "alice", role: "admin" } });
        if (url === "/api/agents") return jsonResponse({ agents: [] });
        if (url === "/api/auth/login") {
          return jsonResponse({ error: "Invalid credentials", code: "INVALID_CREDENTIALS" }, 401);
        }
        if (url === "/api/other-401") {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
        if (url === "/api/attachments/other-401/download") {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
        if (url === "/api/forbidden-403") {
          return jsonResponse({ error: "Forbidden", code: "TOKEN_EXPIRED" }, 403);
        }
        return jsonResponse({});
      }),
    );

    render(<App />);
    await screen.findByRole("button", { name: "New Habitat" });

    await expect(api.auth.login({ username: "u", password: "wrong" })).rejects.toMatchObject({
      status: 401,
    });
    await expect(api.attachments.download("other-401")).rejects.toMatchObject({ status: 401 });
    const { request } = await import("../api/transport.js");
    await expect(request("/other-401")).rejects.toMatchObject({ status: 401 });
    await expect(request("/forbidden-403")).rejects.toMatchObject({ status: 403 });

    expect(localStorage.getItem("orcy_token")).toBe("valid-jwt");
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("button", { name: "New Habitat" })).toBeInTheDocument();
  });

  it("ignores a stale 401 TOKEN_EXPIRED response that arrives after a newer sign-in", async () => {
    localStorage.setItem("orcy_token", "alice-jwt");
    const staleGate = deferred<Response>();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === "/api/auth/setup-status") return jsonResponse({ needsSetup: false });
        if (url === "/api/auth/logout") return jsonResponse({ success: true });
        if (url === "/api/auth/login") {
          return jsonResponse({
            token: "bob-jwt",
            user: { id: "u2", username: "bob", role: "admin" },
          });
        }
        if (url === "/api/slow-alice") return staleGate.promise;
        if (url === "/api/habitats") {
          const auth = localStorage.getItem("orcy_token");
          return jsonResponse({
            habitats: auth === "bob-jwt" ? [{ id: "h-bob", name: "Bob Habitat", description: "", columns: [], teamId: null, createdAt: "", updatedAt: "" }] : [],
          });
        }
        if (url === "/api/users/me/teams") return jsonResponse({ teams: [] });
        if (url === "/api/auth/me") return jsonResponse({ user: { id: "u1", username: "alice", role: "admin" } });
        if (url === "/api/agents") return jsonResponse({ agents: [] });
        return jsonResponse({});
      }),
    );

    render(<App />);
    await screen.findByRole("button", { name: "New Habitat" });

    // Start an in-flight request under Alice's session
    const { request } = await import("../api/transport.js");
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

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/auth/setup-status") return jsonResponse({ needsSetup: false });
        if (url === "/api/auth/login" && init?.method === "POST") return loginGate.promise;
        if (url === "/api/slow-alice") return staleGate.promise;
        if (url === "/api/habitats") {
          return jsonResponse({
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
          });
        }
        if (url === "/api/users/me/teams") return jsonResponse({ teams: [] });
        if (url === "/api/auth/me") {
          return jsonResponse({ user: { id: "u2", username: "bob", role: "admin" } });
        }
        if (url === "/api/agents") return jsonResponse({ agents: [] });
        return jsonResponse({});
      }),
    );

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

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/auth/setup-status") return jsonResponse({ needsSetup: false });
        if (url === "/api/auth/login" && init?.method === "POST") return loginGate.promise;
        return jsonResponse({});
      }),
    );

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
