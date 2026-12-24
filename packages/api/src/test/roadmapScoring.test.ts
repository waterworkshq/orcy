import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  pulses,
  releases as releasesTable,
  findingTriage as findingTriageTable,
} from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import * as dependencyRepo from "../repositories/dependency.js";
import * as releaseRepo from "../repositories/release.js";
import { eq } from "drizzle-orm";
import { getSuggestionsForAgent } from "../services/taskSuggestion.js";

let habitatId: string;
let columnId: string;
let agentId: string;

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(releasesTable).run();
  db.delete(findingTriageTable).run();
  db.delete(pulses).run();

  const habitat = habitatRepo.createHabitat({ name: "Scoring Habitat" });
  habitatId = habitat.id;
  const column = columnRepo.createColumn({
    habitatId,
    name: "Todo",
    order: 0,
    requiresClaim: false,
  });
  columnId = column.id;
  const { agent } = agentRepo.createAgent({
    name: "Scorer",
    type: "codex",
    domain: "backend",
    capabilities: [],
  });
  agentId = agent.id;
});

afterEach(() => closeDb());

function seedMission(title: string, opts: { releaseGateType?: "patch" | "minor" | "major" } = {}) {
  return missionRepo.createMission({
    habitatId,
    columnId,
    title,
    createdBy: "user-1",
    releaseGateType: opts.releaseGateType,
  });
}

function seedTask(missionId: string, title: string) {
  return taskRepo.createTask({ missionId, title, createdBy: "user-1" });
}

function setAlgorithm(
  algorithm: "fanout" | "depth_from_root" | "release_proximity" | "goal_directed" | "critical_path",
) {
  habitatRepo.updateHabitat(habitatId, {
    roadmapSettings: { scoringAlgorithm: algorithm, mode: "release", focusMissionId: null },
  });
}

function suggest() {
  return getSuggestionsForAgent(habitatId, agentId, 50);
}

function setGoal(missionId: string) {
  habitatRepo.updateHabitat(habitatId, {
    roadmapSettings: {
      scoringAlgorithm: "goal_directed",
      mode: "release",
      focusMissionId: missionId,
    },
  });
}

describe("goal_directed strategy (RM-15)", () => {
  it("boosts the focus goal's prerequisite chain; an unrelated mission gets no boost", () => {
    // Goal G depends on P (so P is a prerequisite, depth 1). X is unrelated.
    const g = seedMission("M-goal");
    const p = seedMission("M-prereq");
    const x = seedMission("M-unrelated");
    dependencyRepo.addMissionDependency(g.id, p.id); // G depends on P
    const pTask = seedTask(p.id, "P-task");
    const xTask = seedTask(x.id, "X-task");
    setGoal(g.id);

    const map = new Map(suggest().suggestions.map((s) => [s.taskId, s]));
    // P's task is on the goal's prerequisite chain → boosted.
    expect(map.get(pTask.id)!.factors.dependencyBonus).toBeGreaterThan(0);
    expect(map.get(pTask.id)!.reasons).toContain("Advances focus goal (1 prerequisite hop away)");
    // X is unrelated to the goal → no goal boost.
    expect(map.get(xTask.id)!.factors.dependencyBonus).toBe(0);
  });

  it("self-derives the goal as the highest-fan-out mission when no focus is set", () => {
    // P has two dependents (G1, G2) → highest fan-out. X has none.
    const p = seedMission("M-bottleneck");
    const g1 = seedMission("M-g1");
    const g2 = seedMission("M-g2");
    const x = seedMission("M-loner");
    dependencyRepo.addMissionDependency(g1.id, p.id);
    dependencyRepo.addMissionDependency(g2.id, p.id);
    const pTask = seedTask(p.id, "P-task");
    const xTask = seedTask(x.id, "X-task");
    // goal_directed, NO explicit focus → self-derive.
    setAlgorithm("goal_directed");

    const map = new Map(suggest().suggestions.map((s) => [s.taskId, s]));
    // P self-derives as the goal (highest fan-out); its own task is the focus (depth 0).
    expect(map.get(pTask.id)!.factors.dependencyBonus).toBeGreaterThan(0);
    expect(map.get(pTask.id)!.reasons).toContain("Focus goal");
    // X is not the derived goal and not in its chain → no boost.
    expect(map.get(xTask.id)!.factors.dependencyBonus).toBe(0);
  });
});

