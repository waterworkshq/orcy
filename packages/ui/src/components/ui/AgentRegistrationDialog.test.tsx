import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { createApiClient, getOrcyConfig, resetConfig } from "@orcy/shared";
import { AgentRegistrationDialog } from "./AgentRegistrationDialog.js";
import { OnboardingModal } from "./OnboardingModal.js";

const SYNTHETIC_AGENT = { id: "agent-synth-1", name: "synth-agent" };
const SYNTHETIC_KEY = "agent-synth-1-synthetic-key-fixture";

function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      result[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  return result;
}

function setWindowLocation(href: string) {
  const url = new URL(href);
  vi.stubGlobal("location", {
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    host: url.host,
    hostname: url.hostname,
    port: url.port,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  });
}

async function registerAndInspectBundle(options: {
  locationHref: string;
  responseApiUrl?: string;
  devApiUrl?: string;
}) {
  setWindowLocation(options.locationHref);
  if (options.devApiUrl !== undefined) {
    vi.stubGlobal("__ORCY_DEV_API_URL__", options.devApiUrl);
  }

  const capturedRequests: Array<{ url: string; method: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      capturedRequests.push({ url, method });
      if (url === "/api/agents" && method === "POST") {
        const body = options.responseApiUrl
          ? { agent: SYNTHETIC_AGENT, apiKey: SYNTHETIC_KEY, apiUrl: options.responseApiUrl }
          : { agent: SYNTHETIC_AGENT, apiKey: SYNTHETIC_KEY };
        return new Response(JSON.stringify(body), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );

  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const capturedBlobs: Blob[] = [];
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockImplementation((obj: Blob | MediaSource) => {
    capturedBlobs.push(obj as Blob);
    return "blob:agent-env";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  const downloads: Array<{ filename: string; href: string }> = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ filename: this.download, href: this.getAttribute("href") ?? "" });
  });

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AgentRegistrationDialog open onClose={() => {}} />
    </QueryClientProvider>,
  );

  fireEvent.change(screen.getByLabelText("Agent Name"), { target: { value: SYNTHETIC_AGENT.name } });
  fireEvent.click(screen.getByRole("button", { name: "Register Agent" }));

  const pre = await waitFor(() => {
    const el = document.querySelector("pre");
    if (!el || !el.textContent?.includes("ORCY_API_KEY=")) {
      throw new Error("Waiting for rendered bundle");
    }
    return el;
  });
  const renderedBundle = pre.textContent ?? "";

  fireEvent.click(screen.getByRole("button", { name: /Copy Credentials/i }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  const copiedBundle = writeText.mock.calls[0][0] as string;

  fireEvent.click(screen.getByRole("button", { name: /Download \.env/i }));
  expect(createObjectURL).toHaveBeenCalledTimes(1);
  expect(downloads).toEqual([{ filename: ".env.orcy", href: "blob:agent-env" }]);

  const blobBytes = await capturedBlobs[0].arrayBuffer();
  const decodedBlobBundle = new TextDecoder().decode(blobBytes);

  return {
    renderedBundle,
    copiedBundle,
    decodedBlobBundle,
    capturedRequests,
  };
}

describe("AgentRegistrationDialog setup bundle API URL", () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    resetConfig();
    vi.unstubAllEnvs();
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    {
      label: "standard installer origin (/app/agents path excluded)",
      locationHref: "http://localhost:4000/app/agents",
      expectedUrl: "http://localhost:4000",
    },
    {
      label: "custom port origin",
      locationHref: "http://127.0.0.1:8080/app/habitats/hab-1",
      expectedUrl: "http://127.0.0.1:8080",
    },
    {
      label: "HTTPS reverse-proxy origin",
      locationHref: "https://orcy.example.com/app/",
      expectedUrl: "https://orcy.example.com",
    },
    {
      label: "Vite dev loopback uses API target instead of UI port 5173",
      locationHref: "http://localhost:5173/agents",
      devApiUrl: "http://127.0.0.1:3000",
      expectedUrl: "http://127.0.0.1:3000",
    },
    {
      label: "Vite dev loopback honors custom API PORT",
      locationHref: "http://localhost:5173/",
      devApiUrl: "http://127.0.0.1:4150",
      expectedUrl: "http://127.0.0.1:4150",
    },
    {
      label: "Vite dev behind non-loopback HTTPS proxy keeps public origin",
      locationHref: "https://dev.example.com/",
      devApiUrl: "http://127.0.0.1:3000",
      expectedUrl: "https://dev.example.com",
    },
    {
      label: "Vite preview / proxied origin without dev target uses browser origin",
      locationHref: "http://localhost:5173/app/",
      expectedUrl: "http://localhost:5173",
    },
    {
      label: "explicit server apiUrl override normalizes trailing slash and /api",
      locationHref: "http://localhost:4000/app/agents",
      responseApiUrl: "https://api.orcy.example.com/api/",
      devApiUrl: "http://127.0.0.1:3000",
      expectedUrl: "https://api.orcy.example.com",
    },
    {
      label: "explicit server apiUrl override strips accidental /app suffix",
      locationHref: "http://localhost:4000/app/agents",
      responseApiUrl: "https://orcy.example.com/app/",
      expectedUrl: "https://orcy.example.com",
    },
    {
      label: "unsafe explicit apiUrl with embedded credentials falls back to origin",
      locationHref: "https://orcy.example.com/app/agents",
      responseApiUrl: "https://user:secret@evil.example.com",
      expectedUrl: "https://orcy.example.com",
    },
  ])("$label", async ({ locationHref, responseApiUrl, devApiUrl, expectedUrl }) => {
    const { renderedBundle, copiedBundle, decodedBlobBundle, capturedRequests } =
      await registerAndInspectBundle({ locationHref, responseApiUrl, devApiUrl });

    expect(capturedRequests[0]).toEqual({ url: "/api/agents", method: "POST" });

    const expectedBundle = [
      `ORCY_API_URL=${expectedUrl}`,
      `ORCY_AGENT_ID=${SYNTHETIC_AGENT.id}`,
      `ORCY_API_KEY=${SYNTHETIC_KEY}`,
    ].join("\n");

    expect(renderedBundle).toBe(expectedBundle);
    expect(copiedBundle).toBe(expectedBundle);
    expect(decodedBlobBundle).toBe(expectedBundle);

    // Prove client URL construction using the exact ORCY_API_URL decoded from .env.orcy bytes.
    const parsedEnv = parseEnvFile(decodedBlobBundle);
    expect(parsedEnv.ORCY_API_URL).toBe(expectedUrl);
    expect(parsedEnv.ORCY_AGENT_ID).toBe(SYNTHETIC_AGENT.id);
    expect(parsedEnv.ORCY_API_KEY).toBe(SYNTHETIC_KEY);

    vi.stubEnv("ORCY_API_URL", parsedEnv.ORCY_API_URL);
    vi.stubEnv("ORCY_AGENT_ID", parsedEnv.ORCY_AGENT_ID);
    vi.stubEnv("ORCY_API_KEY", parsedEnv.ORCY_API_KEY);
    resetConfig();
    const resolvedConfig = getOrcyConfig();
    expect(resolvedConfig.apiUrl).toBe(expectedUrl);

    const apiClient = createApiClient({ baseUrl: resolvedConfig.apiUrl, maxRetries: 0 });
    await apiClient.get("/api/agents");
    await apiClient.post("/api/missions", { title: "verify" });

    expect(capturedRequests.slice(1)).toEqual([
      { url: `${expectedUrl}/api/agents`, method: "GET" },
      { url: `${expectedUrl}/api/missions`, method: "POST" },
    ]);
    // Verify no double /api or accidental /app path segment.
    for (const req of capturedRequests.slice(1)) {
      expect(req.url).not.toContain("/api/api");
      expect(req.url).not.toContain("/app");
    }
  });

  it("mounted OnboardingModal caller forwards into AgentRegistrationDialog with reachable API URL", async () => {
    setWindowLocation("http://localhost:4000/app/");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ agent: SYNTHETIC_AGENT, apiKey: SYNTHETIC_KEY }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <OnboardingModal isOpen onComplete={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Register" }));
    fireEvent.change(await screen.findByLabelText("Agent Name"), {
      target: { value: SYNTHETIC_AGENT.name },
    });
    fireEvent.click(screen.getByRole("button", { name: "Register Agent" }));

    await waitFor(() => {
      const pre = document.querySelector("pre");
      expect(pre?.textContent).toBe(
        `ORCY_API_URL=http://localhost:4000\nORCY_AGENT_ID=${SYNTHETIC_AGENT.id}\nORCY_API_KEY=${SYNTHETIC_KEY}`,
      );
    });
  });
});
