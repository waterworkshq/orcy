import * as repo from "../repositories/habitatSkill.js";
import type { HabitatSkillSignal, SkillCategory } from "../repositories/habitatSkill.js";
import type { ExperienceCategory } from "@orcy/shared";
import * as taskRepo from "../repositories/task.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as pulseService from "./pulseService.js";
import * as taskLifecycle from "./tasks/task-lifecycle.js";
import * as commentService from "./commentService.js";
import { logger } from "../lib/logger.js";

const SKILL_CATEGORY_MAP: Record<string, SkillCategory> = {
  finding: "convention",
  directive: "convention",
  context: "domain_knowledge",
  warning: "pitfall",
  blocker: "pitfall",
  handoff: "agent_insight",
  // Plugin-detector output (ADR-0013) lands in its own skill category so the reader can
  // distinguish "agent self-report" from "plugin regex match" — lower trust weighting in
  // v0.23 triage depends on this provenance split.
  detected: "detected_patterns",
};

/**
 * Maps an agent self-reporting {@link ExperienceCategory} to the {@link SkillCategory} used for habitat skill ingestion.
 * Per the locked v0.20 decision: `stuck`/`confused`/`backtrack` → pitfall, `surprised`/`ambiguous` → domain_knowledge,
 * `sidetracked` → anti_patterns (v0.20.1: added `anti_patterns` to `SkillCategory`, replacing the v0.20.0 `pitfall` stopgap),
 * `smooth` → pattern.
 */
export const EXPERIENCE_CATEGORY_TO_SKILL: Record<ExperienceCategory, SkillCategory> = {
  stuck: "pitfall",
  confused: "pitfall",
  backtrack: "pitfall",
  surprised: "domain_knowledge",
  ambiguous: "domain_knowledge",
  sidetracked: "anti_patterns",
  smooth: "pattern",
};

/** Maps a raw pulse `signalType` string to the corresponding {@link SkillCategory}, defaulting to `agent_insight` when the type is unknown; no side effects. */
export function classifyPulseToCategory(signalType: string): SkillCategory {
  return SKILL_CATEGORY_MAP[signalType] ?? "agent_insight";
}

/** Maps an agent self-reporting {@link ExperienceCategory} to its target {@link SkillCategory}, defaulting to `agent_insight` for unknown values; no side effects. */
export function classifyExperienceToCategory(category: string): SkillCategory {
  return (
    (EXPERIENCE_CATEGORY_TO_SKILL as Record<string, SkillCategory>)[category] ?? "agent_insight"
  );
}

/** Returns a stable, lowercased cluster key for a free-text subject (truncated to 80 chars and suffixed with a hash) so semantically equivalent strings collapse to the same `clusterKey` on a {@link HabitatSkillSignal}; no side effects. */
export function normalize(subject: string): string {
  const cleaned = subject
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const prefix = cleaned.slice(0, 80);
  const hash = hashCode(cleaned).toString(36);
  return `${prefix}#${hash}`;
}

function hashCode(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  }
  return h >>> 0;
}

function recalculateCrossMissionCounts(
  habitatId: string,
  allSignals: HabitatSkillSignal[],
): Map<string, number> {
  // A cluster is consolidated into one row per habitat; its task references,
  // rather than additional signal rows, carry the cross-mission evidence.
  const references = new Map<string, string[]>();
  for (const signal of allSignals) {
    const parsed: unknown = parseJsonArray(signal.sourceTaskIds);
    references.set(
      signal.id,
      Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [],
    );
  }
  const taskMissions = repo.getSourceTaskMissions(habitatId, [...references.values()].flat());
  const counts = new Map<string, number>();
  for (const signal of allSignals) {
    const missions = new Set<string>();
    for (const id of references.get(signal.id) ?? []) {
      const missionId = taskMissions.get(id);
      if (missionId) missions.add(missionId);
    }
    counts.set(signal.id, missions.size);
  }
  return counts;
}

function parseJsonArray(val: string | null | undefined): string[] {
  if (!val) return [];
  try {
    return JSON.parse(val);
  } catch {
    return [];
  }
}

