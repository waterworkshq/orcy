import type {
  AgentType,
  AgentDomain,
  AgentStatus,
  TaskPriority,
  TaskStatus,
  MissionStatus,
  ActorType,
  EventAction,
  MissionEventAction,
  RetryPolicy,
  AnomalySettings,
  Anomaly,
  AutoAssignStrategy,
  AutoAssignSettings,
  AutomationSettings,
  Habitat,
  PublicHabitat,
  Column,
  Agent,
  Mission,
  MissionWithProgress,
  MissionEvent,
  Task,
  Artifact,
  TaskEvent,
  TaskComment,
  TaskCommentMention,
  MissionComment,
  MissionCommentMention,
  Subtask,
  TaskWatcher,
  CrossHabitatDependency,
  PresenceType,
  PresenceEntry,
  SSEEvent,
  HabitatStats,
  MissionSummary,
  DashboardStats,
  AgentStats,
  AllAgentStats,
  MissionTemplate,
  HabitatExport,
  BatchTaskOperation,
  BatchTaskResult,
  BatchTaskResponse,
  PullRequest,
  PipelineEventStatus,
  PipelineEvent,
  ApprovalStatus,
  TaskTimeReport,
  BatchTaskRequest,
  CodeReviewSettings,
  CiCdSettings,
  GitWorktreeSettings,
  PrioritizationSettings,
  PrioritizationRule,
  PrioritizationRuleCondition,
  PrioritizationRuleAction,
  ScheduledTask,
  ScheduleType,
  TaskTemplateEntry,
  TaskReviewer,
  ReviewerStatus,
  ReviewerType,
  Sprint,
  SprintStatus,
  SprintMetrics,
  ReviewRuleCreateInput,
  ReviewRuleUpdateInput,
  SprintCreateInput,
  IntegrationProvider,
  IntegrationAuthMethod,
  IntegrationSyncStatus,
  IntegrationSyncRunStatus,
  IntegrationSyncTrigger,
  ExternalIssueStatus,
  ExternalIssueLinkSyncStatus,
  ExternalIntakeReviewStatus,
  IntegrationConnection,
  IntegrationConnectionView,
  ExternalIssue,
  ExternalIntakeCandidate,
  ExternalIssueLink,
  IntegrationSyncRun,
  IntegrationSyncResult,
  CodeEvidenceType,
  CodeEvidenceLinkSource,
  CodeEvidenceVerificationState,
  CodeEvidenceLinkStatus,
  CodeEvidenceCompletenessStatus,
  CodeEvidenceGapStatus,
  CodeEvidenceTargetType,
  CodeEvidenceActorType,
  CodeEvidenceReviewStatus,
  CodeEvidenceChangeType,
  CodeEvidenceProvider,
  KnownProvider,
  NotApplicableReason,
  GapReason,
  CorrectionReason,
  CodeEvidenceLinkInput,
  CodeEvidenceLinkItem,
  CodeEvidenceGapItem,
  CodeEvidenceCompletenessInfo,
  CodeEvidenceSummary,
  CodeEvidenceResponse,
  CodeEvidenceHistory,
  MissionCodeEvidenceResponse,
  CodeEvidenceBulkResult,
  CodeEvidenceCorrectionInput,
  CodeEvidenceNotApplicableInput,
  CodeEvidenceGapInput,
  CodeEvidenceGapResolveInput,
  CodeEvidenceLegacySection,
  CodeEvidenceOverrideEntry,
  CodeEvidenceTruncationKey,
  CodeEvidenceCompatibility,
  RepositoryIdentity,
  RepositoryIdentityInput,
  EffortSource,
  EffortActorType,
  EffortEntry,
  EffortEntryWithActor,
  EffortReport,
  MissionEffortReport,
  // Pod Bridge types
  PodAffiliation,
  ParticipantStanding,
  RemotePrincipalType,
  RemoteParticipantType,
  RemoteActorRef,
  RemoteGrantType,
  RemoteGrantStatus,
  RemoteRevocationMode,
  RemoteGrantEligibilityMode,
  RemoteGrantTargetType,
  RemoteActionScope,
  RemoteCredentialType,
  RemoteCredentialStatus,
  RemoteInviteType,
  RemoteInviteStatus,
  RemotePodStatus,
  RemoteParticipantStatus,
  IdentityProviderKind,
  RemoteWebhookEndpointStatus,
  RemoteIdempotencyStatus,
  RemoteEvidenceKind,
  RemoteActionKind,
  RemoteAuditMetadata,
  SignalType,
  SkillCategory,
  // Wiki types
  WikiPageStatus,
  WikiLinkTargetType,
  WikiPage,
  WikiPageVersion,
  WikiPageLink,
  // Workflow types
  GateType,
  JoinMode,
  SignalMatch,
  AutomationMatch,
  ExperienceCategory,
  WorkflowFailureHandlerConfig,
  WorkflowTemplateGate,
  WorkflowTemplateVariable,
  WorkflowTemplateDefinition,
  AutomationCondition,
  AutomationSimulationResult,
  AutomationTargetType,
  // Triage types (v0.23)
  FindingTriageStatus,
  SuggestedBucket,
  ResolutionKind,
  TriageActorType,
  ActivationCause,
  TriageSettings,
  // Release types (v0.24)
  ReleaseType,
  // Roadmap scoring types (v0.25)
  RoadmapSettings,
  RoadmapScoringAlgorithm,
  // Lifecycle settings (v0.42 task transition budget)
  LifecycleSettings,
  // Notification types (v2)
  NotificationEventType,
  NotificationSourceType,
  NotificationTargetType,
  NotificationRecipientType,
  NotificationSeverity,
  NotificationChannel,
  NotificationDeliveryStatus,
  NotificationAttemptStatus,
  NotificationSubscriptionScope,
  NotificationCadence,
  NotificationActorType,
  NotificationEvent,
  NotificationDelivery,
  NotificationDeliveryAttempt,
  NotificationSubscription,
  NotificationRetentionPolicy,
} from "@orcy/shared";

