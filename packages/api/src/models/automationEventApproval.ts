import type { AutomationTrigger } from "@orcy/shared";

export const APPROVAL_GATED_EVENTS = [
  "scheduled_task.failed",
  "pulse.signal_posted",
  "code_evidence.updated",
] as const;

const approvalGatedEvents: ReadonlySet<string> = new Set(APPROVAL_GATED_EVENTS);

export function requiresEventApproval(eventType: string): boolean {
  return approvalGatedEvents.has(eventType);
}

export function getApprovalGatedEvent(trigger?: AutomationTrigger): string | null {
  return trigger?.type === "event" && requiresEventApproval(trigger.eventType)
    ? trigger.eventType
    : null;
}