function ingestSignal(signal: {
  habitatId: string;
  skillCategory: SkillCategory;
  sourceSignalType: string;
  subject: string;
  content: string;
  sourceType: "pulse" | "task_event" | "comment";
  sourceId: string;
  agentId?: string;
}): void {
  const canonicalIdentity = repo.cleanSkillText(signal.subject);
  if (!canonicalIdentity) return;

  const truncatedSubject =
    signal.subject.length > 120
      ? signal.subject.slice(0, 120).trimEnd() + "..."
      : signal.subject;
  repo.reinforceOrCreateCanonicalSignal({
    habitatId: signal.habitatId,
    canonicalIdentity,
    clusterKey: normalize(signal.subject),
    legacyClusterKeys: [normalize(truncatedSubject)],
    skillCategory: signal.skillCategory,
    sourceSignalType: signal.sourceSignalType,
    sourceType: signal.sourceType,
    subject: signal.subject,
    summary: signal.content || undefined,
    sourceId: signal.sourceId,
    agentId: signal.agentId,
    initialFailedTasks: signal.sourceType === "task_event" ? 1 : undefined,
  });
}

/** Upserts a {@link HabitatSkillSignal} for a pulse event keyed by the normalized subject (skipping system pulses and Q/A signal types); side effect: persists via the repository and logs but swallows errors. */
export function ingestFromPulse(opts: {
  habitatId: string;
  signalType: string;
  subject: string;
  body: string;
  pulseId: string;
  fromType: "human" | "agent" | "system" | "remote_human" | "remote_orcy";
  fromId: string;
}): void {
  try {
    // System-authored pulses (emitAutoSignal, internal markers) are normally excluded from skill
    // ingestion — they are bookkeeping, not learning signal. The exception is detected signals
    // (ADR-0013): their `fromType` is "system" (server-injected provenance per PulseWriter) but
    // they ARE real observations authored by detector plugins and MUST be ingested into the
    // `detected_patterns` skill category. The signalType-based exemption keeps them flowing
    // through classifyPulseToCategory → SKILL_CATEGORY_MAP["detected"] → ingestSignal.
    if (
      (opts.fromType === "system" && opts.signalType !== "detected") ||
      opts.signalType === "question" ||
      opts.signalType === "answer"
    )
      return;
    const skillCategory = classifyPulseToCategory(opts.signalType);
    ingestSignal({
      habitatId: opts.habitatId,
      skillCategory,
      sourceSignalType: opts.signalType,
      subject: opts.subject,
      content: opts.body,
      sourceType: "pulse",
      sourceId: opts.pulseId,
      agentId: opts.fromId,
    });
  } catch (err) {
    logger.error({ err }, "Habitat skill signal ingestion failed (pulse)");
  }
}

/**
 * Upserts a {@link HabitatSkillSignal} for an experience self-report, mapping the agent's `experience` category to a
 * skill category via {@link EXPERIENCE_CATEGORY_TO_SKILL} and recording `sourceSignalType: "experience"` so downstream
 * filters can recover the implicit provenance;
 * side effect: persists via the repository, logs and swallows errors, and skips system-originated signals.
 */
export function ingestExperienceSignal(opts: {
  habitatId: string;
  subject: string;
  body: string;
  pulseId: string;
  fromType: "human" | "agent" | "system" | "remote_human" | "remote_orcy";
  fromId: string;
  experience: ExperienceCategory;
}): void {
  try {
    if (opts.fromType === "system") return;
    const skillCategory = classifyExperienceToCategory(opts.experience);
    ingestSignal({
      habitatId: opts.habitatId,
      skillCategory,
      sourceSignalType: "experience",
      subject: opts.subject,
      content: opts.body,
      sourceType: "pulse",
      sourceId: opts.pulseId,
      agentId: opts.fromId,
    });
  } catch (err) {
    logger.error({ err }, "Habitat skill signal ingestion failed (experience)");
  }
}

