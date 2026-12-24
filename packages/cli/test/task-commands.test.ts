/**
 * Epoch mutation guard — CLI `--execution-token` threading (F2).
 *
 * Meaningful command→HTTP payload tests for the four bundled agent-client
 * mutations (`orcy task start/submit/release/fail`):
 *   - `--execution-token` value lands in the body VERBATIM, field spelled
 *     exactly `executionToken` (no kebab-case leak, no undefined-serialize)
 *   - flag missing → field ABSENT from the payload (start sends NO body at
 *     all — the route's historical no-body shape); the server then 409s
 *     tokened tasks (surfaced as the CLI's API error), never a silent pass
 *   - no other body fields are disturbed
 */
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { ApiClientError } from "@orcy/shared";

const mockPost = vi.hoisted(() => vi.fn());
const mockPatch = vi.hoisted(() => vi.fn());
const writeSyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeSync: (...args: [number, string]) => writeSyncMock(...args) ?? actual.writeSync(...(args as [any, any])),
  };
});

vi.mock("../src/client.js", () => ({
  api: {
    get: vi.fn(),
    post: mockPost,
    put: vi.fn(),
    patch: mockPatch,
    delete: vi.fn(),
  },
}));

import { createProgram as createRootProgram } from "../src/program.js";

function createProgram() {
  const program = createRootProgram();
  program.exitOverride();
  return program;
}

class Exited extends Error {}

/** Runs one invocation to completion. The CLI exits on failure, so the exit is captured as a marker. */
async function runArgv(argv: string[]) {
  let exited = false;
  // Collected per invocation: a second run re-spies the same console method.
  const stdout: unknown[] = [];
  const stderr: unknown[] = [];
  vi.spyOn(process, "exit").mockImplementation((() => {
    exited = true;
    throw new Exited();
  }) as never);
  vi.spyOn(console, "log").mockImplementation((...lines: unknown[]) => { stdout.push(...lines); });
  vi.spyOn(console, "error").mockImplementation((...lines: unknown[]) => { stderr.push(...lines); });
  writeSyncMock.mockReset().mockImplementation((fd: number, text: string) => {
    if (fd !== 2) return undefined;
    stderr.push(text.replace(/\n$/, ""));
    return Buffer.byteLength(text);
  });
  try {
    await createProgram().parseAsync(["node", "orcy", ...argv]);
  } catch (err) {
    if (!(err instanceof Exited)) throw err;
  }
  return { exited, stdout, stderr };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPost.mockResolvedValue({ task: { id: "t" } });
  mockPatch.mockResolvedValue({ task: { id: "t" } });
});

describe("orcy task start — execution token payload", () => {
  it("no flag → NO body at all (no Content-Type wire shape)", () => {
    createProgram().parse(["node", "orcy", "task", "start", "task-1"]);
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [path, body] = mockPost.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1/start");
    expect(body).toBeUndefined();
  });

  it("--execution-token → verbatim single-field body, exact spelling", () => {
    createProgram().parse([
      "node",
      "orcy",
      "task",
      "start",
      "task-1",
      "--execution-token",
      "tok-abc-123",
    ]);
    const [path, body] = mockPost.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1/start");
    expect(body).toEqual({ executionToken: "tok-abc-123" });
  });
});

describe("orcy task submit — execution token payload", () => {
  it("no flag → no executionToken key in the payload", () => {
    createProgram().parse(["node", "orcy", "task", "submit", "task-1", "--result", "done"]);
    const [path, body] = mockPost.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1/submit");
    expect(body).toEqual({ result: "done", artifacts: [] });
    expect("executionToken" in body).toBe(false);
  });

  it("--execution-token → verbatim alongside result/artifacts", () => {
    createProgram().parse([
      "node",
      "orcy",
      "task",
      "submit",
      "task-1",
      "--result",
      "done",
      "--execution-token",
      "tok-abc-123",
    ]);
    const [, body] = mockPost.mock.calls[0];
    expect(body).toEqual({ result: "done", artifacts: [], executionToken: "tok-abc-123" });
  });
});