export type {
  AgentType,
  AgentDomain,
  AgentStatus,
  TaskPriority,
  TaskStatus,
  MissionStatus,
  ActorType,
  EventAction,
  MissionEventAction,
  RetryPolicy,
  AnomalySettings,
  Anomaly,
  AutoAssignStrategy,
  AutoAssignSettings,
  AutomationSettings,
  Habitat,
  PublicHabitat,
  Column,
  Agent,
  Mission,
  MissionWithProgress,
  MissionEvent,
  Task,
  Artifact,
  TaskEvent,
  TaskComment,
  TaskCommentMention,
  MissionComment,
  MissionCommentMention,
  Subtask,
  TaskWatcher,
  CrossHabitatDependency,
  PresenceType,
  PresenceEntry,
  SSEEvent,
  HabitatStats,
  MissionSummary,
  DashboardStats,
  AgentStats,
  AllAgentStats,
  MissionTemplate,
  HabitatExport,
  BatchTaskOperation,
  BatchTaskResult,
  BatchTaskResponse,
  PullRequest,
  PipelineEventStatus,
  PipelineEvent,
  ApprovalStatus,
  TaskTimeReport,
  BatchTaskRequest,
  CodeReviewSettings,
  CiCdSettings,
  GitWorktreeSettings,
  PrioritizationSettings,
  PrioritizationRule,
  PrioritizationRuleCondition,
  PrioritizationRuleAction,
  ScheduledTask,
  ScheduleType,
  TaskTemplateEntry,
  TaskReviewer,
  ReviewerStatus,
  ReviewerType,
  Sprint,
  SprintStatus,
  SprintMetrics,
  ReviewRuleCreateInput,
  ReviewRuleUpdateInput,
  SprintCreateInput,
  IntegrationProvider,
  IntegrationAuthMethod,
  IntegrationSyncStatus,
  IntegrationSyncRunStatus,
  IntegrationSyncTrigger,
  ExternalIssueStatus,
  ExternalIssueLinkSyncStatus,
  ExternalIntakeReviewStatus,
  IntegrationConnection,
  IntegrationConnectionView,
  ExternalIssue,
  ExternalIntakeCandidate,
  ExternalIssueLink,
  IntegrationSyncRun,
  IntegrationSyncResult,
  CodeEvidenceType,
  CodeEvidenceLinkSource,
  CodeEvidenceVerificationState,
  CodeEvidenceLinkStatus,
  CodeEvidenceCompletenessStatus,
  CodeEvidenceGapStatus,
  CodeEvidenceTargetType,
  CodeEvidenceActorType,
  CodeEvidenceReviewStatus,
  CodeEvidenceChangeType,
  CodeEvidenceProvider,
  KnownProvider,
  NotApplicableReason,
  GapReason,
  CorrectionReason,
  CodeEvidenceLinkInput,
  CodeEvidenceLinkItem,
  CodeEvidenceGapItem,
  CodeEvidenceCompletenessInfo,
  CodeEvidenceSummary,
  CodeEvidenceResponse,
  CodeEvidenceHistory,
  MissionCodeEvidenceResponse,
  CodeEvidenceBulkResult,
  RepositoryIdentity,
  RepositoryIdentityInput,
  CodeEvidenceCorrectionInput,
  CodeEvidenceNotApplicableInput,
  CodeEvidenceGapInput,
  CodeEvidenceGapResolveInput,
  CodeEvidenceLegacySection,
  CodeEvidenceOverrideEntry,
  CodeEvidenceTruncationKey,
  CodeEvidenceCompatibility,
  EffortSource,
  EffortActorType,
  EffortEntry,
  EffortEntryWithActor,
  EffortReport,
  MissionEffortReport,
  PodAffiliation,
  ParticipantStanding,
  RemotePrincipalType,
  RemoteParticipantType,
  RemoteActorRef,
  RemoteGrantType,
  RemoteGrantStatus,
  RemoteRevocationMode,
  RemoteGrantEligibilityMode,
  RemoteGrantTargetType,
  RemoteActionScope,
  RemoteCredentialType,
  RemoteCredentialStatus,
  RemoteInviteType,
  RemoteInviteStatus,
  RemotePodStatus,
  RemoteParticipantStatus,
  IdentityProviderKind,
  RemoteWebhookEndpointStatus,
  RemoteIdempotencyStatus,
  RemoteEvidenceKind,
  RemoteActionKind,
  RemoteAuditMetadata,
  SignalType,
  SkillCategory,
  WikiPageStatus,
  WikiLinkTargetType,
  WikiPage,
  WikiPageVersion,
  WikiPageLink,
  GateType,
  JoinMode,
  SignalMatch,
  AutomationMatch,
  ExperienceCategory,
  WorkflowFailureHandlerConfig,
  WorkflowTemplateGate,
  WorkflowTemplateVariable,
  WorkflowTemplateDefinition,
  AutomationCondition,
  AutomationSimulationResult,
  AutomationTargetType,
  // Triage types (v0.23)
  FindingTriageStatus,
  SuggestedBucket,
  ResolutionKind,
  TriageActorType,
  ActivationCause,
  TriageSettings,
  // Release types (v0.24)
  ReleaseType,
  // Roadmap scoring types (v0.25)
  RoadmapSettings,
  RoadmapScoringAlgorithm,
  // Lifecycle settings (v0.42 task transition budget)
  LifecycleSettings,
  // Notification types (v2)
  NotificationEventType,
  NotificationSourceType,
  NotificationTargetType,
  NotificationRecipientType,
  NotificationSeverity,
  NotificationChannel,
  NotificationDeliveryStatus,
  NotificationAttemptStatus,
  NotificationSubscriptionScope,
  NotificationCadence,
  NotificationActorType,
  NotificationEvent,
  NotificationDelivery,
  NotificationDeliveryAttempt,
  NotificationSubscription,
  NotificationRetentionPolicy,
};

// ---------------------------------------------------------------------------
// Admin metrics view-model interfaces (mirrors backend metrics services)
// ---------------------------------------------------------------------------

/** Per-agent experience signal metrics row for the admin dashboard. */
export interface AgentExperienceMetrics {
  agentId: string;
  agentName: string;
  agentType: string;
  agentDomain: string;
  signalCount: number;
  tasksWorked: number;
  signalsTaskRatio: number;
  categoryDistribution: Partial<Record<ExperienceCategory, number>>;
  midTaskCount: number;
  completionCount: number;
  midTaskCompletionRatio: number;
  outlierFlag: "high_reporter" | "low_reporter" | null;
}

/** Full experience metrics response from the admin route. */
export interface ExperienceMetricsResult {
  agents: AgentExperienceMetrics[];
  medianSignalsTaskRatio: number;
  generatedAt: string;
}

/** Recovery attempt count grouped by recovery depth. */
export interface RecoveryAttemptByDepth {
  recoveryDepth: number;
  total: number;
}

