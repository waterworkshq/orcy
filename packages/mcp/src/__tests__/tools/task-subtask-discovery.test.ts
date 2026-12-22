/**
 * Issue #447 — Subtask completion discovery.
 *
 * Both MCP skill copies teach `action=update` with the optional
 * `subtaskCompleted` boolean, and the dispatch handler forwards it to the
 * Subtask update. The served `orcy_habitat_task` descriptor must advertise
 * that documented input and describe `subtaskId` for updating as well as
 * deleting, so clients that rely on `tools/list` can learn it.
 *
 * Two independent witnesses:
 *  1. REAL MCP stdio `tools/list` from the actual `src/index.ts` entrypoint —
 *     the registered surface, not a hand-built descriptor.
 *  2. Synthetic no-write dispatch through `TASK_DISPATCH_HANDLER` with the
 *     mock client — proves `true`/`false` forwarding, omission behavior, and
 *     that the other update/subtask paths stay intact, without any network or
 *     database write.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TASK_DISPATCH_HANDLER } from "../../tools/index.js";
import { createMockClient } from "../__fixtures__/mock-client.js";

const require = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "..",
);

const DOC_SURFACES: Array<[string, string]> = [
  ["docs/SKILL.md", readFileSync(path.join(REPO_ROOT, "docs/SKILL.md"), "utf8")],
  [
    "packages/installer/skills/orcy-mcp-usage/SKILL.md",
    readFileSync(path.join(REPO_ROOT, "packages/installer/skills/orcy-mcp-usage/SKILL.md"), "utf8"),
  ],
];

let client: Client;

beforeAll(async () => {
  client = new Client({ name: "task-subtask-discovery", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import",
        require.resolve("tsx"),
        fileURLToPath(new URL("../../index.ts", import.meta.url)),
      ],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        // tools/list never reaches the API; keep the client constructor inert.
        ORCY_API_URL: "http://127.0.0.1:9",
      },
      stderr: "pipe",
    }),
  );
});

afterAll(async () => {
  await client?.close();
});

/** Index just past the quoted string starting at `start` (handles backslash escapes). */
function skipString(text: string, start: number): number {
  const quote = text[start]!;
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === quote) return index + 1;
  }
  return text.length;
}

/** Content of the balanced `{...}` starting at `open`, ignoring braces inside strings. */
function objectBody(text: string, open: number): string | undefined {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(text, index) - 1;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return undefined;
}

/** Top-level object-literal keys, skipping nested brackets and quoted values. */
function topLevelKeys(body: string): string[] {
  const keys: string[] = [];
  let entryStart = 0;
  let depth = 0;
  const take = (end: number): void => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(body.slice(entryStart, end));
    if (match) keys.push(match[1]!);
    entryStart = end + 1;
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(body, index) - 1;
      continue;
    }
    if (char === "{" || char === "[" || char === "(") depth += 1;
    else if (char === "}" || char === "]" || char === ")") depth -= 1;
    else if (char === "," && depth === 0) take(index);
  }
  take(body.length);
  return keys;
}

