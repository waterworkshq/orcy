import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { delimiter, join } from "node:path";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { getWebhookSubscriptions } from "../services/webhookDispatcher.js";
import * as templateRepo from "../repositories/template.js";
import * as connectionRepo from "../repositories/integrationConnection.js";
import * as candidateRepo from "../repositories/externalIntakeCandidate.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as pluginManager from "../plugins/pluginManager.js";
import * as agentRepo from "../repositories/agent.js";
import * as taskRepo from "../repositories/taskCrud.js";
import { createOrganization } from "../repositories/organization.js";
import { createTeam } from "../repositories/team.js";
import { addMember } from "../repositories/teamMember.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import * as habitatRepo from "../repositories/habitat.js";
import { users } from "../db/schema/index.js";
import { assertBuiltCliReady } from "./helpers/builtCliReady.js";

const repoRoot = join(import.meta.dirname, "../../../..");
const username = "fixture-operator";
const editor = "fixture-editor";
const jwtSecret = randomBytes(32).toString("hex");
const password = randomBytes(18).toString("base64url");
let app: HttpRuntimeHandle;
let apiUrl: string;
let home: string;
let sessionHome: string;
let cliBin: string;
let nodeDir: string;
let agent: ReturnType<typeof agentRepo.createAgent>;
let serverLog = "";

beforeAll(async () => {
  assertBuiltCliReady();
  home = mkdtempSync(join(tmpdir(), "orcy-human-cli-"));
  nodeDir = join(home, "node-bin");
  mkdirSync(nodeDir);
  symlinkSync(process.execPath, join(nodeDir, "node"));
  const cliRoot = join(repoRoot, "packages/cli");
  const installRoot = join(home, ".orcy");
  const installedPackage = join(installRoot, "node_modules/@orcy/cli");
  mkdirSync(installedPackage, { recursive: true });
  const execSetup = promisify(execFile);
  const signal = AbortSignal.timeout(90_000);
  // `@orcy/cli` is rebuilt once before workers spawn by `ensureApiTestBuildGlobalSetup.ts`.
  await execSetup("corepack", ["pnpm", "pack", "--pack-destination", home], { cwd: cliRoot, signal });
  const tarball = readdirSync(home).find((name) => name.endsWith(".tgz"))!;
  await execSetup("tar", ["-xzf", join(home, tarball), "-C", installedPackage, "--strip-components=1"], { signal });
  symlinkSync(join(cliRoot, "node_modules"), join(installedPackage, "node_modules"), "dir");
  const shimModule = join(repoRoot, "packages/installer/src/path-shim.ts");
  await execSetup(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { createShims } from ${JSON.stringify(shimModule)};
    createShims({ binDir: ${JSON.stringify(join(installRoot, "bin"))} }, ["cli"]);
  `], { cwd: join(repoRoot, "packages/api"), env: { HOME: home, PATH: process.env.PATH }, signal });
  cliBin = join(installRoot, "bin/orcy");

  await initTestDb();
  setJwtSecret(jwtSecret);
  getDb().insert(users).values({
    id: "fixture-operator-id",
    username,
    passwordHash: await bcrypt.hash(password, 4),
    role: "admin",
  }).run();
  getDb().insert(users).values({
    id: "fixture-editor-id",
    username: editor,
    passwordHash: await bcrypt.hash(password, 4),
    role: "editor",
  }).run();
  agent = agentRepo.createAgent({ name: "operator wire agent", type: "claude-code", domain: "fullstack", capabilities: [] });
  app = await createHttpApplication({
    logger: {
      level: "info",
      stream: new Writable({
        write(chunk, _encoding, done) {
          serverLog += String(chunk);
          done();
        },
      }),
    },
  });
  await app.installPluginRoutes([]);
  await app.finalize();
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  await app.listen({ port, host: "127.0.0.1" });
  apiUrl = `http://127.0.0.1:${port}`;
}, 120_000);

beforeEach(() => {
  sessionHome = mkdtempSync(join(home, "session-home-"));
  const runtimeHome = join(sessionHome, ".orcy");
  mkdirSync(runtimeHome);
  // Orcy's installer can create this directory under a cooperative umask.
  chmodSync(runtimeHome, 0o775);
});

afterAll(async () => {
  await app?.close();
  await closeDb();
  if (home) rmSync(home, { recursive: true, force: true });
});

function cli(
  args: string[],
  options: { stdin?: string; env?: Record<string, string>; onStderr?: (output: string) => void } = {},
) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(cliBin, args, {
      cwd: sessionHome,
      env: { PATH: nodeDir, HOME: sessionHome, ORCY_API_URL: apiUrl, ...options.env },
      timeout: 8_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: Number(error?.code ?? 0), stdout, stderr });
    });
    if (options.onStderr) {
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        options.onStderr?.(stderr);
      });
    }
    child.stdin?.end(options.stdin);
  });
}

