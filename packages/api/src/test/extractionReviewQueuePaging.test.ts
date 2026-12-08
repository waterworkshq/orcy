/**
 * Learning Loop review queue — paging through the served route.
 *
 * Exercises the REAL production route path: human-authenticated HTTP →
 * registered `humanAuth` guard → Habitat admission → Zod querystring
 * validation → REST handler → service → real SQL.
 *
 * Two kinds of test, kept apart so a failure names its defect:
 *
 * NEW BEHAVIOR (failed before paging shipped):
 * - N1 `limit` arrives as a URL string, parses as a strict decimal integer and
 *   keeps its 1–100 range.
 * - N2 Every page followed by another carries a `nextCursor`; following the
 *   cursors serves the whole queue exactly once.
 * - N3 Ordering is `lastSeenAt` descending, then `id` descending, so equal
 *   timestamps split across a page boundary deterministically.
 * - N4 Status and `findingType` filters apply in SQL before the limit.
 * - N5 A cursor is accepted only exactly as emitted, and only for an instant in
 *   the representation the queue issues; malformed, altered and repeated
 *   cursors are refused. Empty, exact-full and short pages end with
 *   `nextCursor: null`.
 * - N6 A cursor is a live position, not a snapshot: a proposal that leaves the
 *   queue or is seen again between pages causes no gap and no repeat.
 * - N7 Parameterized pages get the same admission and keep each Habitat's
 *   proposals to itself.
 *
 * PRESERVED BEHAVIOR (passed before and must keep passing):
 * - P1 Invalid limits get the typed validation response.
 * - P2 The default page is the 50 newest proposals; decided findings and other
 *   finding types stay out; the entry shape and values are unchanged.
 * - P3 Human-only and Habitat-membership admission; detail and CAS decisions.
 *
 * Mutate-and-revert: dropping the `id` tie-break, limiting before the status
 * or type filter, ignoring the cursor or misreporting a page end fails the
 * matching NEW test; parsing `limit` with `z.coerce.number()`, dropping a
 * filter, or widening admission fails the matching PRESERVED test too.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import type { ExtractionFindingType } from "@orcy/shared";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import { extractionRoutes } from "../routes/extraction.js";
import { getReviewQueue } from "../services/extractionReviewService.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as teamRepo from "../repositories/team.js";
import * as orgRepo from "../repositories/organization.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as agentRepo from "../repositories/agent.js";
import { extractedFindings, users } from "../db/schema/index.js";

// A per-run signing key: no credential literal is committed, and the test
// never depends on the ambient JWT_SECRET fallback.
const JWT_SECRET = randomBytes(32).toString("hex");

function makeToken(payload: { sub: string; username: string; role: string }): string {
  return jwt.sign(payload, JWT_SECRET, { issuer: "orcy" });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type FindingStatus = "proposed" | "accepted" | "rejected" | "superseded" | "withdrawn";

// Fixed clock: the queue orders by `lastSeenAt` and never filters on "now".
const BASE_MS = Date.UTC(2026, 0, 2, 3, 4, 5);
const MINUTE_MS = 60_000;
const at = (ms: number): string => new Date(ms).toISOString();

/** Id namespaces, one per group of findings, so groups never share an id. */
const PROPOSALS = "00000000";
const ACCEPTED = "aaaaaaaa";
const REJECTED = "rrrrrrrr";
const RISKS = "77777777";
const OTHER_HABITAT = "bbbbbbbb";

/**
 * Fixed zero-padded ids inside a namespace, so their byte order is known:
 * rank 1 sorts first, rank 10 after rank 9.
 */
function rankedId(rank: number, ns: string = PROPOSALS): string {
  return `${ns}-0000-4000-8000-${String(rank).padStart(12, "0")}`;
}
const rankedIds = (from: number, to: number, ns: string = PROPOSALS): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => rankedId(from + i, ns));

function insertFinding(opts: {
  habitatId: string;
  lastSeenAt: string;
  id?: string;
  status?: FindingStatus;
  findingType?: ExtractionFindingType;
}): string {
  const db = getDb();
  const findingId = opts.id ?? uuid();

  db.insert(extractedFindings)
    .values({
      id: findingId,
      habitatId: opts.habitatId,
      firstAttemptId: `att-${uuid()}`,
      lastSeenAttemptId: `att-${uuid()}`,
      lineageRootId: findingId,
      supersedesFindingId: null,
      revision: 1,
      extractorKey: "test_extractor",
      extractorVersion: 1,
      findingType: opts.findingType ?? "lesson",
      subject: "Test finding",
      body: "Test body",
      structuredPayload: null,
      confidence: 0.85,
      sampleSize: 10,
      completeness: "complete",
      visibilityCeiling: "habitat_member",
      fingerprint: `fp-${uuid()}`,
      evidenceDigest: `ed-${uuid()}`,
      status: opts.status ?? "proposed",
      decisionVersion: 1,
      firstSeenAt: opts.lastSeenAt,
      lastSeenAt: opts.lastSeenAt,
      occurrenceCount: 1,
      caveats: [],
    })
    .run();

  return findingId;
}

/**
 * `count` findings ranked newest first, one minute apart. Inserted oldest
 * first, so storage order differs from queue order.
 */
