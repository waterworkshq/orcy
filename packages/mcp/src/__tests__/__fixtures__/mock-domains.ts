import { vi, type MockedObject } from "vitest";
import type {
  TaskClient,
  MissionClient,
  HabitatClient,
  PulseClient,
  CodeEvidenceClient,
  SkillClient,
  AgentClient,
  SprintClient,
  ScheduledTaskClient,
  ReviewClient,
  EffortClient,
  MessageClient,
  CommentClient,
  AuditClient,
  InsightClient,
  QualityClient,
  DependencyClient,
  HealthClient,
  DashboardClient,
  WebhookClient,
  TemplateClient,
  TimeTrackingClient,
  IntegrationClient,
  WikiClient,
} from "../../api/interfaces.js";

function mockAll<T>(): MockedObject<T> {
  const cache = new Map<string | symbol, ReturnType<typeof vi.fn>>();
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        let fn = cache.get(prop);
        if (!fn) {
          fn = vi.fn();
          cache.set(prop, fn);
        }
        return fn;
      },
    },
  ) as MockedObject<T>;
}

export function createMockTaskClient(): MockedObject<TaskClient> {
  return mockAll<TaskClient>();
}

export function createMockMissionClient(): MockedObject<MissionClient> {
  return mockAll<MissionClient>();
}

export function createMockHabitatClient(): MockedObject<HabitatClient> {
  return mockAll<HabitatClient>();
}

export function createMockPulseClient(): MockedObject<PulseClient> {
  return mockAll<PulseClient>();
}

export function createMockCodeEvidenceClient(): MockedObject<CodeEvidenceClient> {
  return mockAll<CodeEvidenceClient>();
}

export function createMockSkillClient(): MockedObject<SkillClient> {
  return mockAll<SkillClient>();
}

export function createMockAgentClient(): MockedObject<AgentClient> {
  return mockAll<AgentClient>();
}

export function createMockSprintClient(): MockedObject<SprintClient> {
  return mockAll<SprintClient>();
}

export function createMockScheduledTaskClient(): MockedObject<ScheduledTaskClient> {
  return mockAll<ScheduledTaskClient>();
}

export function createMockReviewClient(): MockedObject<ReviewClient> {
  return mockAll<ReviewClient>();
}

export function createMockEffortClient(): MockedObject<EffortClient> {
  return mockAll<EffortClient>();
}

export function createMockMessageClient(): MockedObject<MessageClient> {
  return mockAll<MessageClient>();
}

export function createMockCommentClient(): MockedObject<CommentClient> {
  return mockAll<CommentClient>();
}

export function createMockAuditClient(): MockedObject<AuditClient> {
  return mockAll<AuditClient>();
}

export function createMockInsightClient(): MockedObject<InsightClient> {
  return mockAll<InsightClient>();
}

export function createMockQualityClient(): MockedObject<QualityClient> {
  return mockAll<QualityClient>();
}

export function createMockDependencyClient(): MockedObject<DependencyClient> {
  return mockAll<DependencyClient>();
}

export function createMockHealthClient(): MockedObject<HealthClient> {
  return mockAll<HealthClient>();
}

export function createMockDashboardClient(): MockedObject<DashboardClient> {
  return mockAll<DashboardClient>();
}

export function createMockWebhookClient(): MockedObject<WebhookClient> {
  return mockAll<WebhookClient>();
}

export function createMockTemplateClient(): MockedObject<TemplateClient> {
  return mockAll<TemplateClient>();
}

export function createMockTimeTrackingClient(): MockedObject<TimeTrackingClient> {
  return mockAll<TimeTrackingClient>();
}

export function createMockIntegrationClient(): MockedObject<IntegrationClient> {
  return mockAll<IntegrationClient>();
}

export function createMockWikiClient(): MockedObject<WikiClient> {
  return mockAll<WikiClient>();
}