function login(account = username, secret = password, url = apiUrl) {
  return cli(["auth", "login", account, "--password-stdin"], {
    stdin: secret + "\n",
    env: { ORCY_API_URL: url },
  });
}

function humanRead(account = username, env?: Record<string, string>) {
  return cli(["habitat", "list", "--as", account], { env });
}

function storedSession() {
  const directory = join(sessionHome, ".orcy-human-sessions");
  const [name] = readdirSync(directory);
  const file = join(directory, name);
  return { directory, file, token: JSON.parse(readFileSync(file, "utf8")) as string };
}

it("isolates sign-in, expiry, recovery, and local sign-out by API and account", async () => {
  const help = await cli(["auth", "login", "--help"]);
  expect(help).toMatchObject({ code: 0, stderr: "" });
  expect(help.stdout).toContain("--password-stdin");
  expect(help.stdout).not.toContain("--password <");
  expect(help.stdout).not.toContain(password);
  const success = await login();
  expect(success).toMatchObject({ code: 0, stderr: "" });
  expect(success.stdout).toContain("Signed in");
  const { directory, file, token } = storedSession();
  expect(success.stdout + success.stderr).not.toContain(password);
  expect(success.stdout + success.stderr).not.toContain(token);
  expect(serverLog).toContain("Server listening");
  expect(serverLog).not.toContain(password);
  expect(serverLog).not.toContain(token);
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(sessionHome, ".orcy")).mode & 0o777).toBe(0o775);
  const claims = jwt.verify(token, jwtSecret) as jwt.JwtPayload;
  expect(claims.exp! - claims.iat!).toBe(24 * 60 * 60);

  const wrongSecret = "wrong-synthetic-password";
  const failedLogin = await login(username, wrongSecret);
  expect(failedLogin.stderr).toContain("Check your Orcy username and password");
  expect(failedLogin.stdout + failedLogin.stderr).not.toContain(wrongSecret);
  expect(serverLog).not.toContain(wrongSecret);
  expect(storedSession().token).toBe(token);
  expect((await humanRead(username, { ORCY_API_KEY: "invalid-agent-credential" })).code).toBe(0);
  expect(serverLog).not.toContain(token);
  expect((await humanRead(editor, { ORCY_API_KEY: agent.plainApiKey })).stderr).toContain("No human session");

  const otherApi = apiUrl.replace("127.0.0.1", "localhost");
  expect((await humanRead(username, { ORCY_API_URL: otherApi, ORCY_API_KEY: agent.plainApiKey })).stderr)
    .toContain("No human session");

  const oldToken = jwt.sign({ sub: claims.sub, username, role: "admin" }, jwtSecret, {
    expiresIn: -60, issuer: "orcy",
  });
  writeFileSync(file, JSON.stringify(oldToken));
  expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${oldToken}` } })).statusCode).toBe(401);
  const expired = await humanRead(username, { ORCY_API_KEY: agent.plainApiKey });
  expect(expired.code).toBe(1);
  expect(expired.stderr).toContain("Human session expired");
  expect(expired.stdout + expired.stderr).not.toContain(oldToken);
  expect((await login()).code).toBe(0);
  const recovered = storedSession().token;
  expect((await humanRead()).code).toBe(0);
  expect((await login(editor)).code).toBe(0);
  expect((await login(username, password, otherApi)).code).toBe(0);

  const logout = await cli(["auth", "logout", username]);
  expect(logout).toMatchObject({ code: 0, stderr: "" });
  expect(logout.stdout).toContain("Signed out locally");
  expect(logout.stdout).not.toContain(recovered);
  expect(existsSync(file)).toBe(false);
  expect((await humanRead()).stderr).toContain("No human session");
  expect((await humanRead(editor)).code).toBe(0);
  expect((await humanRead(username, { ORCY_API_URL: otherApi })).code).toBe(0);

  const headers = { authorization: `Bearer ${recovered}` };
  expect((await app.inject({ method: "POST", url: "/api/auth/logout", headers })).statusCode).toBe(200);
  expect((await app.inject({ method: "GET", url: "/api/auth/me", headers })).statusCode).toBe(200);
}, 20_000);

it("updates only name and description through the served Habitat PATCH", async () => {
  const habitat = habitatRepo.createHabitat({ name: "before", description: "clear this" });
  expect((await login()).code).toBe(0);
  const updated = await cli([
    "habitat", "update-settings", habitat.id, "--as", username,
    "--name", "after", "--description", "",
  ]);
  expect(updated).toMatchObject({ code: 0, stderr: "" });
  expect(habitatRepo.getHabitatById(habitat.id)).toMatchObject({ name: "after", description: "" });
});

it("creates and lists only the requested Habitat's webhook and omits its secrets", async () => {
  expect((await login()).code).toBe(0);
  const habitat = habitatRepo.createHabitat({ name: "webhook target" });
  const other = habitatRepo.createHabitat({ name: "other webhook target" });
  const webhookUrl = "http://127.0.0.1:1/private-webhook-url";
  vi.stubEnv("ORCY_SSRF_ALLOWLIST", "127.0.0.1");
  try {
    for (const target of [other, habitat]) {
      const result = await cli([
        "admin", "create-webhook", target.id, target.name, webhookUrl,
        "--events", "task.created,task.completed", "--as", username,
      ]);
      expect(result).toMatchObject({ code: 0, stderr: "" });
      const [stored] = getWebhookSubscriptions(target.id);
      expect(stored).toMatchObject({ habitatId: target.id, url: webhookUrl, events: ["task.created", "task.completed"] });
      expect(result.stdout).not.toContain(stored.secret);
      expect(result.stdout).not.toContain(webhookUrl);
    }
    const list = await cli(["admin", "list-webhooks", habitat.id, "--as", username]);
    expect(list).toMatchObject({ code: 0, stderr: "" });
    const [created] = getWebhookSubscriptions(habitat.id);
    expect(JSON.parse(list.stdout)).toEqual([expect.objectContaining({ id: created.id, habitatId: habitat.id })]);
    expect(list.stdout).not.toContain(webhookUrl);
    expect(await cli(["admin", "delete-webhook", created.id, "--as", username])).toMatchObject({ code: 0 });
    expect(getWebhookSubscriptions(habitat.id)).toEqual([]);
    expect(getWebhookSubscriptions(other.id)).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("requires name and title pattern, and stores the optional template domain", async () => {
  expect((await login()).code).toBe(0);
  const habitat = habitatRepo.createHabitat({ name: "template target" });
  const command = ["admin", "create-template", habitat.id, "Fixture template", "--as", username];
  const incomplete = await cli(command);
  expect(incomplete.code).toBe(1);
  expect(incomplete.stderr).toContain("--title-pattern");
  const created = await cli([...command, "--title-pattern", "Fix: {title}", "--domain", "backend"]);
  expect(created).toMatchObject({ code: 0, stderr: "" });
  const stored = templateRepo.getTemplatesByHabitatId(habitat.id).find((row) => row.habitatId === habitat.id)!;
  expect(stored).toMatchObject({ name: "Fixture template", titlePattern: "Fix: {title}", requiredDomain: "backend" });
  const list = await cli(["admin", "list-templates", habitat.id, "--as", username]);
  expect(JSON.parse(list.stdout).templates.map((value: { id: string }) => value.id)).toContain(stored.id);
  expect(await cli(["admin", "delete-template", stored.id, "--as", username])).toMatchObject({ code: 0 });
  expect(templateRepo.getTemplateById(stored.id)).toBeNull();
});

it("syncs and disconnects an integration and promotes and ignores intake with human authority", async () => {
  expect((await login()).code).toBe(0);
  const habitat = habitatRepo.createHabitat({ name: "integration target" });
  columnRepo.createColumn({ habitatId: habitat.id, name: "todo" });
  const connection = connectionRepo.create({
    habitatId: habitat.id, provider: "linear", name: "fixture", authMethod: "api_key",
    accessToken: "synthetic-provider-token", createdBy: "fixture-operator-id",
  });
  const candidate = (externalId: string) => candidateRepo.create({
    connectionId: connection.id, habitatId: habitat.id, provider: "linear", externalId,
    externalKey: externalId, externalUrl: "http://127.0.0.1:1/intake",
    sourceTitle: `Fixture intake ${externalId}`,
  });
  const toPromote = candidate("FIX-1");
  const toIgnore = candidate("FIX-2");
  const pluginDir = mkdtempSync(join(home, "providers-"));
  writeFileSync(join(pluginDir, "fixture-provider.mjs"), `
    export default {
      manifest: {
        id: "fixture-provider", version: "1.0.0", description: "Synthetic local provider",
        contributions: [{
          kind: "integrationProvider", scope: "system", provider: "linear",
          label: "Fixture", authMethods: ["api_key"], requires: [],
        }],
      },
      providers: { linear: { listIssues: async () => [], getIssue: async () => null } },
    };
  `);
  pluginManager.setPluginDirectory(pluginDir);
  await pluginManager.loadPlugins(["fixture-provider"]);
  try {
    expect(pluginManager.getLoadedPlugins()).toMatchObject([{ id: "fixture-provider", version: "1.0.0" }]);
    expect(pluginManager.getProviderAdapter("linear")).not.toBeNull();
    const sync = await cli(["integrations", "sync", connection.id, "--as", username]);
    expect(sync).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(sync.stdout)).toMatchObject({ status: "success" });
    expect(connectionRepo.getById(connection.id)).toMatchObject({ lastSyncStatus: "success" });
    const promoted = await cli(["integrations", "promote", toPromote.id, "--as", username]);
    expect(promoted).toMatchObject({ code: 0, stderr: "" });
    const promotedCandidate = candidateRepo.getById(toPromote.id)!;
    expect(promotedCandidate.reviewStatus).toBe("promoted");
    expect(missionRepo.getMissionById(promotedCandidate.promotedMissionId!)).toMatchObject({
      habitatId: habitat.id, title: toPromote.sourceTitle, createdBy: "fixture-operator-id",
    });
    expect(await cli(["integrations", "ignore", toIgnore.id, "--as", username])).toMatchObject({ code: 0 });
    expect(candidateRepo.getById(toIgnore.id)?.reviewStatus).toBe("ignored");
    expect(await cli(["integrations", "disconnect", connection.id, "--as", username])).toMatchObject({ code: 0 });
    expect(connectionRepo.getById(connection.id)?.enabled).toBe(false);
  } finally {
    pluginManager.resetPlugins();
  }
});

it("starts Linear OAuth and opens a browser without contacting Linear", async () => {
  expect((await login()).code).toBe(0);
  const habitat = habitatRepo.createHabitat({ name: "OAuth target" });
  const browserDir = mkdtempSync(join(home, "browser-"));
  const receipt = join(browserDir, "receipt.json");
  const browser = process.platform === "darwin" ? "open" : "xdg-open";
  writeFileSync(join(browserDir, browser), `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const url = new URL(process.argv[2]);