describe("depth_from_root strategy", () => {
  it("boosts root-mission tasks over deeper-mission tasks (foundational-first)", () => {
    setAlgorithm("depth_from_root");
    const mRoot = seedMission("M-root"); // depth 0
    const mDeep = seedMission("M-deep"); // will depend on a done root → depth 1
    const mOtherRoot = seedMission("M-other-root"); // depth 0
    // mDeep depends on mRoot; complete mRoot so mDeep's tasks become available.
    dependencyRepo.addMissionDependency(mDeep.id, mRoot.id);
    missionRepo.updateMission(mRoot.id, { status: "done" });

    const deepTask = seedTask(mDeep.id, "deep-task");
    const rootTask = seedTask(mOtherRoot.id, "root-task");

    const map = new Map(suggest().suggestions.map((s) => [s.taskId, s]));
    const rootBonus = map.get(rootTask.id)!.factors.dependencyBonus;
    const deepBonus = map.get(deepTask.id)!.factors.dependencyBonus;
    expect(rootBonus).toBeGreaterThan(deepBonus);
    expect(map.get(rootTask.id)!.reasons).toContain("Foundational mission (depth 0 from root)");
  });
});

describe("release_proximity strategy", () => {
  it("boosts tasks whose mission gate was just resolved by a recent release", () => {
    setAlgorithm("release_proximity");
    // Recent release that satisfies a minor gate.
    releaseRepo.create({
      habitatId,
      version: "0.1.0",
      releaseType: "minor",
      detectedBy: "api",
    });
    const gated = seedMission("M-gated", { releaseGateType: "minor" });
    const gatedTask = seedTask(gated.id, "gated-task");
    const plain = seedMission("M-plain");
    const plainTask = seedTask(plain.id, "plain-task");

    const map = new Map(suggest().suggestions.map((s) => [s.taskId, s]));
    expect(map.get(gatedTask.id)!.factors.dependencyBonus).toBeGreaterThan(0);
    expect(map.get(gatedTask.id)!.reasons).toContain("Gate just resolved by recent release");
    expect(map.get(plainTask.id)!.factors.dependencyBonus).toBe(0);
  });
});

describe("algorithm selection (RM-5)", () => {
  it("default is fanout (Unblocks reason); switching to depth_from_root changes the reason", () => {
    const a = seedTask(seedMission("M-A").id, "A");
    const b = seedTask(seedMission("M-B").id, "B");
    dependencyRepo.addTaskDependency(b.id, a.id);

    // Default (no setting) → fanout reason.
    let map = new Map(suggest().suggestions.map((s) => [s.taskId, s]));
    expect(map.get(a.id)!.reasons).toContain("Unblocks 1 downstream task");

    setAlgorithm("depth_from_root");
    map = new Map(suggest().suggestions.map((s) => [s.taskId, s]));
    expect(map.get(a.id)!.reasons).toContain("Foundational mission (depth 0 from root)");
  });

  it("selecting critical_path boots the longest-chain mission; unrelated missions get no bonus", () => {
    // A → B → C linear chain (longest path = 3, A is the root). X is
    // unrelated (no dependency edge touches X).
    const mA = seedMission("M-A");
    const mB = seedMission("M-B");
    const mC = seedMission("M-C");
    const mX = seedMission("M-X");
    dependencyRepo.addMissionDependency(mB.id, mA.id);
    dependencyRepo.addMissionDependency(mC.id, mB.id);
    const tA = seedTask(mA.id, "task-A");
    seedTask(mX.id, "task-X");

    setAlgorithm("critical_path");
    const suggestions = suggest().suggestions;

    const tASuggestion = suggestions.find((s) => s.taskId === tA.id);
    const xSuggestions = suggestions.filter((s) => s.missionId === mX.id);
    expect(tASuggestion).toBeDefined();
    expect(tASuggestion!.factors.dependencyBonus).toBeGreaterThan(0);
    expect(xSuggestions.every((s) => s.factors.dependencyBonus === 0)).toBe(true);

    // Reason text mentions the chain.
    expect(tASuggestion!.reasons.some((r) => r.includes("critical path"))).toBe(true);
  });

  it("selecting critical_path on a habitat with no mission-dependency edges gives no bonus anywhere", () => {
    // No addMissionDependency calls — empty edge set.
    const mA = seedMission("M-A");
    const mB = seedMission("M-B");
    seedTask(mA.id, "task-A");
    seedTask(mB.id, "task-B");

    setAlgorithm("critical_path");
    const suggestions = suggest().suggestions;
    expect(suggestions.every((s) => s.factors.dependencyBonus === 0)).toBe(true);
  });

  it("selecting critical_path on a branching DAG still boosts the branch root", () => {
    // A → B, A → C — A is root of two branches (chain length 1 from A; 2 from
    // each branch). A is the unique mission with the longest downstream
    // fan-out *and* sits on the longest chain (every path starts at A).
    const mA = seedMission("M-A");
    const mB = seedMission("M-B");
    const mC = seedMission("M-C");
    const mX = seedMission("M-X");
    dependencyRepo.addMissionDependency(mB.id, mA.id);
    dependencyRepo.addMissionDependency(mC.id, mA.id);
    seedTask(mA.id, "task-A");
    seedTask(mB.id, "task-B");
    seedTask(mC.id, "task-C");
    seedTask(mX.id, "task-X");

    setAlgorithm("critical_path");
    const suggestions = suggest().suggestions;

    const aBoost = suggestions
      .filter((s) => s.missionId === mA.id)
      .reduce((sum, s) => sum + s.factors.dependencyBonus, 0);
    const xBoost = suggestions
      .filter((s) => s.missionId === mX.id)
      .reduce((sum, s) => sum + s.factors.dependencyBonus, 0);
    expect(aBoost).toBeGreaterThan(0);
    expect(xBoost).toBe(0);
  });

  it("selecting critical_path handles dependency cycles without crashing", () => {
    // Cycle: A → B → A. The strategy's visiting-set cycle guard should
    // terminate (treats cycle members as leaves) rather than recurse
    // forever. Just verify the suggestion call doesn't throw — the
    // suggestion engine's pre-flight filtering may filter cycle members
    // before the scoring strategy runs, so we don't assert specific bonus
    // values.
    const mA = seedMission("M-A");
    const mB = seedMission("M-B");
    dependencyRepo.addMissionDependency(mB.id, mA.id);
    dependencyRepo.addMissionDependency(mA.id, mB.id);
    seedTask(mA.id, "task-A");
    seedTask(mB.id, "task-B");

    setAlgorithm("critical_path");
    expect(() => suggest()).not.toThrow();
    expect(suggest().suggestions.every((s) => s.factors.dependencyBonus >= 0)).toBe(true);
  });
});