/** Every `orcy_habitat_task({...})` call — single-line or multiline — whose top-level fields name completion. */
function subtaskCompletionExamples(markdown: string): string[] {
  const examples: string[] = [];
  for (const match of markdown.matchAll(/\borcy_habitat_task\s*\(/g)) {
    const openParen = match.index! + match[0].length - 1;
    const openBrace = markdown.indexOf("{", openParen);
    if (openBrace === -1) continue;
    const body = objectBody(markdown, openBrace);
    if (body === undefined || !topLevelKeys(body).includes("subtaskCompleted")) continue;
    const closeBrace = openBrace + body.length + 1;
    const closeParen = markdown.indexOf(")", closeBrace);
    if (closeParen === -1) continue;
    examples.push(markdown.slice(match.index, closeParen + 1));
  }
  return examples;
}

/** Top-level object-literal keys (identifier before a colon) in one example. */
function exampleKeys(block: string): string[] {
  const open = block.indexOf("{");
  if (open === -1) return [];
  const body = objectBody(block, open);
  return body === undefined ? [] : topLevelKeys(body);
}

describe("real registered MCP tools/list — subtask completion discovery", () => {
  async function taskProperties(): Promise<Record<string, Record<string, unknown>>> {
    const { tools } = await client.listTools();
    const task = tools.find((tool) => tool.name === "orcy_habitat_task");
    expect(task, "orcy_habitat_task must be registered on the served MCP surface").toBeDefined();
    return task!.inputSchema.properties as Record<string, Record<string, unknown>>;
  }

  it("advertises the documented optional boolean `subtaskCompleted`", async () => {
    const properties = await taskProperties();

    expect(properties.subtaskCompleted).toEqual({
      type: "boolean",
      description:
        "Mark a subtask as completed (true) or reopen it (false) (action=update; requires a nonblank subtaskId; rejected before any request together with `status` or `deleteSubtask` — send those as separate update calls)",
    });
    // Optional: not part of the global required list, and no value constraint.
    expect(properties.subtaskCompleted).not.toHaveProperty("enum");
  });

  it("describes `subtaskId` for completion updates as well as deletion", async () => {
    const properties = await taskProperties();

    expect(properties.subtaskId).toEqual({
      type: "string",
      description:
        "The UUID of the subtask (action=update with subtaskCompleted, action=delete-subtask)",
    });
  });

  it("keeps both fields optional at the descriptor boundary", async () => {
    const { tools } = await client.listTools();
    const task = tools.find((tool) => tool.name === "orcy_habitat_task")!;

    expect(task.inputSchema.required).toEqual(["action"]);
  });
});

describe("documented update-subtask examples match the served descriptor", () => {
  it.each(DOC_SURFACES)("%s teaches the served completion field", async (name, markdown) => {
    const examples = subtaskCompletionExamples(markdown);
    expect(examples.length, `${name} contains no documented subtask completion call`).toBeGreaterThan(0);

    const { tools } = await client.listTools();
    const served = (tools.find((tool) => tool.name === "orcy_habitat_task")!
      .inputSchema.properties ?? {}) as Record<string, unknown>;

    for (const example of examples) {
      expect(example).toContain('action: "update"');
      expect(example).toContain("subtaskId");
      expect(example).toContain("subtaskCompleted");
      const unknown = exampleKeys(example).filter((key) => !Object.hasOwn(served, key));
      expect(unknown, `${name} example names fields absent from tools/list: ${unknown.join(", ")}`).toEqual(
        [],
      );
    }
  });

  it("accepts a multiline example and ignores colons inside quoted or nested values", async () => {
    const multiline = `orcy_habitat_task({
  action: "update",
  taskId: "task:1",
  subtaskId: "sub-1",
  subtaskCompleted: false,
  artifacts: [{ type: "pr", url: "https://example.com/a:b", description: "see: note" }],
})`;

    const examples = subtaskCompletionExamples(multiline);
    expect(examples).toHaveLength(1);
    const keys = exampleKeys(examples[0]!);
    expect(keys).toEqual(["action", "taskId", "subtaskId", "subtaskCompleted", "artifacts"]);

    const { tools } = await client.listTools();
    const served = (tools.find((tool) => tool.name === "orcy_habitat_task")!
      .inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(keys.filter((key) => !Object.hasOwn(served, key))).toEqual([]);
  });

  it("discriminates: a documented field missing from the served descriptor fails the guard", async () => {
    const synthetic =
      'orcy_habitat_task({ action: "update", taskId: "t", subtaskId: "s", subtaskCompletedTypo: true })';
    const { tools } = await client.listTools();
    const served = (tools.find((tool) => tool.name === "orcy_habitat_task")!
      .inputSchema.properties ?? {}) as Record<string, unknown>;

    const unknown = exampleKeys(synthetic).filter((key) => !Object.hasOwn(served, key));
    expect(unknown).toEqual(["subtaskCompletedTypo"]);
  });
});

describe("update dispatch — completion forwarding (synthetic no-write client)", () => {
  const subtask = {
    id: "sub-1",
    taskId: "task-1",
    title: "Write tests",
    completed: true,
    order: 0,
    assigneeId: null,
    createdAt: "2026-04-10T10:00:00Z",
    updatedAt: "2026-04-10T10:05:00Z",
  };

  it.each([true, false])("forwards subtaskCompleted=%s onto the Subtask wire", async (completed) => {
    const mock = createMockClient();
    mock.updateSubtask.mockResolvedValue({ subtask });

    const raw = await TASK_DISPATCH_HANDLER(mock, {
      action: "update",
      taskId: "task-1",
      subtaskId: "sub-1",
      subtaskCompleted: completed,
    });

    expect(raw.isError).toBeUndefined();
    expect(JSON.parse(raw.content[0].text)).toEqual({ success: true });
    expect(mock.updateSubtask).toHaveBeenCalledWith("task-1", "sub-1", {
      completed,
      title: undefined,
      order: undefined,
      assigneeId: undefined,
    });
    expect(mock.updateTask).not.toHaveBeenCalled();
  });

  it("omitting completion preserves the current no-op update behavior", async () => {
    const mock = createMockClient();
    mock.updateSubtask.mockResolvedValue({ subtask });

    const raw = await TASK_DISPATCH_HANDLER(mock, {
      action: "update",
      taskId: "task-1",
      subtaskId: "sub-1",
    });

    expect(raw.isError).toBeUndefined();
    expect(JSON.parse(raw.content[0].text)).toEqual({ success: true });
    expect(mock.updateSubtask).toHaveBeenCalledWith("task-1", "sub-1", {
      completed: undefined,
      title: undefined,
      order: undefined,
      assigneeId: undefined,
    });
    expect(mock.updateTask).not.toHaveBeenCalled();
  });

  it("other task-update fields still update the task, never the subtask", async () => {
    const mock = createMockClient();
    mock.updateTask.mockResolvedValue({ task: { id: "task-1", title: "Renamed" } });

    const raw = await TASK_DISPATCH_HANDLER(mock, {
      action: "update",
      taskId: "task-1",
      title: "Renamed",
      version: 3,
    });

    expect(raw.isError).toBeUndefined();
    expect(mock.updateTask).toHaveBeenCalledWith("task-1", {
      title: "Renamed",
      description: undefined,
      priority: undefined,
      requiredDomain: undefined,
      requiredCapabilities: undefined,
      version: 3,
      estimatedMinutes: undefined,
    });
    expect(mock.updateSubtask).not.toHaveBeenCalled();
  });
});

describe("standalone subtask operations remain intact (synthetic no-write client)", () => {
  it("lists subtasks through the dedicated action", async () => {
    const mock = createMockClient();
    mock.listSubtasks.mockResolvedValue({ subtasks: [], total: 0, completedCount: 0 });

    const raw = await TASK_DISPATCH_HANDLER(mock, { action: "list-subtasks", taskId: "task-1" });

    expect(raw.isError).toBeUndefined();
    expect(mock.listSubtasks).toHaveBeenCalledWith("task-1");
  });

  it("creates a subtask through the dedicated action", async () => {
    const mock = createMockClient();
    mock.createSubtask.mockResolvedValue({
      subtask: {
        id: "sub-2",
        taskId: "task-1",
        title: "Deploy",
        completed: false,
        order: 0,
        assigneeId: null,
        createdAt: "2026-04-10T10:00:00Z",
        updatedAt: "2026-04-10T10:00:00Z",
      },
    });

    const raw = await TASK_DISPATCH_HANDLER(mock, {
      action: "create-subtask",
      taskId: "task-1",
      title: "Deploy",
    });

    expect(raw.isError).toBeUndefined();
    expect(mock.createSubtask).toHaveBeenCalledWith("task-1", {
      title: "Deploy",
      order: undefined,
      assigneeId: undefined,
    });
  });

  it("deletes a subtask through the dedicated action", async () => {
    const mock = createMockClient();
    mock.deleteSubtask.mockResolvedValue(undefined);

    const raw = await TASK_DISPATCH_HANDLER(mock, {
      action: "delete-subtask",
      taskId: "task-1",
      subtaskId: "sub-1",
    });

    expect(raw.isError).toBeUndefined();
    expect(JSON.parse(raw.content[0].text)).toEqual({ success: true });
    expect(mock.deleteSubtask).toHaveBeenCalledWith("task-1", "sub-1");
  });
});
