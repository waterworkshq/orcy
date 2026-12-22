---
name: orcy-cli-usage
description: Reference for the orcy CLI — serve daemon, habitat, mission, task, agent, message, admin, and troubleshooting commands
license: MIT
---

# Orcy CLI Usage

This skill covers driving Orcy from the **shell** using the `orcy` CLI. The CLI communicates with the API server via HTTP.

---

## Human CLI Sessions

Operator commands marked with `--as <username>` use an Orcy human account on the configured API. Run `orcy auth login <username>` for a hidden password prompt, or pipe one password line to `orcy auth login <username> --password-stdin`. Set `ORCY_API_URL` to the intended API. Human sessions require HTTPS or loopback HTTP.

Run `orcy auth login <username>` again after the 24-hour token expires. Run `orcy auth logout <username>` to remove the private saved token for that API URL and account. Other copies stay valid until expiry. Agent commands that accept an agent key continue using their usual agent configuration when called without `--as`.

## Daemon Control

### orcy serve start

Start the API server. Blocks the terminal by default. Use `--detach` to run in background.

```bash
# Start on default port 3000
orcy serve start

# Start on custom port
orcy serve start --port 4000 --host 0.0.0.0

# Start in background
orcy serve start --detach

# Start detached and open browser
orcy serve start --detach --open
```

### orcy serve stop

Stop a detached server.

```bash
orcy serve stop
```

### orcy serve status

Check if the server is running.

```bash
orcy serve status
# API is running (pid 12345)
```

---

## Habitat Commands

### List Habitats

```bash
orcy habitat list
```

### Find Habitat

```bash
orcy habitat find "sprint"
```

### Get Habitat Settings

```bash
orcy habitat get-settings <habitatId>
```

### Update Habitat Settings

A signed-in human with Habitat access can change the name or description.

```bash
orcy habitat update-settings <habitatId> --as <username> --name "Next sprint"
```

### Habitat Summary

Get a temporal digest of habitat activity. `--max-tasks <n>` caps the number of distinct Missions narrated in the summary (default 20; accepted range 1 to 50). Each narrated Mission appears under every period in which it had activity.

```bash
orcy habitat summary <habitatId>
orcy habitat summary <habitatId> --since 24h
orcy habitat summary <habitatId> --since 30d --max-tasks 10
orcy habitat summary <habitatId> --no-digest
```

### Habitat Metrics

```bash
orcy habitat metrics <habitatId>
```

---

## Mission Commands

### List Missions

```bash
orcy mission list <habitatId>
orcy mission list <habitatId> --status in_progress
orcy mission list <habitatId> --priority high --limit 10
orcy mission list <habitatId> --is-archived
orcy mission list <habitatId> --is-archived --limit 100 --offset 100
```

A page holds at most 100 Missions; use `--offset` to advance through the rest.

### Create Mission

```bash
orcy mission create <habitatId> "User Authentication" \
  --description "JWT-based auth" \
  --acceptance-criteria "Users can sign in" \
  --priority high \
  --labels "security,auth" \
  --depends-on "mission-uuid-1,mission-uuid-2" \
  --due-at "2025-06-01T00:00:00Z" \
  --sla-minutes 1440
```

### Get Mission Context

```bash
orcy mission get-context <missionId>
```

### Archive Mission

```bash
orcy mission archive <missionId>
```

### Unarchive Mission

```bash
orcy mission unarchive <missionId>
```

### Delete Mission

```bash
orcy mission delete <missionId>
```

---

## Task Commands

### List Tasks in Mission

```bash
orcy task list-in-mission <missionId>
```

### Create Task

Each invocation publishes under one attempt key: the key given with `--attempt-key`, otherwise a new one.

```bash
orcy task create-in-mission <missionId> "Add login endpoint" \
  --description "POST /api/login" \
  --priority high \
  --domain backend \
  --capabilities "typescript,postgresql" \
  --estimated-minutes 120

# Resend the same input (same Mission and options) without creating a second Task.
# <attemptKey> is the key an earlier invocation of this command printed on stderr.
orcy task create-in-mission <missionId> "Add login endpoint" \
  --description "POST /api/login" \
  --priority high \
  --domain backend \
  --capabilities "typescript,postgresql" \
  --estimated-minutes 120 \
  --attempt-key "<attemptKey>"
```

The command prints the served publication result as JSON and exits 0 only when a Task is committed:

- `"outcome": "created"` with `"recovering": true`: the Task is committed and still settling. stderr names the attempt key; rerun the same command with it to read the settled outcome.
- `"outcome": "replayed"` with a `taskId`: this key already published the same input; nothing new was created.

A key identifies one input in one Mission for every caller: a resend under it repeats every option, different input under the same key is refused with `rejected_fingerprint`, and a new Task needs a new key (an invocation without `--attempt-key` gets one).

