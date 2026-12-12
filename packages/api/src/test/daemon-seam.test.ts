import { describe, it, expect, expectTypeOf, beforeAll } from "vitest";
import type { IClaimStrategy } from "@orcy/shared/types";
import {
  initDaemonWiring,
  getSessionManager,
  getClaimStrategy,
  shutdownAllWiring,
} from "../daemon-wiring.js";
import { InProcessClaimStrategy } from "../services/inProcessClaimStrategy.js";

describe("daemon seam", () => {
  beforeAll(async () => {
    await initDaemonWiring();
  });

  describe("getClaimStrategy returns a real IClaimStrategy", () => {
    it("satisfies IClaimStrategy at compile time", () => {
      const cs = getClaimStrategy({
        daemonId: "seam-test-cs",
        isAgentOwnedByDaemon: () => false,
        getHabitatById: () => null,
        getSuggestionsForAgent: () => ({ suggestions: [] }),
        claimTaskWithSession: () => ({ success: false }),
        getTaskById: () => null,
      });
      expectTypeOf(cs).toMatchTypeOf<IClaimStrategy>();
    });

    it("returns an InProcessClaimStrategy instance", () => {
      const cs = getClaimStrategy({
        daemonId: "seam-test-cs-type",
        isAgentOwnedByDaemon: () => false,
        getHabitatById: () => null,
        getSuggestionsForAgent: () => ({ suggestions: [] }),
        claimTaskWithSession: () => ({ success: false }),
        getTaskById: () => null,
      });
      expect(cs).toBeInstanceOf(InProcessClaimStrategy);
    });

    it("returns null for an unowned agent", async () => {
      const cs = getClaimStrategy({
        daemonId: "seam-test-cs-null",
        isAgentOwnedByDaemon: () => false,
        getHabitatById: () => null,
        getSuggestionsForAgent: () => ({ suggestions: [] }),
        claimTaskWithSession: () => ({ success: false }),
        getTaskById: () => null,
      });
      expect(await cs.claimNext("unowned-agent", "h1", "seam-test-cs-null")).toBeNull();
    });
  });

  describe("lifecycle", () => {
    it("shutdownAllWiring clears all cached managers", () => {
      const sm1 = getSessionManager("seam-lifecycle-shutdown-A", "/tmp/orcy-seam-test");
      const sm2 = getSessionManager("seam-lifecycle-shutdown-B", "/tmp/orcy-seam-test");
      shutdownAllWiring();
      const sm1After = getSessionManager("seam-lifecycle-shutdown-A", "/tmp/orcy-seam-test");
      const sm2After = getSessionManager("seam-lifecycle-shutdown-B", "/tmp/orcy-seam-test");
      expect(sm1).not.toBe(sm1After);
      expect(sm2).not.toBe(sm2After);
    });
  });
});
