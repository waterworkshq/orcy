-- Skill repeat identity is exact canonical normalized text, not the compact
-- 80-char-prefix + 32-bit-hash cluster_key. Existing rows are never rewritten:
-- all stored columns (cluster_key, subject, summary, counters) stay unchanged and
-- canonical_identity starts NULL until a runtime-verified repeat binds it; legacy
-- rows without verifiable retained text keep NULL and remain readable. Dropping
-- the cluster-key unique index lets distinct canonical identities that collide on
-- the 32-bit hash coexist, while the partial unique index enforces one row per
-- non-NULL (habitat_id, canonical_identity).
ALTER TABLE `habitat_skill_signals` ADD `canonical_identity` text;--> statement-breakpoint
DROP INDEX `idx_hskill_signals_habitat_cluster_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_hskill_signals_habitat_canonical_unique` ON `habitat_skill_signals` (`habitat_id`,`canonical_identity`) WHERE canonical_identity IS NOT NULL;
