# Security Documentation

This document covers the security architecture, authentication mechanisms, authorization model, and known limitations of Orcy.

---

## Security Posture

Orcy uses a **dual posture** model (ADR-001):

| Posture | Condition | Behavior |
|---------|-----------|----------|
| **local-dev** | `HOST=127.0.0.1` or `localhost` and `NODE_ENV !== 'production'` | Relaxed defaults: open agent registration, unsigned chat READ commands allowed (review decisions require a verified signature in every posture), weak JWT secret tolerated |
| **remote** | `NODE_ENV=production` or `HOST` bound to non-localhost | Fail-closed: missing `JWT_SECRET` or `ORCY_REGISTRATION_TOKEN` crashes on startup, inbound integrations require valid signatures, outbound SSRF blocked |

Posture is classified by `classifyPosture()` in `packages/api/src/config/security.ts`. The `assertSecurityConfigOrExit()` function is called at startup and terminates the process if remote posture has missing or weak secrets.

### Explicit Dev Overrides

| Variable | Purpose |
|----------|---------|
| `ORCY_DEV_ALLOW_OPEN_REGISTRATION=true` | Allow agent registration without token even in remote posture |
| `ORCY_SSRF_ALLOWLIST` | Comma-separated hostnames allowed for outbound webhooks despite SSRF protections |

---

## Threat Model

| Threat | Mitigation | Status |
|--------|-----------|--------|
| Unauthorized API access | Default-deny auth on all non-public routes | Implemented |
| Double-claiming of tasks | Atomic claim with version check | Implemented |
| Agent impersonation | API key authentication + identity derived from `request.agent.id` only | Implemented |
| Brute-force attacks | In-process request rate limiting on selected API scopes (sliding window per principal: 60/min agent default, 500/min human, 60/min unauthenticated fallback) — per-process; not a distributed or credential-stuffing control | Implemented (scoped) |
| Cross-origin requests | CORS disabled by default | Implemented |
| Data tampering in transit | TLS (via reverse proxy) | Deployer responsibility |
| SQL injection | Parameterized queries (Drizzle ORM) | Implemented |
| Audit trail manipulation | Append-only event log | Implemented |
| Stale agent takeover | 30-min heartbeat timeout | Implemented |
| Remote deployment weak secrets | Startup validation crashes on weak/missing JWT_SECRET and REGISTRATION_TOKEN | Implemented |
| Agent message spoofing | Sender/mailbox identity from `request.agent.id`, no body/path fallback | Implemented |
| Task lifecycle abuse | Owner-only actions (start/submit/complete), reviewer-only (approve/reject) | Implemented |
| Webhook signature bypass | Fail-closed when secrets configured but no match; raw body verification | Implemented |
| Outbound SSRF | URL validation blocks private/loopback/link-local IPs and unsafe schemes | Implemented |
| Git worktree injection | `execFileSync` with argv arrays, branch prefix validation, path containment | Implemented |
| Daemon token theft | Daemon tokens are hashed in DB; standalone credentials file uses restrictive permissions; UI in-process daemon avoids credential files | Implemented |

---

## Authentication Architecture

### Principal Types

The system uses a `Principal` concept for all authenticated requests:

```typescript
type Principal =
  | { type: 'human'; id: string; role: string }
  | { type: 'agent'; id: string; domain: string; capabilities: string[] };
```

### 1. Agent Authentication (API Key)

AI agents authenticate via the `X-Agent-API-Key` header.

**Flow:**

```
Agent Registration (POST /api/agents)
    → Server generates UUID + random API key
    → Server stores SHA-256 hash of the key
    → Server returns the key ONCE in response

Agent Request (any endpoint)
    → Agent sends X-Agent-API-Key: <plain-key>
    → Server hashes the key and compares against stored hash
    → If valid, request.agent is populated with { id, domain, capabilities }
```

**Key characteristics:**

- Keys are generated using `crypto.randomUUID()` + a random 32-byte hex string
- Server stores only the SHA-256 hash — the plain key is never stored
- Keys are shown only once during agent creation
- If a key is lost, the agent must be deleted and recreated

**Using agent auth:**

```bash
curl -H "X-Agent-API-Key: <uuid>-<32-hex-chars>" http://localhost:3000/api/habitats/<habitat-id>/tasks
```

### 2. Human Authentication (JWT)

Human users authenticate via username/password and receive a signed JWT token.

**Flow:**

```
POST /api/auth/login { username, password }
    → Server verifies password against bcrypt hash
    → Server creates JWT with { sub, username, role, sessionVersion }
    → Server signs with HS256 using JWT_SECRET
    → Returns { token, user }
```

**Token validation on each request:**

1. Extract `Authorization: Bearer <token>` header
2. Verify signature using `JWT_SECRET`
3. Check the issuer and expiration.
4. Check the account's persisted session version by ID, using version zero for an account with no password rotation record. Refuse a mismatch before admitting the request.
5. Attach the verified identity to `request.user`.

A successful password change or operator password reset updates the password hash
and increments that account's session version in the same database write. Every
earlier human session, including the one used to change the password, then
requires fresh sign-in. A failed change leaves current sessions valid. Other
accounts and nonhuman credentials are unaffected. Tokens issued before the
upgrade count as version zero and continue to work until they expire or that
account changes its password or is deleted. The migration cannot detect changes
or deletions made before deployment. To revoke earlier sessions for an affected
account, reset its password again after upgrading. A failed version lookup denies
access. The check also applies when recognizing the human
rate-limit tier. Complete the API upgrade before relying on this behavior.

**Same-tab account state:** The browser retires its QueryClient on logout and successful login/registration, clears account-sensitive ephemeral state and the task modal, and preserves theme. Pending queries are cancelled and pending mutation cache callbacks remain attached to the retired client. Authentication epochs reject stale credential installations; server logout is best-effort and cannot remove a newer local credential when its response arrives. SSE effects and shared bulk selections check account liveness. Originating-account checks also prevent deferred Habitat creation, preference saves, OAuth polling and Task/clone publication continuations from issuing follow-up requests with a replacement account’s credential; late settings deletion cannot navigate the replacement account, and pending audit, Habitat and attachment responses cannot start browser downloads after retirement. Completion and error notifications from the guarded Habitat, Task publication/recovery/assignment, preference, integration and attachment/export operations are also suppressed after retirement, so their titles, result counts and private server error text do not reach the next account’s global notification surface. This boundary does not undo accepted server writes or synchronize logout across tabs; server authorization remains authoritative for each request.

**Default admin user (development only):**

- Username: `admin`, Password: `admin123`
- Seeded automatically only outside production if `users` table is empty

**For production:**

- Set a strong `JWT_SECRET` (minimum 32 characters, not a known weak value)
- The server will refuse to start in remote posture without a strong secret
- Create the first admin through the setup form; `POST /api/auth/register` is accepted only while no users exist

### 3. Agent or Human Auth (`agentOrHumanAuth`)

Accepts either authentication method, rejects anonymous requests:

1. If `X-Agent-API-Key` header present → authenticate as agent
2. If `Authorization: Bearer <token>` header present → authenticate as human
3. Neither → **401 Unauthorized**

### 4. Realtime Authentication

SSE and WebSocket channels use dedicated realtime auth middleware:

- **Agents:** Authenticated via API key in headers
- **Humans:** Authenticated via Bearer JWT in headers, or short-lived query token (`?token=`) obtained from `GET /api/auth/stream-token`
- Stream tokens expire after 30 seconds to prevent leakage through logs/referrer headers
- A human stream token carries the version of the session that requested it.
  After password rotation, new human SSE admissions using an earlier token
  fail. An established human SSE stream checks the version before each event
  and closes on mismatch, with a periodic check every 30 seconds for idle
  streams.
- Both auth types also require board access authorization via `authorizeBoardAccess`

### 5. Agent Registration Auth

`POST /api/agents` uses `registrationAuth` middleware:

- **local-dev posture:** Open registration (no token required)
- **remote posture:** Requires valid `ORCY_REGISTRATION_TOKEN` in `X-Registration-Token` header
- **Explicit override:** `ORCY_DEV_ALLOW_OPEN_REGISTRATION=true` allows open registration in any posture

### 6. Daemon Authentication

Standalone daemon routes use a separate daemon token model:

1. Registration creates a daemon token with a `daemon-` prefix.
2. The API stores only `hashDaemonToken(token)` in `daemon_instances.token_hash`.
3. Standalone daemons send the plain token as `X-Daemon-Token` to `/daemon/*` routes.
4. The token authorizes only the owning daemon's sessions and daemon-owned agents.