/** Upserts a `pitfall` {@link HabitatSkillSignal} for a rejected or failed task event (tagged `warning` for rejection, `blocker` for failure); side effect: persists via the repository and logs but swallows errors. */
export function ingestFromTaskEvent(opts: {
  habitatId: string;
  eventType: string;
  taskTitle: string;
  reason?: string;
  taskId: string;
  associatedAgentId?: string;
}): void {
  try {
    if (opts.eventType !== "rejected" && opts.eventType !== "failed") return;
    ingestSignal({
      habitatId: opts.habitatId,
      skillCategory: "pitfall",
      sourceSignalType: opts.eventType === "rejected" ? "warning" : "blocker",
      subject: `${opts.eventType === "rejected" ? "Rejection" : "Failure"}: ${opts.taskTitle}`,
      content: opts.reason ?? "",
      sourceType: "task_event",
      sourceId: opts.taskId,
      agentId: opts.associatedAgentId,
    });
  } catch (err) {
    logger.error({ err }, "Habitat skill signal ingestion failed (task event)");
  }
}

/** Increments the `successfulTasks` counter of the signal whose canonical identity matches the normalized title or its `Rejection:`/`Failure:` variant (never by compact `cluster_key` alone); side effect: persists the update and logs but swallows errors. */
export function ingestFromTaskSuccess(opts: {
  habitatId: string;
  taskTitle: string;
  taskId: string;
  associatedAgentId?: string;
}): void {
  try {
    const candidates = [
      opts.taskTitle,
      `Rejection: ${opts.taskTitle}`,
      `Failure: ${opts.taskTitle}`,
    ].map((text) => ({ canonicalIdentity: repo.cleanSkillText(text), clusterKey: normalize(text) }));
    repo.incrementCanonicalTaskSuccess(opts.habitatId, candidates);
  } catch (err) {
    logger.error({ err }, "Habitat skill signal ingestion failed (task success)");
  }
}

/** Upserts a non-human comment as an `agent_insight` {@link HabitatSkillSignal} with a truncated subject; side effect: persists via the repository and logs but swallows errors. */
export function ingestFromComment(opts: {
  habitatId: string;
  taskId: string;
  content: string;
  authorType: "human" | "agent";
  authorId: string;
  commentId: string;
}): void {
  try {
    if (opts.authorType === "human") return;
    const subject =
      opts.content.length > 120 ? opts.content.slice(0, 120).trimEnd() + "..." : opts.content;
    ingestSignal({
      habitatId: opts.habitatId,
      skillCategory: "agent_insight",
      sourceSignalType: "agent_comment",
      subject,
      content: opts.content,
      sourceType: "comment",
      sourceId: opts.commentId,
      agentId: opts.authorId,
    });
  } catch (err) {
    logger.error({ err }, "Habitat skill signal ingestion failed (comment)");
  }
}

/** Returns a weighted 0-1 strength score for a {@link HabitatSkillSignal} combining frequency (35%), recency over 30 days (25%), agent corroboration (25%), and task success ratio (15%); no side effects. */
export function calculateStrength(signal: HabitatSkillSignal): number {
  const now = Date.now();
  const daysSinceLast = (now - new Date(signal.lastSeenAt).getTime()) / (1000 * 60 * 60 * 24);

  const frequencyScore = Math.min(signal.frequency / 5, 1.0);
  const recencyScore = Math.max(1.0 - daysSinceLast / 30, 0.0);
  const corroborationScore = Math.min(signal.corroboratingAgents / 3, 1.0);

  const totalOutcomes = signal.successfulTasks + signal.failedTasks;
  const outcomeScore = totalOutcomes > 0 ? signal.successfulTasks / totalOutcomes : 0.5;

  return (
    frequencyScore * 0.35 + recencyScore * 0.25 + corroborationScore * 0.25 + outcomeScore * 0.15
  );
}

/** Returns an upgraded {@link SkillCategory} for a {@link HabitatSkillSignal} once frequency and corroboration thresholds are met, promoting `convention` to `domain_knowledge` or any category to `pattern`; no side effects. */
export function reclassifyCategory(signal: HabitatSkillSignal): SkillCategory {
  if (
    signal.frequency >= 3 &&
    signal.corroboratingAgents >= 2 &&
    signal.skillCategory === "convention"
  ) {
    return "domain_knowledge";
  }
  // Detected signals must NEVER be promoted to "pattern" — they are plugin-attributed,
  // not agent-observed, and must stay categorically distinct so v0.23 triage can weight
  // them differently (ADR-0013).
  if (signal.skillCategory === "detected_patterns") {
    return "detected_patterns";
  }
  if (signal.frequency >= 3 && signal.crossMissionCount >= 2) {
    return "pattern";
  }
  return signal.skillCategory as SkillCategory;
}

