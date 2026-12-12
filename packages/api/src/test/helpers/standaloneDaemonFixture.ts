/**
 * Shared fixture for standalone-daemon wire tests (#411): a fault-injecting
 * proxy between a daemon and the API under test, and a Habitat whose sessions
 * run a fixture worker binary in a real scratch git worktree.
 */
import net from "node:net";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as habitatRepo from "../../repositories/habitat.js";
import * as columnRepo from "../../repositories/column.js";

const TERMINAL_SESSION_STATUSES = new Set(["completed", "failed", "released", "lost"]);

/** Delivery faults the proxy injects into terminal session PATCHes. */
export interface FaultPlan {
  /** `reject` answers 503 before the request reaches the API; `lose-ack` forwards it, waits for the commit, then drops the connection. */
  mode: "reject" | "lose-ack";
  count: number;
}

export interface DaemonFaultProxy {
  /** `${status}:${mode}` for every terminal PATCH the proxy faulted. */
  faults: string[];
  /** Every successful claim the proxy relayed, in order. */
  claims: Array<{ taskId: string; sessionId: string }>;
  /** `${status}:${httpStatus}` for every terminal PATCH the API itself answered, in order. */
  answers: string[];
  /** The body of every terminal PATCH the daemon sent, in order, faults included. */
  requests: Array<{ status: string; lastProgress?: unknown }>;
  arm(mode: FaultPlan["mode"], count?: number): void;
  readonly url: string;
  listen(): Promise<void>;
  close(): Promise<void>;
}

export function createDaemonFaultProxy(upstreamBaseUrl: string): DaemonFaultProxy {
  let plan: FaultPlan | undefined;
  const faults: string[] = [];
  const claims: Array<{ taskId: string; sessionId: string }> = [];
  const answers: string[] = [];
  const requests: Array<{ status: string; lastProgress?: unknown }> = [];
  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const method = incoming.method!;
      const url = incoming.url!;
      const status = body.length ? (JSON.parse(body.toString("utf8")) as { status?: string }).status : undefined;
      const terminal = method === "PATCH" && Boolean(status) && TERMINAL_SESSION_STATUSES.has(status!);
      let fault: FaultPlan["mode"] | undefined;
      if (terminal) requests.push({ status: status as string, lastProgress: (JSON.parse(body.toString("utf8")) as { lastProgress?: unknown }).lastProgress });
      if (terminal && plan && plan.count > 0) {
        fault = plan.mode;
        plan.count -= 1;
        faults.push(`${status}:${fault}`);
      }
      if (fault === "reject") {
        outgoing.writeHead(503).end();
        return;
      }
      const headers = new Headers();
      for (const name of ["x-daemon-token", "content-type"]) {
        const value = incoming.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const response = await fetch(upstreamBaseUrl + url, { method, headers, body: method === "GET" ? undefined : body });
      const bytes = Buffer.from(await response.arrayBuffer());
      if (terminal) answers.push(`${status}:${response.status}`);
      if (fault === "lose-ack") {
        outgoing.destroy();
        return;
      }
      if (method === "POST" && url.endsWith("/daemon/tasks/claim-next") && response.status === 200) {
        const { daemonSessionId, task } = JSON.parse(bytes.toString("utf8")) as { daemonSessionId: string; task: { id: string } };
        claims.push({ taskId: task.id, sessionId: daemonSessionId });
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(bytes);
    } catch {
      outgoing.destroy();
    }
  });
  return {
    faults,
    claims,
    answers,
    requests,
    arm(mode, count = 1) {
      plan = { mode, count };
    },
    get url() {
      return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    },
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface WorkerHabitat {
  habitatId: string;
  columnId: string;
  repoPath: string;
  adapterPath: string;
}

/**
 * Under `root` (a directory the caller owns and removes): a scratch git repo,
 * a fixture worker binary built from `workerSource`, and a Habitat whose
 * worktree settings point at the repo. Tests pass the binary as the agent's
 * CLI; the daemon then runs it through the real spawn path. The worker's
 * worktree is created beside the repo.
 */
export function createWorkerHabitat(name: string, workerSource: string, root: string): WorkerHabitat {
  const repoPath = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture"]);
  const adapterPath = join(root, "fixture-worker.cjs");
  writeFileSync(adapterPath, "#!/usr/bin/env node\n" + workerSource, { mode: 0o700 });
  chmodSync(adapterPath, 0o700);
  const habitatId = habitatRepo.createHabitat({ name }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "T", order: 0, requiresClaim: false }).id;
  habitatRepo.updateHabitat(habitatId, { gitWorktreeSettings: { repoPath, branchPrefix: "fixture/", autoCleanup: false } });
  return { habitatId, columnId, repoPath, adapterPath };
}

/**
 * Worker that prints one progress line, then exits with code 0 once the test
 * writes `exitMarker`. The line carries every secret the worker is given — the
 * agent key and the execution token in its prompt — as a leaky CLI might, so
 * tests can prove nothing persists them. The worker also copies the line to
 * `<exitMarker>.printed`. `line` is a JavaScript expression for the line and
 * `exitCode` is how the worker ends.
 */
export function waitingWorkerSource(
  exitMarker: string,
  line = '"working; key=" + process.env.ORCY_API_KEY + "; token=" + token.toUpperCase()',
  exitCode = 0,
): string {
  return [
    'const fs = require("node:fs");',
    `const marker = ${JSON.stringify(exitMarker)};`,
    'const token = (/Execution token \\(executionToken, present on start\\/submit\\/fail\\/release\\): ([0-9a-f-]{36})/.exec(process.argv.join(" ")) || [])[1];',
    `const line = ${line} + "\\n";`,
    'process.stdout.write(line);',
    'fs.writeFileSync(marker + ".printed", line);',
    `const wait = () => { if (fs.existsSync(marker)) process.exit(${exitCode}); setTimeout(wait, 20); };`,
    'wait();',
    '',
  ].join("\n");
}