function seedRanked(
  habitatId: string,
  count: number,
  newestMs: number,
  opts: { status?: FindingStatus; findingType?: ExtractionFindingType; ns?: string } = {},
): void {
  for (let rank = count; rank >= 1; rank--) {
    insertFinding({
      habitatId,
      id: rankedId(rank, opts.ns),
      lastSeenAt: at(newestMs - (rank - 1) * MINUTE_MS),
      status: opts.status,
      findingType: opts.findingType,
    });
  }
}

/**
 * Mirrors the recurrence write in `persistCandidateWithClient`: `lastSeenAt`
 * and the occurrence count move; the finding keeps its id and status.
 */
function seeAgain(findingId: string, lastSeenAt: string): void {
  getDb()
    .update(extractedFindings)
    .set({
      lastSeenAt,
      occurrenceCount: sql`${extractedFindings.occurrenceCount} + 1`,
      updatedAt: lastSeenAt,
    })
    .where(eq(extractedFindings.id, findingId))
    .run();
}

function habitatOf(findingId: string): string {
  const row = getDb()
    .select({ habitatId: extractedFindings.habitatId })
    .from(extractedFindings)
    .where(eq(extractedFindings.id, findingId))
    .get();
  if (!row) throw new Error(`no finding ${findingId}`);
  return row.habitatId;
}

function ensureUser(userId: string): void {
  const db = getDb();
  if (db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get()) return;
  db.insert(users)
    .values({
      id: userId,
      username: userId,
      passwordHash: "hash",
      displayName: userId,
      role: "editor",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .run();
}

function createTeam(name: string, slug: string, memberIds: string[]): string {
  const org = orgRepo.createOrganization({ name, slug });
  const team = teamRepo.createTeam({ organizationId: org.id, name, slug });
  for (const userId of memberIds) {
    memberRepo.addMember({ teamId: team.id, userId, role: "member" });
  }
  return team.id;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

interface QueueEntry {
  id: string;
  findingType: string;
  subject: string;
  confidence: number;
  sampleSize: number;
  completeness: string;
  visibilityCeiling: string;
  decisionVersion: number;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrenceCount: number;
}

interface QueuePage {
  findings: QueueEntry[];
  nextCursor: string | null;
}

type Headers = Record<string, string>;

/** The served cursor wire form: base64url of JSON `[lastSeenAt, id]`. */
const encodeCursor = (lastSeenAt: string, id: string): string =>
  Buffer.from(JSON.stringify([lastSeenAt, id])).toString("base64url");

const decodeCursor = (cursor: string): unknown =>
  JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));

const base64url = (text: string): string => Buffer.from(text).toString("base64url");

/** A position nothing sorts after: the oldest page end that is still a cursor. */
const PAST_END = `cursor=${encodeCursor("1970-01-01T00:00:00.000Z", "0")}`;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await registerErrorHandler(app);
  await app.register(extractionRoutes);
  await app.ready();
  return app;
}

let app: FastifyInstance;
let habitatId: string;
let token: string;

const auth = (credential = token): Headers => ({ authorization: `Bearer ${credential}` });

function queueUrl(habitat: string, query = ""): string {
  return `/habitats/${habitat}/extraction/review/queue${query ? `?${query}` : ""}`;
}

function get(url: string, headers: Headers = auth()) {
  return app.inject({ method: "GET", url, headers });
}

/** One queue page; a non-200 fails here so a 400 or 429 cannot pass as "no rows". */
async function readPage(habitat: string, query = "", headers: Headers = auth()): Promise<QueuePage> {
  const res = await get(queueUrl(habitat, query), headers);
  expect(res.statusCode, query).toBe(200);
  return res.json();
}

const idsOf = (page: QueuePage): string[] => page.findings.map((f) => f.id);

/** The continuation of a page the test expects to be followed by another. */
function nextCursorOf(page: QueuePage): string {
  const cursor = page.nextCursor;
  if (!cursor) throw new Error("page has no continuation");
  return cursor;
}

/** Follows `nextCursor` until it is null, keeping every other query parameter. */
async function walk(habitat: string, query = "", headers: Headers = auth()): Promise<string[][]> {
  const pages: string[][] = [];
  let current = query;
  for (let guard = 0; guard < 100; guard++) {
    const page = await readPage(habitat, current, headers);
    pages.push(idsOf(page));
    if (page.nextCursor == null) return pages;
    current = query ? `${query}&cursor=${page.nextCursor}` : `cursor=${page.nextCursor}`;
  }
  throw new Error("walk did not terminate");
}

const flat = (pages: string[][]): string[] => pages.flat();

/** A CAS decision through the served route; returns the HTTP status. */
async function decide(
  habitat: string,
  findingId: string,
  decision: "accept" | "reject",
  expectedDecisionVersion: number,
  headers: Headers = auth(),
): Promise<number> {
  const res = await app.inject({
    method: "POST",
    url: `/habitats/${habitat}/extraction/findings/${findingId}/${decision}`,
    headers,
    payload: { expectedDecisionVersion, reason: "Reviewed from the queue" },
  });
  return res.statusCode;
}

