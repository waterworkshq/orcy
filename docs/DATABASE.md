# Database Documentation

Schema reference for the Orcy database.

The API uses **Drizzle ORM** with **better-sqlite3** for production. A separate `sql.js` driver is used for test environments only. Data is persisted to the file named by `DB_PATH` when it is set, otherwise to `~/.orcy/orcy.db` — the installed default, created on first start. A relative `DB_PATH` is resolved against the working directory of the process that opens the database. The repository's development scripts share one canonical development database at `packages/api/orcy-dev.db`, resolved as an absolute path anchored to the repository root by `scripts/dev-db-path.mjs` regardless of the caller's working directory, and never touch the installed database. Existing developer data is preserved without clobbering: when the canonical main file is absent and a legacy root `orcy-dev.db` exists, the legacy database is written with SQLite `VACUUM INTO` to a temporary sibling file and atomically linked into a fresh standalone canonical file only after completion (folding committed WAL data in; stale orphan canonical `-wal`/`-shm` sidecars are removed first; an existing canonical file is never overwritten), and legacy files are removed only after the snapshot succeeds; if both main files exist, the canonical file is kept untouched, the legacy root files are left in place, and a one-line notice names the legacy file as an unused leftover; if neither exists, the canonical file is created on first use. `pnpm db:seed` seeds the same canonical database and refuses a second run before writing when the seeded agents already exist, leaving every table unchanged; concurrent seed runs are serialized by a SQLite file lock (`<db>.lock.db`) so the second run refuses after the first commits.

**Key characteristics:**

- Zero external database dependency in development
- File-based persistence via SQLite WAL mode
- In-memory during runtime (fast reads via sqlite_vec potentially)
- Single writer (SQLite limitation)
- SQLite is the shipped database; the PostgreSQL branch in dialect helpers is a seam with no driver or supported setup

**Drizzle configuration:**

```typescript
// packages/api/drizzle.config.ts
export default defineConfig({
  schema: './src/db/schema/index.ts',
  out: './drizzle',
  dialect: 'sqlite',
});
```

**Database initialization (`packages/api/src/db/index.ts`):**

- `initDb(dbPath?)` — initializes with `better-sqlite3`, sets WAL mode + foreign keys ON
- `initTestDb()` — initializes with `sql.js` (for tests)
- `getDb()` — returns the singleton DrizzleDB instance
- `DB_PATH` env var controls database file location

---

## Schema Reference

The schema is defined in `packages/api/src/db/schema/` (a directory of per-domain schema files) using Drizzle ORM. Schema uses `camelCase` TypeScript property names mapped to `snake_case` SQL column names via Drizzle column inference.

### Entity-Relationship Diagram (selected core tables)