/** Recomputes strength, reclassifies the category, and toggles `promotedToSkill` for every {@link HabitatSkillSignal} in the habitat; side effect: persists updates via the repository and recomputes cross-mission counts. */
export function scoreAllSignals(habitatId: string): void {
  const signals = repo.getAllSignalsByHabitat(habitatId);
  const counts = recalculateCrossMissionCounts(habitatId, signals);
  for (const signal of signals) {
    const strength = calculateStrength(signal);
    const crossMissionCount = counts.get(signal.id) ?? 0;
    // New evidence takes effect next pass, but vanished evidence cannot promote now.
    const newCategory = reclassifyCategory({
      ...signal,
      crossMissionCount: Math.min(signal.crossMissionCount, crossMissionCount),
    });

    const promotedToSkill = strength >= 0.6 ? 1 : strength < 0.2 ? 0 : signal.promotedToSkill;

    if (
      strength !== signal.strength ||
      newCategory !== signal.skillCategory ||
      promotedToSkill !== signal.promotedToSkill ||
      crossMissionCount !== signal.crossMissionCount
    ) {
      repo.updateSignal(signal.id, {
        strength,
        skillCategory: newCategory,
        promotedToSkill,
        crossMissionCount,
      });
    }
  }
}

/** Creates or reinforces a manually-contributed {@link HabitatSkillSignal} by exact canonical insight identity (legacy rows only when retained text proves identity), returning the resulting row (or `null` on failure); side effect: persists via the repository and logs but swallows errors. */
export function contributeSignal(
  habitatId: string,
  opts: {
    insight: string;
    skillCategory?: SkillCategory;
  },
): HabitatSkillSignal | null {
  try {
    const category = opts.skillCategory ?? "agent_insight";
    const subject =
      opts.insight.length > 120 ? opts.insight.slice(0, 120).trimEnd() + "..." : opts.insight;

    const canonicalIdentity = repo.cleanSkillText(opts.insight);
    return repo.reinforceOrCreateCanonicalSignal({
      habitatId,
      canonicalIdentity,
      clusterKey: normalize(opts.insight),
      legacyClusterKeys: [normalize(subject)],
      skillCategory: category,
      sourceSignalType: "manual_contribution",
      sourceType: "manual",
      subject,
      summary: opts.insight,
      strength: 0.3,
    }).signal;
  } catch (err) {
    logger.error({ err }, "Habitat skill contribute failed");
    return null;
  }
}

/** Escapes Markdown special characters in `text` so the value renders literally inside list items of the generated skill document; no side effects. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([*_[\]`~#|>\\])/g, "\\$1");
}

/** Renders the promoted {@link HabitatSkillSignal} entries for a habitat into a grouped Markdown document (architecture, patterns, pitfalls, domain, insights) with a header summary and confidence label; no side effects (read-only). */
export function generateSkillDocument(habitatId: string): string {
  const signals = repo.getPromotedSignals(habitatId);
  const habitat = habitatRepo.getHabitatById(habitatId);
  const habitatName = habitat?.name ?? "Unknown";

  const sections: Record<string, HabitatSkillSignal[]> = {
    architecture: signals.filter((s) => s.skillCategory === "convention"),
    patterns: signals.filter((s) => s.skillCategory === "pattern"),
    pitfalls: signals.filter((s) => s.skillCategory === "pitfall"),
    antiPatterns: signals.filter((s) => s.skillCategory === "anti_patterns"),
    domain: signals.filter((s) => s.skillCategory === "domain_knowledge"),
    insights: signals.filter((s) => s.skillCategory === "agent_insight"),
    detectedPatterns: signals.filter((s) => s.skillCategory === "detected_patterns"),
  };

  const avgStrength =
    signals.length > 0 ? signals.reduce((sum, s) => sum + s.strength, 0) / signals.length : 0;

  let md = `# Habitat Knowledge: ${habitatName}\n\n`;
  md += `Generated: ${new Date().toISOString().split("T")[0]}`;
  md += ` | Signals: ${signals.length}`;
  md += ` | Confidence: ${avgStrength > 0.7 ? "high" : avgStrength > 0.4 ? "medium" : "low"}\n\n`;

  const renderSection = (title: string, items: HabitatSkillSignal[]) => {
    if (!items.length) return;
    md += `## ${title}\n`;
    for (const s of items) {
      md += `- ${escapeMarkdown(s.summary ?? s.subject)} (x${s.frequency})\n`;
    }
    md += "\n";
  };

  renderSection("Architecture & Conventions", sections.architecture);
  renderSection("Patterns", sections.patterns);
  renderSection("Pitfalls", sections.pitfalls);
  renderSection("Anti-Patterns", sections.antiPatterns);
  renderSection("Domain Knowledge", sections.domain);
  renderSection("Agent Insights", sections.insights);
  renderSection("Plugin-Detected Patterns", sections.detectedPatterns);

  return md;
}