/** Workflow health metrics response from the admin route. */
export interface WorkflowMetricsResult {
  activeWorkflowsCount: number;
  failureRate: number;
  recoverySuccessRate: number;
  recoveryAttemptsByDepth: RecoveryAttemptByDepth[];
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Pod Bridge view-model interfaces (mirrors backend remoteAccessAdminService)
// ---------------------------------------------------------------------------

export interface RemotePodView {
  id: string;
  habitatId: string;
  name: string;
  description: string;
  status: string;
  defaultStanding: string;
  inviteId: string | null;
  providerPodIdentity: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
  participantCount: number;
  activeGrantCount: number;
}

export interface RemoteParticipantView {
  id: string;
  remotePodId: string;
  habitatId: string;
  participantType: string;
  displayName: string;
  standing: string;
  proposedCapabilities: string[];
  proposedDomains: string[];
  approvedCapabilities: string[];
  approvedDomains: string[];
  status: string;
  externalIdentityId: string | null;
  registeredBy: string | null;
  createdAt: string;
  updatedAt: string;
  suspendedAt: string | null;
  revokedAt: string | null;
  hasActiveCredential: boolean;
  activeGrantCount: number;
}

export interface RemoteGrantView {
  id: string;
  habitatId: string;
  remotePodId: string;
  remoteParticipantId: string | null;
  grantType: string;
  standing: string;
  actionScopes: string[];
  eligibilityMode: string;
  includeFutureMatches: boolean;
  graceWindowHours: number;
  status: string;
  expiresAt: string | null;
  expiredAt: string | null;
  revocationMode: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  targets: { targetType: string; targetId: string }[];
  rule: { domains?: string[]; labels?: string[]; capabilities?: string[] } | null;
  taskSnapshotCount: number;
  isPodWide: boolean;
  isPermanent: boolean;
}

export interface RemoteAccessManagementView {
  pods: RemotePodView[];
  participants: RemoteParticipantView[];
  grants: RemoteGrantView[];
  summary: {
    totalPods: number;
    activePods: number;
    totalParticipants: number;
    activeParticipants: number;
    totalGrants: number;
    activeGrants: number;
  };
}

export interface EnrichedHabitatEvent {
  id: string;
  taskId: string;
  taskTitle: string;
  habitatId: string;
  actorType: ActorType;
  actorId: string;
  actorName: string | null;
  action: EventAction;
  fromColumnId: string | null;
  toColumnId: string | null;
  fromColumnName: string | null;
  toColumnName: string | null;
  fromStatus: TaskStatus | null;
  toStatus: TaskStatus | null;
  metadata: Record<string, unknown>;
  timestamp: string;
}

export interface SiblingTask {
  id: string;
  title: string;
  status: TaskStatus;
  assignedAgentId: string | null;
  result: string | null;
  order: number;
}

export interface TaskContext {
  task: Task;
  mission: {
    id: string;
    title: string;
    description: string;
    acceptanceCriteria: string;
    status: MissionStatus;
  } | null;
  siblingTasks: SiblingTask[];
  dependencies: Task[];
  crossHabitatDependsOn: CrossHabitatDependency[];
  blockedBy: Task[];
  blocking: Task[];
  habitatContext: {
    name: string;
    columns: { name: string; missionCount: number }[];
  };
}

export interface CreateMissionInput {
  columnId: string;
  title: string;
  description?: string;
  acceptanceCriteria?: string;
  priority?: TaskPriority;
  labels?: string[];
  dependsOn?: string[];
  blocks?: string[];
  dueAt?: string;
  slaMinutes?: number;
  releaseGateType?: "patch" | "minor" | "major" | null;
  releaseGateVersion?: string | null;
  releaseDeadlineType?: "patch" | "minor" | "major" | null;
  releaseDeadlineVersion?: string | null;
}

export interface CreateTaskInMissionInput {
  title: string;
  description?: string;
  priority?: TaskPriority;
  requiredDomain?: string | null;
  requiredCapabilities?: string[];
  estimatedMinutes?: number;
}

export interface MoveMissionInput {
  columnId: string;
  expectedVersion: number;
}

export interface MoveTaskInput {
  status?: TaskStatus;
}

export interface QualityChecklistItem {
  id: string;
  title: string;
  required: boolean;
  isCompleted: boolean;
  completedBy: string | null;
  completedAt: string | null;
  evidenceUrl: string | null;
  notes: string;
}

export interface QualityChecklist {
  id: string;
  templateId: string;
  templateName: string;
  category: string;
  required: boolean;
  status: "pending" | "in_progress" | "passed";
  progress: { total: number; completed: number };
  items: QualityChecklistItem[];
}

export interface TaskQualityReport {
  taskId: string;
  overallStatus: "passed" | "blocked";
  canApprove: boolean;
  checklists: QualityChecklist[];
  missingRequirements: { category: string; missingItems: string[] }[];
}

export interface SubtaskProposal {
  id: string;
  title: string;
  description?: string;
  priority?: TaskPriority;
  order: number;
  editedTitle?: string;
  editedDescription?: string;
  deleted?: boolean;
}

export interface TaskAttachment {
  id: string;
  taskId: string;
  filename: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: string | null;
  createdAt: string;
}

export interface DecompositionResult {
  proposals: SubtaskProposal[];
  parentMission: { id: string; title: string };
}

export type MissionDecompositionResult = DecompositionResult;

export interface NotificationPreferences {
  id: string;
  userId: string;
  habitatId: string | null;
  taskAssigned: boolean;
  taskSubmitted: boolean;
  taskApproved: boolean;
  taskRejected: boolean;
  taskOverdue: boolean;
  taskMentioned: boolean;
  taskWatching: boolean;
  taskReviewAssigned: boolean;
  taskPriorityChanged: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChatIntegration {
  id: string;
  habitatId: string;
  provider: "slack" | "discord";
  webhookUrl: string;
  channelId: string | null;
  botToken: string | null;
  enabled: number;
  events: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentCapacity {
  agentId: string;
  agentName: string;
  domain: string;
  status: string;
  activeTasks: number;
  completedLast7d: number;
  avgCycleMinutes: number;
  maxTasks: number;
  availableCapacity: number;
  utilization: number;
  overCapacity: boolean;
}

export interface CapacityReport {
  agents: AgentCapacity[];
  summary: {
    totalCapacity: number;
    totalAllocated: number;
    totalAvailable: number;
    averageUtilization: number;
    overCapacityCount: number;
  };
  suggestions: string[];
}

export interface VelocityMetrics {
  days7: number;
  days14: number;
  days30: number;
  perAgent: Record<string, { days7: number; days14: number; days30: number; agentName: string }>;
}

export type ForecastConfidence = "high" | "medium" | "low" | "insufficient_data";

export interface ForecastReason {
  code:
    | "small_sample"
    | "no_recent_velocity"
    | "blocked_dependencies"
    | "unstable_rejection_rate"
    | "missing_estimates"
    | "effort_overlap"
    | "overdue"
    | "stable_history";
  message: string;
  severity: "info" | "warning" | "critical";
}

export interface ForecastEstimate {
  targetType: "task" | "mission" | "sprint";
  targetId: string;
  estimatedCompletionAt: string | null;
  earliestCompletionAt: string | null;
  latestCompletionAt: string | null;
  confidence: ForecastConfidence;
  confidenceScore: number;
  reasons: ForecastReason[];
  sampleSize: number;
  basis: "throughput" | "logged_effort" | "inferred_presence" | "hybrid";
}

export interface TaskEstimate {
  targetType: "task";
  targetId: string;
  taskId: string;
  missionId: string;
  taskTitle: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignedAgentId: string | null;
  dueAt: string | null;
  estimatedCompletionAt: string | null;
  earliestCompletionAt: string | null;
  latestCompletionAt: string | null;
  confidence: ForecastConfidence;
  confidenceScore: number;
  confidenceReasons: string[];
  reasons: ForecastReason[];
  sampleSize: number;
  basis: ForecastEstimate["basis"];
  positionInQueue: number;
  daysUntilDue: number | null;
  daysUntilEstimated: number | null;
}

export interface AtRiskTask {
  taskId: string;
  taskTitle: string;
  reason: "overdue_prediction" | "no_activity" | "blocked_by_dependency" | "past_due";
  severity: "low" | "medium" | "high" | "critical";
  details: string;
  assignedAgentId: string | null;
  dueAt: string | null;
  lastActivityAt: string | null;
}

export interface PredictionResponse {
  velocity: VelocityMetrics;
  estimates: TaskEstimate[];
  forecasts: ForecastEstimate[];
  atRiskTasks: AtRiskTask[];
}

export interface BurndownDataPoint {
  date: string;
  completed: number;
  remaining: number;
  idealRemaining: number;
  totalTasks: number;
}

export interface BurndownResponse {
  data: BurndownDataPoint[];
  startDate: string;
  endDate: string;
  totalTasks: number;
  completedTasks: number;
  remainingTasks: number;
  averageDailyVelocity: number;
  estimatedCompletionDate: string | null;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}

export interface Team {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  createdAt: string;
}

export type TeamMemberRole = "owner" | "admin" | "member";

export interface TeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: TeamMemberRole;
  joinedAt: string;
}

export interface TaskBlockedStatus {
  taskId: string;
  isBlocked: boolean;
  canComplete: boolean;
  reason?: string;
  blockedBy: { taskId: string; taskTitle: string; status: string }[];
  blocking: { taskId: string; taskTitle: string; status: string }[];
}

export interface HabitatTimeMetrics {
  averageCycleTime: number;
  averageLeadTime: number;
  averageEstimationAccuracy: number;
  totalPlannedMinutes: number;
  totalActualMinutes: number;
  overdueTasks: number;
  onTimeCompletionRate: number;
  agentMetrics: {
    agentId: string;
    agentName: string;
    tasksCompleted: number;
    averageCycleTime: number;
    averageEstimationAccuracy: number;
    totalTimeTracked: number;
  }[];
}

export type AnalyticsConfidence = "high" | "medium" | "low" | "insufficient_data";

export interface AnalyticsWarning {
  code: string;
  message: string;
  severity: "info" | "warning" | "critical";
}

export interface CumulativeFlowPoint {
  date: string;
  countsByColumn: Record<string, number>;
  countsByStatus: Record<string, number>;
  source?: string;
  completeness?: string;
  warnings?: AnalyticsWarning[];
}

export interface CumulativeFlowResponse {
  habitatId: string;
  days: number;
  generatedAt: string;
  columns: Array<{ columnId: string; name: string; order: number }>;
  data: CumulativeFlowPoint[];
  warnings: AnalyticsWarning[];
}

export interface BottleneckFinding {
  columnId?: string;
  columnName?: string;
  missionId?: string;
  severity: "low" | "medium" | "high" | "critical";
  signal:
    | "accumulation"
    | "dwell_time"
    | "wip_exceeded"
    | "blocked_dependencies"
    | "backlog_growth";
  confidence: AnalyticsConfidence;
  summary: string;
  evidence: Record<string, unknown>;
  recommendation: string;
}

export interface BottleneckResponse {
  habitatId: string;
  days: number;
  generatedAt: string;
  findings: BottleneckFinding[];
  warnings: AnalyticsWarning[];
}

export interface SprintMetricsV2 {
  sprintId: string;
  totalMissions: number;
  completedMissions: number;
  completionPercentage: number;
  totalTasks: number;
  completedTasks: number;
  velocity: number;
  remainingDays: number;
  isOnTrack: boolean;
  plannedMinutes: number | null;
  loggedEffortMinutes: number;
  inferredPresenceMinutes: number;
  carryOverCount: number;
  forecast: ForecastEstimate | null;
  warnings: AnalyticsWarning[];
}

export interface SprintCarryOverReason {
  code: string;
  message: string;
  severity: "info" | "warning" | "critical";
}

export interface SprintCarryOverReport {
  sprintId: string;
  generatedAt: string;
  policy: "backlog" | "next_sprint" | "none";
  carriedOverMissions: Array<{
    missionId: string;
    title: string;
    status: string;
    reasons: SprintCarryOverReason[];
  }>;
  warnings: AnalyticsWarning[];
}

export interface AgentQualitySignal {
  agentId: string;
  agentName: string;
  score: number | null;
  confidence: AnalyticsConfidence;
  sampleSize: number;
  dimensions: {
    approval: number | null;
    nonRejectionRate: number | null;
    consistency: number | null;
    cycleDataCompleteness: number | null;
    estimateAccuracy: number | null;
    evidenceCompleteness: number | null;
  };
  warnings: string[];
}

export interface AgentQualityResponse {
  habitatId: string;
  generatedAt: string;
  signals: AgentQualitySignal[];
}

export interface Notification {
  id: string;
  type: string;
  taskId: string;
  taskTitle: string;
  agentName?: string;
  message: string;
  timestamp: string;
  read: boolean;
}

export type PulseScope = "mission" | "habitat";

export interface Pulse {
  id: string;
  missionId: string | null;
  habitatId: string;
  scope: PulseScope;
  fromType: "human" | "agent" | "system" | "remote_human" | "remote_orcy";
  fromId: string;
  toType: "human" | "agent" | "remote_human" | "remote_orcy" | null;
  toId: string | null;
  signalType: SignalType;
  subject: string;
  body: string;
  taskId: string | null;
  replyToId: string | null;
  linkedTaskId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  pinned: number;
  isAuto: boolean;
}

export interface PulseDigest {
  summary: string;
  newSinceLastCheck: number;
  counts: Record<SignalType, number>;
  highlights: Array<{
    id: string;
    signalType: SignalType;
    from: { type: string; name: string };
    subject: string;
    linkedTaskId?: string;
    createdAt: string;
  }>;
}

export interface PostPulseInput {
  signalType: SignalType;
  subject: string;
  body?: string;
  toAgentName?: string;
  taskId?: string;
  replyToId?: string;
}

export interface PulseReactionCounts {
  seen: number;
  ack: number;
  question: number;
}

export interface ProjectInsight {
  id: string;
  habitatId: string;
  sourcePulseId: string | null;
  sourceMission: string | null;
  signalType: SignalType;
  subject: string;
  body: string;
  relevanceTags: string[];
  promotedBy: string;
  promotedAt: string;
  isActive: boolean;
  createdAt: string;
}

export interface SavedFilter {
  id: string;
  habitatId: string;
  userId: string;
  name: string;
  filterConfig: Record<string, unknown>;
  isBuiltin: boolean;
  createdAt: string;
}

export type ReviewRuleStrategy =
  | "domain_expert"
  | "round_robin"
  | "least_loaded"
  | "random"
  | "fixed";

export interface ReviewRule {
  id: string;
  habitatId: string;
  name: string;
  enabled: number;
  priority: number;
  matchDomain: string | null;
  matchLabels: string[];
  matchPriority: string | null;
  assignmentStrategy: ReviewRuleStrategy;
  requiredReviews: number;
  antiSelfReview: number;
  fixedReviewerIds: string[];
  createdAt: string;
  updatedAt: string;
  /** Optimistic-concurrency version; bumped on every rule update (0083). */
  version: number;
}

export interface DaemonInfo {
  id: string;
  name: string;
  hostname: string;
  status: "online" | "offline" | "unknown";
  stopIntentRef?: string | null;
  agentCount: number;
  activeSessionCount: number;
  lastHeartbeat: string | null;
  createdAt: string;
  maxConcurrent: number;
}

export interface DaemonDetail {
  daemon: {
    id: string;
    name: string;
    hostname: string;
    status: "online" | "offline" | "unknown";
    stopIntentRef?: string | null;
    maxConcurrent: number;
    lastHeartbeat: string | null;
    createdAt: string;
    updatedAt: string;
  };
  agents: Array<{
    id: string;
    cliType: string;
    cliVersion: string | null;
    cliPath: string | null;
    status: string;
  }>;
  activeSessions: Array<{
    id: string;
    taskId: string;
    agentId: string;
    habitatId: string;
    status: string;
    startedAt: string | null;
    workdir: string | null;
    lastProgress: string | null;
  }>;
}

export interface DetectedCli {
  type: string;
  version: string | null;
  path: string;
}

export interface HabitatSkill {
  id: string;
  habitatId: string;
  content: string;
  signalCount: number;
  avgStrength: number;
  lastGeneratedAt: string | null;
  generationCount: number;
}

export interface SkillSignal {
  id: string;
  habitatId: string;
  clusterKey: string;
  skillCategory: SkillCategory;
  sourceSignalType: string;
  sourceType: string;
  subject: string;
  summary: string;
  strength: number;
  frequency: number;
  corroboratingAgents: number;
  crossMissionCount: number;
  successfulTasks: number;
  failedTasks: number;
  promotedToSkill: boolean;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Wiki view-model interfaces (reader-facing surfaces — seed 10 + seed 14)
// ---------------------------------------------------------------------------

/** Search hit row returned by the wiki FTS5/LIKE search route. */
export interface WikiSearchHit {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  rank: number;
}

/** Wiki page link with read-time dangling flag (ADR-0007 polymorphic citation). */
export interface WikiPageLinkWithDangling extends WikiPageLink {
  dangling?: boolean;
}

/** Wiki page enriched with resolved citations for the page viewer. */
export interface WikiPageWithLinks extends WikiPage {
  links: WikiPageLinkWithDangling[];
}

/**
 * Aggregated experience cluster projected for reader-facing surfaces.
 * Individual pulse / task / comment / agent IDs are NOT exposed (privacy
 * boundary, ARCHITECTURE.md §11.7).
 */
export interface WikiExperienceAggregate {
  id: string;
  subject: string;
  summary: string | null;
  skillCategory: string;
  sourceSignalType: string;
  strength: number;
  frequency: number;
  corroboratingAgents: number;
  successfulTasks: number;
  failedTasks: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** Parallel-array signal surface returned by the signal-surface route. */
export interface WikiSignalSurface {
  experiencePatterns?: WikiExperienceAggregate[];
  findings?: Record<string, unknown>[];
  unstructuredFindings?: Record<string, unknown>[];
  /** Plugin-detector output rows (ADR-0013); only populated when signalClass === "detected". */
  detectedSignals?: Record<string, unknown>[];
}

/** Coverage watermark + marker-type payload from the cadence status route. */
export interface WikiCadence {
  enabled: boolean;
  scheduleType?: string;
  intervalMinutes?: number | null;
  cronExpression?: string | null;
  timezone?: string;
  scheduledTaskId?: string | null;
  updatedAt?: string;
  watermark?: string | null;
  coverageGap?: { from: string | null; to: string };
}

// ---------------------------------------------------------------------------
// Triage view-model interfaces (v0.23 "Triage") — mirror REST route outputs
// ---------------------------------------------------------------------------

// `TriageActorType` is re-exported from @orcy/shared above (includes "system"
// for release-driven activation attribution).

/** Finding triage record — mirrors GET /api/triage/findings response rows. */
export interface FindingTriageView {
  id: string;
  habitatId: string;
  pulseId: string;
  clusterKey: string;
  findingKind: string;
  status: FindingTriageStatus;
  bucket: SuggestedBucket | null;
  /** @deprecated Superseded by Mission release gates; retained for legacy-row display only. */
  targetRelease: string | null;
  /** @deprecated Superseded by Mission release gates; retained for legacy-row display only. */
  targetReleaseType: ReleaseType | null;
  /** Canonical corrective Mission link (ADR-0048). */
  correctiveMissionId: string | null;
  /** @deprecated Read alias of {@link correctiveMissionId}; new code reads the canonical field. */
  triageMissionId: string | null;
  corroboratingPulseIds: string[];
  /** Bounded investigation Mission identity (restored lifecycle). */
  admittedByTriageMissionId: string | null;
  /** Exact Task whose live claim authorizes agent routing. */
  admittedByInvestigationTaskId: string | null;
  /** Nullable predecessor link; traversal defines the complete lineage. */
  recurrenceOfId: string | null;
  /** Blocks automatic recurrence/agent mutation for ambiguous migrated lineage. */
  legacyLineageRepairRequired: boolean;
  /** Normalized immutable route fingerprint excluding actor/timestamps/Mission version. */
  routeFingerprint: string | null;
  /** Activation timestamp. */
  activatedAt: string | null;
  /** Activation actor type — "system" for release-driven activation. */
  activatedByType: TriageActorType | null;
  /** Activation actor id. */
  activatedById: string | null;
  /** Activation cause: manual or release. */
  activationCause: ActivationCause | null;
  /** Release identity when activationCause is "release". */
  activationReleaseId: string | null;
  triagedByType: TriageActorType | null;
  triagedById: string | null;
  triagedAt: string | null;
  resolvedByType: TriageActorType | null;
  resolvedById: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Triage lifecycle command payloads (restored lifecycle T8) — mirror the
// discriminated route payload accepted by POST /api/triage/findings/:id/route
// ---------------------------------------------------------------------------

/** `fix_now` — creates one ungated corrective Mission. */
export interface FixNowRouteCommand {
  bucket: "fix_now";
  missionTitle: string;
  missionDescription: string;
  dependencies?: string[];
}

/** Deferred routes — creates one gated corrective Mission with placement. */
export interface DeferRouteCommand {
  bucket: "defer_to_patch" | "defer_to_release";
  missionTitle: string;
  missionDescription: string;
  dependencies?: string[];
  releaseGateType: "patch" | "minor" | "major";
  releaseGateVersion: string;
}

/** No-work routes — sets `triaged` without manufacturing work. */
export type NoWorkRouteCommand =
  | { bucket: "document_as_known_limitation" }
  | { bucket: "needs_investigation" };

/** Discriminated union of every route intent payload. */
export type TriageRouteCommand = FixNowRouteCommand | DeferRouteCommand | NoWorkRouteCommand;

/** Manual-activation response — mirrors POST /api/triage/findings/:id/activate. */
export interface TriageActivationView {
  /** The SAME corrective Mission — never a replacement; its id never changes. */
  mission: Mission;
  /** Every activated Finding (the complete eligible group), post-activation. */
  findings: FindingTriageView[];
}

/** Resolution record — mirrors GET /api/triage/resolutions response rows. */
export interface TriageResolutionView {
  id: string;
  habitatId: string;
  clusterKey: string;
  skillCategory: string;
  source: "cluster_triage" | "finding_triage";
  sourceId: string;
  rootCause: string | null;
  resolution: string | null;
  resolutionKind: ResolutionKind | null;
  resolvedByType: TriageActorType | null;
  resolvedById: string | null;
  resolvedAt: string;
  metadata: Record<string, unknown>;
}

/** Top-cluster summary — mirrors GET /api/triage/clusters/top response rows. */
export interface ClusterSummaryView {
  clusterKey: string;
  signalCount: number;
  statuses: string[];
  findingKinds: string[];
  status: "under_investigation" | "awaiting_triage";
}

// ---------------------------------------------------------------------------
// Habitat-import session view-model interfaces (T10C M4)
//
// Projections of the v3 habitat-import HTTP outcome envelope declared at
// `packages/api/src/routes/helpers/importPublicationHttp.ts`. The M4 dialog
// renders these projections; the routes themselves are the closed-union
// authority (see `services/importManifest/*`). UI-local types per
// MEMORY.md "view-model types live in `packages/ui/src/types/index.ts`".
// ---------------------------------------------------------------------------

/** The 8 portable per-domain names — mirrors `ManifestDomainName` in
 *  `services/importManifest/types.ts`. Used as keys in the per-domain
 *  disposition matrix and in the rejected-preflight error grouping. */
export type ImportManifestDomainName =
  | "habitatSettings"
  | "columns"
  | "missions"
  | "tasks"
  | "subtasks"
  | "dependencies"
  | "comments"
  | "templates";

export const IMPORT_MANIFEST_DOMAIN_NAMES: readonly ImportManifestDomainName[] = [
  "habitatSettings",
  "columns",
  "missions",
  "tasks",
  "subtasks",
  "dependencies",
  "comments",
  "templates",
] as const;

/** The per-domain destructive-intent signal — mirrors `DomainDisposition`. */
export type ImportDisposition = "replace" | "preserve" | "reset";

/** The import-attempt row projection (subset of `import_attempts` columns).
 *  Stripped of internal lease internals the UI doesn't need (lease token,
 *  lease expires, reclaim counter). The view-model is the durable
 *  observation surface — the same projection the audit/event surfaces use. */
export interface ImportAttemptView {
  id: string;
  habitatId: string | null;
  state: "reserved" | "publishing" | "published" | "rejected";
  sourceManifestId: string | null;
  sourceHabitatId: string | null;
  sourceExportedAt: string | null;
  actorType: "human" | "agent" | "system";
  actorId: string;
  reservedAt: string;
  publishedAt: string | null;
  rejectedAt: string | null;
  result: Record<string, unknown> | null;
}

/** A single publication-error from `rejected_preflight`. The kernel's
 *  actual `PublicationError` shape at
 *  `services/taskPublicationPreparation.ts:320` is `{field, code, message}`
 *  with NO separate `domain` field — the M3.1 grounding correction. The UI
 *  derives `domain` from the leading segment of `field` for rendering.
 *  Future kernel field conventions: a leading `domainName.` segment is
 *  the domain; bare fields without a dot fall back to the manifest-level
 *  preflight bucket. */
export interface ImportRejectionDetail {
  field: string;
  code: string;
  message: string;
}

/** A decisive per-Task veto (carried on the `vetoed` publish outcome). */
export interface ImportVetoView {
  taskSourceId: string;
  taskTitle: string;
  veto: {
    interceptorKey: string;
    reason: string;
    pluginRunId: string | null;
  };
}

/** Per-domain committed counts (carried on the `published` publish outcome). */
export type ImportedCountsView = Readonly<Record<string, number>>;

/** The closed discriminated union for POST /habitats{new-habitat,:habitatId}/import
 *  2xx + 422 + 409 outcomes. Mirrors routes/helpers/importPublicationHttp.ts's
 *  body shapes + the published-attempt projection (no internal lease fields). */
export type PublishImportOutcomeView =
  | {
      outcome: "published";
      importAttempt: ImportAttemptView;
      habitatId: string;
      importedCounts: ImportedCountsView;
    }
  | {
      outcome: "already_publishing";
      importAttempt: ImportAttemptView;
      status: "publishing";
    }
  | {
      outcome: "guard_mismatch";
      importAttempt: ImportAttemptView;
      fields: readonly string[];
    }
  | {
      outcome: "vetoed";
      importAttempt: ImportAttemptView;
      vetoes: readonly ImportVetoView[];
    }
  | {
      outcome: "illegal_source_state";
      importAttempt: ImportAttemptView;
      fromState: string;
    }
  | { outcome: "not_found" }
  | {
      outcome: "replayed";
      importAttempt: ImportAttemptView;
      terminal: "published" | "rejected";
    };

/** The `prepareImport` outcome envelope (the preflight stage). The dialog
 *  renders `rejected_preflight` with the "existing habitat state is
 *  unchanged" banner — the preflight is PURE; nothing commits on rejection. */
export type PrepareImportOutcomeView =
  | {
      outcome: "rejected_preflight";
      importAttemptId: string;
      errors: readonly ImportRejectionDetail[];
    }
  | {
      outcome: "already_exists";
      attempt: ImportAttemptView;
    }
  | { outcome: "feature_disabled" };

/** Discriminated union combining publish + prepare outcomes for the dialog's
 *  post-submit render surface. The actual POST goes to a single endpoint;
 *  the prepare branch surfaces via the `rejected_preflight` 422 body. */
export type ImportOutcomeView = PublishImportOutcomeView | PrepareImportOutcomeView;

/** The v3 manifest's per-domain declaration envelope. Mirrors
 *  `DomainEnvelope<T>` in `services/importManifest/types.ts`. The dialog
 *  renders one row per domain with a disposition selector. */
export interface ImportDomainEnvelopeView<T = unknown> {
  disposition: ImportDisposition;
  data: T;
}

/** A parsed v3 manifest in the UI's view-model form (untyped data — the
 *  preflight validates). */
export interface ImportManifestView {
  version: 3;
  manifestId: string;
  generatedAt: string;
  mode: "new" | "replacement";
  identityPolicy: "remap" | "restore";
  lineage: {
    sourceHabitatId: string | null;
    sourceExportedAt: string | null;
    sourceManifestId: string | null;
  };
  domains: Partial<Record<ImportManifestDomainName, ImportDomainEnvelopeView>>;
}

// ---------------------------------------------------------------------------
// T11 Phase 2 — Task-Creation Publication view models (UI side).
//
// Mirrors the closed union from
// `packages/api/src/routes/helpers/taskPublicationHttp.ts:publicationResultToHttpResponse`
// (the shared HTTP mapper that fronts both `POST /missions/:missionId/task-publications`
// and `POST /tasks/:sourceTaskId/clone-publications`). The two publication
// routes return the same shape; only the URL differs.
//
// The status-code → outcome mapping is preserved verbatim from the mapper:
//   `created` + `recovering:true`  → 202 (committed but recovering)
//   terminal `created`              → 201 (fresh terminal)
//   `replayed`                      → 200 (idempotent retry — carries the
//                                              stored terminal verbatim)
//   `rejected_validation`           → 422
//   `vetoed`                        → 403
//   `rejected_fingerprint`          → 409
//   `guard_mismatch` / `governance_denied` → 503 (retryable — same key)
//
// These types are the UI's durable observation surface for the publication
// outcome (per MEMORY.md "view-model types live in packages/ui/src/types/index.ts").
// ---------------------------------------------------------------------------

/** A single validation error from the kernel's `rejected_validation` branch.
 *  Mirrors `PublicationError` at
 *  `packages/api/src/services/taskPublicationPreparation.ts` — the shape is
 *  `{field, code, message}` (no separate `domain` field; the UI does NOT
 *  derive a domain for create/clone, unlike the import dialog which groups
 *  by manifest domain). */
export interface TaskPublicationErrorView {
  field: string;
  code: string;
  message: string;
}

/** The shared closed-discriminated union for both publication routes.
 *  Use `TaskPublicationOutcomeView` and `ClonePublicationOutcomeView` as the
 *  intent-named aliases — the structural shape is identical. */
export type TaskPublicationOutcomeView =
  | {
      outcome: "created";
      attemptId: string;
      taskId: string;
    }
  | {
      /** 202 Accepted: the Task aggregate committed but the attempt is still
       *  recovering at `published_pending_observation` or
       *  `published_pending_assignment`. The client should poll
       *  `GET /task-creation-attempts/:attemptId` until the attempt settles. */
      outcome: "created";
      attemptId: string;
      taskId: string;
      recovering: true;
      recoveringState?: "published_pending_observation" | "published_pending_assignment";
    }
  | {
      /** 200 OK: an idempotent retry under the same key + same fingerprint.
       *  Carries the stored terminal fields verbatim (`taskId`, `errors`,
       *  `veto`, etc.) so the caller can render the stored outcome without
       *  a follow-up GET. The remaining fields are the union of every
       *  possible terminal — callers narrow on `outcome`. */
      outcome: "replayed";
      attemptId: string;
      taskId?: string;
      /** Present when the stored terminal was `rejected_validation`. */
      errors?: readonly TaskPublicationErrorView[];
      /** Present when the stored terminal was `vetoed`. */
      veto?: { interceptorKey: string; reason: string; pluginRunId: string | null };
      /** Present when the stored terminal committed the Task but assignment failed. */
      assignmentFailure?: TaskAssignmentFailureView;
    }
  | {
      outcome: "rejected_validation";
      attemptId: string;
      errors: readonly TaskPublicationErrorView[];
    }
  | {
      outcome: "vetoed";
      attemptId: string;
      veto: { interceptorKey: string; reason: string; pluginRunId: string | null };
    }
  | {
      outcome: "rejected_fingerprint";
      attemptId: string;
      message: string;
    }
  | {
      outcome: "guard_mismatch";
      attemptId: string;
      reasons: readonly unknown[];
    }
  | {
      outcome: "governance_denied";
      attemptId: string;
      kind: string;
      reason: string;
      interceptorKey?: string;
    };

/** Closed-discriminated union for `POST /tasks/:sourceTaskId/clone-publications`.
 *  Structurally identical to {@link TaskPublicationOutcomeView} — aliased so
 *  call-site intent is clear (the create flow vs the clone flow). */
export type ClonePublicationOutcomeView = TaskPublicationOutcomeView;

/** The closed set of task-creation attempt states. Mirrors the Drizzle enum
 *  at `packages/api/src/db/schema/taskPublication.ts:164-173`. The UI
 *  renders:
 *    - `pending`, `published_pending_observation`, `published_pending_assignment`
 *      → "checking publication status" with poll
 *    - `created`, `created_unassigned` → terminal success
 *    - `rejected_validation`, `vetoed`, `batch_rejected` → terminal failure */
export type TaskCreationAttemptState =
  | "pending"
  | "rejected_validation"
  | "vetoed"
  | "batch_rejected"
  | "published_pending_observation"
  | "published_pending_assignment"
  | "created"
  | "created_unassigned";

/** Failure metadata carried by a `created_unassigned` terminal result. */
export interface TaskAssignmentFailureView {
  category?: string;
  reason: string;
}

/** UI state for committed creation that still needs an assignment retry. */
export interface TaskAssignmentWarningView {
  taskId: string;
  failure: TaskAssignmentFailureView;
}

/** Projection of `task_creation_attempts` returned by
 *  `GET /task-creation-attempts/:attemptId`. The route is the
 *  `getAttemptStatus` repository surface (see
 *  `packages/api/src/repositories/taskCreationAttempts.ts:184-200`); the UI
 *  uses this for poll resolution after a 202 + `recovering:true` response. */
export interface TaskCreationAttemptView {
  attemptId: string;
  state: TaskCreationAttemptState;
  habitatId: string | null;
  reservedAt: string;
  publishedAt: string | null;
  completedAt: string | null;
  committedTaskId: string | null;
  committedMissionId: string | null;
  envelopeEventId: string | null;
  reservationId: string | null;
  terminalOutcome: string | null;
  /** Structured terminal result (the same shape the adapter returns on the
   *  `replayed` branch). `null` while the attempt is non-terminal. */
  terminalResult:
    | (Record<string, unknown> & {
        assignmentFailure?: TaskAssignmentFailureView;
      })
    | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
}

/** A Subtask in the clone-preparation DTO — RESET to incomplete + unassigned.
 *  Mirrors `ClonePreparationSubtask` at
 *  `packages/api/src/services/taskClonePreparation.ts:51-54`. The `id`,
 *  `completed`, `assigneeId`, and timestamps are deliberately absent — the
 *  publication transaction allocates fresh identity. */
export interface ClonePreparationSubtaskView {
  title: string;
  order: number;
}

/** A directional dependency edge SUGGESTED (NOT selected) by clone
 *  preparation. Mirrors `CloneDependencySuggestion` at
 *  `packages/api/src/services/taskClonePreparation.ts:66-68`. */
export interface CloneDependencySuggestionView {
  dependsOnId: string;
}

/** Provenance + scope reference to the clone source. Mirrors
 *  `CloneSourceReference` at
 *  `packages/api/src/services/taskClonePreparation.ts:79-83`. */
export interface CloneSourceReferenceView {
  taskId: string;
  missionId: string;
  habitatId: string;
}

/** The allowlisted read-only clone-preparation DTO returned by
 *  `GET /tasks/:sourceTaskId/clone-preparation`. Mirrors `ClonePreparation`
 *  at `packages/api/src/services/taskClonePreparation.ts:94-118`. The DTO
 *  contains NO execution-history field — the type itself is the allowlist. */
export interface ClonePreparationView {
  source: CloneSourceReferenceView;
  defaultTargetMissionId: string;
  title: string;
  description: string;
  priority: TaskPriority;
  labels: readonly string[];
  requiredDomain: string | null;
  requiredCapabilities: readonly string[];
  estimatedMinutes: number | null;
  subtasks: readonly ClonePreparationSubtaskView[];
  dependencySuggestions: readonly CloneDependencySuggestionView[];
}

// ---------------------------------------------------------------------------
// Learning Loop / Extraction view-model interfaces
//
// Mirror the REST route outputs at packages/api/src/routes/extraction.ts and
// the service-level projections at extractionReviewService.ts. The shared row
// types (LearningLoopPolicyRow, ExtractedFindingRow, etc.) are re-exported
// from @orcy/shared; the projections below are UI-specific view-models.
// ---------------------------------------------------------------------------

import type {
  LearningLoopPolicyRow,
  ExtractionWorkItemRow,
  ExtractionAttemptRow,
  ExtractedFindingRow,
  ExtractedFindingReviewRow,
  ExtractedFindingScopeRefRow,
  ExtractionSourceType,
  ExtractionFindingType,
  ExtractionVisibilityClass,
  CitationResolutionState,
  ExtractionFindingStatus,
  ExtractionWorkStatus,
  ExtractionAttemptStatus,
  ExtractionDeliveryMode,
} from "@orcy/shared";

export type {
  LearningLoopPolicyRow,
  ExtractionWorkItemRow,
  ExtractionAttemptRow,
  ExtractedFindingRow,
  ExtractedFindingReviewRow,
  ExtractionSourceType,
  ExtractionFindingType,
  ExtractionVisibilityClass,
  CitationResolutionState,
  ExtractionFindingStatus,
  ExtractionWorkStatus,
  ExtractionAttemptStatus,
  ExtractionDeliveryMode,
};

/** Review queue entry — mirrors extractionReviewService.ReviewQueueEntry. */
export interface ExtractionReviewQueueEntry {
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

/** Citation summary — mirrors extractionReviewService.CitationSummary. */
export interface ExtractionCitationSummary {
  id: string;
  sourceType: string;
  role: string;
  visibilityClass: string;
  completeness: string;
  resolutionState: string;
  occurredAt: string | null;
  entityRefs: Array<{ type: string; id: string }> | null;
}

/** Finding detail envelope — mirrors extractionReviewService.FindingDetail. */
export interface ExtractionFindingDetailView {
  finding: ExtractedFindingRow;
  citations: ExtractionCitationSummary[];
  reviews: ExtractedFindingReviewRow[];
  scopeRefs: ExtractedFindingScopeRefRow[];
}

/** Accepted-finding summary — mirrors extractionReviewService.HumanFindingSummary. */
export interface ExtractionFindingSummary {
  id: string;
  findingType: string;
  subject: string;
  confidence: number;
  sampleSize: number;
  completeness: string;
  visibilityCeiling: string;
  citationCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** Run/work history entry — projection of extraction_attempts joined to work items. */
export interface ExtractionRunHistoryEntry {
  id: string;
  workItemId: string;
  status: string;
  deliveryMode: string;
  extractorKey: string;
  candidateCount: number;
  persistedCount: number;
  deduplicatedCount: number;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

/** Per-source diagnostics recorded on an extraction attempt snapshot. */
export interface ExtractionSourceSnapshotEntry {
  sourceType: ExtractionSourceType;
  completeness: "complete" | "partial";
  observationCount: number;
  warnings: string[];
  watermarkAdvanced: boolean;
}

/**
 * 4-kind discriminated outcome returned inside `{ result }` by
 * `POST /habitats/:habitatId/extraction/policies/:policyId/ensure`
 * (mirrors `ExtractionRunDisposition` in `extractionRunLifecycle.ts`).
 */
export type ExtractionRunDisposition =
  | {
      kind: "executed";
      workItem: ExtractionWorkItemRow;
      attempt: ExtractionAttemptRow;
      outcome: "succeeded" | "partial";
      sources: ExtractionSourceSnapshotEntry[];
      candidates: {
        emitted: number;
        validated: number;
        persisted: number;
        deduplicated: number;
        rejected: number;
      };
    }
  | {
      kind: "skipped";
      reason: "disabled" | "no_enabled_policy" | "window_invalid";
      policyId: string | null;
    }
  | {
      kind: "deduplicated";
      workItem: ExtractionWorkItemRow;
      attempt: ExtractionAttemptRow | null;
    }
  | {
      kind: "failed";
      workItem: ExtractionWorkItemRow | null;
      attempt: ExtractionAttemptRow | null;
      stage: string;
      error: string;
    };

/** Human request payload for `POST /automation-rules/:ruleId/simulate`. */
export interface SimulateAutomationRuleInput {
  overrideCondition?: AutomationCondition;
  triggerEventId?: string;
  targetType?: AutomationTargetType | string;
  targetId?: string;
  payload?: Record<string, unknown>;
}
