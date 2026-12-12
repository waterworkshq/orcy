import { beforeEach, describe, it, expect, onTestFinished, vi } from "vitest";

vi.mock("../db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/index.js")>();
  const insertRun = vi.fn();
  const insertValues = vi.fn(() => ({ run: insertRun }));
  const insertFn = vi.fn(() => ({ values: insertValues }));

  const updateSet = vi.fn(() => ({ where: vi.fn(() => ({ run: vi.fn() })) }));
  const updateFn = vi.fn(() => ({ set: updateSet }));

  const deleteWhere = vi.fn(() => ({ run: vi.fn() }));
  const deleteFn = vi.fn(() => ({ where: deleteWhere }));

  const selectFromWhere = vi.fn(() => ({
    all: vi.fn(() => []),
    get: vi.fn(() => undefined),
  }));
  const selectFrom = vi.fn(() => ({ from: vi.fn(() => ({ where: selectFromWhere })) }));
  const selectFn = vi.fn(() => ({ from: selectFrom }));

  const mockDb = {
    select: selectFn,
    insert: insertFn,
    update: updateFn,
    delete: deleteFn,
  };
  return { ...actual, getDb: vi.fn(() => mockDb) };
});

vi.mock("../repositories/task.js", () => ({
  getTaskById: vi.fn(),
}));

vi.mock("../repositories/agent.js", () => ({
  getAgentById: vi.fn(),
}));

vi.mock("../plugins/pluginManager.js", () => ({
  getFormatterHandler: vi.fn(() => undefined),
}));

import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitats, webhookDeliveries } from "../db/schema/index.js";
import {
  createWebhookSubscription,
  getWebhookSubscriptions,
  getWebhookSubscriptionById,
  updateWebhookSubscription,
  deleteWebhookSubscription,
  rotateWebhookSecret,
  getDeliveriesForSubscription,
} from "../services/webhookDispatcher.js";
import { signPayload } from "../utils/webhookSigning.js";

async function useStoredRows() {
  onTestFinished(() => closeDb());
  const db = await initTestDb();
  if (!db) throw new Error("Webhook test database failed to initialize");
  vi.mocked(getDb).mockReturnValue(db);
  return db;
}

