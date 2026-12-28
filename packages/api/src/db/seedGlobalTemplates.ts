import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type * as schema from "./schema/index.js";
import { missionTemplates } from "./schema/index.js";
import { and, eq, isNull } from "drizzle-orm";
import type {
  TaskPriority,
  TaskTemplateEntry,
  WorkflowTemplateDefinition,
} from "../models/index.js";
import { v4 as uuid } from "uuid";
import { repositoryCreateError } from "../errors/repository.js";

/**
 * Deterministic ID for the default triage-investigation mission template seeded
 * by {@link seedGlobalTemplates}. Referenced by `triageService.createTriageMission`
 * to instantiate a triage mission per detected cluster (ADR-0026).
 */
export const TRIAGE_MISSION_TEMPLATE_ID = "c0a8triage-0000-4000-8000-triage0000001";

export function seedGlobalTemplates(db: BetterSQLite3Database<typeof schema>): void {
  const now = new Date().toISOString();

  const templates: Array<{
    id?: string;
    name: string;
    titlePattern: string;
    descriptionPattern: string;
    priority: TaskPriority;
    labels: string[];
    tasksTemplate?: TaskTemplateEntry[];
    workflowTemplate?: WorkflowTemplateDefinition;
  }> = [
    {
      name: "Bug Fix",
      titlePattern: "Fix: ",
      descriptionPattern:
        "## Steps to Reproduce\n...\n## Expected Behavior\n...\n## Actual Behavior\n...\n## Environment\n...",
      priority: "high",
      labels: ["bug"],
    },
    {
      name: "Feature",
      titlePattern: "Add ",
      descriptionPattern: "## Summary\n...\n## Acceptance Criteria\n...\n## Technical Notes\n...",
      priority: "medium",
      labels: ["feature"],
    },
    {
      name: "Refactor",
      titlePattern: "Refactor ",
      descriptionPattern: "## Current State\n...\n## Proposed Changes\n...\n## Impact\n...",
      priority: "medium",
      labels: ["refactor"],
    },
    {
      name: "Documentation",
      titlePattern: "Document ",
      descriptionPattern: "## What\n...\n## Where\n...\n## Audience\n...",
      priority: "low",
      labels: ["docs"],
    },
    {
      name: "Test",
      titlePattern: "Test ",
      descriptionPattern: "## What to Test\n...\n## Test Cases\n...\n## Edge Cases\n...",
      priority: "medium",
      labels: ["test"],
    },
    {
      name: "Security Fix",
      titlePattern: "Security: ",
      descriptionPattern:
        "## Vulnerability\n...\n## CVE\n...\n## Fix Plan\n...\n## Verification\n...",
      priority: "critical",
      labels: ["security"],
    },
    {
      name: "Build-Test-Review-Deploy",
      titlePattern: "Deliver: {{mission_name}}",
      descriptionPattern:
        "## Mission\n{{mission_name}}\n## Pipeline\nSequential build → test → review → deploy.",
      priority: "medium",
      labels: ["workflow", "pipeline"],
      tasksTemplate: [
        {
          key: "build",
          title: "Build: {{mission_name}}",
          description: "Implement the {{mission_name}} feature.",
          order: 0,
          requiredDomain: "backend",
          requiredCapabilities: ["implementation"],
        },
        {
          key: "test",
          title: "Test: {{mission_name}}",
          description: "Write and run tests for {{mission_name}}.",
          order: 1,
          requiredDomain: "qa",
          requiredCapabilities: ["testing"],
        },
        {
          key: "review",
          title: "Review: {{mission_name}}",
          description: "Code review of the {{mission_name}} implementation.",
          order: 2,
          requiredDomain: "review",
          requiredCapabilities: ["code-review"],
        },
        {
          key: "deploy",
          title: "Deploy: {{mission_name}}",
          description: "Deploy {{mission_name}} to production.",
          order: 3,
          requiredDomain: "deploy",
          requiredCapabilities: ["deployment"],
        },
      ],
      workflowTemplate: {
        gates: [
          { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_approve" },
          { upstreamTaskKey: "test", downstreamTaskKey: "review", gateType: "on_approve" },
          { upstreamTaskKey: "review", downstreamTaskKey: "deploy", gateType: "on_approve" },
        ],
        failureHandler: {
          recoveryTaskTemplate: {
            title: "Investigate {{failedTaskTitle}} failure",
            description: "Diagnose and fix the failure in the build-test-review-deploy pipeline.",
          },
        },
        variables: [
          { key: "mission_name", description: "Name of the mission being built", required: true },
        ],
      },
    },
    {
      name: "Parallel Investigation",
      titlePattern: "Investigate: {{area}}",
      descriptionPattern:
        "## Area\n{{area}}\n## Approach\nFan-out investigation across options, fan-in to a recommendation.",
      priority: "medium",
      labels: ["workflow", "investigation"],
      tasksTemplate: [
        {
          key: "scout",
          title: "Scout: {{area}} architecture",
          description: "Survey the {{area}} landscape and identify options.",
          order: 0,
          requiredCapabilities: ["investigation"],
        },
        {
          key: "inv1",
          title: "Investigate option A for {{area}}",
          description: "Deep-dive into option A for {{area}}.",
          order: 1,
          requiredCapabilities: ["investigation"],
        },
        {
          key: "inv2",
          title: "Investigate option B for {{area}}",
          description: "Deep-dive into option B for {{area}}.",
          order: 2,
          requiredCapabilities: ["investigation"],
        },
        {
          key: "inv3",
          title: "Investigate option C for {{area}}",
          description: "Deep-dive into option C for {{area}}.",
          order: 3,
          requiredCapabilities: ["investigation"],
        },
        {
          key: "report",
          title: "Report: Recommend approach for {{area}}",
          description: "Synthesize findings and recommend an approach for {{area}}.",
          order: 4,
          requiredCapabilities: ["synthesis"],
        },
      ],
      workflowTemplate: {
        gates: [
          { upstreamTaskKey: "scout", downstreamTaskKey: "inv1", gateType: "on_complete" },
          { upstreamTaskKey: "scout", downstreamTaskKey: "inv2", gateType: "on_complete" },
          { upstreamTaskKey: "scout", downstreamTaskKey: "inv3", gateType: "on_complete" },
          { upstreamTaskKey: "inv1", downstreamTaskKey: "report", gateType: "on_complete" },
          { upstreamTaskKey: "inv2", downstreamTaskKey: "report", gateType: "on_complete" },
          { upstreamTaskKey: "inv3", downstreamTaskKey: "report", gateType: "on_complete" },
        ],
        joinSpecs: {
          report: { mode: "any_of" },
        },
        variables: [
          { key: "area", description: "Architecture area to investigate", required: true },
        ],
      },
    },
    {
      id: TRIAGE_MISSION_TEMPLATE_ID,
      name: "Triage Investigation",
      titlePattern: "Triage: {{clusterSubject}}",
      descriptionPattern:
        "## Cluster\n{{clusterSubject}}\n## Provenance\n{{provenanceBreakdown}}\n## Signal Count\n{{signalCount}}\n## Cross-Mission Count\n{{crossMissionCount}}\n## Affected Agents\n{{agentIds}}",
      priority: "high",
      labels: ["triage", "investigation"],
      tasksTemplate: [
        {
          key: "investigate",
          title: "Investigate cluster: {{clusterSubject}}",
          description:
            "Investigate the clustered signal pattern. Analyze root cause, recommend a routing bucket, and post an analysis pulse with findings.",
          order: 0,
          requiredCapabilities: ["investigation"],
        },
      ],
    },
  ];

  for (const tmpl of templates) {
    const existing = db
      .select({ id: missionTemplates.id })
      .from(missionTemplates)
      .where(and(isNull(missionTemplates.habitatId), eq(missionTemplates.name, tmpl.name)))
      .get();
    if (existing) continue;

    const id = tmpl.id ?? uuid();
    try {
      db.insert(missionTemplates)
        .values({
          id,
          habitatId: null,
          name: tmpl.name,
          titlePattern: tmpl.titlePattern,
          descriptionPattern: tmpl.descriptionPattern,
          priority: tmpl.priority,
          labels: tmpl.labels,
          requiredDomain: null,
          requiredCapabilities: [],
          tasksTemplate: tmpl.tasksTemplate ?? [],
          workflowTemplate: tmpl.workflowTemplate ?? null,
          isDefault: true,
          usageCount: 0,
          createdBy: "system",
          createdAt: now,
        })
        .run();
    } catch (err) {
      throw repositoryCreateError("template", err as Error, id);
    }
  }
}
