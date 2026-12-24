import type { RetryPolicy } from "./task.js";
import type {
  AnomalySettings,
  AutoAssignSettings,
  AutomationSettings,
  RemoteGovernanceSettings,
  CodeReviewSettings,
  CiCdSettings,
  GitWorktreeSettings,
  PrioritizationSettings,
  WikiSettings,
  TriageSettings,
  ReleaseSettings,
  RoadmapSettings,
  LifecycleSettings,
} from "./settings.js";
import type { TaskPriority } from "./task.js";
import type { MissionStatus } from "./mission.js";
import type { Artifact } from "./task.js";
import type { CarryOverPolicy } from "./sprint.js";

/** A single kanban-style column belonging to a {@link Habitat}, with WIP controls and optional auto-advance/claim semantics. */
export interface Column {
  id: string;
  habitatId: string;
  name: string;
  order: number;
  wipLimit: number | null;
  autoAdvance: boolean;
  requiresClaim: boolean;
  nextColumnId: string | null;
  isTerminal: boolean;
}

/** A team-scoped board that owns ordered {@link Column}s (served beside it, never inside it) and bundles per-board automation, retention, and review policies. */
export interface Habitat {
  id: string;
  name: string;
  description: string;
  teamId: string | null;
  /** Personal owner of a personal (team-less) Habitat, or null. Read-only response field: no create or update input accepts it. */
  ownerUserId: string | null;
  /** How Missions still open at the end of a Sprint are handled. Read-only response field: no create or update input accepts it. */
  carryOverPolicy: CarryOverPolicy;
  retrySettings: RetryPolicy | null;
  anomalySettings: AnomalySettings | null;
  autoAssignSettings: AutoAssignSettings | null;
  codeReviewSettings: CodeReviewSettings | null;
  ciCdSettings: CiCdSettings | null;
  gitWorktreeSettings: GitWorktreeSettings | null;
  prioritizationSettings: PrioritizationSettings | null;
  automationSettings: AutomationSettings | null;
  remoteGovernanceSettings: RemoteGovernanceSettings | null;
  wikiSettings: WikiSettings | null;
  triageSettings: TriageSettings | null;
  releaseSettings: ReleaseSettings | null;
  roadmapSettings: RoadmapSettings | null;
  lifecycleSettings: LifecycleSettings | null;
  eventRetentionDays: number | null;
  createdAt: string;
  updatedAt: string;
}

/** Public (masked) view of {@link Habitat} where `codeReviewSettings` / `ciCdSettings` have their webhook secret fields stripped and replaced with presence booleans. This is the shape of every habitat API response and SSE event — the raw `githubSecret` / `gitlabSecret` never leaves the server. Every field is served in every Habitat response; `ownerUserId` and `carryOverPolicy` are read-only response fields. */
export type PublicHabitat = Omit<Habitat, "codeReviewSettings" | "ciCdSettings"> & {
  codeReviewSettings: import("./settings.js").PublicCodeReviewSettings | null;
  ciCdSettings: import("./settings.js").PublicCiCdSettings | null;
};

/** Minimal list/find projection — discovery only (id + name + description). */
export type HabitatListItem = Pick<PublicHabitat, "id" | "name" | "description">;

/** Authoritative active-Mission summary computed server-side. `total`/`completed`/`byStatus` cover active Missions only; a Mission is `blocked` when at least one of its dependency Missions has a status other than `done` (archived dependencies participate, deleted dependency targets do not synthesize a block, and Task completeness is irrelevant). Every `MissionStatus` key is zero-filled. */
export interface MissionSummary {
  total: number;
  completed: number;
  blocked: number;
  byStatus: Record<MissionStatus, number>;
}

/** Rollup of cycle time, throughput, and per-column WIP health derived from activity across a {@link Habitat}. */
export interface HabitatStats {
  cycleTime: {
    averageMinutes: number;
    medianMinutes: number;
    count: number;
  };
  throughput: {
    today: number;
    thisWeek: number;
    thisMonth: number;
  };
  wipHealth: {
    columnId: string;
    columnName: string;
    current: number;
    limit: number | null;
    health: "ok" | "warning" | "exceeded";
  }[];
  missionSummary: MissionSummary;
}

/** Versioned, name-anchored snapshot of a {@link Habitat} (columns, missions, comments, templates, webhooks) used for portable import/export. The portable document uses canonical Habitat/Mission vocabulary — no `board`/`feature` aliases survive at this boundary. */
export interface HabitatExport {
  version: number;
  exportedAt: string;
  habitat: {
    name: string;
    description: string;
    columns: Array<{
      name: string;
      order: number;
      wipLimit: number | null;
      autoAdvance: boolean;
      requiresClaim: boolean;
      nextColumnName: string | null;
      isTerminal: boolean;
    }>;
    missions: Array<{
      title: string;
      description: string;
      acceptanceCriteria: string;
      priority: TaskPriority;
      labels: string[];
      columnName: string;
      status: MissionStatus;
      dependsOn: string[];
      blocks: string[];
      dueAt: string | null;
      tasks: Array<{
        title: string;
        description: string;
        priority: TaskPriority;
        status: import("./task.js").TaskStatus;
        requiredDomain: string | null;
        requiredCapabilities: string[];
        result: string | null;
        artifacts: Artifact[];
        createdBy: string;
      }>;
    }>;
    comments: Array<{
      taskTitle: string;
      parentTaskTitle: string | null;
      content: string;
      authorType: "human" | "agent";
      authorId: string;
    }>;
    templates: Array<{
      name: string;
      titlePattern: string;
      descriptionPattern: string;
      priority: TaskPriority;
      labels: string[];
      requiredDomain: string | null;
      requiredCapabilities: string[];
      isDefault: boolean;
    }>;
    webhooks: Array<{
      name: string;
      url: string;
      events: string[];
      headers: Record<string, string>;
      format: "standard" | "slack" | "discord";
      enabled: boolean;
    }>;
  };
}