describe("orcy task release — execution token payload", () => {
  it("no flag → no executionToken key", () => {
    createProgram().parse(["node", "orcy", "task", "release", "task-1", "--reason", "blocked"]);
    const [path, body] = mockPost.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1/release");
    expect(body).toEqual({ reason: "blocked" });
    expect("executionToken" in body).toBe(false);
  });

  it("--execution-token → verbatim alongside reason", () => {
    createProgram().parse([
      "node",
      "orcy",
      "task",
      "release",
      "task-1",
      "--reason",
      "blocked",
      "--execution-token",
      "tok-abc-123",
    ]);
    const [, body] = mockPost.mock.calls[0];
    expect(body).toEqual({ reason: "blocked", executionToken: "tok-abc-123" });
  });
});

describe("orcy task fail — execution token payload", () => {
  it("no flag → no executionToken key", () => {
    createProgram().parse(["node", "orcy", "task", "fail", "task-1", "stuck"]);
    const [path, body] = mockPost.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1/fail");
    expect(body).toEqual({ reason: "stuck" });
    expect("executionToken" in body).toBe(false);
  });

  it("--execution-token → verbatim alongside reason", () => {
    createProgram().parse([
      "node",
      "orcy",
      "task",
      "fail",
      "task-1",
      "stuck",
      "--execution-token",
      "tok-abc-123",
    ]);
    const [, body] = mockPost.mock.calls[0];
    expect(body).toEqual({ reason: "stuck", executionToken: "tok-abc-123" });
  });

  it("empty-string token is forwarded verbatim (client decides, CLI never guesses)", () => {
    createProgram().parse([
      "node",
      "orcy",
      "task",
      "fail",
      "task-1",
      "stuck",
      "--execution-token",
      "",
    ]);
    const [, body] = mockPost.mock.calls[0];
    expect(body).toEqual({ reason: "stuck", executionToken: "" });
  });
});

describe("orcy task update — positional --version is the task version", () => {
  it("sends --version 3 as the optimistic locking version, not the CLI version", () => {
    createProgram().parse([
      "node",
      "orcy",
      "task",
      "update",
      "task-1",
      "--description",
      "d",
      "--version",
      "3",
    ]);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    const [path, body] = mockPatch.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1");
    expect(body).toEqual({ description: "d", version: 3 });
  });

  it("handles the root --version when no subcommand claims it", () => {
    const program = createProgram();
    let version = "";
    program.exitOverride();
    program.configureOutput({ writeOut: (str) => { version += str; } });
    expect(() => program.parse(["node", "orcy", "--version"])).toThrow();
    expect(version.trim()).toBe("1.0.0");
  });
});

describe("orcy task approve — review decision command", () => {
  it("calls POST /api/tasks/:id/approve with empty-object body; no reviewerId in body", () => {
    createProgram().parse(["node", "orcy", "task", "approve", "task-1"]);
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [path, body] = mockPost.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1/approve");
    expect(body).toEqual({});
  });
});