The standalone daemon requires HTTPS for remote registration and daemon API traffic. It accepts plain HTTP on the parsed loopback hostnames `localhost`, `127.0.0.1`, and `[::1]`. It rejects a disallowed effective URL before sending a registration or daemon token and refuses redirects without forwarding those tokens to the redirect destination. This also applies to saved URLs on upgrade. Deploy the final HTTPS endpoint at the reverse proxy and follow the [standalone daemon upgrade steps](INSTALL.md#upgrading-a-standalone-daemon-that-uses-remote-http) to update and verify a saved URL.

Human/UI daemon controls (`/daemons/*`) use normal human JWT auth and run the daemon engine inside the API process. The UI path does not write local credential files; generated managed-agent API keys are retained only in API process memory for immediate start.

Daemon recovery is admin-only. It never accepts an operator assertion as proof of process death: it requires a matching durable intent, conservative same-namespace owner-termination evidence, and no active sessions. New Stop ownership is recorded only for UI registrations made by the current API process; self-reported daemon metadata is not provenance. Unsupported or ambiguous evidence is refused.

---

## Authorization Model

### Route-Level Auth Summary

Authentication is policy-installed (ADR-0049): every production route declares its effective policy through the typed route config, and the assembly's root installer installs the matching core-owned guard before any route-level authorization middleware. A route that reaches readiness without a policy is a boot error — there is no inference from middleware names, paths, or exception lists, and no separately maintained public allowlist. The closed policy catalog is `anonymous`, `human`, `agent`, `local_actor`, `registration`, `daemon`, `realtime`, `remote_participant`, `manual_invite`, and `verified_ingress` (provider-signed ingress, behind closed core verifiers).

The deliberately anonymous routes are:

| Route | Reason |
|-------|--------|
| `GET /health` | Liveness check |
| `GET /ready` | Readiness check |
| `GET /` | Root redirect to the UI SPA (`/app/`) |
| `GET /api/auth/setup-status` | First-run setup discovery |
| `POST /api/auth/register` | First admin bootstrap; forbidden after a user exists |
| `POST /api/auth/login` | Login endpoint |
| Static UI assets (`/app/*`, UI-installed mode only) | The SPA is served unauthenticated by an inherited anonymous scope; every data route stays authenticated |

Inbound webhook routes (the `webhooks/github*`, `webhooks/gitlab*` families and the `chat/slack`/`chat/discord` ingress under `/api/v1` and `/api`) are not anonymous — they declare `verified_ingress` with a core verifier ID that checks the provider credential (HMAC signature, token, or signing secret) before the domain handler runs.

While the API is recovery-only (ADR-0053: a deferred enforcement migration has left the schema behind the running version), every route except `GET /health` and `GET /ready` — including the anonymous ones above — answers one unauthenticated `503` from the first root hook, before CORS, credentials, or the schema are touched. The refusal carries only the stable deferral code and a runbook pointer; it serves no report data, which stays in the database and the log.

### Auth Middleware by Route Group

| Route Group | Middleware | Notes |
|-------------|-----------|-------|
| **Board reads** (`GET /boards/:id`, stats, events, anomalies, etc.) | `agentOrHumanAuth` + `requireBoardAccess` | Board existence + team membership for humans; agents pass through |
| **Board writes** (create, update, delete) | `humanAuth` (delete requires `adminOnly`) | — |
| **Feature CRUD** | `agentOrHumanAuth` | Feature reads/writes available to both |
| **Mission object reads** (`GET /missions/:missionId`, `/details`, `/tasks`, `/progress`, `/external-links`, `/pulse`, `/pulse/digest`) | `local_actor` + `requireMissionAccess` | Resolve persisted Mission → Habitat before Mission/progress/Task/event, external-link or Pulse projections, including the standalone task list and progress reads. Denied Pulse digests do not create or advance the caller's cursor. Team humans require actual membership, including global admins (403 `BOARD_ACCESS_DENIED`); any authenticated human on personal Habitats and local agents on existing Habitats pass. Missing Mission/parent is 404, including external-links (formerly 200 empty for a missing Mission); an admitted existing Mission with no links stays 200 empty. Both local API prefixes and generated HEAD twins share this admission for these seven named reads. This is a request-time check, without concurrent membership-revocation or Mission-reparent fencing; other Mission adjuncts keep their own policies. |
| **Mission lifecycle mutations** (`POST /missions/:missionId/archive`, `POST /missions/:missionId/unarchive`, `DELETE /missions/:missionId`) | `local_actor` + `requireMissionAccess` | Both local API prefixes resolve the Mission's stored Habitat before the lifecycle handler runs. Humans on team Habitats must belong to the Team, including global admins. Personal Habitats admit any authenticated human, and local agents pass on any existing Habitat. A nonmember receives `403 BOARD_ACCESS_DENIED`. A missing Mission or Habitat returns `404 NOT_FOUND`. Membership is checked at request time. |
| **Feature decompose** | `humanAuth` | AI decomposition restricted to humans |
| **Task lifecycle** (claim, start, submit, complete, fail, release) | `agentAuth` | Agent identity derived from `request.agent.id` |
| **Task approve/reject** | `local_actor` | A human, or an agent holding a pending agent-typed assigned reviewer row (identity from the authenticated principal, typed anti-self vs current assignee; human semantics unchanged) |
| **Task object reads/delete** (`GET /tasks/:id`, `/details`, `/events`, `/comments`, `/tasks/:taskId/code-evidence`, `DELETE /tasks/:id`) | `local_actor` + target-derived habitat-membership check | Task → Mission → Habitat resolved server-side (missing Task/Mission → 404); agents pass on any existing habitat, personal habitats admit any human, team habitats require membership (nonmember humans, including global admins, 403). The five scalar adjunct reads (`GET /tasks/:id/quality-checklist`, `/approval-status`, `/effort-report`, `/effort-entries`, `/time-report`) enforce the same check before any report/row-producing call. The four Task dependency operations (`GET /tasks/:id/dependencies`, `GET /tasks/:id/blocked-status`, `POST /tasks/:id/dependencies`, `DELETE /tasks/:id/dependencies/:depId`) enforce it for the source Task plus, on reads, every linked edge endpoint from a raw both-direction inventory (an inaccessible linked team Task denies the whole read 403 before any projection, an abnormally dangling endpoint is 404); writes authorize only the selected ordered pair (both actual endpoints before any write; an absent DELETE pair is 404 rather than a false success). The six estimate/watcher/adjunct operations (`PUT /tasks/:id/estimate`, `POST`/`DELETE /tasks/:id/watch`, `GET /tasks/:id/watchers`, `GET /tasks/:id/pull-requests`, `GET /tasks/:id/pipeline-events`) enforce the same target-derived check before any mutation, own-pair read or adjunct row query; the estimate write keeps its `local_actor` policy, so agents retain broad existing-Habitat admission, and `POST /tasks/:id/watch` authorizes **outside** its `try` so a denial or missing parent keeps its real `403`/`404` instead of the catch's `500`. The two Task-context reads (`GET /tasks/:id/workflow-context`, `GET /tasks/:id/failure-context`) enforce the same check before any projection call, and the ordinary served shape is **restricted** (ADR-0052): workflow-context returns constructed `{upstream, downstream}` entries of exactly `{gateType, satisfied, restricted: true}` — direction, count, order, type and satisfaction preserved, no gate/Workflow/Mission/Habitat/opposite-endpoint/Recovery id, no `matchConfig`/`condition`, no timestamps, provenance or recovery depth — so a Mission-only or Task-only grant can no longer enumerate the graph. Restriction hides identifiers, it does not validate them: every served Workflow/gate creation writer — the admin attach, the template-aggregate publisher, the legacy `applyTemplate` boundary and the Workflow-Recovery participant — now refuses a cross-Mission/cross-Habitat endpoint before any Workflow/gate row is persisted (attach validates node ancestry up front as `400 VALIDATION_ERROR "Invalid workflow nodes"` before the first write, and its Workflow/gate inserts then re-require the selected Mission/Habitat scope in statement-time predicates, a mid-write drift being `409 CONFLICT "Workflow context changed"` with the whole bundle rolled back; the template-aggregate publisher, legacy `applyTemplate` boundary and Workflow-Recovery participant refuse at statement time inside their transaction, rolling the whole aggregate back with no row persisted), while the raw schema keeps FK-existence only and direct DB writers outside those contracts can still store such an edge (see "Mission-Scoped Workflow Write Integrity" below). failure-context returns the **full** latest unresolved `failure_contexts` row keyed by `failedTaskId` — an explicit narrow local diagnostic exception, not aggregate-only and not source-complete, since it carries individual Experience subject/timing/category counts and opaque lifecycle/retry metadata — but only when the captured `habitatId` equals the admitted Task's current Habitat; a mismatch is `409 CONFLICT` `Failure context Habitat does not match the Task Habitat` with no details, captured id, reason or bundle, and access to both Habitats (or broad local-agent admission) does not waive it. An admitted Task with no projection keeps its own 404 in both cases. Residual risk for this pair: gate existence/count/type/satisfaction about the admitted Task is disclosed by design, and the selected active Workflow's `status`/`version` is disclosed on the **shared Mission** reader (`GET /api/shared/missions/:id/workflow`) — the ordinary Task response carries no Workflow object at all; the internal actor-free readers, gate advancement, capture/frozen-handoff handlers and the `adminOnly` Mission Workflow and Failure Context list stay full under their own authority; a global admin on the ordinary route still gets the restricted DTO and still needs membership. A Task that does not exist is `404` `Task not found` rather than the projection's own 404 wording. Request-time only for these reads: the restriction is not a fence against the stored chain it now hides — served application writes are fenced (attach validates node ancestry before the first write; every Workflow/gate insert re-requires the selected Mission scope at statement time, and mid-write refusals roll the whole bundle back with no row persisted), but rows written before 2026-10-04 or by a raw DB writer outside those contracts are neither authorized nor repaired by the projection — nor against the captured scope or Experience/lifecycle bundle inside a Failure Context. Watcher identity is JWT-derived and `DELETE` matches only the exact `(taskId, authenticated user)` pair, so no body, query or header field grants authority. Limits: this is **request-time** admission only — no transaction holds it against the final write, the statements match Task id (or the Task+user pair) without joining current Mission/Habitat/team membership, so it is not membership-revocation, Task/Mission-reparent, delete-and-recreate (ABA), status/archive-invariance or optimistic-CAS fencing; the two adjunct reads answer `404` for a missing Task where they previously returned `200 []`, and `DELETE /tasks/:id/watch` answers `Task not found` (not `Not watching this task`) for a missing Task while an absent own pair on an existing admitted Task keeps its old 404. All four Task evidence writes enforce target-derived URL-Task admission: linking (`POST /tasks/:taskId/code-evidence`) plus whole-request first-seen admission of every recognized trailer destination (Task destinations via Task→Mission→Habitat, Mission destinations via the shared Habitat predicate; first 403/404 rejects the entire request with zero writes/events, storage under the reporting-domain/no-refresh/atomic-bundle contract — see API.md); completeness overrides (`POST`/`DELETE /tasks/:taskId/code-evidence/not-applicable`) and gap reporting (`POST /tasks/:taskId/code-evidence/gaps`) authorize the URL Task's actual ancestry before any evidence row is read or written, retain the admitted Habitat and the fetched exact Task row for effects (no normalized canonical refetch — a literal `feat-X` Task's events never publish on another Habitat), and write canonical ids through the compatibility adapters (Task-side mark refuses 409 `EVIDENCE_OVERRIDE_CONFLICT` against a verified legacy override; clear removes canonical plus verified-legacy equivalents atomically). Separately inventoried writes still without target-derived admission: agent-only metadata `PATCH /tasks/:id` (the human-only `PATCH /tasks/:id/metadata` has its own dedicated row below). Subtask/comment writes have their own ancestry and containment contracts; quality, effort, evidence correction and gap resolution already enforce admission (rows below). This is a bounded inventory, not a claim that all other Task writes lack admission |
| **Task metadata edit** (`PATCH /tasks/:id/metadata`) | `human` + in-reservation persisted-role/membership predicate | Human JWT only (agent keys, remote credentials and anonymous callers are refused at authentication). Inside the write's `BEGIN IMMEDIATE` reservation the handler resolves the exact Task through its literal Mission/Habitat foreign keys (missing ancestry 404), then authorizes from CURRENT persisted rows: team Habitats require an `editor`/`admin` user row that is a current team member (any office; nonmembers — including deployment-wide admins — 403 `TASK_METADATA_EDIT_FORBIDDEN`); personal Habitats admit their persisted owner with `editor`/`admin` or a persisted global admin (legacy ownerless personal Habitats admit only global admins). A JWT role claim or a previously issued edit hint never grants the write. Eligibility (pending, both assignee columns null, non-archived Mission) and the version/creation-envelope-identity baseline are verified in the same reservation before the update; the conditional UPDATE's WHERE then binds Mission, version, status, both assignees and the opening priority (the identity digest itself is a computed comparison verified pre-update under the reservation — it is not a column and is not a WHERE binding; the reservation, not the WHERE, fences identity drift); refusals leave zero writes. Limits: newly inserted rows that omit `users.role` default to `editor`, existing stored roles are unchanged by migration 0089, and the global-admin branch remains exactly as broad as the set of persisted `admin` rows; request-time persisted reads are fenced by the reservation but out-of-band DB rewrites are out of scope |
| **Task comment writes** (`POST /tasks/:id/comments`, `PATCH`/`DELETE /tasks/:id/comments/:commentId`) | `agent` + URL-Task ancestry guard + final-SQL comment containment | All three write routes stay agent-only: human JWTs of any role (including a comment's own human author with a matching ID), remote-only, anonymous and invalid-key callers are 401. The guard resolves the URL Task's actual Mission → Habitat (missing Task/Mission/Habitat 404) and admits valid local agents on any existing habitat. PATCH/DELETE require the exact comment/URL-Task pair plus the typed original author — the UPDATE/DELETE statements match `id AND task_id AND author_type AND author_id`, zero-match is 404 `Comment not found` (previously the actual author of Task B's comment could mutate it through Task A's URL, even cross-Habitat), correct-pair non-author stays 403. POST reply parents are validated at INSERT time (`INSERT … SELECT … WHERE EXISTS` on `parent.id AND parent.task_id`; missing parent 400 `Parent comment not found`, wrong-Task parent 400 `Parent comment belongs to a different task`). DELETE adds a cascade-consistency fence: a recursive-UNION closure over `parent_id`, evaluated at predicate time inside the deleting statement, rejects the deletion when any then-reachable descendant belongs to another Task (zero-match 404, all rows preserved; trigger-side closure/author/scope mutation after predicate evaluation is an independently reproduced accepted limit — no universal-integrity claim); legitimate same-Task descendants of any author cascade with the root and exactly one root `task.comment_deleted` event publishes after a matched write. GET `/tasks/:id/comments` keeps `local_actor` + the target-derived check above. Limits: request-time ancestry is not membership-revocation/Task-movement fencing; raw repository/DB writers stay outside this served-write contract; mention rows are separate writes from comment creation (a mention failure can leave a committed comment/partial mentions and 5xx before any SSE/hook fan — no atomic comment-plus-mention delivery); post-commit SSE subscriber errors can still fail the request, downstream fan is asynchronous and creation-hook failures are swallowed |
| **Task quality operations** (`PUT /tasks/:id/quality-checklist/:checklistId/items/:itemId`, `POST /tasks/:id/quality-checklist/validate`) | `local_actor` + URL-Task ancestry guard + final-SQL triple containment + atomic status aggregate | Both routes resolve the URL Task's actual Mission → Habitat (missing Task/Mission/Habitat 404) before any child lookup or report read and enforce the shared membership predicate: valid local agents (any assignment/binding) pass on any existing habitat, personal habitats admit any human, team habitats require membership (nonmember humans, including global admins, 403 — previously these two operations had no Task admission and a nonmember could mutate another Habitat's item). PUT's body schema runs first (parsed-body validation failures and ineffective bodies are 400 with no mutation; empty/unparseable raw application/json payloads fail at the platform's framework parser and keep the pre-existing generic 500 — unchanged platform behavior, not a candidate boundary) and its final UPDATE statement binds the exact instance item → instance checklist → URL Task triple (`item.id AND item.checklist_id` plus EXISTS on `checklist.id AND checklist.task_id`); every broken containment relation — wrong Task, wrong checklist (same or different Task/Habitat), an item from another checklist, nonexistent ids, template-ID confusion — is a generic 404 `Checklist item not found` with zero effects (previously the item matched by row ID alone and a foreign checklist's status was recalculated). The item UPDATE and the same owned checklist's status recalculation commit in one immediate transaction; a status-write fault or late scoped-parent mismatch rolls the item change back (previously two separate commits could leave an item updated with a failed status write). `completedBy` is caller-supplied metadata recorded on the row, never an author/reviewer authority. POST validate is a pure report-derived read (cached status is not truth and is never repaired; no dependency check, lifecycle transition, event or notification). Limits: request-time ancestry is not membership-revocation/Task-movement fencing; the transaction fences its own reads/writes against statement-time scope, not arbitrary post-predicate triggers; raw repository/DB writers, template administration and the other Task mutations stay outside this contract |
| **Task effort writes** (`POST /tasks/:id/effort-entries`, `POST /tasks/:id/effort-entries/:entryId/correct`) | `local_actor` + URL-Task ancestry guard + final-SQL ancestry containment | Both writes resolve the URL Task's actual Mission → Habitat (missing Task/Mission/Habitat 404) and enforce the shared membership predicate before any row is read or written: valid local agents (any assignment/binding) pass on any existing habitat, personal habitats admit any human, team habitats require membership (nonmember humans, including global admins, 403 with zero rows and zero metric mutations — previously these two writes had no Task admission at all, so any local actor could log or correct effort on any Task in any Habitat). Admission runs before the correction containment pre-check (nonmember + foreign entry is 403, never 400). For admitted actors the correction pre-check keeps its historical shape (missing entry 404; an entry belonging to another Task 400 with zero new rows), and the final INSERT statements are ancestry-contained: the logged entry only lands while the URL Task exists, the correction only lands while the corrected entry belongs to the URL Task and that Task exists, both evaluated at statement time (zero-match 404, no audit/metrics/SSE). Post-commit order and partial-commit truth are unchanged: entry/correction INSERT → audit event (faults throw and the row stays committed) → Task metric recalculation (version-CAS-limited, then Mission metrics) → `effort.updated` SSE; the audit is never best-effort and effects are never aggregated into one transaction. Limits: request-time ancestry is not membership-revocation/Task-movement fencing; raw repository/DB writers (including the unrestricted `createEffortEntry` primitive kept for fixtures/import) and the other Task mutations stay outside this served-write contract |
| **Task evidence writes** (`POST /tasks/:id/code-evidence/:linkId/correct`, `POST /tasks/:id/code-evidence/gaps/:gapId/resolve`) | `local_actor` + URL-Task ancestry guard + final-SQL polymorphic source containment | Both writes resolve the URL Task's actual Mission → Habitat (missing Task then missing Mission 404) and enforce the shared membership predicate before any evidence row is read: valid local agents (any assignment/binding) pass on any existing habitat, personal habitats admit any human, team habitats require membership (nonmember humans, including global admins, 403 `BOARD_ACCESS_DENIED` — previously these two writes checked only that the URL Task existed, so any local actor could correct or resolve any known link or gap id through any Task's URL and a nonmember could do so without admission). Body validation still runs first (400 for invalid schema; `reason`/`resolutionReason` remain any string, and `customReason` stays accepted-but-unused). Beyond admission, the source row must belong to the exact `(targetType="task", targetId=URL Task id)` pair at the pre-read **and** in the final UPDATE statement (`id AND target_type AND target_id`), and the response is that statement's own `RETURNING` row rather than an unrestricted post-write id refetch — so a link/gap on another Task (same or different Habitat), a Mission row whose `targetId` text equals the URL Task id, or a row that moved target id/type between the pre-read and the write is a 404 (`Evidence link not found` / `Evidence gap not found`) with zero mutation, zero audit and zero SSE. `replacementLinkId` stays a reference only: any existing link may be referenced (cross-target, nonactive, self, cyclic), no replacement content is returned, and reference existence comes from the existing self-FK, so a matching source with a missing pointer is a rolled-back 500 (not a 404 and not a silent clear); a later deletion of the referenced link SET NULLs the pointer. Any admitted actor may correct another actor's link or resolve another actor's gap; repeats are allowed and overwrite the latest envelope; mutation, audit and publication are not atomic, so a fault after a committed mutation still surfaces 500 with the mutation durable and no replay guarantee. Necessary Mission callers (`POST /missions/:missionId/code-evidence/:linkId/correct`, `.../gaps/:gapId/resolve`) adopt the same exact-pair source containment as a shared-signature consequence — **this adds no Mission membership admission**, and Mission evidence reads/linking/overrides/gap reporting stay outside this contract. Limits: request-time ancestry is not parent existence, membership-revocation or Task-movement fencing, and the predicate does not protect against arbitrary trigger-side mutation after evaluation; the other Task evidence operations now run under the Task linking contract above and raw repository/DB writers stay outside it |
| **Mission evidence writes** (`POST /missions/:missionId/code-evidence`) | `local_actor` + Mission existence (origin, unchanged) + distinct-destination admission | The URL Mission keeps its broad local-actor origin admission — no Habitat-membership predicate is added for the reporting Mission itself, so a team-nonmember human may still report it. Every DISTINCT trailer destination is resolved and admitted before any write in first-seen order: Task destinations through actual Task→Mission→Habitat with the shared membership predicate (nonmember humans 403), Mission destinations through actual Mission→Habitat with the same predicate (missing target/ancestry 404). Occurrences resolving to the reporting Mission itself — including raw alias spellings — reuse origin admission without extra membership. First 403/404 rejects the whole request with zero records/links/files/gaps/events. Storage parity with the Task route: the reporting repository domain is the reporting Mission's habitat (never a destination's), refuse-before-write ambiguity (409 `EVIDENCE_REPOSITORY_AMBIGUOUS`/`EVIDENCE_RECORD_AMBIGUOUS`/`EVIDENCE_INPUT_CONFLICT`), attach-without-refresh, one synchronous immediate write bundle with `EVIDENCE_CONTEXT_CHANGED` drift fencing, and full post-commit context validation before the first event (invalid context 500 with zero events; later emitter failures may partially fan out). Mission reads/overrides/gap reporting keep their unchanged existence-only admission with the same canonical compatibility adapters as the Task side |
| **Task subtasks** (`GET`/`POST /tasks/:taskId/subtasks`, `PATCH`/`DELETE /tasks/:taskId/subtasks/:subtaskId`) | `agent` + URL-Task ancestry guard + final-SQL child containment | All four routes stay agent-only: human JWTs of any role, remote-only, anonymous and invalid-key callers are 401. The guard resolves the URL Task's actual Mission → Habitat (missing Task/Mission/Habitat 404) and admits valid local agents on any existing habitat (assigned or unassigned). PATCH/DELETE additionally require the exact child/URL-parent pair — the UPDATE/DELETE statements match `id AND task_id` and report zero-match as 404 `Subtask not found`, so a request naming Task A cannot mutate or delete Task B's child even within one habitat. SSE `subtask.*` events publish only after a matched write, attributed to the matched row's actual parent. Request-time ancestry admission is distinct from final-SQL child containment: the first is not transactional membership-revocation fencing, and the second is the precise race guarantee. No assignment, archive, status, lifecycle-approval or snapshot policy is added |
| **Task comments** | `agentAuth` (writes), `local_actor` + habitat-membership check (GET) | Agents must be comment author for edit/delete |
| **Agent CRUD** | `agentOrHumanAuth` (read), `humanAuth + adminOnly` (write) | — |
| **Agent suggestions** (`GET /agents/:id/suggestions`) | `local_actor` + Habitat access | The single required `habitatId` query parameter selects the same Habitat for admission and ranking. |
| **Column create and patch** | `human` + Habitat access | Create checks the Habitat in the URL. Patch checks the stored Column's Habitat. |
| **Habitat repository identity** | GET uses `local_actor`. PUT and both inference operations use `human`. | All four check access to the Habitat in the URL. |
| **Habitat skills** | Read, refresh, and contribute use `local_actor`. Listing and deleting skill signals use `human`. | All five check access to the Habitat in the URL. A deleted signal must belong to that Habitat. |
| **Pulse and insights** | `local_actor` + Habitat access for Mission Pulse posting, Habitat Pulse posting/listing/digest, Pulse replies and reactions, and Habitat insight creation/listing | Mission Pulse posting resolves the Mission's Habitat. Replies and reactions resolve the stored Pulse's Habitat. Habitat Pulse and insight operations check the Habitat in the URL. Insight promotion requires a source Pulse from the same Habitat. Pulse deletion requires its author. Insight deactivation requires its promoter and the matching Habitat in the URL. |
| **Saved filters** | `local_actor` + Habitat access | List and create check the Habitat in the URL. Update and delete check the stored filter's Habitat. Built-in filters cannot be updated or deleted. |
| **Audit event archival** (`POST /habitats/:id/archive-events`) | `human` + Habitat access | Checks the Habitat in the URL before archiving. |
| **Daemon machine routes** (`/daemon/*`) | `registrationAuth` or `daemonAuth` | Standalone daemon registration, heartbeat, claim-next, session updates |
| **Daemon UI routes** (`/daemons/*`) | `humanAuth` | Same-machine in-process daemon setup, start/stop, status, CLI detection |
| **Agent messages** | `agentAuth` | Sender and mailbox identity derived from `request.agent.id` only |
| **Task attachment upload/list** (`POST`/`GET /tasks/:taskId/attachments`) | `local_actor` + URL-Task ancestry guard | Both resolve the URL Task's actual Mission -> Habitat **before** any file parsing, buffering, upload-directory creation, write, insert or list query (missing Task/Mission/Habitat 404; valid local agents pass on any existing habitat; personal habitats admit any authenticated human; team habitats require actual membership - nonmember humans, including global admins, 403 `BOARD_ACCESS_DENIED` with zero buffering, storage and query effects). The Task id comes from the URL and never from a multipart field, and a denied request is answered before the missing-file 400, so a caller outside the habitat can no longer upload a file into it or list its attachment metadata (previously both checked only that the URL Task existed). Limits: request-time ancestry is not membership-revocation or Task-movement fencing; the file is written before its row, so a failed insert leaves stored bytes with no row; parent deletion cascades rows and orphans files |
| **Attachment download/delete** (`GET /attachments/:id/download`, `DELETE /attachments/:id`) | `local_actor` + row-parent admission + per-attachment predicate | Now covered by the same ancestry guard: the loaded row's own `taskId` resolves Task → Mission → Habitat **before** the unchanged per-attachment predicate (missing Task/Mission/Habitat 404 — the former Task-missing predicate 403 is an approved delta; nonmember humans, including global admins and the stored uploader, get 403 `BOARD_ACCESS_DENIED` before any action check or disk effect). After admission: assigned agents read and delete; an unassigned agent **never** reads — being the uploader grants delete, not read — and deletes only its own upload; human JWTs read always and delete via uploader match or an admin/editor JWT role; team membership alone never grants delete. Deletion is DB-first under current authority: one immediate transaction revalidates the live key mapping, current ancestry, membership and the unchanged delete predicate, requires the full eight-field stored identity to match the admitted preimage (409 `Attachment changed` on drift; a moved/vanished id 404), deletes conditionally with `RETURNING` plus a same-transaction target-absence postcheck, and only then unlinks. SQL failure preserves the bytes and, under the normal rollback, the row (a catastrophic ambiguous commit outcome is not promised row retention); a postcommit filesystem error (500) leaves the row absent with possible orphan bytes and a retry 404; a commit-then-unlink crash can orphan bytes with no recovery |
| **Webhook management** | `humanAuth + adminOnly` | — |
| **Chat integration admin** | `humanAuth + adminOnly` | — |
| **SSE/WebSocket** | `authenticateRealtime + authorizeBoardAccess` | Short-lived stream tokens for browser EventSource |
| **Presence** (`/sse/presence/*`) | `humanAuth` + habitat access check | Identity always derived from `request.user`; join/heartbeat/leave carry only `sessionId` + Habitat ID (identity fields are rejected), session mutations are bound to the owning human, and viewer lists require habitat access |
| **Organizations/teams** | `humanAuth` (+ team role checks) | — |
| **Templates** | list (`GET /habitats/:habitatId/templates`): `local_actor` · usage recording (`POST /templates/:id/usage`): `local_actor` · create (`POST /habitats/:habitatId/templates`): `human` + Habitat access · update (`PATCH /templates/:id`): `human` · delete (`DELETE /templates/:id`): `human` + admin guard (`adminOnly`) · apply (`POST /missions/:missionId/apply-template/:templateId`): `human` + Mission-access guard (`requireMissionAccess`) | The route group is not uniformly human-only. `GET /habitats/:habitatId/templates` and `POST /templates/:id/usage` accept any local actor — an agent API key or a human JWT of any role — with no Habitat-membership check and no role requirement: the list route returns the templates scoped to the URL Habitat together with the global (`habitatId` null) templates, and the usage route addresses the template by id alone and only increments its counter (404 when it does not exist). `POST /habitats/:habitatId/templates` and `PATCH /templates/:id` are human-only authoring (agent API keys, remote credentials and anonymous callers are refused at authentication) with no admin role required. Creation checks the URL Habitat and requires current membership for team Habitats. Update targets the template by id alone without a Habitat-membership check. `DELETE /templates/:id` is human-only and additionally guarded by `adminOnly`: a non-admin human is refused 403 `INSUFFICIENT_PERMISSIONS`, a default template is refused 403 `Cannot delete default template`, and a missing template is 404. `POST /missions/:missionId/apply-template/:templateId` is human-only and additionally guarded by `requireMissionAccess` (served as `authorizeMissionAccess`): the target Mission is resolved server-side (missing Mission → 404) and its Habitat membership predicate is applied before the handler runs — team Habitats admit current members only (nonmembers, including global admins, are 403 `BOARD_ACCESS_DENIED`), personal Habitats admit any human — after which the template-side Habitat check still applies (a template bound to a different Habitat is 403 `Template does not belong to this habitat`; global templates are unrestricted). All six routes are served under both the current `/api/v1` and the deprecated `/api` prefix, and the generated route index records the same six policies under its `habitats`, `templates` and `missions` families. |
| **Quality gates** | Task-scoped checklist and approval routes (`GET /tasks/:id/quality-checklist`, `GET /tasks/:id/approval-status`, `PUT /tasks/:id/quality-checklist/:checklistId/items/:itemId`, `POST /tasks/:id/quality-checklist/validate`): `local_actor` + Task-access guard (`authorizeTaskAccess`) · template read (`GET /quality/templates`): `local_actor` · template authoring (`POST /quality/templates`): `human` | The four Task-scoped routes resolve the target Task's Mission → Habitat server-side and apply the shared membership predicate before any report, checklist or approval read/write — see the Task object reads/delete and Task quality operations rows above for their full contracts. `GET /quality/templates` reads the global template set for any local actor (agent API key or human JWT), with no Task scope and no further role requirement. `POST /quality/templates` is human-only authoring: a human JWT of any role creates a template, while agent API keys, remote credentials and anonymous callers are refused at authentication. Authoring requires no admin role. |

