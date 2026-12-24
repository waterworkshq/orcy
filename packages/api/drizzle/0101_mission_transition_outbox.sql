CREATE TABLE `mission_transition_outbox` (
  `id` text PRIMARY KEY NOT NULL,
  `habitat_id` text NOT NULL,
  `mission_id` text NOT NULL,
  `event_type` text NOT NULL,
  `payload` text NOT NULL,
  `attempts` integer DEFAULT 0 NOT NULL,
  `last_error` text,
  `acknowledged_at` text,
  `created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_mission_transition_outbox_mission_pending` ON `mission_transition_outbox` (`mission_id`,`acknowledged_at`);
--> statement-breakpoint
CREATE INDEX `idx_mission_transition_outbox_habitat_ack` ON `mission_transition_outbox` (`habitat_id`,`acknowledged_at`);