The diagram below is illustrative, not a full catalog; the [Schema Index](#schema-index) lists every declared table.

```
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│ organizations     │────<│ teams            │────<│ team_members     │
│                  │     │                  │     │                  │
│ id (PK)          │     │ id (PK)          │     │ id (PK)          │
│ name             │     │ organizationId   │     │ teamId (FK)      │
│ slug (unique)     │     │ name             │     │ userId (FK)      │
│ createdAt        │     │ slug (unique)    │     │ role             │
└──────────────────┘     │ createdAt        │     │ joinedAt         │
                           └──────────────────┘     └──────────────────┘
                                 │
                                 │ (teamId)
                                 ▼
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│ habitats         │────<│ columns         │     │ agents          │
│                  │     │                  │     │                  │
│ id (PK)          │     │ id (PK)          │     │ id (PK)          │
│ name             │     │ habitatId (FK)  │     │ name (unique)    │
│ description      │     │ name             │     │ type             │
│ retrySettings    │     │ order            │     │ domain           │
│ anomalySettings │     │ wipLimit         │     │ capabilities     │
│ autoAssignSettings│   │ autoAdvance      │     │ status           │
│ codeReviewSettings│    │ requiresClaim    │     │ currentTaskId    │
│ eventRetentionDays│    │ nextColumnId     │     │ apiKey (plain)  │
│ ciCdSettings    │     │ isTerminal       │     │ lastHeartbeat    │
│ gitWorktreeSettings│    └──────────────────┘     │ metadata         │
│ teamId (FK→teams)│          │                  │ rateLimitPerMin  │
│ createdAt        │          │ (columnId)        │ createdAt        │
│ updatedAt        │          ▼                  └──────────────────┘
└──────────────────┘   ┌──────────────────┐            │
│ missions         │            │
                        │                  │────────────┘
                        │ id (PK)          │  (no direct FK)
                        │ habitatId (FK)  │
                        │ columnId (FK)    │
                        │ title            │
                        │ description      │
                        │ acceptanceCriteria│
                        │ priority         │
                        │ labels (JSON)    │
                        │ status           │
                        │ displayOrder    │
                        │ dependsOn (JSON) │
                        │ blocks (JSON)   │
                        │ dueAt           │
                        │ slaMinutes      │
                         │ slaDeadlineAt   │
                         │ isArchived      │
                         │ releaseGateType │
                         │ releaseGateVer  │
                         │ createdBy       │
                        │ version         │
                        └────────┬─────────┘
                                 │ (missionId)
                                 ▼
                        ┌──────────────────┐     ┌──────────────────┐
                        │ tasks            │────<│ task_subtasks    │
                        │                  │     │                  │
                        │ id (PK)          │     │ id (PK)          │
                        │ missionId (FK)   │     │ taskId (FK)      │
                        │ title            │     │ title            │
                        │ description      │     │ completed       │
                        │ priority         │     │ order            │
                        │ assignedAgentId │     │ assigneeId (FK)  │
                        │ requiredDomain  │     └──────────────────┘
                        │ requiredCapabilities│
                        │ status          │   ┌──────────────────┐
                        │ claimedAt       │   │ mission_watchers │
                        │ startedAt       │   │                  │
                        │ submittedAt     │   │ missionId (FK)   │
                        │ completedAt     │   │ userId (FK)      │
                        │ rejectedCount   │   └──────────────────┘
                        │ rejectionReason │
                        │ result          │   ┌──────────────────┐
                        │ artifacts (JSON)│   │ task_watchers    │
                        │ order           │   │                  │
                        │ createdBy       │   │ taskId (FK)      │
                        │ version         │   │ userId (FK)      │
                        │ estimatedMinutes│   └──────────────────┘
                        │ delegatedToAgentId│
                        │ retryPolicy     │   ┌──────────────────┐
                        │ retryCount      │   │ task_attachments │
                        │ nextRetryAt     │   │                  │
                        └──────────────────┘   │ id (PK)          │
                                              │ taskId (FK)      │
         │                                    │ filename         │
         │ (taskId)                           │ originalName     │
         ▼                                    │ mimeType         │
┌──────────────────┐     ┌──────────────────┐ │ sizeBytes        │
│ task_events      │     │ task_comments    │ │ uploadedBy        │
│                  │     │                  │ └──────────────────┘
│ id (PK)          │     │ id (PK)          │
│ taskId (FK)      │     │ taskId (FK)      │ ┌──────────────────┐
│ actorType        │     │ parentId (FK→cmts)│ │ mission_events   │
│ actorId          │     │ authorType       │ │                  │
│ action           │     │ authorId         │ │ id (PK)          │
│ fromColumnId     │     │ content          │ │ missionId        │
│ toColumnId       │     │ createdAt        │ │ actorType        │
│ fromStatus       │     │ updatedAt        │ │ actorId          │
│ toStatus         │     └────────┬─────────┘ │ action           │
│ metadata (JSON)  │              │ (commentId) │ fromColumnId     │
│ timestamp        │              ▼            │ toColumnId       │
└──────────────────┘     ┌──────────────────┐  │ fromStatus       │
                          │ task_comment_   │  │ toStatus         │
                          │ mentions         │  │ metadata (JSON)  │
                          │                  │  │ timestamp        │
                          │ id (PK)          │  └──────────────────┘
                          │ commentId (FK)   │
                          │ mentionedType    │ ┌──────────────────┐
                          │ mentionedId      │ │ mission_         │
                          │ mentionText      │ │ dependencies     │
                          └──────────────────┘ │                  │
                                               │ missionId        │
┌──────────────────┐     ┌──────────────────┐ │ dependsOnId (FK) │
│ task_dependencies│     │ mission_templates│ └──────────────────┘
│                  │     │                  │
│ taskId (FK)      │     │ id (PK)          │ ┌──────────────────┐
│ dependsOnId (FK) │     │ habitatId (FK)  │ │ saved_filters    │
└──────────────────┘     │ name             │ │                  │
                         │ titlePattern     │ │ id (PK)          │
                         │ descriptionPattern│ │ habitatId (FK)  │
                         │ priority         │ │ userId           │
                         │ labels (JSON)    │ │ name             │
                         │ requiredDomain  │ │ filterConfig     │
                         │ requiredCapabilities│ │ isBuiltin        │
                         │ isDefault        │ │ createdAt        │
                         │ usageCount       │ └──────────────────┘
                         │ createdBy        │
                         │ createdAt        │
                         └──────────────────┘

┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│ webhook_subscr   │     │ notification_    │     │ chat_integrations│
│                  │     │ preferences      │     │                  │
│ id (PK)          │     │                  │     │ id (PK)          │
│ habitatId (FK)  │     │ id (PK)          │     │ habitatId (FK)  │
│ name             │     │ userId           │     │ provider         │
│ url              │     │ habitatId (FK)  │     │ webhookUrl       │
│ secret           │     │ taskAssigned     │     │ channelId        │
│ events (JSON)    │     │ taskSubmitted    │     │ botToken         │
│ format           │     │ taskApproved     │     │ enabled          │
│ headers (JSON)   │     │ taskRejected     │     │ events (JSON)    │
│ enabled          │     │ taskOverdue      │     │ createdAt        │
│ createdAt        │     │ taskMentioned    │     │ updatedAt        │
│ updatedAt        │     │ taskWatching     │ └──────────────────┘
└────────┬─────────┘     │ createdAt        │
         │ (subscriptionId)│ updatedAt       │ ┌──────────────────┐
         ▼               └──────────────────┘ │ agent_messages   │
┌──────────────────┐                          │                  │
│ webhook_deliveries│                         │ id (PK)          │
│                  │                          │ habitatId (FK)  │
│ id (PK)          │                          │ fromAgentId (FK) │
│ subscriptionId(FK)│                         │ toAgentId (FK)   │
│ eventType        │                          │ taskId (FK)     │
│ payload          │                          │ subject          │
│ status           │                          │ body             │
│ statusCode       │                          │ messageType     │
│ responseBody     │                          │ priority         │
│ attempts         │                          │ readAt           │
│ createdAt        │                          │ createdAt        │
│ lastAttemptAt   │                          └──────────────────┘
│ nextRetryAt     │
└──────────────────┘     ┌──────────────────┐     ┌──────────────────┐
                         │ pull_requests    │     │ pipeline_events  │
                         │                  │     │                  │
                         │ id (PK)          │     │ id (PK)          │
                         │ taskId (FK)      │     │ taskId (FK)      │
                         │ provider         │     │ provider         │
                         │ repo             │     │ repo             │
                         │ prNumber         │     │ runId            │
                         │ prTitle          │     │ status           │
                         │ prUrl            │     │ branch           │
                         │ branchName       │     │ commitSha        │
                         │ state            │     │ createdAt        │
                         │ reviewStatus     │     └──────────────────┘
                         │ createdAt        │
                         │ updatedAt        │
                         └──────────────────┘
```

### Drizzle Schema — Table Definitions

> **Note:** SQL column names use `snake_case`. TypeScript uses `camelCase` (Drizzle maps automatically).

#### `habitats`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Habitat identifier (UUID) |
| `name` | TEXT | NOT NULL | Habitat name |
| `description` | TEXT | NOT NULL DEFAULT '' | Habitat description |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `retry_settings` | TEXT | JSON | Retry policy configuration |
| `anomaly_settings` | TEXT | JSON | Anomaly detection settings |
| `auto_assign_settings` | TEXT | JSON | Auto-assignment settings |
| `code_review_settings` | TEXT | JSON | Code review integration settings |
| `event_retention_days` | INTEGER | DEFAULT 90 | Days to retain task events |
| `ci_cd_settings` | TEXT | JSON | CI/CD integration settings |
| `git_worktree_settings` | TEXT | JSON | Git worktree configuration |
| `prioritization_settings` | TEXT | JSON, nullable | Dynamic prioritization rules configuration (`PrioritizationSettings | null`) |
| `automation_settings` | TEXT | JSON, nullable | Per-habitat automation settings (`AutomationSettings | null`), incl. the per-habitat `executeActions` arm of the automation kill switch |
| `remote_governance_settings` | TEXT | JSON, nullable | Remote-governance settings (`RemoteGovernanceSettings | null`; migration 0061) |
| `wiki_settings` | TEXT | JSON, nullable | Wiki cadence settings (`WikiSettings | null`; migration 0036) |
| `triage_settings` | TEXT | JSON, nullable | Triage settings (`TriageSettings | null`) |
| `release_settings` | TEXT | JSON, nullable | Release activation settings (`ReleaseSettings | null`; migration 0049) |
| `roadmap_settings` | TEXT | JSON, nullable | Roadmap-focus settings (`RoadmapSettings | null`) |
| `lifecycle_settings` | TEXT | JSON, nullable | Per-habitat lifecycle settings for the task transition budget (`LifecycleSettings | null`; migration 0075) |
| `team_id` | TEXT | FK → teams(id) ON DELETE SET NULL | Owning team |
| `owner_user_id` | TEXT | FK → users(id) ON DELETE RESTRICT, nullable | Explicit personal owner (migration 0083); global-admin-assigned only, never backfilled |
| `carry_over_policy` | TEXT | NOT NULL DEFAULT 'backlog' | Carry-over policy applied to missions at sprint rollover |

**Constraint:** `habitats_owner_team_exclusive_chk` — `owner_user_id IS NULL OR team_id IS NULL`
**Indexes:** `idx_habitats_name`, `idx_habitats_team_id`, `idx_habitats_owner`

#### `columns`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Column identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `name` | TEXT | NOT NULL | Column display name |
| `order` | INTEGER | NOT NULL | Sort position |
| `wip_limit` | INTEGER | DEFAULT NULL | Work-in-progress limit |
| `auto_advance` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Auto-move to next column on approve |
| `requires_claim` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Must claim before moving here |
| `next_column_id` | TEXT | FK → columns(id) | Next column for auto-advance |
| `is_terminal` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Terminal column (marks tasks as done) |

**Constraints:** `UNIQUE(habitat_id, order)`
**Indexes:** `idx_columns_habitat_id`, `idx_columns_next`

V3 Habitat exports carry `auto_advance` and `requires_claim` as the boolean
fields `autoAdvance` and `requiresClaim` on each entry in
`domains.columns.data`. V3 replacement imports store both explicit values
and use the existing column defaults when either field is omitted.

#### `missions`

The habitat-level cards. Missions flow through columns and contain tasks. Mission status is auto-derived from child task states.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Mission identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `column_id` | TEXT | NOT NULL FK → columns(id) | Current column |
| `title` | TEXT | NOT NULL | Mission title |
| `description` | TEXT | NOT NULL DEFAULT '' | Detailed description (mission brief) |
| `acceptance_criteria` | TEXT | NOT NULL DEFAULT '' | What defines this mission as complete |
| `priority` | TEXT | NOT NULL DEFAULT 'medium' | Priority level |
| `labels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of strings |
| `status` | TEXT | NOT NULL DEFAULT 'not_started' | Auto-derived from tasks |
| `display_order` | INTEGER | NOT NULL DEFAULT 0 | Sort order within column |
| `depends_on` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of mission UUIDs |
| `blocks` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of mission UUIDs |
| `due_at` | TEXT | DEFAULT NULL | Due date (ISO 8601) |
| `sla_minutes` | INTEGER | DEFAULT NULL | SLA threshold in minutes |
| `sla_deadline_at` | TEXT | DEFAULT NULL | Computed SLA deadline |
| `created_by` | TEXT | NOT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `version` | INTEGER | NOT NULL DEFAULT 1 | Optimistic locking version |
| `actual_minutes` | INTEGER | DEFAULT NULL | Actual time spent on mission tasks |
| `planned_minutes` | INTEGER | DEFAULT NULL | Planned time estimate |
| `planning_accuracy` | REAL | DEFAULT NULL | Estimation accuracy percentage |
| `completed_at` | TEXT | DEFAULT NULL | When the mission was completed |
| `is_archived` | INTEGER | NOT NULL DEFAULT 0 (boolean) | True if mission is archived |
| `sprint_id` | TEXT | DEFAULT NULL | Owning sprint (plain reference; no declared FK) |
| `release_gate_type` | TEXT | nullable | Release gate type — `patch`, `minor`, or `major`. When set, the mission's tasks are blocked from claiming until a release of matching-or-greater type ships (either-match with `release_gate_version`). |
| `release_gate_version` | TEXT | nullable | Release gate version pin — e.g. `v0.25` (prefix) or `v0.25.0` (exact). Either-match with `release_gate_type`. Satisfaction is derived at read-time from the `releases` table. |
| `release_deadline_type` | TEXT | nullable | Release deadline type — `patch`, `minor`, or `major`; deadline counterpart to `release_gate_type`. |
| `release_deadline_version` | TEXT | nullable | Release deadline version pin; either-match with `release_deadline_type`. |

**Indexes:** `idx_missions_habitat_column(habitat_id, column_id)`, `idx_missions_status`, `idx_missions_priority`, `idx_missions_column_order(column_id, display_order)`, `idx_missions_due_at`, `idx_missions_sla_deadline_at`, `idx_missions_sprint`, `idx_missions_habitat_gate` (release-gate lookup by habitat), `idx_missions_habitat_deadline` (release-deadline lookup by habitat)

#### `mission_dependencies`

Cross-mission dependency edges. Only mission-level dependencies exist (no cross-mission task dependencies).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `mission_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | Dependent mission (source side; FK added by migration 0086) |
| `depends_on_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | Blocking mission |

**Constraints:** `PRIMARY KEY (mission_id, depends_on_id)`
**Indexes:** `idx_mission_deps_depends_on`

#### `mission_events`

Mission-level audit trail for column movements and status changes.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Event identifier (UUID) |
| `mission_id` | TEXT | NOT NULL | Related mission (join key to missions(id); no declared FK) |
| `actor_type` | TEXT | NOT NULL (one of 'human','agent','system','remote_human','remote_orcy','remote_pod') | Actor type |
| `actor_id` | TEXT | NOT NULL | Identifier of the actor |
| `action` | TEXT | NOT NULL (one of 'created','updated','moved','status_changed','completed','deleted','dependency_resolved','code_evidence_linked','code_evidence_corrected','code_evidence_gap_reported','code_evidence_gap_resolved','code_evidence_marked_not_applicable','code_evidence_cleared_not_applicable','workflow_attached','workflow_detached') | Event action |
| `from_column_id` | TEXT | DEFAULT NULL | Source column |
| `to_column_id` | TEXT | DEFAULT NULL | Target column |
| `from_status` | TEXT | DEFAULT NULL | Previous status |
| `to_status` | TEXT | DEFAULT NULL | New status |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | JSON blob with details |
| `timestamp` | TEXT | NOT NULL DEFAULT (datetime('now')) | Event timestamp |

**Indexes:** `idx_mission_events_mission`, `idx_mission_events_timestamp`

#### `mission_transition_outbox`

Durable direct-SSE outbox for the three Mission transition broadcasts (`mission.status_changed`, `mission.moved`, `mission.progress`). Rows are enqueued in the **same `BEGIN IMMEDIATE` Mission write unit** as the Mission status/column/version/`mission_events` writes (automatic unit, auto-advance move, manual status edit, explicit column move), so a Mission rollback creates neither Mission effects nor outbox rows and a committed unit always carries its complete ordered broadcast set. Never backfilled from pre-outbox `mission_events` (migration `0101` creates the table empty).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Stable outbox UUID (`crypto.randomUUID()` at insert), surfaced verbatim as `data.eventId` on every delivery attempt |
| `habitat_id` | TEXT | NOT NULL | Owning Habitat (join key to habitats(id); no declared FK — mirrors `mission_events` convention) |
| `mission_id` | TEXT | NOT NULL | Owning Mission (join key to missions(id); no declared FK — mirrors `mission_events` convention; FIFO is per `mission_id`) |
| `event_type` | TEXT | NOT NULL (one of 'mission.status_changed','mission.moved','mission.progress') | Broadcast SSE type |
| `payload` | TEXT | NOT NULL (JSON) | Base `data` fields **without** `eventId`; delivery always emits `{ ...payload, eventId: id }` |
| `attempts` | INTEGER | NOT NULL DEFAULT 0 | Failed delivery attempts (incremented on each publish/ack failure; 0 before first failure) |
| `last_error` | TEXT | DEFAULT NULL | Bounded failure message (`<= 500` characters) of the most recent failure |
| `acknowledged_at` | TEXT | DEFAULT NULL | ISO 8601 UTC timestamp set by guarded `UPDATE ... WHERE id = ? AND acknowledged_at IS NULL` when direct client handler invocation returns without throw (never browser receipt); NULL = undelivered |
| `created_at` | TEXT | NOT NULL | ISO 8601 UTC enqueue timestamp (informational only — never used for drain ordering) |

**Indexes:** `idx_mission_transition_outbox_mission_pending` (`mission_id`, `acknowledged_at`), `idx_mission_transition_outbox_habitat_ack` (`habitat_id`, `acknowledged_at`)

**Ordering & retention:** Drain selects the oldest unacknowledged row per `mission_id` with `ORDER BY rowid ASC LIMIT 1` — SQLite insertion (`rowid`) order, never `created_at` text (identical or non-monotonic timestamps cannot reorder a unit) and never UUID lexical order. Only rows with `acknowledged_at IS NOT NULL` **and** `acknowledged_at` strictly older than that Habitat's `eventRetentionDays` window (default `90` when NULL — same `getHabitatEventRetention` + `daysAgoISO` cutoff computation as `archiveOldEvents`) are pruned on the outbox worker's periodic retention sweep. Undelivered (`acknowledged_at IS NULL`) and failed/attention rows (`attempts > 0`, `last_error` set, still unacknowledged) are **never** deleted by retention, regardless of age or attempt count. Unresolved failed rows remain inspectable directly in this table (`attempts`, `last_error`, `acknowledged_at`). See [ADR-0055](adr/0055-mission-transition-broadcast-outbox.md).

#### `mission_watchers`

Mission-level watch notifications.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `mission_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | Watched mission |
| `user_id` | TEXT | NOT NULL FK → users(id) ON DELETE CASCADE | Watching user |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | When user started watching |

**Constraints:** `PRIMARY KEY (mission_id, user_id)`
**Index:** `idx_mission_watchers_user`

#### `tasks`

Tasks are work units inside missions. Every task belongs to exactly one mission. Tasks use a state machine for lifecycle but do NOT have habitat/column references — they inherit column position from their parent mission.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Task identifier (UUID) |
| `mission_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | Parent mission |
| `title` | TEXT | NOT NULL | Task title |
| `description` | TEXT | NOT NULL DEFAULT '' | Detailed description |
| `labels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of label strings |
| `priority` | TEXT | NOT NULL DEFAULT 'medium'; CHECK (`priority IN ('low','medium','high','critical')`) | Priority level (migration 0090) |
| `assigned_agent_id` | TEXT | FK → agents(id) | Currently assigned agent |
| `remote_assigned_participant_id` | TEXT | DEFAULT NULL | Remote participant currently holding the assignment (plain reference; no FK, preserving the local-only analytics boundary) |
| `required_domain` | TEXT | DEFAULT NULL | Required agent domain |
| `required_capabilities` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of strings |
| `status` | TEXT | NOT NULL DEFAULT 'pending'; CHECK (`status IN ('pending','claimed','in_progress','submitted','approved','rejected','done','failed')`) | Task status (migration 0090) |
| `claimed_at` | TEXT | DEFAULT NULL | When task was claimed |
| `started_at` | TEXT | DEFAULT NULL | When work started |
| `submitted_at` | TEXT | DEFAULT NULL | When submitted for review |
| `completed_at` | TEXT | DEFAULT NULL | When marked done |
| `rejected_count` | INTEGER | NOT NULL DEFAULT 0 | Times rejected |
| `rejection_reason` | TEXT | DEFAULT NULL | Last rejection reason |
| `result` | TEXT | DEFAULT NULL | Submission result text |
| `artifacts` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of artifact objects |
| `created_by` | TEXT | NOT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `last_activity_at` | TEXT | DEFAULT NULL | Last activity timestamp (migration 0062) |
| `version` | INTEGER | NOT NULL DEFAULT 1 | Optimistic locking version |
| `order` | INTEGER | NOT NULL DEFAULT 0 | Sort order within mission |
| `delegated_to_agent_id` | TEXT | FK → agents(id) | Agent task was delegated to |
| `estimated_minutes` | INTEGER | DEFAULT NULL | Estimated completion time |
| `retry_policy` | TEXT | JSON | Retry configuration |
| `retry_count` | INTEGER | NOT NULL DEFAULT 0 | Number of retries attempted |
| `next_retry_at` | TEXT | DEFAULT NULL | Next retry scheduled time |
| `actual_minutes` | INTEGER | DEFAULT NULL | Actual time spent |
| `cycle_time_minutes` | INTEGER | DEFAULT NULL | Cycle time in minutes |
| `lead_time_minutes` | INTEGER | DEFAULT NULL | Lead time in minutes |
| `estimation_accuracy` | REAL | DEFAULT NULL | Estimation accuracy percentage |
| `creation_integrity` | INTEGER | NOT NULL DEFAULT 0 | Task creation-integrity version: 0 = pre-cutover task (legacy partial history, observation gate open); later versions mark tasks that traversed the full publication boundary |
| `execution_token` | TEXT | DEFAULT NULL | Claim-epoch identity: fresh uuid minted in each successful claim transaction (claim authority); NULL = pre-migration / released / terminal. Not settable via task PATCH (migration 0078) |
| `last_failure_event_id` | TEXT | DEFAULT NULL | Failure-provenance pointer (migration 0079): the failed event row id written atomically by the fail act-tx. Pointer-fenced retry/escalation consumers CAS on this column; set with the failure; cleared by the documented ownership/lifecycle resets (see the Failure Effect Receipts section for the full reset list and the receipt-path escalation caveat) — never by inference |
| `last_release_event_id` | TEXT | DEFAULT NULL | Release-provenance pointer (migration 0080): the `released` event row id written atomically by the release act-tx (`releaseTaskWithEffects` — an independent provenance stream from the failure pointer). The receipt-path `workflow_gates` consumer fences the release's gate/spawn mutation on `status='pending' AND execution_token IS NULL AND last_release_event_id` = the released event; the ownership/lifecycle reset paths clear it (claim mints, releases, terminal writes, retry/escalation resets, agent-delete bulk reset, import execution-state reset) — never by inference. |

**Indexes:** `idx_tasks_mission(mission_id)`, `idx_tasks_mission_order(mission_id, order)`, `idx_tasks_status`, `idx_tasks_assigned_agent`, `idx_tasks_required_domain`, `idx_tasks_priority`, `idx_tasks_delegated`, `idx_tasks_remote_assigned_participant`, `idx_tasks_last_failure_event(last_failure_event_id)`, `idx_tasks_last_release_event(last_release_event_id)`

> **Note:** The `tasks` table contains only task-specific fields. Columns like `depends_on`, `blocks`, `due_at`, `sla_minutes`, `sla_deadline_at` belong to the parent `missions` table (labels live on both `tasks` and `missions`). Tasks derive their position from their parent mission's column.

#### `agents`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Agent identifier (UUID) |
| `name` | TEXT | NOT NULL UNIQUE | Display name |
| `type` | TEXT | CHECK (`type IS NOT NULL AND type IN ('claude-code','codex','opencode','cursor','gemini')`); physically nullable by SQLite in-place-swap necessity, with NOT NULL enforced by the CHECK | Agent type (migration 0090) |
| `domain` | TEXT | NOT NULL | Agent domain (e.g., `backend`) |
| `capabilities` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of capability strings |
| `status` | TEXT | NOT NULL DEFAULT 'idle'; CHECK (`status IN ('idle','working','offline')`) | Agent status (migration 0090) |
| `current_task_id` | TEXT | DEFAULT NULL | Currently assigned task |
| `api_key` | TEXT | NOT NULL UNIQUE | SHA-256 hash of the API key |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `last_heartbeat` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last heartbeat timestamp |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | JSON object |
| `rate_limit_per_minute` | INTEGER | DEFAULT NULL | Per-agent rate limit override |

**Indexes:** `idx_agents_domain`, `idx_agents_status`, `idx_agents_current_task`

#### `task_events`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Event identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Related task |
| `actor_type` | TEXT | NOT NULL; CHECK (`actor_type IN ('human','agent','system','remote_human','remote_orcy','remote_pod')`) | Actor type (migration 0090) |
| `actor_id` | TEXT | NOT NULL | UUID of the actor |
| `action` | TEXT | NOT NULL | Event action (Drizzle enum + application validation, no SQL CHECK) |
| `from_column_id` | TEXT | DEFAULT NULL | Source column |
| `to_column_id` | TEXT | DEFAULT NULL | Target column |
| `from_status` | TEXT | DEFAULT NULL | Previous status |
| `to_status` | TEXT | DEFAULT NULL | New status |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | JSON blob with details |
| `timestamp` | TEXT | NOT NULL DEFAULT (datetime('now')) | Event timestamp |

| `execution_token` | TEXT | DEFAULT NULL | The claim-epoch token stamped on the failed event at creation time (migration 0079): written once by the fail act-tx, immutable; no other current writer sets it. NULL on all pre-0079 rows (non-failed events under current writers stay NULL) |

**Indexes:** `idx_task_events_task_id`, `idx_task_events_timestamp(timestamp)`, `idx_task_events_actor(actor_type, actor_id)`, `idx_task_events_from_column_time(from_column_id, timestamp)`, `idx_task_events_to_column_time(to_column_id, timestamp)`, `idx_task_events_transition_time(from_column_id, to_column_id, timestamp)`

**Legacy orphan preservation (migration 0090):** rows whose `task_id` has no matching `tasks.id` are copied into `task_events_orphans_0090` in a separate committed archive step before the guarded rebuild. Any source orphan withholds only the `actor_type` CHECK with a dirty attestation whose evidence includes `orphanTable` and `orphanCount`; the rebuild copies only rows with matching Tasks. The original rows and archive remain available for remediation, and the archive is retained after later enforcement succeeds.

#### `task_dependencies`

Within-mission sibling task dependencies only. Cross-mission dependencies use `mission_dependencies`.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Dependent task |
| `depends_on_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Blocking task |

**Constraints:** `PRIMARY KEY (task_id, depends_on_id)`
**Indexes:** `idx_task_dependencies_depends_on`, `idx_task_dependencies_task_id`

#### `users`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | User identifier (UUID) |
| `username` | TEXT | NOT NULL UNIQUE | Login username |
| `password_hash` | TEXT | NOT NULL | bcrypt hash of password |
| `display_name` | TEXT | NOT NULL DEFAULT '' | Display name |
| `role` | TEXT | NOT NULL DEFAULT 'editor'; CHECK (`role IN ('admin','editor','viewer')`) | User role; migrations 0089 and 0090 preserve existing roles |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `last_login_at` | TEXT | DEFAULT NULL | Last successful login |
| `email` | TEXT | DEFAULT NULL | User email address |

#### `human_session_versions`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `user_id` | TEXT | PK, NOT NULL | Account ID. The record survives removal of a user row so an earlier JWT cannot become current again. |
| `version` | INTEGER | NOT NULL | Version of the account's current human sessions. An absent record means version zero. |

The `users_revoke_sessions_after_password_update` trigger increments this
version in the same SQLite statement that changes a user's password hash.
`users_revoke_sessions_after_delete` also increments it on account deletion,
including for accounts without a previous version record.

#### `task_comments`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Comment identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Parent task |
| `parent_id` | TEXT | FK → task_comments(id) ON DELETE CASCADE | Parent comment for threading |
| `author_type` | TEXT | NOT NULL | Actor type (Drizzle enum + application validation, no SQL CHECK) |
| `author_id` | TEXT | NOT NULL | UUID of the author |
| `content` | TEXT | NOT NULL | Comment content (markdown) |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_comments_task_id(task_id, created_at)`, `idx_comments_parent`

#### `task_subtasks`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Subtask identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Parent task |
| `title` | TEXT | NOT NULL | Subtask title |
| `completed` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Completion status |
| `order` | INTEGER | NOT NULL DEFAULT 0 | Sort order |
| `assignee_id` | TEXT | FK → agents(id) | Assigned agent |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_subtasks_task_id(task_id, order)`, `idx_subtasks_assignee`

#### `task_watchers`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Watched task |
| `user_id` | TEXT | NOT NULL FK → users(id) ON DELETE CASCADE | Watching user |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | When user started watching |

**Constraints:** `PRIMARY KEY (task_id, user_id)`
**Index:** `idx_task_watchers_user_id`

#### `task_comment_mentions`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Mention identifier (UUID) |
| `comment_id` | TEXT | NOT NULL FK → task_comments(id) ON DELETE CASCADE | Source comment |
| `mentioned_type` | TEXT | NOT NULL | Type of mentioned entity (Drizzle enum + application validation, no SQL CHECK) |
| `mentioned_id` | TEXT | NOT NULL | UUID of mentioned entity |
| `mention_text` | TEXT | NOT NULL | The @mention text |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Indexes:** `idx_comment_mentions_comment_id`, `idx_comment_mentions_target(mentioned_type, mentioned_id)`
**Unique constraint:** `(comment_id, mentioned_type, mentioned_id, mention_text)`

#### `mission_templates`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Template identifier (UUID) |
| `habitat_id` | TEXT | FK → habitats(id) ON DELETE CASCADE, nullable | Habitat-specific or NULL for global |
| `name` | TEXT | NOT NULL | Template display name |
| `title_pattern` | TEXT | NOT NULL DEFAULT '' | Mission title pattern |
| `description_pattern` | TEXT | NOT NULL DEFAULT '' | Markdown template for description |
| `priority` | TEXT | DEFAULT 'medium' (one of 'low','medium','high','critical') | Default priority |
| `labels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of label strings |
| `required_domain` | TEXT | DEFAULT NULL | Default required domain |
| `required_capabilities` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of capability strings |
| `is_default` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Default template shown first |
| `usage_count` | INTEGER | NOT NULL DEFAULT 0 | Times template was used |
| `tasks_template` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of child task definitions auto-created when template is applied. Each entry may include a `key` (stable cross-ref for gate source/target), `failureHandlerOverride` (per-task recovery handler or null to disable), and `initialStatus` (v0.20 extensions). |
| `workflow_template` | TEXT | JSON, nullable | Optional workflow definition (gates, join specs, failure handler, variables). When present, `applyTemplate` instantiates mission + tasks + workflow + gates in one transaction (v0.20). |
| `created_by` | TEXT | NOT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Indexes:** `idx_templates_habitat`, `idx_templates_default`

#### `saved_filters`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Filter identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat |
| `user_id` | TEXT | NOT NULL | User who saved this filter |
| `name` | TEXT | NOT NULL | Filter display name |
| `filter_config` | TEXT | NOT NULL (JSON) | Serialized filter criteria |
| `is_builtin` | INTEGER | DEFAULT 0 (boolean) | System-provided filter |
| `created_at` | TEXT | DEFAULT (datetime('now')) | Creation timestamp |

#### `task_attachments`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Attachment identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Parent task |
| `filename` | TEXT | NOT NULL | Stored filename |
| `original_name` | TEXT | NOT NULL | Original upload filename |
| `mime_type` | TEXT | NOT NULL | MIME type |
| `size_bytes` | INTEGER | NOT NULL | File size |
| `uploaded_by` | TEXT | DEFAULT NULL | User or agent who uploaded |
| `created_at` | TEXT | DEFAULT (datetime('now')) | Creation timestamp |

**Index:** `idx_attachments_task_id`

#### `notification_preferences`

For legacy email, a row with a Habitat ID is a complete override. A user with no row for that Habitat follows their global preferences. Restoring inheritance deletes that user's Habitat row. Rows created before inheritance was introduced keep their stored values.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Preference identifier (UUID) |
| `user_id` | TEXT | NOT NULL | User |
| `habitat_id` | TEXT | FK → habitats(id) ON DELETE CASCADE | Habitat (NULL = global) |
| `task_assigned` | INTEGER | NOT NULL DEFAULT 1 | Notify on task assignment |
| `task_submitted` | INTEGER | NOT NULL DEFAULT 1 | Notify on task submission |
| `task_approved` | INTEGER | NOT NULL DEFAULT 0 | Notify on approval |
| `task_rejected` | INTEGER | NOT NULL DEFAULT 1 | Notify on rejection |
| `task_overdue` | INTEGER | NOT NULL DEFAULT 1 | Notify on overdue |
| `task_mentioned` | INTEGER | NOT NULL DEFAULT 1 | Notify on mention |
| `task_watching` | INTEGER | NOT NULL DEFAULT 1 | Notify on watching updates |
| `task_review_assigned` | INTEGER | NOT NULL DEFAULT 1 | Notify on review assignment |
| `task_priority_changed` | INTEGER | NOT NULL DEFAULT 1 | Notify on priority change |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Unique constraint:** `(user_id, habitat_id)`
**Index:** `idx_notif_prefs_user_habitat`

#### `chat_integrations`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Integration identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Subscribed habitat |
| `provider` | TEXT | NOT NULL | Chat provider (Drizzle enum + application validation, no SQL CHECK) |
| `webhook_url` | TEXT | NOT NULL | Webhook URL |
| `channel_id` | TEXT | DEFAULT NULL | Provider channel ID |
| `provider_workspace_id` | TEXT | DEFAULT NULL | Trusted workspace anchor (Slack `team_id` / Discord `guild_id`); `NULL` rows are push-only and never resolve review decisions (migration 0081) |
| `bot_token` | TEXT | DEFAULT NULL | Bot authentication token |
| `enabled` | INTEGER | NOT NULL DEFAULT 1 | Active or paused |
| `events` | TEXT | NOT NULL DEFAULT '[]' (JSON) | Event types to send |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_chat_integrations_habitat`, `idx_chat_integrations_provider`, `idx_chat_integrations_enabled`

#### `chat_speaker_mappings` (migration 0081)

Explicit attribution of one provider speaker (workspace-scoped) to a local user for chat review decisions. The habitat is derived from the integration row at write time; deleting the integration cascades its mappings, and deleting a mapped user is **RESTRICTED** on the production driver (attribution never silently orphans — an operator removes the mappings first).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Mapping identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Derived from the integration row (never the request) |
| `integration_id` | TEXT | NOT NULL FK → chat_integrations(id) ON DELETE CASCADE | Owning chat integration |
| `provider` | TEXT | NOT NULL | Chat provider (Drizzle enum + application validation, no SQL CHECK) |
| `provider_workspace_id` | TEXT | NOT NULL | Slack team id / Discord guild id |
| `provider_speaker_id` | TEXT | NOT NULL | Workspace-scoped provider user id |
| `local_user_id` | TEXT | NOT NULL FK → users(id) ON DELETE RESTRICT | The real local human the speaker maps to |
| `created_by` | TEXT | NOT NULL | Admin who created the mapping |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Indexes:** `idx_chat_speaker_mappings_identity` UNIQUE (integration_id, provider_workspace_id, provider_speaker_id), `idx_chat_speaker_mappings_habitat`, `idx_chat_speaker_mappings_integration`

#### `webhook_subscriptions`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Subscription identifier (UUID) |
| `habitat_id` | TEXT | FK → habitats(id) ON DELETE CASCADE | Subscribed habitat |
| `name` | TEXT | NOT NULL | Display name |
| `url` | TEXT | NOT NULL | Webhook target URL |
| `secret` | TEXT | DEFAULT NULL | Plain webhook secret (shown once at creation) |
| `events` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of event types |
| `headers` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Custom HTTP headers JSON |
| `format` | TEXT | NOT NULL | Payload format (Drizzle enum + application validation, no SQL CHECK) |
| `enabled` | INTEGER | NOT NULL DEFAULT 1 | Active or paused |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_webhook_subscriptions_habitat`, `idx_webhook_subscriptions_enabled`

#### `webhook_deliveries`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Delivery identifier (UUID) |
| `subscription_id` | TEXT | NOT NULL FK → webhook_subscriptions(id) ON DELETE CASCADE | Related subscription |
| `event_type` | TEXT | NOT NULL | Event that triggered delivery |
| `payload` | TEXT | NOT NULL | JSON payload sent |
| `status` | TEXT | NOT NULL | Delivery status (Drizzle enum + application validation, no SQL CHECK) |
| `status_code` | INTEGER | DEFAULT NULL | HTTP response status code |
| `response_body` | TEXT | DEFAULT NULL | Truncated response body |
| `attempts` | INTEGER | NOT NULL DEFAULT 0 | Send reservations consumed (max 3, spent at claim/insert time — not at outcome time). Legacy rows preserve their pre-migration outcome-time accounting |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | First attempt timestamp |
| `last_attempt_at` | TEXT | DEFAULT NULL | Last attempt timestamp |
| `next_retry_at` | TEXT | DEFAULT NULL | Next retry scheduled time |
| `lease_owner` | TEXT | DEFAULT NULL | Retry-lease owner (exclusive while unexpired; single control plane) |
| `lease_fence` | TEXT | DEFAULT NULL | Unique per-claim/insert fence; fences completion writes |
| `lease_expires_at` | TEXT | DEFAULT NULL | Lease expiry; expired leases are re-claimable |

**Indexes:** `idx_webhook_deliveries_subscription`, `idx_webhook_deliveries_status`, `idx_webhook_deliveries_retry`

#### `agent_messages`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Message identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Related habitat |
| `from_agent_id` | TEXT | NOT NULL FK → agents(id) ON DELETE CASCADE | Sending agent |
| `to_agent_id` | TEXT | NOT NULL FK → agents(id) ON DELETE CASCADE | Receiving agent |
| `task_id` | TEXT | FK → tasks(id) ON DELETE CASCADE | Related task (optional) |
| `subject` | TEXT | NOT NULL | Message subject |
| `body` | TEXT | NOT NULL | Message body |
| `message_type` | TEXT | NOT NULL DEFAULT 'info' | Message type (Drizzle enum + application validation, no SQL CHECK) |
| `priority` | TEXT | NOT NULL DEFAULT 'normal' | Priority (Drizzle enum + application validation, no SQL CHECK) |
| `read_at` | TEXT | DEFAULT NULL | When message was read |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Indexes:** `idx_agent_messages_to_agent`, `idx_agent_messages_from_agent`, `idx_agent_messages_habitat`, `idx_agent_messages_task`, `idx_agent_messages_read`

#### `pulses`

Structured signals for agent-to-agent and human-to-agent communication. Supports both mission-scoped and habitat-scoped (habitat-level) signals via the `scope` column. When `scope` is `"habitat"`, `mission_id` is NULL.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Pulse identifier (UUID) |
| `mission_id` | TEXT | FK → missions(id) ON DELETE CASCADE | Mission scope (NULL when scope is `"habitat"`) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat |
| `scope` | TEXT | NOT NULL DEFAULT 'mission' | Signal scope (Drizzle enum + application validation, no SQL CHECK) |
| `from_type` | TEXT | NOT NULL | Author type (Drizzle enum + application validation, no SQL CHECK) |
| `from_id` | TEXT | NOT NULL | Author identifier (the id of the `from_type` actor, or `'system'`) |
| `to_type` | TEXT | | Target type (NULL = broadcast) (Drizzle enum + application validation, no SQL CHECK) |
| `to_id` | TEXT | | Target identifier (NULL = broadcast) |
| `signal_type` | TEXT | NOT NULL | finding, blocker, offer, warning, question, answer, directive, context, handoff, experience (v0.20), detected (v0.22); Drizzle enum + application validation, no SQL CHECK |
| `subject` | TEXT | NOT NULL | Brief signal subject |
| `body` | TEXT | NOT NULL DEFAULT '' | Full signal body |
| `task_id` | TEXT | FK → tasks(id) ON DELETE SET NULL | Related task |
| `reply_to_id` | TEXT | | Parent pulse for threaded replies (self-ref, no FK) |
| `linked_task_id` | TEXT | FK → tasks(id) ON DELETE SET NULL | Auto-created blocker clearance task |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' | Freeform JSON metadata |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `pinned` | INTEGER | NOT NULL DEFAULT 0 | Pinned signals |
| `is_auto` | INTEGER | NOT NULL DEFAULT 0 | System-generated (1) vs intentional (0) |

**Indexes:** `idx_pulses_mission`, `idx_pulses_habitat`, `idx_pulses_scope`, `idx_pulses_habitat_scope(habitat_id, scope)`, `idx_pulses_signal_type`, `idx_pulses_from`, `idx_pulses_to`, `idx_pulses_task`, `idx_pulses_created`, `idx_pulses_reply_to`, `idx_pulses_thread(reply_to_id, created_at)`

**Deep Linking:**

```
Pulse ──mission_id──→ Feature (Mission) [nullable in V2]
      ──habitat_id────→ Habitat
      ──task_id─────→ Task (source)
      ──linked_task_id → Task (blocker clearance)
      ──reply_to_id───→ Pulse (thread parent)
```

#### `pulse_cursors`

Lightweight read-tracking: one row per reader per scope (mission or habitat) storing the last-checked timestamp. Uses `scope_key` (mission UUID or habitat UUID) with a `scope` column instead of a direct `mission_id` FK.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `scope_key` | TEXT | NOT NULL | Mission UUID or habitat UUID |
| `scope` | TEXT | NOT NULL DEFAULT 'mission' | Scope type (Drizzle enum + application validation, no SQL CHECK) |
| `reader_type` | TEXT | NOT NULL | Reader type (Drizzle enum + application validation, no SQL CHECK) |
| `reader_id` | TEXT | NOT NULL | Reader identifier |
| `last_checked_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last check timestamp |

**Primary Key:** `(scope_key, reader_type, reader_id)`

#### `project_insights`

Institutional memory for a habitat. Insights are promoted from high-value pulse signals or created manually. Persist across missions and are surfaced in mission context via tag-based relevance matching.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Insight identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat |
| `source_pulse_id` | TEXT | FK → pulses(id) ON DELETE SET NULL | Originating pulse signal (if promoted) |
| `source_mission` | TEXT | DEFAULT NULL | Mission the source pulse belonged to (plain reference) |
| `signal_type` | TEXT | NOT NULL | Signal type carried from the source pulse |
| `subject` | TEXT | NOT NULL | Insight subject |
| `body` | TEXT | NOT NULL DEFAULT '' | Full insight body |
| `relevance_tags` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of tag strings for relevance matching |
| `promoted_by` | TEXT | NOT NULL | Actor who promoted/created the insight |
| `promoted_at` | TEXT | NOT NULL | Promotion timestamp (newest-instant listing order key; equal instants tie-break on `id` descending) |
| `is_active` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Active flag — retired insights are kept with `0` and excluded from reads |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

Plain and tag-filtered reads share one total order: normalized-instant `promoted_at` descending, then `id` descending for equal instants.

**Indexes:** `idx_insights_habitat`, `idx_insights_active`, `idx_insights_type`

#### `pulse_reactions`

Toggle-based reactions on pulse signals. Three fixed reaction types. Reactions are toggled — posting the same reaction again removes it.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Reaction identifier (UUID) |
| `pulse_id` | TEXT | NOT NULL FK → pulses(id) ON DELETE CASCADE | Target signal |
| `reactor_type` | TEXT | NOT NULL | Reactor type (Drizzle enum + application validation, no SQL CHECK) |
| `reactor_id` | TEXT | NOT NULL | Reactor identifier |
| `reaction` | TEXT | NOT NULL | Reaction type (Drizzle enum + application validation, no SQL CHECK) |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Unique constraint:** `(pulse_id, reactor_type, reactor_id, reaction)`
**Index:** `idx_reactions_pulse`

#### `organizations`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Organization identifier (UUID) |
| `name` | TEXT | NOT NULL | Organization name |
| `slug` | TEXT | NOT NULL UNIQUE | URL-safe identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

#### `teams`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Team identifier (UUID) |
| `organization_id` | TEXT | NOT NULL FK → organizations(id) ON DELETE CASCADE | Parent organization |
| `name` | TEXT | NOT NULL | Team name |
| `slug` | TEXT | NOT NULL UNIQUE | URL-safe identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Index:** `idx_teams_organization_id`

#### `team_members`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Membership identifier (UUID) |
| `team_id` | TEXT | NOT NULL FK → teams(id) ON DELETE CASCADE | Team |
| `user_id` | TEXT | NOT NULL FK → users(id) ON DELETE CASCADE | User |
| `role` | TEXT | NOT NULL DEFAULT 'member'; CHECK (`role IN ('owner','admin','member')`) | Member role (migration 0090) |
| `joined_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Join timestamp |

**Constraints:** `UNIQUE (team_id, user_id)` (`idx_team_members_unique`)
**Indexes:** `idx_team_members_team_id`, `idx_team_members_user_id`

#### `pull_requests`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | PR identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Linked task |
| `provider` | TEXT | NOT NULL | Repository provider (Drizzle enum + application validation, no SQL CHECK) |
| `repo` | TEXT | NOT NULL | Repository full name |
| `pr_number` | INTEGER | NOT NULL | Pull request number |
| `pr_title` | TEXT | DEFAULT NULL | PR title |
| `pr_url` | TEXT | NOT NULL | PR URL |
| `branch_name` | TEXT | DEFAULT NULL | Branch name |
| `state` | TEXT | DEFAULT 'open' | PR state |
| `review_status` | TEXT | DEFAULT 'pending' | Review status |
| `branch_id` | TEXT | FK → code_branches(id) ON DELETE SET NULL | Linked code evidence branch |
| `repository_id` | TEXT | FK → habitat_code_repositories(id) ON DELETE SET NULL | Linked code repository |
| `verification_state` | TEXT | DEFAULT NULL | Verification state (Drizzle enum + application validation, no SQL CHECK) |
| `metadata` | TEXT | JSON, nullable | Additional PR metadata |
| `created_at` | TEXT | DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_pull_requests_task_id(task_id)`, `idx_pull_requests_repository_id(repository_id)`, `idx_pull_requests_branch_id(branch_id)`

Webhook lookups scope provider, repository slug, and PR or MR number through the linked task's mission to its habitat. The same provider, repository slug, and number can appear in several habitats. Merge approval requires a single matching row in the resolved habitat.

#### `pipeline_events`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Event identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Linked task |
| `provider` | TEXT | NOT NULL | CI/CD provider (Drizzle enum + application validation, no SQL CHECK) |
| `repo` | TEXT | NOT NULL | Repository full name |
| `run_id` | TEXT | NOT NULL | Pipeline run ID |
| `status` | TEXT | NOT NULL | Run status (Drizzle enum + application validation, no SQL CHECK) |
| `branch` | TEXT | NOT NULL | Branch name |
| `commit_sha` | TEXT | DEFAULT NULL | Commit SHA |
| `repository_id` | TEXT | FK → habitat_code_repositories(id) ON DELETE SET NULL | Linked code repository |
| `commit_id` | TEXT | FK → code_commits(id) ON DELETE SET NULL | Linked code evidence commit |
| `branch_evidence_id` | TEXT | FK → code_branches(id) ON DELETE SET NULL | Linked code evidence branch |
| `verification_state` | TEXT | DEFAULT NULL | Verification state (Drizzle enum + application validation, no SQL CHECK) |
| `metadata` | TEXT | JSON, nullable | Additional pipeline metadata |
| `created_at` | TEXT | DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_pipeline_events_task_id(task_id)`, `idx_pipeline_events_repository_id(repository_id)`, `idx_pipeline_events_commit_id(commit_id)`

#### `cumulative_flow_snapshots`

Daily cumulative-flow snapshot rows for chart reads. Stored snapshots are authoritative; services may project the current day from live state when no snapshot exists and mark older missing history as partial.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Snapshot identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat being measured |
| `snapshot_date` | TEXT | NOT NULL | Snapshot date (`YYYY-MM-DD`) |
| `counts_by_column` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Mission/task counts keyed by column id/name |
| `counts_by_status` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Counts keyed by lifecycle status |
| `source` | TEXT | NOT NULL DEFAULT 'generated' | Snapshot origin (Drizzle enum + application validation, no SQL CHECK) |
| `completeness` | TEXT | NOT NULL DEFAULT 'complete' | Whether the point is complete or caveated (Drizzle enum + application validation, no SQL CHECK) |
| `warnings` | TEXT | NOT NULL DEFAULT '[]' (JSON) | Warning objects with code, message, and severity |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Unique index:** `idx_cumulative_flow_snapshot_unique(habitat_id, snapshot_date)`

#### `task_time_records`

Heartbeat-based time tracking records. Each record captures a work interval for a task.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Parent task |
| `agent_id` | TEXT | FK → agents(id) ON DELETE SET NULL | Agent that recorded the work |
| `minutes_spent` | INTEGER | NOT NULL | Minutes of work recorded |
| `recorded_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | When the record was created |
| `status_during_work` | TEXT | NOT NULL | Task status during the work interval |

**Indexes:** `idx_time_records_task(task_id)`, `idx_time_records_agent(agent_id)`

#### `effort_entries`

Explicit effort logging entries for tasks. Unlike heartbeat-inferred `task_time_records`, these capture deliberate time reports from humans and agents. Supports corrections via delta entries that reference the original entry (`corrects_entry_id`). Entries are append-only — never edited or deleted.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Entry identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Parent task |
| `actor_type` | TEXT | NOT NULL | Actor type: `human`, `agent`, `system`, `remote_human`, `remote_orcy`, or `remote_pod` |
| `actor_id` | TEXT | DEFAULT NULL | UUID of the actor |
| `minutes` | INTEGER | NOT NULL | Minutes logged (positive for reports, can be negative for corrections) |
| `source` | TEXT | NOT NULL | Entry source: `human_manual`, `agent_reported`, or `correction_adjustment` |
| `note` | TEXT | DEFAULT NULL | Free-text description of the work |
| `started_at` | TEXT | DEFAULT NULL | ISO 8601 datetime when work started |
| `ended_at` | TEXT | DEFAULT NULL | ISO 8601 datetime when work ended |
| `recorded_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | When the entry was created |
| `corrects_entry_id` | TEXT | DEFAULT NULL | If this is a correction, the entry UUID it corrects |
| `correction_reason` | TEXT | DEFAULT NULL | Machine-readable or free-text correction reason |
| `metadata` | TEXT | DEFAULT NULL | Additional JSON metadata |

**Indexes:** `idx_effort_entries_task(task_id)`, `idx_effort_entries_actor(actor_type, actor_id)`, `idx_effort_entries_source(source)`, `idx_effort_entries_corrects(corrects_entry_id)`

#### `quality_checklist_templates`

Reusable quality gate template definitions. Templates define categories of checklists (e.g., code review, security).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Template identifier (UUID) |
| `name` | TEXT | NOT NULL | Template name |
| `description` | TEXT | NOT NULL DEFAULT '' | Template description |
| `category` | TEXT | NOT NULL | Category grouping (e.g., `code_quality`, `security`) |
| `is_required` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Whether this checklist is required for approval |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Index:** `idx_quality_templates_category(category)`

#### `quality_checklist_items`

Individual items within a quality checklist template.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Item identifier (UUID) |
| `template_id` | TEXT | NOT NULL FK → quality_checklist_templates(id) ON DELETE CASCADE | Parent template |
| `title` | TEXT | NOT NULL | Item title |
| `description` | TEXT | NOT NULL DEFAULT '' | Item description |
| `required` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Whether this item must be completed |
| `order_index` | INTEGER | NOT NULL | Sort order within template |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Index:** `idx_quality_items_template(template_id)`

#### `task_quality_checklists`

Per-task checklist instances created from templates.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Checklist instance identifier (UUID) |
| `task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | Parent task |
| `template_id` | TEXT | FK → quality_checklist_templates(id) ON DELETE SET NULL | Source template |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Checklist status |
| `completed_at` | TEXT | DEFAULT NULL | When all items were completed |
| `completed_by` | TEXT | DEFAULT NULL | Who completed the final item |
| `notes` | TEXT | NOT NULL DEFAULT '' | Free-text notes |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Index:** `idx_task_quality_checklists_task(task_id)`

#### `task_quality_checklist_items`

Per-task completion status of individual checklist items.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Item instance identifier (UUID) |
| `checklist_id` | TEXT | NOT NULL FK → task_quality_checklists(id) ON DELETE CASCADE | Parent checklist |
| `item_id` | TEXT | NOT NULL FK → quality_checklist_items(id) ON DELETE CASCADE | Template item reference |
| `is_completed` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Whether the item is completed |
| `completed_by` | TEXT | DEFAULT NULL | Who completed the item |
| `completed_at` | TEXT | DEFAULT NULL | When the item was completed |
| `evidence_url` | TEXT | DEFAULT NULL | Link to evidence (CI run, PR, etc.) |
| `notes` | TEXT | NOT NULL DEFAULT '' | Free-text notes |

**Index:** `idx_task_quality_items_checklist(checklist_id)`

#### `scheduled_tasks`

Recurring scheduled creation of missions and tasks from templates. Supports cron expressions, fixed intervals, and one-time schedules.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Scheduled task identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `template_id` | TEXT | FK → mission_templates(id) ON DELETE SET NULL | Mission template reference (nullable) |
| `name` | TEXT | NOT NULL | Schedule display name |
| `description` | TEXT | NOT NULL DEFAULT '' | Schedule description |
| `schedule_type` | TEXT | NOT NULL | Schedule type (Drizzle enum + application validation, no SQL CHECK) |
| `cron_expression` | TEXT | DEFAULT NULL | Cron expression (when schedule_type is `cron`) |
| `interval_minutes` | INTEGER | DEFAULT NULL | Interval in minutes (when schedule_type is `interval`) |
| `scheduled_at` | TEXT | DEFAULT NULL | One-time run time (when schedule_type is `once`) |
| `timezone` | TEXT | NOT NULL DEFAULT 'UTC' | Timezone for schedule evaluation |
| `mission_title` | TEXT | NOT NULL | Title for created missions |
| `mission_description` | TEXT | NOT NULL DEFAULT '' | Description for created missions |
| `mission_priority` | TEXT | NOT NULL DEFAULT 'medium' | Priority for created missions (Drizzle type + application validation, no SQL CHECK) |
| `mission_labels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of label strings |
| `mission_domain` | TEXT | DEFAULT NULL | Domain for created missions |
| `handler_key` | TEXT | DEFAULT NULL | Handler key for custom schedule handlers |
| `tasks_template` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of child task definitions |
| `enabled` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Whether schedule is active |
| `last_run_at` | TEXT | DEFAULT NULL | Last execution timestamp |
| `next_run_at` | TEXT | NOT NULL | Next scheduled execution |
| `run_count` | INTEGER | NOT NULL DEFAULT 0 | Total executions |
| `last_created_mission_id` | TEXT | DEFAULT NULL | UUID of last created mission |
| `created_by` | TEXT | NOT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_scheduled_tasks_habitat(habitat_id)`, `idx_scheduled_tasks_next(next_run_at)`, `idx_scheduled_tasks_enabled(enabled)`

Occurrence snapshot JSON (`scheduled_occurrences.schedule_revision`) retains the reservation-time row and expected post-reservation operational values. Manual creation adds typed `_manualTrigger: { actorId: string, requestedAt: string, scheduledFor: string }`: the actual authenticated human, UTC request timestamp, and exact consumed due coordinate. This is immutable creation provenance, not a replacement for scheduler/system publication attribution. Replay does not restamp it; initial reserved recovery, publication, expired-lease recovery, and separate repair preserve it. Reserved recovery selects rows with no lease owner or a strictly expired lease, then uses the existing atomic reserved-to-publishing lease claim before publication. It does not create another occurrence, coordination attempt, or schedule advance. Repair may append `result.retryHistory` while the original row remains `rejected`. The unique `(scheduledTaskId, scheduledFor)` occurrence pair remains the durable replay identity.

#### `scheduled_occurrence_history`

SQLite-maintained evidence for whole-history one-time entitlement, introduced by migration `0084`. This table has no schedule foreign key, matching retained occurrence audit history; orphan schedule IDs are included in backfill and survive schedule/Habitat deletion. Empty schedules may have no summary row.

| Column | Storage | Meaning |
| --- | --- | --- |
| `scheduled_task_id` | TEXT PRIMARY KEY NOT NULL | Retained schedule identity |
| `total_count` | INTEGER NOT NULL DEFAULT 0 | All occurrence rows, in every state |
| `duplicate_ordinal_rows` | INTEGER NOT NULL DEFAULT 0 | `count(*) - count(DISTINCT ordinal)` |
| `once_count` | INTEGER NOT NULL DEFAULT 0 | Snapshots whose guarded JSON `scheduleType` is exactly `once` |
| `unknown_count` | INTEGER NOT NULL DEFAULT 0 | Malformed/null snapshots or unrecognized/missing snapshot schedule types |
| `trusted` | INTEGER NOT NULL DEFAULT 1 | Boolean trust bit; zero is sticky and prevents admission from these counters |

CHECK constraints require nonnegative counters and `trusted IN (0, 1)`. The nonunique `idx_scheduled_occurrences_schedule_ordinal(scheduled_task_id, ordinal)` supports endpoint and duplicate-existence seeks without rejecting duplicate legacy ordinals. The existing schedule/due uniqueness remains unchanged.

The migration backfills the original guarded JSON/count/distinct semantics across all retained occurrences without rewriting them. AFTER INSERT/DELETE/relevant UPDATE triggers maintain trusted summaries transactionally; state/result/lease changes do not alter contributions. Duplicate changes use indexed existence checks. Missing summaries are initialized only when the new occurrence is demonstrably the sole history row; surviving partial evidence stays unknown. Counter maintenance never promotes an untrusted row.

BEFORE conflict triggers mark every affected OLD/NEW/victim schedule untrusted and create missing tombstones. This prevents stale counters from remaining trusted when raw REPLACE bypasses DELETE maintenance. Ordinary ABORT rolls the whole statement back, including trust changes. Unsupported IGNORE/UPSERT may conservatively invalidate trust. Direct summary edits and disabled/dropped triggers are unsupported corruption; no public trust-rebuild API is added.

For example, trusted once evidence remains consumed even when its occurrence was rejected or runCount differs. A trusted recurring history is unconsumed only when total count equals runCount, duplicates and unknowns are zero, and the original endpoint conditions hold. An untrusted summary is always unknown, even if its old once counter is positive. A missing summary row is unconsumed only for runCount zero with no history. If deferred startup has not installed the summary table itself, entitlement is unknown; this does not invoke a history-scan fallback. Reads use summary and ordinal-index seeks on the existing writer client; migration/backfill cost remains proportional to history.

#### `daemon_instances`

Tracks autonomous daemon runtimes, including both standalone CLI daemons and API in-process daemon engines.

`stop_intent` is a nullable token written before an in-process drain. For a UI registration made by the current API process, a Linux intent can include the issuing process's PID, process-start identity, boot and PID namespace. Other registrations and unsupported or unobservable environments produce ownerless intents; an existing owned intent can carry provenance into a start reservation. An authenticated heartbeat clears the token atomically; completion clears only its own token. A remaining token means the drain outcome is unknown, including after an API restart. Admin recovery accepts only a verifiably absent owner in the same boot, PID namespace and Unix user, and atomically rechecks the unchanged token and absence of active sessions before marking the row offline. Legacy ownerless intents remain Unknown. If an earlier staged migration blocks this column, daemon reads and heartbeats remain available but interactive in-process Stop refuses before draining. API shutdown still attempts a bounded best-effort drain and may leave stale heartbeat readback if intent could not be written.

#### `habitat_skills`

Living skill document for each habitat. Auto-generated from high-strength signals — one row per habitat. Content is a markdown document synthesizing promoted signals.

**Source:** `packages/api/src/db/schema/habitat-skill.ts`
**Migration:** `0015_habitat_skill.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Skill document identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL UNIQUE FK → habitats(id) ON DELETE CASCADE | Parent habitat (one skill per habitat) |
| `content` | TEXT | NOT NULL DEFAULT '' | Generated markdown skill document |
| `signal_count` | INTEGER | NOT NULL DEFAULT 0 | Number of signals used in last generation |
| `avg_strength` | REAL | NOT NULL DEFAULT 0 | Average signal strength of promoted signals |
| `last_generated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last document generation timestamp |
| `generation_count` | INTEGER | NOT NULL DEFAULT 1 | Number of times the document has been regenerated |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Index:** `idx_habitat_skills_habitat(habitat_id)`

#### `habitat_skill_signals`

Individual knowledge signals clustered by topic. Signals are ingested from pulse signals, task outcomes, and comments. Each signal is scored for strength and classified into a skill category. Repeat/merge identity is exact canonical normalized text (`canonical_identity` when known, or proven from retained text for legacy rows), never the compact `cluster_key` alone: distinct canonical texts that collide on the 32-bit hash in `cluster_key` are separate rows.

**Source:** `packages/api/src/db/schema/habitat-skill.ts`
**Migration:** `0015_habitat_skill.sql`, `0016_habitat_skill_unique.sql`, `0100_skill_signal_canonical_identity.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Signal identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `cluster_key` | TEXT | NOT NULL | Compact lookup/display key: first 80 normalized characters + `#` + 32-bit hash (`normalize` output, e.g., `jwt tokens use rs256 signing with jsonwebtoken v9#1n0zj8r`); NOT unique per habitat and NOT proof of identity |
| `canonical_identity` | TEXT | DEFAULT NULL | Full canonical normalized identity text (lowercased, punctuation stripped, whitespace collapsed, no 80-char truncation or hash) for new rows — including `""` for all-punctuation/whitespace input, which is NOT NULL so the unique index still dedups it; `NULL` on pre-`0100` legacy rows until a runtime-verified repeat binds it, and permanently `NULL` on legacy rows whose retained text cannot prove identity |
| `skill_category` | TEXT | NOT NULL | Category: `convention`, `pattern`, `pitfall`, `domain_knowledge`, `agent_insight`, `anti_patterns`, or `detected_patterns` |
| `source_signal_type` | TEXT | NOT NULL | Origin: `pulse`, `task_event`, `task_comment` |
| `source_type` | TEXT | NOT NULL DEFAULT 'pulse' | Signal type from pulse (finding, blocker, etc.) |
| `subject` | TEXT | NOT NULL | Brief subject line |
| `summary` | TEXT | DEFAULT NULL | Optional longer summary |
| `strength` | REAL | NOT NULL DEFAULT 0.1 | Composite score 0-1 (frequency + corroboration + cross-mission + outcome) |
| `frequency` | INTEGER | NOT NULL DEFAULT 1 | Number of times this cluster has been seen |
| `corroborating_agents` | INTEGER | NOT NULL DEFAULT 1 | Number of distinct agents confirming this signal |
| `cross_mission_count` | INTEGER | NOT NULL DEFAULT 0 | Number of distinct missions this signal spans |
| `successful_tasks` | INTEGER | NOT NULL DEFAULT 0 | Associated successful task completions |
| `failed_tasks` | INTEGER | NOT NULL DEFAULT 0 | Associated task failures |
| `last_seen_at` | TEXT | NOT NULL | Most recent observation |
| `first_seen_at` | TEXT | NOT NULL | First observation |
| `source_pulse_ids` | TEXT | DEFAULT NULL (JSON) | JSON array of source pulse UUIDs |
| `source_task_ids` | TEXT | DEFAULT NULL (JSON) | JSON array of source task UUIDs |
| `source_comment_ids` | TEXT | DEFAULT NULL (JSON) | JSON array of source comment UUIDs |
| `corroborating_agent_ids` | TEXT | DEFAULT NULL (JSON) | JSON array of agent UUIDs |
| `promoted_to_skill` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Whether this signal has been promoted into the skill document |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Unique index:** `idx_hskill_signals_habitat_canonical_unique(habitat_id, canonical_identity) WHERE canonical_identity IS NOT NULL` — at most one bound row per habitat per exact canonical identity (`NULL` legacy rows are exempt; `idx_hskill_signals_habitat_cluster_unique` was dropped in `0100`)
**Indexes:** `idx_hskill_signals_habitat(habitat_id)`, `idx_hskill_signals_cluster(cluster_key)`, `idx_hskill_signals_category(skill_category)`, `idx_hskill_signals_strength(strength)`, `idx_hskill_signals_promoted(promoted_to_skill)`, `idx_hskill_signals_habitat_cluster(habitat_id, cluster_key)` (non-unique; candidate lookup only), `idx_hskill_signals_habitat_cat_promoted(habitat_id, skill_category, promoted_to_skill)`

**Legacy compatibility:** `0100` does not backfill or rewrite any pre-existing row column (every pre-existing column is preserved byte-for-byte and `canonical_identity` starts `NULL`). Legacy rows with verifiable retained text (`subject` for pulse/task_event/comment ingestion rows, where `cluster_key` was derived from `subject`; `summary` for manual contribution rows, falling back to an untruncated non-`...` `subject` when `summary` is NULL or `""`) are reinforced only when that retained text's canonical form exactly equals the incoming canonical identity, and bind `canonical_identity` inside the same `BEGIN IMMEDIATE` transaction. Legacy rows without verifiable retained text (e.g. `summary IS NULL` and a 120-character `...`-truncated `subject` on a manual row) stay readable in listings and the skill document and are never reinforced or merged by `cluster_key` equality alone. Task success accounting matches canonical identity in the order title → `Rejection: <title>` → `Failure: <title>` and increments `successful_tasks` only on a canonical match.

| Column | Type | Description |
|--------|------|-------------|
| `id` | text PK | Daemon instance ID |
| `name` | text | Human-readable daemon name |
| `hostname` | text | Host where the daemon was registered |
| `token_hash` | text | SHA-256 hash of daemon token; plain token is shown once |
| `max_concurrent` | integer | Maximum concurrent spawned sessions |
| `daemon_version` | text | Daemon/runtime version (`in-process` for UI engine) |
| `last_heartbeat_at` | text nullable | Last daemon heartbeat timestamp |
| `status` | text | `online`, `offline`, or `draining` |
| `metadata` | json | Runtime metadata such as registered habitat IDs |
| `created_at`, `updated_at` | text | Timestamps |

#### `daemon_agents`

Maps daemon-owned agent records to detected AI CLI binaries.

| Column | Type | Description |
|--------|------|-------------|
| `id` | text PK | Mapping ID |
| `daemon_id` | text FK | Parent daemon instance |
| `agent_id` | text FK | Orcy agent identity created for this CLI |
| `cli_type` | text | `claude-code`, `codex`, `opencode`, `cursor`, or `gemini` |
| `cli_version` | text nullable | Detected CLI version |
| `cli_path` | text | Resolved binary path |
| `status` | text | `idle`, `working`, or `offline` |
| `last_seen_at`, `created_at`, `updated_at` | text | Timestamps |

#### `daemon_sessions`

Tracks spawned CLI sessions for claimed tasks.

| Column | Type | Description |
|--------|------|-------------|
| `id` | text PK | Session ID returned as `daemonSessionId` from claim-next |
| `daemon_id` | text FK | Owning daemon |
| `agent_id` | text FK | Daemon-owned agent executing the task |
| `task_id` | text FK | Claimed task |
| `habitat_id` | text FK | Habitat scope |
| `pid` | integer nullable | Local process ID when running on this host |
| `cli_session_id` | text nullable | Native CLI resume/session token if supported |
| `execution_token` | text nullable | Claim-epoch execution token; set to the claiming task's `execution_token` inside the same claim transaction (atomic session join; migration 0078) |
| `workdir` | text | Prepared worktree path, initially `pending` until spawn |
| `status` | text | `starting`, `running`, `completed`, `failed`, `released`, or `lost`. Status writes are **monotonic**: every status UPDATE is fenced with `status IN ('starting','running')`, so the first terminal write is the accepted one and no later write can flip or resurrect a terminal row (`starting→running` remains a normal in-fence transition; progress/pid/workdir writes never touch status) |
| `last_progress` | text nullable | Redacted progress/output summary |
| `started_at`, `ended_at`, `updated_at` | text | Timestamps |

#### `integration_connections`

Integration connections to external providers (GitHub, Jira, Linear). Each connection is scoped to one habitat. Token and secret values are stored locally — API responses use `toView()` to replace them with boolean presence indicators. Disabled connections are preserved (soft delete) to retain external issue link provenance.

**Source:** `packages/api/src/db/schema/integration.ts`
**Migration:** `0013_integrations.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Connection identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `provider` | TEXT | NOT NULL | Provider type (Drizzle enum + application validation, no SQL CHECK) |
| `name` | TEXT | NOT NULL | User-facing connection name |
| `auth_method` | TEXT | NOT NULL | Auth method: `oauth_device`, `oauth_code`, `oauth_pkce`, `gh_cli`, `pat`, or `api_key` |
| `access_token` | TEXT | DEFAULT NULL | Stored OAuth access token or PAT (not returned in API) |
| `refresh_token` | TEXT | DEFAULT NULL | OAuth refresh token (not returned in API) |
| `token_expires_at` | TEXT | DEFAULT NULL | OAuth token expiry timestamp |
| `external_account_id` | TEXT | DEFAULT NULL | Provider-side account/user ID |
| `external_account_name` | TEXT | DEFAULT NULL | Provider-side account/user login/name |
| `external_tenant_id` | TEXT | DEFAULT NULL | Jira cloud-id, Linear workspace, etc. |
| `external_tenant_name` | TEXT | DEFAULT NULL | Human-readable tenant name |
| `external_base_url` | TEXT | DEFAULT NULL | Provider API base URL (null = default) |
| `repository_owner` | TEXT | DEFAULT NULL | GitHub repository owner |
| `repository_name` | TEXT | DEFAULT NULL | GitHub repository name |
| `project_key` | TEXT | DEFAULT NULL | Jira project key |
| `team_id` | TEXT | DEFAULT NULL | Linear team identifier |
| `provider_config` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Provider-specific configuration |
| `enabled` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Whether connection is active |
| `pull_enabled` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Whether pull sync is enabled |
| `auto_import` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Auto-import new issues as missions |
| `webhook_secret` | TEXT | DEFAULT NULL | HMAC secret for webhook verification (not returned in API) |
| `webhook_external_id` | TEXT | DEFAULT NULL | Provider-side webhook ID for lifecycle management |
| `last_sync_at` | TEXT | DEFAULT NULL | Last successful sync timestamp |
| `last_sync_status` | TEXT | NOT NULL DEFAULT 'never' | Last sync result: 'never', 'running', 'success', 'partial', 'failed' |
| `last_sync_error` | TEXT | DEFAULT NULL | Last sync error message |
| `created_by` | TEXT | NOT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_integration_connections_provider(provider)`, `idx_integration_connections_habitat(habitat_id)`, `idx_integration_connections_enabled(enabled)`

**Deletion/retention:** Disabled via `enabled = 0` rather than hard-deleted. External issue links referencing the connection are preserved for mission provenance.

#### `external_issue_links`

Durable mapping between an external issue and an Orcy mission. This is the idempotency key — sync checks for existing links before creating missions. Tracks sync status and per-link warnings.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Link identifier (UUID) |
| `connection_id` | TEXT | NOT NULL FK → integration_connections(id) ON DELETE CASCADE | Parent connection |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `mission_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | Linked Orcy mission |
| `provider` | TEXT | NOT NULL | Provider type |
| `external_id` | TEXT | NOT NULL | Stable provider ID |
| `external_key` | TEXT | NOT NULL | Human-readable issue key (e.g. 'owner/repo#42') |
| `external_url` | TEXT | NOT NULL | Browser URL to external issue |
| `external_status` | TEXT | NOT NULL | Normalized status: 'open' or 'closed' |
| `external_updated_at` | TEXT | DEFAULT NULL | Provider-side last update timestamp |
| `provider_labels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array of last-known provider labels |
| `last_synced_at` | TEXT | DEFAULT NULL | Link sync timestamp; an unchanged guarded-warning replay leaves it intact |
| `sync_status` | TEXT | NOT NULL DEFAULT 'synced' | Link health: 'synced', 'warning', 'failed' |
| `sync_warning` | TEXT | DEFAULT NULL | Sync warning message (e.g. external closed while tasks active) |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Unique indexes:** `idx_external_issue_links_connection_external(connection_id, external_id)` — guarantees one link per connection/external-issue pair; `idx_external_issue_links_provider_external(provider, external_id)`
**Additional indexes:** `idx_external_issue_links_connection(connection_id)`, `idx_external_issue_links_habitat(habitat_id)`, `idx_external_issue_links_mission(mission_id)`

#### `external_intake_candidates`

Reviewable source items that may become missions after human/orcy clarification. Used primarily for Jira/Linear where ticket semantics are too variable for automatic mission creation. GitHub can use direct import as a setup-controlled fast path.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Candidate identifier (UUID) |
| `connection_id` | TEXT | NOT NULL FK → integration_connections(id) ON DELETE CASCADE | Parent connection |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `provider` | TEXT | NOT NULL | Provider type |
| `external_id` | TEXT | NOT NULL | Stable provider ID |
| `external_key` | TEXT | NOT NULL | Human-readable issue key |
| `external_url` | TEXT | NOT NULL | Browser URL |
| `source_kind` | TEXT | DEFAULT NULL | Provider-specific type (issue type, etc.) |
| `source_status` | TEXT | DEFAULT NULL | Original external status |
| `source_priority` | TEXT | DEFAULT NULL | Original external priority |
| `source_assignees` | TEXT | NOT NULL DEFAULT '[]' (JSON) | Original assignees |
| `source_reporter` | TEXT | DEFAULT NULL | Original reporter/creator |
| `source_labels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | Original labels |
| `source_title` | TEXT | NOT NULL | Original issue title |
| `source_body` | TEXT | DEFAULT NULL | Original issue body/description |
| `normalized_summary` | TEXT | DEFAULT NULL | Human/orcy clarified summary |
| `recommended_mission_title` | TEXT | DEFAULT NULL | Suggested mission title |
| `recommended_mission_description` | TEXT | DEFAULT NULL | Suggested mission description |
| `review_status` | TEXT | NOT NULL DEFAULT 'new' | Review state: 'new', 'needs_clarification', 'ready', 'promoted', 'ignored' |
| `promoted_mission_id` | TEXT | DEFAULT NULL FK → missions(id) ON DELETE SET NULL | Mission created from this candidate |
| `raw_provider_payload` | TEXT | DEFAULT NULL (JSON) | Original provider payload for debugging/future refinement |
| `external_updated_at` | TEXT | DEFAULT NULL | Provider-side last update |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_external_intake_candidates_connection(connection_id)`, `idx_external_intake_candidates_habitat(habitat_id)`, `idx_external_intake_candidates_review_status(review_status)`, `idx_external_intake_candidates_connection_external(connection_id, external_id)` UNIQUE

#### `integration_sync_runs`

Record of each sync attempt. Used for user-facing status, debugging, and future retry behavior.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Sync run identifier (UUID) |
| `connection_id` | TEXT | NOT NULL FK → integration_connections(id) ON DELETE CASCADE | Parent connection |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `trigger` | TEXT | NOT NULL | What triggered the sync: 'manual', 'webhook', 'scheduled', 'oauth_complete' |
| `status` | TEXT | NOT NULL DEFAULT 'running' | Run status: 'running', 'success', 'partial', 'failed' |
| `started_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Run start timestamp |
| `finished_at` | TEXT | DEFAULT NULL | Run completion timestamp |
| `created_count` | INTEGER | NOT NULL DEFAULT 0 | Missions created |
| `updated_count` | INTEGER | NOT NULL DEFAULT 0 | Missions updated |
| `skipped_count` | INTEGER | NOT NULL DEFAULT 0 | Issues skipped (already synced, etc.) |
| `failed_count` | INTEGER | NOT NULL DEFAULT 0 | Issues that failed to sync |
| `error` | TEXT | DEFAULT NULL | Error summary if status is 'failed'; for a pull that stopped at the page cap, the note saying so |

**Indexes:** `idx_integration_sync_runs_connection(connection_id)`, `idx_integration_sync_runs_habitat(habitat_id)`, `idx_integration_sync_runs_started(started_at)`

#### `habitat_code_repositories`

One row per habitat establishing canonical repository identity. Provides the anchor point for all code evidence within a habitat.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Repository record identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL UNIQUE FK → habitats(id) ON DELETE CASCADE | Parent habitat (1:1) |
| `provider` | TEXT | NOT NULL | Git provider (no SQL CHECK) |
| `provider_base_url` | TEXT | DEFAULT NULL | Provider API base URL (null = default) |
| `external_id` | TEXT | DEFAULT NULL | Provider-side repository identifier |
| `repo_slug` | TEXT | DEFAULT NULL | Canonical repository identifier (e.g., `owner/repo`); null on request-local unverified records |
| `display_name` | TEXT | DEFAULT NULL | Human-readable repository name |
| `local_path` | TEXT | DEFAULT NULL | Local clone path |
| `verification_state` | TEXT | NOT NULL DEFAULT 'unverified' | Whether the repository connection has been verified (Drizzle enum + application validation, no SQL CHECK) |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_habitat_code_repo_habitat(habitat_id)` UNIQUE, `idx_habitat_code_repo_provider_slug(provider, repo_slug)`

**Evidence storage-selection semantics (local Task/Mission reports):** the reporting repository domain is the ORIGIN target's habitat configuration, never a trailer destination's. Cardinality is load-bearing: zero configured rows means the report creates fresh request-local unverified null records (one per exact branch name/commit SHA per request — no global name/SHA reuse, and null or formerly-bound rows are never selected); exactly one row selects that configuration domain; two or more rows (possible on legacy/dirty installations predating the consolidated UNIQUE index — historical migration 0018 created an ordinary index under the same name) refuse `409 EVIDENCE_REPOSITORY_AMBIGUOUS` before any write. Inside a configured domain, duplicate same-key branch/commit rows or a sole incompatible-provider row refuse `409 EVIDENCE_RECORD_AMBIGUOUS` — the branch/commit `(repository_id, name|sha)` indexes are NONUNIQUE by design, so this is a read-time refusal, not a constraint; the write bundle's selected interval is fenced transactionally, but later out-of-scope writers can still create the duplicates the next report then refuses. A selected existing record attaches **without refreshing** any stored metadata, verification state, or `updated_at` (repository-id deletion SET NULLs dependent rows, erasing the originally-bound vs local-null distinction — a nulled row is treated as formerly-bound and is never reused as fresh). A novel commit record is created once from its main report source (unverified even in a verified repository) while a commit-trailer link may be verified; record and link verification may differ and are never reconciled on attach. No schema change is involved in any of these semantics.

#### `code_branches`

Branch evidence records. Each branch is scoped to a repository and optionally linked to the task that created it.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Branch identifier (UUID) |
| `repository_id` | TEXT | FK → habitat_code_repositories(id) ON DELETE SET NULL | Parent repository |
| `provider` | TEXT | NOT NULL | Git provider |
| `repo_slug` | TEXT | DEFAULT NULL | Canonical repository identifier |
| `name` | TEXT | NOT NULL | Branch name |
| `base_branch` | TEXT | DEFAULT NULL | Target/base branch name |
| `head_sha` | TEXT | DEFAULT NULL | Current HEAD commit SHA |
| `url` | TEXT | DEFAULT NULL | Provider branch URL |
| `created_from_task_id` | TEXT | FK → tasks(id) ON DELETE SET NULL | Task that triggered branch creation |
| `verification_state` | TEXT | NOT NULL DEFAULT 'unverified' | Verification state (Drizzle enum + application validation, no SQL CHECK) |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_code_branches_repo_name(repository_id, name)`, `idx_code_branches_task(created_from_task_id)`

#### `code_commits`

Commit evidence records. Stores normalized commit metadata extracted from provider URLs or webhooks.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Commit record identifier (UUID) |
| `repository_id` | TEXT | FK → habitat_code_repositories(id) ON DELETE SET NULL | Parent repository |
| `provider` | TEXT | NOT NULL | Git provider |
| `repo_slug` | TEXT | DEFAULT NULL | Canonical repository identifier |
| `sha` | TEXT | NOT NULL | Full commit SHA |
| `branch_id` | TEXT | FK → code_branches(id) ON DELETE SET NULL | Branch the commit was observed on |
| `message` | TEXT | DEFAULT NULL | Commit message |
| `author_name` | TEXT | DEFAULT NULL | Commit author name |
| `author_email` | TEXT | DEFAULT NULL | Commit author email |
| `authored_at` | TEXT | DEFAULT NULL | Authoring timestamp |
| `url` | TEXT | DEFAULT NULL | Provider commit URL |
| `verification_state` | TEXT | NOT NULL DEFAULT 'unverified' | Commit signature verification state (Drizzle enum + application validation, no SQL CHECK) |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Additional commit metadata |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_code_commits_repo_sha(repository_id, sha)`, `idx_code_commits_sha(sha)`, `idx_code_commits_branch(branch_id)`

#### `code_changed_files`

Changed file snapshots per commit. Tracks file-level diff metadata.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | File change identifier (UUID) |
| `repository_id` | TEXT | FK → habitat_code_repositories(id) ON DELETE SET NULL | Parent repository |
| `commit_id` | TEXT | FK → code_commits(id) ON DELETE SET NULL | Parent commit |
| `pull_request_id` | TEXT | FK → pull_requests(id) ON DELETE SET NULL | Parent pull request (when captured from a PR) |
| `provider` | TEXT | NOT NULL | Git provider |
| `repo_slug` | TEXT | DEFAULT NULL | Canonical repository identifier |
| `path` | TEXT | NOT NULL | File path after change |
| `previous_path` | TEXT | DEFAULT NULL | Original path (for renames) |
| `change_type` | TEXT | NOT NULL | Type of change (Drizzle enum + application validation, no SQL CHECK) |
| `additions` | INTEGER | DEFAULT NULL | Lines added |
| `deletions` | INTEGER | DEFAULT NULL | Lines deleted |
| `source` | TEXT | NOT NULL | Capture source of the change record |
| `captured_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Capture timestamp |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Additional change metadata |

**Indexes:** `idx_code_changed_files_repo_path(repository_id, path)`, `idx_code_changed_files_commit(commit_id)`, `idx_code_changed_files_pr(pull_request_id)`

#### `code_reviews`

Review evidence records. Captures review status and reviewer metadata.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Review record identifier (UUID) |
| `pull_request_id` | TEXT | FK → pull_requests(id) ON DELETE SET NULL | Reviewed pull request |
| `repository_id` | TEXT | FK → habitat_code_repositories(id) ON DELETE SET NULL | Parent repository |
| `provider` | TEXT | NOT NULL | Git provider |
| `repo_slug` | TEXT | DEFAULT NULL | Canonical repository identifier |
| `review_url` | TEXT | DEFAULT NULL | Provider review URL |
| `review_status` | TEXT | NOT NULL | Review status (Drizzle enum + application validation, no SQL CHECK) |
| `reviewer_name` | TEXT | DEFAULT NULL | Reviewer display name |
| `reviewer_id` | TEXT | DEFAULT NULL | Provider-side reviewer identifier |
| `submitted_at` | TEXT | DEFAULT NULL | Review submission timestamp |
| `verification_state` | TEXT | NOT NULL DEFAULT 'unverified' | Verification state (Drizzle enum + application validation, no SQL CHECK) |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Additional review metadata |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_code_reviews_pr(pull_request_id)`, `idx_code_reviews_repo_status(repository_id, review_status)`

#### `code_evidence_links`

Core polymorphic link table connecting Orcy entities (tasks, missions) to code evidence records (branches, pull requests, commits, changed files, pipeline runs, reviews, external URLs). Corrections are same-envelope updates, not appended rows: a correction rewrites the *same* link's `status`, latest correction actor/time/reason and optional replacement pointer on that row, so the row count does not grow and no second link record is created. Links are never deleted by a correction. `target_type`/`target_id` are plain polymorphic columns with **no** FK to the target, so target identity is a `(target_type, target_id)` pair rather than an id string.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Link identifier (UUID) |
| `target_type` | TEXT | NOT NULL | Polymorphic target type (Drizzle enum + application validation, no SQL CHECK) |
| `target_id` | TEXT | NOT NULL | Target entity UUID |
| `evidence_type` | TEXT | NOT NULL | Evidence entity type (Drizzle enum + application validation, no SQL CHECK) |
| `evidence_id` | TEXT | DEFAULT NULL | Evidence entity UUID (NULL for `external_url` evidence) |
| `external_url` | TEXT | DEFAULT NULL | Raw external URL for `external_url` evidence |
| `normalized_external_url` | TEXT | DEFAULT NULL | Normalized external URL (dedup key for URL evidence) |
| `title` | TEXT | DEFAULT NULL | Evidence title |
| `description` | TEXT | DEFAULT NULL | Evidence description |
| `status` | TEXT | NOT NULL DEFAULT 'active' | Link status (corrections overwrite this same row's value) (Drizzle enum + application validation, no SQL CHECK) |
| `confidence` | REAL | DEFAULT NULL | Confidence score 0-1 |
| `link_source` | TEXT | NOT NULL | How the link was established (Drizzle enum + application validation, no SQL CHECK) |
| `link_sources` | TEXT | NOT NULL DEFAULT '[]' (JSON) | JSON array accumulating every link source that established this link |
| `linked_by_type` | TEXT | NOT NULL | Typed actor that created the link (Drizzle enum + application validation, no SQL CHECK) |
| `linked_by_id` | TEXT | NOT NULL | Id of the linking actor |
| `linked_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | When the link was created |
| `verification_state` | TEXT | NOT NULL DEFAULT 'unverified' | Evidence verification state (Drizzle enum + application validation, no SQL CHECK) |
| `replacement_link_id` | TEXT | DEFAULT NULL FK → code_evidence_links(id) ON DELETE SET NULL | **Reference only** to the superseding link. No target/active/generation constraint: it may point at any existing link (same or another Task/Mission/Habitat, nonactive, itself, or one in a cycle). The enforced FK is what supplies reference existence — a pointer to a missing link aborts the statement — and deleting the referenced link later sets this column to NULL, so no durable-reference history is kept |
| `correction_reason` | TEXT | DEFAULT NULL | Why this link was corrected (latest correction only — repeating a correction overwrites it) |
| `corrected_by_type` / `corrected_by_id` | TEXT | DEFAULT NULL | Typed actor (`agent`/`human`/`system`) and id of the **latest** corrector; earlier correction metadata is not kept as an immutable ledger |
| `corrected_at` | TEXT | DEFAULT NULL | When the latest correction was applied |
| `allow_external_repository` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Whether the link may point at evidence outside the habitat's configured repository |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Additional link context |

**Indexes:** `idx_evidence_links_target_status(target_type, target_id, status)`, `idx_evidence_links_evidence(evidence_type, evidence_id)`, `idx_code_evidence_links_linked_by(linked_by_type, linked_by_id)`

#### `code_evidence_completeness`

Per-target completeness overrides and derived status. Stores `not_applicable` overrides and the computed completeness state for each target.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `target_type` | TEXT | NOT NULL | Polymorphic target type (Drizzle enum + application validation, no SQL CHECK) |
| `target_id` | TEXT | NOT NULL | Target entity UUID |
| `status` | TEXT | NOT NULL | Derived completeness status (Drizzle enum + application validation, no SQL CHECK) |
| `reason_code` | TEXT | DEFAULT NULL | Machine-readable reason for the status |
| `reason_note` | TEXT | DEFAULT NULL | Human-readable explanation |
| `marked_by_type` | TEXT | NOT NULL | Typed actor that set the override/status (Drizzle enum + application validation, no SQL CHECK) |
| `marked_by_id` | TEXT | NOT NULL | Id of the marking actor |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |

**Unique index:** `idx_evidence_completeness_target(target_type, target_id)`

#### `code_evidence_gaps`

Gap lifecycle tracking. Records identified evidence gaps (missing branches, commits, reviews) and their resolution state.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Gap identifier (UUID) |
| `target_type` | TEXT | NOT NULL | Polymorphic target type (Drizzle enum + application validation, no SQL CHECK) |
| `target_id` | TEXT | NOT NULL | Target entity UUID |
| `reason_code` | TEXT | NOT NULL | Machine-readable gap reason |
| `reason_note` | TEXT | DEFAULT NULL | Human-readable gap description |
| `status` | TEXT | NOT NULL DEFAULT 'active' | Gap lifecycle status (Drizzle enum + application validation, no SQL CHECK) |
| `reported_by_type` | TEXT | NOT NULL | Typed actor that reported the gap (Drizzle enum + application validation, no SQL CHECK) |
| `reported_by_id` | TEXT | NOT NULL | Id of the reporting actor |
| `reported_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Report timestamp |
| `resolution_reason` | TEXT | DEFAULT NULL | How the gap was resolved |
| `resolved_by_type` | TEXT | DEFAULT NULL | Typed actor that resolved the gap |
| `resolved_by_id` | TEXT | DEFAULT NULL | Id of the resolving actor |
| `resolved_at` | TEXT | DEFAULT NULL | Resolution timestamp |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Additional gap metadata |

**Indexes:** `idx_evidence_gaps_target_status(target_type, target_id, status)`, `idx_evidence_gaps_reason_status(reason_code, status)`, `idx_code_evidence_gaps_reported_by(reported_by_type, reported_by_id)`

---

### Workflow Automation (v0.18)

The v0.18 workflow automation subsystem adds user-configurable trigger→condition→action rules and a full audit trail of their executions.

#### `automation_rules`

Defines a configured automation rule (trigger + condition + actions) scoped to a habitat.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Rule identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Owning habitat |
| `name` | TEXT | NOT NULL | Human-readable rule name |
| `description` | TEXT | NOT NULL DEFAULT '' | Rule description |
| `enabled` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Whether the rule is active |
| `priority` | INTEGER | NOT NULL DEFAULT 0 | Execution priority (higher = earlier) |
| `trigger` | TEXT | NOT NULL (JSON) | Trigger definition |
| `condition` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Condition predicate (defaults to `{ type: "always" }`) |
| `actions` | TEXT | NOT NULL DEFAULT '[]' (JSON) | Ordered action list |
| `cooldown_seconds` | INTEGER | NOT NULL DEFAULT 300 | Minimum seconds between runs |
| `max_runs_per_hour` | INTEGER | NOT NULL DEFAULT 30 | Rate cap per hour |
| `created_by` | TEXT | NOT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `last_run_at` | TEXT | DEFAULT NULL | Last execution timestamp |

**Indexes:** `idx_automation_rules_habitat(habitat_id)`, `idx_automation_rules_enabled(habitat_id, enabled)`, `idx_automation_rules_priority(habitat_id, priority)`

#### `automation_rule_runs`

Audit trail of every automation rule execution attempt and its outcome.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Run identifier (UUID) |
| `rule_id` | TEXT | NOT NULL FK → automation_rules(id) ON DELETE CASCADE | Executed rule |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat context |
| `trigger_type` | TEXT | NOT NULL | What kind of trigger fired |
| `trigger_event_id` | TEXT | DEFAULT NULL | Event that triggered the run |
| `target_type` | TEXT | DEFAULT NULL | Type of target acted on |
| `target_id` | TEXT | DEFAULT NULL | Target identifier |
| `fingerprint` | TEXT | NOT NULL | Dedup key for the run |
| `event_dedupe_key` | TEXT | DEFAULT NULL | Stable dedup key of the triggering inbox event (partial-unique with `rule_id`) |
| `status` | TEXT | NOT NULL | Run outcome status |
| `skip_reason` | TEXT | DEFAULT NULL | Why the run was skipped |
| `condition_result` | TEXT | DEFAULT NULL (JSON) | Evaluated condition output |
| `action_results` | TEXT | DEFAULT NULL (JSON) | Per-action result list |
| `metadata` | TEXT | DEFAULT NULL (JSON) | Freeform metadata |
| `started_at` | TEXT | NOT NULL | Run start timestamp |
| `finished_at` | TEXT | DEFAULT NULL | Run finish timestamp |

**Indexes:** `idx_automation_runs_rule(rule_id, started_at)`, `idx_automation_runs_habitat(habitat_id, started_at)`, `idx_automation_runs_fingerprint(fingerprint, started_at)`, `idx_automation_runs_status(habitat_id, status)`, `uq_automation_runs_event_dedupe(event_dedupe_key, rule_id) WHERE event_dedupe_key IS NOT NULL` UNIQUE

---

### Notification System V2 (v0.18)

The v0.18 notification system V2 introduces an event/delivery split with per-recipient subscriptions, channel-level delivery attempts, digests, and retention policies.

#### `notification_events`

Canonical record of a noteworthy event in a habitat that may need delivery.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Event identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Owning habitat |
| `event_type` | TEXT | NOT NULL | Event category |
| `source_type` | TEXT | NOT NULL | Type of emitting source |
| `source_id` | TEXT | DEFAULT NULL | Identifier of the source |
| `target_type` | TEXT | DEFAULT NULL | Type of target entity |
| `target_id` | TEXT | DEFAULT NULL | Identifier of the target |
| `severity` | TEXT | NOT NULL | Severity level |
| `title` | TEXT | NOT NULL | Short event title |
| `body` | TEXT | NOT NULL | Event body text |
| `payload` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Structured event payload |
| `created_by_type` | TEXT | NOT NULL | Originator type |
| `created_by_id` | TEXT | DEFAULT NULL | Originator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `history_summary` | TEXT | DEFAULT NULL (JSON) | Cached history summary |

**Indexes:** `idx_notification_events_habitat_created(habitat_id, created_at)`, `idx_notification_events_type(habitat_id, event_type)`, `idx_notification_events_source(source_type, source_id)`

#### `notification_deliveries`

Per-recipient trackable delivery of a notification event with lifecycle status.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Delivery identifier (UUID) |
| `event_id` | TEXT | NOT NULL FK → notification_events(id) ON DELETE CASCADE | Event being delivered |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat context |
| `recipient_type` | TEXT | NOT NULL | Type of recipient |
| `recipient_id` | TEXT | NOT NULL | Recipient identifier |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Delivery status |
| `required` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Whether delivery is mandatory |
| `channels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | Target channel list |
| `delivered_at` | TEXT | DEFAULT NULL | When first delivered |
| `acknowledged_at` | TEXT | DEFAULT NULL | When acknowledged |
| `snoozed_until` | TEXT | DEFAULT NULL | Snooze expiry |
| `muted_at` | TEXT | DEFAULT NULL | When muted |
| `cleared_at` | TEXT | DEFAULT NULL | When cleared from inbox |
| `clear_after` | TEXT | DEFAULT NULL | Retention age anchor, not a deadline; newly acknowledged deliveries record their acknowledgement time here, and a delivery that ends failed records the terminal failure time here, so `failed_clear_after_days` ages from that moment. Migration 0096 set the same anchor on earlier failed rows whose `updated_at` has the canonical `toISOString()` spelling; a failed row with any other `updated_at` spelling still has NULL here, is never selected by the scheduled sweep, and stays available for admin clearance and recipient actions |
| `push_epoch` | TEXT | NOT NULL DEFAULT 'restored' | Migration 0077 upgrade marker: rows existing before the epoch backfill carry `legacy` (never pushed); every later insert defaults to `restored` |
| `cadence` | TEXT | NOT NULL DEFAULT 'immediate' | Migration 0087: resolved cadence at enqueue; downstream digest grouping authority for the required-default path |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_notification_deliveries_recipient_active(habitat_id, recipient_type, recipient_id, status, created_at)`, `idx_notification_deliveries_event(event_id)`, `idx_notification_deliveries_clearance(habitat_id, clear_after, status)`, `idx_notification_deliveries_scope_lookup(id, habitat_id)` (migration 0085), `idx_notification_deliveries_digest_cadence(cadence, status, habitat_id, recipient_type, recipient_id)` (migration 0088, covering the digest-cadence source lookup)

#### `notification_delivery_channel_states`

Per-(delivery, channel, destination) delivery unit — the state machine the notification delivery worker scans. Created (frozen) once at committed delivery creation; the webhook channel expands to one unit per then-authorized destination under `channel_key = 'webhook:<subscriptionId>'`.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | TEXT | PK | |
| `delivery_id` | TEXT | NOT NULL FK → notification_deliveries(id) ON DELETE CASCADE | |
| `channel_key` | TEXT | NOT NULL, unique per delivery | `in_app`, `slack`, `discord`, plugin channel names, `webhook:<subscriptionId>`, or the synthetic `backlog` evidence key |
| `base_channel` | TEXT | nullable | The dispatch key (namespaced keys split back to the base channel; NULL for `backlog`) |
| `destination_id` | TEXT | nullable | The `webhook_subscriptions` id for destination units |
| `state` | TEXT | NOT NULL, default `available` | `available`, `claimed`, `cooldown`, `sent`, `skipped`, `exhausted`, `cancelled`, `backlog_not_attempted`, `satisfied_at_enqueue` |
| `reservations_total` / `reservations_used` | INTEGER | NOT NULL, defaults 3 / 0 | Claim-time budget: each claim spends one atomically |
| `lease_owner` / `lease_fence` / `lease_expires_at` | TEXT | nullable | Exclusive ownership window (60 s TTL); the fence guards every outcome write |
| `next_eligible_at` | TEXT | nullable | Cooldown backoff due-time |
| `disposition` | TEXT | nullable | Fixed truthful text only (never raw errors, URLs, or secrets) |
| `created_at` / `updated_at` | TEXT | NOT NULL, no DB default | Creation / last-update timestamps, supplied by the application (migration 0077 declares them `text NOT NULL` without `DEFAULT`) |

**Indexes:** `idx_ndcs_delivery_channel(delivery_id, channel_key)` (unique), `idx_ndcs_state_eligible(state, next_eligible_at, lease_expires_at)`

#### `notification_delivery_attempts`

Low-level log of each physical delivery attempt on a channel, including retries.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Attempt identifier (UUID) |
| `delivery_id` | TEXT | NOT NULL FK → notification_deliveries(id) ON DELETE CASCADE | Parent delivery |
| `channel` | TEXT | NOT NULL | Channel used |
| `destination_id` | TEXT | DEFAULT NULL | Migration 0077 unit linkage: the `webhook_subscriptions` id this attempt's unit targets (NULL for single-destination channels) |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Attempt status |
| `attempt` | INTEGER | NOT NULL DEFAULT 1 | 1-based attempt number |
| `status_code` | INTEGER | DEFAULT NULL | HTTP response status code |
| `error` | TEXT | DEFAULT NULL | Error message on failure |
| `response_body` | TEXT | DEFAULT NULL | Captured response body |
| `next_retry_at` | TEXT | DEFAULT NULL | Scheduled next retry time |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Attempt creation timestamp |
| `finished_at` | TEXT | DEFAULT NULL | Attempt completion timestamp |

**Indexes:** `idx_notification_attempts_delivery(delivery_id)`, `idx_notification_attempts_retry(channel, status, next_retry_at)`, `idx_notification_attempts_created_order(created_at, id, delivery_id)`, `idx_notification_attempts_channel_created_order(channel, created_at, id, delivery_id)` (chronology indexes added in migration 0085)

#### `notification_subscriptions`

Per-recipient subscription preferences for an event type within a habitat.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Subscription identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Owning habitat |
| `scope` | TEXT | NOT NULL | Subscription scope key |
| `recipient_type` | TEXT | DEFAULT NULL | Recipient type |
| `recipient_id` | TEXT | DEFAULT NULL | Recipient identifier |
| `event_type` | TEXT | NOT NULL | Subscribed event type |
| `enabled` | INTEGER | NOT NULL DEFAULT 1 (boolean) | Whether subscription is active |
| `required` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Whether subscription is mandatory |
| `channels` | TEXT | NOT NULL DEFAULT '[]' (JSON) | Preferred channel list |
| `cadence` | TEXT | NOT NULL DEFAULT 'immediate' | Delivery cadence |
| `timezone` | TEXT | DEFAULT NULL | Recipient timezone |
| `local_send_time` | TEXT | DEFAULT NULL | Local time-of-day for scheduled sends |
| `mute_until` | TEXT | DEFAULT NULL | Mute expiry |
| `created_by` | TEXT | DEFAULT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_notification_subscriptions_habitat(habitat_id, event_type)`, `idx_notification_subscriptions_recipient(habitat_id, recipient_type, recipient_id)`

#### `notification_digest_items`

Join table recording which events were rolled into a digest.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Row identifier (UUID) |
| `digest_event_id` | TEXT | NOT NULL FK → notification_events(id) ON DELETE CASCADE | Parent digest event |
| `included_event_id` | TEXT | NOT NULL FK → notification_events(id) ON DELETE CASCADE | Event rolled into the digest |
| `included_delivery_id` | TEXT | FK → notification_deliveries(id) ON DELETE SET NULL | Associated delivery |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Row creation timestamp |

**Indexes:** (none)

#### `notification_retention_policies`

Per-habitat retention policy for notification clearance.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Policy identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Owning habitat (unique) |
| `acknowledged_clear_after_days` | INTEGER | NOT NULL DEFAULT 30 | Days to keep acknowledged events |
| `resolved_clear_after_days` | INTEGER | NOT NULL DEFAULT 30 | Days to keep resolved events |
| `failed_clear_after_days` | INTEGER | NOT NULL DEFAULT 90 | Days to keep failed events |
| `history_summary_retention_days` | INTEGER | DEFAULT NULL | Days to retain cached history summaries after their latest recorded clearance; null or zero is unbounded |
| `updated_by` | TEXT | DEFAULT NULL | Last updater |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Unique index:** `idx_notification_retention_habitat(habitat_id)`

---

### Pod Bridge Tables (v0.19)

The following 13 tables are added by the v0.19 "Pod Bridge" release for remote participant identity, access control, and cross-pod collaboration. They exist alongside the existing local-only tables and do not modify or extend the `agents` table.

**Key design decisions:**

- Remote participants are **not stored in `agents`** (techspec §2.2) — they have their own `remote_participants` table with separate identity, standing, and credential columns
- Remote participant claims on tasks use a **separate column** (`tasks.remote_assigned_participant_id`) with no FK to `agents`, preserving the local-only analytics boundary
- Credential hashing uses **SHA-256** for high-entropy API keys (bcrypt is unnecessary for random secrets of 32+ bytes)
- The `remote_webhook_deliveries` table mirrors the existing `webhook_deliveries` shape but is FK-linked to `remote_webhook_endpoints` instead of `webhook_subscriptions`

#### `identity_providers`

Provider-backed identity configuration per habitat.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Provider identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `kind` | TEXT | NOT NULL | Provider kind (application validation only, no SQL CHECK) |
| `name` | TEXT | NOT NULL | Display name |
| `issuer` | TEXT | DEFAULT NULL | OIDC issuer URL |
| `config` | TEXT | DEFAULT '{}' NOT NULL | Provider-specific config JSON |
| `enabled` | INTEGER | DEFAULT 0 NOT NULL | Whether the provider is active |
| `created_by` | TEXT | DEFAULT NULL | Admin who configured the provider |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_identity_providers_habitat(habitat_id, enabled)`, `idx_identity_providers_kind(habitat_id, kind)`

#### `identity_provider_auth_states`

OAuth/OIDC state records for PKCE flow safety.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | State identifier (UUID) |
| `provider_id` | TEXT | NOT NULL FK → identity_providers(id) ON DELETE CASCADE | Parent provider |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `state` | TEXT | NOT NULL UNIQUE | OAuth state parameter |
| `nonce` | TEXT | DEFAULT NULL | OIDC nonce |
| `pkce_verifier` | TEXT | DEFAULT NULL | PKCE code verifier |
| `invite_id` | TEXT | DEFAULT NULL | Linked invite for context |
| `context` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Flow context JSON |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Auth-state lifecycle status |
| `expires_at` | TEXT | NOT NULL | Expiry timestamp (10 min TTL) |
| `consumed_at` | TEXT | DEFAULT NULL | Consumption timestamp |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |

**Indexes:** `idx_identity_provider_auth_states_state(state)` UNIQUE, `idx_identity_provider_auth_states_provider(provider_id, status)`, `idx_identity_provider_auth_states_expires(status, expires_at)`

#### `remote_invites`

Provider-first or manual invite records.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Invite identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `invite_type` | TEXT | NOT NULL | Invite kind (application validation only, no SQL CHECK) |
| `provider_id` | TEXT | DEFAULT NULL | Linked provider for provider invites (plain reference; no declared FK) |
| `baseline_standing` | TEXT | NOT NULL | Participant standing at acceptance |
| `baseline_scopes` | TEXT | DEFAULT '[]' NOT NULL | Baseline action scopes JSON |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Invite lifecycle status (application validation only, no SQL CHECK) |
| `token_hash` | TEXT | DEFAULT NULL | SHA-256 hash of manual invite token |
| `expires_at` | TEXT | DEFAULT NULL | Optional expiry timestamp |
| `accepted_by` | TEXT | DEFAULT NULL | Who accepted the invite |
| `accepted_at` | TEXT | DEFAULT NULL | Acceptance timestamp |
| `revoked_by` | TEXT | DEFAULT NULL | Who revoked the invite |
| `revoked_at` | TEXT | DEFAULT NULL | Revocation timestamp |
| `revoke_reason` | TEXT | DEFAULT NULL | Reason for revocation |
| `invited_by` | TEXT | NOT NULL | Who created the invite |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_remote_invites_habitat_status(habitat_id, status)`, `idx_remote_invites_token_hash(token_hash)`, `idx_remote_invites_provider(provider_id)`

#### `remote_pods`

Trusted external pod/admin group records.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Pod identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `name` | TEXT | NOT NULL | Display name |
| `description` | TEXT | DEFAULT '' NOT NULL | Description |
| `trust_metadata` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Trust-establishment metadata JSON |
| `default_standing` | TEXT | NOT NULL DEFAULT 'remote_observer' | Default standing for participants |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Pod lifecycle status (application validation only, no SQL CHECK) |
| `invite_id` | TEXT | DEFAULT NULL | Invite that created the pod (plain reference; no declared FK) |
| `provider_pod_identity` | TEXT | DEFAULT NULL | Provider-specific pod identifier |
| `created_by` | TEXT | DEFAULT NULL | Who created the pod |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `revoked_at` | TEXT | DEFAULT NULL | Revocation timestamp |
| `revoke_reason` | TEXT | DEFAULT NULL | Reason for revocation |

**Indexes:** `idx_remote_pods_habitat_status(habitat_id, status)`, `idx_remote_pods_invite(invite_id)`

#### `remote_participants`

Remote humans/orcys under a remote pod.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Participant identifier (UUID) |
| `remote_pod_id` | TEXT | NOT NULL FK → remote_pods(id) ON DELETE CASCADE | Parent pod |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `participant_type` | TEXT | NOT NULL | Participant type (application validation only, no SQL CHECK) |
| `display_name` | TEXT | NOT NULL | Display name |
| `standing` | TEXT | NOT NULL DEFAULT 'remote_observer' | Current standing (application validation only, no SQL CHECK) |
| `proposed_capabilities` | TEXT | DEFAULT '[]' NOT NULL | Proposed capabilities JSON |
| `proposed_domains` | TEXT | DEFAULT '[]' NOT NULL | Proposed domains JSON |
| `approved_capabilities` | TEXT | DEFAULT '[]' NOT NULL | Host-approved capabilities JSON |
| `approved_domains` | TEXT | DEFAULT '[]' NOT NULL | Host-approved domains JSON |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Lifecycle status (application validation only, no SQL CHECK) |
| `external_identity_id` | TEXT | DEFAULT NULL | Provider-specific identity ID |
| `registered_by` | TEXT | DEFAULT NULL | Who registered the participant |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |
| `suspended_at` | TEXT | DEFAULT NULL | Suspension timestamp |
| `revoked_at` | TEXT | DEFAULT NULL | Revocation timestamp |

**Indexes:** `idx_remote_participants_pod(remote_pod_id, status)`, `idx_remote_participants_habitat(habitat_id, status)`, `idx_remote_participants_standing(habitat_id, standing)`

#### `remote_credentials`

SHA-256 hashed credentials for remote participants.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Credential identifier (UUID) |
| `remote_participant_id` | TEXT | NOT NULL FK → remote_participants(id) ON DELETE CASCADE | Owner participant |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `credential_type` | TEXT | NOT NULL | Credential type (application validation only, no SQL CHECK) |
| `secret_hash` | TEXT | NOT NULL | SHA-256 hash of the credential secret |
| `label` | TEXT | DEFAULT '' NOT NULL | Credential label |
| `status` | TEXT | NOT NULL DEFAULT 'active' | Lifecycle status (application validation only, no SQL CHECK) |
| `expires_at` | TEXT | DEFAULT NULL | Optional expiry timestamp |
| `last_used_at` | TEXT | DEFAULT NULL | Last verification timestamp |
| `rotated_from_id` | TEXT | DEFAULT NULL | Credential this one rotated from |
| `rotated_at` | TEXT | DEFAULT NULL | Rotation timestamp |
| `rotated_by` | TEXT | DEFAULT NULL | Who rotated the credential |
| `revoked_by` | TEXT | DEFAULT NULL | Who revoked the credential |
| `revoke_reason` | TEXT | DEFAULT NULL | Reason for revocation |
| `created_by` | TEXT | DEFAULT NULL | Who created the credential |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_remote_credentials_participant(remote_participant_id, status)`, `idx_remote_credentials_type(habitat_id, credential_type, status)`, `idx_remote_credentials_hash(secret_hash)`

#### `remote_grants`

Scoped access grants for remote participants and pods.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Grant identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `remote_pod_id` | TEXT | NOT NULL FK → remote_pods(id) ON DELETE CASCADE | Target pod |
| `remote_participant_id` | TEXT | DEFAULT NULL FK → remote_participants(id) ON DELETE CASCADE | Target participant (NULL = pod-wide) |
| `grant_type` | TEXT | NOT NULL | Grant type (application validation only, no SQL CHECK) |
| `standing` | TEXT | NOT NULL | Effective standing for this grant |
| `action_scopes` | TEXT | DEFAULT '[]' NOT NULL | Allowed action scopes JSON |
| `eligibility_mode` | TEXT | NOT NULL DEFAULT 'allowlist' | Target eligibility mode (application validation only, no SQL CHECK) |
| `include_future_matches` | INTEGER | DEFAULT 0 NOT NULL | Whether rule-based grants match future tasks |
| `grace_window_hours` | INTEGER | DEFAULT 24 NOT NULL | Grace window in hours after expiry |
| `status` | TEXT | NOT NULL DEFAULT 'active' | Grant lifecycle status (application validation only, no SQL CHECK) |
| `expires_at` | TEXT | DEFAULT NULL | Optional expiry timestamp |
| `expired_at` | TEXT | DEFAULT NULL | When the grant expired |
| `revocation_mode` | TEXT | DEFAULT NULL | Revocation mode (application validation only, no SQL CHECK) |
| `revoked_at` | TEXT | DEFAULT NULL | Revocation timestamp |
| `revoked_by` | TEXT | DEFAULT NULL | Who revoked the grant |
| `revoke_reason` | TEXT | DEFAULT NULL | Reason for revocation |
| `created_by` | TEXT | DEFAULT NULL | Who created the grant |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_remote_grants_habitat(habitat_id, status)`, `idx_remote_grants_pod(remote_pod_id, status)`, `idx_remote_grants_participant(remote_participant_id, status)`, `idx_remote_grants_type(habitat_id, grant_type, status)`, `idx_remote_grants_expires(status, expires_at)`

**Grant types:** `baseline_observer` (long-lived, read-only), `scoped_elevation` (time-boxed, action-scoped), `permanent_execution` (explicitly dangerous, high-trust pods only)

**Revocation modes:** `soft` (blocks new claims, grace for claimed work), `hard` (immediate block, releases claimed tasks), `freeze` (blocks actions, keeps assignments for host review)

#### `remote_grant_targets`

Explicit allowlist targets for grant eligibility.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Target identifier (UUID) |
| `grant_id` | TEXT | NOT NULL FK → remote_grants(id) ON DELETE CASCADE | Parent grant |
| `target_type` | TEXT | NOT NULL | Target type (application validation only, no SQL CHECK) |
| `target_id` | TEXT | NOT NULL | Target entity UUID |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |

**Indexes:** `idx_remote_grant_targets_grant(grant_id)`, `idx_remote_grant_targets_unique(grant_id, target_type, target_id)` UNIQUE

#### `remote_grant_rules`

Rule-based eligibility filters for grants.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Rule identifier (UUID) |
| `grant_id` | TEXT | NOT NULL UNIQUE FK → remote_grants(id) ON DELETE CASCADE | Parent grant (1:1) |
| `domains` | TEXT | DEFAULT '[]' NOT NULL | Domain filters JSON |
| `labels` | TEXT | DEFAULT '[]' NOT NULL | Label filters JSON |
| `capabilities` | TEXT | DEFAULT '[]' NOT NULL | Capability filters JSON |
| `time_window_start` | TEXT | DEFAULT NULL | Time window start |
| `time_window_end` | TEXT | DEFAULT NULL | Time window end |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

#### `remote_grant_task_snapshots`

Snapshot of tasks matched by rule-based grants at creation time.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Snapshot identifier (UUID) |
| `grant_id` | TEXT | NOT NULL FK → remote_grants(id) ON DELETE CASCADE | Parent grant |
| `task_id` | TEXT | NOT NULL | Matched task UUID |
| `matched_at` | TEXT | NOT NULL | When the task matched |
| `match_reason` | TEXT | NOT NULL DEFAULT '' | Why the task matched |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |

**Indexes:** `idx_remote_grant_task_snapshots_grant(grant_id)`, `idx_remote_grant_task_snapshots_unique(grant_id, task_id)` UNIQUE

#### `remote_idempotency_keys`

Idempotency records for remote write retries.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Key identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `remote_participant_id` | TEXT | NOT NULL | Acting participant (plain reference; no declared FK) |
| `remote_credential_id` | TEXT | DEFAULT NULL | Credential used (plain reference; no declared FK) |
| `action` | TEXT | NOT NULL | Action being retried |
| `idempotency_key` | TEXT | NOT NULL | Client-provided key |
| `request_hash` | TEXT | NOT NULL | SHA-256 of request body+path |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Lifecycle status (application validation only, no SQL CHECK) |
| `response_status` | INTEGER | DEFAULT NULL | HTTP status of completed request |
| `response_body` | TEXT | DEFAULT NULL | Response body JSON |
| `error_message` | TEXT | DEFAULT NULL | Error message if failed |
| `expires_at` | TEXT | NOT NULL | Expiry timestamp (24h default) |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `completed_at` | TEXT | DEFAULT NULL | Completion timestamp |

**Indexes:** `idx_remote_idempotency_keys_key(remote_participant_id, action, idempotency_key)` UNIQUE, `idx_remote_idempotency_keys_expires(status, expires_at)`

#### `remote_webhook_endpoints`

Host-approved remote pod webhook endpoints.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Endpoint identifier (UUID) |
| `remote_pod_id` | TEXT | NOT NULL FK → remote_pods(id) ON DELETE CASCADE | Owner pod |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `url` | TEXT | NOT NULL | Webhook URL |
| `description` | TEXT | DEFAULT '' NOT NULL | Description |
| `events` | TEXT | DEFAULT '[]' NOT NULL | Subscribed event types JSON |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Lifecycle status (application validation only, no SQL CHECK) |
| `secret_hash` | TEXT | DEFAULT NULL | SHA-256 hash of signing secret |
| `encrypted_secret` | TEXT | DEFAULT NULL | Encrypted signing secret (used for signing deliveries) |
| `last_test_at` | TEXT | DEFAULT NULL | Last test timestamp |
| `last_test_status` | TEXT | DEFAULT NULL | Last test result |
| `approved_by` | TEXT | DEFAULT NULL | Who approved the endpoint |
| `approved_at` | TEXT | DEFAULT NULL | Approval timestamp |
| `enabled_by` | TEXT | DEFAULT NULL | Who enabled the endpoint |
| `enabled_at` | TEXT | DEFAULT NULL | Enablement timestamp |
| `rejected_at` | TEXT | DEFAULT NULL | Rejection timestamp |
| `rejected_by` | TEXT | DEFAULT NULL | Who rejected the endpoint |
| `reject_reason` | TEXT | DEFAULT NULL | Reason for rejection |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |
| `updated_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Last update timestamp |

**Indexes:** `idx_remote_webhook_endpoints_pod(remote_pod_id, status)`, `idx_remote_webhook_endpoints_habitat(habitat_id, status)`

#### `remote_webhook_deliveries`

Delivery records for compact remote webhook payloads.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Delivery identifier (UUID) |
| `endpoint_id` | TEXT | NOT NULL FK → remote_webhook_endpoints(id) ON DELETE CASCADE | Target endpoint |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `event_type` | TEXT | NOT NULL | Event type delivered |
| `payload` | TEXT | NOT NULL | Compact payload JSON |
| `signature` | TEXT | NOT NULL | HMAC-SHA256 signature |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Delivery status (Drizzle enum + application validation, no SQL CHECK) |
| `status_code` | INTEGER | DEFAULT NULL | HTTP status code |
| `response_body` | TEXT | DEFAULT NULL | Response body |
| `attempts` | INTEGER | DEFAULT 0 NOT NULL | Number of delivery attempts |
| `last_attempt_at` | TEXT | DEFAULT NULL | Last attempt timestamp |
| `next_retry_at` | TEXT | DEFAULT NULL | Next retry timestamp |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Record creation timestamp |

**Indexes:** `idx_remote_webhook_deliveries_endpoint(endpoint_id, created_at)`, `idx_remote_webhook_deliveries_status(status, next_retry_at)`

---

### Workflow Orchestration (v0.20)

The v0.20 "Orchestrated" release adds mission-scoped workflow DAGs with typed gates, join specs, failure recovery, and agent experience self-reporting. Three new tables store workflow definitions, typed gate edges with satisfaction state, and structured failure bundles for recovery consumption.

**Migrations:** `0031_add_workflows.sql` (3 tables), `0032_add_workflow_join_specs.sql` (`join_specs` column on `workflows`), `0033_add_workflow_template_column.sql` (`workflow_template` column on `mission_templates`).

#### `workflows`

Mission-scoped workflow definition. A mission has at most one active workflow. Gates are stored in `task_workflow_gates` referencing back to this row.

**Source:** `packages/api/src/db/schema/workflow.ts`
**Migration:** `0031_add_workflows.sql`, `0032_add_workflow_join_specs.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Workflow identifier (UUID) |
| `mission_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | Parent mission |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `resolved_variables` | TEXT | NOT NULL DEFAULT '{}' (JSON) | Snapshot of template variables resolved at attachment time (for audit) |
| `join_specs` | TEXT | JSON, nullable | Per-task join specs keyed by downstream task ID. Each entry: `{ mode: "all_of" | "any_of" | "n_of", n?: number }`. Added in migration `0032`. |
| `failure_handler` | TEXT | JSON, nullable | Optional workflow-level failure handler config (`WorkflowFailureHandlerConfig`). Individual tasks may override via `matchConfig.failureHandlerOverride` on their gate. |
| `status` | TEXT | NOT NULL DEFAULT 'active' | `active` = gates enforce; `detached` = gates no longer enforce, kept for audit (Drizzle enum + application validation, no SQL CHECK) |
| `created_by` | TEXT | NOT NULL | Creator identifier |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |
| `detached_at` | TEXT | DEFAULT NULL | When workflow was detached |
| `detached_by` | TEXT | DEFAULT NULL | Who detached the workflow |
| `version` | INTEGER | NOT NULL DEFAULT 1 | Optimistic concurrency version (OCC on PATCH via `expectedVersion` body field, 409 on mismatch) |

**Indexes:** `idx_workflows_mission(mission_id)`, `idx_workflows_habitat(habitat_id)`, `idx_workflows_status(status)`

#### `task_workflow_gates`

Typed dependency edges between tasks with satisfaction state. Each gate declares: "the downstream task is not claimable until this gate is satisfied." Gates are evaluated lazily at claim time via `areAllWorkflowGatesSatisfied(taskId)`.

**Source:** `packages/api/src/db/schema/workflow.ts`
**Migration:** `0031_add_workflows.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Gate identifier (UUID) |
| `workflow_id` | TEXT | NOT NULL FK → workflows(id) ON DELETE CASCADE | Parent workflow |
| `mission_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | Parent mission (denormalized for query convenience) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat (denormalized) |
| `upstream_task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | The task whose lifecycle event satisfies this gate |
| `downstream_task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | The task that is blocked until this gate is satisfied |
| `gate_type` | TEXT | NOT NULL | Gate type. Note: `on_automation` is deferred to v0.20.1 (pre-existing v0.18 executor bug). 5 types ship in v0.20. (Drizzle enum + application validation, no SQL CHECK) |
| `match_config` | TEXT | JSON | Gate-type-specific match configuration. For `on_signal`: `{ signalType, experience?, subjectContains?, matchScope? }`. For `on_fail`: may contain `failureHandlerOverride` (null = disable, object = override). |
| `condition` | TEXT | JSON, nullable | Optional predicate from v0.18 AutomationCondition language. Gate fires only when matchConfig matches AND condition evaluates true. |
| `satisfied` | INTEGER | NOT NULL DEFAULT 0 (boolean) | Whether this gate has been satisfied. The only mutable field at runtime. |
| `satisfied_at` | TEXT | DEFAULT NULL | When the gate was satisfied |
| `satisfied_by_event_id` | TEXT | DEFAULT NULL | Audit pointer to the triggering event (pulse ID for `on_signal`, transition for others) |
| `recovery_task_id` | TEXT | FK → tasks(id) ON DELETE SET NULL | If this gate is `on_fail` and a recovery task was spawned, links to it. Also serves as idempotency marker (non-null = already spawned). |
| `recovery_depth` | INTEGER | NOT NULL DEFAULT 0 | Recovery chain depth. 0 = original workflow gate. 1 = recovery-task gate. 2 = recovery-of-recovery. Max 2 (two recovery attempts maximum). Authoritative source for depth; `failure_contexts.recovery_depth` is denormalized. |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Creation timestamp |

**Indexes:** `idx_workflow_gates_workflow(workflow_id)`, `idx_workflow_gates_downstream(downstream_task_id)`, `idx_workflow_gates_upstream(upstream_task_id)`, `idx_workflow_gates_satisfied(satisfied)`, `idx_workflow_gates_type(gate_type)`, `idx_workflow_gates_habitat_created(habitat_id, created_at)`, `idx_workflow_gates_habitat_type_satisfied(habitat_id, gate_type, satisfied)`, `idx_workflow_gates_upstream_type_satisfied(upstream_task_id, gate_type, satisfied)`, `idx_workflow_gates_downstream_satisfied(downstream_task_id, satisfied)`

**Scope note:** The FKs to `workflows`/`missions`/`habitats`/`tasks` are independent existence constraints — they do not enforce equal-Mission ancestry, and no composite scope constraint or migration is added. Ancestry equality for **new application writes** (attach, template publication, Recovery linkage) is enforced at the application layer by statement-time conditional predicates (`repositories/workflowIntegrity.ts`); rows written before that fence or by raw DB/trigger writers can still exist without it.

#### `failure_contexts`

Structured failure bundle captured when a task fails (`failed`, `rejected`, or `released`/heartbeat-lost) within a workflow. Recovery agents read this via the `orcy_get_failure_context` MCP tool to understand what went wrong before starting work.

**Source:** `packages/api/src/db/schema/workflow.ts`
**Migration:** `0031_add_workflows.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Context identifier (UUID) |
| `failed_task_id` | TEXT | NOT NULL FK → tasks(id) ON DELETE CASCADE | The task that failed |
| `workflow_id` | TEXT | FK → workflows(id) ON DELETE SET NULL | Active workflow at time of failure (null if detached or no workflow) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `failure_kind` | TEXT | NOT NULL | How the failure was detected. `failed` action → `lifecycle_failed`, `rejected` → `lifecycle_rejected`, `released` → `heartbeat_lost`. (Drizzle enum + application validation, no SQL CHECK) |
| `failure_reason` | TEXT | NOT NULL DEFAULT '' | Extracted from task metadata (rejection reason or failure reason) |
| `failed_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | When the failure was captured |
| `failed_by_agent_id` | TEXT | DEFAULT NULL | Agent that was assigned when the task failed |
| `bundle` | TEXT | NOT NULL (JSON) | Structured `FailureBundle`: artifacts (last N), recentLifecycleEvents (last 20), experienceSignals (last 50 `signalType: "experience"` pulses by failing agent), retryHistory (last 10), experienceCategorySummary. |
| `bundle_schema_version` | INTEGER | NOT NULL DEFAULT 1 | Schema version for forward-compatible migration of bundle shape |
| `recovery_task_id` | TEXT | FK → tasks(id) ON DELETE SET NULL | Recovery task spawned to address this failure |
| `recovery_depth` | INTEGER | NOT NULL DEFAULT 0 | Denormalized from `task_workflow_gates.recovery_depth` (which is authoritative). For query convenience only. |
| `resolved_at` | TEXT | DEFAULT NULL | When this context was resolved (redeemed, unrecoverable, etc.) |
| `resolution_kind` | TEXT | | How the failure was resolved. `redeemed` = recovery task succeeded, downstream gates fired. (Drizzle enum + application validation, no SQL CHECK) |
| `source_event_id` | TEXT | DEFAULT NULL | Per-event capture key (migration 0079): the causal failed Task Event row id. Capture is conditional (only when the frozen on-fail gate set carries the durable satisfied-stamp — a distinct failure event does not unconditionally produce a context row); the partial unique (`WHERE source_event_id IS NOT NULL`) makes capture at-most-once per event — same-event replay hits the unique. NULL on pre-0079 contexts. |

**Indexes:** `idx_failure_contexts_task(failed_task_id)`, `idx_failure_contexts_workflow(workflow_id)`, `idx_failure_contexts_unresolved(resolved_at)`, `idx_failure_contexts_habitat_failed(habitat_id, failed_at)`, `idx_failure_contexts_recovery_resolved(recovery_task_id, resolved_at)`, `idx_failure_contexts_source_event(source_event_id) WHERE source_event_id IS NOT NULL` (partial unique)

#### `task_recovery_handoffs`

Durable recovery-intent rows written atomically in the advancement transaction when an eligible `on_fail` gate is satisfied. The boot-only `RecoveryCoordinator` consumes these joined to `task_creation_attempts` to spawn, resume, consume, or block recovery. ADR-0042 documents the contract. Migration `0060`.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PRIMARY KEY | UUID. |
| `gate_id` | TEXT | NOT NULL, FK → `task_workflow_gates(id)` ON DELETE CASCADE | The `on_fail` gate whose satisfaction created this handoff. |
| `workflow_id` | TEXT | NOT NULL | The workflow the gate belongs to. |
| `habitat_id` | TEXT | NOT NULL | Habitat scope. |
| `mission_id` | TEXT | NOT NULL | Mission scope. |
| `downstream_task_id` | TEXT | NOT NULL | The gate's downstream task (mirrored from the gate row). |
| `recovery_depth` | INTEGER | NOT NULL | Recovery chain depth at handoff creation (0 = original, 1 = recovery, 2 = recovery-of-recovery). Max 2. |
| `trigger_event_id` | TEXT | NOT NULL | The causal event id that satisfied the gate (the lifecycle Task Event id, pulse id, or automation run id). |
| `frozen_handler_config` | TEXT | NOT NULL (JSON) | Immutable snapshot of `resolveEffectiveFailureHandler` output at advancement time. Fork B (ADR-0042): the coordinator uses this frozen config on resume, never re-resolves live configuration. |
| `handler_fingerprint` | TEXT | NOT NULL | `stableHash(stableStringify(frozen_handler_config))` — for drift detection if the live config changes after handoff creation. |
| `status` | TEXT | NOT NULL DEFAULT 'expected' | `expected` = recovery intent recorded, coordinator action pending. `consumed` = recovery published+linked. `blocked` = terminal refusal (vetoed/rejected_validation/rejected_fingerprint/batch_rejected). No `spawned` state — the coordinator consumes the publication-attempt ledger for in-flight tracking. (Drizzle enum + application validation, no SQL CHECK) |
| `blocked_reason` | TEXT | DEFAULT NULL | Present iff `status = 'blocked'`. The terminal publication outcome that blocked recovery. |
| `created_at` | TEXT | NOT NULL DEFAULT (datetime('now')) | Handoff creation timestamp. |
| `consumed_at` | TEXT | DEFAULT NULL | Present iff `status = 'consumed'`. |

**Indexes:** `idx_task_recovery_handoffs_gate(gate_id)`, `idx_task_recovery_handoffs_status(status)`

---

### Habitat Wiki (v0.21)

The v0.21 Habitat Wiki adds an authored, versioned, searchable knowledge layer with 4 base tables, 1 FTS5 virtual table, and a `wiki_settings` JSON column on `habitats`.

**Migration:** `0035_wiki.sql` (tables + FTS5 + triggers), `0036_wiki_cadence_settings.sql` (`habitats.wiki_settings` column).

#### `wiki_pages`

Current page state with denormalized current-version content for fast reads and FTS indexing.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `parent_id` | TEXT | FK → wiki_pages(id) ON DELETE NO ACTION | Self-reference for tree hierarchy. NO ACTION = refuse delete when children exist. |
| `slug` | TEXT | NOT NULL | URL-readable segment; unique within siblings (partial unique indexes) |
| `title` | TEXT | NOT NULL | Denormalized from current version |
| `content` | TEXT | NOT NULL DEFAULT '' | Denormalized from current version; updated atomically on every saveVersion |
| `status` | TEXT | NOT NULL DEFAULT 'draft' | `draft` \| `published` |
| `tags` | TEXT | NOT NULL DEFAULT '[]' | JSON array of collection tags |
| `current_version_number` | INTEGER | NOT NULL DEFAULT 1 | Points to current version |
| `created_by` | TEXT | NOT NULL | Orcy ID (human or agent) |
| `last_updated_by` | TEXT | NOT NULL | Denormalized from latest version |
| `last_updated_at` | TEXT | NOT NULL DEFAULT datetime('now') | |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | |
| `updated_at` | TEXT | NOT NULL DEFAULT datetime('now') | |

**Indexes:** `idx_wiki_pages_habitat(habitat_id)`, `idx_wiki_pages_parent(parent_id)`, `idx_wiki_pages_habitat_status(habitat_id, status)`, partial unique indexes on slug within siblings.

#### `wiki_page_versions`

Append-only content history. Every save (draft or publish) creates a new row.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `page_id` | TEXT | NOT NULL FK → wiki_pages(id) ON DELETE CASCADE | Parent page |
| `version_number` | INTEGER | NOT NULL | Monotonic per page |
| `title` | TEXT | NOT NULL | |
| `content` | TEXT | NOT NULL | |
| `edit_summary` | TEXT | | Optional author note |
| `edited_by` | TEXT | NOT NULL | Orcy ID |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | |

**Unique:** `(page_id, version_number)`. **Index:** `idx_wiki_versions_page(page_id)`.

#### `wiki_page_links`

Polymorphic citations (ADR-0007). No FK on target — dangling links detected at read time.

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `page_id` | TEXT | NOT NULL FK → wiki_pages(id) ON DELETE CASCADE | Citing page |
| `target_type` | TEXT | NOT NULL | `mission` \| `task` \| `pulse` \| `insight` \| `skill_signal` \| `commit` \| `pull_request` \| `evidence_link` \| `external_issue` \| `extracted_finding` |
| `target_id` | TEXT | NOT NULL | UUID of the target entity |
| `link_note` | TEXT | | Optional author annotation |
| `created_by` | TEXT | NOT NULL | Orcy ID |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | |

**Unique:** `(page_id, target_type, target_id)`. **Indexes:** `idx_wiki_links_page(page_id)`, `idx_wiki_links_target(target_type, target_id)`.

#### `wiki_coverage_markers`

Cadence watermark tracking (ADR-0009). Advanced by page-type markers (content authored) or `no_update_needed` markers (adjudicated no content warranted).

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `coverage_from` | TEXT | NOT NULL | ISO timestamp; start of evaluated window |
| `coverage_to` | TEXT | NOT NULL | ISO timestamp; end of evaluated window |
| `marker_type` | TEXT | NOT NULL | `page` \| `no_update_needed` |
| `page_id` | TEXT | FK → wiki_pages(id) ON DELETE CASCADE | Set when `marker_type='page'`; null for `no_update_needed` |
| `reason` | TEXT | | Optional explanation for no-update markers |
| `created_by` | TEXT | NOT NULL | Orcy ID |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | |

**Indexes:** `idx_wiki_coverage_habitat(habitat_id)`, `idx_wiki_coverage_page(page_id)`, `idx_wiki_coverage_type(habitat_id, marker_type)`.

Per-habitat watermark query (the `CASE` gives a compact `±HHMM` offset its colon back before `julianday`, exactly what the TypeScript-side `storedDeadlineJulianday` helper emits): `SELECT coverage_to FROM (SELECT coverage_to, julianday(CASE WHEN substr(coverage_to, -5, 1) IN ('+', '-') AND substr(coverage_to, -4) NOT GLOB '*[^0-9]*' THEN substr(coverage_to, 1, length(coverage_to) - 2) || ':' || substr(coverage_to, -2) ELSE coverage_to END) AS jd FROM wiki_coverage_markers WHERE habitat_id = ?) WHERE jd IS NOT NULL ORDER BY jd DESC LIMIT 1` — the `coverage_to` of the latest instant, however each value is spelled (compact `±HHMM` offsets included); a value that is not a time does not count.

#### `wiki_pages_fts` (FTS5 virtual table)

Full-text search index using SQLite FTS5 external-content pattern. First FTS5 use in the codebase.

```sql
CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(title, content, CONTENT='wiki_pages', CONTENT_ROWID='rowid');
```

Three triggers (`wiki_pages_ai`, `wiki_pages_ad`, `wiki_pages_au`) keep the index in sync on every insert/update/delete. The migration runner gracefully skips FTS5 statements when the SQLite engine lacks FTS5 support (sql.js test runner); search falls back to LIKE queries.

#### `habitats.wiki_settings` (JSON column)

Per-habitat cadence configuration added via migration `0036_wiki_cadence_settings.sql`. Stores `{ enabled, intervalMinutes, timezone }`. Managed via the wiki cadence REST routes.

---

## Schema Index

Every table declared in the Drizzle schema files under `packages/api/src/db/schema/`, grouped by declaring file. This is a catalog of Drizzle declarations, not proof that a physical table exists in every database or migration state. `index.ts` is a barrel re-export and `relations.ts` declares Drizzle relations only — neither contributes tables. **Detailed section** marks whether a `#### \`<table>\`` section for that table exists elsewhere in this document.

#### `agent.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `agents` | Registered orcys — credentials (API-key hash), domain, capabilities, status, rate limits | ✓ |
| `agent_messages` | Agent-to-agent messages scoped to habitat/task | ✓ |

#### `automation.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `automation_rules` | Habitat automation rules (trigger/condition/actions, cooldown, rate caps) | ✓ |
| `automation_rule_runs` | One row per rule execution — trigger, condition result, action results | ✓ |
| `automation_rule_revisions` | Immutable digest-stamped revision history of rule definitions | ✗ |
| `automation_event_inbox` | Inbox-admitted automation events awaiting handoff to rule deliveries | ✗ |
| `automation_rule_deliveries` | Lease-fenced deliveries binding inbox events to rule revisions | ✗ |
| `automation_delivery_action_checkpoints` | Per-action idempotency checkpoints within a delivery | ✗ |
| `automation_delivery_dispositions` | Terminal dispositions (skip/complete/fail) per delivery | ✗ |
| `automation_run_completion_outbox` | Outbox rows delivering run-completion notifications | ✗ |

#### `cicd.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `pull_requests` | PRs linked to tasks (provider, repo, number, state, review status) | ✓ |
| `pipeline_events` | CI pipeline run events linked to tasks | ✓ |

#### `code-evidence.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `habitat_code_repositories` | Repositories connected to a habitat for code evidence | ✓ |
| `code_branches` | Branches observed in connected repositories | ✓ |
| `code_commits` | Commits ingested from connected repositories | ✓ |
| `code_changed_files` | Files changed per commit | ✓ |
| `code_reviews` | Code review records for repository activity | ✓ |
| `code_evidence_links` | Links binding code artifacts to missions/tasks as evidence | ✓ |
| `code_evidence_completeness` | Per-task/mission evidence completeness scoring | ✓ |
| `code_evidence_gaps` | Reported gaps in mission code evidence | ✓ |

#### `daemon.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `daemon_instances` | Daemon runtimes (standalone CLI or in-process) | ✓ |
| `daemon_agents` | Agent registrations per daemon instance | ✓ |
| `daemon_sessions` | Session tracking per daemon instance | ✓ |

#### `effects.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `effect_receipts` | Durable failure-effect receipt outbox (per failed-event required-effect consumer) | ✓ |
| `effect_receipt_targets` | Frozen per-target detector delivery units (budgets + leases live here) | ✓ |
| `effect_receipt_attempts` | Append-only attempt history per receipt/target | ✓ |
| `effect_receipt_admin_actions` | Append-only audited admin requeue history | ✓ |

#### `extraction.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `learning_loop_policies` | Habitat-scoped learning-loop policy configuration | ✓ |
| `extraction_work_items` | Replay-safe logical work items for finding extraction | ✓ |
| `extraction_attempts` | Lease-fenced physical extraction attempts | ✓ |
| `extracted_findings` | Immutable cited findings proposed by the Learning Loop | ✓ |
| `extracted_finding_sources` | Source citations per finding | ✓ |
| `extracted_finding_scope_refs` | Server-derived scope references per finding | ✓ |
| `extracted_finding_reviews` | Append-only human reviews on findings | ✓ |
| `extracted_finding_promotions` | At-most-once promotion records per finding | ✓ |

#### `habitat-skill.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `habitat_skills` | Skill definitions attached to habitats | ✓ |
| `habitat_skill_signals` | Skill signals per habitat, merged by exact canonical identity (`cluster_key` is a non-unique compact lookup key) | ✓ |

#### `habitat.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `habitats` | Top-level workspace containers with retry/health/CI/release settings | ✓ |
| `missions` | Habitat-level work cards flowing through columns; contain tasks | ✓ |
| `mission_dependencies` | Cross-mission dependency edges | ✓ |
| `mission_events` | Mission audit trail (moves, status changes, evidence/workflow actions) | ✓ |
| `mission_transition_outbox` | Durable post-commit direct-SSE outbox for Mission transition broadcasts | ✓ |
| `mission_watchers` | Users watching a mission | ✓ |
| `mission_comments` | Threaded comments on missions | ✗ |
| `mission_comment_mentions` | Mention records inside mission comments | ✗ |
| `columns` | Kanban columns with WIP limits and auto-advance behavior | ✓ |
| `mission_templates` | Reusable mission templates (patterns, task skeletons, workflow template) | ✓ |
| `mission_only_template_receipts` | Committed identities for explicitly keyed, zero-Task route applications (migration 0092) | ✗ |
| `saved_filters` | Per-user saved board filter configurations | ✓ |
| `chat_integrations` | Chat provider integrations (webhook-style channels) | ✓ |
| `chat_speaker_mappings` | Workspace-scoped provider-speaker → local-user attribution for chat review decisions (migration 0081) | ✓ |
| `audit_export_schedules` | Scheduled audit exports (format, filters, destination) | ✗ |
| `scheduled_tasks` | Recurring mission creation schedules (cron/interval/once) | ✓ |
| `habitat_health_snapshots` | Point-in-time habitat health scores, dimensions, recommendations | ✗ |
| `cumulative_flow_snapshots` | Daily cumulative flow metrics per column | ✓ |
| `sprints` | Time-boxed sprints with committed/completed mission lists and capacity | ✗ |

#### `importManifest.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `import_attempts` | Lease-fenced, digest-pinned habitat import runs (mode, identity policy) | ✗ |

#### `insight.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `project_insights` | Aggregated project insight records | ✓ |

#### `integration.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `integration_connections` | External provider connections (GitHub/Jira/Linear) | ✓ |
| `external_intake_candidates` | Inbound external issues awaiting review/promotion into missions | ✓ |
| `external_issue_links` | Live mission-to-external-issue sync links | ✓ |
| `integration_sync_runs` | Sync run records per connection (counts, errors) | ✓ |

#### `notification.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `notification_events` | Domain events fanned out to notifications | ✓ |
| `notification_deliveries` | Per-recipient deliveries of a notification event | ✓ |
| `notification_delivery_channel_states` | Per-delivery/channel/destination push unit; lease/fence, bounded reservations and retry eligibility (migration 0077) | ✓ |
| `notification_delivery_attempts` | Delivery attempt history with provider responses | ✓ |
| `notification_subscriptions` | Per-user notification channel subscriptions | ✓ |
| `notification_digest_items` | Items queued into notification digests | ✓ |
| `notification_retention_policies` | Retention/cleanup policies for notification data | ✓ |

#### `plugin.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `plugin_enrollments` | Per-habitat plugin contributions, enabled/configured state | ✗ |
| `plugin_runs` | Plugin execution records (status, signals emitted) | ✗ |
| `plugin_quarantines` | Plugins quarantined from execution (key, reason, timestamp) | ✗ |

#### `pulse.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `pulses` | Communication signal stream (mission/habitat scoped) | ✓ |
| `pulse_cursors` | Read-position cursors into pulse streams | ✓ |

#### `quality.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `quality_checklist_templates` | Reusable quality checklist templates | ✓ |
| `quality_checklist_items` | Items within a checklist template | ✓ |
| `task_quality_checklists` | Checklist instances bound to tasks | ✓ |
| `task_quality_checklist_items` | Items within a task checklist instance | ✓ |

#### `reaction.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `pulse_reactions` | Reactions on pulses | ✓ |

#### `relations.ts`

Relationship declarations only — no tables.

#### `release.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `releases` | Detected habitat releases (version, type, notes) | ✓ |
| `release_projection_deliveries` | Idempotent delivery of release side-effect projections | ✗ |
| `release_activation_epochs` | Release activation windows (frozen cap, auto-promote eligibility) | ✗ |
| `release_activation_epoch_groups` | Mission groupings within an activation epoch, with dispositions | ✗ |

#### `remote-pod.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `identity_providers` | External identity providers per habitat | ✓ |
| `identity_provider_auth_states` | OAuth state records for IdP flows | ✓ |
| `external_identities` | External subject identities mapped to local users | ✗ |
| `remote_invites` | Participant invitations to remote pods | ✓ |
| `remote_pods` | Remote pod registrations | ✓ |
| `remote_participants` | Participants joined to a remote pod | ✓ |
| `remote_credentials` | Issued participant credentials | ✓ |
| `remote_grants` | Grants issued to remote participants | ✓ |
| `remote_grant_targets` | Scope targets a grant applies to | ✓ |
| `remote_grant_rules` | Rule constraints narrowing a grant | ✓ |
| `remote_grant_task_snapshots` | Task snapshots embedded in grants | ✓ |
| `remote_idempotency_keys` | Idempotency keys for remote operations | ✓ |
| `remote_webhook_endpoints` | Webhook endpoints registered for remote pods | ✓ |

#### `remote-webhook.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `remote_webhook_deliveries` | Delivery ledger for remote webhook endpoints | ✓ |

#### `review.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `review_rules` | Habitat review-assignment rules (matchers, strategy, required reviews) | ✗ |
| `task_reviewers` | Reviewers assigned to a task with review status | ✗ |

#### `reviewSafety.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `task_review_requirements` | Durable per-task review requirement state machine (migration 0082) — floors, effective count, typed claimant, approval proof, generation/round | ✗ (see the migration 0082 row) |
| `task_review_snapshots` | Immutable claim-policy evidence, one per successful-claim generation (migration 0082) | ✗ (see the migration 0082 row) |
| `task_review_decisions` | Append-only typed reviewer decisions keyed to (generation, round) (migration 0082) | ✗ (see the migration 0082 row) |
| `task_review_overrides` | Append-only human resolution/relaxation evidence (migration 0082) | ✗ (see the migration 0082 row) |

#### `roleFoundation.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `governance_scopes` | Four-kind (team/habitat/mission/task) governance scope ledger with incarnations; at most one materialized active incarnation per scope (a live, never-materialized scope reads as virtual until first mutation), retired history retained (migration 0083) | — see SQL |
| `role_definitions` | Built-in (server-owned, fixed-ID) and custom Team/Habitat-namespaced role definitions (migration 0083) | — see SQL |
| `role_revisions` | Insert-only immutable permission revisions; assignments pin (definition_id, revision_id) via composite FK (migration 0083) | — see SQL |
| `role_assignments` | Typed human/agent scoped role assignments with pinned revision, active/revoked state, decision-time expiry, retained history (migration 0083) | — see SQL |
| `governance_audit` | Append-only governance audit evidence with plain retained citations surviving scope/principal retirement (migration 0083) | — see SQL |

#### `task.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `tasks` | Work units within missions (state-machine lifecycle) | ✓ |
| `task_events` | Task audit trail | ✓ |
| `task_dependencies` | Sibling task dependency edges within a mission | ✓ |
| `task_comments` | Threaded comments on tasks | ✓ |
| `task_subtasks` | Subtask checklists on tasks | ✓ |
| `task_watchers` | Users watching a task | ✓ |
| `task_comment_mentions` | Mention records in task comments | ✓ |
| `task_attachments` | Files attached to tasks | ✓ |
| `task_time_records` | Time entries logged against tasks | ✓ |
| `effort_entries` | Effort log entries (estimates/corrections) | ✓ |

#### `taskPublication.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `task_creation_attempts` | Idempotency ledger for task-creation attempts (request fingerprints) | ✗ |
| `task_creation_governance_decisions` | Plugin-governance decisions per prospective task | ✗ |
| `task_creation_envelopes` | Published task-creation lifecycle envelopes | ✗ |
| `task_creation_dispatch_targets` | Dispatch/sink targets for creation events | ✗ |
| `task_creation_assignment_reservations` | Leased assignment reservations during creation | ✗ |
| `mission_recalculation_markers` | Leased markers scheduling mission recalculation | ✗ |
| `scheduled_occurrences` | Materialized occurrences (ordinal, revision, result); manual trigger JSON contract under `scheduled_tasks` above | ✗ |
| `scheduled_occurrence_history` | SQLite-maintained whole-history entitlement counts and sticky trust, retained without schedule FK | ✓ |

#### `triage.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `finding_triage` | Triage lifecycle for extracted findings (status, bucket, target release) | ✓ |
| `triage_resolutions` | Cluster-level resolutions (root cause, resolution kind) | ✓ |
| `triage_cluster_missions` | Links between triage clusters and Triage Missions | ✓ |
| `finding_triage_evidence` | Pulses admitted as triage evidence, with admission roles | ✗ |
| `finding_triage_lineage_repairs` | Lineage repair operations on mis-attributed findings | ✗ |
| `finding_triage_lineage_baseline_evidence` | Baseline pulse evidence recorded for a lineage repair | ✗ |
| `triage_publication_occurrences` | Versioned rendered publications of triage outcomes | ✗ |
| `migration_preflight_attestations` | Attestations that a migration's preflight anomaly queries came back clean | ✓ |

#### `user.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `users` | Human user accounts | ✓ |
| `human_session_versions` | Persisted revocation versions for human accounts after password changes or account deletion | ✓ |
| `notification_preferences` | Per-user notification channel preferences | ✓ |
| `organizations` | Top-level organizations | ✓ |
| `teams` | Teams within organizations | ✓ |
| `team_members` | Membership rows linking users to teams with roles | ✓ |

#### `webhook.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `webhook_subscriptions` | Habitat webhook subscriptions (URL, secret, event filter) | ✓ |
| `webhook_deliveries` | Webhook delivery attempts with response details | ✓ |

#### `wiki.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `wiki_pages` | Wiki pages per habitat | ✓ |
| `wiki_page_versions` | Version history of wiki pages | ✓ |
| `wiki_page_links` | Links between wiki pages | ✓ |
| `wiki_coverage_markers` | Coverage markers mapping wiki content to missions/skills | ✓ |

#### `workflow.ts`

| Table | Purpose | Detailed section |
|-------|---------|------------------|
| `workflows` | Workflow instances attached to missions (resolved variables, join specs) | ✓ |
| `task_workflow_gates` | Typed dependency edges between tasks in a workflow | ✓ |
| `task_recovery_handoffs` | Recovery handoff records for failed workflow tasks | ✓ |
| `failure_contexts` | Captured failure context for workflow recovery | ✓ |

## Dialect Helpers

The `packages/api/src/db/dialect-helpers.ts` file holds a PostgreSQL expression branch as a seam with no driver and no supported setup; SQLite via `better-sqlite3` is the shipped database:

```typescript
setDriver('sqlite' | 'postgres')  // Select helper expression branch (SQLite is the shipped driver)
getDriver()                        // Get current helper branch
cycleTimeMinutes(completedAt, startedAt)  // Date diff in minutes
nowExpr()                          // Current timestamp
dateDayExpr(column)               // Truncate to day
```

### Failure Effect Receipts

Durable failure-effect completion: every `failed`
event produced by the restored fail path lands with a receipt outbox in the SAME
transaction — receipt-owned from birth. Seven required consumers
(`workflow_gates`, `failure_context`, `retry_ladder`, `detector_dispatch`,
`skill_ingestion`, `pulse_workflow_gates`, `pulse_skill_ingest`) drain through
a boot-owned deliverer with finite attempt budgets (8), fenced leases, fixed
allowlisted error codes, and a dead-letter → admin-requeue lifecycle. Receipt
and target state are updated during delivery
and requeue. No time-based retention cleanup or manual receipt-delete API
exists; the attempt/admin history is append-only while the habitat exists, and
habitat deletion cascades all four tables (schema FKs). Scanner delegation
depends on the ownership rows persisting while the habitat does.

#### `effect_receipts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Receipt identifier (UUID) |
| `subject_type` | TEXT | NOT NULL | Subject kind; `task_event` rows key on the Task Event ROW id (Drizzle enum + application validation, no SQL CHECK) |
| `subject_id` | TEXT | NOT NULL | The Task Event row id (or pulse id for failure-generated detected batches) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat scope |
| `task_id` | TEXT | DEFAULT NULL | Denormalized task reference (NULL for pulse subjects) |
| `consumer` | TEXT | NOT NULL | Required-effect consumer (Drizzle enum + application validation, no SQL CHECK) |
| `state` | TEXT | NOT NULL DEFAULT 'pending' | Delivery state. No other states exist (Drizzle enum + application validation, no SQL CHECK) |
| `attempts` | INTEGER | NOT NULL DEFAULT 0 | Reservation count (cap 8 — `EFFECT_RECEIPT_MAX_ATTEMPTS` constant, not env-configurable). Barrier waits burn nothing |
| `last_error_code` | TEXT | DEFAULT NULL | Fixed allowlisted code only (`consumer_threw`, `write_error`, `evaluation_error`, `lease_expired`, `rate_limited`, `recovery_deferred`, `start_failed`, `outcome_unrecovered`, `deadline`, `plugin_removed_or_disabled`) — never a raw handler message |
| `lease_owner` / `lease_token` / `lease_expires_at` | TEXT | DEFAULT NULL | Fenced deliverer lease (30 s); a fresh uuid per acquisition supersedes prior holders |
| `causal_snapshot` | TEXT | JSON | Immutable snapshot written by the act-tx (task projection, retryCount/rejectionReason/retryPolicy, frozen on_fail gate ids, actor, reason) |
| `created_at` | TEXT | NOT NULL | Creation timestamp |
| `delivered_at` | TEXT | DEFAULT NULL | Terminal delivery timestamp |

**Indexes:** `idx_effect_receipts_subject_consumer(subject_type, subject_id, consumer)` (UNIQUE), `idx_effect_receipts_state_created(state, created_at)`

#### `effect_receipt_targets`

Frozen per-target detector delivery units. The target set is frozen at act
time; post-enrollment plugins are invisible to an event. Attempt budgets and
leases live HERE — the parent `detector_dispatch` receipt is derived (never
reserved, never leased).

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Target identifier (UUID) |
| `receipt_id` | TEXT | NOT NULL FK → effect_receipts(id) ON DELETE CASCADE | Owning detector_dispatch receipt |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Habitat scope |
| `target_key` | TEXT | NOT NULL | Canonical JSON `["signalDetector",<pluginId>,<contributionId>]` (same collision guarantee as the run-row dispatch key) |
| `plugin_id` / `contribution_id` | TEXT | NOT NULL | Frozen detector identity |
| `state` | TEXT | NOT NULL DEFAULT 'pending' | Per-target delivery state (Drizzle enum + application validation, no SQL CHECK) |
| `attempts` | INTEGER | NOT NULL DEFAULT 0 | Reservation count (same cap 8) |
| `last_error_code` | TEXT | DEFAULT NULL | Fixed code only (authorized skips carry `plugin_removed_or_disabled`) |
| `lease_owner` / `lease_token` / `lease_expires_at` | TEXT | DEFAULT NULL | Fenced per-target lease |
| `created_at` / `delivered_at` | TEXT | NOT NULL / DEFAULT NULL | Timestamps |

**Indexes:** `idx_effect_receipt_targets_unique(receipt_id, target_key)` (UNIQUE), `idx_effect_receipt_targets_state_created(state, created_at)`

#### `effect_receipt_attempts`

Attempt history is append-only while retained; deleting the owning habitat cascades these rows.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Row identifier (UUID) |
| `receipt_id` | TEXT | NOT NULL FK → effect_receipts(id) ON DELETE CASCADE | Owning receipt |
| `target_id` | TEXT | DEFAULT NULL | Owning target when the attempt was per-target |
| `attempt` | INTEGER | NOT NULL | 1-based attempt number |
| `code` | TEXT | NOT NULL | `delivered` / `superseded` / a fixed error code |
| `actor` | TEXT | NOT NULL DEFAULT 'deliverer' | Attempt actor |
| `occurred_at` | TEXT | NOT NULL | Timestamp |

**Indexes:** `idx_effect_receipt_attempts_receipt(receipt_id, occurred_at)`

#### `effect_receipt_admin_actions`

Append-only admin action history (requeue). Audited with actor provenance.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Row identifier (UUID) |
| `receipt_id` | TEXT | NOT NULL FK → effect_receipts(id) ON DELETE CASCADE | Owning receipt |
| `target_id` | TEXT | DEFAULT NULL | Per-target scope when applicable |
| `action` | TEXT | NOT NULL | Admin action (Drizzle enum + application validation, no SQL CHECK) |
| `actor_type` / `actor_id` | TEXT | NOT NULL | Acting admin |
| `occurred_at` | TEXT | NOT NULL | Timestamp |

**Indexes:** `idx_effect_receipt_admin_actions_receipt(receipt_id, occurred_at)`

**`plugin_runs` additions (migration 0079):** `dispatch_key` (canonical JSON
`["taskEvent",<eventRowId>,"signalDetector",<pluginId>,<contributionId>]` —
one run row per (event, target) lifetime, partial unique
`idx_plugin_runs_dispatch_key WHERE dispatch_key IS NOT NULL`; legacy rows
keep NULL keys outside the index), `lease_token` / `lease_expires_at`
(attempt generations; a superseded attempt's writes fail the fence), and
`signals_committed_at` (set-once marker written with the signal batch in the
composer transaction — never regenerated).

### PostgreSQL Seam (Not Implemented)

PostgreSQL is not implemented and has no supported setup. SQLite via `better-sqlite3` is the shipped database. `packages/api/src/db/dialect-helpers.ts` holds a PostgreSQL branch in `cycleTimeMinutes`, `nowExpr`, and `dateDayExpr`; nothing calls `setDriver('postgres')` and no PostgreSQL driver is declared. The branch only selects PostgreSQL-flavored SQL expressions in those helpers; `initDb()` always opens SQLite.

Expression differences in the unused helper branch:

| SQLite | PostgreSQL |
|--------|-----------|
| `datetime('now')` | `NOW()` |
| `json_extract(col, '$.key')` | `col->>'key'` |
| `ROUND((julianday(a) - julianday(b)) * 1440)` | `EXTRACT(EPOCH FROM (a - b)) / 60` |

---

## Database Administration

### Governance schema (migration 0083)

The local authorization foundation is defined by handwritten SQL in
`packages/api/drizzle/0083_role_foundation_governance.sql`, with Drizzle
declarations in `packages/api/src/db/schema/roleFoundation.ts` and parity
enforced by `schemaConstraintParity.test.ts`. It adds `governance_scopes`,
`role_definitions`, `role_revisions`, `role_assignments`, and
`governance_audit`; `habitats.owner_user_id` is a nullable personal-owner
column with migration triggers enforcing owner/team exclusivity, while the
Drizzle declaration also carries the ownership CHECK; and `review_rules.version`
is the integer optimistic-concurrency counter. These five new tables belong to
the authority foundation, not the habitat schema.

#### Custody audit attribution

The pair `actor_type = 'human' AND actor_id = 'unknown'` is the reserved
**unknown-attribution sentinel**, retained for callerless internal/legacy
custody transitions. It identifies neither a human nor a system principal.
Consumers must project this pair as `unknown` and exclude it from identified
human activity counts. Authenticated served commands retain their real human
or agent identity. Existing rows stay readable and are never backfilled with
an inferred identity; the storage enum remains `human` / `agent`.

```sql
-- Display/export attribution without changing retained history.
SELECT id,
       CASE WHEN actor_type = 'human' AND actor_id = 'unknown'
            THEN 'unknown' ELSE actor_type END AS attributed_actor_type,
       actor_id, operation
FROM governance_audit;

-- Count identified human actions only.
SELECT COUNT(*) AS identified_human_actions
FROM governance_audit
WHERE actor_type = 'human' AND actor_id <> 'unknown';
```

### Inspecting the Database

```bash
# Using sqlite3 CLI on the canonical development database (shared by `pnpm dev`, `pnpm dev:api` and `pnpm db:seed`);
# an installed instance keeps its database at ~/.orcy/orcy.db, or at $DB_PATH
sqlite3 packages/api/orcy-dev.db ".tables"
sqlite3 packages/api/orcy-dev.db ".schema tasks"
sqlite3 packages/api/orcy-dev.db "SELECT id, title, status FROM tasks LIMIT 10;"

# Using Drizzle Studio (development)
npx drizzle-kit studio
```

### Resetting the Database

The reset below targets the canonical development database `packages/api/orcy-dev.db`, shared by `pnpm dev`, `pnpm dev:api` and `pnpm db:seed`. Stop the foreground development process with Ctrl-C in the terminal running `pnpm dev` (or `pnpm dev:api`) first.

**Warning — whole-database data loss.** Deleting the database destroys the entire database and all of its data. A new empty database is created on the next start.

```bash
rm -f packages/api/orcy-dev.db packages/api/orcy-dev.db-wal packages/api/orcy-dev.db-shm
# Start the API — a new empty database is created automatically
corepack pnpm dev
```

After resetting, `corepack pnpm db:seed` repopulates this same canonical database; a second run against an already-seeded database exits non-zero before writing and leaves every table unchanged.

For an installed instance, stop the API first (`orcy serve stop` for a detached `orcy serve` process (Ctrl-C in its terminal for a foreground one), or `systemctl --user stop orcy-api`), then delete `~/.orcy/orcy.db` together with `~/.orcy/orcy.db-wal` and `~/.orcy/orcy.db-shm` — or, when `DB_PATH` is configured, the file at `DB_PATH` together with its exact `-wal` and `-shm` sidecars. The same whole-database data-loss warning applies. Restart with `orcy serve start` or `systemctl --user start orcy-api`. For production deployments, follow [DEPLOYMENT.md](./DEPLOYMENT.md) instead.

### Monitoring Database Size

```bash
# Installed instance; a development checkout uses packages/api/orcy-dev.db instead
ls -lh ~/.orcy/orcy.db
sqlite3 ~/.orcy/orcy.db "SELECT name, SUM(pgsize) as size FROM dbstat GROUP BY name ORDER BY size DESC;"
```

---

### Triage (v0.23)

The v0.23 "Triage" release adds automated detection and response to systemic agent pain points. Three new tables store finding triage lifecycle records, resolution history for proactive lookup, and the cluster-to-mission junction for active-triage suppression.

**Migrations:** `0042_finding_triage.sql`, `0043_triage_resolutions.sql`, `0044_triage_cluster_missions.sql`

#### `finding_triage`

Finding triage lifecycle record. Tracks an engineering finding's routing lifecycle from `open` through `triaged`/`in_progress` to `resolved`/`wontfix`, including the routing bucket decision. Outlives the triage mission — a `defer_to_patch` finding stays `triaged` until its target release ships.

**Source:** `packages/api/src/db/schema/triage.ts`
**Migration:** `0042_finding_triage.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `pulse_id` | TEXT | NOT NULL FK → pulses(id) ON DELETE CASCADE | Source finding pulse |
| `cluster_key` | TEXT | NOT NULL | Denormalized `normalize(pulse.subject)` for dedup queries |
| `finding_kind` | TEXT | NOT NULL | Denormalized `pulse.metadata.findingKind` for dedup queries |
| `status` | TEXT | NOT NULL DEFAULT 'open' | Lifecycle state: open, triaged, in_progress, resolved, wontfix |
| `bucket` | TEXT | | Routing bucket: fix_now, defer_to_patch, defer_to_release, document_as_known_limitation, needs_investigation |
| `target_release` | TEXT | | Free-text tag (e.g. "v0.24") for version-pinned deferred findings |
| `target_release_type` | TEXT | | Release-type tag for semver-type-targeted deferrals: `patch`, `minor`, or `major` (cascading match, ADR-0029). Added by migration `0047_finding_triage_target_release_type.sql`. Superseded read-only by the restored lifecycle (ADR-0048) — deferral is a release-gated Corrective Mission; mutations rejected |
| `triage_mission_id` | TEXT | FK → missions(id) ON DELETE RESTRICT | Linked corrective mission. Physical column retained; the domain mapper exposes it as canonical `correctiveMissionId` (deprecated equal alias `triageMissionId`). RESTRICT since the `0068` enforcement migration — Mission deletion cannot erase lifecycle history |
| `corroborating_pulse_ids` | TEXT | | JSON array of pulse IDs linked as corroborating evidence (compatibility projection; `finding_triage_evidence` is the authoritative membership store) |
| `admitted_by_triage_mission_id` | TEXT | | Bounded investigation Mission identity (ADR-0048; migration `0064`) |
| `admitted_by_investigation_task_id` | TEXT | | Exact Task whose live claim authorizes agent routing (claim-bound routing) |
| `recurrence_of_id` | TEXT | | Predecessor link; traversal defines the complete lineage |
| `legacy_lineage_repair_required` | INTEGER | NOT NULL DEFAULT 0 | Blocks automatic recurrence/agent mutation for ambiguous migrated lineage until a valid repair commits |
| `route_fingerprint` | TEXT | | Normalized immutable route fingerprint (excludes actor/timestamps/Mission version); replay wins before first-apply predicates |
| `activated_at/by_type/by_id`, `activation_cause`, `activation_release_id` | TEXT | | Activation attribution (`manual` or `release`; Release identity when cause is `release`) |
| `triaged_by_type/id`, `resolved_by_type/id`, `triaged_at`, `resolved_at`, `resolution_note` | TEXT | | Attribution fields mirroring `code_evidence_gaps` pattern |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' | JSON metadata |
| `created_at`, `updated_at` | TEXT | NOT NULL DEFAULT datetime('now') | Timestamps |

**Indexes:** `(habitat_id, status)`, `(habitat_id, bucket)`, `(pulse_id)`, `(habitat_id, cluster_key, finding_kind)` [dedup], `(triage_mission_id)`, `(admitted_by_triage_mission_id)`, `(admitted_by_investigation_task_id)`, `(recurrence_of_id)`, `(legacy_lineage_repair_required)`

**Enforced invariants (migration `0068_finding_triage_lifecycle_enforcement.sql`, applied only through the staged runner after a clean preflight attestation):**

- Partial UNIQUE `(habitat_id, cluster_key, finding_kind)` WHERE `status NOT IN ('resolved','wontfix')` — one ACTIVE lifecycle identity per habitat/cluster/kind (`idx_finding_triage_active_identity`).
- `pulse_id` FK converted CASCADE → RESTRICT — the source Pulse of a Finding cannot be deleted while referenced.
- Terminal rows are immutable at the command layer; recurrence creates a new row with `recurrence_of_id` lineage.

`triage_resolutions` gains the partial UNIQUE `(source, source_id)` WHERE `source = 'finding_triage'` (`idx_triage_resolutions_finding_source`, migration `0068`) — one Resolution Record per Finding. Cluster Resolution (`source='cluster_triage'`) is deliberately unchanged (ADR-0048 out-of-scope).

`finding_triage_evidence` FKs (finding + pulse) convert CASCADE → RESTRICT in `0068` — referenced Pulse or Finding deletion can no longer cascade away terminal evidence. The table also carries `habitat_id NOT NULL REFERENCES habitats(id) ON DELETE CASCADE` (added in `0064`/`0068` before release): habitat deletion cascades evidence cleanly (evidence rows sit later in `sqlite_master` than `finding_triage`, guaranteed by the `0068` rebuild order, so the evidence habitat-cascade fires before the RESTRICT chain), while direct Pulse/Finding deletion stays restricted. The `admitted_by_*` provenance columns are RESTRICT-referenced to `missions(id)`/`tasks(id)` (`0068`). Writers derive `habitat_id` from the Finding row (`appendEvidenceWithClient`) — it is never caller-supplied. Migration `0073` additionally enforces the pairing with a composite foreign key `(finding_triage_id, habitat_id) → finding_triage(id, habitat_id)` (parent unique index `idx_finding_triage_id_habitat`), so an evidence row can never reference one habitat while claiming another. All three rebuilds of this table (`0068`, `0073`) archive rows that cannot satisfy the replacement foreign keys into `finding_triage_evidence_orphans_*` tables rather than dropping them.

#### `triage_resolutions`

Unified resolution store for both cluster triage and finding triage, keyed by `cluster_key` for proactive historical matching.

**Source:** `packages/api/src/db/schema/triage.ts`
**Migration:** `0043_triage_resolutions.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `cluster_key` | TEXT | NOT NULL | The proactive-match key (normalized subject) |
| `skill_category` | TEXT | NOT NULL | Primary skill category |
| `source` | TEXT | NOT NULL | `cluster_triage` or `finding_triage` |
| `source_id` | TEXT | NOT NULL | Triage mission ID or finding_triage ID |
| `root_cause` | TEXT | | Free-text root cause analysis |
| `resolution` | TEXT | | Free-text fix description |
| `resolution_kind` | TEXT | | config_change, doc_clarification, code_fix, process_change, wontfix, other |
| `resolved_by_type/id`, `resolved_at` | TEXT | | Attribution |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' | JSON metadata |

**Indexes:** `(habitat_id, cluster_key)`, `(source, source_id)`

#### `triage_cluster_missions`

Lightweight junction table linking cluster triage missions to their `cluster_key` for active-triage suppression (loop guard 2).

**Source:** `packages/api/src/db/schema/triage.ts`
**Migration:** `0044_triage_cluster_missions.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `cluster_key` | TEXT | NOT NULL | The cluster's normalized subject |
| `mission_id` | TEXT | NOT NULL FK → missions(id) ON DELETE CASCADE | The triage mission |
| `status` | TEXT | NOT NULL DEFAULT 'open' | `open` or `resolved` |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | Creation timestamp |
| `resolved_at` | TEXT | | Resolution timestamp |

**Indexes:** `(habitat_id, cluster_key, status)`, `(mission_id)`

---

### Release-Aware Automation (v0.24.0)

The v0.24.0 "Cadence" release makes release shipping a first-class automation trigger. A new `releases` table records every detected release per habitat (single source of truth for classification, idempotency, and recorded release history), and two columns extend existing tables for release-type targeting and per-habitat activation control. Suffix-bearing prerelease rows introduced by #808 reuse this exact table without any schema change.

**Migrations:** `0047_finding_triage_target_release_type.sql`, `0048_releases.sql`, `0049_release_settings.sql`

#### `releases`

Durable record of every detected release per habitat (ADR-0030, amended by [ADR-0054](adr/0054-prereleases-recorded-inertly-typed-doors-step-1.md)). Single source of truth for (a) release-type classification — only a **final** row (`version` without `-`), the most recent prior final, is the classification baseline; prerelease rows never are, (b) idempotency — the exact `(habitat_id, version)` string keys uniqueness and idempotency, so `1.0.0-rc.1`, `1.0.0-rc.2`, and `1.0.0` are three distinct rows and replaying an existing prerelease string returns its first-writer row without reclassifying or overwriting it, and (c) history — `recentReleases` reads recorded rows of both kinds and the release-log pulse cites final rows. `version` is normalised at ingestion by stripping one leading `v`/`V` and dropping build metadata (`+...`) while **preserving any prerelease suffix exactly** (including case and dot-separated parts). The projected `Release.prerelease` boolean is derived from the stored `version` at read time (`isPreRelease(parseVersion(version))`) — **there is no `prerelease` column, no migration, and the schema index below is unchanged**. Record-only prereleases (typed doors in Step 1) have no activation epoch and run no release effects; final rows (including pre-cutover epoch-less finals) always count as shipped while a prerelease counts as shipped only with an activation epoch.

**Source:** `packages/api/src/db/schema/release.ts`
**Migration:** `0048_releases.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Release identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `version` | TEXT | NOT NULL | Version normalised with one leading `v`/`V` stripped and `+build` metadata dropped, keeping the exact prerelease suffix when present (e.g. `1.0.0-rc.1`, distinct from `1.0.0`) |
| `release_type` | TEXT | NOT NULL | Closed to `patch`, `minor`, or `major` (no fourth prerelease type; prerelease rows carry one of the three from caller type or final-only baseline) |
| `detected_by` | TEXT | NOT NULL | Provenance: `github_release_webhook`, `cicd_pipeline`, `cli`, `external`, or `api` |
| `release_notes` | TEXT | | Free-text release notes |
| `detected_at` | TEXT | NOT NULL DEFAULT datetime('now') | Detection timestamp |
| `metadata` | TEXT | NOT NULL DEFAULT '{}' | JSON; includes `classificationMethod` (`"caller"` or `"self"`) |

**Indexes:** `idx_releases_habitat_version` UNIQUE `(habitat_id, version)` [idempotency], `idx_releases_habitat_detected (habitat_id, detected_at)`

#### `finding_triage.target_release_type` (column)

Nullable TEXT column added by migration `0047_finding_triage_target_release_type.sql`, alongside the existing `target_release`. Holds a release-type tag (`patch`, `minor`, or `major`) for semver-type-targeted deferrals (ADR-0029). The cascading matcher treats `patch ⊂ minor ⊂ major`: a `patch` target promotes on any release, a `minor` target on `minor`/`major`, a `major` target only on `major`.

#### `habitats.release_settings` (JSON column)

Per-habitat release activation settings added via migration `0049_release_settings.sql`. Stores `{ autoPromote, releaseWorkflowName, requireVersionTag }` (type `ReleaseSettings`). Defaults: `autoPromote: true`, `releaseWorkflowName: "release"`, `requireVersionTag: true`; a NULL column resolves to defaults. Managed via `PATCH /habitats/:id` (`releaseSettings` field). `autoPromote` is the per-habitat arm of the two-layer kill switch — both it and the global `ORCY_RELEASE_AUTO_PROMOTE` env var must be true for the promotion loop to run; detection, recording, the retrospective pulse, and the `release.shipped` event fire regardless (ADR-0031). See [CONFIGURATION.md](CONFIGURATION.md).

#### `automation_delivery_action_checkpoints.idempotency_key` (column, no migration)

The column has existed since migration `0066` (before this restoration it was always inserted NULL and never updated). It now stores the pinned evaluated release intent for `release_assignment` action checkpoints: a versioned JSON document with the fields `v` (schema version, currently `1`), `taskId`, `assignedAgentId`, and `executionToken` (the evaluated task's token — `null` for a legacy NULL-token task), e.g. `{"v":1,"taskId":"<task-uuid>","assignedAgentId":"<agent-uuid>","executionToken":null}`, written from the EVALUATED `ctx.task` at first-checkpoint creation, BEFORE execution. Semantics: the first attempt's pin is immutable intent history — successor attempts of the same delivery reuse it, never refresh it (the release act-tx fences on the PINNED epoch); a legacy/crash-window pending row with a NULL pin is pinned by its next attempt from THAT attempt's evaluated context under a lease-fenced conditional first-writer-wins UPDATE; proved rows carry forward across successor generations with the pin verbatim; a malformed pin fails closed. No schema change was needed — the storage meaning of the existing nullable column changed.

---

### Learning Loop Ledger (implementation complete; release pending)

The Learning Loop v1 adds 8 ledger tables that own the complete extraction lifecycle: habitat-scoped policies, replay-safe logical work items, lease-fenced physical attempts, immutable cited findings with mutable CAS decision envelopes, polymorphic citations, server-derived scope refs, append-only human reviews, and at-most-once promotion records. All tables ship empty — the feature is dormant until wired. See [ADR-0044](adr/0044-learning-loop-ledger-citations-and-lineage.md) and [ADR-0045](adr/0045-learning-loop-authorization-and-privacy-propagation.md).

**Migration:** `0063_learning_loop_ledger.sql`

**Cascade design:** `habitat_id → habitats CASCADE` (no cross-Habitat orphans); `policy_id → learning_loop_policies SET NULL` (work history survives policy deletion); `work_item_id → extraction_work_items CASCADE` (attempts belong to work); `finding_id → extracted_findings CASCADE` (subordinate rows belong to the finding revision). Cross-chain provenance pointers (`first_attempt_id`, `last_seen_attempt_id`, `completed_by_attempt_id`, `parent_attempt_id`, `supersedes_*`, `lineage_root_id`, `derived_from_source_id`) are plain TEXT columns with NO FK constraint — they mirror the 0054 task-publication design. The habitat CASCADE chain ensures no orphan rows survive Habitat deletion; provenance referential integrity is enforced at the application layer.

#### `learning_loop_policies`

Habitat-scoped enrollment and schedule per extractor. One row per `(habitat_id, extractor_key)`. Enabled defaults to 0 (off); both the global `ORCY_LEARNING_LOOP_ENABLED` env var and the per-policy `enabled` flag must be true for extraction to run.

**Source:** `packages/api/src/db/schema/extraction.ts`
**Migration:** `0063_learning_loop_ledger.sql`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `extractor_key` | TEXT | NOT NULL | Extractor identifier |
| `enabled` | INTEGER | NOT NULL DEFAULT 0 | Per-policy enable flag (0 = off) |
| `source_types` | TEXT | NOT NULL DEFAULT '[]' | JSON array of allowed source type keys |
| `schedule` | TEXT | NOT NULL | Cron-style schedule expression |
| `window_seconds` | INTEGER | NOT NULL | Extraction window duration |
| `lookback_seconds` | INTEGER | NOT NULL | How far back to look from the window start |
| `min_confidence` | REAL | | Minimum confidence threshold for candidate findings |
| `min_sample_size` | INTEGER | | Minimum sample size threshold |
| `config` | TEXT | NOT NULL DEFAULT '{}' | JSON extractor config blob |
| `version` | INTEGER | NOT NULL DEFAULT 1 | Optimistic-concurrency version for CAS updates |
| `created_by_type` / `created_by_id` | TEXT | NOT NULL DEFAULT 'human' / NULL | Creation attribution |
| `created_at`, `updated_at` | TEXT | NOT NULL DEFAULT datetime('now') | Timestamps |

**Indexes:** UNIQUE `(habitat_id, extractor_key)`, `(habitat_id)`, `(habitat_id, enabled)`

#### `extraction_work_items`

One logical, replay-safe unit of extraction. The `logical_work_key` excludes delivery mode — a scheduled delivery and a manual `ensure` for the same window, extractor, policy, and boundary tokens converge on one work item. A `fresh_rerun` creates a new `rerun_generation` and a new logical key linked to the prior work via `supersedes_work_id`.

**Source:** `packages/api/src/db/schema/extraction.ts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `policy_id` | TEXT | FK → learning_loop_policies(id) ON DELETE SET NULL | Owning policy (null if deleted; work history survives) |
| `extractor_key` | TEXT | NOT NULL | Extractor identifier |
| `extractor_version` / `policy_version` | INTEGER | NOT NULL | Version snapshots at creation time |
| `window_from` / `window_to` | TEXT | NOT NULL | Extraction window bounds |
| `source_boundary_tokens` | TEXT | NOT NULL DEFAULT '{}' | JSON tokens identifying the source-set boundary |
| `logical_work_key` | TEXT | NOT NULL | Replay-safe dedup key (excludes delivery mode) |
| `delivery_mode` | TEXT | NOT NULL | `scheduled`, `manual`, or `boot_recovery` |
| `rerun_generation` | INTEGER | NOT NULL DEFAULT 0 | Increments on each fresh rerun |
| `supersedes_work_id` | TEXT | | Prior work item this one supersedes (fresh rerun) |
| `fresh_reason` | TEXT | | Human-supplied reason for a fresh rerun |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | Work item lifecycle state |
| `completed_by_attempt_id` | TEXT | | Winning attempt that completed this work item |
| `policy_snapshot` | TEXT | NOT NULL DEFAULT '{}' | Frozen schedule, window settings, source types, thresholds, extractor config, and dry-run intent |
| `created_at`, `updated_at` | TEXT | NOT NULL DEFAULT datetime('now') | Timestamps |

**Indexes:** UNIQUE `(logical_work_key)`, `(habitat_id, status)`, `(policy_id)`, `(habitat_id, extractor_key)`

#### `extraction_attempts`

One physical attempt to complete a work item. Lease-fenced: only the attempt holding the current `(lease_owner, lease_generation)` may write or complete. A stale fence returns a closed `fence_mismatch` outcome and changes nothing. Completion belongs only to the successful owned `running → terminal` transition.

**Source:** `packages/api/src/db/schema/extraction.ts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `work_item_id` | TEXT | NOT NULL FK → extraction_work_items(id) ON DELETE CASCADE | Parent work item |
| `attempt_no` | INTEGER | NOT NULL | Monotonic per-work-item attempt number |
| `parent_attempt_id` | TEXT | | Prior attempt this one continues (recovery) |
| `delivery_mode` | TEXT | NOT NULL | Inherited from the triggering run |
| `lease_owner` | TEXT | NOT NULL | Current lease holder identifier |
| `lease_generation` | INTEGER | NOT NULL | Fencing token for lease validity |
| `lease_expires_at` | TEXT | NOT NULL | Lease expiry timestamp |
| `source_snapshot` | TEXT | NOT NULL DEFAULT '[]' | JSON array of per-source diagnostics (sourceType, completeness, observationCount, warnings, watermarkAdvanced) |
| `status` | TEXT | NOT NULL DEFAULT 'running' | `running`, `succeeded`, `partial`, `failed`, `skipped` |
| `candidate_count` / `persisted_count` / `deduplicated_count` | INTEGER | NOT NULL DEFAULT 0 | Finding pipeline tallies |
| `error` | TEXT | | Error message on failure |
| `started_at` / `completed_at` | TEXT | | Attempt execution timestamps |
| `created_at`, `updated_at` | TEXT | NOT NULL DEFAULT datetime('now') | Timestamps |

**Indexes:** UNIQUE `(work_item_id, attempt_no)`, `(work_item_id, status)`, `(status, lease_expires_at)` [recovery scan], `(lease_owner, status)`

#### `extracted_findings`

Immutable content/evidence revision with a mutable CAS decision envelope. Content, cited source set, extractor identity, confidence, and completeness never mutate on an existing revision. The decision envelope (`status`, `decision_version`) is mutable only through CAS: two reviewers using one expected version yield one decision and one conflict. Same `fingerprint` plus `evidence_digest` increments recurrence only; changed evidence or content creates a new immutable revision linked through `(lineage_root_id, revision)` and `supersedes_finding_id`.

**Source:** `packages/api/src/db/schema/extraction.ts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `habitat_id` | TEXT | NOT NULL FK → habitats(id) ON DELETE CASCADE | Parent habitat |
| `first_attempt_id` / `last_seen_attempt_id` | TEXT | NOT NULL | Provenance to extraction attempts (no FK) |
| `lineage_root_id` | TEXT | NOT NULL | Root finding of the revision chain |
| `supersedes_finding_id` | TEXT | | Prior finding revision this one supersedes |
| `revision` | INTEGER | NOT NULL | Revision number within the lineage chain |
| `extractor_key` / `extractor_version` | TEXT/INTEGER | NOT NULL | Extractor provenance |
| `finding_type` | TEXT | NOT NULL | Categorical finding type |
| `subject` | TEXT | NOT NULL | Short finding title/summary |
| `body` | TEXT | NOT NULL | Full finding content |
| `structured_payload` | TEXT | | Optional JSON structured data |
| `confidence` | REAL | NOT NULL | Extractor confidence score (0–1) |
| `sample_size` | INTEGER | NOT NULL | Number of source observations contributing |
| `completeness` | TEXT | NOT NULL | Completeness assessment |
| `visibility_ceiling` | TEXT | NOT NULL | Most restrictive visibility class among sources |
| `fingerprint` | TEXT | NOT NULL | Content fingerprint for recurrence detection |
| `evidence_digest` | TEXT | NOT NULL | Evidence-set digest for recurrence detection |
| `status` | TEXT | NOT NULL DEFAULT 'proposed' | `proposed`, `accepted`, `rejected`, `superseded`, `withdrawn` |
| `decision_version` | INTEGER | NOT NULL DEFAULT 1 | CAS version for review decisions |
| `first_seen_at` / `last_seen_at` | TEXT | NOT NULL | First and most recent observation timestamps |
| `occurrence_count` | INTEGER | NOT NULL DEFAULT 1 | Times this fingerprint+evidence has been seen |
| `caveats` | TEXT | NOT NULL DEFAULT '[]' | JSON array of caveat strings |
| `created_at`, `updated_at` | TEXT | NOT NULL DEFAULT datetime('now') | Timestamps |

**Indexes:** UNIQUE `(habitat_id, extractor_key, extractor_version, fingerprint, evidence_digest)` [recurrence defender], UNIQUE `(lineage_root_id, revision)`, `(habitat_id, status)`, `(habitat_id, finding_type)`, `(fingerprint, evidence_digest)`, `(first_attempt_id)`

#### `extracted_finding_sources`

Polymorphic citations with read-time resolution. Each row stores `(source_type, source_id, source_version)` — a stable catalog-owned reference. Source version is empty for immutable sources. Resolvers batch by `source_type` and return `available`, `dangling`, `unauthorized`, or `changed`. A changed mutable source compares its current normalized digest with the stored `source_digest`.

**Source:** `packages/api/src/db/schema/extraction.ts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `finding_id` | TEXT | NOT NULL FK → extracted_findings(id) ON DELETE CASCADE | Parent finding |
| `source_type` | TEXT | NOT NULL | Catalog source type key |
| `source_id` | TEXT | NOT NULL | Source entity identifier |
| `source_version` | TEXT | NOT NULL DEFAULT '' | Source version (empty for immutable sources) |
| `role` | TEXT | NOT NULL | Citation role (e.g. `primary`, `supporting`) |
| `source_digest` | TEXT | | Normalized digest for mutable-source change detection |
| `occurred_at` | TEXT | | When the source observation occurred |
| `entity_refs` | TEXT | NOT NULL DEFAULT '[]' | JSON array of resolved entity references (task/mission IDs) |
| `completeness` | TEXT | NOT NULL DEFAULT 'complete' | Source resolution completeness |
| `visibility_class` | TEXT | NOT NULL | Visibility class contributed by this source |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | Creation timestamp |

**Indexes:** UNIQUE `(finding_id, source_type, source_id, source_version)`, `(finding_id)`

#### `extracted_finding_scope_refs`

Server-derived authorization/query scope. Scope refs (`scope_type: task | mission | domain`) are derived transactionally from successfully resolved cited-source entity refs. A Task ref also derives its owning Mission ref. A domain ref is created only when a source adapter explicitly projects that domain. Extractor payloads, free text, labels, and subject text never grant scope. Findings with no scope refs are human-only.

**Source:** `packages/api/src/db/schema/extraction.ts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `finding_id` | TEXT | NOT NULL FK → extracted_findings(id) ON DELETE CASCADE | Parent finding |
| `scope_type` | TEXT | NOT NULL | `task`, `mission`, or `domain` |
| `scope_id` | TEXT | NOT NULL | The task, mission, or domain identifier |
| `derived_from_source_id` | TEXT | NOT NULL | Citation row that established this scope (no FK) |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | Creation timestamp |

**Indexes:** UNIQUE `(finding_id, scope_type, scope_id)`, `(scope_type, scope_id)`

#### `extracted_finding_reviews`

Append-only human review decisions. Every decision uses `expectedDecisionVersion` CAS — two concurrent decisions with the same expected version yield one success and one 409. Accept and reject require a reason. Review history is append-only; the old revision remains queryable for audit.

**Source:** `packages/api/src/db/schema/extraction.ts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `finding_id` | TEXT | NOT NULL FK → extracted_findings(id) ON DELETE CASCADE | Parent finding |
| `decision` | TEXT | NOT NULL | `accept`, `reject`, `request_revision`, or `withdraw` |
| `reason` | TEXT | | Human-supplied reason (required for accept and reject) |
| `reviewer_type` / `reviewer_id` | TEXT | NOT NULL | Reviewer attribution |
| `expected_decision_version` | INTEGER | NOT NULL | CAS expected version supplied by the caller |
| `resulting_decision_version` | INTEGER | NOT NULL | New decision version after this decision |
| `resolved_citation_states` | TEXT | NOT NULL DEFAULT '[]' | JSON snapshot of citation states at decision time |
| `created_at` | TEXT | NOT NULL DEFAULT datetime('now') | Decision timestamp |

**Indexes:** `(finding_id)`, `(finding_id, created_at)`

#### `extracted_finding_promotions`

At-most-once destination promotion records. The successful promotion row — keyed to `(finding_id, destination_type, destination_key)` — is the permanent derivation record. It survives wiki link removal, page edits, and publication, permanently excluding the promotion target from future source batches. Promotion terminalization is lease-fenced like extraction attempts.

**Source:** `packages/api/src/db/schema/extraction.ts`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | TEXT | PK | Record identifier (UUID) |
| `finding_id` | TEXT | NOT NULL FK → extracted_findings(id) ON DELETE CASCADE | Parent finding |
| `destination_type` | TEXT | NOT NULL | Destination kind (v1: `wiki_draft` only) |
| `destination_key` | TEXT | NOT NULL | Destination-specific key |
| `status` | TEXT | NOT NULL DEFAULT 'pending' | `pending`, `succeeded`, `failed`, `superseded` |
| `idempotency_key` | TEXT | NOT NULL | Idempotency token for at-most-once guarantee |
| `lease_owner` | TEXT | NOT NULL | Current lease holder |
| `lease_generation` | INTEGER | NOT NULL | Fencing token |
| `target_type` / `target_id` / `target_version` | TEXT | | Produced destination entity reference |
| `consumed_finding_revision` | INTEGER | NOT NULL | Finding revision at promotion time |
| `error` | TEXT | | Error message on failure |
| `created_at`, `updated_at`, `completed_at` | TEXT | | Lifecycle timestamps |

**Indexes:** UNIQUE `(finding_id, destination_type, destination_key)`, `(status)`, `(target_id, status)`

---

### Restored Finding Triage Lifecycle (ADR-0048)

The restored lifecycle added storage in four additive migrations and enforcement in a staged fifth:

**Additive chain (no enforcement; watermarked through `0067`):**

- `0064_finding_triage_lifecycle_additive.sql` — nullable provenance/lineage/activation columns on `finding_triage` (see the table docs above); `finding_triage_evidence` (normalized Finding–Pulse evidence membership, authoritative); `finding_triage_lineage_repairs` + `finding_triage_lineage_baseline_evidence` (append-only offline repair audit ledger and evidence baselines); `migration_preflight_attestations` (database-local preflight attestation, below).
- `0065_triage_publication_occurrences.sql` — `triage_publication_occurrences`: first-writer-frozen canonical occurrence store. `id` is a versioned digest (`tpo-v1:<sha256(JCS(candidate_snapshot))>`); `snapshot_digest` is UNIQUE (the lifecycle/pulse snapshot identity — winner classification is via the persisted snapshot, never re-derived); the winner freezes the first rendered payload and the COMPLETE prepared Mission/Task/workflow aggregate (including `PreparedTemplateTask.templateKey`). Changing the prepared-aggregate serialization requires a new occurrence-version prefix, never an in-place mutation.
- `0066_automation_revision_inbox.sql` — immutable Automation rule revisions, the `(event_type, event_id)` event inbox, frozen revision sets, per-rule deliveries/generations, and per-action checkpoints for `release.shipped` handoff.
- `0067_release_projection_epochs.sql` — Release rows + immutable activation epochs (cap, eligible groups, exact linked Finding ids, eligibility digest) and per-projection completion rows. Pre-cutover Release rows (no epoch) replay as a documented no-op.

**Enforcement (`0068_finding_triage_lifecycle_enforcement.sql`, staged runner only):** the partial-unique/RESTRICT invariants documented under `finding_triage` above, guarded by a temporary-table `CHECK (anomaly_count = 0)` pattern that aborts the migration transaction BEFORE any table rebuild — no `RAISE()` in a bare SELECT.

- `0069`–`0074` — post-enforcement additive entries applied by the staged runner in Stage 2 (one-shot semantics): the automation completion outbox and proved-receipt CHECK (`0069`–`0070`), the legacy-proved checkpoint relabel (`0071`), the repair before-state digest (`0072`), and the composite foreign-key rebuilds for evidence-habitat and epoch-group-release pairing with orphan archives (`0073`–`0074`, plus the matching archive inside `0068`).

#### `migration_preflight_attestations`

Database-local attestation for staged enforcement. For `0068`, this records the versioned preflight immediately before enforcement. For `0090`, a row keyed `<migration>:<table.column>` records that column's guard outcome. NOT a fleet or operator-memory assertion. Keyed `(enforcement_migration_id, schema_version)`.

| Column | Type | Description |
|--------|------|-------------|
| `enforcement_migration_id` | TEXT | The `0068` migration tag, or the `0090` migration tag plus `:tasks.priority`-style column key |
| `schema_version` | TEXT | Schema watermark (`0067` for Finding Triage; `0089` for enum CHECKs) |
| `preflight_version` | TEXT | Preflight/guard version (`003` for Finding Triage; `001` for enum CHECKs) |
| `anomaly_query_digest` | TEXT | SHA-256 of the deterministic anomaly-query or guard-contract serialization |
| `clean` | INTEGER | 1 = safe/enforced; 0 = enforcement deferred for this migration or column |
| `anomaly_report` | TEXT | Machine-readable JSON: full preflight report for `0068`; stable code and column for a deferred `0090` guard, plus `orphanTable`/`orphanCount` evidence for archived Task Event orphans |
| `attested_at` | TEXT | Attestation time |

**Source:** `packages/api/src/db/schema/triage.ts` — **Migrations:** `0064`, `0068`, `0090`

---

## Schema Workflow

This section explains **how to edit the database schema** correctly. Read this before adding columns, tables, indexes, or constraints.

### Source of Truth

The Drizzle TypeScript schema files are the **single source of truth** for table,
column, and index declarations:

```
packages/api/src/db/schema/    ← Edit these files
├── index.ts                   ← Barrel export
├── habitat.ts                 ← Habitats, missions, columns, chat integrations, schedules
├── task.ts                    ← Tasks, events, comments, effort entries
├── agent.ts                   ← Agents, agent messages
├── user.ts                    ← Users, organizations, teams
├── cicd.ts                    ← Pull requests, pipeline events
├── code-evidence.ts           ← Code branches, commits, evidence, gaps
└── ...                        ← Other domain files (one per domain; see Schema Index)
```

Migration SQL files are **authored artifacts**, not throwaway generated outputs.
Routine schema changes go through `drizzle-kit generate` (which emits a new
`.sql` file + journal entry + snapshot). Released migration files are immutable
— never edit them after they have been applied to any database.

### Migration Architecture

The production migration chain is governed by `meta/_journal.json`. Its active
entries are:

| Entries | Tag examples | Role |
|---------|-------------|------|
| `0000_schema` | `0000_schema.sql` | **Frozen consolidated baseline.** Contains the full pre-consolidation schema as it existed at commit `09d24f4`. Never regenerated or replaced. |
| `0001`, `0002` | `0001_green_shadowcat`, `0002_purple_fallen_one` | Early post-baseline migrations, journaled normally. |
| `0027`–`0053` | `0027_pod_bridge` … `0053_plugin_quarantine_kind_safe_reset` | Post-consolidation migrations, each registered exactly once in dependency order. |
| `0054`–`0067` | `0054_task_publication.sql` … `0067_release_projection_epochs.sql` | Later hand-written semantic migrations (through the Finding Triage additive watermark). |
| `0068` | `0068_finding_triage_lifecycle_enforcement.sql` | **Staged enforcement entry** — applied only by the staged production runner after a clean versioned preflight attestation; its internal CHECK guard aborts any attempt to apply it without one. |
| `0069`–`0070` | `0069_automation_completion_outbox.sql`, `0070_automation_checkpoint_proved_receipt.sql` | Post-enforcement additive entries. The staged runner applies them in Stage 2 after `0068`. Tests skip `0068` by tag but still apply these. |
| `0071`–`0074` | `0071_automation_checkpoint_legacy_disposition.sql`, `0072_lineage_repair_before_state_digest.sql`, `0073_finding_evidence_habitat_composite_fk.sql`, `0074_epoch_group_release_composite_fk.sql` | Post-enforcement hardening entries (applied like `0069`–`0070`). `0071` relabels historically-proved checkpoints that 0070 coerced without a receipt (`failed:legacy_proved_no_receipt` — successor re-runs of these require an explicit operator acknowledgement). `0072` adds `finding_triage_lineage_repairs.before_state_digest` so exact repair replay verifies against the recorded digest instead of mutable current state. `0073` rebuilds `finding_triage_evidence` with a composite `(finding_triage_id, habitat_id)` foreign key backed by a parent unique index; `0074` does the same for `release_activation_epoch_groups (epoch_id, release_id)`. Both rebuilds archive any row that cannot satisfy the replacement foreign keys into an explicit `*_orphans_*` table instead of dropping it (the `0068` evidence rebuild archives the same way). |
| `0075` | `0075_habitat_lifecycle_settings.sql` | Adds `habitats.lifecycle_settings` (per-habitat lifecycle settings blob; NULL = defaults) for the task transition budget. |
| `0076` | `0076_webhook_delivery_leases.sql` | Webhook retry restoration: adds the `lease_owner` / `lease_fence` / `lease_expires_at` ownership columns to `webhook_deliveries` and backfills `next_retry_at = created_at` for every pending row with NULL `next_retry_at`. **Operator note:** the backfill makes the entire accumulated pending backlog due at once. After upgrade the retry worker scans up to 50 rows per tick: enabled, valid, eligible rows retry (bounded by the 3-reservation budget per row); disabled, missing-subscription, malformed, or already-exhausted rows receive their terminal disposition without a send. Legacy rows keep their existing `attempts` accounting; unknown historical outcomes are not reconstructed. |
| `0077` | `0077_notification_push_epoch.sql` | Notification V2 push restoration: creates `notification_delivery_channel_states` (per-(delivery, channel, destination) unit state machine), adds `notification_deliveries.push_epoch` with column-level DEFAULT `'restored'` and backfills every pre-existing row to `'legacy'` in the same migration (atomic cutover; the upgrade sends only new notifications), inserts one terminal `backlog_not_attempted` unit per non-terminal legacy delivery (fixed disposition; statuses/timestamps/attempts untouched), and adds the nullable `notification_delivery_attempts.destination_id` unit linkage. **Operator note:** pre-existing deliveries are never pushed after the upgrade — a legacy `pending` inbox stays readable and carries the not-attempted evidence unit; only post-upgrade notifications are pushed. |
| `0078` | `0078_task_execution_token.sql` | Execution token (claim-epoch identity): adds nullable `tasks.execution_token` and `daemon_sessions.execution_token`. A fresh uuid is minted inside each successful claim transaction by the claim authority; the daemon session created in the same transaction carries the same token. Every ownership-ending writer (release, remote release ×2, agent delete bulk reset, import reset, fail, retry reset, escalation, approve, done) clears it to NULL. **Rejection is the exception:** `reject` deliberately PRESERVES the token as the still-assigned owner's continuation token, while clearing the `last_failure_event_id` / `last_release_event_id` provenance pointers. The owner's subsequent rework start on that `rejected` row mints the next epoch in the same atomic write (a `claimed` row instead preserves its token byte-identically). Submit/start/delegation-offer also preserve it. This lifecycle behavior lives in the task state machine, not in this migration — `0078` only adds the two nullable columns. **No backfill** — pre-migration claimed tasks are not epoch-bound (legacy limitation). Token absence itself triggers no recovery: the existing stale-agent cleanup still applies only under its normal eligibility (agent stale past the heartbeat window with the task as its current task), and any later successful claim mints a token normally. |
| `0079` | `0079_effect_receipts.sql` | Durable failure-effect receipts: creates `effect_receipts` / `effect_receipt_targets` / `effect_receipt_attempts` / `effect_receipt_admin_actions`; adds `tasks.last_failure_event_id` (failure-provenance pointer CAS'd by retry/escalation consumers), `task_events.execution_token` (immutable epoch stamp on failed events), `failure_contexts.source_event_id` (conditional per-event capture, at-most-once via partial unique), and `plugin_runs.dispatch_key` + `lease_token` / `lease_expires_at` / `signals_committed_at` (event-keyed detector dispatch units with lease-token attempt generations and the set-once composer marker; partial unique on `dispatch_key`). All new columns nullable, all uniqueness on the new columns via partial indexes — **zero legacy row rewrite**. Receipt/target state is updated during delivery and requeue; no time-based retention cleanup or manual receipt-delete API exists — attempt/admin history is append-only while the habitat exists, and habitat deletion cascades all four tables (scanner delegation's ownership EXISTS check depends on them while the habitat exists). |
| `0080` | `0080_task_release_pointer.sql` | Release-provenance pointer: adds nullable `tasks.last_release_event_id` + `idx_tasks_last_release_event`. Written by the release act-tx (`releaseTaskWithEffects`); fenced by the receipt-path gates consumer for release spawn/gate mutation and cleared by the ownership/lifecycle reset paths (claim mints, releases, terminal writes, retry/escalation resets, agent-delete bulk reset, import execution-state reset). Additive only, no legacy row rewrite; independent stream from `last_failure_event_id` (0079). |
| `0081` | `0081_chat_speaker_mappings.sql` | Chat review decisions through the canonical lifecycle: adds nullable `chat_integrations.provider_workspace_id` (existing NULL rows stay push-only) and the `chat_speaker_mappings` table — explicit workspace-scoped provider-speaker → local-user attribution with UNIQUE(integration, workspace, speaker), habitat FK CASCADE, integration FK CASCADE, local-user FK RESTRICT. Hand SQL + Drizzle parity (`chatSpeakerMappings` in `db/schema/habitat.ts`); FK delete semantics pinned on the production better-sqlite3 driver by `chatSpeakerMappingFk.test.ts`. |
| `0082` | `0082_task_review_safety.sql` | Durable review safety: creates `task_review_requirements` (one row per Task; complete per-state CHECK matrix across `uncaptured`/`legacy_unknown`/`known_zero`/`required`, typed-claimant pairing, `approved_generation = review_generation` proof equality, override-scoped effective counts), append-only `task_review_snapshots` (UNIQUE `(task_id, review_generation)` — one immutable winning-rule + winning-task evidence row per successful-claim generation), append-only `task_review_decisions` (typed generation/round-tagged reviewer decisions; no FK to `task_reviewers`), and append-only `task_review_overrides` (human resolution/relaxation evidence). In-migration classifier gives EVERY pre-existing Task a legal row without inventing review history: demonstrably never-claimed pending → `uncaptured`; everything else (all approved/done/failed, active assignments, ambiguous pending) → sticky `legacy_unknown` with typed custody only where exactly one assignment column is set, NULL floors, no approval proof. |
| `0083` | `0083_role_foundation_governance.sql` | Role foundation storage: creates `governance_scopes` (PK `(scope_kind, scope_id, incarnation)`; partial unique keeps at most one materialized active incarnation (a live, never-materialized scope reads as virtual until first mutation); positive incarnation/version CHECKs), `role_definitions` (namespace kind/scope/incarnation with builtin/team/habitat CHECK pairing; custom active-name partial unique per namespace incarnation; built-in separate `is_builtin = 1` unique; retired rows retained, name reuse creates a new id), `role_revisions` (immutable insert-only permission revisions — BEFORE UPDATE/DELETE triggers `role_revisions_no_update`/`role_revisions_no_delete` RAISE(ABORT); UNIQUE `(definition_id, ordinal)` and `(definition_id, id)`), `role_assignments` (typed principal/definition/revision/scope columns, active/revoked state with object version, human issuer FK `users` RESTRICT, optional decision-time expiry; partial unique on the active grant tuple; composite FK `(definition_id, revision_id)` → `role_revisions(definition_id, id)`), and `governance_audit` (append-only through managed writers; no FKs to live resource tables). Adds `habitats.owner_user_id` TEXT NULL FK `users` RESTRICT with insert/update triggers enforcing owner/team exclusivity (no backfill — legacy personal Habitats start unowned), and `review_rules.version` INTEGER NOT NULL DEFAULT 1 (incremented by command-service and repository updates; optional `expectedVersion` on review-rule PATCH/DELETE rejects stale supplied expectations while omission retains legacy last-write-wins). Seeds fixed-ID immutable built-ins: `builtin-role-coordinator` (`Coordinator`, `["review.configure","review.assign"]`) and `builtin-role-review-coordinator` (`Review Coordinator`, `["review.assign"]`) with revision-1 rows, via idempotent INSERT…SELECT WHERE NOT EXISTS. |
| `0084` | `0084_scheduled_occurrence_history.sql` | Adds non-FK whole-history entitlement summaries, the nonunique schedule/ordinal index, exact legacy backfill, normal-DML maintenance triggers, and sticky conflict invalidation for every affected schedule. No occurrence or due-pointer rewrite; migration work scales with retained history. |
| `0085` | `0085_notification_monitor_query_indexes.sql` | Adds nonunique covering indexes for the admin monitor: attempt chronology, channel chronology, and exact delivery/Habitat lookup. Retains the complete-query fallback and all existing indexes; index construction scales with retained history and adds ongoing write/storage cost. |
| `0086` | `0086_mission_dependencies_source_fk.sql` | Source-side foreign key on `mission_dependencies.mission_id` → `missions(id)` ON DELETE CASCADE (symmetric with the existing `depends_on_id` cascade; closes the dangling source-edge gap — mission deletion previously left owned edges behind forever). Table rebuild via the archive-then-mirror pattern: rows with a missing endpoint Mission are preserved in `mission_dependencies_orphans_0086` (normally empty; anything captured needs explicit remediation) and excluded from the mirrored copy, so no replacement key can abort the rebuild. Drizzle parity via `missionDependencies` in `db/schema/habitat.ts`; archive/copy/cascade proven by `missionDependencySourceFk.test.ts` on the production better-sqlite3 driver. |
| `0087` | `0087_notification_delivery_cadence.sql` | Notification delivery cadence: additive notification_deliveries.cadence (TEXT NOT NULL DEFAULT 'immediate') persists each delivery's resolved cadence at enqueue; digest grouping unions the persisted cadence with recipient-specific subscription cadences. No table, index, or further column was added; hand-authored .sql with a hand-appended journal entry per the post-0053 convention (no per-migration snapshot). |
| `0088` | `0088_notification_delivery_cadence_index.sql` | Digest-cadence source lookup index: adds the covering index `idx_notification_deliveries_digest_cadence(cadence, status, habitat_id, recipient_type, recipient_id)` so the digest candidate query filters on the `(cadence, status)` prefix and groups the `(habitat, recipient)` columns without touching the table. Index-only — no column or table change; Drizzle parity via the `notificationDeliveries` index in `db/schema/notification.ts`; covering-plan behavior pinned by `notificationDeliveryQuery.test.ts`. |
| `0089` | `0089_user_role_default_editor.sql` | Changes `users.role` from `DEFAULT 'admin'` to `DEFAULT 'editor'`. Existing roles are backed up and restored unchanged; only the role column is replaced, leaving the `users` table and inbound foreign keys intact. New rows that omit a role are editors unless explicitly elevated. |
| `0090` | `0090_documented_enum_check_constraints.sql` | Adds physical domain CHECKs to `tasks.priority`/`status`, `agents.type`/`status`, `team_members.role`, `users.role`, and `task_events.actor_type`, preserving every legacy value. Five columns use independent 0089-style swaps; `agents.type` uses a nullable re-add whose CHECK explicitly enforces both `IS NOT NULL` and its domain (no default added, physical `notnull=0` by SQLite necessity); zero-inbound-FK `task_events` alone is rebuilt last with full row/index preservation; legacy orphaned Task Events are first preserved in `task_events_orphans_0090` by an idempotent separately committed archive step and excluded from the mirrored copy, with their inventory recorded in the attestation. Each column has its own transaction and zero-anomaly guard: dirty data persists an `ENUM_CHECK_ENFORCEMENT_DIRTY` attestation and withholds only that column's enforcement while clean columns commit. The migration ledger entry is recorded only after all seven CHECKs exist, so remediation + restart retries pending columns without repeating completed swaps. Raw `initTestDb()` builds exclude this guarded migration by tag; production-driver tests prove enforcement and child-row preservation. |
| `0091` | `0091_daemon_stop_intent.sql` | Adds nullable `daemon_instances.stop_intent` for durable in-process stop ordering. If an earlier enforcement migration is deferred, this migration remains pending; Stop refuses until the blocker is repaired. |
| `0092` | `0092_mission_only_template_receipts.sql` | Adds committed identities for explicitly keyed zero-Task template applications. Receipt insertion shares the aggregate publication transaction. Existing rows are not backfilled. A receipt survives deletion of the published Mission so the same key cannot publish another aggregate. |
| `0093` | `0093_automation_event_approval.sql` | Adds nullable `automation_rules.approved_event` for the current affected trigger. Existing rows start with `NULL` and need explicit approval before newly forwarded events can run their actions. |
| `0094` | `0094_audit_export_artifact_identity.sql` | Adds nullable `audit_export_schedules.last_scheduled_for` and `audit_export_schedules.last_export_path` to record the executed due occurrence and relative artifact path of the latest scheduled export run without rewriting existing rows. |
| `0095` | `0095_human_session_version.sql` | Adds `human_session_versions` and the password-update and account-deletion triggers. Tokens issued by earlier releases continue working for accounts at version zero until the token expires or the account changes its password. |
| `0096` | `0096_notification_failed_retention_backfill.sql` | One-time data backfill, no schema change: every `notification_deliveries` row that is `failed` with a NULL `clear_after` and whose `updated_at` is exactly the `toISOString()` spelling `YYYY-MM-DDTHH:MM:SS.sssZ` gets `clear_after = updated_at`, which on a row that is still failed is its terminal-failure time. The match requires both that fixed shape and length and a `strftime` round trip, so impossible dates that SQLite's date parser rolls forward (such as `2023-02-29` or `24:00:00`) are excluded. No other column, status, anchor or row is written, and no instant is taken from `created_at` or events. **Operator note:** a failed row whose `updated_at` has another spelling — the space-separated `datetime('now')` form, a malformed value, or literal default text — keeps its NULL anchor, is never selected by the scheduled sweep, and still leaves admin clearance as its removal path. A newly anchored row clears at the first daily sweep that falls `failed_clear_after_days` or later after its failure time, so a Habitat holding more than 100 eligible failed deliveries drains at the sweep's existing bound of 100 per Habitat per daily run. A Habitat with no retention policy or with `failed_clear_after_days` set to 0 sweeps nothing, exactly as before. |
| `0097` | `0097_habitat_gate_failure_indexes.sql` | Habitat-led composite indexes on raw columns, index-only (no table, column, writer, or stored timestamp change): adds `idx_workflow_gates_habitat_created(habitat_id, created_at)` and `idx_workflow_gates_habitat_type_satisfied(habitat_id, gate_type, satisfied)` on `task_workflow_gates`, and `idx_failure_contexts_habitat_failed(habitat_id, failed_at)` on `failure_contexts`, so `getWorkflowMetrics`'s windowed statements and `workflowGateStore.findActiveSignalGates` / `findActiveAutomationGates` narrow by Habitat on both drivers. Query plans pinned by `workflowMetricsQueryPlans.test.ts`. |
| `0098` | `0098_task_gate_indexes.sql` | Task-led composite indexes on raw columns, index-only (no table, column, writer, or stored timestamp change): adds `idx_workflow_gates_upstream_type_satisfied(upstream_task_id, gate_type, satisfied)` and `idx_workflow_gates_downstream_satisfied(downstream_task_id, satisfied)` on `task_workflow_gates`, so `workflowGateStore.findActiveLifecycleGates`, `failureEffects.freezeOnFailGateIds` / `releaseEffects.freezeOnFailGateIds`, `workflowService.redeemOneContext`'s gate read, and `taskQueries.getTasksByHabitatId`'s `hasUnmetWorkflowGates` filter narrow by Task on both drivers. Query plans pinned by `workflowTaskGateQueryPlans.test.ts`. |
| `0099` | `0099_failure_context_recovery_index.sql` | Recovery-task-led composite index on raw columns, index-only (no table, column, writer, or stored timestamp change): adds `idx_failure_contexts_recovery_resolved(recovery_task_id, resolved_at)` on `failure_contexts`, so `workflowService.handleRedemptionIfNeeded` narrows by recovery Task on both drivers. Query plan pinned by `workflowTaskGateQueryPlans.test.ts`. |
| `0100` | `0100_skill_signal_canonical_identity.sql` | Skill canonical identity over compact hash key: adds nullable `habitat_skill_signals.canonical_identity` with **no backfill and no legacy row rewrite**, drops `idx_hskill_signals_habitat_cluster_unique(habitat_id, cluster_key)`, and creates partial unique `idx_hskill_signals_habitat_canonical_unique(habitat_id, canonical_identity) WHERE canonical_identity IS NOT NULL`. Distinct canonical identities whose 32-bit `cluster_key` hashes collide coexist as separate rows; legacy rows start with `canonical_identity = NULL` and are matched at runtime only by proven retained text (verifiable repeats bind `canonical_identity`), never by `cluster_key` alone. Marked `"requires-schema"` in `ENUM_CHECK_SUCCESSOR_COMPATIBILITY` so deferred `0090` enforcement withholds normal boot until applied. Hand-written `.sql` + journal entry per post-`0053` convention (no per-migration snapshot). |
| `0101` | `0101_mission_transition_outbox.sql` | Durable Mission transition direct-SSE outbox: creates `mission_transition_outbox` (stable UUID `id` surfaced as `data.eventId`, `habitat_id`/`mission_id` plain NOT NULL TEXT without declared FKs per `mission_events` convention, `event_type` restricted in Drizzle enum to `mission.status_changed`/`mission.moved`/`mission.progress`, JSON `payload` holding base `data` without `eventId`, `attempts` DEFAULT 0 NOT NULL, nullable `last_error` and `acknowledged_at`, ISO `created_at`) plus non-unique indexes `idx_mission_transition_outbox_mission_pending(mission_id, acknowledged_at)` and `idx_mission_transition_outbox_habitat_ack(habitat_id, acknowledged_at)`. FIFO is insertion (`rowid`) order. **No historical backfill** — pre-existing `mission_events` rows are never read or copied. Marked `"requires-schema"` in `ENUM_CHECK_SUCCESSOR_COMPATIBILITY` because post-`0101` Mission writes enqueue outbox rows inside their atomic unit and normal boot starts the drain worker (mirrors `0100` precedent). Hand-written `.sql` + journal entry (no per-migration snapshot); Drizzle parity via `missionTransitionOutbox` in `db/schema/habitat.ts`; semantics in [ADR-0055](adr/0055-mission-transition-broadcast-outbox.md). |

The gap `0003`–`0026` is **intentional**. Those migrations were consolidated
into `0000_schema.sql` at the boundary commit and are deliberately NOT in the
journal. Legacy SQL files with those numbers (`0003_pulse_v2_scope.sql`,
`0004_project_insights.sql`, …, `0026_drop_duplicate_unique_indexes.sql`) still
exist on disk but are ignored by production `migrate()`. Similarly,
`0001_pulse.sql` and `0002_task_labels.sql` are legacy files superseded by the
journaled `0001_green_shadowcat.sql` and `0002_purple_fallen_one.sql`.

**Snapshot lineage** (`meta/*_snapshot.json`): `0000_snapshot.json`,
`0001_snapshot.json`, `0002_snapshot.json`, and `0053_snapshot.json`. The
`0053_snapshot.json` is the latest — it represents the full schema state after
all migrations through 0053 and serves as Drizzle's diff baseline for the next
`drizzle-kit generate`.

### Staged Production Migration Runner (0068 + 0090 enforcement protocols)

The one-shot production call to Drizzle `migrate()` is replaced (in
`packages/api/src/db/stagedMigrations.ts`) by a journal/hash/timestamp-compatible
staged runner.

1. **Stage 1** — when `0068` is pending, applies and commits every pending
   journal entry through the declared additive watermark
   (`0067_release_projection_epochs`). Ledger rows are written exactly like
   Drizzle does: `(sha256(raw SQL), journal when)`.
2. **Finding Triage preflight gate** — runs the versioned preflight
   (`services/findingTriagePreflight.ts`, version `003`) and writes a
   database-local attestation. Only blocking uniqueness collisions stop
   enforcement; advisory diagnostics never block. Dirty data persists
   `TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY`; every later entry then stays
   pending, the runner reports the deferral, and the API boots recovery-only
   (ADR-0053: liveness served, readiness `503`, normal operation refused, no
   workers or plugins) until remediation and restart.
3. **Finding Triage enforcement** — applies `0068` and the entries before
   `0090` in one transaction. The `0068` SQL re-verifies its attestation and
   anomaly counts through a temporary-table zero-anomaly CHECK, including
   against anomalies introduced after the attestation.
4. **Per-column enum CHECK enforcement** — executes each marked `0090`
   section in its own `BEGIN IMMEDIATE` transaction. A dirty column rolls
   back at its zero-anomaly guard or checked restore, persists
   `ENUM_CHECK_ENFORCEMENT_DIRTY`, and does not block clean columns. Already
   committed CHECKs are skipped on restart. The `0090` ledger row is written
   only after all seven CHECKs exist. Until then, `0090` and every successor
   remain pending in journal order. The missing CHECK alone permits normal
   service. Readiness depends on what the running version needs from the
   withheld successors.

`ENUM_CHECK_SUCCESSOR_COMPATIBILITY` in `stagedMigrations.ts` records the
review of each successor against the schema available while `0090` is withheld.
`0091` has a legacy fallback for daemon reads, registration, and heartbeats,
and durable Stop returns a targeted `503` without the intent column. `0092`
supplies mission-only template receipts, `0093` supplies Automation event approval,
`0094` supplies audit export artifact identity, and `0095` supplies human session
version storage. The running API requires these schemas. `0096` only backfills
failed-delivery retention anchors and needs none: while it stays pending those
rows keep behaving as before, so it never requires recovery-only service. `0097`
only adds indexes on existing columns of `task_workflow_gates` and
`failure_contexts`: while it stays pending those reads keep their prior plans
and results, so it never requires recovery-only service. `0098` only adds
indexes on existing columns of `task_workflow_gates`: while it stays pending
those reads keep their prior plans and results, so it never requires
recovery-only service. `0099` only adds an index on existing columns of
`failure_contexts`: while it stays pending `handleRedemptionIfNeeded` keeps its
prior plan and results, so it never requires recovery-only service. If any
required or unreviewed successor stays pending, the API
boots recovery-only with `ENUM_CHECK_ENFORCEMENT_DIRTY`. A restart after repair
finishes `0090` first, then applies the pending successors in order.

The production migration suite requires a compatibility review for every journal
entry after `0090`. On adding a migration, trace the running code's consumers and
record whether startup, workers, and request handlers can use the deferred schema.

Preserved semantics: legacy `__migrations` ledger bridging, prerelease marker
reconciliation, strictly increasing journal `when` timestamps recorded as
`created_at`, `sha256(raw SQL)` hashes, workspace/compiled folder resolution,
per-stage/column transaction atomicity, and current-schema startup no-op. A
raw one-shot `migrate()` against `0068` without an attestation aborts at its
CHECK guard by design. Remediation runbook: see
[TROUBLESHOOTING.md](TROUBLESHOOTING.md).

### File Types and What They Mean

| File | Purpose | Edit? |
|------|---------|-------|
| `packages/api/src/db/schema/*.ts` | Schema definitions (tables, columns, indexes, FKs) | **YES** — this is where you make changes |
| `packages/api/drizzle/0000_schema.sql` | Frozen consolidated baseline (full schema snapshot at consolidation boundary) | **No** — immutable; never regenerated |
| `packages/api/drizzle/00NN_*.sql` (journaled) | Active production migrations applied in journal order by `migrate()` | **No** — immutable once applied |
| `packages/api/drizzle/00NN_*.sql` (legacy, unjournaled) | Pre-consolidation files (`0001_pulse`, `0002_task_labels`, `0003`–`0026`); consolidated into `0000_schema` | **No** — historical artifacts, not in the journal |
| `packages/api/drizzle/meta/*_snapshot.json` | Drizzle diff baselines (latest is `0053_snapshot.json`) | **No** — managed by `drizzle-kit generate` |
| `packages/api/drizzle/meta/_journal.json` | The ordered migration authority for the production runner and SQL.js test schema | **No** — managed by `drizzle-kit generate`; hand-repair is documented in code comments only |

### Database Initialization Paths

The schema is materialized through two distinct code paths in
`packages/api/src/db/index.ts`:

| Path | Function | What runs |
|------|----------|-----------|
| **Test databases** | `initTestDb()` | The SQL.js schema builder replays `meta/_journal.json` in entry order, ignoring unjournaled files and excluding guarded `0068` and `0090` by tag. It splits SQL on `--> statement-breakpoint` and retains the fallback for SQL.js builds without FTS5. Uses the `sql.js` WASM driver on an in-memory DB. |
| **Production databases** | `initDb()` | The staged runner reads `meta/_journal.json` in `when`-timestamp order and tracks applied state via `__drizzle_migrations`, including the `0068` preflight gate and independent `0090` column transactions. A legacy `__migrations`-ledger bridge and prerelease 0053 marker reconciliation run first on every boot. Uses `better-sqlite3` on a file. |

This split is intentional. Test DBs get the fastest possible setup from the
pre-built baseline. Production DBs get safe, ordered, data-preserving migrations
driven by the journal authority.

### How to Add a Column

**Example: add a `priority` column to `webhook_subscriptions`**

1. **Edit the Drizzle schema file** (`packages/api/src/db/schema/webhook.ts` or wherever the table lives):

```typescript
export const webhookSubscriptions = sqliteTable(
  "webhook_subscriptions",
  {
    // ... existing columns ...
    priority: text("priority", { enum: ["low", "medium", "high"] })
      .notNull()
      .default("medium"),
  },
  (table) => [
    // ... existing indexes ...
  ],
);
```

2. **Generate the migration**:

```bash
cd packages/api
pnpm drizzle-kit generate --name add_webhook_priority
```

This creates the next migration SQL file (e.g., `0054_add_webhook_priority.sql`),
appends a journal entry to `meta/_journal.json`, and generates a new snapshot in
`meta/`. Review the emitted SQL, journal entry, and snapshot before committing.

3. **Update the schema validation test** if column/index counts changed:

```typescript
// packages/api/src/test/schemaValidation.test.ts
it("contains exactly 64 tables", () => {
  expect(createTables.length).toBe(64);
});

it("has 171 indexes including unique indexes", () => {
  expect(createIndexes.length).toBe(171);
});
```

4. **Run tests and the production-migration gate**:

```bash
pnpm --filter @orcy/api test
pnpm -r typecheck
pnpm lint
pnpm --filter @orcy/api test:production-migration
```

### How to Add an Index

Indexes are added at the **table level** using the second argument to `sqliteTable`:

```typescript
export const tasks = sqliteTable(
  "tasks",
  {
    // ... columns ...
  },
  (table) => [
    index("idx_tasks_new_column").on(table.newColumn),
    // ... other indexes ...
  ],
);
```

**Important:** Always declare indexes in the Drizzle schema so `drizzle-kit generate` includes them in the emitted migration SQL. Adding an index only to a hand-edited migration file without a corresponding schema declaration will cause future `drizzle-kit generate` runs to emit a spurious diff.

### How to Add a Foreign Key

Use `.references()` on the column:

```typescript
userId: text("user_id")
  .notNull()
  .references(() => users.id, { onDelete: "cascade" }),
```

**To remove a physical FK constraint while keeping the column** (e.g., for mission_events where you want to preserve events on delete), omit `.references()`:

```typescript
missionId: text("mission_id").notNull(),  // No FK, but column still exists
```

### How to Modify a Column (Rename, Change Type)

SQLite has limited `ALTER TABLE` support. For column renames, the migration uses the table-rebuild pattern:

```sql
CREATE TABLE `table_new` (
  -- new schema
);
INSERT INTO `table_new` SELECT ... FROM `table`;
DROP TABLE `table`;
ALTER TABLE `table_new` RENAME TO `table`;
```

`drizzle-kit generate` produces this pattern automatically. Just edit the Drizzle schema and generate a new migration.

### Verification Checklist

Before committing schema changes:

- [ ] Drizzle schema TS files updated
- [ ] `drizzle-kit generate` produces a migration with no errors
- [ ] Emitted SQL, journal entry, and snapshot reviewed (SQL uses `--> statement-breakpoint` between statements; journal `when` is strictly increasing)
- [ ] `schemaValidation.test.ts` updated if counts changed
- [ ] `pnpm --filter @orcy/api test` passes
- [ ] `pnpm -r typecheck` passes
- [ ] `pnpm lint` passes
- [ ] `pnpm drizzle-kit check` passes (snapshot format validation — necessary but not sufficient)
- [ ] `pnpm --filter @orcy/api test:production-migration` passes (the real production-driver gate; see [CONTRIBUTING.md — Production-migration safety](../CONTRIBUTING.md#production-migration-safety))

### Common Mistakes

| Mistake | Why it's wrong | Fix |
|---------|----------------|-----|
| Regenerating or replacing `0000_schema.sql` | It is a frozen consolidated baseline; overwriting it breaks the production migration chain | Generate a new `NNNN_*.sql` migration via `drizzle-kit generate` instead |
| Editing a released migration SQL file | Production DBs track applied hashes; editing changes the hash and can strand markers or cause re-application | Write a new migration instead |
| Adding an index only in a migration file (not the Drizzle schema) | Future `drizzle-kit generate` runs emit a spurious diff | Declare `.index()` in the Drizzle schema table definition |
| Deleting `drizzle/meta/` snapshots or `_journal.json` | `drizzle-kit generate` needs the latest snapshot to diff; production `migrate()` needs the full journal | Keep all snapshots and the journal intact |
| Replacing `_journal.json` with a fresh single-entry journal | Recreates the production journal gap — all post-consolidation migrations become invisible to `migrate()` | Never overwrite the production journal; add entries only via `drizzle-kit generate` |
| Adding `.references()` to mission_events | Deletes events on mission delete | Omit `.references()` to preserve events |

### Snapshot and Journal Integrity

The `drizzle/meta/` directory — snapshots (`*_snapshot.json`) and
`_journal.json` — is the production migration authority. **Never overwrite
`_journal.json` with a freshly generated one.** Drizzle's `migrate()` reads
only the journal to decide which migrations to apply; a single-entry journal
would make every post-consolidation migration (0027–0053) invisible and
silently break production upgrades. This is the exact defect the journal-integrity repair fixed.

If a snapshot file goes missing or corrupt (e.g., after a botched merge):

1. Do NOT regenerate the entire `meta/` directory. The journal and all other
   snapshots must be preserved.
2. Identify the missing snapshot by its corresponding journal entry tag.
3. Use `drizzle-kit generate` from the workspace — if the latest snapshot is
   intact, it will produce a clean no-op diff. If the latest snapshot is the
   one missing, `drizzle-kit generate` will emit a new one representing the
   current schema state.
4. Verify with `pnpm drizzle-kit check` (format consistency) and
   `pnpm --filter @orcy/api test:production-migration` (the real
   production-driver gate).

If the journal itself is damaged, recovery requires hand-repair guided by the
code-level documentation in `packages/api/src/db/index.ts` (the migration
runner / journal-integrity repair comments). There is no safe
automated `drizzle-kit` command that can
reconstruct a multi-entry production journal from scratch.