/** Re-scores all signals, regenerates the Markdown document, and persists the resulting habitat skill content; side effect: writes the skill row (creating it if missing) and triggers cross-mission count updates. */
export function regenerateSkill(habitatId: string): void {
  scoreAllSignals(habitatId);
  const content = generateSkillDocument(habitatId);

  const signals = repo.getPromotedSignals(habitatId);
  const avgStrength =
    signals.length > 0 ? signals.reduce((sum, s) => sum + s.strength, 0) / signals.length : 0;

  repo.getOrCreateSkill(habitatId);
  repo.updateSkillContent(habitatId, content, signals.length, avgStrength);
}

/** Regenerates the skill document for every habitat with signals, yielding to the event loop between habitats; side effect: writes skill rows and aggregates per-habitat errors into the returned `{ regenerated, errors }` counts. */
export async function regenerateAllSkills(): Promise<{ regenerated: number; errors: number }> {
  const habitatIds = repo.getAllSignalHabitatIds();
  let regenerated = 0;
  let errors = 0;
  for (const id of habitatIds) {
    try {
      regenerateSkill(id);
      regenerated++;
      await new Promise<void>((resolve) => setImmediate(resolve));
    } catch (err) {
      logger.error({ err, habitatId: id }, "Failed to regenerate skill");
      errors++;
    }
  }
  return { regenerated, errors };
}

/** Subscribes the pulse, task lifecycle, and comment creation events to their corresponding ingest functions; side effect: registers listeners on upstream services and must be called once at startup. */
export function initSkillHooks(): void {
  pulseService.onPulseCreated((pulse) => {
    if (pulse.signalType === "experience") {
      const experience = pulse.metadata?.experience as ExperienceCategory | undefined;
      if (!experience) return;
      ingestExperienceSignal({
        habitatId: pulse.habitatId,
        subject: pulse.subject,
        body: pulse.body,
        pulseId: pulse.id,
        fromType: pulse.fromType,
        fromId: pulse.fromId,
        experience,
      });
      return;
    }

    ingestFromPulse({
      habitatId: pulse.habitatId,
      signalType: pulse.signalType,
      subject: pulse.subject,
      body: pulse.body,
      pulseId: pulse.id,
      fromType: pulse.fromType,
      fromId: pulse.fromId,
    });
  });

  taskLifecycle.onTaskEvent((opts) => {
    const task = taskRepo.getTaskById(opts.taskId);
    if (!task) return;

    if (opts.event === "rejected" || opts.event === "failed") {
      ingestFromTaskEvent({
        habitatId: opts.habitatId,
        eventType: opts.event,
        taskTitle: task.title,
        reason: opts.metadata?.reason as string | undefined,
        taskId: opts.taskId,
        associatedAgentId: task.assignedAgentId ?? undefined,
      });
    } else if (opts.event === "completed" || opts.event === "approved") {
      ingestFromTaskSuccess({
        habitatId: opts.habitatId,
        taskTitle: task.title,
        taskId: opts.taskId,
        associatedAgentId: task.assignedAgentId ?? undefined,
      });
    }
  });

  commentService.onCommentCreated((comment, habitatId) => {
    ingestFromComment({
      habitatId,
      taskId: comment.taskId,
      content: comment.content,
      authorType: comment.authorType,
      authorId: comment.authorId,
      commentId: comment.id,
    });
  });
}
