import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const preload = fileURLToPath(new URL("./fixtures/daemon-transport.mjs", import.meta.url));
const registrationToken = "fixture-registration-secret";
const daemonToken = "fixture-daemon-secret";
const agent = { id: "agent", name: "Fixture agent", type: "codex", apiKey: "fixture-agent-secret" };
const requests: Array<{ path: string; token: string | string[] | undefined; tls: boolean }> = [];
let root: string;
let home: string;
let cert: string;
let remoteHttp: string;
let loopbackHttp: string;
let remoteHttps: string;
let http: ReturnType<typeof createHttpServer>;
let https: ReturnType<typeof createHttpsServer>;

function serve(tls: boolean): RequestListener {
  return (req, res) => {
    req.resume();
    const url = new URL(req.url!, "http://localhost");
    requests.push({ path: url.pathname, token: req.headers["x-registration-token"] ?? req.headers["x-daemon-token"], tls });
    if (url.pathname.startsWith("/downgrade/")) {
      res.writeHead(307, { Location: `${remoteHttp}/sink?secret=${daemonToken}` }).end(registrationToken);
    } else if (url.pathname === "/relative/api/v1/daemon/tasks/claim-next") {
      res.writeHead(308, { Location: `/sink?secret=${agent.apiKey}` }).end(daemonToken);
    } else if (url.pathname.endsWith("/register") || url.pathname.endsWith("/sessions")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        daemonId: "wire-daemon", daemonToken, agents: [agent], sessions: [], maxConcurrent: 4,
      }));
    } else {
      res.writeHead(204).end();
    }
  };
}

async function bind(server: ReturnType<typeof createHttpServer> | ReturnType<typeof createHttpsServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  return address.port;
}

beforeAll(async () => {
  execFileSync("corepack", ["pnpm", "--filter", "@orcy/cli...", "build"], { cwd: repo, stdio: "inherit" });
  root = mkdtempSync(join(tmpdir(), "orcy-daemon-transport-"));
  const key = join(root, "key.pem");
  cert = join(root, "cert.pem");
  const tlsConfig = join(root, "openssl.cnf");
  writeFileSync(tlsConfig, `[req]
distinguished_name=dn
x509_extensions=extensions
prompt=no
[dn]
CN=orcy-daemon.test
[extensions]
subjectAltName=DNS:orcy-daemon.test
`);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", tlsConfig,
    "-keyout", key, "-out", cert,
  ], { stdio: "ignore" });
  http = createHttpServer(serve(false));
  https = createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, serve(true));
  const [httpPort, httpsPort] = await Promise.all([bind(http), bind(https)]);
  remoteHttp = `http://orcy-daemon.test:${httpPort}`;
  loopbackHttp = `http://127.0.0.1:${httpPort}`;
  remoteHttps = `https://orcy-daemon.test:${httpsPort}`;
}, 60_000);

const dataFile = () => join(home, "data/credentials.json");
const runDir = () => join(home, ".orcy/run");
const pidFile = () => join(runDir(), "daemon.pid");
const detachedPidFile = () => join(home, "detached.pid");
const logs = () => {
  const file = join(home, ".orcy/logs/daemon.log");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

beforeEach(() => {
  home = mkdtempSync(join(root, "home-"));
  mkdirSync(join(home, "data"));
  requests.length = 0;
});

afterEach(() => {
  if (!home) return;
  if (existsSync(pidFile())) {
    const pid = Number(readFileSync(pidFile(), "utf8"));
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
});

afterAll(async () => {
  await Promise.all([http, https].filter(Boolean).map((server) => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  }));
  if (root) rmSync(root, { recursive: true, force: true });
});

function saveCredentials(apiUrl: string): string {
  const saved = JSON.stringify({ daemonId: "saved-daemon", daemonToken, apiUrl, habitatIds: ["hab"], agents: [agent] });
  writeFileSync(dataFile(), saved, { mode: 0o600 });
  return saved;
}

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  // Use a complete fixture environment so the CLI cannot discover host tools,
  // credentials, proxy settings or configured endpoint overrides from the host.
  const env = {
    HOME: home, USERPROFILE: home, PATH: home,
    ORCY_DAEMON_DIR: join(home, "data"),
    ORCY_TEST_DETACHED_PID: detachedPidFile(),
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    NODE_EXTRA_CA_CERTS: cert,
    ...extraEnv,
  };
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [cli, "daemon", ...args], { env, timeout: 4_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout, stderr });
    });
  });
}

function expectNoSecrets(output: string) {
  for (const secret of [registrationToken, daemonToken, agent.apiKey]) expect(output).not.toContain(secret);
}

function expectStopped() {
  expect(existsSync(runDir()) ? readdirSync(runDir()) : []).toEqual([]);
}

test.each(["flag", "environment"])("refuses remote HTTP registration from the %s before sending credentials", async (source) => {
  const saved = saveCredentials(`${remoteHttps}/existing`);
  const useFlag = source === "flag";
  const result = await run(["register", "--habitat-ids", "hab", ...(useFlag ? ["--api-url", remoteHttp] : [])], {
    ORCY_API_URL: useFlag ? remoteHttps : remoteHttp,
    ORCY_REGISTRATION_TOKEN: registrationToken,
  });
  expect(requests).toEqual([]);
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/HTTPS/);
  expect(result.stdout).not.toContain("Daemon registered");
  expect(readFileSync(dataFile(), "utf8")).toBe(saved);
  expectNoSecrets(result.stdout + result.stderr + logs());
});

