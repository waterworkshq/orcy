-- Task-led composite indexes on raw columns for lifecycle gate reads
-- (workflowGateStore.findActiveLifecycleGates), on-fail gate freezing
-- (failureEffects.freezeOnFailGateIds / releaseEffects.freezeOnFailGateIds),
-- recovery redemption (workflowService.redeemOneContext), and the Task list's
-- hasUnmetWorkflowGates filter (taskQueries.getTasksByHabitatId).
-- Index-only: no table, column, writer, or stored timestamp changes.
CREATE INDEX `idx_workflow_gates_upstream_type_satisfied`
  ON `task_workflow_gates` (`upstream_task_id`, `gate_type`, `satisfied`);--> statement-breakpoint
CREATE INDEX `idx_workflow_gates_downstream_satisfied`
  ON `task_workflow_gates` (`downstream_task_id`, `satisfied`);
