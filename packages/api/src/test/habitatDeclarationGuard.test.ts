import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitats, users } from "../db/schema/index.js";
import { createHttpApplication } from "../httpApp.js";
import { createAgent } from "../repositories/agent.js";
import * as habitatRepo from "../repositories/habitat.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

// Keeps the shared public Habitat declaration listing exactly the fields the
// application serves. The declaration is read from its source and compared
// with the payloads of the real assembled application, so adding a served
// field, dropping one, or leaving one declared but never served fails here.

const ROOT = resolve(import.meta.dirname, "../../../..");
type Wire = Record<string, unknown>;

/** Without comments: block comments anywhere, `//` only where one starts a line. */
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/**
 * Top-level members of a declaration body, `?`-suffixed when optional. Nested
 * members never surface as top-level ones, and a member this cannot read throws
 * instead of being skipped.
 */
function members(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    if ("{[(".includes(body[i])) depth += 1;
    else if ("}])".includes(body[i])) depth -= 1;
    else if (body[i] === ";" && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.flatMap((part) => {
    const match = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*(\?)?\s*:/.exec(part);
    if (!match && part.trim()) throw new Error(`unreadable declaration member: ${part.trim()}`);
    return match ? [match[1] + (match[2] ?? "")] : [];
  });
}

const source = withoutComments(
  readFileSync(resolve(ROOT, "packages/shared/src/types/habitat.ts"), "utf-8"),
);

/** The body between the brace at `open` and the one that closes it. */
function bodyFrom(open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error("unbalanced declaration block in packages/shared/src/types/habitat.ts");
}

const interfaceAt = source.search(/export interface Habitat\s*\{/);
const alias = /export type PublicHabitat\s*=\s*Omit<\s*Habitat\s*,([^>]*)>\s*&\s*\{/.exec(source);
if (interfaceAt < 0 || !alias) {
  throw new Error("PublicHabitat is no longer `Omit<Habitat, …> & {…}`: teach this guard its new shape");
}
const bare = (name: string): string => name.replace(/\?$/, "");
const omitted = [...alias[1].matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
/** Fields of the public Habitat declaration: `Habitat` less what `PublicHabitat` omits, plus what it adds. */
const declared = [
  ...members(bodyFrom(source.indexOf("{", interfaceAt))).filter((name) => !omitted.includes(bare(name))),
  ...members(bodyFrom(alias.index + alias[0].length - 1)),
];

/**
 * How one served payload diverges from a declaration: a served field the
 * declaration lacks, then a required declared field the payload lacks. An
 * optional declared field counts as declared wherever it is served.
 */
function divergence(declaration: readonly string[], keys: readonly string[]): string[] {
  return [
    ...keys.filter((key) => !declaration.some((name) => bare(name) === key)).map((key) => `${key}: served but not declared`),
    ...declaration.filter((name) => name === bare(name) && !keys.includes(name)).map((name) => `${name}: declared required but not served`),
  ];
}

describe("PublicHabitat declaration against served Habitat payloads", () => {
  it("reads a declaration completely: documented and optional fields, never nested ones", () => {
    expect(
      members(
        withoutComments(
          "a: string;\n/** documented */ b?: number;\nnested: { x: string; y: number };\n// c\nd: string;",
        ),
      ),
    ).toEqual(["a", "b?", "nested", "d"]);
    expect(() => members("a: string; ???")).toThrow("unreadable declaration member");
    // `b` is optional, so serving it is fine; `d` is served and undeclared; `c` is required and not served.
    expect(divergence(["a", "b?", "c"], ["a", "b", "d"])).toEqual(["d: served but not declared", "c: declared required but not served"]);
  });

  it("documents both fields as read-only response fields", () => {
    const [, section = ""] = readFileSync(resolve(ROOT, "docs/API.md"), "utf-8").split("\n## Habitats\n");
    for (const field of ["ownerUserId", "carryOverPolicy"]) {
      const mentions = section.split("\n## ")[0].split("\n\n").filter((text) => text.includes(`\`${field}\``));
      expect(mentions.some((text) => /read-only/.test(text)), `${field}: no Habitats paragraph calls it read-only`).toBe(true);
    }
  });

  describe("through the assembled application", () => {
    // Sorted key sets of the masked webhook settings, as the wire carries them.
    const MASKED = {
      codeReviewSettings: ["autoApproveOnMerge", "githubRepositories", "gitlabProjects", "hasGithubSecret", "hasGitlabSecret", "taskPattern"],
      ciCdSettings: ["hasGithubSecret", "hasGitlabSecret", "taskPattern"],
    };
    let app: Awaited<ReturnType<typeof createHttpApplication>>;
    let human: { authorization: string };
    let agent: { "x-agent-api-key": string };
    let seededId: string;
    const lifecycle: Array<{ type: string; data: Wire }> = [];

    beforeEach(async () => {
      await initTestDb();
      const db = getDb();
      db.insert(users).values({ id: "owner", username: "owner", role: "editor", passwordHash: await bcrypt.hash("password", 4) }).run();
      // One board carrying everything the guard must observe: an owner, a
      // carry-over policy that is not the default, and synthetic webhook secrets.
      seededId = habitatRepo.createHabitat({ name: "Owned board" }).id;
      db.update(habitats).set({ ownerUserId: "owner", carryOverPolicy: "next_sprint" }).where(eq(habitats.id, seededId)).run();
      habitatRepo.updateHabitat(seededId, {
        codeReviewSettings: { githubSecret: "cr-github-synthetic", gitlabSecret: "cr-gitlab-synthetic", taskPattern: "cr-pattern", autoApproveOnMerge: false, githubRepositories: [], gitlabProjects: [] },
        ciCdSettings: { githubSecret: "ci-github-synthetic", gitlabSecret: "ci-gitlab-synthetic", taskPattern: "ci-pattern" },
      });
      app = await createHttpApplication({ logger: false });
      await app.installPluginRoutes([]);
      await app.finalize();
      const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "password" } });
      human = { authorization: `Bearer ${login.json<Wire>().token}` };
      agent = { "x-agent-api-key": createAgent({ name: "Agent", type: "claude-code", domain: "fullstack" }).plainApiKey };
      lifecycle.length = 0;
      // The stream writes `JSON.stringify(frame)`, so the same round trip is what a client receives.
      vi.spyOn(sseBroadcaster, "publish").mockImplementation((_habitatId, event) => {
        if (event.type === "habitat.created" || event.type === "habitat.updated") {
          lifecycle.push({ type: event.type, data: JSON.parse(JSON.stringify(event.data)) });
        }
      });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await app.close();
      closeDb();
    });

    // One route group serves both the current and the deprecated prefix.
    const prefixes = ["/api", "/api/v1"] as const;

    /** The read paths, for one actor: `[label, url]` for the single-board read (url ends in "/") and the list. */
    const reads = (actor: string): Array<[string, string]> =>
      prefixes.flatMap((prefix) => [
        [`${actor} GET ${prefix}/habitats/:id`, `${prefix}/habitats/`],
        [`${actor} GET ${prefix}/habitats`, `${prefix}/habitats`],
      ]);

    /** Every Habitat object the application serves, labelled by where it was served. */
    async function servedHabitats(): Promise<Array<[string, Wire]>> {
      const served: Array<[string, Wire]> = [];
      const call = async <T>(method: "GET" | "POST" | "PATCH", url: string, headers: Record<string, string>, payload?: Wire) => {
        const response = await app.inject({ method, url, headers, payload });
        expect(response.statusCode, `${method} ${url} answered ${response.statusCode}`).toBeLessThan(300);
        return response.json<T>();
      };
      const board = async (method: "GET" | "POST" | "PATCH", url: string, headers: Record<string, string>, payload?: Wire) =>
        (await call<{ habitat: Wire }>(method, url, headers, payload)).habitat;
      for (const [path, headers] of [["/api/habitats", human], ["/api/habitats/agent", agent]] as const) {
        served.push([`POST ${path}`, await board("POST", path, headers, { name: "Guard board" })]);
      }
      const id = String(served[0][1].id);
      for (const idOrSeeded of [id, seededId]) {
        served.push(["PATCH /api/habitats/:id", await board("PATCH", `/api/habitats/${idOrSeeded}`, human, { description: "patched" })]);
      }
      for (const [actor, headers] of [["human", human], ["agent", agent]] as const) {
        for (const [label, url] of reads(actor)) {
          // The single-board read is observed for the created board and the seeded one; the list covers both at once.
          for (const boardId of url.endsWith("/") ? [id, seededId] : [""]) {
            const body = await call<{ habitat: Wire } | { habitats: Wire[] }>("GET", `${url}${boardId}`, headers);
            for (const habitat of "habitats" in body ? body.habitats : [body.habitat]) served.push([label, habitat]);
          }
        }
      }
      for (const { type, data } of lifecycle) served.push([`SSE ${type}`, data]);
      return served;
    }

    const readLabels = (actors: readonly string[]): string[] => actors.flatMap((actor) => reads(actor).map(([label]) => label));

    it("declares exactly the fields the application serves, on every Habitat path", async () => {
      const served = await servedHabitats();
      // The paths really ran: a label gone from this set means a path went unobserved.
      const paths = ["POST /api/habitats", "POST /api/habitats/agent", "PATCH /api/habitats/:id", "SSE habitat.created", "SSE habitat.updated"];
      expect(new Set(served.map(([label]) => label))).toEqual(new Set([...paths, ...readLabels(["human", "agent"])]));
      for (const [label, habitat] of served) expect(divergence(declared, Object.keys(habitat)), label).toEqual([]);
      expect(
        declared.filter((name) => !served.some(([, habitat]) => bare(name) in habitat)),
        "declared but never served: remove it, or serve it",
      ).toEqual([]);
    });

    it("serves the stored owner and carry-over policy, and configured secrets only as presence booleans", async () => {
      // Create paths answer with fresh boards, which carry no secrets. The
      // seeded board carries all three, and must be seen on every path that
      // can return it: an empty loop here would prove nothing.
      const seeded = (await servedHabitats()).filter(([, { id }]) => id === seededId);
      expect(new Set(seeded.map(([label]) => label))).toEqual(new Set(["PATCH /api/habitats/:id", "SSE habitat.updated", ...readLabels(["human", "agent"])]));
      for (const [label, habitat] of seeded) {
        expect([habitat.ownerUserId, habitat.carryOverPolicy], label).toEqual(["owner", "next_sprint"]);
        for (const [settings, keys] of Object.entries(MASKED)) {
          expect(Object.keys(habitat[settings] as Wire).sort(), `${label} ${settings}`).toEqual(keys);
        }
        expect(JSON.stringify(habitat), label).not.toMatch(/githubSecret|gitlabSecret|synthetic/);
      }
    });

    it("keeps both fields read-only: create and update inputs carrying them change nothing", async () => {
      const ignored = { ownerUserId: "someone-else", carryOverPolicy: "none" };
      const patched = await app.inject({ method: "PATCH", url: `/api/habitats/${seededId}`, headers: human, payload: ignored });
      expect(patched.statusCode).toBe(200);
      const read = async (id: string): Promise<Wire> =>
        (await app.inject({ method: "GET", url: `/api/habitats/${id}`, headers: human })).json<{ habitat: Wire }>().habitat;
      const { ownerUserId, carryOverPolicy } = await read(seededId);
      expect([ownerUserId, carryOverPolicy]).toEqual(["owner", "next_sprint"]);
      const created = await app.inject({ method: "POST", url: "/api/habitats", headers: human, payload: { name: "Ignored keys", ...ignored } });
      expect(created.statusCode).toBe(201);
      const fresh = await read(String(created.json<{ habitat: Wire }>().habitat.id));
      expect([fresh.ownerUserId, fresh.carryOverPolicy]).toEqual([null, "backlog"]);
    });
  });
});