beforeEach(async () => {
  await initTestDb();
  setJwtSecret(JWT_SECRET);
  app = await buildApp();
  habitatId = habitatRepo.createHabitat({ name: "Review Queue Habitat" }).id;
  token = makeToken({ sub: "user-1", username: "admin", role: "admin" });
});

afterEach(async () => {
  await app.close();
  await closeDb();
});

// ===========================================================================
// PRESERVED BEHAVIOR
// ===========================================================================

describe("review queue (preserved) — validation, default page, entry", () => {
  it("P1: rejects malformed, out-of-range and repeated limits with the typed validation response", async () => {
    seedRanked(habitatId, 3, BASE_MS);

    // `z.coerce.number()` would accept several of these before the range
    // checks: "0x10" and "1e3" parse, " 5 " trims, "1.0000000000000001" rounds.
    for (const query of [
      "limit=abc",
      "limit=1.5",
      "limit=1.0000000000000001",
      "limit=0x10",
      "limit=1e3",
      "limit=%205",
      "limit=-5",
      "limit=0",
      "limit=101",
      "limit=",
      "limit=2&limit=3",
    ]) {
      const res = await get(queueUrl(habitatId, query));

      expect(res.statusCode, query).toBe(400);
      const body = res.json() as { code: string; error: string };
      expect(body.code, query).toBe("VALIDATION_ERROR");
      expect(body.error, query).toBe("Validation failed");
    }
  });

  it("P2: serves the 50 newest proposals on the default page, newest first", async () => {
    seedRanked(habitatId, 120, BASE_MS);

    expect(idsOf(await readPage(habitatId))).toEqual(rankedIds(1, 50));
  });

  it("P2: orders by lastSeenAt descending even when ids run the other way", async () => {
    // Newest timestamp on the smallest id: time outranks id.
    insertFinding({ habitatId, id: rankedId(9), lastSeenAt: at(BASE_MS - 3 * MINUTE_MS) });
    insertFinding({ habitatId, id: rankedId(1), lastSeenAt: at(BASE_MS) });
    insertFinding({ habitatId, id: rankedId(5), lastSeenAt: at(BASE_MS - MINUTE_MS) });

    expect(idsOf(await readPage(habitatId))).toEqual([
      rankedId(1),
      rankedId(5),
      rankedId(9),
    ]);
  });

  it("P2: keeps decided findings and other finding types out of the default page", async () => {
    // 70 risks newer than every one of 55 lessons, so an unfiltered page of
    // proposals holds risks only. 80 accepted findings newer than every risk
    // and 40 rejected ones interleaved with them are not proposals.
    seedRanked(habitatId, 55, BASE_MS - 80 * MINUTE_MS);
    seedRanked(habitatId, 70, BASE_MS, { findingType: "risk", ns: RISKS });
    seedRanked(habitatId, 80, BASE_MS + 80 * MINUTE_MS, { status: "accepted", ns: ACCEPTED });
    seedRanked(habitatId, 40, BASE_MS - 5 * MINUTE_MS, { status: "rejected", ns: REJECTED });

    expect(idsOf(await readPage(habitatId))).toEqual(rankedIds(1, 50, RISKS));
    expect(idsOf(await readPage(habitatId, "findingType=risk"))).toEqual(
      rankedIds(1, 50, RISKS),
    );
    expect(idsOf(await readPage(habitatId, "findingType=lesson"))).toEqual(rankedIds(1, 50));
  });

  it("P2: returns no findings for an empty queue, decided-only findings or a filter without matches", async () => {
    expect((await readPage(habitatId)).findings).toEqual([]);

    seedRanked(habitatId, 3, BASE_MS, { status: "accepted", ns: ACCEPTED });
    expect((await readPage(habitatId)).findings).toEqual([]);
    expect((await readPage(habitatId, "findingType=risk")).findings).toEqual([]);
  });

  it("P2: keeps the entry shape and values", async () => {
    seedRanked(habitatId, 60, BASE_MS);

    const page = await readPage(habitatId);

    for (const entry of page.findings) {
      expect(Object.keys(entry).toSorted()).toEqual([
        "completeness",
        "confidence",
        "decisionVersion",
        "findingType",
        "firstSeenAt",
        "id",
        "lastSeenAt",
        "occurrenceCount",
        "sampleSize",
        "subject",
        "visibilityCeiling",
      ]);
    }
    const seenAt = at(BASE_MS - 49 * MINUTE_MS);
    expect(page.findings[49]).toEqual({
      id: rankedId(50),
      findingType: "lesson",
      subject: "Test finding",
      confidence: 0.85,
      sampleSize: 10,
      completeness: "complete",
      visibilityCeiling: "habitat_member",
      decisionVersion: 1,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      occurrenceCount: 1,
    });

    // A recurrence shows through the same fields.
    seeAgain(rankedId(1), at(BASE_MS + MINUTE_MS));
    expect((await readPage(habitatId)).findings[0]).toMatchObject({
      id: rankedId(1),
      lastSeenAt: at(BASE_MS + MINUTE_MS),
      occurrenceCount: 2,
    });
  });
});

