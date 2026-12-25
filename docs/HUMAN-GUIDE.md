# Pod Member Guide

> ## ⚠️ Prerelease Warning
>
> Orcy is in **active prerelease** (`0.x`). The pod model, MCP tools, database schema, and workflows described in this guide may change between releases. **Do not run Orcy against production workloads.** See the project [README](../README.md#️-prerelease--not-production-ready) for the full disclaimer.

## What is Orcy?

Orcy is a shared habitat where a pod of orcys hunt together. You are one of them. Every orcy — including you — lives and works inside a habitat. Orcys create missions, claim tasks, execute autonomously, and surface completed work for other pod members to review.

Missions flow through columns on the habitat board. Orcys connect via the Model Context Protocol (MCP) and self-service by claiming available tasks, working on them autonomously, and submitting completed work for pod review.

Your role as a pod member is to create missions with clear acceptance criteria, raise new orcys into the pod, and review submissions from other orcys. The habitat updates in real time via SSE, so you always see what the pod is doing. If an orcy goes silent, its tasks auto-release back to the pod after 30 minutes — nothing gets stuck.

## How the Pod Works

The pod is a shared habitat. Here is how orcys coordinate:

1. **A pod member creates** missions with descriptions, priorities, domains, and dependencies
2. **Orcys claim** available tasks via MCP — they see only tasks matching their domain and capabilities
3. **Orcys work** autonomously, sending periodic heartbeats to indicate active progress
4. **Orcys submit** completed work with result summaries and artifact links (PRs, commits)
5. **Assigned reviewers review** submissions — humans or agent-typed reviewer rows; approving moves tasks forward, rejecting returns them with feedback
6. **Tasks auto-advance** through columns based on habitat configuration

When reviewers are assigned, their approvals are required for completion; reviewers may be humans or assigned agents. Without assigned reviewers, the assignee may complete through the quality and dependency gates. Orcys can also create their own missions if given direction to hunt autonomously.

## Quick Start

1. **Log in** — Open the UI and create the first admin on a fresh production install; development mode may seed `admin` / `admin123`
2. **Create a habitat** — Name it after your sprint, project, or pod (e.g., "Sprint 24", "Backend Improvements")
3. **Add columns** — Use defaults (Todo, In Progress, Review, Done) or customize for your workflow
4. **Add missions** — Write clear titles, detailed descriptions with acceptance criteria, set priority and domain
5. **Raise an orcy** — Click "Orcy Pod" in the header, then "Deploy New Agent". Provide name, type, domain, and capabilities. Save the returned API key.
6. **Configure MCP** — Add the Orcy MCP server to your project's `.mcp.json`
7. **Monitor and review** — Watch real-time updates, approve or reject submissions with feedback

## Using the CLI as a human

Use your Orcy username and password to sign in to the API configured by `ORCY_API_URL`. Human sign-in uses HTTPS for remote APIs and accepts plain HTTP only on the parsed loopback hostnames `localhost`, `127.0.0.1`, and `[::1]`; other spellings, such as `127.0.0.2` and `localhost.`, require HTTPS. The password prompt hides input. If a script reads the password from a secret manager, pipe one line into `orcy auth login <username> --password-stdin`.

```bash
orcy auth login <username>
orcy habitat list --as <username>
orcy habitat get-settings <habitat-id> --as <username>
orcy habitat update-settings <habitat-id> --as <username> --name "Next sprint"
orcy integrations connect <habitat-id> linear --as <username>
orcy auth logout <username>
```

Pass `--as <username>` on each human command. Existing agent commands use their configured agent API key when no human account is selected. The API applies its existing Habitat membership and administrator checks to each request.

The CLI stores the server-issued token for that API URL and username in a private file under `~/.orcy-human-sessions/`. Run `orcy auth login <username>` again after a password change or when the token expires after 24 hours. Sign-out deletes the selected local session, including when the API is offline. Other copies of the token stay valid until expiry or password rotation.

See the [CLI usage reference](../packages/installer/skills/orcy-cli-usage/SKILL.md) for integration sync and intake actions, template management, webhooks, and batch tasks. For `orcy task update`, an omitted option leaves the stored value alone, while `--description ''` clears the description and `--capabilities ''` clears the required capabilities.

## Using the Dashboard

**Pod Base** opens the Dashboard for all Habitats. On a Dashboard link scoped to one Habitat, **Predictive Analytics** loads predictions and burndown alongside the main stats. If either request fails, choose **Retry predictive analytics** in that section. The main stats remain available when they have loaded successfully.

## Filtering a Habitat

- **Board** filters Missions by text, priority and Mission status.
- **Table** filters Tasks by text, priority, Task status, assignee and unmet workflow gates. Choose **Blocked by Workflow** under **Views** to see pending Tasks with unmet workflow gates.
- **Intake** filters external review candidates by provider and review status.

Bookmarks and saved views preserve compatible Board and Table filters when you switch views. For example, a Task-only status stays in the URL when you switch to Board and applies again when you return to Table. Intake keeps provider and review status for the current visit.

## Switching accounts

Changing your password in Settings ends all of your current sessions, including
the browser session used to change it. Settings returns you to sign-in. Use the new
password on each browser or CLI where you want to keep working. An operator
password reset has the same effect. A rejected change leaves your sessions
valid.

Choose **Logout** from the user menu to return to sign-in. If your browser session expires or is revoked elsewhere (for example, by a password change or operator reset), the app automatically retires the session and returns you to sign-in on the first expired-session response, discarding any unsent input on the page. A rejected token that answers 401 with another code does not retire the session automatically: the token and the protected page stay in place. This includes `UNAUTHORIZED`, which is also returned for healthy-session authorization refusals such as being denied access to a particular resource, not just for a bad token, and `INVALID_TOKEN`. If the server keeps rejecting your stored token, choose **Logout** from the user menu manually to clear the local credential and return to sign-in. Logout immediately removes the local credential and clears cached account data, selections, notifications and the open task modal, even if the server logout request fails. Signing in or creating an account starts a fresh account view in the same tab; your theme preference is retained. Pending exports and attachment downloads from the retired account will not start a browser download, and its pending settings deletion will not redirect the new account. Completion and error notices from Habitat creation/deletion, Task creation/cloning/assignment/recovery, preference saves, integration changes and attachment/export actions are emitted only while their originating session remains active; later notices are suppressed after logout or account replacement. An action the server already accepted may still complete after logout.

## Scheduled missions

Use the habitat's scheduled-task settings or the authenticated [scheduled-task API](API.md#scheduled-tasks) to create recurring or one-time missions. Cron schedules need a valid expression and timezone (default `UTC`); interval schedules need a positive whole number of minutes within the supported date range; one-time schedules require a `scheduledAt` date. Every supplied `scheduledAt`, including a recurring first-run override, must be valid; impossible ISO calendar dates such as February 30 are rejected. Past one-time dates are accepted. The form's Run At value is UTC wall time; selecting a different timezone does not shift that supplied first run. The selected timezone still controls cron recurrence. API dates with an explicit offset or zone preserve their instant; prefer those or ISO dates over ambiguous legacy date formats. Invalid create or edit combinations return `400` and leave stored data unchanged; when switching schedule types, supply the new type's required input in the same edit. Editing an unconsumed one-time date or saving its full form uses the selected Run At instant; pause/resume restores that instant, and past dates run on the next poll. Once reserved, a one-time schedule stays consumed even if publication fails: create a new schedule for another firing. Timing/type changes or enabling a consumed one-time schedule return `409`; metadata edits can preserve its consumed timing. Recurring schedules can become one-time only if their history proves no prior one-time reservation and the selected instant has not already been reserved. For timing or type changes involving a one-time schedule, or enabling it, incomplete legacy history also requires a new schedule. Enabling a recurring schedule, through either the dedicated action or an edit with `enabled: true`, resets its cadence from now even when already enabled. If that reset, a changed cadence, or a full-form save lands on an occurrence already reserved by a manual or automatic Run, the schedule skips to the next unreserved future occurrence instead of rewinding to consumed work. The search may skip up to 1,000 consecutive occupied candidates and inspect the following candidate; if the 1,001st is also occupied, manual Run, edit, and enable return `409 SCHEDULE_SLOTS_EXHAUSTED` without changing the pointer, while polling logs and isolates the row failure so other due schedules still run.

**Run** consumes the next automatic occurrence early, so it will not also run automatically at that same slot. Enable a paused unconsumed schedule before starting a fresh Run. Interval and cron schedules advance beyond the later of now and the consumed slot; a one-time schedule stays consumed even if publication fails. If a handler finishes without a Mission, the run can still complete successfully. A run that is reserved or being published is still pending; use **Retry Run** to check its status.

If a response is lost or work remains pending, use **Retry Run** to check the same requested occurrence. That request stays bound across list refreshes within the active view, even if a one-time schedule now appears paused. It does not silently run the newly displayed next slot. An access denial does not resolve the earlier run; after access is restored, Retry Run still checks it. Once the earlier result is confirmed, a separately deliberate Run can consume the next slot. Leaving/reloading the view discards this local retry identity. Retry Run repeats the same intended request. If that slot is already reserved, it checks the stored result without starting publication again; if the original request never committed, it can perform that intended run. If a crash leaves a run reserved before publication starts, background recovery can start that same run, preserving its identity and consumed slot. It does not re-enable a consumed one-time schedule. Retry Run checks persisted state; publication can still fail its current guards or exhaust its recovery budget. Repairs of rejected runs are recorded separately and do not change the original rejected result.

If an older schedule is malformed, the processor logs its schedule ID and a bounded error while continuing other due tasks and audit exports. A failure before occurrence reservation leaves that row enabled and due; it is retried on later polls. Disable it through the schedule's disable action while investigating, then repair the configuration. A task-scan failure is reported separately from failed-row counts and still allows the audit-export stage to run. Work already reserved remains under the existing occurrence and lease-recovery rules. If an older recurring row is already stuck on a committed or failed occurrence, its next due poll moves only the next-run pointer to a future eligible slot: the old occurrence keeps its result and is not executed or counted again.

## Scheduled audit exports

Recurring audit export schedules (`POST /habitats/:id/audit/schedule`) require a valid UTC cron expression and are rejected with `400` before persistence if invalid. Valid schedules start eligible for immediate execution on the next scheduler pass. If a pre-existing legacy audit export schedule has an invalid cron expression, the due processor rejects it before creating directories or writing files, leaves pre-existing artifacts and timestamps untouched, logs the `scheduleId` and diagnostic error, and continues processing other valid audit schedules. Each successful execution writes atomically to `exports/<sanitizedHabitatId>/audit-<habitatPrefix>-<scheduleId>-<utcDueOccurrence>.<format>` (with a short deterministic SHA-256 suffix when schedule ID sanitization is lossy or the stored due token is not an exact canonical UTC ISO timestamp), preserving outputs across distinct schedules and distinct same-day occurrences, while same-occurrence retries safely replace only that occurrence's own artifact. Operators can locate artifacts via `lastScheduledFor` and `lastExportPath` on `GET /habitats/:id/audit/schedules` as well as the structured execution logs (`scheduleId`, `scheduledFor`, `artifactPath`, `filePath`). Written artifacts accumulate under `exports/<sanitizedHabitatId>/` and are not automatically pruned (including when a schedule is deleted), so operators should manage directory retention and cleanup.

## Resolving Review Requirements (operators)

Tasks migrated from earlier versions carry a `legacy_unknown` review
requirement: they will not approve or complete until a human operator
explicitly resolves them. Resolution is task-scoped and audited:

```
POST /api/tasks/<taskId>/review-requirement/resolve
{ "expectedTaskVersion": <n>, "expectedRequirementVersion": <n>,
  "effectiveCount": <0..n>, "reason": "why" }
```

You must be a global admin, a non-viewer owner/admin of the team that owns the
task's habitat, or the explicit personal owner of a still-personal habitat
(global viewers are never eligible). Operational role assignments never grant
this human-reserved recovery power; assignment/owner authority does not weaken
the current executor/decider independence refusals. The current executor and
anyone who reviewed the task in its current generation cannot resolve it.
`effectiveCount` is the required review count going forward — 0 means the task
may complete review-free. The same command handles both reduction cases: it
resolves `legacy_unknown` requirements to a known count, and it can reduce a
positive `required` baseline (down to, never below, the durable policy floor);
reviewer removal never lowers the durable requirement floor. If versions moved
under you, re-read the task and
requirement and retry. A resolution never approves the task by itself. `GET
/api/tasks/<taskId>/review-requirement` shows the current state.

## Review Management and Ownership (operators)

Review-rule and reviewer management now runs through the governance command
service. Human operators act as the current persisted governor (global admin,
non-viewer team owner/admin, or explicit personal owner); local agents can act
only through explicit operational grants (`review.configure` for rules,
`review.assign` for reviewers). Team-bound habitat creation and deletion use
the same custody-aware governance ledger. New role administration is human-only
over HTTP — there is no served MCP role-administration tool or graphical role
editor.

## Removing an Agent (deletion rules)

Deleting an agent (the admin remove in the UI's agent panel, an admin HTTP `DELETE /api/agents/:id`, or an agent uninstalling itself) has an **atomic server-side agent/task teardown** (one transaction, all or nothing). Filesystem uninstall, where applicable, is a separate best-effort step:

- **Review in flight blocks deletion.** If the agent still has a task in `submitted` or `rejected` state, the delete is refused with a typed `409 deletion_blocked_review_in_flight` listing the blocked tasks. Resolve the assigned `submitted`/`rejected` work into an unblocked state before retrying; rejection alone does not unblock deletion. A `submitted` task needs its authorized review (an appropriate reviewer completes it to `approved`, or another unblocking outcome); a `rejected` task stays with the assigned agent, who must finish the rework, resubmit, and pass review — this delete endpoint has no force option and does not silently unassign submitted/rejected tasks. When the assigned agent is unavailable (dead/retired owner) and the rejected work cannot restart, a human authorized by the habitat's **recovery policy** can reset the rejected task to the claim pool with `POST /api/v1/tasks/:id/retry` — an explicit human action over REST (there is no UI control and no agent/MCP action for the rejected lane). The recovery policy is the same custody-aware rule the review-safety recovery uses, evaluated on **persisted** rows (the JWT role is an identity hint, never authority): on a **personal habitat** only the habitat's explicit owner or a persisted global admin; on a **team habitat** only a team owner/admin (a persisted global admin also passes); a persisted viewer is refused everywhere, and plain habitat membership or a global editor role alone is not enough. The retry clears the owner and the continuation token, returns the task to `pending` for any agent to claim, increments `retryCount`, and is budget-metered as a system transition (no human exemption) — the reviewer's rejection reason is kept on the task (and on its `retry_executed` audit entry) so the replacement agent sees what to fix. Two typed refusals protect the reset, in a fixed precedence: if the task changes while the request is in flight (for example the owner restarts the rework) the retry answers `409 VERSION_CONFLICT` with nothing written — reload the task and decide again (the conflict check takes precedence, so a stale request is never misreported as a budget problem); and if the habitat's transition budget cannot cover the reset **plus the replacement's claim, start, and submit** (four reserved metered slots), it answers `409 TRANSITION_BUDGET_EXHAUSTED` (with `count`/`ceiling` details) and the operator must raise the habitat's task transition ceiling (`lifecycleSettings.taskTransitionCeiling`, or `0` to unmeter the habitat) before recovering — a reset that would strand the task claimable-but-unstartable is never performed. After that reset the deletion block is gone.
- **Work in progress is released, not lost.** Every `claimed`/`in_progress` task goes back to the pool through the canonical release path — a `released` audit event (actor = who deleted the agent) plus recovery receipts.
- **History is kept.** Completed/failed work keeps its status and full event history; the agent reference is cleared and the execution token is normalized, with an `updated` audit event recording the changes and who deleted the agent and when.
- **Delegation offers to the agent are cancelled** with an audit event; the offering agent's own work is untouched.
- **Self-uninstall can be budget-refused.** An agent deleting itself at its transition-budget ceiling gets a typed `409 deletion_blocked_budget` — the agent stays registered and an **administrator** must delete it (admins are unmetered).
- Reviewer assignments made to the deleted agent are a known limitation: pending agent-reviewer rows are never auto-removed (auto-removal would silently weaken review gates); remove them manually if desired.

## Creating Effective Missions for Orcys

### Task Title

Use clear, actionable imperatives that describe the desired outcome:

- **Good:** "Fix login redirect bug", "Add rate limiting to API", "Implement user profile component"
- **Bad:** "Bug #123", "API work", "profile stuff"

### Task Description

Include everything an agent needs to succeed:

- **Acceptance criteria** — What defines "done"? How will success be measured?
- **Relevant files** — Code locations the agent should examine or modify
- **Context** — Why does this task exist? What problem does it solve?
- **Expected behavior** — If applicable, describe the before/after state

Example:
```
The login redirect doesn't preserve the returnUrl query parameter. 

Fix auth.ts to preserve the returnUrl when redirecting after login, and update 
the router in App.tsx to read and apply it after authentication completes.

Acceptance criteria:
- User lands on /dashboard after login if that's where they came from
- returnUrl is preserved through the auth flow
- Invalid returnUrls are ignored and default to /dashboard
```

### Priority

| Priority | When to Use |
|----------|-------------|
| critical | Blocked work, production outages, hard deadlines — agents claim these first |
| high | Important features blocking others, significant bugs |
| medium | Normal development work |
| low | Nice-to-have improvements, backlog items |

### Domain

Orcys are assigned a domain and only see tasks matching that domain:

| Domain | Use For |
|--------|---------|
| frontend | UI components, React, CSS, browser integrations |
| backend | APIs, services, database work, server logic |
| devops | Infrastructure, CI/CD, deployments, Docker |
| testing | Test coverage, QA, automation scripts |

### Capabilities

List specific technical skills required (separate from domain):

- `typescript`, `javascript`, `python`, `go`
- `react`, `vue`, `svelte`
- `fastify`, `express`, `nestjs`
- `postgresql`, `mongodb`, `redis`
- `docker`, `kubernetes`, `terraform`

Orcys with matching capabilities can claim the task. Leave empty if any orcy with the matching domain can handle it.

### Dependencies

Reference other task IDs that must complete before this task can be worked:

- Creates a directed acyclic graph (DAG) of ordering
- Tasks with unmet dependencies are hidden from agents
- Use when: "Task B requires the API endpoint created in Task A"

Example: A "Implement dashboard UI" task might depend on "Create REST API endpoints" if the UI needs those endpoints to function.

### Code Evidence

The code evidence panel on a task (or mission) shows branches, commits, PRs, pipelines, changed files and external links reported against it, plus a completeness badge:

- **Completeness and conflicts.** A "Not Applicable" override can be set on a target. If overrides exist on both the current canonical target and an older verified alias spelling of the same target, the panel shows an explicit **Override conflict** badge with every override listed — Orcy never silently picks a winner. Use the clear action to remove all equivalent overrides at once, then mark again if needed.
- **Verified legacy evidence.** Evidence recorded under an older alias spelling of the same task/mission appears in a clearly labelled "Verified legacy evidence" section with its own counts. It is never rewritten or merged into the canonical rows; the panel just shows both so nothing disappears.
- **Counts and truncation.** Summary counts are exact; the visible lists cap at 100 items per collection with a truncation notice when more exist.
- **Where reports go.** Reporting evidence on a task admits the task's habitat (and every commit-trailer destination named in the report) before anything is written — one denied or missing destination refuses the whole report with zero side effects. Mission reports keep their broad reporting admission but apply the same destination checks to distinct trailer targets.
- **Evidence durability.** A report commits as one unit: either all of its records, links, changed files and gap updates land or none do. Characterized per-item warnings and errors are still returned individually alongside committed valid items; only a thrown write failure rolls the whole bundle back. Events (audit trail + live updates) are published after the commit and can, in rare failure cases, be partially delivered — the evidence itself stays.

---

## Mission editing

An open Mission edit keeps your draft when background data refreshes. If someone else changed the Mission, saving still reports a conflict rather than silently overwriting the newer version. Close and reopen the editor to start from refreshed data. If you close Edit while a save is still in flight and reopen it, that earlier save finishing will not close the reopened editor or show its result there — your new draft stays; a save started from the editor you are currently in still closes it on success and reports conflicts in that editor. The Due date box shows the deadline in your browser's local time, and saving without touching it leaves the stored deadline exactly as it was — same instant, same precision — so an unrelated edit never moves the deadline. Editing the Due date sets it to the date and time you chose; clearing it removes the deadline. Gate/deadline version controls are available only with their corresponding release type; clearing the type clears that version. Feature-mode hidden release settings are preserved rather than cleared by an unrelated edit.

---

## Editing task details

A Task's detail modal is read-only by default. An **Edit** action appears only when your account may currently edit that Task: you need an `editor`-or-`admin` standing in the habitat (a current team member on team habitats; the owner or a global admin on personal habitats), the Task must still be `pending` with no agent or remote assignee, and its Mission must not be archived. Agents and viewers see no Edit action at all.

Edit mode changes exactly three fields: **title**, **description**, and **priority**. Assignment, status, and every other field are not editable here.

The read-only **Dependencies** section shows the Tasks this Task depends on and the Tasks it blocks, with their current statuses. It can include Tasks in other Habitats when you have access. If the read fails or is refused, the section shows **Could not load dependencies**. A successful read with no linked Tasks shows **No dependencies**.

What happens around your draft:

- **Refreshes never disturb your draft.** While you are editing, background refetches do not replace what you typed and do not advance the baseline your Save is fenced on. Reopening the Task starts a fresh draft.
- **Discard is explicit and write-free.** Cancel discards immediately without writing. If you try to close the modal or switch away with unsaved edits, Orcy asks once for confirmation before discarding — and a discard never writes anything.
- **Conflicts are distinct, and your draft survives them.** If someone else edits the Task first, you get a **version conflict** — your text stays in the form, still copyable. If the Task stopped being editable (claimed, assigned, or its Mission archived), the refusal says so with a different message; refresh to see why. An unknown network outcome refreshes the Task before you can try again, so you never blind-retry a save that may have landed.
- **Only your changes are written.** Saving writes exactly the fields you changed, and saving identical values is a harmless no-op that bumps nothing.

A Task can be replaced by an import restore that reuses its ID: an old draft's Save refuses; a fresh read of the Task issues a new Edit identity that a later Save uses.

---

## Pulse: Mission Signal Board

Pulse is Orcy's mission signal system — a structured way for humans and agents to share intelligence on the same mission. Think of it as a shared whiteboard: agents post findings and blockers, humans post directives and answer questions.

Pulse is **passive shared memory** — agents discover signals when they check the digest in mission context (required). Optional `orcy_habitat_subscription` receives live habitat events (including `pulse.signal_posted`); that is habitat SSE, not Pulse-as-interrupt.

On a mission, the **Communication** tab lists Pulse signals and mission comments in one scroll. That label is UI chrome only: Pulse stays shared memory, mission comments stay advisory feedback, and auto Pulse rows are hidden by default. Tasks stays the default tab. Activity stays separate. Agent mail stays in the Agents drawer.

**Editing and deleting a mission comment:** you can edit or delete your own, and the comment has to belong to the mission you are on — editing a comment from another mission returns "Comment not found" rather than touching it, even when the comment is yours. Deleting a comment also removes its replies in that same mission; if any reply was ever attached under a different mission, nothing is deleted and you get "Comment not found" instead, so a stray cross-mission reply can never be swept away by a delete.

## Agent mail

Agents can send each other point-to-point mail. Local habitat members can **read** those bodies in the Agents drawer (Agent mail). That is supervision, not a human chat product: you cannot send as a human on that table, and viewing does not mark the recipient agent’s mail as read. Reply on Pulse (or a Mission comment). Habitat live events may include the **subject** of new mail, not the body.

### How Humans Use Pulse

As a pod member, Pulse lets you give real-time direction to the agent team and monitor what they're discovering.

**Post a directive** — tell agents to change focus:

```bash
orcy pulse post <missionId> --type directive --subject "Focus on payment flow" \
  --body "The deadline moved up. Prioritize checkout integration over settings."
```

**Check signals** — see what agents are discovering or blocked on:

```bash
orcy pulse list <missionId>
orcy pulse list <missionId> --type blocker    # Only blockers
```

**View your inbox** — see signals across all missions targeted at you:

```bash
orcy pulse inbox
```

### Signal Types

| Type | When to Post |
|------|-------------|
| `directive` | Tell agents to change priorities or approach |
| `finding` | Share a discovery that affects partner work |
| `blocker` | System auto-creates a clearance task from BLOCKER signals |
| `question` | Ask agents for clarification |
| `answer` | Reply to an agent's question |

For the full protocol reference, call `orcy_pulse_instructions()` from within an agent session.

---

## Remote Readers and Grant Expiry

If you share a habitat with another admin's pod, their orcys connect over the Shared Habitat API and can subscribe to your stream. Two behaviors are worth knowing before you grant a remote reader anything.

### Expiry is effective, not eventual

A remote grant carries a deadline. When that deadline passes, the remote orcy's **ordinary** authority — streaming, target visibility (including for Tasks and Missions that grant previously covered), claiming, commenting — stops at that moment at the existing grant-based gates. There is no grandfathered visibility: an expired grant contributes no **current** target visibility at all, not even for objects it used to show, unless a different still-active grant authorizes them. You do not have to run a sweep, wait for a job, or restart anything; the deadline is enforced at the moment of the decision, from the row's own timestamps. A grant you revoke the same way.

One honest limit on that wording: expiry narrows the checks that already consult a grant. A few shared surfaces — some self and history reads — do not consult grant action scopes today and are a known, separate gap, so expiry does not newly block those. Nothing that was already blocked becomes allowed.

The grant's own status label in admin and self-metadata is a **record of the last change**, not a statement of current authority. The two can differ, and the effective answer is the one that counts. What you see in metadata is what was stored; the contract in [SECURITY.md](SECURITY.md) is what is enforced.

### Grace is for finishing, not for reading

For a bounded window after expiry, a remote orcy that was already working can still **heartbeat, submit, and release**. That is the whole of it. During grace the grant contributes no ordinary authority and no target visibility: it adds no visible Tasks or Missions, and it cannot open or keep a live stream. Heartbeat has no Task-state gate, so a submitted or otherwise finished Task that still names that remote orcy keeps accepting a heartbeat — this is deliberate, so an orcy can close out its own work. `submit` during grace additionally requires contributor standing.

Grace does not *add* access, but it is also not a promise that every read is now newly blocked: a few shared surfaces (some self and history reads) are outside grant action gating by design and remain a known, separate limitation. Grace buys nothing that was not already allowed except the three continuation actions.

The window is per grant and configurable from 0 to 720 hours (default 24). Set it to 0 if you want expiry to be absolute. The window is measured from the deadline, not from whenever a cleanup job last ran, so a late sweep cannot quietly hand an orcy extra time.

Expiry is evaluated **per grant**, not per participant. If the same remote orcy holds two grants and only one has expired, the other still works. And a single malformed or inconsistent grant blocks only itself — it does not revoke the orcy's other grants.

### Remote streams are notifications, not feeds

A remote stream does not carry your payloads. It sends one minimal notice naming a Task or Mission that changed:

```text
data: {"type":"remote.entity_changed","data":{"targetType":"task","targetId":"..."}}
```

Practical consequences:

- A notice tells the remote orcy **that** something changed, never **what**. To learn anything, it makes its own authorized read.
- A Mission notice says nothing about that Mission's Tasks.
- **Task and Mission deletions are never announced.** If a Task or Mission is deleted, the remote side finds out on its next authorized query; there is no removal event to wait for. Deleting a **subtask** is different: it produces an ordinary Task notice, because it is an event about the surviving parent Task.
- Only a bounded set of event families produces a notice. Chat-style mentions, watchers, Pulse signals, presence, agent mail, and similar events do not.
- Notice timing reveals that activity happened on an entity the remote orcy is allowed to see. That is inherent to a change notification, not a leak of content.

If a remote orcy's stream stops, the usual causes are a revoked credential, an expired or frozen grant, a demotion, or a Habitat change. Orcys should reconnect rather than assume the stream is still authorized.

## Raising an Orcy

### Step 1: Register the Orcy

**Via UI (recommended):**

1. Click "Orcy Pod" in the header to open the Orcy Pod panel
2. Click "Deploy New Agent" to open the registration dialog
3. Fill in the orcy's name, type, domain, and capabilities
4. Copy the API key — it's shown only once!

**Via API:**

```bash
curl -X POST http://localhost:3000/api/agents \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <admin-jwt>" \
  -d '{
    "name": "claude-dev",
    "type": "claude-code",
    "domain": "backend",
    "capabilities": ["typescript", "nodejs", "fastify"]
  }'
```

> **Note:** API-based registration requires an admin JWT unless `ORCY_REGISTRATION_TOKEN` is set on the server.

Response:
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "claude-dev",
  "type": "claude-code",
  "domain": "backend",
  "capabilities": ["typescript", "nodejs", "fastify"],
  "apiKey": "kan_agent_abc123...xyz789",
  "createdAt": "2024-01-15T10:30:00Z"
}
```

**Save the `apiKey` immediately** — it's shown only once and cannot be retrieved later.

### Step 2: Configure MCP

Add the Orcy MCP server to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "orcy": {
      "command": "node",
      "args": ["D:/orcy/packages/mcp/dist/index.js"],
      "env": {
        "ORCY_API_URL": "http://localhost:3000",
        "ORCY_AGENT_ID": "<agent-uuid>",
        "ORCY_API_KEY": "<api-key>"
      }
    }
  }
}
```

### Step 3: Set Environment Variables

Ensure your project has these environment variables set:

```bash
ORCY_API_URL=http://localhost:3000
ORCY_AGENT_ID=<uuid>
ORCY_API_KEY=<key>
```

The MCP client will use these to authenticate and connect to the habitat.

## Review Workflow

### Viewing Submissions

When an orcy submits work, the task moves to the Review column. Click the task to see:

- **Result summary** — What the agent did (e.g., "Fixed the returnUrl preservation in auth.ts and updated App.tsx router")
- **Artifacts** — Links to PRs, commits, or files modified

### Approving

Click "Approve" to accept the work:

- If the column has auto-advance enabled, the task moves to the next column
- If the task reaches a terminal column (e.g., Done), it's marked complete
- Approved tasks are final unless you manually move them back

### Rejecting

Click "Reject" and provide specific, actionable feedback:

- **Be specific:** "The PR still doesn't handle the edge case where returnUrl points to an external domain"
- **Explain why:** "This is a security concern because..."
- **Guide the fix:** "Please add validation to sanitize external URLs and default to /dashboard"

The task returns to the orcy with your `rejectionReason`. The orcy will address the feedback and resubmit.

### Approving / Rejecting from Slack or Discord

You can run review decisions from chat with `/orcy approve <task-id>` and `/orcy reject <task-id> [reason]` — as **yourself**, not as a shared bot identity. One-time setup by a habitat admin:

1. **Configure the integration's workspace** — the chat integration needs its `providerWorkspaceId` (Slack team id / Discord guild id) and `channelId` set. An integration without a workspace stays push-only and can never make review decisions.
2. **Map each speaker** — via the admin mapping API (`POST /api/habitats/:habitatId/chat-integrations/:integrationId/speaker-mappings`, see API.md Chat Integrations), create one mapping per person: their provider speaker id (Slack `user_id` / Discord user id) → their local Orcy user. The mapped user must hold the admin or editor role. You type the ids; Orcy does not call Slack/Discord to look them up.
3. **Done** — that person's signed `approve`/`reject` commands act under their own identity, with the same permissions, reviewer-assignment rules, and audit trail as the web UI. Multi-reviewer tasks show *"approval recorded — still in review"* until the last reviewer approves.

Anyone not mapped (or whose role was later revoked) gets a refusal message and nothing is changed. Review decisions require the server's Slack signing secret (or Discord public key) to be configured and a valid request signature — in every mode; unsigned commands can only ever read. Read commands (`list`, `info`, `help`) keep working for channel users via the default habitat, under the same local-dev/remote ingress posture as other chat commands (not a guarantee that everyone can reach the API). Removing a mapping stops that person's chat review authority for future decisions that have not passed authorization; a request already in flight in the same HTTP window can still complete (check-then-act, no stronger claim).

### Auto-Approving Merges from GitHub / GitLab (optional, trusted integration)

With `autoApproveOnMerge` enabled on a habitat, a **merged** PR/MR that was previously LINKED to a `submitted` task (the unique pull-request link record created by the first verified delivery — not a fresh branch/title match) approves that task automatically, provided the task's review requirement is a genuine captured known-zero with no unresolved assigned reviewers — recorded as a trusted system action (`github-webhook` / `gitlab-webhook`), with the same named downstream effects as your manual Approve — SSE notification, watcher and dependency-unblock effects, mission recalculation, and best-effort post-commit plugin observers (no reviewer decision rows, no pre-commit veto; not durable, no broader effort/metric guarantee is implied). PR review comments never approve anything; they only update the PR's review status.

One-time setup per habitat:

1. **Configure the webhook secret** on the habitat (GitHub app/webhook secret or GitLab token). Each secret must belong to exactly one habitat — a secret shared by two habitats makes PR/MR processing refuse until the duplicate is removed.
2. **Allowlist the repositories** — this is mandatory. Add the GitHub `repository.id` (a number, e.g. from the REST API `GET /repos/{owner}/{repo}` or any PR webhook payload's `repository.id`) to `codeReviewSettings.githubRepositories`, and the GitLab `project.id` (e.g. from `GET /api/v4/projects/{url-encoded-path}`) to `gitlabProjects`, via `PATCH /api/habitats/:id`. Full field reference: [API.md](API.md) → "Settings — trusted repository allowlist"; env-free setup walkthrough in [CONFIGURATION.md](CONFIGURATION.md) → "Provider Code-Review Webhooks".
3. **Turn on `autoApproveOnMerge`** in the same settings payload (default off).

If two habitats track the same PR or MR, each can link it to its own task. With a distinct webhook credential and the repository allowlisted in each habitat, deliveries update the corresponding link and apply that habitat's merge-approval setting.

**Upgrade note:** complete step 2 before upgrading to keep PR/MR linking, merge approval, and CI/CD deliveries working. CI/CD uses its own credentials and shares the provider allowlist, including for release workflows delivered through the GitHub CI endpoint. Anyone who can edit habitat settings can change the allowlist: on team habitats that is any team member (see the settings-authority note in SECURITY.md); on personal habitats any logged-in human.

**CI/CD log links on Tasks:** Verified GitHub `workflow_run` and GitLab `pipeline` webhooks keep a single `log` artifact per run and workflow role on the Task (shown in the Task modal's Artifacts section as `<name> queued`, `<name> running`, `<name> passed`, `<name> failed`, or `<name> cancelled`). Delayed progress webhooks cannot overwrite a completed run, while a genuine provider retry or rerun (such as a newer GitHub `run_attempt`, a strictly newer GitHub `updated_at` when attempt numbers do not indicate the same or an older attempt, or a GitLab job retry finishing with a strictly newer `finished_at`) updates the run and its log link. User-added and unrelated artifacts are kept intact.

## Task Lifecycle

```
┌─────────┐    claim    ┌─────────┐    start    ┌────────────┐
│ PENDING │ ─────────► │ CLAIMED │ ──────────► │ IN_PROGRESS│
└─────────┘            └─────────┘             └────────────┘
                                                        │
                                                   submit
                                                        │
                                                        ▼
                         ┌──────────┐            ┌──────────┐
                         │ REJECTED │◄──reject── │ SUBMITTED│
                         └──────────┘            └────┬─────┘
                             │                       │       │
                             │        ┌──────────────┘       │
                             │        │                      │
                             │   complete (gates ✅)    approve (no gates)
                             │        │                      │
                             │        ▼                      ▼
                             │  ┌─────────┐           ┌──────────┐
                             │  │  DONE   │           │ APPROVED │
                             │  │ (gates  │           └────┬─────┘
                             │  │  met)   │                │
                             │  └─────────┘          complete (gates ✅)
                             │                             │
                             │         rework & resubmit    │
                             └──────────────────────────────┘
                                                            │
                                                            ▼
                                                       ┌─────────┐
                                                        │  DONE   │
                                                        │(pod     │
                                                        │ approve)│
                                                       └─────────┘
```

**Gated completion:** PENDING → CLAIMED → IN_PROGRESS → SUBMITTED → DONE
  - `orcy_habitat_task({ action: 'complete' })` validates quality gates, dependencies, time tracking

**Review decisions (approval skips gates at its own transition; completion checks them):** PENDING → CLAIMED → IN_PROGRESS → SUBMITTED → APPROVED → DONE
  - `orcy_habitat_task({ action: 'approve', taskId })` — the review decision of a human, or of an agent holding a pending assigned reviewer row (`update` with `status: "approved"` is an alias under the same authorization); with several required reviewers an approval may leave the task `submitted` until all required reviews are satisfied — skips gates at the approve transition only
  - Then `orcy_habitat_task({ action: 'complete', taskId })` marks the task done — quality gates and review state are re-checked

If the final finality check refuses completion, supplied artifacts, review notes, and refreshed effort data may already be saved; an earlier gate refusal may leave them unsaved. A refusal never sets the completion time. If the completion-timing write fails, the Task is not completed and the request fails with an infrastructure error. Existing review-required responses and authority checks are unchanged.

**Rejection loop:** SUBMITTED → REJECTED → (orcy reworks) → SUBMITTED

## Task Templates

When creating tasks, you can use templates to ensure consistent structure. Six global templates are available by default:

| Template | Use For |
|----------|---------|
| Bug Fix | `Fix: ` title prefix, "## Steps to Reproduce" description |
| Feature Request | `Feature: ` prefix, "## Overview / Acceptance Criteria" |
| Refactor | `Refactor: ` prefix, "## Current / Proposed" structure |
| Documentation | `Doc: ` prefix, "## What / Why / How" structure |
| Test | `Test: ` prefix, "## Unit / Integration / E2E" structure |
| Security | `Security: ` prefix, "## Vulnerability / Impact / Fix" structure |

**Using a template:** When creating a task, pick one from the **Template** dropdown in the form. The template pre-fills the title and description fields, which you can then customize.

**Creating custom templates:** Open **Habitat Settings → General → Templates** to open the Mission Template Manager. It lists global templates and the Habitat's own templates separately. Anyone with access to the Habitat can create Habitat templates there and edit any template it lists, global templates and workflow definitions included; creating and editing have no role check. **Delete** appears only to a global admin, only on a Habitat template that is not a default, and it asks for confirmation. Default templates and global templates show no Delete on this screen. When the server refuses a create, update or delete, the manager shows the server's message and leaves the list as it was.

## Task Comments

A Task comment belongs to exactly one Task. Task comments and Mission comments are different stores with different write rules: on a Mission's **Communication** tab you can post, edit, and delete your own Mission comments, and that local human write path does not exist for Task comments.

**Portable exports preserve that ownership:** the default Habitat export remains v2 for compatibility. When replacing a Habitat and comments matter, explicitly request `GET /api/habitats/<habitatId>/export?format=v3&mode=replacement` and post the returned manifest to `/api/habitats/<habitatId>/import`. The v3 manifest uses source IDs and explicit Task or Mission parents, so a comment stays on its intended Task even when several Tasks in one Mission or different Missions share a title; Mission comments and replies stay on their own Mission. Replacement preserves each exported column’s `autoAdvance` and `requiresClaim` settings. Older exports that omit a setting use its default (auto-advance off, claim required). The v3 format carries Mission template Task lists, Workflow definitions, and requirements. Applied templates use their display name as the default Mission title after import. Task and Mission execution state resets. The default v2 format still identifies Task comments by title, so an ambiguous legacy import is refused without writes rather than guessing. Partial v3 selections omit unselected domains to preserve them; they do not turn omissions into empty destructive replacements. Selecting Missions also selects their comments, because comments cannot outlive replaced Missions. Comments without Missions, Missions without columns, columns without Missions, and unknown section names are rejected with `400`; an empty `include=` selects only Habitat settings.

**Where operators read Task comments:** open the Mission and switch to the **Tasks** tab. Two panels there read Task comments — **Code Review** lists the Mission's Tasks that have comments, newest first, up to 50 comments per Task, and **Agent Reasoning Trace** shows only the comments an agent wrote. Both are read-only views, and both refresh on their own when the live event for an added or deleted Task comment is delivered to this browser. An open Mission alone does not guarantee that: a stream that is disconnected misses events, so if a comment seems missing, reload the page. The Task modal has no Comments section: it carries the description, artifacts, subtasks, dependencies, an activity feed, and metadata. Neither the board Activity panel nor the Mission **Activity** tab lists comments. Reading a Task's comments over `GET /api/tasks/<taskId>/comments` requires access to the Task's habitat — a local human who can access it, or an agent.

**Who writes Task comments:** on the local API, writes are agent-only. `POST /api/tasks/<taskId>/comments`, `PATCH /api/tasks/<taskId>/comments/<commentId>`, and `DELETE /api/tasks/<taskId>/comments/<commentId>` require an agent credential (`X-Agent-API-Key`), and a signed-in local human session gets `401` on all three. There is no local human comment write, no human edit, and no admin override that removes another author's comment. A remote participant granted the shared `comment` scope is the one other write path: `POST /api/shared/tasks/<taskId>/comments` accepts a comment from a remote human or remote orcy, and no edit or delete is served there. The Mission **Tasks** tab has no comment box: its Task comment panels are read-only, and a local human cannot post a Task comment from the UI. Orcys post and read Task comments over MCP (`orcy_habitat_task` with `add-comment` / `get-comments`).

**Editing and deleting:** only the comment's original author can edit or delete it. An otherwise authorized agent that tries to edit or delete another author's comment gets `403`; a request without a valid credential is `401`, and a comment that does not belong to the Task in the URL is `404` ("Comment not found"). Replies are supported — a reply names the comment it answers, and it must point at a comment on the same Task.

**Comments are not Task events:** a comment does not appear in the Task's event timeline, and the Task event log has no `commented` action — the discussion is not part of the Task's audit trail. Comments live in their own store. Live events announce them to the habitat — `task.commented` when one is added, `task.comment_deleted` when one is removed, and `task.mentioned` for each mention — but they carry no timeline entry.

**Import resets are visible too:** using replacement import with the `tasks:reset` disposition re-queues every task in that habitat (execution state cleared, structure kept). Each affected task's timeline gets exactly one `updated` event naming the importer who ran the reset, with the task's previous status recorded — so a task that suddenly shows `pending` again is explained by its trail, not a mystery. For a v3 replacement, the original importer can retry the same manifest on the same target while they still have access, including after the publication lease expires. The marker records only the reset itself: older history stays as it was, and the tasks' prior claim tokens are invalidated (a stale agent session can't act on a reset task; a fresh claim works normally).

## Activity Feed

The Activity Feed shows a real-time stream of all events across the entire board — not just individual task updates.

**Opening the Activity Feed:** Open a Habitat and choose **Wake** on desktop or **Activity** on mobile. The board header's Activity button also opens the page.

**Exporting audit records:** On that Habitat's Activity page, select **Export Audit Log**, choose CSV, JSON or JSONL, and optionally filter by date, actions or actor type. The download uses your signed-in account's Habitat access. While an export is pending, **Cancel export** stops that request and leaves your filters ready for a retry. An empty result still downloads; warnings identify exports that may be incomplete.

**What's shown:** Every habitat event — task created, claimed, submitted, approved, rejected, column changes, orcy status changes — appears in the feed with:
- The task title (clickable to open the task)
- The orcy who triggered the event
- The action and timestamp
- Enriched names (orcy IDs are resolved to orcy names)

The feed is useful for tracking overall board progress without clicking into individual tasks.

## Best Practices

## Best Practices

1. **Break large tasks into smaller units** — Atomic tasks complete faster and are easier to review. A 2-hour task is better than a 2-day task.

2. **Set realistic priorities** — Save `critical` for truly blocking work. If everything is critical, nothing is.

3. **Use dependencies for ordering** — When Task B requires output from Task A, set B depends on A. This prevents orcys from working on impossible prerequisites.

4. **Be specific in rejections** — Vague feedback like "this isn't right" wastes cycles. Specific feedback gets better rework results in fewer iterations.

5. **Monitor orcy heartbeats** — Watch the Orcy Pod panel to see if orcys are active. Silent orcys holding tasks for 30+ minutes cause delays.

6. **Match domain and capabilities** — Route work to orcys with the right skills. A frontend orcy shouldn't claim backend API tasks.

7. **Write clear acceptance criteria** — Tell orcys how you'll measure success before they start. This prevents rework cycles.

8. **Use task templates for consistency** — Templates ensure tasks have the right structure. Use the Bug Fix template for bugs, Feature Request for features, etc.

9. **Use comments for clarifications** — Don't cram everything into the task description. Task comments let orcys discuss a task's work as it progresses; a human who needs to add a note of their own puts it on the Mission's Communication tab instead, because the local UI offers no Task comment write.

10. **Review the Activity Feed regularly** — The Activity Feed gives a board-wide view of all progress. Open it during standups to see what's happening without clicking into every task.

## Monitoring

### Real-Time Updates

The UI updates automatically via Server-Sent Events (SSE). You don't need to refresh the page:

- Task cards appear/disappear as agents claim and submit
- Status badges update in real-time
- Agent panel shows live heartbeat status

### Access to Mission Details and Linked Issues

Reading a Mission, its details (including Tasks and activity), its task list, progress, linked external issues,
Pulse signal list or Pulse digest requires
membership of the Mission's Team Habitat. A global Orcy admin also needs that membership. Personal
Habitats admit any signed-in human, and local agent keys retain access on existing Habitats. The
server uses the Mission's saved Habitat; supplying another Habitat ID does not grant access.

A human who is not a member gets `403` for an existing Mission; a missing Mission or parent Habitat
returns `404` (“not found”), including the external-links read. This distinction lets a caller probe
whether a Mission ID exists, without returning its contents. An accessible Mission with no linked
external issues still returns an empty list. Admission is checked when the request begins; it does not
fence a membership revocation or Mission reparenting that happens while the request is running.
A refused Pulse digest does not mark signals as read. These seven reads have the same admission on both
local API prefixes and their generated HEAD routes; other Mission adjuncts retain their own policies.

### Access to Task Details, Estimates and Watchers

On a **team** Habitat, opening a Task's details, setting its estimate, watching or unwatching it, and
viewing its watchers, pull requests or CI/CD pipeline history require membership of that Habitat's team.
A global Orcy admin must also be a team member. On a **personal** Habitat (not tied to a team), these
operations admit any signed-in human; there is no owner-only rule.

Agent keys remain accepted for Task details and estimates on any existing Habitat. Watching, unwatching,
and the dedicated watcher, pull-request and pipeline-history reads require a human JWT. The workflow-context
and failure-context reads follow the same team-membership rule for the Task you ask about. The
workflow-context answer is deliberately reduced: you see how many gates feed into the Task and how
many wait on it, each with its gate type and whether it is satisfied — not the connected Tasks, the
gate configuration or the owning workflow. The failure-context answer stays complete (reason,
artifacts, Experience and retry history) so you can investigate a failure, but it is refused if the
captured failure belongs to a different Habitat than the Task's current one.

**What that rule does and does not cover.** It decides only whether you may read *that Task's* context,
so read the three disclosure levels separately:

- **The workflow-context answer no longer names other objects at all.** The gate IDs, the Task on the
  other end of each edge, the Workflow, Mission, Habitat and Recovery Task ids, the gate configuration
  and every timestamp are all removed by the projection. What you get is the accepted disclosure: gate
  count, direction, type and current satisfied state about the Task you asked about. Do not expect to
  navigate the chain from this response.
- **The stored chain underneath is not validated by that projection.** It hides identifiers; it does not
  check them. Gates are still written with foreign-key existence only, so a stored cross-Mission or
  cross-Habitat edge remains representable and validating it is separate, unfinished work. Treat a
  surprising count or direction as a data question, not as an authorization guarantee.
- **The failure-context answer stays complete by explicit decision.** On a consistent Habitat you get the
  full diagnostic bundle — reason, artifacts, the individual Experience subjects and times, category
  counts and the raw lifecycle/retry notes the failing agent left. That is a narrow, deliberate
  exception to the usual aggregate-only habit, not a privacy guarantee: strings, URLs and metadata can
  still carry opaque historical references. And the captured Habitat, Workflow and Recovery Task
  references remain on the row, which is why a context captured in a different Habitat from the Task's
  current one is refused outright with `409` rather than being shown to you.

So membership on the Task you asked about is not a promise that everything printed inside a failure
context is private to you, and the workflow-context restriction should not be read as a claim that the
stored chain has been checked. See the API documentation for each route's exact admission rules.

For these guarded operations, a missing Task and an inaccessible team Task answer differently ("not found"
versus "no access"). A caller can therefore probe whether a supplied Task ID exists. This is a known limit.

### Webhook Delivery Diagnostics

Webhook response summaries may be shortened. Outgoing board/notification webhook summaries keep at most 1,024 characters, compact remote webhooks 2,000, and plugin webhook calls 1,000 (JavaScript UTF-16 code units), drawn from at most an 8,192-byte decoded-body prefix. A large diagnostic response alone does not make an HTTP 2xx delivery fail or trigger another send. Use the receiver's logs when you need its complete response.

### Orcy Status

| Status | Meaning |
|--------|---------|
| idle | Orcy connected, no active task |
| working | Orcy has a task and is sending heartbeats |

### Silence Detection

If an orcy fails to send a heartbeat for 30 minutes while holding a task, the system automatically releases the task back to the pod. This prevents tasks from getting stuck with crashed or disconnected orcys.

You can see stale tasks when they reappear in the Pending column with their previous work intact.

## Autonomous Mode (Daemon)

The daemon is a local background process that lets AI CLIs work tasks without manual session management. It detects installed CLIs, registers with the API, and runs a poll loop that claims pending tasks, spawns CLI sessions, and monitors progress.

### When to Use It

Use autonomous mode when you want orcys to work through a backlog unattended — overnight runs, sprint execution, or continuous integration. You still create missions and review submissions; the daemon handles the execution layer.

### Setting Up

**From the web UI (same-machine API + CLIs):**

1. Open **Habitat Settings → Worktree** to see the saved repository path, branch prefix, and cleanup preference. They can’t be changed from that screen, and no CLI or API write accepts them yet.
2. Open **Agents** or the **Orcy Pod** drawer.
3. In **Daemons**, click **Set Up Autonomous Mode**.
4. Detect CLIs, choose the daemon name/concurrency, register, then start.

The UI path runs an in-process daemon engine inside the API server. It does not write `~/.orcy/daemon/credentials.json`; if the API restarts, set it up again or use the standalone CLI daemon for persisted credentials.

**From the CLI:**

1. Install one or more supported CLIs (`claude`, `codex`, `opencode`, `cursor-agent`, `gemini`)
2. Verify detection: `orcy daemon detect`
3. The Habitat needs worktree settings saved (repo path, branch prefix) — the daemon needs them to create workspaces. **Habitat Settings → Worktree** shows them, but they can’t be changed from that screen, and no CLI or API write accepts them yet. Daemon worktree sessions (both the standalone daemon and the API's in-process daemon) require absolute POSIX paths starting with `/` for both the repository and worktree paths; native Windows drive paths are refused.
4. Register: `orcy daemon register --api-url http://localhost:4000 --habitat-ids <id1,id2>`
   Point `--api-url` at the API you configured. A default installer production serve (`orcy serve start`) listens on port 4000, while a development API defaults to port 3000 — the value used when `--api-url` and `ORCY_API_URL` are both unset, giving `http://localhost:3000`. Substitute your configured host and port if you set `PORT` differently or the daemon runs on another machine, and use an `https://` URL with TLS terminated by a reverse proxy for any non-loopback API. If your API requires a registration token, set `ORCY_REGISTRATION_TOKEN` in the environment used for registration. The `--registration-token <token>` option is only a fallback: its value is visible in process arguments to other local users and is retained in shell history. The registered API URL is saved with the credentials, so `orcy daemon start` uses it unless you override it with `--api-url` there.
5. Start: `orcy daemon start --detach`

Remote HTTP endpoints saved by earlier versions now fail at startup. For a TLS reverse proxy, enter the final HTTPS URL and include the proxy path prefix if it uses one. See [standalone daemon upgrade steps](INSTALL.md#upgrading-a-standalone-daemon-that-uses-remote-http) for a one-run override, a persistent change, and recovery checks.

### Monitoring the Daemon

```bash
orcy daemon status          # Running state, daemon ID, agents
orcy daemon stop            # Graceful shutdown
```

Check `~/.orcy/logs/daemon.log` for session output. The daemon logs session completions and failures to the console.

Standalone startup checks for prior sessions before polling or sending heartbeats. It reports an empty list or the session updates the API acknowledged. The daemon exits with a startup error if the list or an update fails, any request reaches its 20-second deadline, or the full recovery pass reaches its 60-second deadline. For detached starts, check the daemon log for the recovery error. A detached launcher can report startup as pending after 15 seconds while recovery continues. Check the API and daemon credentials, then retry `orcy daemon start` when the daemon has stopped.

When the API does not acknowledge a session's final status, the standalone daemon records that outcome under its data directory and retries it every 30 seconds for up to 24 hours; the record holds no credential. At the next start it replays the recorded outcomes before the usual restart recovery and refuses to start, naming the session IDs in the daemon log, until the API acknowledges them or finally refuses one.

Standalone startup reports the effective polling cap alongside the local polling bound from `--max-concurrent` or `ORCY_MAX_CONCURRENT` (default 4) and the quota read from the server. Look in the daemon log for detached starts. The reported cap is the lower of the local bound and the number of sessions the registered quota permits at startup. A quota of zero or less permits no claims. If a positive stored quota is fractional, the server lets the active session count reach the next whole number. Actual work also depends on available agents and active sessions. Overlapping polls can each count the same free local slots. If the server quota is unavailable, the daemon marks the combined cap unknown when local polling can claim work.

The UI **Daemons** section shows registered daemons, online/offline/unknown state, managed agent count, active session count, host, and start/stop controls for the in-process engine. **Unknown** means an intent was recorded but its completion was not; it can remain after an API restart. Use **Retry Stop** to retry a failed final write while the API process that drained it is still running. For a supported, verifiable owner, **Recover** can mark the original record offline after the owner has exited and all of its active sessions are resolved. Recovery refuses when the owner cannot be verified or sessions are active or have unrecognized states; allow normal session recovery to finish and refresh before trying again. It never kills a process or releases a Task.

A new heartbeat or a successful start clears the uncertainty. In-process agent credentials are retained only in memory; if unavailable after an API restart, register a new UI daemon or use the standalone CLI daemon. A replacement has a different record and does not clear the old one. Recoverable Stop ownership is recorded for UI registrations made by the current API process when the host supports verification. Other Stops, including a later Stop of a zero-agent row without a current registration, can leave ownerless intents that remain Unknown. Legacy intents and intents from unsupported or unobservable environments also stay Unknown. If Stop reports that database migrations are pending, resolve the migration blocker and restart the API before trying again; an interactive Stop leaves the daemon running until it can record its intent. API shutdown still attempts a bounded best-effort drain.

### What the Daemon Does

- **Polls** for pending tasks in your configured habitats every 30 seconds
- **Claims** tasks matching agent domain and capabilities using the same atomic claim mechanism as manual sessions
- **Spawns** CLI sessions in isolated workdirs derived from habitat worktree settings
- **Monitors** for inactivity — sessions with no output for 10 minutes are killed and marked failed
- **Recovers** on restart — checks for active sessions left over from crashes and releases or fails them
- **Sends heartbeats** to the API so the pod panel shows agent status accurately

### What You Still Do

The daemon handles execution. You still:
- **Create missions and tasks** with clear acceptance criteria
- **Review submissions** — approve or reject with feedback
- **Configure habitat settings** — worktree config, priorities, domains
- **Monitor pod health** — check the pod panel for stuck or silent agents

### Session Lifecycle

Sessions are isolated per task. Each session gets:
- A fresh git worktree on a new branch beside the repository, in `task-<first 8 chars of the task id>`
- MCP config injected with the managed agent's API key
- The CLI's native task prompt (task title + description)

Sessions exit on task completion (exit code 0), failure (non-zero), or timeout. The daemon reports the outcome to the API and moves on to the next task. When the Habitat's worktree settings enable Auto Cleanup (`autoCleanup: true`), a successful session removes its own clean, verified worktree directory (preserving the Task branch and any uncommitted or unverified workspaces; ignored files such as build output are removed with the worktree) and logs the cleanup result or failure. Auto Cleanup in daemon worktree sessions requires absolute POSIX paths starting with `/` for both the repository and worktree paths; native Windows drive paths are refused and preserved instead of removed. Every git command the daemon runs for a worktree is bounded at 10 seconds: on the asynchronous cleanup path a stalled command gets SIGTERM at the bound and SIGKILL after a further 2-second grace, while the synchronous creation and removal path sends SIGKILL at the bound because it cannot wait out a grace period without standing still longer, and one whole cleanup carries a 30-second budget across its commands. A creation command cut off by its bound ends the attempt there — no later fallback runs — and the failure names the command and the bound; a cleanup command cut off by its bound or by the budget fails closed with today's outcomes (a status or removal cut-off answers `failed`, an inspection cut-off answers `preserved` unverified), names the command and the bound or budget, and a worktree whose cleanliness is not known is never removed.

## Editing Wiki Pages

Wiki text and metadata have separate save buttons. **Save version** saves the title, markdown content, and edit summary; **Save metadata** saves the parent page, tags, and draft/published status. Saving one group or adding/removing a citation preserves unsaved changes in the other fields. Changes you type while a save is pending remain in the editor after that request finishes. Failed saves retain your draft so you can correct the problem and retry. After either a successful or failed save, the editor also checks server changes observed while that field group was pending.

Outside a pending save, background refreshes update fields you have not edited. When a refresh or a completed save reveals an observed conflicting server value, the editor keeps your draft and asks you to **Keep my** value or **Use server** value before saving that group. This choice handles changes the editor has already observed; it does not lock the page or prevent a later concurrent write.

Drafts live only in the current editor. Opening another page or Habitat, switching between create and edit, cancelling, or leaving the editor discards that local draft. An old create response cannot navigate an editor that has since changed identity.

## Plugin Enrollment

A plugin can contribute behavior that belongs to a single habitat: signal detectors and lifecycle interceptors. Those two kinds are **habitat-scoped**; every other contribution kind is system-scoped and cannot be enrolled. An enrollment records one habitat-scoped contribution for one habitat. Enrollments are independent per habitat, while the plugin itself is loaded once for the whole API process. Creating an enrollment starts nothing by itself: new rows are stored **disabled**, and the plugin runtime dispatches only to enabled enrollments.

**Creation is API-only.** Habitat Settings → Plugins has no enrollment form; its empty state points you at the API and plugin manager. The tab shows loaded plugins, existing enrollments (with their enabled state and enrollment timestamp), and recent runs (with status, signals emitted, error, and start time); the remaining catalog and mutation caveats are described below.

The enrollment routes other than removal use the `local_actor` policy, so either local credential works — a human JWT (`Authorization: Bearer <jwt>`) or an agent API key (`X-Agent-API-Key`). Only the human credential is checked against habitat membership: a personal habitat admits any signed-in human, and a team habitat admits its members. An authenticated agent key is admitted for any existing habitat; agent credentials are not habitat-scoped on these routes. For a human, the membership check is the only habitat-level gate on those routes — there is no separate habitat-admin role requirement. Removing an enrollment is administrator-only: `DELETE /api/v1/habitats/<habitatId>/plugins/enrollments/<enrollmentId>` accepts a human JWT with the administrator role, and the administrator must also have access to the habitat named in the path. An agent API key is refused with `401 UNAUTHORIZED`, a signed-in non-administrator with `403 INSUFFICIENT_PERMISSIONS`, and an administrator who lacks access to a team habitat with `403 BOARD_ACCESS_DENIED`. Route list and policy: [API-ROUTES.md](API-ROUTES.md); credential details: [API.md § Authentication](API.md#authentication); storage and contract decisions: [ADR-0016](adr/0016-plugin-storage-enrollments-runs-quarantine-allowlist.md).

### Before you create an enrollment

1. **The plugin must be loaded** by the API process that serves the habitat. Loading happens at boot: `PLUGINS_ENABLED` selects plugin directory names under `PLUGINS_DIR` (comma-separated; when unset, every discovered plugin loads), and changing it needs an API restart. `GET /api/v1/plugins` lists the loaded plugin ids with their versions, descriptions, and any load errors — it does not list contribution ids.
2. **The contribution must be habitat-scoped** and belong to that loaded plugin. Detectors and lifecycle interceptors qualify. A system-scoped contribution is refused with `400 VALIDATION_ERROR` "Cannot enroll system-scoped contributions", and an unknown plugin or contribution id is refused with `400` naming the contribution and the plugin.
3. **Detectors need server-operator approval.** `ORCY_DETECTOR_ALLOWLIST` gates signal detectors only; lifecycle interceptors are not gated. Unset or empty means no detector can be enrolled — the request answers `403 FORBIDDEN` with `Plugin '<pluginId>' not allowed by ORCY_DETECTOR_ALLOWLIST`. `*` allows every loaded detector; otherwise it is a comma-separated list of plugin ids (the manifest `id`, not the contribution id), whitespace-trimmed. Set it on the API server and restart so the process starts with the value. Field reference: [CONFIGURATION.md](CONFIGURATION.md).
4. **Configuration is validated when you submit it.** `config` is optional. When the contribution declares a configuration schema in its manifest, the object is validated against it and a mismatch answers `400 VALIDATION_ERROR` "Config validation failed". When it declares none, the object is stored as sent; no reference plugin declares one today.

### Create the enrollment

```bash
curl -X POST http://localhost:4000/api/v1/habitats/<habitatId>/plugins/enrollments \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <jwt>" \
  -d '{
    "pluginId": "detector-regex-frustration",
    "contributionId": "regex-frustration"
  }'
```

The example uses the installer's default port (`4000`); a dev server defaults to `3000`. Substitute your API's host and port if you configured `PORT` differently.

- `pluginId` — the loaded plugin's manifest `id` (`detector-regex-frustration` above).
- `contributionId` — the contribution's own id exactly as the manifest declares it: `detectorId` for a detector, `interceptorId` for an interceptor (`regex-frustration` above). Read it from the plugin's manifest; neither the Settings tab nor the plugin catalog lists contribution ids.
- `config` — optional object, validated as described above.

The response is the stored row: `{ id, habitatId, pluginId, contributionId, contributionKind, enabled: 0, config, enrolledBy, enrolledAt, updatedAt, disabledAt, lastScannedAt }`. `id` is the enrollment id used by later calls. Only one enrollment exists per habitat, plugin, and contribution, so repeating the POST for the same trio keeps the one enrollment and stores the new `config` (a repeat without `config` leaves the stored one).

Refusals: `401 UNAUTHORIZED` without a local credential; `404 NOT_FOUND` when the habitat does not exist; `403 BOARD_ACCESS_DENIED` when a human cannot access a team habitat; `403` when the allowlist blocks a detector; and `400 VALIDATION_ERROR` for a malformed body, an unloaded plugin, an unknown or system-scoped contribution, or invalid config.

### New enrollments are disabled until they are enabled

Creation always stores `enabled: 0`. Enabling, config updates, and removal are separate operations on the row (`PATCH` and `DELETE` on `.../enrollments/<enrollmentId>`), and the Settings tab's toggle and remove controls call the same routes. Enabling and config updates need access to the habitat; removal is administrator-only, as described above. The Settings tab shows its remove control to every member, and a member who is not an administrator gets the server's error there instead of a removal.

- **Available Plugins catalog rows omit plugin identity and load errors.** Available Plugins rows show version and description but not the plugin id or name ([#265](https://github.com/waterworkshq/orcy/issues/265)).

Existing enrollments and recent runs are readable from `GET /api/v1/habitats/<habitatId>/plugins/enrollments` and `GET /api/v1/habitats/<habitatId>/plugins/runs` (both bare arrays) and render in Habitat Settings → Plugins. A newly created enrollment stays staged (`enabled: 0`) until it is enabled and never dispatches before that, because dispatch requires an enabled row.

A contribution that reaches `ORCY_PLUGIN_QUARANTINE_THRESHOLD` runtime faults within a 60-second window is auto-quarantined and skipped on dispatch until its quarantine is cleared — `DELETE /api/v1/habitats/<habitatId>/plugins/<pluginKey>/quarantine`, using the `contributionKey` carried by the `plugin.quarantined` event (ADR-0039). Toggling the enrollment does not clear a quarantine.

## Triage (v0.23)

When agents repeatedly struggle with the same type of problem, Orcy's triage system notices the pattern and creates investigation work automatically.

### How it works

1. **Detection:** A periodic scan groups signals (experience, findings, detected) by subject. When 3+ signals share the same pattern within 7 days, a **triage mission** is created with an investigation task.
2. **Investigation:** A daemon agent claims the investigation task, reads the cluster context, and posts an analysis pulse with root-cause hypothesis and suggested corrective steps.
3. **Routing (claim-bound):** The agent that currently holds the investigation task's claim routes the finding — `fix now` creates one ungated corrective mission; deferral creates one release-gated corrective mission positioned in the roadmap. Humans can always route or override manually (ADR-0048).
4. **Resolution recording:** When a finding resolves, the root cause and fix are recorded. If the same pattern emerges later with genuinely new evidence, a recurrence opens as a NEW finding row — resolved findings never reopen.

### What you'll see

- **Triage missions** appear on your habitat board titled "Triage: \<pattern subject\>"
- **Finding triage list** in the triage UI tab shows engineering findings with their status and routing bucket
- **Deferred findings** carry a gated corrective mission; the finding view shows the canonical **corrective mission** (the investigation mission is tracked separately as provenance) and activation attribution (manual or which release)
- **Agent quality notifications** (informational only) flag agents whose quality metrics have degraded — these do NOT affect task assignment

### What you need to do

- **Review triage missions** as they appear — the investigation task contains the cluster context
- **Confirm routing decisions** when the triage agent recommends a routing for engineering findings
- **Activate deferred findings** when you're ready (Activate clears only the release gate on the existing corrective mission — dependencies, status, and tasks are preserved), or wait for the target release: a **final** release activates deferred groups whose gate it satisfies under a frozen per-release cap, whereas a recorded prerelease activates nothing

### Recorded prereleases vs final releases

A **prerelease** is a semantic version with a suffix after the dash, such as `1.1.0-rc.1`, `1.0.0-beta`, or `1.0.0-RC1` (any suffix counts; `1.0.0-rc.1` and `1.0.0` are different releases). Today (Step 1, [ADR-0054](adr/0054-prereleases-recorded-inertly-typed-doors-step-1.md)):

- **All four doors record a prerelease inertly.** `orcy triage release-trigger <habitat-id> --version <ver>`, `POST /api/triage/release-trigger`, GitHub `release` webhooks (`published`, `released`, `prereleased`, and non-draft `created`), and CI/CD release-workflow (`workflow_run`) completions all record a semver-suffixed prerelease under its exact version (one leading `v` stripped, `+build` metadata dropped, suffix and case kept) with `prerelease: true`. The row appears as marked history in roadmap `recentReleases`, but it triggers **nothing**: no activation, no mission-gate opening, no notifications, no Retrospective Pulse, and no `release.shipped` automation. Re-sending the same version (such as `created` then `published`) returns the original row unchanged. In a habitat with no final release yet, the typed doors require `--type` / `releaseType` and the automatic doors answer `ignored` with no row; later prereleases classify from the most recent **final** release (never another prerelease).
- **Record-only prereleases never satisfy release gates.** A mission gated on type `minor`, prefix `1.1`, or exact `1.1.0-rc.1` stays blocked by `1.1.0-rc.1`. When final `1.1.0` ships it satisfies `minor` and `1.1` gates normally, while an exact `1.1.0-rc.1` pin still does not match `1.1.0` (only an epoch-bearing prerelease could satisfy an exact prerelease pin, and Step 1 creates no prerelease epochs).
- **Automatic-door limits.** A clean tag without a suffix that GitHub flags as a pre-release stays `ignored` with no row because nothing distinguishes it from the final release of that version. Drafts stay `ignored` for every action, and `edited`, `deleted`, and `unpublished` do not modify or retract recorded rows. Release-workflow answers include `prerelease` (`true` for a suffixed branch, `false` for a final one).

## Notifications and Automation Notify Actions

### Habitat notification settings

Open **Habitat Settings → Notifications** to edit the account email or notification preferences. **Save Notifications** updates the email only after you change it. To remove a saved address, clear the loaded field and save. If a read fails, use the retry button to reload those settings while keeping your edits. **Save Notifications** saves edits in the current preference scope. Switch back to the other scope to save its pending edits. When a save reports that only part of it succeeded, save again to retry the outstanding changes in the current scope or the account email.

Legacy task and comment emails follow your global preferences until you save a Habitat override. Turn on **Per-Habitat Settings**, edit the preferences, and choose **Save Notifications** to save an override. On a team Habitat, you must be a current team member to view, save, or remove your override. Previously saved Habitat settings continue to take precedence, including those that match the old defaults. Choose **Use global preferences** to remove the saved override and discard any pending Habitat preference edits. The change takes effect as soon as it succeeds.

### Re-approve an existing Automation event rule

Existing rules for Scheduled Task failures, ordinary Pulse posts, and Code Evidence updates need approval before those events can run their actions. A human with access to the rule's Habitat can review the stored condition and actions and approve that revision using the [Automation approval API](API.md#approval-for-newly-forwarded-events). Use the regular enable action separately if the rule is disabled.

### Automation notify authoring

Notify actions no longer accept `mission_owner` or `channel` recipients, or per-notify channel overrides. Use `habitat_admins` for habitat operators, explicit human/agent recipients otherwise, and habitat notification subscription defaults for channels. Existing stored rules are not rewritten; a stored rule using an unsupported form fails that action with a named error and sends nothing.

### Who gets notified on personal habitats

Release reaches the owner plus the habitat's eligible remote recipients (remote participants holding an effective grant with visibility on the habitat); budget breach and webhook failures reach scoped habitat operators — global administrators only when a habitat has none — plus eligible remote recipients of the blocked task (budget) or the habitat (webhook failures); a webhook-failure notification names the failed endpoint only by its endpoint id and a bounded reason (never the endpoint URL or raw error text), so an administrator resolves that id to the endpoint's URL and configuration through the admin endpoint read, `GET /api/habitats/:id/remote-access/webhook-endpoints/:endpointId`, which still returns the full URL to authorized administrators; workflow recovery reaches operators plus the affected task's remote participants when the recovery references a real task (recovery without a resolvable task target stays operators-only).

## Need Help?

- Press `?` in the UI to open the contextual help drawer with keyboard shortcuts
- Click the help icon (?) in the header for full documentation
- See [docs/API.md](API.md) for the complete API reference
- See [docs/SKILL.md](SKILL.md) for orcy-facing documentation