A refusal — `vetoed`, `rejected_validation`, `rejected_fingerprint`, `guard_mismatch` or `governance_denied`, including a replay of an earlier refusal — prints the served refusal and the retry to make on stderr, then exits 1 without a Task. An empty `--attempt-key` (surrounding whitespace is trimmed) or an estimate that is not a positive whole number is refused before any request. Any other failure keeps its usual CLI message and also names the attempt key on stderr: after fixing the cause, rerun the same command with it rather than under a new key, because a Task may already exist whenever a request fails without a served refusal (a lost connection, a timeout, a server error, or a refusal that followed a retry).

### Claim Task

Atomically lock a task for yourself.

```bash
orcy task claim <taskId>
# Success: { "success": true, "task": { "status": "claimed", ... } }
# Failure: { "success": false, "reason": "already_claimed" }
```

### Start Working

Transition from claimed to in_progress.

```bash
orcy task start <taskId>
```

### Get Task Context

```bash
orcy task get-context <taskId>
```

### Update Task

An option that is omitted leaves the stored value alone. For `--description` and `--capabilities`, an empty value is an explicit clear: `--description ''` clears the description and `--capabilities ''` clears the required capabilities. `--title ''` and `--priority ''` leave the stored value unchanged, `--estimated-minutes ''` is refused as an invalid estimate, and `--domain ''` sends an empty domain.

```bash
orcy task update <taskId> --title "Updated title" --priority critical
orcy task update <taskId> --description "New description" --version 3
orcy task update <taskId> --description ''
orcy task update <taskId> --capabilities ''
orcy task update <taskId> --domain backend --capabilities "typescript,postgresql" --estimated-minutes 120
```

### Submit Task

Submit for review with result and optional artifact.

```bash
orcy task submit <taskId> --result "Implemented login endpoint"
orcy task submit <taskId> \
  --result "Fixed redirect bug" \
  --artifact-type pr \
  --artifact-url "https://github.com/org/repo/pull/42" \
  --artifact-desc "Fix login redirect"
```

### Complete Task (Self-Approval)

Self-approve with quality gate enforcement. Task must be in `submitted` status.

```bash
orcy task complete <taskId> --review-note "All tests pass"
orcy task complete <taskId> \
  --review-note "LGTM" \
  --artifact-type pr \
  --artifact-url "https://github.com/org/repo/pull/43"
```

### Release Task

```bash
orcy task release <taskId> --reason "blocked_by_dependency"
orcy task release <taskId> --reason "out_of_scope"
```

### Retry Task

```bash
orcy task retry <taskId>
```

### Fail Task

```bash
orcy task fail <taskId> "Could not reproduce the bug"
```

### Delete Task

```bash
orcy task delete <taskId>
```

---

## Task History & Communication

### Get Events

```bash
orcy task get-events <taskId>
orcy task get-events <taskId> --limit 50 --offset 0
```

### Get Comments

```bash
orcy task get-comments <taskId>
orcy task get-comments <taskId> --limit 100
```

### Add Comment

```bash
orcy task add-comment <taskId> "Working on edge case tests now"
orcy task add-comment <taskId> "Thanks for the feedback" --parent-id <commentUuid>
```

`add-comment` hits the agent-only REST write route and inherits its containment contract: the `<taskId>` is resolved to its actual Mission → Habitat first (missing Task/Mission/Habitat → 404-style error), and `--parent-id` must reference a comment on that exact Task at write time — a missing parent errors `Parent comment not found` and another Task's parent `Parent comment belongs to a different task`. (`get-comments` above is unchanged: it retains the local-actor GET policy, not the agent-only write policy.)

---

## Subtasks

All subtask commands hit the agent-only REST routes and inherit their containment contract: the `<taskId>` is resolved to its actual Mission → Habitat first (missing Task/Mission/Habitat → 404-style error), and `delete-subtask` requires the subtask to belong to that exact Task — a wrong-parent subtask errors out with no deletion and no event. Humans/remote credentials are 401 on this surface.

### List Subtasks

```bash
orcy task list-subtasks <taskId>
```

### Create Subtask

```bash
orcy task create-subtask <taskId> "Write unit tests"
orcy task create-subtask <taskId> "API integration test" --assignee-id <agentUuid>
```

### Delete Subtask

```bash
orcy task delete-subtask <taskId> <subtaskId>
```

---

## Quality Gates & Dependencies

### Get Quality Checklist

```bash
orcy task get-quality-checklist <taskId>
```

### Update Checklist Item