const callback = new URL(url.searchParams.get("redirect_uri"));
if (callback.href !== "http://127.0.0.1:17530/callback") process.exit(1);
writeFileSync(process.env.TEST_BROWSER_RECEIPT, JSON.stringify({
  host: url.host, path: url.pathname, pkce: url.searchParams.get("code_challenge_method"),
  hasChallenge: Boolean(url.searchParams.get("code_challenge")),
}));
callback.searchParams.set("error", "synthetic-provider-error");
callback.searchParams.set("state", url.searchParams.get("state"));
fetch(callback).then((result) => { if (result.status !== 200) process.exitCode = 1; });
`, { mode: 0o700 });
  const result = await cli(["integrations", "connect", habitat.id, "linear", "--as", username], {
    env: { PATH: [browserDir, nodeDir].join(delimiter), TEST_BROWSER_RECEIPT: receipt },
  });
  expect(result.stdout).toContain("Opening browser for linear authorization");
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
    host: "linear.app", path: "/oauth/authorize", pkce: "S256", hasChallenge: true,
  });
  expect(result).toMatchObject({ code: 1 });
  expect(result.stderr).toContain("authorization was cancelled or denied");
  expect(result.stdout + result.stderr).not.toContain("synthetic-provider-error");
});

it("offers manual OAuth authorization when the browser launcher fails", async () => {
  expect((await login()).code).toBe(0);
  const habitat = habitatRepo.createHabitat({ name: "manual OAuth target" });
  const browserDir = mkdtempSync(join(home, "failing-browser-"));
  const attempts = join(browserDir, "attempts");
  const browser = process.platform === "darwin" ? "open" : "xdg-open";
  writeFileSync(join(browserDir, browser), `#!${process.execPath}