On both local API prefixes, these Habitat access checks admit Team members (including administrators who are members), humans on personal Habitats, and local agents where the route accepts their keys. A human outside the owning Team receives `403 BOARD_ACCESS_DENIED` on an existing Habitat. Missing targets or Habitats return `404`.

### Agent Identity Binding

Agent identity is **always** derived from the authenticated API key (`request.agent.id`). Route handlers **never** accept agent IDs from:

- URL path parameters (e.g., `:agentId`)
- Request body fields (e.g., `agentId`)
- Query parameters

This prevents one agent from impersonating another by modifying request parameters.

### Task Lifecycle Authorization

Task actions are classified by authorization level (enforced by `packages/api/src/middleware/taskAuth.ts`):

| Action | Who Can Perform |
|--------|----------------|
| Claim | Any authenticated agent passing the task's claim guards (configured domain/capability requirements, occupancy, claimable state, and other claim guards) |
| Start, Submit, Complete | Assigned agent only |
| Release, Fail | Assigned agent only |
| Approve, Reject | Human reviewer (admin/editor), or an agent holding a pending agent-typed reviewer row on the task (reviewer identity from the authenticated principal; assignee self-review refused) |
| Delete | Agent or human (owner/admin) |

### Mission-Scoped Workflow Write Integrity (ADR-0002/0003/0042)