describe("release_proximity prerelease pre-limit window (#808 AC19)", () => {
  it("6 newer prereleases do not evict 5 finals or shift resolver; prerelease-only habitat gets no bonus", () => {
    setAlgorithm("release_proximity");
    const now = Date.now();
    const setAt = (id: string, ms: number) =>
      getDb().update(releasesTable).set({ detectedAt: new Date(ms).toISOString() }).where(eq(releasesTable.id, id)).run();

    // Resolver final 2.0.0 at now - 2d; four other finals newer so 2.0.0 is rank 5 of finals.
    const f0 = releaseRepo.create({ habitatId, version: "2.0.0", releaseType: "minor", detectedBy: "api" });
    setAt(f0.id, now - 2 * 86_400_000);
    for (let i = 1; i <= 4; i++) {
      const f = releaseRepo.create({ habitatId, version: `2.${i}.0`, releaseType: "patch", detectedBy: "api" });
      setAt(f.id, now - (2 - i * 0.3) * 86_400_000);
    }
    // Six newer prereleases (all newer than every final).
    for (let i = 1; i <= 6; i++) {
      const rc = releaseRepo.create({ habitatId, version: `2.5.0-rc.${i}`, releaseType: "minor", detectedBy: "api" });
      setAt(rc.id, now - (7 - i) * 60_000);
    }

    const mExact = missionRepo.createMission({
      habitatId, columnId, title: "exact 2.0.0", createdBy: "user-1", releaseGateVersion: "2.0.0",
    });
    const tExact = seedTask(mExact.id, "exact-task");
    const entry = new Map(suggest().suggestions.map((s) => [s.taskId, s])).get(tExact.id);
    expect(entry).toBeDefined();
    expect(entry!.factors.dependencyBonus).toBeGreaterThan(0);
    const expectedBonus = Math.min(
      Math.round(25 * (1 - (Date.now() - (now - 2 * 86_400_000)) / (7 * 86_400_000))),
      25,
    );
    expect(Math.abs(entry!.factors.dependencyBonus - expectedBonus)).toBeLessThanOrEqual(1);
    expect(entry!.reasons).toContain("Gate just resolved by recent release");

    // Second Habitat with ONLY prereleases and a gate the prerelease would satisfy if unfiltered.
    const h2 = habitatRepo.createHabitat({ name: "Prerelease-only Habitat" });
    habitatRepo.updateHabitat(h2.id, {
      roadmapSettings: { scoringAlgorithm: "release_proximity", mode: "release", focusMissionId: null },
    });
    const col2 = columnRepo.createColumn({ habitatId: h2.id, name: "Todo", order: 0, requiresClaim: false }).id;
    releaseRepo.create({ habitatId: h2.id, version: "3.0.0-rc.1", releaseType: "minor", detectedBy: "api" });
    const m2 = missionRepo.createMission({
      habitatId: h2.id, columnId: col2, title: "prefix 3.0", createdBy: "user-1", releaseGateVersion: "3.0",
    });
    const t2 = taskRepo.createTask({ missionId: m2.id, title: "h2-task", createdBy: "user-1" });
    const entry2 = new Map(getSuggestionsForAgent(h2.id, agentId, 50).suggestions.map((s) => [s.taskId, s])).get(t2.id);
    expect(entry2?.factors.dependencyBonus ?? 0).toBe(0);
    expect(entry2?.reasons ?? []).not.toContain("Gate just resolved by recent release");
  });
});
