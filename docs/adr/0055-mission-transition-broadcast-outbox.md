# Durable Mission transition broadcast outbox (direct SSE core)

Status: accepted · 2026-12-24

Part of the [Issue #824](https://github.com/waterworkshq/orcy/issues/824) Mission delivery umbrella (this batch is [Issue #902](https://github.com/waterworkshq/orcy/issues/902), building on [Issue #901](https://github.com/waterworkshq/orcy/issues/901)'s atomic Mission units). Consumer handoff dedupe ([#903](https://github.com/waterworkshq/orcy/issues/903)) and any future operator requeue surface ([#900](https://github.com/waterworkshq/orcy/issues/900)) are separate children; #824 remains the human-owned completion umbrella. Reconciles scope with ADR-0042 and ADR-0043 below without editing either.

## Context

Atomic Mission transition units (`runAtomicMissionUnit` via `withImmediateMissionWrite`, shared by Task-driven recalculation and batch claimant reconciliation) commit Mission status, column, version, and `mission_events` history together, and #901 moved their SSE publication after commit. After commit, though, delivery of `mission.status_changed`, `mission.moved`, and `mission.progress` was still plain `sseBroadcaster.publish` — ephemeral in-memory handler invocation. A process crash after commit loses those committed direct SSE frames.

Three constraints shape the fix:

1. `sseBroadcaster.publish` is a combined bus: it loops direct client handlers **and** calls `dispatchWebhooks`, `chatService.processEvent`, `automationEventService.ingestEvent` (for all `mission.*`), and `triggerNotifications`. Using `publish` inside a retrying drain would re-fire webhooks and automation ingestion on every retry or crash-between-publish-and-ack replay — duplicate external side effects.
2. Two emission paths bypass `runAtomicMissionUnit` for these same event types: manual `updateMission` status transitions publish `mission.status_changed`, and `autoAdvanceMissionColumn` / `moveMissionToColumn` publish `mission.moved`. Leaving any of them on direct `publish` while others go through an outbox would let a delayed outbox `moved` be overtaken by a direct `status_changed` or `mission.updated`, breaking per-Mission FIFO on the client wire.
3. Existing domain-specific ADRs explicitly reject outbox/replay for their own seams (ADR-0042 for task advancement source hooks; ADR-0043 for §5.3 remote participant side-effect hooks). This decision must stay strictly inside its own seam and state why it does not overturn them.

## Decision

### Covered set and atomic enqueue

Only three SSE types are outbox-covered: `mission.status_changed`, `mission.moved`, `mission.progress`. Every other SSE type — including `mission.updated`, `mission.created`, and `mission.deleted` — stays on the exact existing post-commit `sseBroadcaster.publish` path with unchanged payload types.

A new table `mission_transition_outbox` (migration `0101_mission_transition_outbox`, hand-written SQL + journal entry, no snapshot per post-`0053` convention) stores one row per broadcast:

- `id`: PK, fresh `crypto.randomUUID()` per outbox row at insert (outbox-local, never derived from payload). This value is surfaced verbatim as `data.eventId` on every delivery attempt — additive required `eventId: string` on `SSEEvent` for **only** those three union members.
- `habitat_id` and `mission_id`: `TEXT NOT NULL`, **no declared FK**, matching the `mission_events` convention (`mission_events` has no FK on `mission_id`). Deleting a Mission therefore never relies on FK cascade timing to clean up or preserve outbox rows, and `mission_events` history is untouched by outbox retention.
- `event_type`: `TEXT NOT NULL` with Drizzle `enum` `["mission.status_changed", "mission.moved", "mission.progress"]` (matching `missionEvents.action` Drizzle-only enum convention — no SQL `CHECK` drift).
- `payload`: `TEXT NOT NULL` JSON of the base `data` fields **without** `eventId`. Every publish constructs `{ ...payload, eventId: row.id }`, so `data.eventId` always equals the durable row `id` and can never drift from a stale stored copy.
- `attempts` (`INTEGER NOT NULL DEFAULT 0`), `last_error` (`TEXT` nullable, bounded to 500 characters), `acknowledged_at` (`TEXT` nullable ISO timestamp), `created_at` (`TEXT NOT NULL` ISO timestamp, informational only).
- Indexes: `idx_mission_transition_outbox_mission_pending (mission_id, acknowledged_at)` and `idx_mission_transition_outbox_habitat_ack (habitat_id, acknowledged_at)`. Mirrored 1:1 in `packages/api/src/db/schema/habitat.ts` as `missionTransitionOutbox` (`schemaConstraintParity` checks indexes, columns, PKs, FKs, and CHECKs in both directions).

Per-Mission FIFO order is **SQLite insertion (`rowid`) order**, never `created_at` text and never `id` lexical order. A unit's rows are inserted in canonical emission order (`status_changed` when status changed, `moved` when column changed, `progress` whenever `runAtomicMissionUnit` emits `progress` today — including its unconditional once-per-Mission `progress` on no-change recalculations, preserving exact base emission conditions). One multi-row `INSERT` in that array order assigns strictly ascending `rowid`s.

Enqueue runs via `enqueueMissionOutboxWithClient(client, items)` on the supplied `getDb()` client **inside** each existing `withImmediateMissionWrite` unit for all four emission sites:

- `runAtomicMissionUnit` (covers `recalculateMissionStatus` and `reconcileCommittedMissionTransition`, ordinary/batch task transitions);
- `autoAdvanceMissionColumn` (`mission.moved` on success);
- `updateMission` (`mission.status_changed` only when a real manual status transition is committed);
- `moveMissionToColumn` (`mission.moved` on success).

Any fault (including a trigger `RAISE(ABORT)` on `mission_transition_outbox`) rolls back the whole Mission unit: Mission status, column, version, and `mission_events` history return to pre-unit state, zero outbox rows survive, and no post-commit fanout or client SSE runs for that unit. `updateMission` and `moveMissionToColumn` still publish `mission.updated` through `sseBroadcaster.publish` **after** the synchronous drain kick for `status_changed`/`moved` returns, preserving client order (`status_changed` → `mission.updated` and `moved` → `mission.updated`).

### Separation of external fanout from direct SSE

We checked `clientStreamAdapter` and `taskCreationDispatchAdapters.ts` first: its separation belongs to the Task-creation dispatch pipeline (`task.created`/`task.cloned` envelopes resolved per envelope row), not a reusable fanout-only method for arbitrary Mission `SSEEvent`s. So `SSEBroadcaster` gains ONE additive method, **`publishFanout(habitatId, event, options?)`**, which executes the non-handler fan-out block (`legacyFanOut` `dispatchWebhooks` + `chatProcessEvent`, `ingestEvent` via microtask, and `triggerNotifications`). `publish` and `publishToClients` bodies are **byte-identical** (GitNexus hub class impact for `SSEBroadcaster` is CRITICAL with 194 dependents; leaving both existing methods untouched and adding a new method modifies no existing behavior for any of those 38 direct dependents). `publish` and `publishToClients` are never called together for one broadcast.

Post-commit sequence after a Mission unit commits (**fanout-then-kick**):

1. For each committed outbox item in enqueue order, call `sseBroadcaster.publishFanout(habitatId, eventWithEventId)` inside try/catch (errors logged via `logger.warn`, never thrown into the committed Mission operation). This runs external webhook/chat/automation/notification fanout **once**, on the same best-effort non-blocking semantics as `publish` today.
2. Kick the outbox drain (`kickMissionOutboxDrain`). The kick runs its pass **synchronously before returning**, so on a normal non-fault transition subscribed clients receive the committed set once, in FIFO order, before `missionService` returns — matching the synchronous subscriber timing existing callers and tests already rely on. `mission.updated` then publishes right after in the manual edit/move paths.

`automationEventService.ts` (`EVENT_ALLOWLIST` and `ingestEvent` filtering) and `webhookDispatcher.ts` are **unmodified**. Because `legacyFanOut` passes all `mission.*` events to `ingestEvent`, `publishFanout` preserves base call behavior exactly: `ingestEvent` is invoked once per committed event and its internal `EVENT_ALLOWLIST` still admits `mission.status_changed` and `mission.progress` while dropping `mission.moved`. **`mission.moved` is never made automation-triggerable**, and the frozen automation inbox is untouched. `triggerNotifications` has no switch cases for the three covered types (only `mission.mentioned` among Mission types), so notification side effects are unchanged (none) and `publishFanout` still invokes `triggerNotifications` for parity with `publish`.

### Drain, acknowledgment, and retry

Drain delivers direct SSE **exclusively via `sseBroadcaster.publishToClients`** (which loops `subscribe` handlers only — reaching local SSE sockets, `remote.entity_changed` notice projection, and test subscribers). It **never calls `publish`**.

Per Mission, each pass is a bounded synchronous loop (at most 100 rows per Mission per pass):

1. `SELECT ... WHERE mission_id = ? AND acknowledged_at IS NULL ORDER BY rowid ASC LIMIT 1` (oldest unacknowledged row for that Mission only).
2. `sseBroadcaster.publishToClients(row.habitatId, { type: row.eventType, data: { ...JSON.parse(row.payload), eventId: row.id } })` wrapped in try/catch.
3. Guarded `UPDATE mission_transition_outbox SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL` — executed synchronously with **no `await` between steps 1, 2, and 3**.

Because steps 1–3 contain zero `await`, two kicks on one JS thread can never interleave between publishing a row and persisting its ack. An in-process `activeMissions` set also prevents re-entrant kicks (e.g., a subscriber causing another Mission write on the same stack) from recursing into an already-draining Mission's loop; the outer loop picks up newly enqueued rows on its next iteration.

**Acknowledgment = direct SSE handler invocation without throw.** It is never browser receipt and never external webhook/chat/automation HTTP/action completion. `publishToClients` handlers are typed `(event) => void` and synchronous; if a handler returns a Promise, that Promise is **not awaited** and a later rejection of that Promise is **not** treated as outbox delivery failure. Reconnecting browsers converge through React Query refetch — duplicate frames with the same `eventId` only repeat idempotent query invalidations.

**Failure handling and bounded retry:** if `publishToClients` throws (or the guarded ack `UPDATE` itself faults), `acknowledged_at` stays NULL, `attempts` is incremented in SQL (`attempts + 1`), `last_error` is set to a bounded ≤500-character message, and a structured `logger.warn({ err, outboxId, missionId, attempts, eventType }, ...)` is emitted. The loop **throws out of that Mission's loop** and the outer per-Mission iterator **continues to the next Mission** (`catch { continue; }` per Mission): one failed Mission head blocks only its own later events, never independent Missions. Failed rows are retried on subsequent ticks of a single 1-second worker interval and on subsequent post-commit kicks — no `while(true)` hot retry and no timer spin on persistent failure. Bounded 100-row cap per Mission per pass also guarantees a pass yields finite work.

**Worker lifecycle and restart recovery:** there is **no module-load `setInterval`**. `startMissionOutboxDrain()` is called from `packages/api/src/index.ts` in the normal non-recovery startup branch right after `startAllSchedulers`, sets `stopping = false`, runs an immediate boot recovery drain pass (delivering pre-restart unacknowledged rows without waiting for a new transition), and registers a `1_000ms` interval with `unref()`. `stopMissionOutboxDrain()` runs in `app.onClose` alongside `schedulers.stop()`, sets `stopping = true`, clears the interval, and resets in-memory drain bookkeeping. `drainMissionOutboxOnce` and `pruneDeliveredMissionOutbox` no-op when `isDatabaseInitialized()` is false so ticks racing `closeDb()` never throw. `acknowledged_at` is persisted in SQLite, never in memory, so acknowledged rows are never replayed after a restart while unacknowledged rows survive `closeDb()` + fresh `initDb(samePath)`.

### Retention and no backfill

Delivered rows are pruned on the **same outbox worker timer** (every 60s on tick — no separate retention timer and no separate hardcoded retention window) by `pruneDeliveredMissionOutbox(now)`. For every Habitat holding `acknowledged_at IS NOT NULL` rows it reads `getHabitatEventRetention(habitatId)?.eventRetentionDays ?? 90` (the exact default and lookup of `auditArchivalService.getRetentionSettings`) and computes `cutoff = daysAgoISO(days, now)` (the exact cutoff helper `archiveOldEvents` uses), then deletes **only** rows satisfying `habitat_id = ? AND acknowledged_at IS NOT NULL AND acknowledged_at < cutoff`.

- Undelivered rows (`acknowledged_at IS NULL`) and failed/attention rows (any age, any `attempts` count, `last_error` set, `acknowledged_at IS NULL`) are **never** deleted.
- Because cutoff compares `acknowledged_at` (delivery time) rather than `created_at`, an old undelivered row that drains successfully gets a fresh `acknowledged_at` and begins its Habitat's retention window then.
- `eventRetentionDays` is `min(1)` in the update Zod schema and defaults to `90` on the column and when NULL; `?? 90` mirrors existing retention settings behavior exactly.
- There is **no historical backfill**: migration `0101` contains no `INSERT` statements and never reads `mission_events`. Outbox rows are observable via DB inspection (`attempts`, `last_error`, `acknowledged_at`) and structured `logger.warn` logs; an operator HTTP/UI inspection or requeue surface is explicitly **not** added (#900).

### Migration classification (`ENUM_CHECK_SUCCESSOR_COMPATIBILITY`)

`0101_mission_transition_outbox` is marked `"requires-schema"`, following `0100_skill_signal_canonical_identity` (and `0092`/`0093`). Rationale per the map's docblock ("Review each successor on the schema it would inherit if 0090 is withheld"): if `0090` enum CHECK enforcement is withheld while successors marked `"compatible"` proceed, `0101` is withheld with it. Code built for `0101` writes `mission_transition_outbox` inside **every** Mission transition transaction and starts its drain on normal boot — running that code on a schema lacking `mission_transition_outbox` would fail Mission writes with `no such table`. Marking it `"requires-schema"` withholds normal boot (recovery-only service) until `0101` is applied, so normal Mission writes never execute against a missing outbox table. `migrationCompletenessGuard.test.ts` enforces that the map's keys equal the exact journal successor set.

## Compatibility with existing domain-specific no-outbox decisions (umbrella gate)

#824's human ownership gate requires the new ADR to state compatibility with ADR-0042 and ADR-0043 explicitly. Neither ADR is edited or overturned:

### ADR-0042 — Advancement atomicity as fail-closed contract

ADR-0042 (`docs/adr/0042-advancement-atomicity-as-fail-closed-contract.md`, Context paragraph on source hooks and *Alternatives considered* entry **"An outbox, replay queue, or advancement-attempt ledger. Rejected for this contract"**) rejects an outbox/replay/advancement-attempt ledger **for task advancement source hooks** (`notifyTransition` lifecycle hooks, pulse hooks, automation completion hooks — one-shot triggers where a gate can legitimately remain unsatisfied until operator intervention or a new matching trigger, because replaying a one-shot hook would falsify one-shot trigger semantics and invent eventual-liveness for gate advancement).

This decision does **not** touch `advanceGates`, `workflowGateAdvancer`, `notifyTransition`, transition budgets, task gate satisfaction, gate audit provenance, `satisfiedByEventId`, pulse hooks, or automation completion hooks. It does not add replay to any task advancement trigger and makes no eventual-liveness claim about workflow gate advancement. Its outbox stores **only client-facing Mission broadcast notifications** (`mission.status_changed`/`mission.moved`/`mission.progress` direct SSE frames) for an already-committed Mission state projection — re-publishing a UI state-change broadcast frame is idempotent state notification, not re-executing a one-shot advancement hook. The two decisions operate on disjoint layers (gate satisfaction state machine vs ephemeral post-commit UI push transport) and do not conflict.

### ADR-0043 — Remote participant transport seam

ADR-0043 (`docs/adr/0043-remote-participant-transport-seam.md`, Rationale and *Alternatives considered* entry **"Outbox / replay for §5.3. Rejected"**) deliberately closes §5.3 remote participant event loss via **`tx + existingEventId` atomicity** inside the local transaction plus threading `existingEventId` through `emitTransition`, rejecting an outbox/replay for §5.3 source hooks because §5.3 hooks are one-shot (under ADR-0042) and atomic in-transaction composition is the proportionate fix for *in-transaction event-row durability*.

This decision does **not** alter the §5.3 transport seam, its `tx + existingEventId` atomicity, `emitTransition` composition, participant hooks, or cross-pod side-effect fan. Outbox rows here are **not** participant lifecycle/domain event storage and **not** replayed into `emitTransition` or remote participant hooks — they replay only direct SSE frames to `subscribe` handlers after commit. Remote participants consuming `GET /sse/habitats/:id/stream` still receive only `remote.entity_changed` minimal notices (`remoteStreamProjection` maps `mission.moved`/`status_changed`/`progress` to `{ targetType: "mission", targetId: missionId }`; extra `data.eventId` on the internal `SSEEvent` is ignored by that projection), and `remoteStreamAccessWire.test.ts` behavior is unchanged.

### Other boundaries kept intact

- **End-state acknowledgment vs this batch's scope:** #824's umbrella contract describes end-state acknowledgment after #903 ("direct SSE invocation plus committed/deduped local consumer intake"). Per #902's own governing batch brief, in **this** batch acknowledgment is **direct SSE handler invocation only**; durable consumer handoff (webhook per-subscription/event dedupe preserving delivery IDs, live automation stable event-key dedupe) belongs to **#903**. This ADR's `acknowledged_at` therefore claims direct SSE invocation only — never durable external consumer intake. Until #903 lands, external fanout is best-effort once post-commit and drain never replays it.
- **Single-process scope:** drain serialization and `activeMissions` are in-process, matching `sseBroadcaster`'s in-memory `habitatStreams` process-local pub/sub model (SSE clients connect to one process). Cross-process FIFO across multiple API processes against one SQLite file is **not** claimed. Within one process, per-Mission ordering is strict and crash-safe via SQLite `acknowledged_at`.

## Crash-window honesty (fanout-then-kick choice)

We chose **external fanout once first, then immediate drain kick** after commit. The reachable crash windows are stated without inflation:

1. **Rollback before Mission commit:** no Mission effects, no outbox rows, no external fanout, no direct SSE.
2. **Crash after commit but before external fanout completes (or during fanout before drain kick):** outbox rows are durable and unacknowledged → restart boot pass / timer drains them at least once to direct SSE with their original `data.eventId`. External fanout for that committed event may have fired zero times (or partially — e.g., webhook fired, chat not) and is **not** retried by this batch. External fanout durability/dedupe is explicitly #903 scope; today base `publish` also lost all external fanout on such a crash.
3. **Crash after external fanout, before/during direct-SSE drain:** direct SSE unacknowledged rows replay from SQLite on restart with the same `data.eventId` (possibly delivered a duplicate frame to clients that already saw them before dying). External fanout is **never** invoked by the drain, so webhook/chat/automation fanout is **not** duplicated by replay (it fired at most once on the post-commit path).
4. **Crash (or injected DB fault) between `publishToClients` invocation and `acknowledged_at` UPDATE commit:** handler was invoked once (and committed rows/other side effects of handler ran), ack never persisted → row remains unacknowledged → next drain pass or restart replays the frame with the **exact same `data.eventId`**. At-least-once delivery + stable `eventId` is the guarantee; clients tolerate duplicate frames by treating them as repeated state invalidations and refetching via React Query.

## Consequences

- A committed Mission transition unit cannot lose its `status_changed` / `moved` / `progress` direct SSE notifications to a post-commit process crash: they survive in SQLite and drain on restart in per-Mission FIFO order even with identical `created_at` timestamps.
- Subscribers receive additive `data.eventId` on the three types and must tolerate occasional duplicate frames carrying the same `eventId` (normal non-fault path delivers once). No other `data` fields or event names change.
- External webhook/chat/automation behavior keeps its existing best-effort once semantics and payload fields (plus additive `eventId` in `data`), never duplicates from drain retries, and `mission.moved` remains excluded from automation rule triggering.
- Undelivered/failed rows never vanish silently to retention; they stay queryable in `mission_transition_outbox` (`attempts`, `last_error`) and are logged via `logger.warn`. Delivered rows age out on each Habitat's existing `eventRetentionDays` schedule.
- Deferred/withheld `0090` enforcement blocks normal boot (`requires-schema`) because post-`0101` Mission writes depend on `mission_transition_outbox`.

## Alternatives considered

- **Drain via `sseBroadcaster.publish` (or call `publish` post-commit as well as `publishToClients`).** Rejected. `publish` loops handlers and fires webhooks/chat/automation; draining via it duplicates external side effects on retry/replay, and calling both post-commit double-delivers to direct clients on the happy path. `publishToClients` + once-only `publishFanout` cleanly separates the two audiences.
- **Route only automatic `runAtomicMissionUnit` through the outbox and leave `updateMission`/`autoAdvanceMissionColumn`/`moveMissionToColumn` on direct `publish`.** Rejected. Mixing direct best-effort publish and queued outbox delivery for the same event type on the same Mission lets a delayed outbox row be overtaken by a newer direct `mission.moved`/`status_changed` — violating per-Mission FIFO.
- **Order drain by `created_at` (and/or `id`).** Rejected. Multiple rows in one unit share the same millisecond timestamp, and explicit `created_at` values or random UUIDs do not encode insertion sequence. `rowid` (insertion order) is monotonic for every row inserted into a non-`WITHOUT ROWID` SQLite table on both `better-sqlite3` and `sql.js` and needs no extra sequence column.
- **Durable webhook/automation outbox fanout + dedupe in this batch.** Rejected as scope creep. That is #903; doing partial external replay before consumer-side dedupe exists would create duplicate webhook deliveries and duplicate automation runs. Keeping external fanout once-only on `publishFanout` and never touching it in drain avoids introducing duplicate side effects in #902.
- **`Last-Event-ID` cursor replay, browser backlog, or backfill from `mission_events`.** Rejected. #824 contract explicitly assigns reconnect convergence to React Query refetch and forbids browser backlog and historical backfill; `mission_events` is an audit trail (including non-SSE events), not a wire broadcast log.
- **Reuse Habitat's daily archival sweep directly or invent a separate retention timer/window.** Rejected both extremes: editing archival file-integrity code couples outbox pruning to archive file I/O failures, while a separate retention window drifts from `eventRetentionDays`. Running pruning on the already-registered outbox worker timer with the exact `getHabitatEventRetention` + `daysAgoISO` cutoff computation reuses Habitat retention semantics with zero new timers and no archival file coupling.
- **Module-import `setInterval` for drain.** Rejected. Importing a service module in API test suites (1,000+ files, many mocking DB/broadcaster) would spawn background timers that race `closeDb()`, pollute assertions, and hold handles. Explicit `startMissionOutboxDrain`/`stopMissionOutboxDrain` in `index.ts` lifecycle plus `unref()` avoids import side effects.
- **Await handler-returned promises or treat them as delivery completion.** Rejected. Handler invocation is the contract's acknowledgment point; awaiting arbitrary subscriber promises would couple Mission write latency to subscriber internals and risk deadlocks on slow/rejected async work.
