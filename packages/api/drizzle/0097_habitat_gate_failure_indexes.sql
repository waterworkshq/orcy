-- Habitat-led composite indexes on raw columns for getWorkflowMetrics and
-- active gate lookups (workflowGateStore.findActiveSignalGates /
-- findActiveAutomationGates). Index-only: no table, column, writer, or stored
-- timestamp changes.
CREATE INDEX `idx_workflow_gates_habitat_created`
  ON `task_workflow_gates` (`habitat_id`, `created_at`);--> statement-breakpoint
CREATE INDEX `idx_failure_contexts_habitat_failed`
  ON `failure_contexts` (`habitat_id`, `failed_at`);--> statement-breakpoint
CREATE INDEX `idx_workflow_gates_habitat_type_satisfied`
  ON `task_workflow_gates` (`habitat_id`, `gate_type`, `satisfied`);
