// @vitest-environment node
/**
 * The local E2E harness must resolve ONE API endpoint everywhere: the runner's
 * `--api-port` / `PORT` selection, the Playwright webServer readiness URL and
 * the API child's own port, and the Vite dev/preview `/api` + `/sse` proxy
 * targets. These tests evaluate the real config modules under a controlled
 * environment, so a regression that re-hardcodes port 3000 on any one surface
 * fails here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_API_PORT,
  apiOrigin,
  parseApiPort,
  resolveApiPort,
} from "./e2e.harness.endpoints.ts";

type ProxyRecord = Record<string, { target?: string }>;
interface ViteLikeConfig {
  define?: Record<string, string>;
  server?: { port?: number; proxy?: ProxyRecord };
  preview?: { port?: number; proxy?: ProxyRecord };
}
interface PlaywrightLikeConfig {
  use?: { baseURL?: string };
  webServer?: Array<{ url?: string; env?: Record<string, string | undefined> }>;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadPlaywrightConfig(): Promise<PlaywrightLikeConfig> {
  vi.resetModules();
  const mod = (await import("./playwright.config.ts")) as { default: PlaywrightLikeConfig };
  return mod.default;
}

async function loadViteConfig(mode = "development"): Promise<ViteLikeConfig> {
  vi.resetModules();
  const mod = (await import("./vite.config.ts")) as {
    default: ViteLikeConfig | ((args: { command: string; mode: string }) => ViteLikeConfig);
  };
  const config = mod.default;
  return typeof config === "function"
    ? config({ command: "serve", mode })
    : config;
}

function proxyTarget(config: ViteLikeConfig, kind: "server" | "preview", path: string): string {
  const proxy = config[kind]?.proxy;
  const target = proxy?.[path]?.target;
  if (!target) throw new Error(`missing ${kind} proxy target for ${path}`);
  return target;
}

function apiHealthUrl(config: PlaywrightLikeConfig): string {
  const url = config.webServer?.[0]?.url;
  if (!url) throw new Error("missing Playwright API webServer url");
  return url;
}

describe("API port resolution (single precedence chain)", () => {
  it("defaults to 3000 when PORT is absent, empty, or invalid", () => {
    expect(resolveApiPort({})).toBe(DEFAULT_API_PORT);
    expect(DEFAULT_API_PORT).toBe(3000);
    for (const value of ["", "   ", "abc", "0", "65536", "3.5", "-1", "3000abc"]) {
      expect(resolveApiPort({ PORT: value })).toBe(DEFAULT_API_PORT);
    }
  });

  it("honors a valid PORT, including surrounding whitespace", () => {
    expect(resolveApiPort({ PORT: "4100" })).toBe(4100);
    expect(resolveApiPort({ PORT: " 4100 " })).toBe(4100);
    expect(resolveApiPort({ PORT: "65535" })).toBe(65535);
    expect(resolveApiPort({ PORT: "1" })).toBe(1);
  });

  it("parses only integer ports in range", () => {
    expect(parseApiPort("4100")).toBe(4100);
    expect(parseApiPort(" 4100 ")).toBe(4100);
    for (const value of [undefined, "", "abc", "0", "65536", "4100.5"]) {
      expect(parseApiPort(value)).toBeUndefined();
    }
  });

  it("builds loopback origins for the selected port", () => {
    expect(apiOrigin(4100)).toBe("http://127.0.0.1:4100");
  });
});

describe("Playwright webServer follows the selected API port", () => {
  it("rejects the fixed UI port before starting the standalone harness", async () => {
    vi.stubEnv("PORT", "5173");
    await expect(loadPlaywrightConfig()).rejects.toThrow(/5173.*reserved for the UI preview/);
  });

  it("uses the default endpoint when PORT is unset", async () => {
    vi.stubEnv("PORT", "");
    const config = await loadPlaywrightConfig();
    expect(apiHealthUrl(config)).toBe("http://127.0.0.1:3000/health");
    expect(config.webServer?.[0]?.env?.PORT).toBe("3000");
  });

  it("uses a non-default PORT for readiness AND for the API child it starts", async () => {
    vi.stubEnv("PORT", "4150");
    const config = await loadPlaywrightConfig();
    expect(apiHealthUrl(config)).toBe("http://127.0.0.1:4150/health");
    expect(config.webServer?.[0]?.env?.PORT).toBe("4150");
    // Discriminating control: a healthy unrelated default-port service is not
    // the configured readiness target.
    expect(apiHealthUrl(config)).not.toContain(":3000");
  });
});

describe("Vite API/SSE proxy follows the selected API port", () => {
  it("proxies dev and preview to the default endpoint when PORT is unset", async () => {
    vi.stubEnv("PORT", "");
    const config = await loadViteConfig();
    for (const kind of ["server", "preview"] as const) {
      expect(proxyTarget(config, kind, "/api")).toBe("http://127.0.0.1:3000");
      expect(proxyTarget(config, kind, "/sse")).toBe("http://127.0.0.1:3000");
    }
  });

  it("routes dev and preview API + SSE traffic to a non-default PORT", async () => {
    vi.stubEnv("PORT", "4150");
    const config = await loadViteConfig();
    for (const kind of ["server", "preview"] as const) {
      expect(proxyTarget(config, kind, "/api")).toBe("http://127.0.0.1:4150");
      expect(proxyTarget(config, kind, "/sse")).toBe("http://127.0.0.1:4150");
      // Every proxied surface agrees; none silently keeps the default port.
      expect(proxyTarget(config, kind, "/sse")).toBe(proxyTarget(config, kind, "/api"));
      expect(proxyTarget(config, kind, "/api")).not.toContain(":3000");
    }
  });

  it("agrees with the Playwright readiness endpoint for every selection", async () => {
    for (const port of ["4100", "4200"]) {
      vi.stubEnv("PORT", port);
      const playwright = await loadPlaywrightConfig();
      const vite = await loadViteConfig();
      const configuredOrigin = new URL(apiHealthUrl(playwright)).origin;
      for (const kind of ["server", "preview"] as const) {
        expect(configuredOrigin).toBe(proxyTarget(vite, kind, "/api"));
        expect(configuredOrigin).toBe(proxyTarget(vite, kind, "/sse"));
      }
      vi.unstubAllEnvs();
    }
  });

  it("exposes the resolved API target only in development mode, never in production builds", async () => {
    vi.stubEnv("PORT", "");
    const devDefault = await loadViteConfig("development");
    expect(devDefault.define?.__ORCY_DEV_API_URL__).toBe(JSON.stringify("http://127.0.0.1:3000"));

    vi.stubEnv("PORT", "4150");
    const devCustom = await loadViteConfig("development");
    expect(devCustom.define?.__ORCY_DEV_API_URL__).toBe(JSON.stringify("http://127.0.0.1:4150"));

    const prodCustom = await loadViteConfig("production");
    expect(prodCustom.define).toBeUndefined();
  });
});

describe("the separate seeded harness keeps its own endpoint", () => {
  it("overrides the base preview proxy with the seeded API port, not PORT", async () => {
    vi.stubEnv("PORT", "4999");
    vi.resetModules();
    const mod = (await import("./vite.e2e.seeded.config.ts")) as {
      default: ViteLikeConfig | ((args: { command: string; mode: string }) => ViteLikeConfig);
    };
    const config = await (typeof mod.default === "function"
      ? mod.default({ command: "serve", mode: "production" })
      : mod.default);
    expect(proxyTarget(config, "preview", "/api")).toBe("http://127.0.0.1:3147");
    expect(proxyTarget(config, "preview", "/sse")).toBe("http://127.0.0.1:3147");
    expect(config.preview?.port).toBe(5147);
  });
});