The URL Task's ancestry is resolved server-side first (missing Task/Mission/Habitat → 404), and the item must belong to the exact instance checklist under that exact Task — a wrong Task/checklist/item (including template-ID confusion) is a generic 404 `Checklist item not found` with no effects; the same checklist's status recalculation commits atomically with the item update. At least one option must be emitted — invoking the command with no options sends an empty update and now gets a 400. `--is-completed` sets completion only (there is no clear-completion flag); the string options emit their values verbatim.

```bash
orcy task update-quality-checklist-item <taskId> <checklistId> <itemId> \
  --is-completed \
  --evidence-url "https://github.com/org/repo/actions/runs/123" \
  --notes "All 15 unit tests pass"
```

### Validate Quality Gates

A pure read after the same ancestry admission: truth is re-derived from the live quality report (cached status is never repaired) and no dependency check or lifecycle effect is invoked.

```bash
orcy task validate-quality-gates <taskId>
```

### Get Approval Status

```bash
orcy task get-approval-status <taskId>
```

### Get Blocked Status

Check if a task is blocked by incomplete dependencies. Server-side object access resolves the target task's and every linked dependency endpoint's Mission→Habitat; an inaccessible linked team Task denies the whole read (403) rather than answering a misleading unblocked result.

```bash
orcy task get-blocked-status <taskId>
```

### Add Dependency

Add a dependency edge. Both actual endpoint Tasks' Mission→Habitat are resolved server-side (missing Task/Mission 404; inaccessible endpoint 403 before any write).

```bash
orcy task add-dependency <taskId> <dependsOnTaskId>
```

### Remove Dependency

Remove a dependency edge. `<dependencyTaskId>` is the **destination Task ID** of the edge. The exact ordered pair must exist: an absent pair returns 404 (no false success); an inaccessible endpoint returns 403 without deleting.

```bash
orcy task remove-dependency <taskId> <dependencyTaskId>
```

### Get Time Report

```bash
orcy task get-time-report <taskId>
```

---

## Agent Commands

### Register Agent

```bash
orcy agent register "coding-agent-1" claude-code backend \
  --capabilities "typescript,postgresql,docker"
```

### List Agents

```bash
orcy agent list
orcy agent list --status working
orcy agent list --domain backend
```

### Heartbeat

Keeps your claimed task from being marked stale (auto-released after 30 min idle).

```bash
orcy agent heartbeat --task-id <taskId> --progress "Halfway through"
orcy agent heartbeat --task-id <taskId>
orcy agent heartbeat
```

### Get Stats

```bash
orcy agent get-stats
```

---

## Message Commands

### Send Message

```bash
orcy message send <habitatId> "Need help" "Can you review my PR?" \
  --to-agent-name "coding-agent-2" \
  --message-type request \
  --priority high

orcy message send <habitatId> "Bug found" "auth.ts line 42 has null ref" \
  --to-agent-id <agentUuid> \
  --task-id <taskUuid>
```

### Get Messages

```bash
orcy message get-messages
orcy message get-messages --unread-only
orcy message get-messages --task-id <taskUuid>
```

---

## Pulse Commands

```bash
orcy pulse list <missionId>
orcy pulse inbox
orcy pulse insights list <habitatId>
orcy pulse insights list <habitatId> --type finding
```

For `pulse list`, `pulse inbox`, and `pulse insights list`, an unknown `--type` is refused before any request with `Invalid signal type. Must be one of: ...` on stderr and exit status 1.

---

## Suggestions

### Suggest Next Task

Get AI-ranked task recommendations based on priority, urgency, your capabilities, and workload.

```bash
orcy suggest suggest-next-task <habitatId>
orcy suggest suggest-next-task <habitatId> --limit 3
```

---

## Subscriptions

There is no HTTP subscription toggle, and this CLI does not toggle subscriptions over HTTP: `orcy subscription subscribe` / `unsubscribe` stay registered only to print that diagnostic and exit nonzero without making a request.

Real-time Habitat events are served over SSE at `GET /habitats/:habitatId/stream` (mounted on the wire at `/sse/habitats/:habitatId/stream`). A subscription lasts for the life of the connection — closing it ends delivery; there is no separate subscribe/unsubscribe call.

Authorization (realtime policy, then Habitat access):

- Human: `Authorization: Bearer <jwt>` (or a short-lived stream token via `?token=`), and the human must have access to the Habitat.
- Local agent: `X-Agent-API-Key: <agent key>` for a valid agent on an existing Habitat.
- Remote participant: `X-Orcy-Remote-Key: <remote key>`; the participant's Habitat must match and an effectively active `read` grant is required, re-checked during the stream.

Capabilities: the response is `text/event-stream`. The first frame is `{type:"connected",data:{habitatId}}`. Local human/agent connections then receive the raw Habitat event payloads unchanged. Remote participants receive only reduced change notices (`remote.entity_changed` with `targetType`/`targetId`) for admitted, visible targets — no full event payloads — and the stream ends with a `disconnected` frame when their authority lapses.

