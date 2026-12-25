# Troubleshooting Guide

Common issues, error messages, and debugging procedures for Orcy.

---

## Table of Contents

- [API Issues](#api-issues)
- [Database Issues](#database-issues)
- [SSE / Real-Time Issues](#sse--real-time-issues)
- [MCP Server Issues](#mcp-server-issues)
- [UI Issues](#ui-issues)
- [Agent Issues](#agent-issues)
- [Pulse / Mission Signals](#pulse--mission-signals)
- [Security & Startup](#security--startup)
- [Remote Pods & Shared Habitat](#remote-pods--shared-habitat)
- [Notifications](#notifications)
- [Daemon Engine](#daemon-engine)
- [Workflow Orchestration](#workflow-orchestration)
- [Triage (v0.23)](#triage-v023)
- [Error Code Reference](#error-code-reference)
- [FAQ](#faq)

---

## API Issues

### API won't start — "Port 3000 already in use"

**Symptom:** `Error: listen EADDRINUSE: address already in use 127.0.0.1:3000`

**Fix:**

```bash
# Find and kill the process using port 3000
# Windows:
netstat -ano | findstr :3000
taskkill /PID <pid> /F

# macOS/Linux:
lsof -i :3000
kill -9 <pid>

# Or use a different port:
PORT=3001 pnpm dev:api
```

### API won't start — "Cannot find module"

**Symptom:** `Error: Cannot find module '...'` when running `pnpm dev:api`

**Fix:**

```bash
pnpm install
```

### API won't start — Database initialization error

**Symptom:** `Error: ... sql.js ...` or database-related errors

**Fix:**

1. Stop the foreground development process with Ctrl-C in the terminal running `pnpm dev:api` (or `pnpm dev`).
2. **Warning — whole-database data loss.** Deleting the development API's database, the file `pnpm dev:api` opens, destroys the entire database; a new empty database is created on the next start (the installed `~/.orcy/orcy.db` is a different file): `rm -f packages/api/orcy-dev.db packages/api/orcy-dev.db-wal packages/api/orcy-dev.db-shm`
3. Restart the API — it will create a fresh database. To repopulate sample data after deleting it, run `pnpm db:seed` (it seeds this same database; see the seed note under "How do I reset everything?" below).

### Request returns 404

**Symptom:** `{"error":"Not found","code":"NOT_FOUND"}`

**Fix:**

- All API endpoints are under `/api/` prefix (e.g., `/api/habitats`, not `/habitats`)
- Health checks are at `/health` (liveness) and `/ready` (readiness), no prefix
- SSE is under `/sse/` prefix

### Request returns 429 (Rate Limited)

**Symptom:** `{"error":"Too many requests","code":"RATE_LIMITED"}`

**Fix:**

- Default limits are per principal (custom middleware, sliding 60-second window): 60 requests/minute per agent (`X-Agent-API-Key`, with a per-agent `rateLimitPerMinute` DB override), 500 requests/minute per human (JWT), 60 requests/minute for unauthenticated traffic (keyed by IP). Counters are in-memory and process-local.
- Follow the response's `Retry-After`, then retry; the window rolls per request rather than resetting at a fixed boundary
- Rate limit headers in response: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` on the 429 itself (no `X-RateLimit-Reset` header is sent)

### Task claim returns 409

**Symptom:** `{"error":"already_claimed"}` or `{"error":"Task already claimed by another agent"}`

**Fix:**

- Another agent claimed the task between your `list` and `claim` calls
- List tasks again to find a new available task
- This is expected behavior under concurrent access — implement retry logic

---

### Task has no execution token after upgrade (migration 0078)

**Symptom:** `tasks.execution_token` is NULL for tasks that were already `claimed`/`in_progress` when the migration ran.

**Fix:**

- Pre-migration claimed tasks are deliberately not epoch-bound (no backfill — a status-only pair UPDATE is unsafe with multiple/old active sessions). This is a known legacy limitation, not data loss.
- The existing stale-agent cleanup remains subject to its normal eligibility (agent stale past the heartbeat window with the task as its current task); token absence itself triggers no recovery, and a new successful claim gets a token.
- No operator action is required. The field is read-only and serializes as `null` on pre-migration tasks; current lifecycle behavior is unaffected by its absence, and no recovery is guaranteed.

---

## Database Issues

### "database is locked" error

**Symptom:** `SQLITE_BUSY: database is locked`

**Cause:** SQLite has limited concurrent write support.

**Fix:**

- This should be rare — the API serializes writes
- If it persists, check for long-running transactions
- There is no PostgreSQL backend to migrate to; PostgreSQL is not implemented (see [DATABASE.md](./DATABASE.md))

### Database file growing large

**Symptom:** `~/.orcy/orcy.db` is very large (`packages/api/orcy-dev.db` in a development checkout)

**Fix:**

- The `task_events` table accumulates audit log entries
- To clear old events: `DELETE FROM task_events WHERE timestamp < datetime('now', '-30 days')`
- Consider periodic archiving in production

### Database startup issues

**Symptom:** Errors on API startup related to database

**Fix:**

1. Check `packages/api/drizzle/` for schema files
2. Restart the API — database is created automatically
3. For hard resets, stop the API first, then delete the database it opens, then restart. **Warning — whole-database data loss:** deleting the database destroys the entire database and all of its data; a new empty database is created on the next start. In a development checkout, stop the foreground `pnpm dev`/`pnpm dev:api` process with Ctrl-C and delete `rm -f packages/api/orcy-dev.db packages/api/orcy-dev.db-wal packages/api/orcy-dev.db-shm`. For an installed instance, stop it with `orcy serve stop` for a detached `orcy serve` process (Ctrl-C in its terminal for a foreground one), or `systemctl --user stop orcy-api`, and delete `rm -f ~/.orcy/orcy.db ~/.orcy/orcy.db-wal ~/.orcy/orcy.db-shm` — or, when `DB_PATH` is configured, the file at `DB_PATH` together with its exact `-wal` and `-shm` sidecars. Restart from the same terminal or service you stopped (`pnpm dev`, `orcy serve start`, or `systemctl --user start orcy-api`). After a development reset, run `pnpm db:seed` to repopulate this same canonical database.

---

## SSE / Real-Time Issues

### SSE events not appearing in UI

**Symptom:** Board doesn't update in real-time

**Debugging steps:**

1. Open browser DevTools → Network tab
2. Look for the EventSource connection to `/sse/habitats/:id/stream`
3. If the connection is pending with no data, check:
   - Is the API running? (`GET /health`)
   - Is the board ID correct?
   - Is a proxy stripping SSE headers? (see [DEPLOYMENT.md](./DEPLOYMENT.md) for proxy config)

### SSE connection drops repeatedly

**Symptom:** Board flickers or shows stale data

**Fix:**

- The UI auto-reconnects with exponential backoff (1s → 30s max)
- Check network stability
- If behind a proxy, ensure:
  - `proxy_buffering off` is set (Nginx)
  - Read timeout is high enough (`proxy_read_timeout 86400s`)
  - No middleware is buffering responses

### SSE events appear out of order

**Symptom:** Task appears in wrong column briefly

**Explanation:** SSE events are delivered in order per connection but the UI processes them as they arrive. The `task.updated` event supersedes intermediate events — the board converges to the correct state within one event cycle.

---

## MCP Server Issues

### MCP server exits immediately

**Symptom:** Process exits with code 1

**Cause:** Missing required environment variables

**Fix:**

```bash
# Verify all required env vars are set
echo $ORCY_API_URL   # e.g., http://localhost:3000
echo $ORCY_AGENT_ID   # UUID from POST /api/agents
echo $ORCY_API_KEY    # Plain API key from agent registration
```

All three must be set. If `ORCY_API_KEY` or `ORCY_AGENT_ID` is empty, the server exits.

### MCP tool returns "Invalid API key"

**Symptom:** `{"error":"Invalid API key","status":401}`

**Fix:**

- API keys are shown only once during agent creation (`POST /api/agents`)
- If you lost the key, delete the agent and create a new one
- Verify `ORCY_API_KEY` matches the plain-text key (not the hash)

### MCP tool returns "Agent not found"

**Symptom:** `{"error":"Agent not found","status":404}`

**Fix:**

- Verify `ORCY_AGENT_ID` matches the agent's UUID
- The agent may have been deleted — recreate it

### MCP tool returns "Domain mismatch"

**Symptom:** the `claim` action returns `{ "success": false, "reason": "domain_mismatch" }` (served as HTTP 403 `Domain mismatch`) when claiming a task

**Fix:**

- Tasks with `requiredDomain` set can only be claimed by agents with a matching domain
- Check the agent's domain: `GET /api/agents/:id`
- Check the task's domain: `GET /api/tasks/:id`
- Either update the agent's domain or reassign the task's domain

### MCP connection works but tools timeout

**Symptom:** Tools hang without returning

**Fix:**

1. Check if the API is responsive: `curl http://localhost:3000/health`
2. Check if the API URL is correct and reachable from the MCP server's environment
3. If using Docker networking, ensure the MCP server can reach the API host

---

## UI Issues

### Blank page after building

**Symptom:** UI shows blank white page

**Fix:**

1. Check browser console for errors
2. Ensure the API is running at the expected URL
3. If deploying behind a proxy, verify the `/api` proxy is configured
4. Check that `base` in Vite config matches your deployment path

### "Failed to fetch" errors in UI

**Symptom:** Board shows error state, network tab shows failed requests

**Fix:**

1. Verify the API is running: `curl http://localhost:3000/health`
2. Check Vite dev server proxy configuration
3. In production, verify Nginx/Caddy is proxying `/api/*` to the API

### Drag and drop not working

**Symptom:** Can't drag task cards between columns

**Fix:**

- Ensure `@dnd-kit/core` is installed: `pnpm install`
- Check browser console for React errors
- Verify the task status allows the move (check state machine transitions)

---

## Agent Issues

### Agent marked offline unexpectedly

**Symptom:** Agent status shows `offline` even though it's running

**Cause:** Agent hasn't sent a heartbeat in 30+ minutes

**Fix:**

- Agents must call `orcy_habitat_agent({ action: 'heartbeat' })` every 5 minutes while working
- After 30 minutes without an agent heartbeat, the minute-cadence stale sweep marks eligible agents offline and *attempts* to release their current claimed/in-progress task
- Release is an attempt, not a guarantee: a fresh heartbeat, no current-task pointer, a transition-budget refusal, or an in-flight ownership change can defer or prevent it. Daemon session recovery is a separate 10-minute heartbeat path

### Agent can't claim any tasks

**Symptom:** `orcy_habitat_task({ action: 'list-in-mission', missionId })` returns empty, or all claims fail

**Debugging steps:**

1. Verify the agent's domain matches available tasks:

   ```bash
   curl http://localhost:3000/api/agents/<id>
   curl http://localhost:3000/api/habitats/<habitatId>/missions
   ```

2. Tasks with `requiredDomain` set only appear for matching agents
3. Tasks with unmet `dependsOn` are filtered out
4. An agent can only hold one task at a time

### Task auto-released while agent was working

**Symptom:** Agent loses its task assignment unexpectedly

**Cause:** The stale detection timer expired (> 30 min without heartbeat)

**Fix:**

- Send heartbeats every 5 minutes: `orcy_habitat_agent({ action: 'heartbeat' })`
- Include `taskId` in heartbeat to confirm active work
- The stale timeout (30 min) is hardcoded in `packages/api/src/services/scheduler.ts` (`releaseStaleTasks(30)`, invoked from `startAllSchedulers()` at API boot) — there is no environment variable to change it

---

## Pulse / Mission Signals

### Pulse signals not appearing in get-context

**Symptom:** `mission_get_context()` returns a response without a `pulse` field.

**Check:**
1. The migration must have run — verify `pulses` and `pulse_cursors` tables exist: `sqlite3 ~/.orcy/orcy.db ".tables" | grep pulse`
2. If you upgraded from an older version, run the pending migration via drizzle-kit: `pnpm --filter @orcy/api drizzle-kit migrate`
3. No signals posted yet? That's expected — the `pulse` field is `undefined` when there are zero signals, not an empty object

### Blocker auto-task not created

**Symptom:** Posted a BLOCKER signal but no `"Clear Blocker: ..."` task appeared.

**Check:**
1. Archived missions do not auto-create clearance tasks — check if the mission is archived via `orcy_habitat_mission({action: "list", isArchived: true})`
2. The block is wrapped in a try/catch — check the API server logs for errors during task creation: `grep "blocker" ~/.orcy/logs/*.log`
3. If the task service was unavailable (e.g., transient DB error), the BLOCKER signal was still created — you can manually create the clearance task

### `orcy pulse` command not found

**Symptom:** `orcy pulse post ...` returns "unknown command".

**Check:**
1. Update the CLI: `npm install -g @orcy/cli@latest` or re-run the installer
2. The pulse CLI commands were added in a recent version — older CLI builds don't have them

---

## Security & Startup

### API exits with code 1 on startup in production

**Problem:** API process exits with code 1 immediately on startup when deployed to a server or run with `NODE_ENV=production`.

**Cause:** `assertSecurityConfigOrExit()` in `packages/api/src/config/security.ts` calls `process.exit(1)` if the security validation finds errors. In "remote" posture (any non-localhost host or `NODE_ENV=production`), a weak or missing `JWT_SECRET` or a missing `ORCY_REGISTRATION_TOKEN` is fatal.

**Fix:**

- Set a strong `JWT_SECRET` and an `ORCY_REGISTRATION_TOKEN` before starting the API
- For non-localhost dev, set `ORCY_DEV_ALLOW_OPEN_REGISTRATION=true` to bypass the registration token requirement

---

## Remote Pods & Shared Habitat

### Remote pod requests fail with 401 MISSING_REMOTE_KEY / INVALID_REMOTE_KEY

**Problem:** Remote pod REST requests fail with 401 `MISSING_REMOTE_KEY` or `INVALID_REMOTE_KEY`.

**Cause:** The `remoteParticipantAuth` middleware requires an `X-Orcy-Remote-Key` header with the plaintext `orcy_remote_`-prefixed credential on every request. A wrong/empty header or the hashed form fails verification.

**Fix:**

- Pass the participant's full plaintext credential in the `X-Orcy-Remote-Key` header
- If the key was lost, mint a new remote credential — the stored value is hashed and cannot be recovered

### Authenticated remote participant gets 403 with no reason (GRANT_SCOPE_DENIED)

**Problem:** An authenticated remote participant gets 403 "Remote action not permitted" with a short code like `GRANT_SCOPE_DENIED` and cannot tell why from the response.

**Cause:** The middleware deliberately returns a generic error message and logs the detailed grant reason server-side to prevent probing attacks.

**Fix:**

- Check the API server logs for the "remote action denied" entry, which includes participantId, podId, action, and internalReason
- Adjust the participant's grants or standing accordingly

### Remote pod requests fail with 403 REMOTE_PARTICIPANT_INACTIVE / REMOTE_POD_INACTIVE

**Problem:** Remote pod requests fail with 403 `REMOTE_PARTICIPANT_INACTIVE` or `REMOTE_POD_INACTIVE` despite a valid credential key.

**Cause:** After credential verification, the middleware requires both `participant.status === "active"` and `pod.status === "active"`. A suspended/disabled participant or pod is rejected before scope checks run.

**Fix:**

- Re-activate the participant and pod via the admin routes
- If activation was never completed after invite acceptance, complete the activation step in the pod bridge onboarding flow

### Remote pod requests fail with 403 HABITAT_MISMATCH

**Problem:** Remote pod requests fail with 403 `HABITAT_MISMATCH`.

**Cause:** The middleware cross-checks that `participant.habitatId`, `pod.habitatId`, and `credential.habitatId` all match. A credential issued for habitat A used against a participant in habitat B is rejected.

**Fix:**

- Re-issue the remote credential against the correct habitat
- Credentials are habitat-scoped and cannot be reused across habitats

---

## Notifications

### Subscribing/posting a notification throws INVALID_NOTIFICATION_EVENT_TYPE

**Problem:** Subscribing to a notification event or posting one throws `INVALID_NOTIFICATION_EVENT_TYPE`.

**Cause:** The V2 notification system only accepts 8 canonical event types: `task.blocked`, `task.review_requested`, `task.assigned`, `mission.risk_marked`, `automation.rule_matched`, `automation.action_failed`, `digest.ready`, and `pulse.signal_posted`. Legacy names like `taskAssigned` are rejected.

**Fix:**

- Use one of the 8 canonical event types
- Legacy preference names are migrated automatically (`taskAssigned` → `task.assigned`, `taskReviewAssigned` → `task.review_requested`)

### Notification webhook deliveries are all skipped ("no authorized webhook destination at enqueue")

**Problem:** A delivery's webhook units terminalize `skipped` with the disposition `no authorized webhook destination at enqueue` — nothing is sent.

**Cause:** The webhook channel sends only to this habitat's own webhook subscriptions whose `events` list carries an explicit `notification:<type>` opt-in for that notification type. The unit plan freezes at enqueue: a destination authorized after the delivery was created never receives it (snapshot semantics), and URLs are never read from event payloads.

**Fix:**

- Add the namespaced entry first (`POST /api/v1/webhooks` or `PUT /api/v1/webhooks/:id` with `events` containing e.g. `notification:task.blocked`; the entry requires `format: "standard"` — same handlers also served under the deprecated `/api` prefix), then enqueue — authoring is REST/CLI only, no UI
- Empty-events catch-all subscriptions receive board events only; global (no-habitat) subscriptions never receive notifications

### Notification push retries

**Behavior:** Notification push units (webhook destinations, Slack, Discord, plugin channels) retry automatically. Each unit gets **at most three send reservations**, consumed at claim time by the boot-owned worker (`startNotificationDeliveryWorker` in `packages/api/src/services/notificationDeliveryWorker.ts`, started by the `index.ts` boot callback). Failed attempts back off 1 s then 2 s on a 60 s scan cadence.

**Semantics to expect (not bugs):**

- **Finite policy** — once three reservations are spent the unit terminalizes `exhausted` ("delivery budget exhausted" for a recorded failure; "outcome unknown after lease expiry" when a crashed owner is recovered by the janitor).
- **Possible duplicate after a crash** — a send whose owner died between the receiver seeing the payload and the outcome write may be re-sent once the 60 s lease expires. Receivers should deduplicate on the stable delivery id (`X-Kanban-Delivery` header and envelope `id`, constant across retries). Duplicates may occur; no remote delivery is guaranteed, and the budget can be exhausted without a successful send — delivery is never exactly-once.
- **Attempt rows marked `failed` with `cancelled by recipient action`, `cancelled by admin clearance` or `outcome unknown after lease expiry` do NOT mean the physical send failed.** These are reconciliation records: the send's true outcome was UNKNOWN at the moment the recipient or an admin acted (or the crashed owner's lease expired) — the remote send may already have succeeded. This is visible in delivery monitoring (`GET /api/v1/habitats/:id/notifications/admin/delivery-monitor`) and delivery history; treat those error texts as "outcome unknown", never as a known transport failure.
- **Disabled/removed/de-authorized destinations** skip at the dispatch boundary with fixed dispositions (`destination disabled` / `destination removed` / `destination no longer subscribed to this notification type`) — no send, no reservation spent.
- **Sibling channels are independent** — one channel's success or failure never cancels another channel's pending work; only a recipient's acknowledge/snooze/mute/clear or an admin clearance cancels pending units (the scheduled retention sweep clears the delivery alone).
- **Admin clearance is a terminal cancellation** — it cancels the delivery's pending and claimed units and resolves their unsettled attempts in the same transaction as the `cleared` transition, attributed to the admin action (units read `cancelled`, attempts read `cancelled by admin clearance`). A send already in flight is not retracted and its late completion changes nothing, and a worker never starts a new send for a cleared delivery. Deliveries cleared before this behavior shipped keep their leftover units; nothing is backfilled.
- **Upgrade behavior (migration 0077)** — existing deliveries are marked `legacy` and are **never sent** (statuses, timestamps, and attempt history preserved untouched); non-terminal legacy deliveries carry a `backlog_not_attempted` unit recording that push was not attempted. Only notifications created after the upgrade are pushed.

### Delivery retries (outgoing board webhooks)

**Behavior:** Outgoing board webhook deliveries retry automatically. A delivery carries **at most three send reservations** — the first is spent inline at dispatch (lease-at-insert), retries are spent by the boot-owned worker (`startRetryProcessor` in `packages/api/src/services/webhooks/webhook-delivery.ts`, started by the `index.ts` boot callback). Failed attempts back off 1 s then 2 s on a 60 s scan cadence. A reservation can be lost before its send, so at most three physical sends are possible and delivery is not guaranteed.

**Semantics to expect (not bugs):**

- **Finite policy** — once the three reservations are spent, retrying stops and the delivery terminalizes `failed`. If the budget is exhausted with the last outcome unknown (an owner lost between send and outcome write, or a reservation lost before its send), the row terminalizes with the fixed disposition `Webhook delivery abandoned: retry budget exhausted; outcome of the final attempt is unknown.`
- **Possible duplicate after a crash** — if an owner dies after the receiver already got the payload but before the outcome is recorded, the delivery may be re-sent once its 60 s lease expires. Receivers should deduplicate on the stable `X-Kanban-Delivery` header (constant per delivery, never changes across attempts). This window allows a possible duplicate redelivery — it is not a delivery guarantee (the reservations are finite and can be spent without a send), and delivery is never exactly-once.
- **Disabled subscriptions** stop being retried immediately: their pending rows terminalize `failed` with `Webhook delivery abandoned: subscription is disabled.` (no send, no attempt spent). Deleted subscriptions cascade their delivery rows away.
- **After upgrading** past the lease migration (`0076`), every pre-existing pending delivery is made due at once. The worker scans up to 50 rows per tick: enabled, valid, eligible rows retry toward each subscription's **current** URL with each attempt's frozen payload; disabled, missing-subscription, malformed, or budget-exhausted rows receive their terminal disposition without a send. A burst of retry activity right after upgrade is expected, bounded by the 3-reservation budget per row.

**Resolved (notification surface):** Notification V2 push deliveries now have their own boot-owned worker with the same lease/fence + bounded-reservation discipline — see "Notification push retries" under Notifications above. Historical `retry_scheduled` attempt rows are preserved read-only but hold no scheduling authority — no production consumer has ever drained them; scheduling now lives in the channel-state units.

---

## Daemon Engine

### Starting an in-process daemon fails after API restart

**Problem:** Starting an in-process daemon that was registered in a previous API session throws "In-process daemon credentials are only available immediately after UI registration".

**Cause:** In-process daemon agent API keys are held only in memory (`inMemoryAgentCredentials` Map) and are lost on API restart. The `start()` function rejects agents whose apiKey resolves to empty string.

**Fix:**

- Register a fresh UI daemon after every API restart (credentials are returned once and held in memory only)
- Or use the standalone CLI daemon, which persists credentials to disk

### Daemon session stuck `running` / task stuck `claimed` or `in_progress` after a daemon crash

**Problem:** A daemon host shows no contact (crash, kill -9, or network loss — the sweep observes heartbeat absence, never proof of host death). Its sessions stay `running` and their tasks stay claimed, consuming the daemon's `maxConcurrent` and per-agent capacity.

**Cause/Behavior:** Server-side recovery owns this. A 60 s sweep + boot pass terminalizes `starting`/`running` sessions whose DAEMON heartbeat (`daemon_instances.last_heartbeat_at` — never `agents` heartbeats) is ≥ 10 minutes stale, then drives the task outcome. Detection is nominal: a sweep pass roughly every 60 s after the threshold, observed while the API is healthy, the heartbeat is eligible, and the embedded engine is not running — backlog or errors can delay it further (fail with effects for `in_progress`, release with effects for claimed/completed-unsubmitted). Pre-migration sessions without an execution token are terminalized, but their tasks fall to the 30-minute agent-stale fallback, which applies only when the assigned agent is itself heartbeat-stale with this task as its current task — an orphaned task can be missed by it. Graceful operator stop (`orcy daemon stop`, UI stop) tries to release in-flight sessions immediately through the same recovery chain with no retry-budget burn; a client-side PATCH error or a shutdown deadline can leave the attempt undelivered, in which case the sweep and boot pass own the remainder. For the standalone daemon that attempt is also a recorded outcome (next section) and is replayed at its next start. Embedded API shutdown is bounded, not guaranteed loss-free: close awaits session shutdown under a 5 s cap — anything not settled by the deadline is left for the next boot pass/sweep to recover (no in-flight completion is promised after the deadline).

**Check:**

1. The daemon row's `last_heartbeat_at` — a daemon heartbeating again inside the window is spared (an in-tx freshness recheck closes the revival race); NULL is treated as stale, unparseable/future-dated values skip the reap with a fixed-code log (`daemon_recovery_heartbeat_*`).
2. Effect delivery — recovery outcomes land through the durable receipt outbox; a crash between the release/fail act-tx and delivery is resumed or scheduled by the boot reconciliation and interval passes within the consumers' bounded attempt budgets; dead-letter is possible and completion is not promised. Verify `effect_receipts.state` and the `released`/`failed` event rather than assuming from the event row alone.
3. Budget refusals — a transition-budget-refused recovery performs no task/effect-bundle writes and retries write-free on later sweeps; the only possible write is the guard's own per-ceiling breach escalation (an `escalated` task-event row authored by the system actor `transition-budget` — the actor id of the event row, not metadata). Later refusals at the same or a lower ceiling stay write-free; a strictly higher ceiling can produce one new escalation.

### Daemon session stuck `running` while its standalone daemon is online and idle

**Problem:** A standalone daemon heartbeats and shows no active session, yet a session row stays `running` and holds the daemon's claim capacity, so its next claim returns no work.

**Cause/Behavior:** The daemon's final status write for that session was not acknowledged. The daemon records the outcome and retries it every 30 seconds for up to 24 hours, then replays it before startup recovery at the next start. It refuses to start, and does not poll, while a recorded outcome is not acknowledged; a final refusal such as a deleted session drops that record instead. Nothing is inferred from the heartbeat.

**Check:**

1. The daemon log — `Session outcome not acknowledged yet` names the session and the outcome being retried; `Session outcome acknowledged` confirms delivery.
2. `terminal-intents.json` in the daemon's data directory (`~/.orcy/daemon` or `ORCY_DAEMON_DIR`) holds the outcomes still owed, including failed session starts (worktree validation, workdir creation, CLI spawn, and a failed `running` status write after launch, recorded as `Session start failed after launch: <cause>`). It carries no credential and keeps at most 64 outcomes for 24 hours each.
3. `Daemon startup stopped` at start — the API refused or did not answer the replay. Check the API and daemon credentials, then restart the daemon.
4. `Session outcome unresolved` — the outcome was given up (24 hours, the 64-record limit, a record dated more than five minutes ahead of the daemon's clock, or a final refusal). The session now follows the crash recovery above: a daemon silent for ten minutes or a daemon restart lets that recovery settle the row.

---

## Workflow Orchestration

### Workflow gate not firing?

**Problem:** A task completed or was approved, but the downstream workflow gate's `satisfied` flag stays `false`.

**Check:**

1. **Event subscription channel.** The `workflowService` subscribes to `onTransition` (fires for all actions), NOT `onTaskEvent` (fires for only 4 lifecycle-completing actions). If you've added a new transition action, verify it goes through `emitTransition()` which calls `notifyTransition()`.
2. **Task is in an active workflow.** The service does a single indexed lookup: `SELECT 1 FROM task_workflow_gates WHERE upstream_task_id = ? AND workflow_id IN (SELECT id FROM workflows WHERE status = 'active')`. Check that the workflow's `status` is `active`, not `detached`.
3. **Action → gate type mapping.** The service maps `completed → on_complete`, `approved → on_approve`, `failed/rejected/released → on_fail`. Other actions (`started`, `submitted`, `claimed`, `created`) do NOT fire gates. Verify the action you expect is in the mapping.
4. **Conditional predicate.** If the gate has a `condition` column, the match config AND the condition must both be true. Check the API server logs for `workflow_evaluation_error` audit events — predicate evaluation failures are caught and logged, not thrown.

### Downstream task not claimable after redemption?

**Problem:** A recovery task was approved/completed (redemption fired), but the downstream task still can't be claimed.

**Check:**

1. **Recovery-spawned gates excluded.** The claim-time check `areAllWorkflowGatesSatisfied` excludes gates with `recoveryDepth > 0` from the blocking check. Verify the query includes the depth filter: `WHERE satisfied = 0 AND recovery_depth = 0`.
2. **Redemption actually fired.** Check `failure_contexts.resolved_at` for the recovery task's context — it should be non-null with `resolution_kind = 'redeemed'`. If null, the redemption hook didn't find the context (check `recovery_task_id` linkage).
3. **Gate type.** Redemption only satisfies `on_complete` and `on_approve` gates on the original failed task. `on_signal` and `on_manual` gates are NOT redeemed — they still need their own trigger.

### Recovery task not spawning?

**Problem:** A task failed within a workflow, but no recovery task was created.

**Check:**

1. **Failure handler configured.** Check `workflows.failure_handler` on the workflow row. If null and the gate's `matchConfig.failureHandlerOverride` is also absent, no recovery spawns. The handler must have a `recoveryTaskTemplate`.
2. **Per-task override.** Check `gate.matchConfig.failureHandlerOverride`. If the key is present and set to `null`, recovery is explicitly disabled for that task (even if the workflow has a default handler).
3. **Depth cap.** Check `gate.recovery_depth`. If it's >= 2, the spawn is skipped (two recovery attempts maximum). The `workflow.recovery_unrecoverable` notification should have fired.
4. **Idempotency marker.** Check `gate.recovery_task_id`. If non-null, a recovery was already spawned for this gate. Repeated failure events do not spawn additional recoveries.
5. **Failure action.** Only `failed`, `rejected`, and `released` (heartbeat-lost) trigger `on_fail` gates. A task that's `pending` or `claimed` doesn't trigger failure recovery.

### Experience signals not appearing in skill?

**Problem:** Agents are posting `signalType: "experience"` pulses, but they don't show up in the habitat skill document.

**Check:**

1. **Signal type consolidation.** Verify `signalType: "experience"` is in the consolidated `SIGNAL_TYPES` const at `packages/shared/src/types/signal.ts`. All consumers (API schema, MCP tool, UI config) import from shared.
2. **Skill ingestion branch.** Check `habitatSkillService.initSkillHooks()` — the `onPulseCreated` subscriber should branch on `signalType === "experience"` and call `ingestExperienceSignal` before the existing `ingestFromPulse` path.
3. **Category extraction.** The category lives in `pulse.metadata.experience`. If the metadata is missing or the category isn't one of the 7 valid values, the signal is defensively skipped.
4. **Category mapping.** `stuck`/`confused`/`backtrack → pitfall`, `surprised`/`ambiguous → domain_knowledge`, `smooth → pattern`, `sidetracked → anti_patterns`. That is the category a *new* signal cluster starts with — signals merge by normalized subject, so a `sidetracked` pulse matching an existing cluster keeps that cluster's category, and scoring can later reclassify a cluster to `pattern`. Only promoted signals render, so check the signal's `promotedToSkill` flag first: scoring promotes at strength ≥ 0.6, demotes below 0.2, and keeps the existing state in between. Then check the other sections: "Pitfalls", "Patterns", "Anti-Patterns", "Domain Knowledge", "Architecture & Conventions" and "Agent Insights".

### Template workflow not instantiating?

**Problem:** A template with a `workflowTemplate` is applied, but no workflow or gates are created.

**Check:**

1. **Column exists.** Verify `workflow_template` column exists on `mission_templates` (migration `0033_add_workflow_template_column.sql`). Check via `sqlite3 ~/.orcy/orcy.db ".schema mission_templates"` (`packages/api/orcy-dev.db` in a development checkout).
2. **`applyTemplate` extension.** The function should call `instantiateWorkflow()` when `template.workflowTemplate` is non-null. Check the API server logs for `TemplateValidationError` — duplicate keys, missing required variables, bad gate references, and bad join-spec references all surface as validation errors (400 response, not 500).
3. **Variable validation.** Required variables (those with `required: true` in `workflowTemplate.variables`) must be provided in the `variables` argument to `applyTemplate`. Missing required variables throw `TemplateValidationError`.
4. **Task key references.** Gate `upstreamTaskKey` and `downstreamTaskKey` must match a `key` on a `TaskTemplateEntry` in `tasksTemplate`. If keys are absent, they auto-generate as `task_1`, `task_2`, etc. Check that references match.

---

## Triage (v0.23)

### Triage missions not being created

1. **No automation rules configured.** The `signal_pattern_clustered` scan creates missions directly (even with zero rules), but only if clusters cross threshold. Check: `GET /api/triage/clusters/top?habitatId=X` — if empty, no clusters are detected.
2. **Threshold not met.** Default is 3+ signals sharing the same normalized subject within 7 days. Fewer signals = no cluster. Adjust by posting more signals or waiting for accumulation.
3. **Active-triage suppression.** If a triage mission already exists for the clusterKey (status `open` in `triage_cluster_missions`), new clusters for the same key are suppressed. Resolve or close the existing triage mission first.
4. **All signals are triage-generated.** Signals with `metadata.triageGenerated: true` are excluded from clustering (loop prevention). Verify the pulses don't carry this flag.

### Triage investigation task not getting claimed

The investigation task is a normal task that requires a **configured daemon agent** (v0.14). Without a daemon + agent (Claude/Codex/etc.) registered in the habitat, the task sits unclaimed. Check daemon status via `GET /api/daemon/status`.

### Finding triage record not created

Finding triage records are created when a finding **enters triage** (either via critical-single event trigger or via cluster detection). Posting a finding via `orcy_pulse` alone does NOT create a `finding_triage` record — the finding must trigger triage first. Check: `GET /api/triage/findings?habitatId=X` to see existing records.

### Agent quality triggers not firing

1. **Sample size too small.** Default minimum is 5 tasks. Agents with fewer completed tasks are skipped.
2. **Score above threshold.** Default threshold is 40/100. Healthy agents (score ≥ 40) are not flagged.
3. **No rules configured.** The scan evaluates quality but only fires actions if automation rules with trigger `agent_quality_degraded` exist.


### Enforcement migration deferred (TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY)

The Finding Triage enforcement migration (`0068`) is applied by the staged production migration runner only after the additive watermark (`0064`–`0067`) commits and a versioned preflight attests the database is clean of BLOCKING anomalies. When blocking anomalies exist, enforcement is withheld, every later migration stays pending with it, and the log shows `TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY`. The database schema is now behind the running version, so the API boots **recovery-only**: it refuses normal operation instead of failing with missing-column errors, and leaves your rows exactly as they are. Enforcement is retried on every restart.

**What recovery-only looks like**

| Signal | Value |
|---|---|
| `GET /health` | `200` — the process is alive (liveness only) |
| `GET /ready` | `503` with `code: "TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY"` |
| Every other route — both `/api/v1` and `/api`, `/sse`, `/api/shared`, the UI, unmatched paths | `503` with the same `code`, before credentials are checked |
| API log | `Finding Triage enforcement deferred: blocking preflight anomalies present`, then `Orcy API is in recovery-only mode` |
| Workers, schedulers, plugins | not running |
| `__drizzle_migrations` | stops at `0067_release_projection_epochs` |

There is deliberately no online route into recovery-mode diagnostics: the report is read from the database, below.

**1. Read the machine-readable anomaly report:**

```bash
sqlite3 "$DB_PATH" "SELECT anomaly_report FROM migration_preflight_attestations WHERE enforcement_migration_id = '0068_finding_triage_lifecycle_enforcement';" | python3 -m json.tool
```

Blocking anomaly classes (the only ones that defer enforcement):
- `active_identity_duplicate` — two or more non-terminal `finding_triage` rows sharing `(habitat_id, cluster_key, finding_kind)`.
- `finding_resolution_duplicate` — two or more `triage_resolutions` rows with `source='finding_triage'` for the same `source_id`.

Advisory diagnostics (malformed evidence JSON, terminal rows without Resolution Records, unusable Mission links, unprovable provenance, invalid recurrence edges) are REPORTED but never block enforcement.

**2. Back up the database with SQLite** (required before any manual remediation):

```bash
sqlite3 "$DB_PATH" ".backup '$DB_PATH.bak-$(date +%Y%m%d%H%M%S)'"
```

Use `.backup`, not `cp`: the database is in WAL mode, and a plain copy can miss committed pages that are still in `DB_PATH-wal`. The backup is safe to take while the API runs — a recovery-only API writes nothing after boot.

**3. Stop the API** before writing to the database, so nothing holds it open while you repair it:

```bash
systemctl --user stop orcy-api   # installer-managed service
orcy serve stop                  # or an `orcy serve` process
```

**4. Remediate.** Survivor choice is human-only — the system never picks. Typical remediation for `active_identity_duplicate` is to terminalize the duplicate with a full Resolution Record (keeping the row you consider canonical active):

```sql
INSERT INTO triage_resolutions (id, habitat_id, cluster_key, skill_category, source, source_id, root_cause, resolution, resolved_at)
  VALUES ('<uuid>', '<habitat>', '<cluster>', '<category>', 'finding_triage', '<duplicate_finding_id>', '<root cause>', '<note>', datetime('now'));
UPDATE finding_triage SET status = 'wontfix' WHERE id = '<duplicate_finding_id>';
```

For `finding_resolution_duplicate`, delete or archive the redundant Resolution row(s), keeping exactly one per Finding.

**5. Retry.** Start the API again (`systemctl --user start orcy-api`, or `orcy serve start`). The staged runner re-runs the preflight on every boot while enforcement is pending; a clean result writes a fresh attestation and applies enforcement and every later migration in the same boot. `GET /ready` returns `200` and the workers start again. A repeated `TRIAGE_ENFORCEMENT_PREFLIGHT_DIRTY` means blocking anomalies remain — re-read the report.

**Never** apply `0068` by hand or via raw `migrate()`: its internal `CHECK (anomaly_count = 0)` guard aborts without a current clean attestation by design.

### Enum CHECK migration deferred (ENUM_CHECK_ENFORCEMENT_DIRTY)

Migration `0090` adds enum CHECK constraints one column at a time. An invalid
legacy value or an orphaned Task Event can defer enforcement for its column.
Clean columns still commit their CHECKs. The journal holds `0090` and every
later migration until all seven CHECKs exist.

When one of the held migrations supplies schema required by the running version,
the API starts in recovery-only mode. `GET /health` returns `200`. `GET /ready`
and normal requests return `503` with `ENUM_CHECK_ENFORCEMENT_DIRTY` and the held
and blocking migration tags. Seeds, workers, schedulers, and plugins stay stopped.
If the pending set is compatible, the same per-column diagnostic is logged
and normal readiness remains available.

1. Stop the API and back up the SQLite database before editing rows.
2. Read the dirty attestations for `0090` and use their column and archive
   information to inspect the affected rows.

   ```sql
   SELECT enforcement_migration_id, anomaly_report
   FROM migration_preflight_attestations
   WHERE enforcement_migration_id GLOB '0090_documented_enum_check_constraints:*'
     AND clean = 0;
   ```

3. Correct each legacy value to the appropriate supported value for that row.
   For orphaned Task Events, inspect the preserved rows in
   `task_events_orphans_0090` and reconcile the broken Task references before
   retrying. Follow the journal by leaving migration markers and constraints
   for the runner to manage.
4. Restart the API and check `GET /ready`. The runner retries the pending CHECKs,
   then applies later migrations in order. If readiness still returns `503`,
   reread the attestations and boot log.

---

### Old client gets 400 LEGACY_PATCH_RETIRED on triage PATCH

**Problem:** A pre-cutover client sends `PATCH /api/triage/findings/:id` (any legacy body shape — no-work `{status, bucket}`, link-only `{triageMissionId, expectedMissionVersion}`, unlink `{triageMissionId: null}`, mixed, terminal, or `targetRelease*`) and receives `400 LEGACY_PATCH_RETIRED`.

**Cause:** The legacy PATCH compatibility adapter was retired after v0.40.0 closed its announced compatibility window. The route is now a zero-write stub: it performs no body parsing, no authority check, and no DB access; it logs one deprecation warning (`triage legacy PATCH retired (LEGACY_PATCH_RETIRED)`) alongside the 400. Earlier granular codes (`LEGACY_PATCH_UNLINK_REMOVED`, `LEGACY_PATCH_TARGET_RELEASE_SUPERSEDED`, `LEGACY_PATCH_TERMINAL_REQUIRES_RESOLUTION`, `LEGACY_PATCH_WORK_BEARING_REJECTED`, the `LEGACY_LINK_*` family) no longer exist — every shape gets the single retirement response.

**Fix:**

- Remediation is a CLIENT UPGRADE, not a server change — do not re-add any PATCH shape
- Corrective work is created via `POST /triage/findings/:id/route` (all buckets, including no-work); links are activated/terminalized exclusively through the lifecycle commands (`route`/`activate`/`resolve`/`wontfix`)
- There is intentionally no supported way to sever a committed corrective link via the API

### Read-only user gets 403 on triage route/activate/resolve/wontfix

**Problem:** A user with the `viewer` role receives 403 (`VIEWER_WRITE_DENIED` at the transport; `TRIAGE_NOT_AUTHORIZED` if caught by the in-transaction re-check) on the four triage lifecycle commands, including in un-teamed habitats where reads succeed.

**Cause:** Lifecycle writes require human write capability (`admin`/`editor`). The `viewer` role is read-only by definition — the role check applies even where habitat membership alone would grant access (un-teamed habitats), and is re-verified inside the lifecycle transaction against the persisted `users.role`.

**Fix:**

- Grant the user `editor` (or `admin`) if they should triage; viewers keep full triage READ access
- If a JWT claims `editor` but the 403 still fires, the persisted `users.role` was demoted after the token was issued — the in-transaction check caught it; have the user re-login after the role change

## Error Code Reference

All API errors follow this format:

```json
{
  "error": "Human-readable message",
  "code": "MACHINE_READABLE_CODE",
  "details": {}
}
```

> **Note:** Many route handlers perform manual Zod validation and return `{ error, details }` without the `code` field. The `code` field is only guaranteed when errors pass through the global Fastify error handler plugin.

| HTTP Status | Code | Description |
|-------------|------|-------------|
| 400 | `VALIDATION_ERROR` | Request body or query params failed Zod validation |
| 401 | `UNAUTHORIZED` | Missing or invalid API key / JWT token |
| 403 | `FORBIDDEN` | Authenticated but not authorized (domain mismatch) |
| 404 | `NOT_FOUND` | Resource not found |
| 409 | `CONFLICT` | State conflict (task already claimed, version mismatch) |
| 412 | `PRECONDITION_FAILED` | A conditional request for a UI asset (a file under `/app/` or the SPA fallback document) failed its `If-Match` or `If-Unmodified-Since` condition; the response is this JSON envelope, not the file |
| 416 | `RANGE_NOT_SATISFIABLE` | A `Range` request for a UI asset (a file under `/app/` or the SPA fallback document) asked for a byte range the file cannot satisfy; the response is this JSON envelope with `Content-Range: bytes */<file size>`, not the file |
| 429 | `RATE_LIMITED` | Rate limit exceeded |
| 500 | `INTERNAL_ERROR` | Unexpected server error |
| 503 | `SERVICE_UNAVAILABLE` | Service unavailable (shared responses; some routes use a specific code) |

### Validation Error Details

When `code` is `VALIDATION_ERROR`, the `details` field contains Zod validation errors:

```json
{
  "error": "Validation failed",
  "code": "VALIDATION_ERROR",
  "details": {
    "fieldErrors": {
      "title": ["Too small: expected string to have >=1 characters"]
    }
  }
}
```

---

## FAQ

### How do I reset everything?

Orcy ships no Compose deployment, so there is no container-runtime stop command to run. Pick the procedure for how your instance is actually run — development checkout or installed instance are different setups with different database files and stop commands.

#### Development checkout

1. Stop the foreground development process with Ctrl-C in the terminal running `pnpm dev` (or `pnpm dev:api`).
2. **Warning — whole-database data loss.** Deleting the database destroys the entire database and all of its data. A new empty database is created on the next start.

   ```bash
   rm -f packages/api/orcy-dev.db packages/api/orcy-dev.db-wal packages/api/orcy-dev.db-shm
   ```

3. Optionally reinstall dependencies while stopped (`rm -rf node_modules packages/*/node_modules`, then `pnpm install`), then restart with `pnpm dev`.

#### Installed instance

1. Stop the API with the command that matches how it is running: `orcy serve stop` for a detached `orcy serve` process (Ctrl-C in its terminal for a foreground one), or `systemctl --user stop orcy-api` for the installer-managed service.
2. **Warning — whole-database data loss.** Deleting the database destroys the entire database and all of its data. A new empty database is created on the next start.

   ```bash
   rm -f ~/.orcy/orcy.db ~/.orcy/orcy.db-wal ~/.orcy/orcy.db-shm
   ```

   If `DB_PATH` is configured, delete the file at `DB_PATH` instead of `~/.orcy/orcy.db`, together with its exact `DB_PATH`-wal and `DB_PATH`-shm sidecars (append `-wal` and `-shm` to that configured path).

3. Restart with the corresponding command: `orcy serve start`, or `systemctl --user start orcy-api`.

For a production deployment, follow the backup, recovery, and upgrade procedures in [DEPLOYMENT.md](./DEPLOYMENT.md) rather than deleting the database file directly.

**Seed behaviour.** `pnpm db:seed` seeds the same database the development API opens (`packages/api/orcy-dev.db`, resolved as an absolute repo-anchored path by `scripts/dev-db-path.mjs`), so it repopulates the API after this reset. Existing legacy data at the repository root `orcy-dev.db` is migrated when the canonical main file is absent: the legacy database is written with SQLite `VACUUM INTO` to a temporary sibling file and atomically linked into a fresh standalone canonical file only after completion (folding committed WAL data in; stale orphan canonical `-wal`/`-shm` sidecars are removed first; an existing canonical file is never overwritten), and legacy files are removed only after the snapshot succeeds; when both main files exist, the canonical file is kept untouched and the legacy root files are left in place with a notice naming the legacy file as an unused leftover. A second run against an already-seeded database fails closed before writing because the database already contains seeded agents (`claude-dev` and/or `codex-dev`), so the script exits non-zero and leaves every table unchanged; concurrent seed runs are serialized by a SQLite file lock (`<db>.lock.db`) so the second refuses after the first commits. Reset the development database as above before re-seeding if you want fresh sample data.

### How do I create a new agent?

```bash
curl -X POST http://localhost:3000/api/agents \
  -H "Content-Type: application/json" \
  -d '{"name": "my-agent", "type": "claude-code", "domain": "backend", "capabilities": ["typescript"]}'
```

Save the returned `apiKey` — it's shown only once.

### How do I change an agent's domain?

```bash
curl -X PATCH http://localhost:3000/api/agents/<agent-id> \
  -H "Content-Type: application/json" \
  -d '{"domain": "frontend"}'
```

### How do I view the audit log for a task?

```bash
curl http://localhost:3000/api/tasks/<task-id>/events?limit=50
```

### Can multiple agents work on the same board?

Yes. Each agent sees only tasks matching its domain. Use `requiredDomain` on tasks to route work to specific agent types.

### Can a human also move tasks?

Yes. The UI allows drag-and-drop between columns. Human actions use `optionalAuth` — the reviewer ID comes from the JWT token or is passed in the request body.

### How does the system handle failures?

The API handles task failures natively. If an agent cannot complete a task, it can mark the task as failed using `POST /tasks/:id/fail`. Failed tasks return to the pending pool for re-claiming.

### How do I run E2E tests?

```bash
# Ensure API and UI are built
pnpm build:api
pnpm build:ui

# Run Playwright tests
node run-e2e.js
# or
cd packages/ui && pnpm exec playwright test
```

The E2E runner and the standalone Playwright config both honor `PORT`
(default 3000). If port 3000 is taken, run the harness on another port:
`node run-e2e.js --api-port 4100`.

## Effect Receipts

**Symptom: an effect receipt is stuck `pending` with `attempts = 0` and no `nextRetryAt` / failure context appears.**
This MAY be the barrier working as designed — first confirm the deliverer is
running (boot-owned worker, 5 s cadence) and this is not simply fresh work:
`failure_context` waits for the sibling `workflow_gates` receipt to reach a
terminal state, and `retry_ladder` waits for BOTH siblings; barrier waits never
burn attempts. Inspect the gates sibling WITHOUT pinning `state=pending` (a
`state=pending` query cannot show a dead-lettered sibling) — query both states
or omit `state`: `GET /habitats/:hid/effect-receipts?consumer=workflow_gates`.
If it is dead-lettered, the context/retry receipts still proceed (partial-stamp
capture semantics) on the next deliverer pass.

**Symptom: a receipt or detector target is `dead_letter`.**
Its attempt budget (8 reservations) is exhausted — `lastErrorCode` carries the
fixed code (`consumer_threw`, `rate_limited`, `lease_expired`,
`outcome_unrecovered`, …). Remedy the cause (re-enable the
plugin, restore handler health), then requeue via
`POST /habitats/:hid/effect-receipts/:receiptId/requeue` (admin; optional
`targetId` for per-target scope). Nothing requeues automatically: dead letters
are operator-visible by design.

**Symptom: detector signals for a failure did not fire, and a `skipped` plugin run carries `plugin_removed_or_disabled`.**
The detector was enrolled when the failure froze its target list but its plugin
was no longer loaded at delivery — an authorized terminal skip, NOT an exhausted
dead-letter (requeueing cannot replay it: a delivered target requeues 409, and
the frozen event's target set is never resurrected). Inspect the run row and the
enrollment/config; re-enroll or reload the plugin for FUTURE failure events
(a plugin enrolled AFTER the failure is deliberately invisible to that event —
frozen target list).

**Note: `lastErrorCode` values are fixed allowlisted codes.** Raw plugin handler
messages are never persisted or logged anywhere in the effect-receipt path
(`plugin_runs.error` on receipt-driven rows carries the same fixed codes).