test.each([
  ["foreground saved URL", false, "saved"],
  ["detached saved URL", true, "saved"],
  ["foreground override", false, "remote"],
  ["detached override", true, "remote"],
  ["empty detached override", true, "empty"],
] as const)("refuses %s without sending credentials or leaving a child", async (_label, detach, source) => {
  const saved = saveCredentials(source === "saved" ? remoteHttp : loopbackHttp);
  const args = ["start", ...(detach ? ["--detach"] : [])];
  if (source !== "saved") args.push("--api-url", source === "empty" ? "" : remoteHttp);
  const result = await run(args, { ORCY_API_URL: remoteHttps });
  expect(requests).toEqual([]);
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/HTTPS/);
  expect(result.stdout).not.toMatch(/Daemon started|Daemon running/);
  expectStopped();
  expect(existsSync(detachedPidFile())).toBe(false);
  expect(readFileSync(dataFile(), "utf8")).toBe(saved);
  expectNoSecrets(result.stdout + result.stderr + logs());
});

test.each(["registration", "startup"])("refuses an HTTPS-to-HTTP redirect during %s", async (phase) => {
  const url = `${remoteHttps}/downgrade`;
  const saved = saveCredentials(url);
  const register = phase === "registration";
  const result = await run(register ? ["register", "--habitat-ids", "hab"] : ["start", "--detach"], {
    ORCY_API_URL: url, ORCY_REGISTRATION_TOKEN: registrationToken,
  });
  expect(requests).toEqual([{
    path: `/downgrade/api/v1/daemon/${register ? "register" : "sessions"}`,
    token: register ? registrationToken : daemonToken,
    tls: true,
  }]);
  expect(result.code).toBe(1);
  expect(result.stderr + logs()).toMatch(/redirect/i);
  expect(result.stdout).not.toMatch(/Daemon registered|Daemon started|Daemon running/);
  if (!register) expect(() => process.kill(Number(readFileSync(detachedPidFile(), "utf8")), 0)).toThrow(/ESRCH/);
  expectStopped();
  expect(readFileSync(dataFile(), "utf8")).toBe(saved);
  expectNoSecrets(result.stdout + result.stderr + logs());
});

test("registers through the loopback flag over an invalid environment and starts from the saved URL", async () => {
  const result = await run(["register", "--habitat-ids", "hab", "--api-url", loopbackHttp], {
    ORCY_API_URL: remoteHttp, ORCY_REGISTRATION_TOKEN: registrationToken,
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Daemon registered");
  expect(JSON.parse(readFileSync(dataFile(), "utf8")).apiUrl).toBe(loopbackHttp);
  const started = await run(["start", "--detach"], { ORCY_API_URL: remoteHttp });
  expect(started.code).toBe(0);
  expect(started.stdout).toContain("Daemon started");
  await expect.poll(() => requests).toEqual([
    { path: "/api/v1/daemon/register", token: registrationToken, tls: false },
    { path: "/api/v1/daemon/sessions", token: daemonToken, tls: false },
    { path: "/api/v1/daemon/tasks/claim-next", token: daemonToken, tls: false },
  ]);
  expect((await run(["stop"])).stdout).toContain("Sent stop signal");
  await expect.poll(() => existsSync(pidFile())).toBe(false);
});

test("registers remotely over HTTPS with a reverse-proxy prefix", async () => {
  const url = `${remoteHttps}/proxy/orcy/`;
  const result = await run(["register", "--habitat-ids", "hab"], { ORCY_API_URL: url, ORCY_REGISTRATION_TOKEN: registrationToken });
  expect(result.code).toBe(0);
  expect(requests).toEqual([{ path: "/proxy/orcy/api/v1/daemon/register", token: registrationToken, tls: true }]);
  expect(JSON.parse(readFileSync(dataFile(), "utf8")).apiUrl).toBe(url);
});

test.each([
  ["foreground", false, "/proxy"],
  ["detached", true, "/proxy"],
  ["foreground with a subsequent redirect", false, "/relative"],
  ["detached with a subsequent redirect", true, "/relative"],
] as const)("uses an HTTPS override for one %s run", async (_label, detach, prefix) => {
  const saved = saveCredentials(remoteHttp);
  const runStart = run(["start", ...(detach ? ["--detach"] : []), "--api-url", `${remoteHttps}${prefix}/`]);
  try {
    if (detach) expect((await runStart).stdout).toContain("Daemon started");
    await expect.poll(() => requests).toEqual([
      { path: `${prefix}/api/v1/daemon/sessions`, token: daemonToken, tls: true },
      { path: `${prefix}/api/v1/daemon/tasks/claim-next`, token: daemonToken, tls: true },
    ]);
    await expect.poll(async () => (await run(["status"])).stdout).toContain("running");
    expect((await run(["stop"])).stdout).toContain("Sent stop signal");
    const result = await runStart;
    expect(result.code).toBe(0);
    expect(result.stdout + logs()).toMatch(/Daemon running/);
    expectNoSecrets(result.stdout + result.stderr + logs());
    expect(readFileSync(dataFile(), "utf8")).toBe(saved);
    await expect.poll(() => existsSync(pidFile())).toBe(false);
    expect(requests.map(({ path }) => path)).not.toContain("/sink");
  } finally {
    if (existsSync(pidFile())) await run(["stop"]);
    await runStart;
  }
});
