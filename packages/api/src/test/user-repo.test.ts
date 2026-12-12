import { users } from "../db/schema/index.js";
import { getDb } from "../db/index.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let _usersStore: Record<
  string,
  { id: string; username: string; displayName: string; email: string | null; role: string }
> = {};
let _getResult: Record<string, unknown> | undefined = undefined;
let _allResult: Array<Record<string, unknown>> = [];
let _updateRun = vi.fn();

function createMockDb() {
  const doSelect = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      get: () => _getResult,
      all: () => _allResult,
    };
    return chain;
  };

  const doUpdate = () => {
    const chain = {
      set: () => chain,
      where: () => chain,
      run: () => {
        _updateRun();
      },
    };
    return chain;
  };

  return { select: () => doSelect(), update: () => doUpdate() };
}

// Keep the existing mock fixtures for their original cases.
let realDb: typeof import("../db/index.js") | undefined;
vi.mock("../db/index.js", () => ({
  getDb: () => realDb ? realDb.getDb() : createMockDb(),
}));


vi.mock("../repositories/agent.js", () => ({
  getAgentById: vi.fn(),
}));

import {
  findUsersByUsernamesCaseInsensitive,
  getUserById,
  updateUserEmail,
  getAdmins,
  getUserEmail as repoGetUserEmail,
  getActorName,
} from "../repositories/user.js";
import { getAgentById } from "../repositories/agent.js";

async function seedUsers() {
  realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  await realDb.initTestDb();
  getDb().update(users).set({ role: "editor" }).run();
  getDb().insert(users).values([
    { id: "u1", username: "Vikas", passwordHash: "fixture", role: "admin", email: "user@example.test" },
    { id: "u2", username: "vikas_admin", passwordHash: "fixture", role: "editor" },
    { id: "u3", username: "Other", passwordHash: "fixture", role: "admin" },
  ]).run();
}

describe("user repository", () => {
  afterEach(() => {
    realDb?.closeDb();
    realDb = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _usersStore = {};
    _getResult = undefined;
    _allResult = [];
    _updateRun = vi.fn();
  });

  describe("findUsersByUsernamesCaseInsensitive", () => {
    it("returns matching users", async () => {
      await seedUsers();
      const result = findUsersByUsernamesCaseInsensitive(["vIkAs", "OTHER"]);
      expect(result.map(user => user.id).sort()).toEqual(["u1", "u3"]);
    });

    it("returns empty array for empty input", () => {
      const result = findUsersByUsernamesCaseInsensitive([]);
      expect(result).toEqual([]);
    });

    it("returns one user for repeated case variants", async () => {
      await seedUsers();
      expect(findUsersByUsernamesCaseInsensitive(["Vikas", "vIkAs"]).map(user => user.id))
        .toEqual(["u1"]);
    });

    it("returns empty array when no users match", async () => {
      await seedUsers();
      expect(findUsersByUsernamesCaseInsensitive(["NonexistentUser"])).toEqual([]);
    });
  });

  describe("getUserById", () => {
    it("returns user when found", () => {
      _getResult = {
        id: "user-1",
        username: "vikas",
        displayName: "Vikas",
        email: "vikas@test.com",
        role: "admin",
      };

      const result = getUserById("user-1");

      expect(result).not.toBeNull();
      expect(result!.id).toBe("user-1");
      expect(result!.username).toBe("vikas");
      expect(result!.displayName).toBe("Vikas");
      expect(result!.email).toBe("vikas@test.com");
      expect(result!.role).toBe("admin");
    });

    it("returns null when user not found", () => {
      _getResult = undefined;

      const result = getUserById("nonexistent");

      expect(result).toBeNull();
    });
  });

  describe("updateUserEmail", () => {
    it("updates user email", () => {
      updateUserEmail("user-1", "new@test.com");

      expect(_updateRun).toHaveBeenCalled();
    });

    it("sets email to null when empty string provided", async () => {
      await seedUsers();
      expect(repoGetUserEmail("u1")).toBe("user@example.test");
      updateUserEmail("u1", "");
      expect(getUserById("u1")?.email).toBeNull();
    });
  });

  describe("getAdmins", () => {
    it("returns admin user ids", async () => {
      await seedUsers();
      expect(getAdmins().map(admin => admin.id).sort()).toEqual(["u1", "u3"]);
    });

    it("returns empty array when no admins", async () => {
      await seedUsers();
      getDb().update(users).set({ role: "editor" }).run();
      expect(getAdmins()).toEqual([]);
    });
  });

  describe("getUserEmail", () => {
    it("returns email when found", () => {
      _getResult = { email: "user@test.com" };
      const result = repoGetUserEmail("user-1");
      expect(result).toBe("user@test.com");
    });

    it("returns null when not found", () => {
      _getResult = undefined;
      const result = repoGetUserEmail("nonexistent");
      expect(result).toBeNull();
    });
  });

  describe("getActorName", () => {
    it("returns agent name when agent exists", () => {
      vi.mocked(getAgentById).mockReturnValue({ name: "Bot-1" } as any);
      const result = getActorName("agent-1");
      expect(result).toBe("Bot-1");
    });

    it("returns user displayName when no agent", () => {
      vi.mocked(getAgentById).mockReturnValue(null);
      _getResult = { displayName: "Vikas K.", username: "vikas" };
      const result = getActorName("user-1");
      expect(result).toBe("Vikas K.");
    });

    it("falls back to username when displayName empty", () => {
      vi.mocked(getAgentById).mockReturnValue(null);
      _getResult = { displayName: "", username: "vikas" };
      const result = getActorName("user-1");
      expect(result).toBe("vikas");
    });

    it("returns actorId when no agent or user", () => {
      vi.mocked(getAgentById).mockReturnValue(null);
      _getResult = undefined;
      const result = getActorName("orphan-id");
      expect(result).toBe("orphan-id");
    });
  });
});
