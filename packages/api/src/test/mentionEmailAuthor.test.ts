// Mention emails name the stored comment author: comment service, broadcaster, notification service, template.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { SSEEvent } from "../models/index.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { remoteParticipants } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as commentRepo from "../repositories/comment.js";
import * as featureCommentRepo from "../repositories/featureComment.js";
import * as agentRepo from "../repositories/agent.js";
import * as userRepo from "../repositories/user.js";
import * as podRepo from "../repositories/remotePod.js";
import * as participantRepo from "../repositories/remoteParticipant.js";
import * as prefRepo from "../repositories/notificationPreferences.js";
import * as commentService from "../services/commentService.js";
import * as missionCommentService from "../services/missionCommentService.js";
import { processEvent } from "../services/notificationService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

// Read by emailService at module scope; the transport below only captures, so nothing is sent.
vi.hoisted(() => Object.assign(process.env, { SMTP_HOST: "smtp.proof.invalid", SMTP_USER: "u", SMTP_PASS: "p" }));
const sent: Array<{ to: string; html: string }> = [];
vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: async (mail: (typeof sent)[number]) => void sent.push(mail) }) },
}));

type AuthorType = "human" | "agent" | "remote_human" | "remote_orcy";
type Identity = { authorType: string; authorId: string };
type Publish = (authorType: AuthorType, authorId: string, content: string) => Identity & { id: string };
type Item = [kind: "task" | "mission", label: string, title: string, publish: Publish, stored: (id: string) => Identity | null];
type Author = [type: AuthorType, seed: () => string, shown: string];
const RECIPIENT = "mention-recipient";
const RECIPIENT_EMAIL = `${RECIPIENT}@example.invalid`;
let habitatId: string, missionId: string, taskId: string;
function mkUser(id: string, displayName: string, email: string): void {
  const now = new Date().toISOString();
  userRepo.createUser({ id, username: id, passwordHash: "hash", displayName, role: "editor", createdAt: now, updatedAt: now });
  userRepo.updateUserEmail(id, email);
}
const participant = (displayName: string) => participantRepo.createRemoteParticipant({
  remotePodId: podRepo.createRemotePod({ habitatId, name: "Proof Pod" }).id, habitatId, participantType: "remote_orcy", displayName,
}).id;
const ITEMS: Item[] = [
  ["task", "Task", "Mention Task", (t, id, content) => commentService.addComment(taskId, t, id, content), commentRepo.getCommentById],
  ["mission", "Mission", "Mention Mission", (t, id, content) => missionCommentService.addComment(missionId, t, id, content), featureCommentRepo.getCommentById],
];
const AUTHORS: Author[] = [
  ["human", () => { mkUser("mention-author", "Dana Human", "dana@example.invalid"); return "mention-author"; }, "Dana Human"],
  ["agent", () => agentRepo.createAgent({ name: "Mira Agent", type: "codex", domain: "ops" }).agent.id, "Mira Agent"],
  // A same-id local user must never answer for the author; the markup proves escaping.
  ["remote_human", () => { const id = participant("Rita <Remote> & Co"); mkUser(id, "Local Decoy", "decoy@example.invalid"); return id; }, "Rita &lt;Remote&gt; &amp; Co"],
  ["remote_orcy", () => participant("Rex Orcy"), "Rex Orcy"],
];
// Each leaves no resolvable participant behind.
const UNRESOLVED: Array<[why: string, seed: () => string]> = [
  ["never registered", () => "00000000-0000-4000-8000-000000000000"],
  ["deleted after registering", () => { const id = participant("Gone Participant"); getDb().delete(remoteParticipants).where(eq(remoteParticipants.id, id)).run(); return id; }],
  ["with an empty display name", () => participant("")],
  ["with a blank display name", () => participant(" \t ")],
];
/** Value cell of the email row with this label; the templates emit escaped text only. */
const row = (html: string, label: string) => RegExp(`${label}:</td><td[^>]*>([^<]*)</td>`).exec(html)?.[1];
/** Publishes one mentioning comment and returns it with what the real broadcaster fanned out. */
function fan(publish: Publish, authorType: AuthorType, authorId: string, content: string) {
  const events: SSEEvent[] = [];
  const unsubscribe = sseBroadcaster.subscribe(habitatId, (event) => events.push(event));
  const comment = publish(authorType, authorId, content);
  unsubscribe();
  const payload = (suffix: string) => events.find((event) => event.type.endsWith(suffix))?.data as { comment?: Identity } | undefined;
  return { comment, commented: payload(".commented")?.comment, mentioned: payload(".mentioned") };
}
const delivered = () => vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));