require("node:fs").appendFileSync(process.env.TEST_BROWSER_ATTEMPTS, "launch\\n");
process.exitCode = 1;
`, { mode: 0o700 });
  const env = {
    PATH: [browserDir, nodeDir].join(delimiter),
    TEST_BROWSER_ATTEMPTS: attempts,
  };
  const command = ["integrations", "connect", habitat.id, "linear", "--as", username];
  const unavailable = await cli(command, { env });
  expect(unavailable.code).toBe(1);
  expect(unavailable.stderr).toContain("--no-browser");
  expect(unavailable.stdout + unavailable.stderr).not.toContain("state=");
  expect(readFileSync(attempts, "utf8")).toBe("launch\n");

  const urlReady = Promise.withResolvers<string>();
  const running = cli([...command, "--no-browser"], {
    env,
    onStderr: (stderr) => {
      const url = stderr.match(/^(https:\/\/[^\s]+)\r?\n/m)?.[1];
      if (url) urlReady.resolve(url);
    },
  });
  const authorization = new URL(await Promise.race([
    urlReady.promise,
    running.then(() => { throw new Error("Manual OAuth ended before printing an authorization URL"); }),
  ]));
  expect(authorization.origin).toBe("https://linear.app");
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  expect(callback.href).toBe("http://127.0.0.1:17530/callback");
  callback.searchParams.set("error", "access_denied");
  expect((await fetch(callback)).status).toBe(400);
  const state = authorization.searchParams.get("state")!;
  callback.searchParams.set("state", "x".repeat(state.length));
  expect((await fetch(callback)).status).toBe(400);
  callback.searchParams.set("state", state);
  expect((await fetch(callback)).status).toBe(200);
  const result = await running;
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("authorization was cancelled or denied");
  expect(readFileSync(attempts, "utf8")).toBe("launch\n");
}, 15_000);

it("honors Habitat membership and administrator limits with an agent key present", async () => {
  expect((await login()).code).toBe(0);
  expect((await login(editor)).code).toBe(0);
  const organization = createOrganization({ name: "Wire proof", slug: "wire-proof" });
  const team = createTeam({ organizationId: organization.id, name: "Operators", slug: "operators" });
  addMember({ teamId: team.id, userId: "fixture-editor-id" });
  const habitat = habitatRepo.createHabitat({ name: "team Habitat", teamId: team.id });
  const options = { env: { ORCY_API_KEY: agent.plainApiKey } };
  const connection = connectionRepo.create({
    habitatId: habitat.id, provider: "linear", name: "private fixture", authMethod: "api_key",
    createdBy: "fixture-editor-id",
  });

  const denied = [
    ["habitat", "get-settings", habitat.id, "--as", username],
    ["habitat", "update-settings", habitat.id, "--name", "denied", "--as", username],
    ["integrations", "connect", habitat.id, "linear", "--as", username],
    ["integrations", "disconnect", connection.id, "--as", username],
    ["admin", "list-webhooks", habitat.id, "--as", editor],
  ];
  for (const command of denied) {
    const result = await cli(command, options);
    expect(result.code, command.slice(0, 2).join(" ")).toBe(1);
    expect(result.stderr).toContain("Permission denied");
    expect(result.stdout).not.toContain("Opening browser");
  }
  expect(habitatRepo.getHabitatById(habitat.id)?.name).toBe("team Habitat");
  expect(connectionRepo.getById(connection.id)?.enabled).toBe(true);

  const edited = await cli([
    "habitat", "update-settings", habitat.id, "--name", "changed", "--as", editor,
  ], { env: { ORCY_API_KEY: "invalid-agent-key" } });
  expect(edited).toMatchObject({ code: 0, stderr: "" });
  expect(habitatRepo.getHabitatById(habitat.id)?.name).toBe("changed");
}, 20_000);

it("preserves agent listing, intake reads, and the batch actor boundary", async () => {
  expect((await login()).code).toBe(0);
  const habitat = habitatRepo.createHabitat({ name: "agent control" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "todo" });
  const mission = missionRepo.createMission({
    habitatId: habitat.id, columnId: column.id, title: "Batch control", createdBy: "fixture-operator-id",
  });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Assign me", createdBy: "fixture-operator-id" });
  const toDelete = taskRepo.createTask({ missionId: mission.id, title: "Delete me", createdBy: "fixture-operator-id" });
  const connection = connectionRepo.create({
    habitatId: habitat.id, provider: "linear", name: "Agent control", authMethod: "api_key",
    accessToken: "synthetic-provider-credential", createdBy: "fixture-operator-id",
  });
  const candidate = candidateRepo.create({
    connectionId: connection.id, habitatId: habitat.id, provider: "linear", externalId: "agent-read",
    externalKey: "TEST-101", externalUrl: "http://127.0.0.1:1/candidate", sourceTitle: "Agent intake control",
  });
  const agentOptions = { env: { ORCY_API_KEY: agent.plainApiKey } };
  const reads = [
    { args: ["habitat", "get-settings", habitat.id], expected: habitat.id },
    { args: ["integrations", "list", habitat.id], expected: connection.id },
    { args: ["integrations", "intake", habitat.id, "--status", "new"], expected: candidate.id },
    { args: ["admin", "list-templates", habitat.id], expected: '"templates"' },
  ];
  for (const { args, expected } of reads) {
    const result = await cli(args, agentOptions);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain(expected);
    expect(result.stdout).not.toContain("synthetic-provider-credential");
  }
  const assign = ["admin", "batch-assign-tasks", habitat.id, task.id, agent.agent.id];
  expect((await cli(assign, agentOptions)).stderr).toContain("Permission denied");
  expect(taskRepo.getTaskById(task.id)?.assignedAgentId).toBeNull();
  const assigned = await cli([...assign, "--as", username], agentOptions);
  expect(assigned).toMatchObject({ code: 0, stderr: "" });
  expect(taskRepo.getTaskById(task.id)?.assignedAgentId).toBe(agent.agent.id);
  expect((await cli(["admin", "batch-set-priority", habitat.id, task.id, "critical"], agentOptions)).code).toBe(0);
  expect(taskRepo.getTaskById(task.id)?.priority).toBe("critical");
  expect((await cli(["admin", "batch-delete-tasks", habitat.id, toDelete.id], agentOptions)).code).toBe(0);
  expect(taskRepo.getTaskById(toDelete.id)).toBeNull();
}, 20_000);

async function withLoopback<T>(listener: RequestListener, action: (url: string) => Promise<T>) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    return await action(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it("never forwards a sign-in password to a redirected API", async () => {
  let originalRequests = 0;
  let redirectedRequests = 0;
  await withLoopback((_req, res) => {
    redirectedRequests++;
    res.writeHead(403).end(password);
  }, async (destination) => {
    await withLoopback((req, res) => {
      originalRequests++;
      req.resume();
      res.writeHead(307, { Location: destination + "/elsewhere" }).end(password);
    }, async (origin) => {
      const result = await login(username, password, origin);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Sign-in failed");
      expect(result.stdout + result.stderr).not.toContain(password);
    });
  });
  expect(originalRequests).toBe(1);
  expect(redirectedRequests).toBe(0);
});

it.each(["lost", "invalid JSON"] as const)("does not replay a human mutation after a committed response is %s", async (fault) => {
  const habitat = habitatRepo.createHabitat({ name: "before human patch" });
  const patchStatuses: number[] = [];
  await withLoopback(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const upstream = await fetch(new URL(req.url!, apiUrl), {
        method: req.method,
        headers: {
          ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
          "Content-Type": "application/json",
        },
        body: Buffer.concat(chunks).toString(),
      });
      const body = await upstream.text();
      if (req.method === "PATCH") {
        patchStatuses.push(upstream.status);
        if (fault === "lost") res.destroy();
        else res.writeHead(200, { "Content-Type": "application/json" }).end('{"token":' + password);
        return;
      }
      res.writeHead(upstream.status, { "Content-Type": "application/json" }).end(body);
    } catch {
      res.destroy();
    }
  }, async (url) => {
    expect((await login(username, password, url)).code).toBe(0);
    const result = await cli(["habitat", "update-settings", habitat.id, "--name", "committed", "--as", username],
      { env: { ORCY_API_URL: url } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("The write outcome is uncertain");
    expect(result.stderr).not.toContain(storedSession().token);
    expect(result.stderr).not.toContain(password);
  });
  expect(patchStatuses).toEqual([200]);
  expect(habitatRepo.getHabitatById(habitat.id)?.name).toBe("committed");
});

it("uses the candidate ID when a successful promotion receipt omits the Mission details", async () => {
  const habitat = habitatRepo.createHabitat({ name: "promotion receipt Habitat" });
  columnRepo.createColumn({ habitatId: habitat.id, name: "todo" });
  const connection = connectionRepo.create({
    habitatId: habitat.id, provider: "linear", name: "promotion fixture", authMethod: "api_key",
    createdBy: "fixture-operator-id",
  });
  const candidate = candidateRepo.create({
    connectionId: connection.id, habitatId: habitat.id, provider: "linear", externalId: "minimal-receipt",
    externalKey: "MIN-1", externalUrl: "http://127.0.0.1:1/intake", sourceTitle: "Minimal receipt",
  });
  const promotionStatuses: number[] = [];
  await withLoopback(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const upstream = await fetch(new URL(req.url!, apiUrl), {
        method: req.method,
        headers: {
          ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
          ...(chunks.length ? { "Content-Type": "application/json" } : {}),
        },
        body: chunks.length ? Buffer.concat(chunks).toString() : undefined,
      });
      const body = await upstream.text();
      const isPromotion = req.url?.endsWith("/promote");
      if (isPromotion) promotionStatuses.push(upstream.status);
      res.writeHead(upstream.status, { "Content-Type": "application/json" })
        .end(isPromotion && upstream.ok ? "{}" : body);
    } catch {
      res.destroy();
    }
  }, async (url) => {
    expect((await login(username, password, url)).code).toBe(0);
    const result = await cli(["integrations", "promote", candidate.id, "--as", username], {
      env: { ORCY_API_URL: url },
    });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain(candidate.id);
  });
  expect(promotionStatuses).toEqual([201]);
  expect(candidateRepo.getById(candidate.id)?.reviewStatus).toBe("promoted");
});
