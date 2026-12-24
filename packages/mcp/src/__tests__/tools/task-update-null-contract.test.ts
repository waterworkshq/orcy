import { describe, it, expect, vi } from "vitest";
import { TASK_DISPATCH_HANDLER, TASK_DISPATCH_TOOL } from "../../tools/index.js";
import { createMockClient } from "../__fixtures__/mock-client.js";

/** Every mock on the client except `except` is uncalled: a refusal sent nothing. */
const expectNoClientCalls = (
  client: ReturnType<typeof createMockClient>,
  except: string[] = [],
) => {
  for (const name of Object.getOwnPropertyNames(client)) {
    const fn = client[name as keyof typeof client];
    if (vi.isMockFunction(fn) && !except.includes(name)) expect(fn, `client.${name}`).not.toHaveBeenCalled();
  }
};

const idleMocks = ["updateTask", "updateSubtask", "deleteSubtask", "startTask", "submitTask", "approveTask", "completeTask", "failTask"] as const;

function makeClient() {
  const client = createMockClient();
  for (const name of idleMocks) {
    client[name].mockResolvedValue({ success: true } as never);
  }
  const task = { task: { id: "task-1", assignedAgentId: null } };
  client.updateTask.mockResolvedValue(task as never);
  client.startTask.mockResolvedValue(task as never);
  client.approveTask.mockResolvedValue(task as never);
  client.failTask.mockResolvedValue(task as never);
  client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } } as never);
  client.getAgentById.mockResolvedValue(null);
  return client;
}

async function update(fields: Record<string, unknown>, client = makeClient()) {
  const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...fields });
  const text = raw.content[0].text as string;
  return { client, raw, text };
}

const ADVERTISED_UPDATE_FIELDS = [
  "title", "description", "priority", "requiredDomain", "requiredCapabilities", "estimatedMinutes",
  "version", "status", "failureReason", "result", "reviewNote", "executionToken", "artifacts",
  "subtaskId", "subtaskCompleted",
] as const;