describe("orcy task reject — review decision command", () => {
  it("requires --reason flag; rejects invocation without it", () => {
    expect(() => {
      createProgram().parse(["node", "orcy", "task", "reject", "task-1"]);
    }).toThrow();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("calls POST /api/tasks/:id/reject with reason in body; no reviewerId spoofing", () => {
    createProgram().parse([
      "node",
      "orcy",
      "task",
      "reject",
      "task-1",
      "--reason",
      "Tests are failing",
    ]);
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [path, body] = mockPost.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1/reject");
    expect(body).toEqual({ reason: "Tests are failing" });
    expect("reviewerId" in body).toBe(false);
  });
});

/**
 * `create-in-mission` publishes through `POST /missions/:id/task-publications`
 * (#237). The served contract answers 202 for a settling Task and answers 200
 * both for a replayed Task and for a replayed refusal, so the CLI classifies
 * each answer itself. The real route is exercised by the API package's
 * `taskPublicationCliWire.test.ts`; these pin the payload and the branches a
 * live server cannot be talked into (the resumable 503s).
 */
describe("orcy task create-in-mission — publication payload and outcome reporting", () => {
  // Restores the process/console spies even when a test fails midway.
  afterEach(() => vi.restoreAllMocks());

  const run = (...args: string[]) =>
    runArgv(["task", "create-in-mission", "mission-1", "A task", ...args]);

  const served = (status: number, body: Record<string, unknown>) =>
    mockPost.mockRejectedValue(new ApiClientError(status, JSON.stringify(body)));
  const rateLimited = { error: "Too many requests", code: "RATE_LIMITED" };
  const validation = { error: "Validation failed", code: "VALIDATION_ERROR", details: { priority: "Invalid option" } };

  it("maps the supported options onto the publication body under a new attempt key per invocation", async () => {
    mockPost.mockResolvedValue({ outcome: "created", attemptId: "attempt-1", taskId: "task-1" });
    const options = [
      "--description", "d",
      "--priority", "high",
      "--domain", "backend",
      "--capabilities", "a, b",
      "--estimated-minutes", "90",
    ];
    await run(...options);
    await run(...options);

    const bodies = mockPost.mock.calls.map(([path, body]) => {
      expect(path).toBe("/api/missions/mission-1/task-publications");
      return body;
    });
    const [{ attemptKey: firstKey, ...input }, second] = bodies;
    expect(input).toEqual({
      title: "A task",
      description: "d",
      priority: "high",
      requiredDomain: "backend",
      requiredCapabilities: ["a", "b"],
      estimatedMinutes: 90,
    });
    expect(second.attemptKey).not.toBe(firstKey);

    await run("--attempt-key", "resume-1");
    expect(mockPost.mock.calls[2][1].attemptKey).toBe("resume-1");
  });

  it("trims a supplied --attempt-key, so a padded copy names the same attempt", async () => {
    // The server matches the key verbatim: an untrimmed copy would publish again.
    mockPost.mockRejectedValue(new ApiClientError(0, "fetch failed"));
    const result = await run("--attempt-key", "  resume-1\t");
    expect(mockPost.mock.calls[0][1].attemptKey).toBe("resume-1");
    expect(result.stderr).toEqual([
      outcomeUnknown,
      "Cannot connect to the Orcy API. Is the server running?",
    ]);
  });

  it.each([
    ["--attempt-key", ""],
    ["--attempt-key", "  "],
    ["--estimated-minutes", "abc"],
    ["--estimated-minutes", "0"],
    ["--estimated-minutes", "1.5"],
    ["--estimated-minutes", ""],
  ])("refuses %s %s before any request", async (flag, value) => {
    const result = await run(flag, value);
    expect(result.exited).toBe(true);
    expect(mockPost).not.toHaveBeenCalled();
    expect(result.stderr.join("\n")).toContain(flag === "--attempt-key" ? "must not be blank" : "must be a positive whole number");
  });

  it("prints a created or replayed Task; a settling one names the key that resumes it", async () => {
    const recovering = {
      outcome: "created",
      attemptId: "attempt-1",
      taskId: "task-1",
      recovering: true,
      recoveringState: "published_pending_observation",
    };
    mockPost.mockResolvedValue(recovering);
    const settling = await run("--attempt-key", "resume-1");
    expect(settling.exited).toBe(false);
    expect(JSON.parse(settling.stdout.join("\n"))).toEqual(recovering);
    expect(settling.stderr.join("\n")).toContain("--attempt-key resume-1");

    const replayed = { outcome: "replayed", attemptId: "attempt-1", taskId: "task-1" };
    mockPost.mockResolvedValue(replayed);
    const settled = await run();
    expect(settled.exited).toBe(false);
    expect(JSON.parse(settled.stdout.join("\n"))).toEqual(replayed);
    expect(settled.stderr).toEqual([]);
  });

  it.each([
    [403, { outcome: "vetoed", attemptId: "attempt-1", veto: { reason: "governance" } }, "Send corrected input under a new key: omit --attempt-key."],
    [422, { outcome: "rejected_validation", attemptId: "attempt-1", errors: [{ code: "x" }] }, "Send corrected input under a new key: omit --attempt-key."],
    [409, { outcome: "rejected_fingerprint", attemptId: "attempt-1", message: "m" }, "Send corrected input under a new key: omit --attempt-key."],
    // Resumable: the adapter re-prepares under the SAME key.
    [503, { outcome: "guard_mismatch", attemptId: "attempt-1", reasons: ["r"] }, "Retry with --attempt-key resume-1."],
    [503, { outcome: "governance_denied", attemptId: "attempt-1", kind: "k", reason: "r" }, "Retry with --attempt-key resume-1."],
  ])("reports the %i %s refusal with the key to reuse or replace", async (status, body, retry) => {
    served(status, body);
    const result = await run("--attempt-key", "resume-1");
    expect(result.exited).toBe(true);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join("\n")).toContain(JSON.stringify(body));
    expect(result.stderr.join("\n")).toContain(`created no Task. ${retry}`);
  });

  it("reports a replayed refusal, served as 200 without a Task, as a failure", async () => {
    mockPost.mockResolvedValue({ outcome: "replayed", attemptId: "attempt-1", veto: { reason: "governance" } });
    const result = await run("--attempt-key", "resume-1");
    expect(result.exited).toBe(true);
    expect(result.stdout).toEqual([]);
    expect(result.stderr.join("\n")).toContain('"reason":"governance"');
    expect(result.stderr.join("\n")).toContain("omit --attempt-key");
  });

  const outcomeUnknown =
    "The request failed before its outcome was known. Rerun the same command with --attempt-key " +
    "resume-1 to resume it; a new key can create a second Task.";
  const answeredWithRefusal =
    "To resend this exact input without creating a second Task, rerun the same command with " +
    "--attempt-key resume-1.";

  it.each([
    [0, "fetch failed", "Cannot connect to the Orcy API. Is the server running?"],
    [
      408,
      "Request to /api/missions/mission-1/task-publications timed out after 30000ms",
      "Client error: Request to /api/missions/mission-1/task-publications timed out after 30000ms",
    ],
    [500, "Internal Server Error", "Server error. Check the Orcy server logs."],
  ])("names the attempt key when a %i failure leaves the outcome unknown", async (status, message, reported) => {
    mockPost.mockRejectedValue(new ApiClientError(status, message));
    const result = await run("--attempt-key", "resume-1");
    expect(result.exited).toBe(true);
    expect(result.stderr).toEqual([outcomeUnknown, reported]);
  });

  it("names the attempt key when a success body cannot be read", async () => {
    // The shared client rejects with the raw decode error, outside its own error type.
    mockPost.mockRejectedValue(new SyntaxError('Unexpected token "o", "not json" is not valid JSON'));
    const result = await run("--attempt-key", "resume-1");
    expect(result.exited).toBe(true);
    expect(result.stderr).toEqual([
      outcomeUnknown,
      'Unexpected token "o", "not json" is not valid JSON',
    ]);
  });

  // The API answers `VALIDATION_ERROR` whether its schema refused the input or a
  // database constraint refused the request. Neither is blamed on the caller's
  // input, and neither line suggests an exact resend as the remedy.
  it.each([
    ["schema", 400, validation],
    [
      "database constraint",
      400,
      {
        error: "Referenced resource does not exist",
        code: "VALIDATION_ERROR",
        details: { sqliteCode: "SQLITE_CONSTRAINT_FOREIGNKEY" },
      },
    ],
  ])("points at the reported problem when the API rejects a request (%s, %i)", async (_refusal, status, body) => {
    served(status, body);
    const result = await run("--attempt-key", "resume-1");
    expect(result.exited).toBe(true);
    expect(result.stderr).toEqual([
      "The API rejected this request as invalid; correct the reported problem before rerunning. " +
        "To resend it exactly as given, rerun the same command with --attempt-key resume-1.",
      `Client error: ${JSON.stringify(body)}`,
    ]);
  });

  // The client reports only its last attempt, so a 4xx cannot show that an
  // earlier attempt published nothing. The message stays, and no claim is made.
  it.each([
    [401, { error: "Unauthorized", code: "UNAUTHORIZED" }, "Authentication failed. Check that ORCY_API_KEY is set correctly."],
    [403, { error: "Forbidden", code: "FORBIDDEN" }, "Permission denied."],
    [404, { error: "Not found", code: "NOT_FOUND" }, "Resource not found. Check the IDs you provided."],
    [429, rateLimited, `Client error: ${JSON.stringify(rateLimited)}`],
  ])("keeps the ordinary %i message and the attempt key", async (status, body, reported) => {
    served(status, body);
    const result = await run("--attempt-key", "resume-1");
    expect(result.exited).toBe(true);
    expect(result.stderr).toEqual([answeredWithRefusal, reported]);
  });
});

/**
 * `orcy task update` distinguishes an omitted option from an explicit clear:
 * `--description ''` sends an empty description and `--capabilities ''` sends
 * an empty capabilities array, while an omitted option sends no field at all.
 * The served schema and repository already accept both empty values; only the
 * CLI payload construction dropped them.
 */
describe("orcy task update — explicit clear payload", () => {
  function updateBody(...args: string[]) {
    createProgram().parse(["node", "orcy", "task", "update", "task-1", ...args]);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    const [path, body] = mockPatch.mock.calls[0];
    expect(path).toBe("/api/tasks/task-1");
    return body;
  }

  it("sends an empty description for an explicit clear", () => {
    expect(updateBody("--description", "")).toEqual({ description: "" });
  });

  it("sends an empty capabilities array for an explicit clear", () => {
    expect(updateBody("--capabilities", "")).toEqual({ requiredCapabilities: [] });
  });

  it("sends both fields when both are explicitly cleared", () => {
    expect(updateBody("--description", "", "--capabilities", "")).toEqual({
      description: "",
      requiredCapabilities: [],
    });
  });

  it("sends a nonempty replacement description verbatim", () => {
    expect(updateBody("--description", "New description")).toEqual({
      description: "New description",
    });
  });

  it("still sends comma-separated capabilities as a trimmed list", () => {
    expect(updateBody("--capabilities", "typescript, postgresql")).toEqual({
      requiredCapabilities: ["typescript", "postgresql"],
    });
  });

  it("omits description and capabilities when their options are omitted", () => {
    const body = updateBody("--title", "Updated title");
    expect(body).toEqual({ title: "Updated title" });
    expect("description" in body).toBe(false);
    expect("requiredCapabilities" in body).toBe(false);
  });
});

/**
 * `orcy task update` converts both numeric options with `Number(...)`. A null
 * estimate is accepted by the served schema and would clear the stored value;
 * a null version is rejected. An unparsable value must be refused before the
 * PATCH body is built, as `create-in-mission` already does.
 */
describe("orcy task update — numeric options", () => {
  afterEach(() => vi.restoreAllMocks());

  const update = (...args: string[]) => runArgv(["task", "update", "task-1", ...args]);

  it.each([
    ["--estimated-minutes", "abc"],
    ["--estimated-minutes", "1.5"],
    ["--estimated-minutes", ""],
    ["--version", "abc"],
    ["--version", "1.5"],
    ["--version", ""],
    ["--version", " "],
  ])("refuses %s %s before any request", async (flag, value) => {
    const result = await update(flag, value);
    expect(mockPatch).not.toHaveBeenCalled();
    expect(result.exited).toBe(true);
    expect(result.stderr.join("\n")).toContain(
      flag === "--version" ? "--version must be a whole number" : "must be a positive whole number",
    );
  });

  it.each([
    ["--estimated-minutes", "30", { estimatedMinutes: 30 }],
    ["--version", "2", { version: 2 }],
  ])("sends %s %s as a number", async (flag, value, body) => {
    await update(flag, value);
    expect(mockPatch.mock.calls[0][1]).toEqual(body);
  });
});
