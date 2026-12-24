-- Recovery-task-led composite index on raw columns for the redemption check
-- (workflowService.handleRedemptionIfNeeded).
-- Index-only: no table, column, writer, or stored timestamp changes.
CREATE INDEX `idx_failure_contexts_recovery_resolved`
  ON `failure_contexts` (`recovery_task_id`, `resolved_at`);