Every application writer that creates a Workflow or gate row — the served admin attach (`POST /missions/:id/workflow`), the template-aggregate publisher (all six origins), the legacy `applyTemplate` instantiation boundary, and the Workflow-Recovery linkage participant — funnels its final writes through conditional `INSERT … SELECT`/`UPDATE` statements whose **statement-time predicates** require the persisted selected Mission to exist in the selected Habitat, the Workflow to name that Mission/Habitat, and every endpoint (and Recovery) Task to belong to that Mission (`repositories/workflowIntegrity.ts` + the participant's preimage CAS). Preconditions provide user-facing validation (attach: whole-input `400 VALIDATION_ERROR "Invalid workflow nodes"` before any write); the final predicates provide containment against drift between validation and the write (attach: `409 CONFLICT "Workflow context changed"` with the whole bundle rolled back; template/recovery: descriptive integrity failure rolling the whole aggregate back). The mutation outcome is decided by a portable `SELECT changes() AS n` immediately following each statement on the same supplied client — never `.run().changes` (boolean under the sql.js test driver). Scope is **finite new-write only**: legacy rows are not rewritten or retroactively legitimized, and raw DB/fixture/trigger writers remain outside the guarantee (a trigger or later raw write can still invalidate rows after a predicate evaluates).

### Durable Review Safety (migration 0082)

Review authority is durable state, not transient row status. One
`task_review_requirements` row per Task enforces (via SQL CHECK constraints)
a four-state matrix: `uncaptured` (never-claimed pending — cannot finalize),
`legacy_unknown` (historical uncertainty — cannot finalize until independent
human resolution), `known_zero` (explicit no-matching-rule capture — the only
review-free finalization path), and `required` (positive baseline; only an
append-only audited override may lower the effective count, and it expires at
the next ownership end/reset with immediate baseline restore). Every
successful claim captures the winning rule as an immutable snapshot —
post-claim rule edits, task priority/label changes, and reviewer-row churn
cannot raise or lower a captured requirement. Approval decisions are
append-only and typed (generation + round aware); reviewer-row removal never
deletes decision evidence; the typed current claimant is excluded from both
counting and blocking. Terminal approval runs under ONE immediate writer
reservation (fresh reads → projection-aware admission → single final-only
pre-veto → decision → submitted→approved CAS → `approved_generation` proof
stamp); a veto commits plugin telemetry only, and a lost CAS rolls the
decision back with the proof. Raw terminal primitives
(`approveTask`/`markTaskDone`) refuse unguarded top-level calls (capability +
production-callsite boundary guard), and the generic task update refuses
authority-bearing fields (status/assignee/execution token/lifecycle
clocks/provenance pointers) loudly. The signed merge-approval webhook may
approve only genuine known-zero tasks. Independent human recovery
(`POST /api/tasks/:taskId/review-requirement/resolve`) is the ONLY
unknown→known exit and the ONLY positive-baseline reduction, authorized from
persisted roles (global viewer ceiling; personal habitats global-admin-only
or explicitly owned)
under the command's own transaction, with executor/decider independence
refusals and append-only evidence.

### Local Role Administration

The 13 governance routes (`/permissions`, `/roles`, `/role-definitions`,
`/role-assignments`, `/teams|habitats/:id/role-definitions`,
`/habitats/:id/owner`) are all `human` policy with a single authority rule:
the **current persisted governor** — global admin everywhere; non-viewer
team owner/admin for team descendants; explicit personal owner of a
still-personal habitat. The only authenticated-human read exceptions to
governor-only namespace reads are the fixed permission catalogue and
built-in definition detail. Viewers are an absolute ceiling, operational grants
never confer administration authority, and the JWT role claim alone is not
sufficient (the persisted row is re-read inside the writer reservation).
Target-missing 404 always fires before the governor 403 — that ordering is
the mandated contract, not an anti-probe guarantee: a missing target answers
404 and an existing-but-forbidden target answers 403, so the pair remains a
distinguishable existence signal to any authenticated human who can reach
both cases. Every mutation is CAS-guarded (`scopeIncarnation` +
`expectedScopeVersion` + object expectations) and audited in one IMMEDIATE
reservation — an audit fault rolls the mutation back. Assignment issuance and
revision adoption additionally refuse permission/scope mismatches at command
input: `review.configure` revisions cannot be granted at Task scope. Scope
custody transitions (team/habitat/mission/task deletion) retire ledgers and
revoke grants before the row cascade in the same reservation, and a reused
scope ID can never revive retired authority (fresh incarnation required).
Authorized same-lineage import restoration re-enrolls only the Mission/Task
IDs actually replaced and restored, with fresh incarnations and old grants
still revoked; omitted, reset and remapped IDs do not receive that authority.
Agent deletion is a principal-level transition, not a scope-custody one: it
revokes only that agent's active grants in the same reservation (a
re-registered registry ID can never revive them) and performs no ledger or
namespace retirement. These are managed-seam guarantees; raw database writes
and trigger removal remain outside them.
Existing Team deletion and membership add/role-change/remove also require a
live persisted global admin or non-viewer Team owner/admin. Their IMMEDIATE
writer reservations re-read the user and Team role on the same client before
mutating; JWT roles, past membership and operational grants cannot authorize
these writes. Denial rolls back the complete custody or membership bundle.
These legacy Team resource APIs remain versionless and preserve their existing
route-specific 403/404 ordering (unlike the governance command matrix above).