describe("task update null contract — registered dispatch", () => {
  it("classifies every advertised update field in the matrix", () => {
    const served = Object.keys(TASK_DISPATCH_TOOL.inputSchema.properties ?? {});
    const classified = [
      ...INVALID.map(({ field }) => field),
      ...CLEAR.map(({ field }) => field),
      ...OMITTED.map(({ field }) => field),
    ].sort();
    expect(classified).toEqual([...ADVERTISED_UPDATE_FIELDS].sort());
    expect(served).toEqual(expect.arrayContaining([...ADVERTISED_UPDATE_FIELDS]));
  });

  const INVALID = [
    { field: "title", accepted: "a string" },
    { field: "description", accepted: "a string" },
    { field: "priority", accepted: "one of low, medium, high, critical" },
    { field: "requiredCapabilities", accepted: "an array of strings (use [] to clear)" },
    { field: "version", accepted: "an integer" },
    { field: "result", accepted: "a string" },
  ] as const;

  it.each(INVALID)("$field: null is invalid before any client call with a field-specific message", async ({ field, accepted }) => {
    const { client, raw, text } = await update({ [field]: null });
    expect(raw.isError).toBe(true);
    expect(text).toContain(`${field} must be ${accepted}. Nothing was updated`);
    expectNoClientCalls(client);
  });

  it.each([
    { field: "version", value: 1.5, accepted: "an integer" },
    { field: "estimatedMinutes", value: 0, accepted: "a positive integer or null (null clears it)" },
    { field: "estimatedMinutes", value: -5, accepted: "a positive integer or null (null clears it)" },
    { field: "estimatedMinutes", value: 1.5, accepted: "a positive integer or null (null clears it)" },
  ])("$field: $value is invalid even beside a Subtask operation before any client call", async ({ field, value, accepted }) => {
    const { client, raw, text } = await update({ subtaskId: "sub-1", subtaskTitle: "Renamed", [field]: value });
    expect(raw.isError).toBe(true);
    expect(text).toContain(`${field} must be ${accepted}. Nothing was updated`);
    expectNoClientCalls(client);
  });

  const CLEAR = [
    { field: "requiredDomain" },
    { field: "estimatedMinutes" },
  ] as const;

  it.each(CLEAR)("$field: null is an explicit clear forwarded as null and counts as a change", async ({ field }) => {
    const { client, raw, text } = await update({ [field]: null });
    expect(raw.isError).toBeUndefined();
    expect(text).toContain('"success": true');
    expect(client.updateTask.mock.calls).toStrictEqual([["task-1", { [field]: null }]]);
    expectNoClientCalls(client, ["updateTask", "getAgentById"]);
  });

  const OMITTED = [
    { field: "status" },
    { field: "executionToken" },
    { field: "reviewNote" },
    { field: "failureReason" },
    { field: "artifacts" },
    { field: "subtaskId" },
    { field: "subtaskCompleted" },
  ] as const;

  it.each(OMITTED)("$field: null alone counts as no change and refuses before any client call", async ({ field }) => {
    const { client, raw, text } = await update({ [field]: null });
    expect(raw.isError).toBe(true);
    expect(text).toContain("Nothing was updated");
    expectNoClientCalls(client);
  });

  it.each(OMITTED.map(({ field }) => ({ field, fields: { [field]: null } })))(
    "$field: null beside Task metadata is omitted from the forwarded body",
    async ({ fields }) => {
      const { client, raw, text } = await update({ title: "Renamed", ...fields });
      expect(raw.isError).toBeUndefined();
      expect(text).toContain('"success": true');
      expect(client.updateTask.mock.calls).toStrictEqual([["task-1", { title: "Renamed" }]]);
      expectNoClientCalls(client, ["updateTask", "getAgentById"]);
    },
  );

  it("forwards exactly the effective Task fields, including explicit clears, and never undefined keys", async () => {
    const { client, raw } = await update({
      title: "Renamed",
      description: "Desc",
      priority: "high",
      requiredDomain: null,
      requiredCapabilities: [],
      estimatedMinutes: null,
      version: 4,
    });
    expect(raw.isError).toBeUndefined();
    expect(client.updateTask.mock.calls).toStrictEqual([[
      "task-1",
      {
        title: "Renamed",
        description: "Desc",
        priority: "high",
        requiredDomain: null,
        requiredCapabilities: [],
        estimatedMinutes: null,
        version: 4,
      },
    ]]);
    expect(Object.keys(client.updateTask.mock.calls[0]![1])).toHaveLength(7);
  });

  const REAL_METADATA = [
    { field: "title", value: "Renamed" },
    { field: "description", value: "New description" },
    { field: "priority", value: "high" },
    { field: "requiredDomain", value: "backend" },
    { field: "requiredCapabilities", value: ["typescript"] },
    { field: "estimatedMinutes", value: 45 },
  ] as const;

  it.each(REAL_METADATA)("$field: a real value mutates and is forwarded once", async ({ field, value }) => {
    const { client, raw } = await update({ [field]: value });
    expect(raw.isError).toBeUndefined();
    expect(client.updateTask.mock.calls).toStrictEqual([["task-1", { [field]: value }]]);
    expectNoClientCalls(client, ["updateTask", "getAgentById"]);
  });

  it.each([
    { field: "status", fields: { status: "in_progress" }, method: "startTask", call: ["task-1", null] },
    { field: "executionToken", fields: { status: "in_progress", executionToken: "tok" }, method: "startTask", call: ["task-1", "tok"] },
    { field: "result", fields: { status: "submitted", result: "Done" }, method: "submitTask", call: ["task-1", "Done", [], null] },
    { field: "reviewNote", fields: { status: "done", reviewNote: "Looks good" }, method: "completeTask", call: ["task-1", "Looks good", []] },
    { field: "failureReason", fields: { status: "failed", failureReason: "Blocked" }, method: "failTask", call: ["task-1", "Blocked", null] },
  ] as const)("$field: a real value reaches its dedicated lifecycle request, not the Task PATCH", async ({ fields, method, call }) => {
    const { client, raw } = await update(fields);
    expect(raw.isError).toBeUndefined();
    expect(client[method].mock.calls).toStrictEqual([call]);
    expectNoClientCalls(client, [method, "getAgentById"]);
  });

  it("version is not a change alone and is forwarded only with present metadata", async () => {
    const alone = await update({ version: 5 });
    expect(alone.raw.isError).toBe(true);
    expect(alone.text).toContain("Nothing was updated");
    expectNoClientCalls(alone.client);

    const withMetadata = await update({ title: "Renamed", version: 5 });
    expect(withMetadata.raw.isError).toBeUndefined();
    expect(withMetadata.client.updateTask.mock.calls).toStrictEqual([["task-1", { title: "Renamed", version: 5 }]]);
  });

  it("artifacts keep their non-null refusal and count as omitted when null", async () => {
    const refused = await update({ artifacts: [{ type: "pr", url: "https://example.com/1", description: "PR" }] });
    expect(refused.raw.isError).toBe(true);
    expect(refused.text).toContain("Cannot supply artifacts with action=update");
    expectNoClientCalls(refused.client);

    const omitted = await update({ artifacts: null, title: "Renamed" });
    expect(omitted.raw.isError).toBeUndefined();
    expect(omitted.client.updateTask.mock.calls).toStrictEqual([["task-1", { title: "Renamed" }]]);
  });

  it.each([
    { fields: { subtaskId: "sub-1", subtaskCompleted: true }, request: ["task-1", "sub-1", { completed: true }] },
    { fields: { subtaskId: "sub-1", subtaskCompleted: false }, request: ["task-1", "sub-1", { completed: false }] },
  ])("subtaskCompleted: a real value sends one Subtask request and no empty Task PATCH", async ({ fields, request }) => {
    const { client, raw, text } = await update(fields);
    expect(raw.isError).toBeUndefined();
    expect(text).toContain('"success": true');
    expect(client.updateSubtask.mock.calls).toStrictEqual([request]);
    expectNoClientCalls(client, ["updateSubtask"]);
  });

  it("subtaskId alone is a bare target: no change, no client call", async () => {
    const { client, raw, text } = await update({ subtaskId: "sub-1" });
    expect(raw.isError).toBe(true);
    expect(text).toContain("Nothing was updated");
    expectNoClientCalls(client);
  });
});