describe("webhookDispatcher — integration", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe("createWebhookSubscription", () => {
    it("creates subscription and returns it with generated secret", () => {
      const sub = createWebhookSubscription(
        "habitat-1",
        "Test Hook",
        "https://example.com/hook",
        "standard",
        ["task.created"],
        {},
      );
      expect(sub.name).toBe("Test Hook");
      expect(sub.url).toBe("https://example.com/hook");
      expect(sub.format).toBe("standard");
      expect(sub.events).toEqual(["task.created"]);
      expect(sub.secret).toMatch(/^[0-9a-f]{64}$/);
      expect(sub.enabled).toBe(1);
    });
  });

  describe("getWebhookSubscriptions", () => {
    it("returns all when no filter", () => {
      const mockDb = getDb();
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn(() => ({ all: vi.fn(() => [{ id: "1", name: "a" }]) })),
      });
      const result = getWebhookSubscriptions();
      expect(result).toEqual([{ id: "1", name: "a" }]);
    });

    it("returns global only when null", async () => {
      const db = await useStoredRows();
      const habitatId = "unrelated-synthetic-id";
      db.insert(habitats).values({ id: habitatId, name: "Test Habitat" }).run();
      const global = createWebhookSubscription(
        null, "Global Hook", "https://example.com/global", "standard", ["task.created"], {},
      );
      const scoped = createWebhookSubscription(
        habitatId, "Scoped Hook", "https://example.com/scoped", "standard", ["task.created"], {},
      );

      expect(getWebhookSubscriptions().map(({ id }) => id).sort()).toEqual(
        [global.id, scoped.id].sort(),
      );
      expect(getWebhookSubscriptions(null).map(({ id }) => id)).toEqual([global.id]);
    });
  });

  describe("getWebhookSubscriptionById", () => {
    it("returns null when not found", () => {
      const mockDb = getDb();
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn(() => ({ where: vi.fn(() => ({ get: vi.fn(() => undefined) })) })),
      });
      expect(getWebhookSubscriptionById("missing")).toBeNull();
    });

    it("returns subscription when found", () => {
      const mockDb = getDb();
      const mockSub = { id: "sub-1", name: "hook" };
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn(() => ({ where: vi.fn(() => ({ get: vi.fn(() => mockSub) })) })),
      });
      expect(getWebhookSubscriptionById("sub-1")).toEqual(mockSub);
    });
  });

  describe("updateWebhookSubscription", () => {
    it("returns false when subscription not found", () => {
      const mockDb = getDb();
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn(() => ({ where: vi.fn(() => ({ get: vi.fn(() => undefined) })) })),
      });
      expect(updateWebhookSubscription("missing", { name: "x" })).toBe(false);
    });

    it("returns true and updates when found", async () => {
      await useStoredRows();
      const { id } = createWebhookSubscription(
        null, "old", "https://example.com/hook", "standard", ["task.created"], {},
      );

      expect(getWebhookSubscriptionById(id)?.name).toBe("old");
      expect(updateWebhookSubscription(id, { name: "new" })).toBe(true);
      expect(getWebhookSubscriptionById(id)?.name).toBe("new");
    });
  });

  describe("deleteWebhookSubscription", () => {
    it("returns false when not found", () => {
      const mockDb = getDb();
      const getFn = vi.fn(() => undefined);
      const whereChain = { get: getFn };
      const fromChain = { where: vi.fn(() => whereChain) };
      const fromFn = vi.fn(() => fromChain);
      (mockDb.select as ReturnType<typeof vi.fn>).mockReset();
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({ from: fromFn });
      const result = deleteWebhookSubscription("missing");
      expect(fromFn).toHaveBeenCalled();
      expect(getFn).toHaveBeenCalled();
      expect(result).toBe(false);
    });

    it("returns true and deletes when found", () => {
      const mockDb = getDb();
      const whereChain = { get: vi.fn(() => ({ id: "sub-1" })) };
      const fromChain = { where: vi.fn(() => whereChain) };
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({ from: vi.fn(() => fromChain) });
      const runMock = vi.fn();
      (mockDb.delete as ReturnType<typeof vi.fn>).mockReturnValue({
        where: vi.fn(() => ({ run: runMock })),
      });
      expect(deleteWebhookSubscription("sub-1")).toBe(true);
      expect(runMock).toHaveBeenCalled();
    });
  });

  describe("rotateWebhookSecret", () => {
    it("returns null when not found", () => {
      const mockDb = getDb();
      (mockDb.select as ReturnType<typeof vi.fn>).mockReturnValue({
        from: vi.fn(() => ({ where: vi.fn(() => ({ get: vi.fn(() => undefined) })) })),
      });
      expect(rotateWebhookSecret("missing")).toBeNull();
    });
  });

  describe("getDeliveriesForSubscription", () => {
    it("returns the requested number of newest deliveries", async () => {
      const db = await useStoredRows();
      const { id: subscriptionId } = createWebhookSubscription(
        null, "Test Hook", "https://example.com/hook", "standard", ["task.created"], {},
      );
      db.insert(webhookDeliveries).values([
        { id: "oldest", subscriptionId, eventType: "task.created", payload: "{}", createdAt: "2026-01-01T00:00:00Z" },
        { id: "newest", subscriptionId, eventType: "task.created", payload: "{}", createdAt: "2026-01-03T00:00:00Z" },
        { id: "middle", subscriptionId, eventType: "task.created", payload: "{}", createdAt: "2026-01-02T00:00:00Z" },
      ]).run();

      expect(getDeliveriesForSubscription(subscriptionId, 1).map(({ id }) => id)).toEqual(["newest"]);
      expect(getDeliveriesForSubscription(subscriptionId, 2).map(({ id }) => id)).toEqual([
        "newest", "middle",
      ]);
    });
  });

  describe("signing integration", () => {
    it("signPayload produces sha256 prefixed hex", () => {
      const sig = signPayload("test", "secret");
      expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    });
  });
});