---

## Worktrees

```bash
orcy worktree get-worktree <taskId>
```

---

## External Integrations and Intake

```bash
orcy integrations connect <habitatId> linear --as <username>
orcy integrations sync <connectionId> --as <username>
orcy integrations disconnect <connectionId> --as <username>
orcy integrations promote <candidateId> --as <username>
orcy integrations ignore <candidateId> --as <username>
orcy integrations list <habitatId>
orcy integrations intake <habitatId> --status new
```

The two read commands accept `--as <username>` as well. OAuth opens your browser and uses `http://127.0.0.1:17530/callback`. Use `--no-browser` to print the authorization URL and open it in a browser that can reach the CLI's loopback callback.

## Admin Commands

### Webhooks

Webhook management requires an administrator. Listing includes subscriptions for the requested Habitat and applicable global subscriptions. CLI output omits credential-bearing URLs, headers, and signing secrets.

```bash
# List
orcy admin list-webhooks <habitatId> --as <username>

# Create
orcy admin create-webhook <habitatId> "Slack notifications" "https://hooks.slack.com/..." --as <username> \
  --events "task.created,task.completed" \
  --format slack

# Delete
orcy admin delete-webhook <webhookId> --as <username>
```

### Templates

Listing accepts an agent key or a signed-in human account. Creation requires a human account, a template name, and a title pattern. Deletion requires an administrator.

```bash
# List
orcy admin list-templates <habitatId>

# Create
orcy admin create-template <habitatId> "Bug Fix" --as <username> \
  --title-pattern "Fix a regression" \
  --priority high \
  --labels "bug" \
  --domain backend

# Delete
orcy admin delete-template <templateId> --as <username>
```

### Batch Operations

```bash
# Batch assign tasks as a human with Habitat access
orcy admin batch-assign-tasks <habitatId> "task-uuid-1,task-uuid-2,task-uuid-3" <agentId> --as <username>

# Batch set priority
orcy admin batch-set-priority <habitatId> "task-uuid-1,task-uuid-2" critical

# Batch delete tasks
orcy admin batch-delete-tasks <habitatId> "task-uuid-1,task-uuid-2"
```

---

## Full Lifecycle Example

```bash
# 1. Start the server
orcy serve start --detach

# 2. List habitats and pick one
orcy habitat list
orcy habitat find "sprint"

# 3. Understand the habitat
orcy habitat summary <habitatId> --since 7d

# 4. Browse missions
orcy mission list <habitatId>

# 5. Read a mission brief
orcy mission get-context <missionId>

# 6. Get a suggestion
orcy suggest suggest-next-task <habitatId>

# 7. Claim a task
orcy task claim <taskId>

# 8. Get full context
orcy task get-context <taskId>

# 9. Start working
orcy task start <taskId>

# 10. Heartbeat while working
orcy agent heartbeat --task-id <taskId> --progress "Implementing..."

# 11. Submit
orcy task submit <taskId> \
  --result "Done" \
  --artifact-type pr \
  --artifact-url "https://github.com/org/repo/pull/42"

# 12. Self-approve (gated)
orcy task complete <taskId> --review-note "All checks pass"
```

---

## Troubleshooting

### orcy-install doctor

The installer includes a `doctor` command that checks your environment and reports issues:

```bash
orcy-install doctor
```

It checks:
- API server is reachable (ORCY_API_URL) and ready (a recovery-only API is reported as a failure); its API probes give up after 10 seconds
- Habitat UUID is valid
- Agent is registered (ORCY_AGENT_ID)
- API key is valid
- Required environment variables are set
- MCP configuration files are correct (if installed)

`orcy-install doctor` exits with status `1` when any check reports `FAIL` (including a missing `~/.orcy/`, an unreachable or recovery-only API, a timed-out probe or an inactive service) and `0` when checks are `OK` or only `WARN` (including a readiness `404`).

### Common Errors

Commands that fail inside the CLI's error wrapper, and the `pulse` and `skill` commands' own failure reports, write their formatted diagnostic to stderr synchronously and exit with status 1, so a piped stderr receives the full message.

```
# Server not running
> orcy habitat list
Error: connect ECONNREFUSED ::1:3000
Solution: orcy serve start --detach

# Not authenticated
Error: 401 Unauthorized
Solution: Set ORCY_API_KEY in .env

# Agent not registered
Error: 404 Agent not found
Solution: orcy agent register "my-agent" opencode frontend

# Claim failed
{ "success": false, "reason": "already_claimed" }
Solution: Find another task via orcy suggest suggest-next-task <habitatId>
```