describe("task update null contract — composition and no-change precedence", () => {
  const NO_CHANGE = [
    ["all-absent request", {}],
    ["version alone", { version: 5 }],
    ["bare subtaskId", { subtaskId: "sub-1" }],
    ["version beside bare subtaskId", { subtaskId: "sub-1", version: 5 }],
    ["null status", { status: null }],
    ["null completion", { subtaskCompleted: null }],
    ["null subtaskId", { subtaskId: null }],
    ["false delete flag", { deleteSubtask: false }],
    ["null delete flag", { deleteSubtask: null }],
    ["all omitted/null fields", {
      status: null, executionToken: null, reviewNote: null, failureReason: null,
      artifacts: null, subtaskId: null, subtaskCompleted: null,
    }],
    ["version with null status", { version: 5, status: null }],
    ["executionToken alone", { executionToken: "token" }],
  ] as const;

  it.each(NO_CHANGE.map(([label, fields]) => ({ label, fields })))(
    "$label is refused with Nothing was updated before any client call",
    async ({ fields }) => {
      const { client, raw, text } = await update(fields);
      expect(raw.isError).toBe(true);
      expect(text).toContain("Nothing was updated");
      expect(text).toContain("Task metadata");
      expect(text).toContain("subtaskId");
      expectNoClientCalls(client);
    },
  );

  it.each([
    { label: "title: null", fields: { status: "done", title: null }, error: "title must be a string" },
    { label: "version: null", fields: { status: "done", version: null }, error: "version must be an integer" },
    { label: "result: null", fields: { status: "submitted", result: null }, error: "result must be a string" },
    { label: "requiredCapabilities: null", fields: { status: "done", requiredCapabilities: null }, error: "requiredCapabilities must be an array of strings" },
  ])("field-specific invalid refusal precedes status composition: $label", async ({ fields, error }) => {
    const { client, raw, text } = await update(fields);
    expect(raw.isError).toBe(true);
    expect(text).toContain(error);
    expect(text).toContain("Nothing was updated");
    expect(client.completeTask).not.toHaveBeenCalled();
    expect(client.submitTask).not.toHaveBeenCalled();
    expectNoClientCalls(client);
  });

  it.each([
    { field: "executionToken", fields: { executionToken: null } },
    { field: "reviewNote", fields: { reviewNote: null } },
    { field: "failureReason", fields: { failureReason: null } },
    { field: "artifacts", fields: { artifacts: null } },
    { field: "subtaskId", fields: { subtaskId: null } },
    { field: "subtaskCompleted", fields: { subtaskCompleted: null } },
  ])("status with only omitted/null $field is a plain transition", async ({ fields }) => {
    const { client, raw } = await update({ status: "done", ...fields });
    expect(raw.isError).toBeUndefined();
    expect(client.completeTask.mock.calls).toStrictEqual([["task-1", undefined, []]]);
    expectNoClientCalls(client, ["completeTask"]);
  });

  it.each([
    { label: "present title", fields: { title: "Renamed" } },
    { label: "requiredDomain null clear", fields: { requiredDomain: null } },
    { label: "estimatedMinutes null clear", fields: { estimatedMinutes: null } },
    { label: "requiredCapabilities [] clear", fields: { requiredCapabilities: [] } },
    { label: "version", fields: { version: 5 } },
    { label: "bare subtaskId", fields: { subtaskId: "sub-1" } },
    { label: "subtaskCompleted true", fields: { subtaskCompleted: true } },
  ])("status with $label still refuses the combination before any client call", async ({ fields }) => {
    const { client, raw, text } = await update({ status: "done", ...fields });
    expect(raw.isError).toBe(true);
    expect(text).toContain("Cannot combine status with Task metadata, version, or Subtask fields");
    expectNoClientCalls(client);
  });

  it("empty capabilities clear refuses with a nonblank subtaskId but succeeds when subtaskId is null or omitted", async () => {
    const refused = await update({ subtaskId: "sub-1", requiredCapabilities: [] });
    expect(refused.raw.isError).toBe(true);
    expect(refused.text).toContain("Cannot combine an empty requiredCapabilities clear with a Subtask operation");
    expectNoClientCalls(refused.client);

    for (const subtaskId of [null, undefined, "  "]) {
      const { client, raw } = await update({ subtaskId, requiredCapabilities: [] });
      expect(raw.isError).toBeUndefined();
      expect(client.updateTask.mock.calls).toStrictEqual([["task-1", { requiredCapabilities: [] }]]);
      expect(client.updateSubtask).not.toHaveBeenCalled();
    }
  });

  it("a Subtask operation beside all-omitted/null Task fields sends only the Subtask request", async () => {
    const { client, raw, text } = await update({
      subtaskId: "sub-1",
      subtaskCompleted: true,
      status: null,
      executionToken: null,
      reviewNote: null,
      failureReason: null,
      artifacts: null,
      version: 7,
    });
    expect(raw.isError).toBeUndefined();
    expect(text).toBe(JSON.stringify({ success: true }, null, 2));
    expect(client.updateSubtask.mock.calls).toStrictEqual([["task-1", "sub-1", { completed: true }]]);
    expectNoClientCalls(client, ["updateSubtask"]);
  });

  it("a Subtask operation plus Task metadata still sends Subtask first then the effective Task fields", async () => {
    const client = makeClient();
    const { raw } = await update({ subtaskId: "sub-1", subtaskTitle: "Renamed", title: "Task renamed" }, client);
    expect(raw.isError).toBeUndefined();
    expect(client.updateSubtask.mock.calls).toStrictEqual([["task-1", "sub-1", { title: "Renamed" }]]);
    expect(client.updateTask.mock.calls).toStrictEqual([["task-1", { title: "Task renamed" }]]);
    expect(client.updateSubtask.mock.invocationCallOrder[0]).toBeLessThan(client.updateTask.mock.invocationCallOrder[0]!);
  });
});
