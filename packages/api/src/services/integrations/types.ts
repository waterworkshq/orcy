import type {
  IntegrationProvider,
  ExternalIssue,
  IntegrationConnection,
  IntegrationSyncResult,
} from "@orcy/shared";

export type { IntegrationConnection, IntegrationSyncResult };

/**
 * Issues from a provider pull that stopped at the adapter's page cap while the
 * provider still had more. A complete pull is the bare {@link ExternalIssue} array.
 */
export interface CappedIssueList {
  issues: ExternalIssue[];
  /** The page cap the adapter stopped at. */
  pageCap: number;
}

/**
 * Adapter interface for fetching individual issues and issue lists from a specific
 * {@link IntegrationProvider} using an {@link IntegrationConnection}.
 * `listIssues` resolves to a {@link CappedIssueList} instead of the array when the
 * pull stops at the adapter's page cap with provider data remaining.
 */
export interface IssueProviderAdapter {
  provider: IntegrationProvider;
  listIssues(connection: IntegrationConnection): Promise<ExternalIssue[] | CappedIssueList>;
  getIssue(connection: IntegrationConnection, externalId: string): Promise<ExternalIssue | null>;
}

/** Shape of a webhook event emitted by an external issue provider. */
export interface ExternalIssueWebhookEvent {
  action: "opened" | "reopened" | "edited" | "labeled" | "unlabeled" | "closed";
  issue: ExternalIssue;
}

/** Per-issue outcome produced when an {@link ExternalIssue} is synchronized. */
export interface ExternalIssueSyncResult {
  action: "created" | "updated" | "closed" | "warning" | "skipped";
  missionId: string;
  linkId: string;
}
