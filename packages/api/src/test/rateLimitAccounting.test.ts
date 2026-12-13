import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { perAgentRateLimit } from "../middleware/rateLimit.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("rate limit accounting", () => {
  it.each(["unusable", "ip"])("retains bounded state for the %s address pool", async (pool) => {
    vi.stubEnv("JWT_SECRET", "synthetic-rate-limit-secret");
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    const writes: Array<{ key: unknown; entry: { timestamps: number[] } }> = [];
    const set = Map.prototype.set;
    vi.spyOn(Map.prototype, "set").mockImplementation(function (
      this: Map<unknown, unknown>,
      key: unknown,
      value: unknown,
    ) {
      if (value && typeof value === "object" && "timestamps" in value && Array.isArray(value.timestamps)) {
        writes.push({ key, entry: value as { timestamps: number[] } });
      }
      return set.call(this, key, value);
    });

    const address = "192.0.2.80";
    const reply = { header: vi.fn() } as unknown as FastifyReply;
    const account = (index: number) => perAgentRateLimit({
      ip: address,
      routeOptions: { url: "/api/v1/auth/me", config: { authPolicy: "human" } },
      headers: pool === "ip" ? {} : { authorization: `Bearer unusable-fixture-${index}` },
    } as FastifyRequest, reply);

    for (let attempt = 0; attempt < 90; attempt += 1) {
      vi.setSystemTime(now + attempt * 100);
      if (attempt < 60) await expect(account(attempt)).resolves.toBeUndefined();
      else await expect(account(attempt)).rejects.toMatchObject({ statusCode: 429 });
    }
    expect(writes).toHaveLength(1);
    expect(writes[0]?.key).toBe(`${pool}:${address}`);
    expect(writes[0]?.entry.timestamps).toHaveLength(60);

    // At 60 seconds plus 3 seconds the oldest of the latest 60 drops out.
    // Refused attempts must still influence admission until they age out.
    vi.setSystemTime(now + 63_000);
    await expect(account(90)).resolves.toBeUndefined();
    await expect(account(91)).rejects.toMatchObject({ statusCode: 429 });
  });

  it.each([true, false])("groups IPv6 addresses by /64 and preserves IPv4 identity (presented: %s)", async presented => {
    const app = Fastify();
    app.get("/api/v1/fixture", { preHandler: perAgentRateLimit }, async () => ({ ok: true }));
    const remaining = async (remoteAddress: string) => (await app.inject({
      method: "GET", url: "/api/v1/fixture", remoteAddress,
      headers: presented ? { authorization: "invalid" } : {},
    })).headers["x-ratelimit-remaining"];
    try {
      expect(await remaining("2001:db8:1234:5::1")).toBe("59");
      expect(await remaining("2001:0DB8:1234:0005:ffff::2")).toBe("58");
      expect(await remaining("2001:db8:1234:6::1")).toBe("59");
      expect(await remaining("::ffff:192.0.2.120")).toBe("59");
      expect(await remaining("192.0.2.120")).toBe("58");
      expect(await remaining("::ffff:c000:279")).toBe("59");
    } finally {
      await app.close();
    }
  });

  it.each([
    { name: "the default", trustProxy: false, peer: "192.0.2.90", remaining: "58" },
    { name: "an untrusted peer", trustProxy: "192.0.2.93", peer: "192.0.2.91", remaining: "58" },
    { name: "a trusted peer", trustProxy: "192.0.2.93", peer: "192.0.2.93", remaining: "59" },
  ])("uses the Fastify client address for $name", async ({ trustProxy, peer, remaining }) => {
    const app = Fastify({ trustProxy });
    app.get("/api/v1/fixture", { preHandler: perAgentRateLimit }, async () => ({ ok: true }));
    const request = (forwarded: string) => app.inject({
      method: "GET", url: "/api/v1/fixture", remoteAddress: peer,
      headers: { authorization: "fixture-credential", "x-forwarded-for": forwarded },
    });
    try {
      expect((await request("198.51.100.1")).headers["x-ratelimit-remaining"]).toBe("59");
      expect((await request("198.51.100.2")).headers["x-ratelimit-remaining"]).toBe(remaining);
    } finally {
      await app.close();
    }
  });
});