describe("mention email attribution", () => {
  beforeEach(async () => {
    await initTestDb();
    sent.length = 0;
    habitatId = habitatRepo.createHabitat({ name: "Mention Habitat" }).id;
    const columnId = columnRepo.createColumn({ habitatId, name: "Todo", order: 0 }).id;
    missionId = missionRepo.createMission({ habitatId, columnId, title: "Mention Mission", createdBy: "seed" }).id;
    taskId = taskRepo.createTask({ missionId, title: "Mention Task", createdBy: "seed" }).id;
    // A personal Habitat admits every human; the recipient opts into mention emails.
    mkUser(RECIPIENT, "Recipient Display", RECIPIENT_EMAIL);
    prefRepo.upsertPreferences(RECIPIENT, null, { taskMentioned: true });
  });
  afterEach(() => closeDb());

  it.each(ITEMS.flatMap((item) => AUTHORS.map((author) => [`${item[0]} x ${author[0]}`, item, author] as const)))(
    "%s: the email names the stored author and both events carry that one identity",
    async (_name, [kind, label, title, publish, stored], [type, seed, shown]) => {
      const authorId = seed();
      const { comment, commented, mentioned } = fan(publish, type, authorId, `ping @${RECIPIENT}`);
      // The defect: this cell held the recipient's own name.
      await delivered();
      expect(sent.map((mail) => mail.to)).toEqual([RECIPIENT_EMAIL]);
      expect(row(sent[0]!.html, "Mentioned by")).toBe(shown);
      expect(row(sent[0]!.html, label)).toBe(title);

      const identity = { authorType: type, authorId };
      for (const carried of [comment, stored(comment.id), commented, mentioned]) expect(carried).toMatchObject(identity);
      // Nothing else about the author rides the wire: no profile, email or resolved name.
      expect(Object.keys(mentioned ?? {})).toEqual([
        kind === "task" ? "taskId" : "missionId", "commentId", "authorType", "authorId",
        "mentionedType", "mentionedId", "mentionedName", "habitatId", "commentContent",
      ]);
    },
  );

  it.each(ITEMS.flatMap((item) => UNRESOLVED.map(([why, seed]) => [`${item[0]} author ${why}`, item[3], seed] as const)))(
    "%s: the cell reads Unknown, never a raw id, a local namesake or the recipient",
    async (_name, publish, seed) => {
      const authorId = seed();
      mkUser(authorId, "Local Decoy", "decoy@example.invalid");
      fan(publish, "remote_orcy", authorId, `ping @${RECIPIENT}`);
      await delivered();
      expect(sent.map((mail) => mail.to)).toEqual([RECIPIENT_EMAIL]);
      expect(row(sent[0]!.html, "Mentioned by")).toBe("Unknown");
      for (const leak of [authorId, "Local Decoy", "Gone Participant", "Recipient Display", ">System<"]) {
        expect(sent[0]!.html).not.toContain(leak);
      }
    },
  );

  it("one comment naming two humans emails each recipient once, both naming the author", async () => {
    mkUser("second-recipient", "Second Display", "second@example.invalid");
    prefRepo.upsertPreferences("second-recipient", null, { taskMentioned: true });
    const mira = agentRepo.createAgent({ name: "Mira Agent", type: "codex", domain: "ops" }).agent.id;
    fan(ITEMS[0][3], "agent", mira, `ping @${RECIPIENT} and @second-recipient`);
    await vi.waitFor(() => expect(sent.map((mail) => mail.to).toSorted()).toEqual([RECIPIENT_EMAIL, "second@example.invalid"]));
    expect(sent.map((mail) => row(mail.html, "Mentioned by"))).toEqual(["Mira Agent", "Mira Agent"]);
  });

  it("an adjacent arm resolves its local actor without reading remote participants", async () => {
    mkUser("review-author", "Dana Human", "dana@example.invalid");
    prefRepo.upsertPreferences("review-author", null, { taskReviewAssigned: true, taskMentioned: true });
    const remote = vi.spyOn(participantRepo, "getRemoteParticipantById");
    await processEvent("task.review_assigned", habitatId, { taskId, reviewerId: "review-author", actorId: "review-author" });
    expect(sent.map((mail) => mail.to)).toEqual(["dana@example.invalid"]);
    expect(row(sent[0]!.html, "Requested by")).toBe("Dana Human");
    expect(remote).not.toHaveBeenCalled();
    // Control: the same spy does see a remote author's lookup.
    sent.length = 0;
    fan(ITEMS[0][3], "remote_orcy", participant("Rex Orcy"), "ping @review-author");
    await delivered();
    expect(remote).toHaveBeenCalledTimes(1);
  });

  it("a direct caller's own mentionedByName still names the author", async () => {
    await processEvent("comment.mentioned", habitatId, { taskId, mentionedUserId: RECIPIENT, mentionedByName: "Legacy Author" });
    await delivered();
    expect(row(sent[0]!.html, "Mentioned by")).toBe("Legacy Author");
  });
});
