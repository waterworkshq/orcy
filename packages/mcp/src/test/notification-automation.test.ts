import { describe, it, expect, vi } from "vitest";
import {
  NOTIFICATION_ACTIONS,
  NOTIFICATION_DISPATCH_HANDLER,
} from "../tools/notification-dispatch.js";
import { AUTOMATION_ACTIONS, AUTOMATION_DISPATCH_HANDLER } from "../tools/automation-dispatch.js";
import { KanbanApiClient } from "../api.js";

function createMockClient(overrides?: Partial<KanbanApiClient>): KanbanApiClient {
  return {
    getInbox: async () => ({ deliveries: [], total: 0 }),
    getHistory: async () => ({ deliveries: [], total: 0 }),
    getDelivery: async () => ({ delivery: null }),
    acknowledgeDelivery: async () => ({ status: "acknowledged" }),
    snoozeDelivery: async () => ({ status: "snoozed" }),
    clearDelivery: async () => ({ status: "cleared" }),
    getSubscriptions: async () => ({ overrides: [], defaults: [] }),
    listAutomationRules: async () => [],
    getAutomationRule: async () => ({}),
    simulateAutomationRule: async () => ({ wouldExecute: false }),
    listAutomationRuns: async () => ({ runs: [], total: 0 }),
    getAutomationRuleRuns: async () => ({ runs: [], total: 0 }),
    ...overrides,
  } as unknown as KanbanApiClient;
}

describe("orcy_notification tool", () => {
  it("has all self-service actions", () => {
    expect(Object.keys(NOTIFICATION_ACTIONS)).toEqual([
      "get_inbox",
      "get_history",
      "get_delivery",
      "ack",
      "snooze",
      "clear",
      "get_subscriptions",
    ]);
  });

  it("get_inbox calls client.getInbox", async () => {
    const receipt = { deliveries: [{ id: "direct-inbox-delivery" }], total: 23 };
    const getInbox = vi.fn<KanbanApiClient["getInbox"]>().mockResolvedValue(receipt);
    const result = await NOTIFICATION_ACTIONS.get_inbox(createMockClient({ getInbox }), {
      boardId: "h1",
      limit: 4,
      offset: 9,
    });

    expect(getInbox).toHaveBeenCalledExactlyOnceWith("h1", { limit: 4, offset: 9 });
    expect(result).toEqual(receipt);
  });

  it("ack calls client.acknowledgeDelivery", async () => {
    const receipt = { status: "acknowledged", deliveryId: "ack-delivery" };
    const acknowledgeDelivery = vi
      .fn<KanbanApiClient["acknowledgeDelivery"]>()
      .mockResolvedValue(receipt);
    const result = await NOTIFICATION_ACTIONS.ack(createMockClient({ acknowledgeDelivery }), {
      boardId: "h1",
      deliveryId: "ack-delivery",
    });

    expect(acknowledgeDelivery).toHaveBeenCalledExactlyOnceWith("h1", "ack-delivery");
    expect(result).toEqual(receipt);
  });

  it("snooze calls client.snoozeDelivery", async () => {
    const receipt = { status: "snoozed", deliveryId: "snooze-delivery" };
    const snoozeDelivery = vi.fn<KanbanApiClient["snoozeDelivery"]>().mockResolvedValue(receipt);
    const result = await NOTIFICATION_ACTIONS.snooze(createMockClient({ snoozeDelivery }), {
      boardId: "h1",
      deliveryId: "snooze-delivery",
      snoozedUntil: "2025-01-01T00:00:00Z",
    });

    expect(snoozeDelivery).toHaveBeenCalledExactlyOnceWith(
      "h1",
      "snooze-delivery",
      "2025-01-01T00:00:00Z",
    );
    expect(result).toEqual(receipt);
  });

  it("dispatch handler resolves unknown action as error", async () => {
    const result = await NOTIFICATION_DISPATCH_HANDLER(createMockClient() as any, {
      action: "unknown_action",
    });
    expect(result.isError).toBe(true);
  });

  it("dispatch handler processes get_inbox successfully", async () => {
    const receipt = { deliveries: [{ id: "dispatched-inbox-delivery" }], total: 17 };
    const getInbox = vi.fn<KanbanApiClient["getInbox"]>().mockResolvedValue(receipt);
    const result = await NOTIFICATION_DISPATCH_HANDLER(createMockClient({ getInbox }), {
      action: "get_inbox",
      boardId: "h1",
    });

    expect(getInbox).toHaveBeenCalledExactlyOnceWith("h1", { limit: undefined, offset: undefined });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual(receipt);
  });
});

describe("orcy_automation tool", () => {
  it("has only read/simulate/history actions", () => {
    expect(Object.keys(AUTOMATION_ACTIONS)).toEqual([
      "list",
      "get",
      "simulate",
      "list_runs",
      "get_rule_runs",
    ]);
  });

  it("list calls client.listAutomationRules", async () => {
    const receipt = [{ id: "direct-list-rule" }];
    const listAutomationRules = vi
      .fn<KanbanApiClient["listAutomationRules"]>()
      .mockResolvedValue(receipt);
    const result = await AUTOMATION_ACTIONS.list(createMockClient({ listAutomationRules }), {
      boardId: "h1",
    });

    expect(listAutomationRules).toHaveBeenCalledExactlyOnceWith("h1");
    expect(result).toEqual(receipt);
  });

  it("simulate calls client.simulateAutomationRule", async () => {
    const receipt = { wouldExecute: false, matchedEventId: "evt-1" };
    const simulateAutomationRule = vi
      .fn<KanbanApiClient["simulateAutomationRule"]>()
      .mockResolvedValue(receipt);
    const result = await AUTOMATION_ACTIONS.simulate(createMockClient({ simulateAutomationRule }), {
      ruleId: "r1",
      triggerEventId: "evt-1",
      targetType: "task",
      targetId: "task-1",
    });

    expect(simulateAutomationRule).toHaveBeenCalledExactlyOnceWith("r1", {
      triggerEventId: "evt-1",
      targetType: "task",
      targetId: "task-1",
      payload: undefined,
    });
    expect(result).toEqual(receipt);
  });

  it("dispatch handler rejects unknown action", async () => {
    const result = await AUTOMATION_DISPATCH_HANDLER(createMockClient() as any, {
      action: "unknown",
    });
    expect(result.isError).toBe(true);
  });

  it("dispatch handler processes list successfully", async () => {
    const receipt = [{ id: "dispatched-list-rule" }];
    const listAutomationRules = vi
      .fn<KanbanApiClient["listAutomationRules"]>()
      .mockResolvedValue(receipt);
    const result = await AUTOMATION_DISPATCH_HANDLER(createMockClient({ listAutomationRules }), {
      action: "list",
      boardId: "h1",
    });

    expect(listAutomationRules).toHaveBeenCalledExactlyOnceWith("h1");
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual(receipt);
  });
});