describe("review queue (preserved) — admission, detail and decisions", () => {
  it("P3: stays human-only — no credentials, a bad token and an agent API key are refused", async () => {
    seedRanked(habitatId, 3, BASE_MS);
    const created = agentRepo.createAgent({ name: "queue-agent", type: "codex", domain: "ops" });

    for (const headers of [
      <Headers>{},
      { authorization: "Bearer not-a-token" },
      { "x-agent-api-key": created.plainApiKey },
    ]) {
      const res = await get(queueUrl(habitatId), headers);

      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
      expect(Object.keys(res.json()), JSON.stringify(headers)).not.toContain("findings");
    }
  });

  it("P3: admits team members only — an admin role without membership is refused", async () => {
    ensureUser("user-member");
    ensureUser("user-stranger");
    const teamId = createTeam("Queue Team", "queue-team", ["user-member"]);
    const teamHabitat = habitatRepo.createHabitat({ name: "Queue Team", teamId }).id;
    seedRanked(teamHabitat, 60, BASE_MS);
    const member = auth(makeToken({ sub: "user-member", username: "member", role: "editor" }));
    const stranger = auth(makeToken({ sub: "user-stranger", username: "stranger", role: "admin" }));

    expect(idsOf(await readPage(teamHabitat, "", member))).toEqual(rankedIds(1, 50));

    const res = await get(queueUrl(teamHabitat), stranger);
    expect(res.statusCode).toBe(403);
    expect((res.json() as { code: string }).code).toBe("BOARD_ACCESS_DENIED");
    expect(res.body).not.toContain(rankedId(1));
  });

  it("P3: keeps each Habitat's default page to its own proposals", async () => {
    ensureUser("user-member");
    const teamId = createTeam("Two Habitats", "two-habitats", ["user-member"]);
    const mine = habitatRepo.createHabitat({ name: "Mine", teamId }).id;
    const theirs = habitatRepo.createHabitat({ name: "Theirs", teamId }).id;
    seedRanked(mine, 60, BASE_MS);
    seedRanked(theirs, 3, BASE_MS - 86_400_000, { ns: OTHER_HABITAT });
    const member = auth(makeToken({ sub: "user-member", username: "member", role: "editor" }));

    const minePage = await readPage(mine, "", member);
    const theirsPage = await readPage(theirs, "", member);

    expect(minePage.findings.map((f) => habitatOf(f.id))).toEqual(
      rankedIds(1, 50).map(() => mine),
    );
    expect(idsOf(theirsPage)).toEqual(rankedIds(1, 3, OTHER_HABITAT));
    expect(minePage.findings.every((f) => f.id.startsWith(PROPOSALS))).toBe(true);
    expect(theirsPage.findings.every((f) => f.id.startsWith(OTHER_HABITAT))).toBe(true);
  });

  it("P3: answers 404 for an unknown Habitat", async () => {
    const res = await get(queueUrl("no-such-habitat"));

    expect(res.statusCode).toBe(404);
    expect((res.json() as { code: string }).code).toBe("NOT_FOUND");
  });

  it("P3: serves detail and CAS decisions by id for a proposal the default page omits", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const omitted = rankedId(60);

    const detail = await get(`/habitats/${habitatId}/extraction/findings/${omitted}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      finding: { id: omitted, habitatId, status: "proposed", decisionVersion: 1 },
      citations: [],
      reviews: [],
      scopeRefs: [],
    });

    // An id that does not exist does not resolve either.
    const elsewhere = await get(`/habitats/${habitatId}/extraction/findings/no-such-finding`);
    expect(elsewhere.statusCode).toBe(404);

    expect(await decide(habitatId, omitted, "accept", 1)).toBe(200);
    // The same version again loses the CAS; the decided state is refused too.
    expect(await decide(habitatId, omitted, "reject", 1)).toBe(409);
  });
});

// ===========================================================================
// NEW BEHAVIOR
// ===========================================================================

describe("review queue (new) — numeric URL limit", () => {
  it("N1: accepts a valid limit up to 100 and returns that many proposals, newest first", async () => {
    seedRanked(habitatId, 120, BASE_MS);

    expect(idsOf(await readPage(habitatId, "limit=100"))).toEqual(rankedIds(1, 100));
    expect(idsOf(await readPage(habitatId, "limit=7"))).toEqual(rankedIds(1, 7));
    expect(idsOf(await readPage(habitatId, "limit=1"))).toEqual([rankedId(1)]);
  });

  it("N1: keeps a page between 1 and 100 entries whatever limit the service is given", async () => {
    seedRanked(habitatId, 130, BASE_MS);

    // The route schema bounds HTTP input; the service bound covers other callers:
    // a page is never empty by arithmetic, never throws and never reads unbounded.
    const pageWith = (limit: number): QueuePage => getReviewQueue(habitatId, { limit });
    for (const [limit, expected] of [
      [1000, rankedIds(1, 100)],
      [Infinity, rankedIds(1, 100)],
      [NaN, rankedIds(1, 50)],
      [1.5, [rankedId(1)]],
      [0, [rankedId(1)]],
      [-5, [rankedId(1)]],
      [-Infinity, [rankedId(1)]],
    ] as Array<[number, string[]]>) {
      const page = pageWith(limit);

      expect(idsOf(page), String(limit)).toEqual(expected);
      expect(typeof page.nextCursor, String(limit)).toBe("string");
    }
    expect(decodeCursor(nextCursorOf(pageWith(1000)))).toEqual([
      at(BASE_MS - 99 * MINUTE_MS),
      rankedId(100),
    ]);
  });

  it("N2: reports a continuation after a full default page", async () => {
    seedRanked(habitatId, 51, BASE_MS);

    const first = await readPage(habitatId);

    expect(idsOf(first)).toEqual(rankedIds(1, 50));
    expect(first.nextCursor).toBe(encodeCursor(at(BASE_MS - 49 * MINUTE_MS), rankedId(50)));
  });
});

describe("review queue (new) — continuation and ordering", () => {
  it("N2: reaches the proposals beyond the default page once each, in queue order", async () => {
    seedRanked(habitatId, 60, BASE_MS);

    const first = await readPage(habitatId);
    const second = await readPage(habitatId, `cursor=${first.nextCursor}`);

    expect(idsOf(second)).toEqual(rankedIds(51, 60));
    expect(second.nextCursor).toBeNull();
    // The cursor is the position of the last entry the client was served.
    const last = first.findings.at(-1);
    if (!last) throw new Error("page one is empty");
    expect(decodeCursor(nextCursorOf(first))).toEqual([last.lastSeenAt, last.id]);
  });

  it("N2: walks every page of a long queue with no gap and no repeat", async () => {
    seedRanked(habitatId, 231, BASE_MS);

    const pages = await walk(habitatId, "limit=40");

    expect(pages.map((ids) => ids.length)).toEqual([40, 40, 40, 40, 40, 31]);
    expect(flat(pages)).toEqual(rankedIds(1, 231));
  });

  it("N3: splits equal lastSeenAt by id at the default page boundary", async () => {
    // Ranks 49–53 share one millisecond and were stored in rank order.
    seedRanked(habitatId, 48, BASE_MS);
    for (const rank of [49, 50, 51, 52, 53]) {
      insertFinding({ habitatId, id: rankedId(rank), lastSeenAt: at(BASE_MS - 48 * MINUTE_MS) });
    }
    for (let rank = 60; rank >= 54; rank--) {
      insertFinding({
        habitatId,
        id: rankedId(rank),
        lastSeenAt: at(BASE_MS - rank * MINUTE_MS),
      });
    }

    const first = await readPage(habitatId);
    const second = await readPage(habitatId, `cursor=${first.nextCursor}`);

    // The tie group is cut by id: 53 and 52 close page one, 51 50 49 open page two.
    expect(idsOf(first)).toEqual([...rankedIds(1, 48), rankedId(53), rankedId(52)]);
    expect(idsOf(second)).toEqual([...[51, 50, 49].map((r) => rankedId(r)), ...rankedIds(54, 60)]);
    expect(second.nextCursor).toBeNull();
  });

  it("N3: splits equal lastSeenAt by id across any page boundary, the same way every time", async () => {
    // Three proposals share one millisecond; two share an older one. Storage
    // order (insertion) is the reverse of `id` order inside both groups.
    const tiedMs = BASE_MS - MINUTE_MS;
    insertFinding({ habitatId, id: rankedId(1), lastSeenAt: at(tiedMs) });
    insertFinding({ habitatId, id: rankedId(2), lastSeenAt: at(tiedMs) });
    insertFinding({ habitatId, id: rankedId(3), lastSeenAt: at(tiedMs) });
    insertFinding({ habitatId, id: rankedId(4), lastSeenAt: at(tiedMs - MINUTE_MS) });
    insertFinding({ habitatId, id: rankedId(5), lastSeenAt: at(tiedMs - MINUTE_MS) });
    insertFinding({ habitatId, id: rankedId(6), lastSeenAt: at(tiedMs + MINUTE_MS) });

    const first = await readPage(habitatId, "limit=4");

    // 6 leads the tie group 3, 2, 1; the page ends on the group's last member.
    expect(idsOf(first)).toEqual([6, 3, 2, 1].map((rank) => rankedId(rank)));
    expect(decodeCursor(nextCursorOf(first))).toEqual([at(tiedMs), rankedId(1)]);

    const second = await readPage(habitatId, `cursor=${first.nextCursor}`);
    const again = await readPage(habitatId, `cursor=${first.nextCursor}`);

    expect(idsOf(second)).toEqual([5, 4].map((rank) => rankedId(rank)));
    expect(second.nextCursor).toBeNull();
    expect(again).toEqual(second);

    // Cutting inside the tie group: the rest of the group leads the next page.
    const narrow = await readPage(habitatId, "limit=3");
    expect(idsOf(narrow)).toEqual([6, 3, 2].map((rank) => rankedId(rank)));
    const narrowNext = await readPage(habitatId, `limit=3&cursor=${narrow.nextCursor}`);
    expect(idsOf(narrowNext)).toEqual([1, 5, 4].map((rank) => rankedId(rank)));
  });
});

describe("review queue (new) — filters before the limit", () => {
  it("N4: fills every page with proposals although newer decided findings sort ahead of them", async () => {
    // 80 accepted findings newer than every proposal, 40 rejected ones
    // interleaved with the proposals.
    seedRanked(habitatId, 60, BASE_MS - 10 * MINUTE_MS);
    seedRanked(habitatId, 80, BASE_MS, { status: "accepted", ns: ACCEPTED });
    seedRanked(habitatId, 40, BASE_MS - 5 * MINUTE_MS, { status: "rejected", ns: REJECTED });

    // Two pages: the default page, then the ten older proposals it omitted.
    expect(await walk(habitatId)).toEqual([rankedIds(1, 50), rankedIds(51, 60)]);
    // A limit as large as the whole queue is still one page of proposals only.
    const whole = await readPage(habitatId, "limit=60");
    expect(idsOf(whole)).toEqual(rankedIds(1, 60));
    expect(whole.nextCursor).toBeNull();
  });

  it("N4: applies findingType before the limit on every page of the filtered queue", async () => {
    // 70 risks newer than 55 lessons: an unfiltered page holds risks only.
    seedRanked(habitatId, 55, BASE_MS - 80 * MINUTE_MS);
    seedRanked(habitatId, 70, BASE_MS, { findingType: "risk", ns: RISKS });

    const lessons = await walk(habitatId, "findingType=lesson");
    const risks = await walk(habitatId, "findingType=risk&limit=30");

    expect(flat(lessons)).toEqual(rankedIds(1, 55));
    expect(lessons.map((ids) => ids.length)).toEqual([50, 5]);
    expect(flat(risks)).toEqual(rankedIds(1, 70, RISKS));
    expect(risks.map((ids) => ids.length)).toEqual([30, 30, 10]);
  });
});

describe("review queue (new) — cursor validation and page ends", () => {
  it("N5: rejects malformed and repeated cursors with the typed validation response", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const valid = (await readPage(habitatId)).nextCursor;

    // Every shape but the issued one: undecodable, not JSON, a JSON object,
    // the wrong tuple length, an empty part, a non-string part, an instant the
    // queue never issues, oversized. The JSON ones are
    // serialized exactly as the service serializes a position, so the shape is
    // the only thing wrong with them.
    for (const cursor of [
      "",
      "abc",
      "abc.def",
      base64url("not json"),
      base64url(JSON.stringify({ lastSeenAt: "2026-01-01T00:00:00.000Z", id: "a" })),
      base64url(JSON.stringify([1, 2])),
      base64url(JSON.stringify(["2026-01-01T00:00:00.000Z"])),
      base64url(JSON.stringify(["2026-01-01T00:00:00.000Z", "a", "b"])),
      base64url(JSON.stringify(["", "a"])),
      base64url(JSON.stringify(["2026-01-01T00:00:00.000Z", ""])),
      base64url(JSON.stringify(["2026-01-01T00:00:00.000Z", 7])),
      base64url(JSON.stringify(["zzz", "x"])),
      base64url(JSON.stringify(["abc", "def"])),
      base64url(JSON.stringify(["2026-01-02T03:04:05Z", "x"])),
      base64url(JSON.stringify(["2026-01-02T03:04:05.000+01:00", "x"])),
      base64url(JSON.stringify(["2026-13-40T25:61:61.000Z", "x"])),
      // Instants Date.parse accepts and silently moves to the next valid one.
      base64url(JSON.stringify(["2026-02-30T00:00:00.000Z", "x"])),
      base64url(JSON.stringify(["2026-02-29T00:00:00.000Z", "x"])),
      base64url(JSON.stringify(["2026-12-08T24:00:00.000Z", "x"])),
      "A".repeat(600),
    ]) {
      const res = await get(queueUrl(habitatId, `cursor=${cursor}`));

      expect(res.statusCode, cursor.slice(0, 40)).toBe(400);
      expect((res.json() as { code: string }).code, cursor.slice(0, 40)).toBe(
        "VALIDATION_ERROR",
      );
    }

    // Refusing those is about the form, not the calendar: a real leap day is an
    // instant the queue issues. Newer than every proposal, it is a position the
    // whole queue follows.
    const leapDay = await readPage(
      habitatId,
      `cursor=${encodeCursor("2028-02-29T00:00:00.000Z", "x")}`,
    );
    expect(idsOf(leapDay)).toEqual(rankedIds(1, 50));

    // A repeated parameter is not a cursor either, even when one copy is valid.
    const repeated = await get(queueUrl(habitatId, `cursor=${valid}&cursor=${valid}`));
    expect(repeated.statusCode).toBe(400);
    expect((repeated.json() as { code: string }).code).toBe("VALIDATION_ERROR");

    // The same token alone is the continuation it was issued for.
    expect(idsOf(await readPage(habitatId, `cursor=${valid}`))).toEqual(rankedIds(51, 60));
  });

  it("N5: accepts a cursor only in the emitted form; punctuation-mutated tokens are refused", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const issued = nextCursorOf(await readPage(habitatId));

    // The token exactly as issued continues the queue.
    expect(idsOf(await readPage(habitatId, `cursor=${issued}`))).toEqual(rankedIds(51, 60));

    // Buffer's base64url decoder is lenient: it drops characters outside the
    // alphabet and ignores padding, so every variant below decodes to exactly
    // the bytes of a valid token.
    const variants = [
      `${issued}!`,
      `${issued}=`,
      `${issued}==`,
      `!${issued}`,
      `=${issued}`,
      `${issued.slice(0, 2)}!${issued.slice(2)}`,
      `${issued}.`,
      `${issued},`,
      `${issued}%20`,
      `${issued}%0A`,
    ];
    for (const cursor of variants) {
      const res = await get(queueUrl(habitatId, `cursor=${cursor}`));

      expect(res.statusCode, cursor.slice(-8)).toBe(400);
      expect((res.json() as { code: string }).code).toBe("VALIDATION_ERROR");
    }

    // The standard base64 alphabet decodes to the same bytes as base64url,
    // whether `+` survives URL decoding or arrives as a space; so does any
    // other spelling of the same position.
    const stamp = at(BASE_MS - 49 * MINUTE_MS);
    const urlSafe = encodeCursor(stamp, "~");
    expect(urlSafe).toMatch(/[-_]/);
    expect(idsOf(await readPage(habitatId, `cursor=${urlSafe}`))).toEqual(rankedIds(50, 60));
    const respelled = base64url(`["${stamp}", "~"]`);
    const standard = urlSafe.replace(/-/g, "+").replace(/_/g, "/");
    for (const cursor of [respelled, standard, standard.replace(/\+/g, "%2B")]) {
      const res = await get(queueUrl(habitatId, `cursor=${cursor}`));

      expect(res.statusCode).toBe(400);
      expect((res.json() as { code: string }).code).toBe("VALIDATION_ERROR");
    }

    // Refusing the variants did not disturb the token itself.
    expect(idsOf(await readPage(habitatId, `cursor=${issued}`))).toEqual(rankedIds(51, 60));
  });

  it("N5: answers a well-formed cursor that nothing sorts after with an empty last page", async () => {
    seedRanked(habitatId, 3, BASE_MS);

    expect(await readPage(habitatId, PAST_END)).toEqual({ findings: [], nextCursor: null });
  });

  it("N5: ends an empty queue with no continuation", async () => {
    expect(await readPage(habitatId)).toEqual({ findings: [], nextCursor: null });
    expect(await readPage(habitatId, "findingType=risk&limit=100")).toEqual({
      findings: [],
      nextCursor: null,
    });
    seedRanked(habitatId, 3, BASE_MS, { status: "accepted", ns: ACCEPTED });
    expect(await readPage(habitatId)).toEqual({ findings: [], nextCursor: null });
  });

  it("N5: ends the queue on a page that exactly fills the limit", async () => {
    seedRanked(habitatId, 50, BASE_MS);

    for (const query of ["", "limit=50"]) {
      const exact = await readPage(habitatId, query);
      expect(idsOf(exact), query).toEqual(rankedIds(1, 50));
      expect(exact.nextCursor, query).toBeNull();
    }
  });

  it("N5: ends the queue on a page shorter than the limit", async () => {
    seedRanked(habitatId, 49, BASE_MS);

    for (const query of ["", "limit=50", "limit=100"]) {
      const short = await readPage(habitatId, query);
      expect(idsOf(short), query).toEqual(rankedIds(1, 49));
      expect(short.nextCursor, query).toBeNull();
    }
  });

  it("N5: reports a continuation when exactly one proposal follows a full page", async () => {
    seedRanked(habitatId, 101, BASE_MS);

    const first = await readPage(habitatId, "limit=100");
    const second = await readPage(habitatId, `limit=100&cursor=${first.nextCursor}`);

    expect(typeof first.nextCursor).toBe("string");
    expect(idsOf(second)).toEqual([rankedId(101)]);
    expect(second.nextCursor).toBeNull();
  });

  it("N5: ends on an exact full page reached through a cursor", async () => {
    seedRanked(habitatId, 60, BASE_MS);

    const pages = await walk(habitatId, "limit=30");

    expect(pages).toEqual([rankedIds(1, 30), rankedIds(31, 60)]);
  });

  it("N5: follows a cursor with a different limit than the page that issued it", async () => {
    seedRanked(habitatId, 12, BASE_MS);

    const first = await readPage(habitatId, "limit=5");
    const next = await readPage(habitatId, `limit=3&cursor=${first.nextCursor}`);

    expect(idsOf(first)).toEqual(rankedIds(1, 5));
    expect(idsOf(next)).toEqual(rankedIds(6, 8));
  });
});

describe("review queue (new) — live queue between pages", () => {
  it("N6: continues after the page's last proposal leaves the queue", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const first = await readPage(habitatId);
    const anchor = first.findings[49];
    if (!anchor || anchor.id !== rankedId(50)) throw new Error("unexpected page one");

    expect(await decide(habitatId, anchor.id, "reject", anchor.decisionVersion)).toBe(200);

    // The cursor's own row is gone from the queue; the position still holds.
    const pages = await walk(habitatId, `cursor=${first.nextCursor}`);
    expect(pages).toEqual([rankedIds(51, 60)]);
  });

  it("N6: skips proposals that left the queue after the page was served", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const first = await readPage(habitatId);
    for (const rank of [53, 56, 60]) {
      expect(await decide(habitatId, rankedId(rank), "accept", 1)).toBe(200);
    }

    expect(await walk(habitatId, `cursor=${first.nextCursor}`)).toEqual([
      [51, 52, 54, 55, 57, 58, 59].map((rank) => rankedId(rank)),
    ]);
  });

  it("N6: serves a proposal seen again at its new position and never twice", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const first = await readPage(habitatId);
    // 55 is still waiting past the cursor; 3 was already served on page one.
    seeAgain(rankedId(55), at(BASE_MS + MINUTE_MS));
    seeAgain(rankedId(3), at(BASE_MS + 2 * MINUTE_MS));

    // Both now sort ahead of the cursor: the old traversal does not repeat them.
    const continued = flat(await walk(habitatId, `cursor=${first.nextCursor}`));
    expect(continued).toEqual(rankedIds(51, 60).filter((id) => id !== rankedId(55)));

    // A fresh traversal finds both first, and everything else exactly once.
    const restarted = flat(await walk(habitatId));
    expect(restarted.slice(0, 3)).toEqual([rankedId(3), rankedId(55), rankedId(1)]);
    expect(restarted.toSorted()).toEqual(rankedIds(1, 60).toSorted());
  });

  it("N6: leaves later pages alone when a proposal newer than the cursor arrives", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const first = await readPage(habitatId);
    insertFinding({ habitatId, id: rankedId(500), lastSeenAt: at(BASE_MS + MINUTE_MS) });

    expect(flat(await walk(habitatId, `cursor=${first.nextCursor}`))).toEqual(
      rankedIds(51, 60),
    );
    expect(idsOf(await readPage(habitatId, "limit=2"))).toEqual([rankedId(500), rankedId(1)]);
  });

  it("N6: serves the omitted proposal through the queue and decides it with the served version", async () => {
    seedRanked(habitatId, 60, BASE_MS);
    const first = await readPage(habitatId);
    const oldest = (await readPage(habitatId, `cursor=${first.nextCursor}`)).findings.at(-1);
    if (!oldest || oldest.id !== rankedId(60)) throw new Error("oldest proposal not served");

    expect(await decide(habitatId, oldest.id, "reject", oldest.decisionVersion)).toBe(200);
    expect(await decide(habitatId, oldest.id, "accept", oldest.decisionVersion)).toBe(409);
    expect(flat(await walk(habitatId, `cursor=${first.nextCursor}`))).toEqual(
      rankedIds(51, 59),
    );
  });
});

describe("review queue (new) — admission and scope on parameterized pages", () => {
  it("N7: guards pages with a limit or a cursor exactly like the first page", async () => {
    seedRanked(habitatId, 3, BASE_MS);
    const created = agentRepo.createAgent({ name: "queue-agent", type: "codex", domain: "ops" });

    for (const headers of [
      <Headers>{},
      { authorization: "Bearer not-a-token" },
      { "x-agent-api-key": created.plainApiKey },
    ]) {
      for (const query of ["limit=100", PAST_END]) {
        const res = await get(queueUrl(habitatId, query), headers);

        expect(res.statusCode, `${JSON.stringify(headers)} ${query}`).toBe(401);
        expect(Object.keys(res.json())).not.toContain("findings");
      }
    }
  });

  it("N7: admits team members only, on later pages too", async () => {
    ensureUser("user-member");
    ensureUser("user-stranger");
    const teamId = createTeam("Queue Team", "queue-team", ["user-member"]);
    const teamHabitat = habitatRepo.createHabitat({ name: "Queue Team", teamId }).id;
    seedRanked(teamHabitat, 60, BASE_MS);
    const member = auth(makeToken({ sub: "user-member", username: "member", role: "editor" }));
    const stranger = auth(makeToken({ sub: "user-stranger", username: "stranger", role: "admin" }));

    const first = await readPage(teamHabitat, "", member);
    expect(flat(await walk(teamHabitat, `cursor=${first.nextCursor}`, member))).toEqual(
      rankedIds(51, 60),
    );

    for (const query of [`cursor=${first.nextCursor}`, PAST_END]) {
      const res = await get(queueUrl(teamHabitat, query), stranger);

      expect(res.statusCode, query).toBe(403);
      expect((res.json() as { code: string }).code, query).toBe("BOARD_ACCESS_DENIED");
      expect(res.body).not.toContain(rankedId(1));
    }
  });

  it("N7: lands a cursor minted on another Habitat only on the addressed Habitat's proposals", async () => {
    ensureUser("user-member");
    const teamId = createTeam("Two Habitats", "two-habitats", ["user-member"]);
    const mine = habitatRepo.createHabitat({ name: "Mine", teamId }).id;
    const theirs = habitatRepo.createHabitat({ name: "Theirs", teamId }).id;
    seedRanked(mine, 60, BASE_MS);
    seedRanked(theirs, 3, BASE_MS - 86_400_000, { ns: OTHER_HABITAT });
    const member = auth(makeToken({ sub: "user-member", username: "member", role: "editor" }));

    expect(flat(await walk(mine, "", member))).toEqual(rankedIds(1, 60));

    // A cursor is a position in the addressed Habitat's own queue, not a grant.
    const foreign = await readPage(
      theirs,
      `cursor=${encodeCursor(at(BASE_MS - 49 * MINUTE_MS), rankedId(50))}`,
      member,
    );
    expect(idsOf(foreign)).toEqual(rankedIds(1, 3, OTHER_HABITAT));
    expect(foreign.findings.every((f) => habitatOf(f.id) === theirs)).toBe(true);
  });
});