Served deletion/import paths carry the authenticated human or agent into
custody audit. Legacy internal calls without an authenticated caller retain
an explicit unknown-attribution marker rather than claiming a named user.
The reserved storage pair is `actor_type='human', actor_id='unknown'`:
audit consumers must display it as unknown and exclude it from identified
human counts. It does not identify a system actor either. The canonical
[projection and count filters](DATABASE.md#custody-audit-attribution) apply
to both retained and new rows; no identity is inferred or backfilled.

### Review-Governance Command Service (migration 0083)

The operational consumer of the local authorization foundation: migrated
review-rule create/update/delete and task reviewer add/remove onto a
transaction-bound command service (`services/reviewGovernance.ts`), with
transaction-time authority enforcement via `authorizeWithClient` (evaluator on
the writer's own reservation) and optional CAS on legacy mutations (user
decision: omitted expectations retain last-write-wins; supplied expectations
conflict 409 with no write).

Migrated routes and their authority surface:

| Operation | Transport policy | Authority (inside reservation) |
| --- | --- | --- |
| `POST /habitats/:habitatId/review-rules` | `local_actor` | `review.configure` on the target Habitat (persisted governor adapter or explicit operational grant); typed identity; viewer ceiling; the new row starts at version 1 (no CAS — no prior object) |
| `PATCH /review-rules/:id` | `local_actor` | Same authority on the rule's Habitat; optional `expectedVersion` CAS |
| `DELETE /review-rules/:id` | `local_actor` | Same authority; `?expectedVersion` query for empty-body clients |
| `POST /tasks/:taskId/reviewers` | `local_actor` | `review.assign` on the Task; typed anti-self for agent-typed rows; typed registry existence; optional `expectedReviewersToken` CAS |
| `DELETE /tasks/:taskId/reviewers/:reviewerId` | `local_actor` | Same as POST; removal never lowers the durable floor or deletes decision history |
| `GET /tasks/:taskId/reviewers` | `local_actor` | Object-access via target Task→Mission→Habitat; returns `reviewersToken` (SHA-256 over actual rows + projected state + requirement fields, sorted deterministically) alongside the existing projected-status shape |

What is deliberately unchanged:

- Review DECISIONS (approve/reject, finality, recovery, rework) are separate,
  unchanged, and continue under their own contracts.
- Internal allocation writers (`reviewAssignmentService` strategy assigners),
  automation `request_review` (`automationExecutor`), finality/rework status
  writers (`reviewFinalityService`), and callerless `removeAllForTask` are
  preserved as trusted internal writers; the roster token is derived from
  their actual row effects, not from counter increments on those paths.
- The ABA limitation is disclosed: if the entire recorded state genuinely
  returns to identical values, the token matches again — authority still
  reads the current state at the write, so a coincidental token match cannot
  bypass it.

MCP wire: `orcy_review` action names unchanged. `create_rule`/
`update_rule`/`delete_rule` forward optional `expectedVersion` (create never
carries one — there is no prior object to compare against);
`add_reviewer`/`remove_reviewer` forward optional `expectedReviewersToken`.
Omitted CAS fields keep legacy compatibility; the Zod schemas accept them
explicitly (not stripped).

Compatibility note (G3): the old `adminBoundaryMcpWire` viewer-member
rule-create expectation (authenticated viewer who belongs to the team → 201)
is retired — rule creation now runs under `review.configure` with the viewer
ceiling, so a viewer team member who attempts `POST
/habitats/:habitatId/review-rules` is denied at the evaluator
(`VIEWER_CEILING`) with 403 `AUTHORIZATION_DENIED`, regardless of team
membership. A governor (or an agent holding an explicit operational grant of
`review.configure`) creates successfully; there is no 401 class left on this
route for agent keys — an agent key without the grant is 403, not 401.

### Board Access Control

Habitat reads using the shared membership check:

- Return **404** if the Habitat does not exist.
- Return **403** for a human who is not a member of the Habitat's Team; any authenticated human can read a personal Habitat (null `teamId`), irrespective of owner.
- Allow local agents to bypass Team membership; task assignment is not required by this check.

`GET /api/v1/habitats` and its deprecated `/api/habitats` alias apply the same human membership scope to list results: personal Habitats plus current persisted member-Team Habitats. A human with no Teams receives only personal Habitats, including when a `name` filter matches a private Team Habitat. Local agent lists remain intentionally unscoped. Both list paths mask raw webhook secrets; authorized rows can still include configuration metadata such as repository names.

---

## Remote Access Security (v0.19)

v0.19 "Pod Bridge" adds optional cross-pod collaboration. Local-only is the **default path** — no remote access is possible unless the host admin explicitly configures identity providers, creates invites, approves grants, and generates credentials. Every remote security boundary is additive and revocable.

### Provider Scopes

- GitHub OAuth requests `read:user` and `user:email` by default — identity-only, no repository access
- `read:org` is optional, requested only when the host wants org/team-based trust checks
- OIDC providers use standard `openid profile email` scopes
- Provider tokens are stored in the `identity_providers.config` column with `enc:` prefix obfuscation (the DB access control is the real boundary; obfuscation prevents casual plaintext exposure in config dumps)

### Local-Only Default

- No remote participant can access any habitat unless explicitly invited and approved
- `remoteParticipantAuth` middleware rejects all requests without a valid `X-Orcy-Remote-Key` header
- `remoteActionScope(action)` checks standing, grant type, action scopes, grace window, and expiry on **every request** — no session-level token that grants broad access
- The `teamHabitatAccess` middleware ensures remote participants are scoped to their specific habitat — cross-habitat access is explicitly blocked
- Remote pods and participants are provisioned **only** by manual invite-token acceptance (`POST /shared/invites/accept`, validated by one-time token hash). Provider invites can be created and provider OAuth initiation returns an authorize URL, but there is **no working provider completion path**: `POST /shared/invites/accept-provider` was removed (it accepted a bare invite UUID plus caller-authored identity without consuming an OAuth auth state). Provider acceptance returns only with a designed callback that atomically validates and consumes the auth state and binds a verified provider identity.

### Credential Rotation/Revocation/Freeze

- Remote credentials use SHA-256 hashing (high-entropy random secrets don't need bcrypt's cost)
- Secret rotation changes only the hash — preserving identity, grants, task ownership, and audit history
- Credential rotation is wrapped in `db.transaction()` — atomicity guaranteed
- Revocation is immediate and propagates to all active SSE connections via `isRemoteConnectionValid()` checks
- SSE connections are re-validated every 30 seconds via `setInterval` — a revoked credential mid-stream triggers a `disconnected` event and closes the connection

### Grant Grace Behavior

- Grant expiry blocks new claims immediately but allows a grace window for already-claimed tasks
- Grace actions allowed: `heartbeat`, `submit`, `release` only
- `graceWindowHours` (default 24) is enforced by elapsed-time check, not just status
- Grace window is per-grant, configurable from 0 to 720 hours
- Standing-based scope restrictions apply during grace (e.g., `submit` requires `remote_contributor`)
- Heartbeat has **no** Task-state gate: a submitted or terminal row that still retains this remote owner stays heartbeat-eligible under the existing Habitat, owner, scope, and standing checks. Submit and release keep their own lifecycle-state checks. None of the three gained an active-visibility prerequisite.

### Effective Grant Authority — Status Is Not Authority

A grant's persisted `status` records what a writer last did. It is **not** authority. Authority is a function of the stored status, the stored timestamps, and the instant of the decision, computed by one pure evaluator (`services/remoteGrantTime.ts`) that classifies a row as **active**, **grace**, or **blocked**. It never fetches, mutates, or caches; one clock value is captured per authorization decision so every candidate grant in a decision is judged against the same instant. Persisted rows are never rewritten, and the `expireActiveGrants` sweep remains a storage primitive — correctness holds when it never runs.

- A row still marked `active` whose configured deadline has passed carries **no ordinary authority** the moment the deadline is reached. The active boundary is half-open (`now < expiresAt`), so the exact deadline instant is already grace.
- `expiresAt` is the configured natural deadline. `expiredAt` is a sweep/legacy stamp and can neither shorten nor extend it when `expiresAt` exists — a late sweep stamp cannot reopen a window the deadline already closed.
- `revokedAt`, when evaluated, may only *shorten* an established window; it never restarts one.
- A row **stored as `expired` or `grace`** with no `expiresAt` must carry a usable `expiredAt` to have any grace; a missing, malformed, or future start blocks that grant, with no `now` fallback fabricating grace. This requirement is scoped to those two statuses only: an `active` row with a null `expiresAt` is simply non-expiring, and a `soft_revoked` row with a null `expiresAt` and a valid `revokedAt` measures its window from the revocation with no `expiredAt` needed.
- Evaluated timestamps must satisfy the **same grammar provisioning accepts** (`z.string().datetime()`, which requires explicit seconds and UTC `Z`), with one narrow read-compatibility exception: legacy stored `expiresAt` values written before Zod 4 in UTC minute precision (`YYYY-MM-DDTHH:MMZ`) are normalized on read to `:00Z` and still validated through `z.string().datetime()` so calendar and clock-range checks stay fail-closed. Server-generated `expiredAt`/`revokedAt` stamps, new provisioning requests, date-only strings, numeric strings, and explicit non-`Z` offsets remain rejected rather than coerced. A field the evaluator ignores is never parsed, so a malformed or future-dated historical stamp cannot veto restored `active` authority.
- The grace window is validated only once a grace start exists, so a malformed window can never remove active authority before expiry. The window is half-open (`start <= now < start + hours`): the exact end is blocked, and a zero-hour window grants no grace.
- A malformed evaluated field blocks **that grant only**. Another qualifying grant held by the same participant may still authorize, so expiry is never a participant-wide revocation.
- Self and administrative metadata continue to show **persisted** state and expiry. That display is not authority; this section is the distinction.

### Remote Stream — Read-Required, Minimally Projected

`GET /sse/habitats/:id/stream` is the one served surface where a remote participant's authorization is re-established repeatedly rather than once per request.

- Admission requires an **effectively active** grant carrying `read` for the freshly loaded standing. Grace is deliberately broader — it covers the three continuation actions only, and it never buys a read, a stream, or visibility.
- Every event decision and the 30-second idle re-check re-read current credential, participant, pod, and grants. The connection-opening snapshot is never reused, so a revocation, expiry, read-scope loss, or standing change takes effect on the next decision rather than at the next reconnect.
- **Immutable anchors.** The authenticated credential id, original participant id, original pod id, and subscribed Habitat id are captured at admission, and every refresh compares against *those* values. Reassigning the credential to another participant, moving the participant to a different pod, or drifting any credential/participant/pod Habitat binding **invalidates** the stream. A rebound identity is never followed and a new pod's grants are never adopted.
- The refresh is read-only: it does not run `remoteParticipantAuth`, so a per-event visibility decision never mutates credential `lastUsedAt` or stamps request audit provenance.
- The stream's **own** grant relevance filter is narrower than the general HTTP one — same Habitat, same pod, and either this exact participant or pod-wide. A participant-specific grant bound to a different pod is inconsistent and excluded here. This narrower rule applies at the stream boundary only; general HTTP action and visibility semantics are unchanged apart from effective time.
- **Split grants are permitted.** One effectively active grant may supply `read` while another supplies the exact target visibility; each is independently relevant. Scope is not required on the visibility grant, visibility is not inferred from ownership, and Mission visibility is never inherited by a child Task.
- A remote stream forwards **no** local payload. It emits only `{"type":"remote.entity_changed","data":{"targetType":"task"|"mission","targetId":"<persisted id>"}}`, constructed from scratch rather than by serializing and filtering the input event. The remote shape is a separate wire DTO, deliberately not added to the local `SSEEvent` union or the UI event registry, so closed local catalog consumers are unchanged. Local human and agent streams keep their existing admission, payloads, ordering, and broadcaster fan-out exactly.
- The event allowlist is closed and matched by **exact** type — no `task.*`/`mission.*` wildcard, no recursive id discovery. Suppressed: Task/Mission deletion, `task.cloned` (two potential targets), watcher/mention recipient events, Pulse including Experience Signals, agents and Agent Mail, presence, Habitat/columns, webhook errors, schedules/sprints, and wiki/plugins/triage/extraction. A separately emitted `task.created` for a visible clone still produces the ordinary creation notice.
- Target and ancestry are resolved by **exact persisted id** (`getTaskByIdExact`, plus the supplied-client Mission read that performs no `mission-` normalization). A payload-claimed Habitat is never trusted. A missing, dangling, or foreign-Habitat target suppresses that event only, with no target-specific denial frame.
- **A notice is a hint, not a disclosure.** Details require the recipient's own authorized shared `GET`, and a Mission notice implies nothing about its child Tasks. Notice frequency reveals activity on an admitted entity; no anonymity or traffic-analysis resistance is claimed, and no deletion notice or eventual-removal guarantee exists.

### Remote Stream — Generic Admission Responses

Every remote stream admission stage — the policy-installed realtime authentication guard, the Habitat preHandler, and the handler read gate — is collapsed to one bounded generic response per status, with the specific reason logged server-side only:

| Stage outcome | Status | Code |
| --- | --- | --- |
| Invalid or unresolvable credential | 401 | `REMOTE_STREAM_UNAUTHORIZED` |
| Binding, standing, Habitat, grant, or read denial (including a missing Habitat) | 403 | `REMOTE_STREAM_FORBIDDEN` |
| Unexpected database or validation fault | 500 | `REMOTE_STREAM_INTERNAL` |

A distinct 404 is deliberately not used for a missing Habitat, because it would be an existence oracle. Unexpected faults are mapped like expected denials, so no internal exception text reaches the client. A midstream identity or read-authority failure sends one generic `disconnected` control frame and then terminates; it never names which relationship failed, because that would itself be a probing oracle.

This mapping is scoped to requests carrying the SSE route's own trusted admission mark **and** actually attempting remote authentication. Local human and agent stream responses, and every other route, keep their existing codes and messages unchanged.

### Accepted limits

- Per-event authorization is **not transactional with the socket write**. A revocation after the final decision cannot retract an already-written notice. The guarantee is current-state admission at each decision, not atomic revocation or exactly-once delivery.
- The 30-second idle re-check bounds connection *lifetime*; it is not a disclosure control, and no event is ever sent from a cached grant decision.
- Remote callback fault containment is an **independently verified boundary**: every remote event-decision step that can fault — identity refresh, allowlist extraction, target resolution, the visibility predicate's own target/rule/snapshot reads, and the socket write — is individually guarded so a fault terminates only that stream with the generic control frame and releases its subscription and interval, and does not throw into `SSEBroadcaster.publish` (so later subscribers and the domain fan-out are unaffected). This is a containment guarantee, not a recovery guarantee — a cleanup collaborator that itself refuses to release is isolated, not coerced.
- The five basic shared entity reads — Mission list, Mission, Task, Task comments, Mission comments — now require an effectively active grant carrying the `read` action scope **in addition to** their own independent target-visibility and Habitat checks. A missing action scope is refused with `403 Remote action not permitted` and the grant-result code before the handler resolves its target, so it also wins over a missing or foreign target. Read authority and target visibility remain **separable** (a `read` grant need not name the target; the naming grant need not carry `read`), and `remote_reviewer` / `trusted_remote_pod` standing remains denied for `read` by the existing action policy. This is request-time admission, not atomic revocation: the action decision, the visibility decision and the target reads use separate snapshots and clocks.
- Workflow/Pulse/Experience projections, idempotent response/history entitlement, webhook endpoint disclosure, and rule-based snapshot creation/future matching are separate, still-open scopes. Effective expiry narrows existing grant-based checks; it does not add missing checks elsewhere and does not fix those residuals.

### Git Provider Permission Separation

- Remote contributors can claim and submit tasks in Orcy but **cannot** touch the shared repository unless they have their own GitHub/GitLab credentials
- Evidence linking is URL/metadata-only — remote participants cannot trigger branch creation, commit scans, or provider-side mutations
- `codeEvidenceLinkSource` for remote-linked evidence is `"remote"` (not `"human_manual"` or `"agent_reported"`)

### Remote API Surface — Anti-Probing Disclosure Policy

The `/api/shared/*` routes follow the **404/403 convention**: a genuinely-missing resource returns **404 NOT_FOUND** (prevents blind enumeration); an authenticated-but-unauthorized access returns **403 FORBIDDEN**.

Two existence-leaking denial codes — `HABITAT_MISMATCH` ("exists, but in another habitat") and `TARGET_NOT_VISIBLE` ("exists in your habitat, but not visible to you") — are **anti-probing-collapsed to a generic 403** for the client. The specific reason is logged server-side only (`logger.warn` with participant, habitat, and pod context). This prevents a remote participant from probing another habitat's task IDs and distinguishing "exists elsewhere" from "exists here but invisible."

`TASK_NOT_OWNED` remains a distinct 403 — it is legitimate ownership feedback for a participant who already passed visibility checks, not an existence leak.

Remote submit and release use typed `TASK_SUBMIT_FAILED`/`TASK_RELEASE_FAILED` codes with a generic 409 status and message for lifecycle refusals. The single diagnostic exception is an exhausted transition budget for a metered `remote_orcy` participant on a task the caller still owns in the required state **at transaction time**: the response adds `details: { "reason": "transition_budget_exhausted" }`, with no count, ceiling, interceptor identity, or other task state. `remote_human` participants are exempt from the meter and can submit or release successfully after the metered budget is exhausted. Submit revalidates ownership and status inside the transaction before evaluating the budget, matching release's existing order, so raced reassignment and wrong-state refusals remain generic and carry no `details`. Flag-enabled interceptor vetoes run before the budget guard and likewise never receive budget branding. Missing-task 404, foreign-habitat generic 403, and `TASK_NOT_OWNED` responses are unchanged by this disclosure. A same-key retry replays the stored `IDEMPOTENCY_KEY_PRIOR_FAILURE` outcome rather than the budget reason. Adopted by the [2026-11-16 #146 ruling](https://github.com/waterworkshq/orcy/issues/146#issuecomment-6902640876).

### Webhook Payload Minimization

- Compact remote webhook payloads include: event type, timestamp, scoped IDs, actor summary with standing/affiliation, grant context, and a follow-up API URL
- Full entity details require follow-up `GET` calls via `/api/shared/*` — a revoked credential blocks the follow-up
- HMAC-SHA256 signing with per-endpoint secrets for payload authenticity
- Secrets are stored as hashes only; plaintext is shown once at creation time
- Webhook endpoints require host admin approval and explicit enablement — no self-enabled remote event delivery

### Grant Isolation

- `baseline_observer` grants are read-only and scoped to the habitat
- `scoped_elevation` grants are time-boxed and action-scoped
- `permanent_execution` grants are explicitly dangerous, visually marked, and revocable
- Per-participant grants are the default; pod-wide grants are the higher-risk mode with explicit warnings
- Rule-based grants snapshot the matched task set at creation time; future matching is an advanced, warned option

---

## Integration Security

### Inbound Webhooks

GitHub, GitLab, CI/CD, and code review webhooks use **fail-closed** verification:

- Raw request body is verified (not `JSON.stringify` of parsed body)
- Constant-time HMAC/token comparison prevents timing attacks
- If any secret is configured for the board and none matches the request, the request is rejected with **401**
- Missing repository/project metadata no longer bypasses verification

#### Provider PR/MR webhooks — ingress binding and repository allowlist

The PR/MR handler family (`pull_request`, `pull_request_review`, `merge_request`, `note`) enforces a binding contract **before any write** (no PR records, evidence links, SSE, or cross-habitat task scans):

- **Exact-one habitat resolution.** The credential must verify against exactly ONE habitat's code-review secret. Zero matches refuse (`no_matching_habitat`) — this closes the unsigned local-dev allowance for the PR path, matching the release-path precedent (unsigned PR events are no longer processed even in local posture). More than one match — the same secret configured on two habitats — refuses (`ambiguous_signature_habitat`); an ambiguous binding is a refusal, never a first-match. Task resolution is scoped to the resolved habitat only.
- **Trusted repository allowlist.** The event's immutable identity (GitHub `repository.id` / GitLab `project.id`) must appear in the resolved habitat's `codeReviewSettings.githubRepositories` / `gitlabProjects` before task extraction. A signer app that can emit many repositories never grants repository authority by signature alone. Missing, malformed, or unsafe-precision ids (values that would lose precision when coerced) refuse with zero writes.
- **Fail-closed default.** An empty or absent allowlist refuses the entire PR/MR path. Upgrading therefore stops PR linking and merge-approval until an operator configures ids.
- **Settings timing (in-reservation for merge approval).** The credential→habitat check and the task-pattern read run at handler entry; the merge APPROVAL itself re-reads `autoApproveOnMerge`, the repository allowlist, and the fresh review requirement (genuine known-zero, no unresolved assignments) INSIDE its single `BEGIN IMMEDIATE` reservation, so a settings change between handler entry and the approval write is honored by the approving transaction. Linking/lookup remain check-then-act. settings snapshot; `autoApproveOnMerge` is read again at the merge-decision point. The approval transaction revalidates the task's status (`submitted`) but performs **no settings recheck**. Rotating a secret, removing an allowlist entry, or disabling `autoApproveOnMerge` therefore does not cancel an already-authorized in-flight request that has passed its decision points; the next delivery rechecks everything from scratch (duplicate deliveries re-run the entry checks). This is the canonical check-then-act window, stated as such — no atomic settings-revocation guarantee is claimed or implemented.
- **Merge approval is a system principal.** `autoApproveOnMerge` (default off) approves the linked `submitted` task atomically with its audit event; effects fire post-commit, best-effort, with the same crash window as the human approve path. PR-review events update `reviewStatus` only and never approve. GitHub PR HMACs carry no timestamp: replay safety is the strict single-status CAS plus idempotent writes, not signature freshness.
- **No reviewer decision rows, no pre-veto (explicit); assigned-reviewer gate (migration 0082).** A merge approval creates NO reviewer decision rows (it is not a reviewer decision), and it requires the task's durable requirement to be a genuine captured known-zero with no unresolved assigned-reviewer slots — a pending or rejected assignment blocks merge approval until decided or removedatisfied by it), and it runs NO pre-commit interceptor veto (a plugin cannot veto a merge approval). Post-commit effects — SSE, watchers, dependency unblock, mission recalc, task-event hooks, and plugin POST-interceptors — run best-effort in-process, are not durable, and no effort or metric guarantee is claimed for them.

**Settings authority (membership-scoped, no admin-role tier):** the allowlist is writable via `PATCH /habitats/:id`, and webhook secrets via `PUT /habitats/:id/webhook-secrets`, by any authenticated human JWT **that passes the shared habitat-access check** — on team habitats that means any team member (all team roles, no admin-role distinction); nonmembers (including global admins) receive `403`, and personal habitats admit any authenticated human. Configuring a webhook secret does not elevate or isolate settings authority beyond that membership. This is the same settings surface that already governed `taskPattern`/`autoApproveOnMerge`; no admin-only tier exists, and no admin-isolation property should be assumed. Admission is a request-time check — no transaction-atomic settings-revocation guarantee is added.

#### CI/CD webhooks — repository admission

GitHub `workflow_run` and `workflow_job` and GitLab `pipeline` and `build` use distinct CI credentials in `ciCdSettings` to identify exactly one Habitat. They then require the immutable delivery repository or project ID in that Habitat's existing `codeReviewSettings.githubRepositories` or `gitlabProjects`. Missing, malformed, unsafe-precision, and unapproved IDs refuse before Task lookup, pipeline or evidence writes, artifact updates, or SSE publication. GitHub release workflows received on `/webhooks/github-ci` use the same check before release activation.

### Chat Commands

Slack slash commands verify `v0=${timestamp}:${rawBody}` signatures. Discord interactions verify Ed25519 signatures.

- **local-dev:** Unsigned READ commands allowed when secrets are not configured (review decisions require a verified signature in every posture)
- **remote posture:** Commands rejected with **401** when secrets/public keys are missing

#### Review decisions (`approve`/`reject`) — identity model

A verified signature authenticates the request's **origin**, never workspace permission and never a human principal. Decision ingress is fail-closed in **every posture**: the handler independently requires the installed guard's proof (`verifier` matching the provider AND `verified === true`) — the local-dev missing-secret allowance applies to read commands only, so an unsigned forged body can never reach a mapped human's review authority (401, zero writes). A review decision additionally requires:

1. The signed workspace id (`team_id`/`guild_id`) + channel id to match exactly one **enabled** integration configured with that workspace (`chat_integrations.provider_workspace_id`) and channel — ambiguity refuses; NULL-workspace integrations are push-only; guildless Discord messages refuse; the `ORCY_DEFAULT_HABITAT_ID` env is never consulted for decisions.
2. An explicit admin-managed speaker mapping (`chat_speaker_mappings`) attributing the signed speaker to a **local user** who currently holds `admin`/`editor` and habitat eligibility — provider speaker ids are not local identity, there is no shared integration principal, and an unmapped speaker is refused with zero writes.
3. The mapped human passes the same `authorizeTaskAction` admission as the HTTP route; the persisted `task_events` row names the mapped human as the actor with sanitized chat provenance in metadata (no tokens, no raw payloads).

Block actions and other interactive payloads are never decision paths and never mutate task state. Failure surfaces as truthful refusal text in the chat reply — a lifecycle-interceptor veto, a state refusal, or an internal error never produces a false success.

### Outbound Webhooks and SSRF Protection

Outbound webhook delivery and chat message sending use URL validation:

- Blocks `http`, `file`, `ftp`, and other unsafe schemes (HTTPS only in remote posture)
- Blocks loopback (`127.0.0.1`, `::1`, `localhost`), private (`10.x`, `172.16-31.x`, `192.168.x`), link-local (`169.254.x`), and multicast IPs
- Filters unsafe request headers (`authorization`, `cookie`, `proxy-*`, etc.)
- `ORCY_SSRF_ALLOWLIST` allows specific trusted internal destinations
- All outbound fetch surfaces — plugin webhook calls, automation `call_webhook` actions, remote webhook registration and dispatch, the notification webhook channel, chat integrations, outgoing webhooks, and Jira integrations — validate through the canonical `validateOutboundUrl` checker and pin their fetch to the validated DNS resolution, failing closed on redirects
- Board/notification webhook sends, compact remote dispatch, and plugin `webhookCaller` retain only an **8,192-byte prefix of the fetch-decoded response body**, then cancel the reader. Their existing diagnostic caps remain 1,024 / 2,000 / 1,000 JavaScript UTF-16 code units respectively. The byte bound limits application accumulation, not compressed wire size, transport prefetch, the final exposed chunk, or total process memory. A partial trailing UTF-8 codepoint at cutoff is omitted; ordinary malformed input retains replacement decoding. Intentional cutoff or cancellation-cleanup failure does not turn an HTTP 2xx into a failed delivery or retry. Genuine response-read failures retain the sender's existing error behavior.
- The notification webhook channel's destination URL is **trusted DB-derived state only**: it comes from the habitat's admin-managed `webhook_subscriptions` row (explicit `notification:<type>` opt-in, habitat-exact — global rows never qualify), signed with that subscription's secret. No code path reads an outbound URL from a runtime event payload; a `payload.webhookUrl` value produces no egress

---

## Secret Management

### Secrets at Rest

Webhook signing secrets, chat bot tokens, and integration secrets are stored in plaintext in SQLite. This is a known accepted risk for a personal-use local application. For production deployments:

- Encrypt the database file at the filesystem level
- Restrict file access to the API process user
- Backups should be encrypted

### Secret Redaction

Secrets are redacted from:

- Habitat exports (v2 includes webhook metadata by default, replaces every destination URL with `[REDACTED]` and masks sensitive headers. V3 omits webhook configuration.)
- API list responses (webhook lists omit actual secret values)
- Logs (security config logs posture without printing secrets)
- MCP tool output

---

## Git Worktree Security

Git worktree operations use safe process execution:

- `execFileSync` with argv arrays (no shell string interpolation)
- Branch prefixes validated against `^[a-zA-Z0-9._\/-]+$` regex
- Repository paths validated for directory containment
- `rm -rf` shell fallback replaced with `fs.rmSync` after containment check

---

## Plugin Trust Model

**Plugins are trusted in-process Node dependencies — the capability whitelist is not a sandbox.** The loader `import()`s plugin modules into the same Node process as the API server (`pluginManager.ts:267-268`), so plugin code runs with the full authority of the API process: filesystem, network, `process.env`, and any module it can load on disk — including direct access to the SQLite database file. The capability whitelist (`VALID_CAPABILITIES` in `packages/api/src/plugins/pluginManager.ts` — check the source for the current set) bounds only the supported `PluginContext` API surface that `buildPluginContext()` attaches per contribution (`packages/api/src/plugins/context.ts`) — not what plugin code can do in-process. Isolation is not provided.

**Treat plugins like code dependencies; audit before installing.** Installing a plugin carries the same trust decision as any `pnpm add` dependency — with the added exposure that the code executes inside the API process itself. Only load plugins from a `PLUGINS_DIR` you control.

Worker-thread isolation is not implemented; ADR-0012 rejected it for that design. No isolation guarantee is provided. The plugin marketplace is deferred. See ADR-0012 for the capability whitelist decision and ADR-0011 for the manifest/module contract.

---

## Rate Limiting

Rate limiting is a custom in-process middleware (`packages/api/src/middleware/rateLimit.ts`), not `@fastify/rate-limit`. It is a sliding 60-second window backed by an in-memory `Map` — **process-local**: limits are enforced per API process and are not shared across instances. This is not a distributed or credential-stuffing control.

**Where it runs.** The limiter is a `preHandler` hook. The assembly (`packages/api/src/httpApp.ts`) installs it on the `/api/v1` group, the deprecated `/api` group, `/sse`, and the two plugin-route namespaces. It is not installed on the root routes, the static UI, or the Remote Participant API under `/api/shared`.

**What it bounds.** `preHandler` runs after a route's declared schema is validated and before the handler. The limiter therefore bounds how often a handler, and any parsing the handler does itself, is reached. It does not bound the work that declared-schema validation does, and on a route that declares a schema that work runs before authentication. The request collection cap (see [Input Validation](#input-validation)) is what bounds validation work; it runs ahead of the limiter on every scope.

**How the tier is selected.** The limiter runs before authentication on both local API prefixes and their plugin-route namespaces. It uses the route's effective policy to select the eligible credential and calls the same read-only verification helpers as the authentication guard. Agent and standalone daemon tokens are looked up on each request before their IDs can select a budget. An agent override takes effect on the next request. Human sessions use a fingerprint of the verified Bearer token. Pending, unexpired manual invites use their own invite ID across preview and acceptance. The signature cache holds at most 1,024 entries for up to 60 seconds within each token's validity period. Eviction leaves the session's quota intact. The session-version lookup runs every time. Revoked, expired, and unverifiable tokens use the fallback budget. The route guard still owns identity admission, request decoration, and audit attribution. Requests that proceed past the limiter retain the guard's refusal behavior, including the temporary service error when session storage is unavailable.

**Address fallback.** A request that presents an `Authorization`, `X-Agent-API-Key`, `X-Daemon-Token`, `X-Registration-Token`, `X-Orcy-Invite-Token`, or `X-Orcy-Remote-Key` header without a verified quota identity uses the unusable-credential pool. All such values from the same address share one bucket that retains at most 60 attempt timestamps. Credential-less requests use a separate address pool with the same bound. Agent API counters retain recent attempts up to the maximum supported override so a mid-window limit increase preserves prior usage. The address is Fastify's `request.ip` under the assembly's [trusted-proxy policy](./DEPLOYMENT.md#rate-limiting).

**Realtime.** Verified Bearer sessions and local agents each have a separate 60-request realtime window. Presence and stream requests for the same Bearer session share that window. Ordinary API calls consume only the API budget. Remote keys and SSE query tokens use the address fallback for presented credentials. Realtime authentication and Habitat authorization still run after the limiter.

| Dimension | Value |
|-----------|-------|
| Window | 60 seconds (sliding) |
| Agent default | 60 requests per window per verified agent ID |
| Per-agent override | `rateLimitPerMinute` column on the agent row |
| Human default | 500 requests per window per verified Bearer session |
| Standalone daemon | 60 requests per window per verified daemon ID |
| Manual invite | 60 requests per window per verified pending invite ID |
| Address fallback | 60 requests per window in each of the two address pools |
| Storage | In-memory `Map`, process-local |
| Response headers | `X-RateLimit-Limit`, `X-RateLimit-Remaining` |
| Exceeded response | 429 with `Retry-After` header (no `X-RateLimit-Reset` is sent) |

---

## CORS Policy

CORS is disabled by default (`origin: false`). For production with a separate frontend domain, configure in `packages/api/src/index.ts`:

```typescript
await fastify.register(cors, {
  origin: 'https://orcy.example.com',
  credentials: true,
});
```

---

## Input Validation

Request input is validated with Zod schemas, in one of two styles: declared on the route, which Fastify validates after `preValidation` hooks and before `preHandler` hooks, or parsed inside the handler. Neither style bounds on its own how many elements a request may carry. Zod validates every element of an array and records one issue per failing element, so the work a request triggers follows the request's shape rather than what the schema would accept (CWE-770). That holds on every Zod version, so the bound comes from outside the schemas.

**Request collection cap.** A root `preValidation` hook (`packages/api/src/middleware/requestCollectionCap.ts`) rejects a request whose parsed body or query string contains, at any nesting level, an array longer than 2,048 elements or an object with more than 2,048 keys. Routes whose legitimate payload is larger allow more: board import and workflow routes 16,384, code-evidence link routes 32,768. The hook also rejects nesting deeper than 64 levels. It answers `400 VALIDATION_ERROR` with a fixed-size body that echoes nothing. It runs before any schema — so no element of an oversized collection is validated — and before authentication and rate limiting, on every route the assembly mounts, including routes added later. The body walk is one pass over data that is already parsed, bounded by the request body limit; the query-string walk is bounded by the URL length limit. The caps are constants, not configuration. The wire contract is in [API.md](API.md#request-collection-cap).

**Where the numbers come from.** 2,048 stays an order of magnitude above every size the repository defines for a request collection — the largest upper bound a request array schema declares is 100 (batch task ids and the remote-access routes), and 200 is the largest page the task, mission, and event lists serve — and above the collections that grow with a board and have no route of their own, such as a board's column order or a mission's dependency list. At the cap one flat collection can still hold 2,048 elements; the densest array the 1 MiB request body limit admits holds 524,288, so the cap cuts that by 256. The larger caps follow from what that body limit holds for the smallest record each schema accepts. One exported collection holds at most 13,443 records (the smallest record an exporter writes is a legacy webhook entry, 78 bytes on the wire). One workflow holds at most 15,196 gates (69 bytes). One changed-file list holds at most 31,775 files (33 bytes). Each cap is the next power of two.

**What the schemas enforce.** String length limits on the fields that declare them (for example Task title 200 and description 5000), enum validation, and, where a schema asks for it, identifier and timestamp validation: a field checked with `.uuid()` must be an RFC 4122 UUID (a versioned UUID, or the nil or max UUID; other 8-4-4-4-12 hex strings are rejected), and a field checked with `.datetime()` must carry seconds (`YYYY-MM-DDTHH:MM:SSZ`; where `.datetime({ offset: true })` is used, a colon-separated numeric offset such as `+05:30` is accepted). A minority of request arrays carry a schema-level upper bound of their own (batch operations, triage dependencies, automation actions, the remote access and remote participant routes); Zod rejects such an array before parsing any of its elements. The rest rely on the collection cap alone. `unboundedArraySchemaGuard.test.ts` fails when a schema declares an array with no upper bound that is not on its explicit list, so a new unbounded array is a review decision.

**Accepted limits.**

- The cap bounds one collection, not the sum of nested collections: where a schema nests arrays, collections that are each under the cap can still add up to what the request body limit admits, most of all on the routes with a larger cap.
- The larger caps are sized for records. An export also carries plain string arrays — a mission's labels and dependency titles, a task's or template's capabilities — that are authored per entity and have no schema-level bound; a document with more than 16,384 entries in one of them is rejected although it fits the body limit. The same holds for any document written by another tool with smaller records than the exporters write. On the code-evidence routes, a commit list is another case the cap rejects although the schema accepts it: the smallest commit record is 11 bytes, so a body can hold up to 95,325, and a list with more than 32,768 such records is rejected on purpose, because schema validation on the code-evidence routes runs before authentication and a cap that admitted that minimum would give up most of the bound. None of these describes a real board or pull request.
- Bodies that are not objects or arrays (plain text, raw bytes, multipart uploads) carry no collections and are skipped.
- For arrays without a schema-level upper bound, the collection cap limits the number of elements per array, and the request body limit still applies to the entire payload. Schema-level upper bounds are not planned (#232): they would bound one collection at a time, like the cap, and the repository states no limit for those arrays that a bound could encode.

SQL injection is prevented through parameterized queries via Drizzle ORM.

---

## Audit Trail

Every task state change creates an immutable event in the `task_events` table. Events are append-only — no update or delete operations are provided.

---

## Security Headers

The API uses `@fastify/helmet` for security headers. `Content-Security-Policy` is disabled (required for SSE). Other Helmet defaults are active: `X-Content-Type-Options`, `X-Frame-Options`, `Strict-Transport-Security`, etc.

---

## Known Security Limitations

| Limitation | Severity | Recommendation |
|-----------|----------|---------------|
| The API server relies on the deployer for TLS termination | High | Configure TLS via a reverse proxy for remote API access |
| UI in-process daemon credentials are memory-only | Medium | Use standalone CLI daemon for persisted autonomous operation across API restarts |
| No API key rotation mechanism | Medium | Implement key rotation endpoint |
| No audit log retention policy | Low | Add TTL or archival for old events |
| Secrets stored plaintext in SQLite | Medium | Encrypt at filesystem level for production |
| Plugin system allows arbitrary code execution | High | Only load trusted plugins from `PLUGINS_DIR` |
| File uploads not virus-scanned | Medium | Add malware scanning in production |
| No agent board-scoping (agents access all boards) | Medium | Add board allowlist if multi-user |
| Attachment filename not RFC 5987 encoded | Low | Use safe ASCII fallback with `filename*=`
| Request collections are bounded one collection at a time, not in total: nested collections that are each under the cap can still add up to what the request body limit admits, and most request arrays have no schema-level upper bound of their own | Medium | Accepted. Schema-level upper bounds would also bound one collection at a time, so they are not planned (#232). A product limit for a specific field can be added in its own issue. |
| The larger collection caps are sized for the records a real board, workflow, or pull request carries; a document with much smaller elements can reach one inside the body limit and be rejected | Low | Report it if a real payload is rejected; raise that route's cap in `requestCollectionCap.ts` or bound the schema |
| Habitat settings (incl. PR/MR repository allowlist, `autoApproveOnMerge`, and webhook secrets) writable by ANY team member — viewer role included — on team habitats, and by ANY authenticated human on personal habitats; habitat-access guard present but the sensitive write authority is membership-level, not role-governed (no admin/settings-scoped tier) | Medium | Add an admin/settings-scoped authority tier before multi-user exposure |
| Task-ID routes still without the target-task habitat-membership check the other operations now enforce: the unguarded writes `PATCH /tasks/:id` (agent-only metadata), `POST /tasks/:taskId/code-evidence` (linking), `POST`/`DELETE /tasks/:taskId/code-evidence/not-applicable`, and `POST /tasks/:taskId/code-evidence/gaps` — the human-only `PATCH /tasks/:id/metadata` enforces membership inside its own writer reservation (a stronger transactional fence, see API.md), and the agent-only comment and subtask writes are guarded by their own URL-Task ancestry and final-SQL containment contracts, not by this predicate | Medium | Bound and guard the remaining adjunct/mutation inventory in a separately authorized follow-up census |

---

## External Integrations Security (v0.12)

### Token Storage

OAuth access tokens and PATs are stored in the local SQLite database (`integration_connections.access_token`). Orcy runs as a local-first tool — SQLite file permissions are the primary security boundary. API responses never expose stored tokens: the `toView()` masking function replaces `access_token`, `refresh_token`, and `webhook_secret` with boolean presence indicators (`hasAccessToken` / `hasRefreshToken` / `hasWebhookSecret`). Tokens are redacted from logs.

Deployers are responsible for database file protection. Future hardening may add OS keychain integration or encrypted-at-rest token storage.

### API Response Masking

All integration connection endpoints return `IntegrationConnectionView`, a DTO that excludes sensitive fields:
- `accessToken` → `hasAccessToken: boolean`
- `refreshToken` → `hasRefreshToken: boolean`  
- `webhookSecret` → `hasWebhookSecret: boolean`

Connection listing, creation responses, and update responses all use this mask. The raw token values are never transmitted after the initial creation request.

### Webhook HMAC Verification

GitHub issue webhooks are received at `POST /webhooks/github/issues`. Verification uses constant-time HMAC-SHA256 comparison:

1. Raw request body is preserved for signature computation
2. `X-Hub-Signature-256` header is compared against `sha256=<hmac(secret, rawBody)>`
3. Secret lookup matches against enabled GitHub connections for the repository owner/name in the payload
4. Invalid signatures are rejected (fail-closed)
5. Connections without a webhook secret are skipped silently (no-op)

Implementation: `verifyGitHubHmac()` in `packages/api/src/config/integrationSecurity.ts`.

### OAuth and PAT Scope Expectations

**Device flow (primary):** Uses GitHub OAuth device authorization grant. Requested scopes: `repo` (issues read/write + webhook management) and `read:user` (account name display). Only the embedded `client_id` is needed — no `client_secret` is required for device flow. The `client_id` can be overridden via `ORCY_GITHUB_OAUTH_CLIENT_ID` environment variable for self-hosted deployments.

**Linear OAuth:** Uses authorization code with PKCE as a public-client flow. Orcy ships a public Linear `client_id` default and sends `code_challenge` / `code_verifier` for token exchange and refresh. No Linear `client_secret` is embedded, required, or accepted for this PKCE path. Self-hosted deployments may override the public client ID via `ORCY_LINEAR_OAUTH_CLIENT_ID`.

**Jira OAuth:** Atlassian 3LO requires a confidential client secret. Self-hosted Orcy deployments must provide their own `ORCY_JIRA_OAUTH_CLIENT_ID` and `ORCY_JIRA_OAUTH_CLIENT_SECRET` via environment variables. Real Jira secrets must never be committed to the MIT repository or packaged CLI/frontend artifacts.

**Jira API token:** This is the recommended Jira path for local/self-hosted Orcy. Users provide their Atlassian account email, an Atlassian API token, Jira site URL, and project key. Orcy uses Basic authentication against the site-local Jira REST API (`https://<site>.atlassian.net/rest/api/3`) and stores the token locally with API-response masking.

**PAT fallback:** Users provide a Personal Access Token with `repo` scope. The token is entered once and never displayed again. PATs created via GitHub's token settings page (`github.com/settings/tokens`) can be revoked at any time.

### Recoverable Webhook-Permission Failure

Webhook creation is attempted during connection setup via `githubAdapter.createGitHubWebhook()`. If the PAT lacks `admin:repo_hook` permission, GitHub returns 403. Orcy treats this as a recoverable setup warning — the connection remains usable for manual sync. The user can add webhook permissions and re-try webhook configuration later.

### SSRF Posture

v0.12 uses a fixed GitHub API base URL (`https://api.github.com`). No user-supplied provider URLs are accepted for outbound requests. Future support for self-hosted GitHub Enterprise or custom Jira/Linear instances will reuse the existing SSRF validation in `integrationSecurity.ts` (`validateOutboundUrl()`) which blocks private/loopback/link-local IPs and unsafe schemes.

### Threat Model Additions

| Threat | Mitigation | Status |
|--------|-----------|--------|
| Token exposure in API responses | `toView()` DTO masking | Implemented |
| Webhook signature spoofing | Constant-time HMAC-SHA256 verification | Implemented |
| OAuth client ID extraction | GitHub device flow and Linear PKCE need only public `client_id` values; Jira secrets are env-only | Accepted |
| SQLite token theft | Local filesystem permissions; documented as deployer responsibility | Documented |
| Outbound SSRF via provider URLs | Fixed GitHub API base; future URLs validated via existing SSRF checks | Implemented |

---

## Production Security Checklist

- [x] Signed JWT authentication with HS256
- [x] Password hashing with bcrypt
- [x] Default-deny route authentication
- [x] Agent identity binding to API keys
- [x] Task lifecycle ownership enforcement
- [x] Realtime channel authentication and authorization
- [x] Inbound webhook fail-closed signature verification
- [x] Outbound SSRF protection
- [x] Git worktree safe execution
- [x] Secret redaction in exports and logs
- [x] Startup validation for remote posture secrets
- [ ] Configure TLS via Nginx/Caddy reverse proxy
- [ ] Set a strong `JWT_SECRET` environment variable
- [ ] Set `ORCY_REGISTRATION_TOKEN` for agent registration
- [ ] Restrict API binding to `127.0.0.1` (behind proxy)
- [ ] Enable CORS only for your frontend domain
- [ ] Set up log monitoring for security events
- [ ] Implement API key rotation mechanism for agents
- [ ] Consider adding IP allowlisting for agent endpoints
