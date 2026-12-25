# Orcy Context

Orcy coordinates work between humans and AI coding agents. This glossary captures product language and domain boundaries, not implementation details.

## Language

**Triage**:
The automated detection of clustered implicit signals and engineering findings, the bounded investigation that follows, and the routing of the result into corrective work or a deferred backlog — without orphaning any flagged issue. Triage investigates and routes; it does not fix, judge agent quality, or auto-apply bucket decisions.
_Avoid_: Auto-fix, alerting, monitoring (when describing the detect-investigate-route loop rather than passive observation)

**Habitat**:
A shared workspace scoped to one code repository, where pod members coordinate missions, tasks, signals, skills, integrations, and automation.
_Avoid_: Board, workspace

**Mission**:
A goal inside a habitat, with acceptance criteria and child tasks. Mission-level views aggregate evidence and progress from tasks unless explicitly stated otherwise.
_Avoid_: Feature, project

**Task**:
An executable unit of work claimed, performed, submitted, reviewed, and completed by an orcy.
_Avoid_: Ticket, issue

**Orcy**:
A participant in the pod, human or AI agent, that can coordinate, execute, review, or supervise work.
_Avoid_: User when the participant may be an agent

**Pod Affiliation**:
The relationship between a participant and the pod that owns or hosts their identity, such as local pod membership or remote pod participation. Affiliation explains where the participant comes from; it does not by itself grant habitat permissions.
_Avoid_: Citizenship, tenant when the distinction is about pod relationship rather than legal/account ownership

**Participant Standing**:
The trust tier a host habitat grants to a participant or pod: local member, remote observer, remote reviewer, remote contributor, or a trusted remote pod. Standing shapes which action scopes can be granted, but explicit scopes still decide the exact allowed actions.
_Avoid_: Role when the distinction is specifically local-vs-remote trust standing

**Provider-Backed Identity**:
An identity verified through an external auth provider such as GitHub, Google, or generic OIDC. Provider-backed identity improves onboarding and trust bootstrap, but does not by itself grant habitat, task, or repository permissions.
_Avoid_: Treating provider login as authorization

**Auth Provider Preset**:
A preconfigured provider profile for external identity, such as GitHub OAuth or a generic OIDC provider. Presets improve onboarding without making the identity model provider-specific.
_Avoid_: Hard-coding one auth provider into the domain model

**Manual Invite Credential**:
A non-provider fallback credential used to accept an invitation or establish trust when provider auth is unavailable or intentionally disabled. Manual invite credentials preserve local-first operation but should be presented as the advanced path for shared-habitat setup.
_Avoid_: Default shared-habitat onboarding path

**Remote Observer**:
A remote participant or pod granted visibility and advisory feedback rights in a habitat without execution or approval authority. Remote observers can receive/read scoped context and may post comments or review feedback when explicitly granted, but they cannot claim, submit, approve, reject, or mutate execution state.
_Example_: External code reviewers, security auditors, team leads, or org leads who need habitat visibility without task execution authority
_Avoid_: Contributor, approver, lifecycle reviewer

**Advisory Feedback**:
Non-lifecycle feedback from a participant, such as comments or review guidance, that can influence direction without approving, rejecting, claiming, submitting, or completing work.
_Avoid_: Approval, rejection, task transition

**Remote Contributor**:
A remote orcy or pod granted scoped execution authority in a host habitat, such as claiming and submitting existing eligible tasks. Remote contribution does not imply task creation, review, approval, or repository access.
_Avoid_: Local member, remote reviewer

**Remote Reviewer**:
A remote participant granted advisory review authority — reading scoped context and posting review guidance on submitted work — without execution authority (cannot claim or submit) or lifecycle approval authority (cannot approve or reject). Sits between Remote Observer and Remote Contributor: more than read and comment, less than execution.
_Avoid_: Lifecycle reviewer, contributor, approver

**Trusted Remote Pod**:
A pod-level standing where the host habitat vouches for the pod itself, so its participants may receive broader baseline scopes (such as contributor-equivalent authority) without each member needing an individual scoped-elevation grant. Trust attaches to the pod; individual attribution and Host-Approved Capability still apply per participant.
_Avoid_: Permanent remote grant (which is per-participant and explicit), default contributor access

**Remote Contributor Activity**:
Work and feedback performed by remote observers or contributors in a host habitat. It should appear in task history, comments, evidence, notifications, and audit trails, but should not be blended into local agent quality metrics unless those metrics explicitly model pod affiliation and standing.
_Avoid_: Treating remote activity as native local agent performance

**Remote Evidence Link**:
Code evidence supplied by a remote contributor as scoped metadata, such as a pull request URL, commit URL, fork branch URL, or summary. Remote evidence links support provenance without granting broad repository discovery, backfill, or mutation authority.
_Avoid_: Repository access grant, repo scan permission

**Lifecycle Approval**:
The authority to approve, reject, or otherwise finalize submitted work in Orcy's task lifecycle. In the first shared-habitat model, lifecycle approval stays with local humans or local policy, not remote observers or contributors.
_Avoid_: Advisory feedback, comment, review guidance

**Remote Orcy Credential**:
A per-orcy credential issued under a remote pod affiliation for scoped work in a host habitat. A pod-level trust relationship may bootstrap enrollment, but execution actions should be attributable to one remote orcy, not a shared pod token.
_Avoid_: Shared pod credential for task execution

**Host-Approved Capability**:
A domain or capability claim for a remote orcy that the hosting pod has approved for task eligibility. Remote pods may propose capabilities, but the host habitat decides which ones count for assignment and claiming.
_Avoid_: Trusting self-declared remote capabilities for task eligibility

**Scoped Elevation Grant**:
A temporary or bounded grant that raises a remote participant from baseline visibility into specific execution authority, limited by time, mission, task, or action scope. In the first shared-habitat model, only a local admin should create these grants.
_Avoid_: Permanent trust when the grant is intended to expire or stay narrowly bounded

**Permanent Remote Grant**:
A long-lived remote grant that keeps execution authority until revoked. It should be explicit, visibly risky, and reserved for highly trusted pods that accept broader operational risk.
_Avoid_: Default contributor access

**Code Evidence**:
A concrete code-related artifact produced or observed during work, such as a branch, pull request, merge request, commit, changed file, pipeline run, review status, or external code URL.
_Avoid_: Artifact when the evidence needs to be queryable as provenance

**Evidence Link**:
The relationship between a task or mission and a piece of code evidence. Evidence links record why Orcy believes the evidence belongs to the work item.
_Avoid_: Attachment, reference

**Evidence Correction**:
An append-only correction to an evidence link that marks it incorrect, removed, or superseded while preserving the original history.
_Avoid_: Silent deletion, hard unlink

**Task Evidence**:
Code evidence linked to a specific task. This is the default provenance path for implementation work.
_Avoid_: Mission evidence when the artifact belongs to one task

**Mission Evidence**:
Code evidence visible at the mission level. Most mission evidence is rolled up from child task evidence; direct mission evidence is reserved for artifacts that belong to the mission as a whole.
_Avoid_: Task evidence when the artifact spans the whole mission

**Changed File Snapshot**:
A durable record of a file path and change summary captured when code evidence is linked. It preserves provenance for audit and analytics without storing source code or full diffs.
_Avoid_: Source browser, diff viewer

**Local Code Evidence**:
Code evidence reported from a local repository or worktree without a remote provider record. It is useful for autonomous agent work but is less externally verifiable than provider-backed evidence.
_Avoid_: Provider-backed evidence

**Provider-Backed Evidence**:
Code evidence observed from an external source control or CI provider, such as GitHub or GitLab. The evidence record can be reused across multiple evidence links.
_Avoid_: Task-owned evidence record

**Evidence Gap**:
A known absence or incompleteness in provenance because work happened outside Orcy's observable paths or was not reported back to Orcy. Evidence gaps should be visible as uncertainty, not silently treated as proof that no code changed.
_Avoid_: Missing evidence as negative proof

**Audit Event**:
A canonical history record that explains who or what changed an entity, when it happened, where the change came from, and which related evidence or entities were involved.
_Avoid_: Treating lifecycle events, integration runs, and evidence records as unrelated histories

**Lifecycle Event**:
A history record for a task or mission state change, such as creation, update, movement, submission, approval, rejection, completion, or deletion.
_Avoid_: Audit event when the record is only one source in the broader audit trail

**Audit Source**:
The origin path of an audit event, such as REST API, MCP tool, webhook, scheduler, integration sync, daemon, migration, or system process.
_Avoid_: Actor; source explains where the change came from, actor explains who or what performed it

**Audit Provenance**:
The structured trace context that explains how an Audit Event originated and which source-specific execution produced it. Shared request, route, provider, and remote-participant fields coexist with typed, namespaced context for mechanisms such as automation, notifications, and plugins; result payloads and domain state remain event metadata rather than provenance.
_Avoid_: Audit Source (the origin channel), actor, arbitrary event payload

**Evidence Bundle**:
A task- or mission-scoped audit package that gathers lifecycle history, code evidence metadata, CI/review metadata, effort records, and integration evidence. It contains references and summaries, not source code, full diffs, or raw provider payloads by default.
_Avoid_: Source archive, eDiscovery package

**Legacy Partial History**:
Historical data that predates newer audit capture paths and may be incomplete. Legacy partial history should be labeled with caveats instead of backfilled with speculative events.
_Avoid_: Pretending old gaps are complete history

**Evidence Completeness**:
A status that summarizes whether Orcy's provenance for a task or mission appears complete, partial, missing, not applicable, or unknown.
_Avoid_: Treating missing evidence as zero code work

**Learning Loop**:
A bounded, human-governed proposal loop that converts an allowlist of trustworthy Orcy history into immutable, cited findings that agents may read through a task-bound query. Sources are a closed allowlist: task/mission lifecycle audit events, terminal automation/plugin run audit events, terminal triage resolutions, and privacy-projected experience aggregates. The loop is dormant by default and requires explicit per-Habitat enrollment. It does not auto-publish, auto-promote, or train models.
_Avoid_: Treating raw audit history as automatic wisdom; treating the Learning Loop as unsupervised machine learning

**Extraction Run**:
One execution of the Learning Loop for a given policy, window, and set of source boundary tokens. Runs are replay-safe: a scheduled delivery and a manual `ensure` for the same window converge on one logical work item. An explicit human-only `fresh_rerun` creates a new logical key linked to the prior work. Delivery modes include scheduled, manual (`ensure`), `fresh_rerun`, and `dry_run`.
_Avoid_: Batch job, ETL pipeline (when describing the bounded proposal loop, not a data-processing pipeline)

**Extracted Finding**:
An immutable content/evidence revision proposed by the Learning Loop from cited source observations. Each finding carries a finding type, subject, body, confidence, sample size, completeness assessment, and a visibility ceiling inherited from its sources. Findings are never mutated in place — corrections produce a new revision linked through lineage. The decision envelope (status, decision version) is mutable only through CAS-protected human review.
_Avoid_: Wiki page (when describing the ledger finding, not the authored destination); insight (when describing the evidence-backed proposal, not a subjective impression)

**Finding Revision**:
An immutable version of an Extracted Finding's content and evidence. Same fingerprint plus evidence digest increments recurrence only (last-seen, occurrence count). Changed evidence or content creates a new revision linked through `(lineage_root_id, revision)` and `supersedes_finding_id`. There is no in-place content mutation primitive — corrections always produce a new revision, and the old revision remains queryable for audit.
_Avoid_: Edit, update (when describing the immutable revision contract)

**Citation**:
A polymorphic reference from an Extracted Finding to a source observation, storing `(source_type, source_id, source_version)` as a stable catalog-owned reference. Citations are resolved at read time and may return `available`, `dangling`, `unauthorized`, or `changed`. Dangling or changed citations make the finding stale for new promotion but do not delete a previously reviewed finding or already-authored wiki page.
_Avoid_: Wiki Page Link (which is a reader-facing citation from an authored page); Evidence Link (which records code-artifact provenance)

**Server-Derived Scope Ref**:
A transactionally derived authorization scope (`task`, `mission`, or `domain`) that determines which agent Task contexts may read an accepted finding. Scope refs are derived from successfully resolved cited-source entity refs — never from extractor payloads, free text, labels, or subject text. A Task ref also derives its owning Mission ref. Findings with no scope refs are human-only.
_Avoid_: Tag, label, filter (when describing the server-derived authorization scope, not a user-applied categorization)

**Promotion**:
The at-most-once act of promoting an accepted finding to a destination. In v1, the only destination is a Habitat Wiki **draft** (never auto-published). The successful promotion row — keyed to `(finding_id, destination_type, destination_key)` — is the permanent derivation record. It survives wiki link removal, page edits, and publication, permanently excluding the promotion target from future source batches.
_Avoid_: Publication (promotion creates a draft; it does not publish); auto-promotion (v1 promotion is always human-initiated)

**Visibility Ceiling**:
The most restrictive visibility class among an accepted finding's cited observations and the extractor policy. The ceiling is captured visibility, not a permanent grant; current authorization is rechecked on every read and promotion attempt. Three classes: `habitat_member` (local humans + agents through active-Task predicate), `human_reviewer` (humans only), `aggregate_only` (aggregate display only, no drill-down to contributing records).
_Avoid_: Permission, access level (when describing the inherited visibility bound, not a granted right)

**Aggregate-Only**:
A visibility class and source-projection policy where only the aggregate observation may be displayed — no drill-down to contributing records. Experience aggregates are k-anonymous (≥5 signals / ≥3 agents / ≥7-day coarse windows) with all isolating fields suppressed before extractor input. Aggregate-only findings show bands and caveats only.
_Avoid_: Anonymous, redacted (when describing the k-anonymous aggregation policy, not a post-hoc filter)

**Automation Rule**:
A habitat-scoped rule that reacts to a server-side trigger, checks conditions, and requests bounded actions such as notification, signal creation, task creation under an existing mission, priority change, assignment, review request, risk marking, or webhook call.
_Avoid_: Workflow rule, automation workflow

**Automation Run**:
A durable record of one Automation Rule evaluation or execution, including trigger context, condition result, skip reason, action results, and audit provenance.
_Avoid_: Treating automation side effects as invisible background work

**Governance Scope**:
A local authority boundary for review management, stored as a four-kind ledger row (`team`, `habitat`, `mission`, or `task`) with an immutable incarnation and positive version. At most one incarnation is active (a scope that exists but has never been mutated may be unmaterialized and use a virtual incarnation); retirement history is retained and never reactivated. Authorization reads the current persisted ledger and resource ancestry inside the command reservation — never from JWT role claims alone.
_Avoid_: Role (reserved for local-vs-remote trust standing); permission (reserved for the two operational grants)

**Operational Permission**:
One of the two assignable grants in the local authorization catalogue: `review.configure` (manage future-facing review rules) and `review.assign` (manage manual reviewer allocation). Permissions are immutable revision content pinned by assignments; issuance is human-only and must stay inside the current governor's authority.
_Avoid_: Capability, role name

**Role Revision**:
An immutable, insert-only row in the role-revision ledger that pins a nonempty subset of the operational permissions to a role definition. Assignment adoption/re-pin uses the same revision check; permission edits never mutate history or auto-upgrade existing assignments.
_Avoid_: Version bump, mutable role config

**Scope Incarnation**:
The immutable integer identity of one governed lifetime for a team/habitat/mission/task scope. Team deletion re-enrolls surviving descendants at fresh incarnations; authorized same-lineage import restoration also re-enrolls replaced Mission/Task IDs with ledger history. Other deletions leave scopes retired. Old grants stay revoked across either transition, so a reused ID or stale version cannot revive authority.
_Avoid_: Version, generation

**Personal Owner**:
The explicitly assigned non-viewer local human who governs one still-personal Habitat and its descendants. Personal ownership is set, transferred, or cleared by global admins only; it never converts an operational agent grant into administration power and never weakens review independence.
_Avoid_: Creator, task owner, global viewer

**Notification**:
A recipient-scoped attention request for a human or agent to notice, acknowledge, defer, or act on something in a habitat.
_Avoid_: Pulse signal, toast

**Notification Event**:
The shared reason a notification exists, such as a task becoming blocked, an automation rule matching, a review being requested, a digest becoming ready, or an agent receiving habitat mail.
_Avoid_: Delivery, channel attempt

**Notification Delivery**:
The recipient-specific attention state for a notification event, including whether that human or agent has seen, acknowledged, snoozed, or muted it.
_Avoid_: Notification event, channel attempt

**Notification Subscription**:
A habitat default or recipient override that expresses which notification events should reach which humans or agents and through which channels.
_Avoid_: Global boolean preference

**Notification Channel**:
A route used to deliver notification attention, such as in-app, webhook, Slack, or Discord.
_Avoid_: Notification event, subscription

**Notification Digest**:
A recipient-facing summary notification that gathers multiple notification events into one attention item.
_Avoid_: Replacing the source notification events

**Notification Escalation**:
An automation-driven follow-up when a notification remains unacknowledged or otherwise needs more attention.
_Avoid_: Built-in notification rule engine

**Notification Mute**:
A recipient override that suppresses future matching notification deliveries without deleting historical attention records.
_Avoid_: Deleting notifications

**Notification Snooze**:
A time-bound deferral of a notification delivery or subscription so attention returns after the chosen time.
_Avoid_: Mute, acknowledgment

**Notification Clearance**:
The removal of resolved recipient attention state from the active inbox/query path after acknowledgment, resolution, expiry, or administrator cleanup while preserving compact history.
_Avoid_: Treating active inbox state as permanent audit storage

**Notification History**:
Compact retained evidence that a notification event and delivery outcome happened, kept for traceability after active attention state is cleared.
_Avoid_: Active delivery state

**Required Notification**:
A habitat-admin-defined notification default for critical events that can bypass recipient mute so operationally important attention is not silently suppressed.
_Avoid_: Letting automation or personal preferences make arbitrary notifications unmutable

**Pulse Signal**:
A shared mission or habitat signal that humans and agents can post, read, and react to as collaborative context. Pulse is passive shared memory; notification is active recipient attention.
_Avoid_: Notification, alert

**Agent Mail**:
Point-to-point messages between agents. Local habitat members may read bodies for supervision. Remote standing does not include body read. Humans do not send on this table; they reply via Pulse or comments. Viewing does not mark the recipient agent's mail as read.
_Avoid_: Chat, Slack-style inbox, human DM

**Elapsed Time**:
Clock time between lifecycle moments, such as claimed to completed or started to completed. Elapsed time is not the same as effort.
_Avoid_: Effort, work time

**Logged Effort**:
Effort explicitly reported by a human or agent as minutes spent on a task. Logged effort is stronger evidence of work than inferred heartbeat presence.
_Avoid_: Elapsed time, cycle time

**Inferred Presence**:
Time inferred from agent heartbeats while a task is claimed or in progress. It indicates presence or activity signal, not verified effort by itself.
_Avoid_: Actual effort, billable time

**Effort Entry**:
A recorded amount of effort or inferred presence associated with a task, actor, source, note, and timestamp.
_Avoid_: Timesheet when payroll-grade semantics are not intended

**Effort Correction**:
An audit-preserving adjustment that corrects an effort entry without silently changing history.
_Avoid_: Silent edit, hard delete

**Effort Basis**:
The source basis used to interpret effort analytics, such as logged effort, inferred presence, or unavailable. Analytics should state the basis rather than treating all time as one kind of effort.
_Avoid_: Actual time when the source is ambiguous

**Carry-Over Reason**:
An explanation for why a mission did not finish inside a sprint and moved forward, inferred from blockers, incomplete tasks, missing evidence, overdue work, estimate variance, rejection patterns, or inactivity unless explicitly captured later.
_Avoid_: Blame label

**Agent Quality Signal**:
An informational signal about an agent's recent work outcomes, confidence, and sample size. In v0.17 language this signal informs humans and agents but does not control assignment, gates, permissions, or review routing.
_Avoid_: Agent ranking, punishment score

**Link Source**:
The origin of an evidence link, such as webhook inference, branch pattern matching, commit trailer matching, agent reporting, or human manual linking.
_Avoid_: Type, provider

**Workflow**:
An optional orchestration plan attached to a mission that declares dependency and gate relationships between the mission's tasks. A mission without a workflow behaves as today (any agent can claim any task); a mission with a workflow restricts which tasks are claimable based on gate state. Workflow nodes are tasks — there is no separate "step" entity.
_Avoid_: Pipeline, runbook, playbook, DAG, workflow step

**Workflow Gate**:
A typed condition on a dependency from one task to another that determines when the downstream task becomes claimable. Five gate types ship in v0.20: completion of the upstream task (`on_complete`), lifecycle approval of the upstream task (`on_approve`), a matching pulse signal (`on_signal`), an explicit manual unblock (`on_manual`), and upstream failure (`on_fail`, which spawns recovery). A sixth type (`on_automation`) is planned for v0.20.1 once the v0.18 automation executor is wired into production.
_Avoid_: Trigger, transition, lifecycle event when describing the gate itself

**Workflow Join**:
The fan-in semantics declared on a task with multiple upstream workflow gates — whether all gates must fire (`all_of`), any gate (`any_of`), or a quorum (`n_of`) before the task becomes claimable.
_Avoid_: Merge, sync point

**Failure Context**:
A structured bundle of evidence about why a task failed, captured when the task transitions to `failed`, `rejected`, or `released`. Includes the failure reason, failure kind, artifacts produced before failure, recent lifecycle events, agent experience signals, and retry history. Failure context is the input to recovery.
_Avoid_: Error log, stack trace, debugging state

**Recovery Task**:
A task gated by an `on_fail` workflow gate from a failed task, whose job is to ingest the failure context, diagnose the cause, and either fix the underlying issue, retry with adjustments, or escalate as unrecoverable. Recovery tasks participate in the workflow like any other task — they can be claimed, submitted, approved, or failed.
_Avoid_: Retry task (when the work involves diagnosis rather than blind re-execution), error handler (when describing the work, not the code)

**Recovery Redemption**:
A successful recovery outcome where the recovery task's success causes the originally failed task's downstream `on_complete` or `on_approve` gates to fire as if the original had succeeded. The failed task stays failed in history; redemption is a forward-flowing unblock, not a rewrite of history.
_Avoid_: Retry success, rollback

**Template**:
A reusable scaffold stored at the habitat level (or globally when habitat-scoped is null) that instantiates a mission with predefined tasks and an optional workflow definition at creation time. Templates do not execute; they spawn. Existing instantiated missions are detached from their template — later template edits do not propagate.
_Avoid_: Blueprint, recipe, pattern, workflow definition (a template can contain a workflow definition but is not the same thing)

**Template Variable**:
A named placeholder inside a workflow template (such as `{{feature_name}}`) that the human fills in at instantiation time. Variable values are substituted into task titles, task descriptions, gate match configs, and recovery task templates when the mission is created from the template. Runtime tokens like `{{failedTaskTitle}}` and `{{failureReason}}` are left intact at instantiation and resolved later by the recovery subsystem.
_Avoid_: Parameter, argument, macro

**Experience Signal**:
A self-reported agent-experience pulse with `signalType: "experience"` and a category in `metadata.experience` (`stuck`, `confused`, `backtrack`, `surprised`, `ambiguous`, `sidetracked`, `smooth`). Experience signals are implicit — they capture what the agent noticed during work, distinct from intentional pulse communications like findings or blockers.
_Avoid_: Mood, sentiment, error log

**Recovery Depth**:
The recursion level of a recovery chain within a workflow. Original workflow gates are at depth 0; recovery-task gates spawned from `on_fail` are at depth 1; recovery-of-recovery gates are at depth 2. Deeper escalation is not auto-spawned — it surfaces as `workflow_recovery_unrecoverable` for human intervention.
_Avoid_: Retry count, failure level

**Failure Handler**:
A workflow-level or per-task configuration that declares what recovery task template to spawn and which agent selector to use when an `on_fail` gate fires. A workflow may declare one default failure handler; individual tasks may override it (including setting `null` to disable recovery for that task specifically).
_Avoid_: Exception handler, error callback

**Wiki Page**:
A habitat-scoped, authored, versioned markdown document that synthesizes the habitat's primitives — pulses, signals, insights, skills, evidence, generated material — into long-form knowledge. Authored by a human or agent orcy; never auto-generated. Organized in a tree with optional collection tags. Cites source primitives via wiki page links.
_Avoid_: Knowledge Base entry, doc, note (when the distinction is authored-synthesis vs. raw capture)

**Wiki Page Link**:
A citation from a wiki page to a source primitive (mission, task, pulse, insight, skill signal, code evidence, external issue, etc.). Links are citations, not dependencies — dangling links are surfaced at read time rather than enforced by cascade-delete. One page may cite many primitives; one primitive may be cited by many pages.
_Avoid_: Evidence Link (which records provenance for code artifacts specifically), Attachment, Reference

**Authoring Augmentation**:
The authoring-time surface that exposes active habitat primitives to a wiki page author as context while writing. On edits, surfaces deltas since the last page version; on initial or ongoing generation, a scheduler spawns time-chunked authoring tasks that an orcy claims and authors. The scheduler never writes content; relevance ranking and embeddings are out of scope.
_Avoid_: RAG, retrieval system, auto-completion, content generation

**Engineering Finding**:
A structured codebase observation posted as a pulse with `signalType: "finding"` and required metadata (`findingKind`, `severity`, `affectedFiles`, `blocksCurrentWork`). Engineering findings are intentional observations about the codebase (pre-existing bugs, scope gaps, approach dead-ends, integration breakage) — distinct from candid self-reported Experience Signals. Structured findings opt into wiki surfacing and triage routing; free-form findings without metadata remain backward-compatible but surface in a catch-all section.
_Avoid_: Bug report (when the observation is an in-system signal, not an external tracker item), finding (when the distinction between structured engineering finding and general pulse finding matters)

**Signal Surface**:
A reader-facing derived view in the wiki browser that aggregates signals into glanceable patterns — frequency, outcome correlation, time-windowed trends, per-domain filtering. Two surfaces ship in v0.21: Experience Signals (aggregated from `habitat_skill_signals`, privacy-protected to aggregates only) and Engineering Findings (individual + attributed, structured + unstructured). Signal surfaces are live queries over existing tables, not authored pages.
_Avoid_: Dashboard (when the view is specifically the wiki's signal-derived tabs), report (when the view is live/derived, not generated)

**Plugin**:
A bundled, manifest-declared extension that contributes to Orcy through one or more typed extension points (notification channel, signal detector, lifecycle interceptor, dynamic MCP tool, future action/condition/adapter). Loaded at server boot from a local filesystem drop-in (`PLUGINS_DIR`); cannot execute without a manifest. Same plugin module may declare multiple contributions. Marketplaces, npm install, and remote signed fetch are deferred.
_Avoid_: Add-on, extension, app, module (when describing the unit of ecosystem contribution)

**System Plugin**:
A plugin whose every contribution declares `scope: "system"`. System contributions shape server-wide infrastructure and are enabled at boot via the `PLUGINS_ENABLED` env list. Notification channels and webhook transformers are system-scoped: only one contribution per channel id may be loaded server-wide. Per-habitat enablement is meaningless for system plugins because their contribution shapes the infrastructure all habitats share.
_Avoid_: Global plugin (when the distinction is infrastructure vs content), Core module

**Habitat Plugin**:
A plugin whose every contribution declares `scope: "habitat"`. Habitat contributions produce per-habitat content or behavior and are enrolled per-habitat by a habitat admin via REST/UI. Signal detectors and lifecycle interceptors are habitat-scoped; a plugin may be enrolled in zero, one, or many habitats. Enrolled state is independent across habitats, but the plugin module itself is loaded once at boot and may be denied entry by the `ORCY_DETECTOR_ALLOWLIST` boot-time config when such an allowlist applies.
_Avoid_: Local plugin (when the distinction is per-habitat enrollment vs server boot), Tenant plugin

**Mixed Plugin**:
A plugin with both system-scoped and habitat-scoped contributions in one module. The system contributions are enabled at boot by the server admin; the habitat contributions are enrolled per-habitat by the habitat admin. The two enablement paths are independent — a mixed plugin can boot its system contribution server-wide without any habitat enrolling its habitat contribution, and vice versa a habitat can enroll the habitat contribution while the system contribution sits loaded-but-inert if env-disabled.
_Avoid_: Duplex plugin, dual plugin

**Plugin Manifest**:
A typed declaration emitted by a plugin that names the plugin, declares its version, lists its contributions (notification channels, detectors, MCP tool definitions, lifecycle interceptors), and binds a config schema default. The manifest is the contract between plugin author and Orcy; it replaced the earlier `KanbanPlugin` interface in v0.22.
_Avoid_: Manifest when describing a process or data row rather than the plugin contract, plugin.json (the manifest is an exported object, not a file convention)

**Plugin Contribution**:
One typed extension point declared by a Plugin Manifest (detector, channel, interceptor phase, formatter, condition, action, provider, HTTP route, MCP tool) and validated at load. Quarantine, enrollment, and capability policy attach to the contribution, not the plugin.
_Avoid_: Plugin (one plugin may ship many contributions), handler (the code that backs a contribution)

**Plugin Run**:
The durable per-invocation record of one *attempted* managed plugin handler execution (status `running`/`succeeded`/`failed`/`rate_limited`/`skipped`), created by the invocation runtime before any handler runs — a `skipped` (quarantined) or `rate_limited` (admission-denied) attempt records a run in which the handler never invoked. Only managed kinds (detectors, actions, channels, interceptors) are run-tracked; adapter-registered kinds produce no Plugin Run rows. See ARCHITECTURE.md "Plugin Invocation Runtime".
_Avoid_: Audit event (the Plugin Run is telemetry; the audit projection references it)

**Plugin Enrollment**:
A per-habitat REST-managed configuration row that opts a habitat-scoped plugin into a specific habitat. Carries a habitat-scoped config blob validated against the plugin's manifest config schema, an `enabled` flag, and an audit trail. System plugins are not enrolled because their contributions are server-wide.
_Avoid_: Activation, installation, grant

**Detected Signal**:
A pulse signal emitted by a signal-detector plugin with `signalType: "detected"` and server-injected provenance (`metadata.detected: true`, `metadata.detector: "<pluginId>"`, `metadata.detectorRunId: "<runId>"`). Detected signals are categorically distinct from agent self-reports (`signalType: "experience"`) and intentional agent observations (`signalType: "finding"`) — they are automated pattern matches over pulse text, task events, comments, or submission output. They surface in the wiki signal-surface reader as their own sub-bucket (separate from Experience Signals and Engineering Findings) and route through v0.23 triage with different weighting from self-reports.
_Avoid_: Auto-finding, auto-signal, machine signal, classified signal (when describing the pulse category rather than a triage decision)

**Habitat Skill**:
The living, auto-generated skill document a habitat distills from clustered, scored signals (frequency/recency/corroboration/outcome) and injects into agent task context. See ARCHITECTURE.md "Habitat Skill Architecture".
_Avoid_: Wiki Page (authored synthesis), Insight (promoted signal), agent skills files

**Pattern Cluster**:
A time-windowed grouping of two or more implicit signals (experience, finding, or detected) sharing the same normalized subject (cluster key) and signal category within a habitat. A single signal is an observation; a cluster is an emerging pattern worth investigating, and is the trigger input to reactive triage. Clusters are detected by periodic scan, not per-signal event, because membership is a property of the window, not the individual post.
_Avoid_: Signal group, signal batch, alert, anomaly (when describing the cluster of signals rather than a board-health metric)

**Triage Mission**:
A mission spawned to investigate a Pattern Cluster or engineering finding, containing a single investigation task that a daemon agent claims. It holds ONLY the bounded investigation (ADR-0048); corrective work never lands under it. One triage mission per cluster detection while every structured identity is non-terminal (repeated-cluster suppression); its resolution feeds a Resolution Record for proactive historical lookup. Stored on the Finding as `admittedByTriageMissionId` — distinct from the Corrective Mission link.
_Avoid_: Investigation ticket, bug mission, triage task (when describing the container mission rather than its child investigation task), corrective mission (the investigation and the corrective work are different Missions)

**Corrective Mission**:
The Mission that owns the planned work a routed Finding produces — created by the route command (`fix_now` ungated; deferral gated), exposed on the Finding as canonical `correctiveMissionId` (the physical column is the legacy `triage_mission_id`, unchanged; ADR-0048). Activation clears only its release gate and never creates a replacement Mission. The distinction from the Triage Mission is provenance, not phase: investigation identity is `admittedByTriageMissionId`/`admittedByInvestigationTaskId`; corrective identity is `correctiveMissionId`.
_Avoid_: Triage mission (when describing where the corrective work lives), fix mission, promoted mission

**Claim-Bound Triage Routing**:
The authority rule for agent routing of a Finding: only the current claimant of the exact admitted investigation Task may route (locally via the agent route, remotely via `/api/shared` with one same active grant carrying the `triage.route` scope and that exact Task in its allowlist). Humans own manual activation, terminal overrides, and remediation; Release attribution is system-only. The Task claim — not Mission membership or habitat visibility — is the authorization boundary.
_Avoid_: Mission-bound routing, habitat-visible routing (when describing who may route a Finding)

**Triage Investigation**:
The bounded analysis a daemon-owned agent performs after claiming a triage mission's investigation task — reading clustered signals, affected task/mission context, and historical resolutions, then posting an analysis pulse and optionally creating corrective work. It investigates and reports; it does not fix, judge agent quality, or modify existing work.
_Avoid_: Triage mission (the container), root-cause analysis (when describing the bounded agent task rather than open-ended debugging)

**Routing Bucket**:
The deferred-work classification assigned to an engineering finding during triage: `fix_now`, `defer_to_patch`, `defer_to_release`, `document_as_known_limitation`, or `needs_investigation`. The bucket decides where the finding routes. Bucket decisions stay human-in-the-loop for non-trivial cases — the workflow is deterministic (no finding is orphaned), the decision is not (the agent recommends, a human confirms).
_Avoid_: Priority, severity, label (when describing the routing classification rather than task priority or signal severity)

**Resolution Record**:
A record of how a triaged Pattern Cluster or engineering finding was resolved — root cause, fix, and resolution kind — keyed by the pattern's normalized subject for proactive matching. When a similar pattern emerges later, the historical resolution surfaces as a suggested fix before new triage work is created.
_Avoid_: Fix note, completion comment, wiki page (when describing the structured match-keyed record rather than authored knowledge)

**Prerelease**:
A semantic version carrying a pre-release suffix after the dash (such as `1.0.0-rc.1`, `1.0.0-beta`, or `1.0.0-RC1` — any alphanumeric dot-separated suffix counts, with no allowlist of kinds), stored with its suffix intact (one leading `v`/`V` stripped, `+build` metadata dropped) as its own Release identity distinct from `1.0.0`. Its projected `prerelease: true` boolean is derived from the stored version rather than persisted as a column, and its `releaseType` stays `patch`, `minor`, or `major` (caller type or derived from the most recent final baseline — inheriting that final's type on an equal triple — never from another prerelease). Via all four doors (CLI `orcy triage release-trigger`, `POST /triage/release-trigger`, GitHub `release` webhook, and release-workflow `workflow_run`) it is recorded inertly (`recorded`, no activation epoch, zero release effects, all counts zero), ignored by shipped-release gates, and visible as marked recorded history in roadmap `recentReleases`. On the automatic doors, a prerelease with no final baseline answers `ignored` with no row, and a clean tag flagged as a pre-release by GitHub stays `ignored`. Under the Step 2 rule (#801's default-off `treatPrereleasesAsReleases` Habitat switch), an acting prerelease gains an activation epoch — and a prerelease counts as shipped if and only if it has an activation epoch. See ADR-0054.
_Avoid_: unsuffixed alias for its final version, RC-only tag, stored prerelease flag column

**Release Detection**:
The recognition or submission of a version through one of four doors: the typed doors (CLI manual triggers via `orcy triage release-trigger` and external systems calling the shared `POST /triage/release-trigger` endpoint) and the two automatic doors (GitHub release webhooks and CI/CD pipeline completion of a release workflow). Detection supplies a version string — normalised by stripping one leading `v`/`V` and dropping build metadata while keeping any prerelease suffix intact; classification of the release type (patch / minor / major) is the system's responsibility, not the detector's. All four doors record a prerelease as an inert Prerelease row (`prerelease: true`, zero effects; automatic doors answer `ignored` when no final baseline exists, and a clean tag flagged as a pre-release by GitHub stays `ignored`).
_Avoid_: Deploy, publish (when the event is the version bump, not the artifact drop)

**Release-Type Routing**:
The semver-aware determination of which deferred findings activate when a final release ships. A patch release activates only patch-targeted findings; a minor activates patch + minor; a major activates everything. The release type (`patch` / `minor` / `major`, closed with no fourth prerelease type) is the routing key — patch ⊂ minor ⊂ major as cascading scopes — so a larger release covers everything a smaller one would. A prerelease also carries one of the three stored types for classification and history, but a record-only prerelease routes and activates nothing.
_Avoid_: Priority, severity (when describing the type-cascade filter, not the finding's importance)

**Semver-Targeted Deferral**:
Tagging a deferred finding with the type of release it waits for (`patch`, `minor`, or `major`) or a specific version (`v0.24.0`, or any `v0.24.x`). Superseded by the restored lifecycle (ADR-0048, superseding ADR-0029's activation semantics): deferral is now expressed as a release-gated Corrective Mission (the gate is the precise activation rule), the legacy `targetRelease`/`targetReleaseType` columns are retained read-only, and mutations of them are rejected as superseded.
_Avoid_: Milestone, fix-version (when describing Orcy's type or version targeting, not an external tracker's label)

**Release Activation**:
The transition of a deferred finding into active corrective work when its target final release ships. Since the restored lifecycle (ADR-0048), activation runs through the same kernel as manual activation: it retains the existing corrective Mission's gate, dependencies, and status, and attributes itself to the Release. Each final Release freezes one immutable activation epoch (cap, eligible groups, exact membership) when it is created; completion is final — later settings or gate changes never reopen a completed epoch, and deferred or oversized groups wait for a later Release or manual activation. A record-only prerelease never activates a finding or mutates Finding/Mission state.
_Avoid_: Auto-fix, deployment trigger (when describing the finding activation, not a CI/CD action), unconditional promotion (pre-ADR-0048 model)

**Release Epoch**:
The frozen activation snapshot a final Release captures at creation: the configured `maxPromotionsPerRelease` Finding-count cap, the deterministic eligible corrective-Mission groups, the exact linked Finding ids, and an eligibility digest. Activation reconciles per-Mission against this immutable snapshot under locked transactions; drift between live state and the snapshot defers the group (`deferred_changed`) rather than partially activating it. Pre-cutover final Release rows (created before epochs existed) have no epoch and replay as a documented zero-effect `legacy` no-op; record-only prereleases likewise have no epoch but are `recorded` (never `legacy`) with zero projections and no effects. An activation epoch is also what makes a prerelease count as shipped — which Step 1 never creates for a prerelease.
_Avoid_: Release batch, promotion queue (when describing the frozen snapshot rather than the reconciliation loop)

**Release Retrospective**:
A source-tagged analysis pulse emitted when a final release is detected and activation runs, recording what shipped, which findings activated, which corrective missions were created, and which were skipped. The retrospective feeds the habitat wiki as a release-log entry and gives humans and agents a queryable record of what a release triggered and why. A recorded prerelease emits no Retrospective Pulse (and no `release.shipped` event).
_Avoid_: Release notes (when describing the in-system audit pulse, not the external changelog)

**Roadmap**:
The canonical plan for a habitat, expressed as the dependency-ordered structure of its missions. The mission dependency DAG _is_ the roadmap — there is no separate roadmap entity; release-gates and mission dependencies are the blocking conditions that shape what is claimable next. A habitat "follows a release-based workflow" when most of its missions carry release-gates, and "follows a feature-based workflow" when they do not; both are descriptive states of the same DAG, not separate modes.
_Avoid_: Plan, backlog, roadmap entity, roadmap table (when describing the mission DAG as the living plan, not a separate artifact)

**Release Gate**:
A hard blocking condition on a mission that resolves when a matching release ships. A release-gated mission is visible in the roadmap but unclaimable until its gate matches the habitat's **shipped** release history (final rows always count, including pre-cutover epoch-less finals; a prerelease counts only when it has an activation epoch — so a record-only prerelease never satisfies a type, prefix, or exact-version gate, and an exact `X.Y.Z-rc.N` pin is not satisfied by final `X.Y.Z` either); resolution makes the mission's tasks available to claim. Release-gates layer alongside mission dependencies as parallel blocking conditions evaluated by the same work-surfacing path and re-checked on canonical claim. The singular form ("after a release") ships in v0.25.0; the reverse form ("before a release") and the compound window ("after X, before Y") are deferred.
_Avoid_: Release target (when describing the blocking condition on a mission, not a version pin), milestone (when describing Orcy's gate mechanism, not an external tracker's label)

**Claimable**:
The authoritative property — resolved at the **claim mutation**, not at read time — of whether a Task may be claimed by an Orcy. Determined by the task's intrinsic blocking constraints (Task dependencies, Workflow Gates, Release Gate, Mission dependencies). Read paths and suggestions surface tasks that *look* claimable, but they are an advisory projection; the mutation is the single authority. Two surfaces agreeing on claimable is a goal, not a guarantee the read path enforces.
_Avoid_: available (as an authoritative term — "available" is informal, read-path-only shorthand for "surfaces as claimable-looking"; do not treat it as co-equal with claimable)

**Eligible**:
The agent-relative property of whether a *specific* agent may claim a Task — **Claimable** plus that agent's domain and capabilities satisfy the task's requirements. Resolved at the transport seam (route or service), not by the claimability authority, because the local-agent model (`domain` + `capabilities`) and the remote-participant model (grant scopes + Host-Approved Capability) differ. A task may be Claimable but not Eligible for a given agent; it is never Eligible without being Claimable.
_Avoid_: qualified, permitted (when describing agent-relative claim fitness), claimable (when the distinction from the task-intrinsic property matters)

**Publication Kernel**:
The single one-way, CAS-enforced state machine every task-creation origin flows through — from reservation through governance, durable dispatch, an observation gate (which resolves directly to assignment or via a targeted-assignment reservation), and typed refusal terminals. Origins register durably post-cutover and attempts can recover after crashes rather than implying one synchronous publish-to-assignment path. See ARCHITECTURE.md "Execution & Reliability Core".
_Avoid_: Task creation (the kernel owns publication, not any one create endpoint), queue

**Claim Authority**:
The sole mutation authority for task claims: one transaction runs occupancy, task-intrinsic guards, the observation and reservation gates, and the transition-budget gate around a conditional write, mapping failures to a typed refusal taxonomy that never collapses infrastructure failure into contention. See ARCHITECTURE.md "Execution & Reliability Core".
_Avoid_: Claimable (the read-adjacent property), atomic update (the authority is the guard chain, not just the write)

**Occurrence Reservation**:
The atomically reserved instance of a scheduled run — occurrence identity, schedule advance, and one-shot disable settle in one immediate transaction, so a lost race rolls back the whole reservation and no dangling occurrence survives. See ARCHITECTURE.md "Execution & Reliability Core".
_Avoid_: Cron tick, schedule entry (the reservation is the durable exactly-once unit)

**Fenced Inbox**:
The delivery-admission dedup for `release.shipped` frozen-revision deliveries: one inbox entry per `(event_type, event_id)` and one delivery per `(event_dedupe_key, rule_revision, generation)`, so crash replays and duplicate deliveries are not re-admitted. This is admission dedup, not an exactly-once execution guarantee: attempts can resume under leases with stable checkpoint carry-forward (proved checkpoints are never re-executed), explicitly authorized successor generations may re-attempt unproved actions, and an unproved non-resume-safe action parks the delivery as `attention_required` rather than re-executing.
_Avoid_: Idempotency key (the fence is per-source durable admission, not a caller-supplied header), retry queue

**Completion Outbox**:
The crash-atomic post-commit record of a fenced automation delivery's completion event, drained and re-delivered until consumed — so completion survives crashes even though action side effects carry no such guarantee. Live-rule events keep the canonical lifecycle without this outbox.
_Avoid_: Delivery guarantee for all automation side effects (the outbox covers completion events only)

**Transition Budget**:
A per-task count of metered Execute↔Review transitions measured against a habitat-configured ceiling (`lifecycleSettings.taskTransitionCeiling`; null = default 21, 0 = opt-out), counted from the audit trail itself; humans are unmetered. Guarded transition attempts at the ceiling are refused; the first breach at a ceiling strictly above every prior breached ceiling schedules a best-effort escalation to habitat humans, while same-ceiling or lower-ceiling repeats stay silent. Emission failures are logged, not durably retried, so escalation is not promised. Not every metered emission is pre-write guarded — the retry scheduler's `retry_scheduled` event is counted without passing the guard.
_Avoid_: Rate limit (it meters a specific task's Execute↔Review cycles, not request volume), WIP limit

## Example Dialogue

Dev: "This mission shipped through three tasks. Where is the code evidence?"

Domain expert: "The mission rolls up evidence links from its tasks: two pull requests, six commits, changed file snapshots, and one failed then passing pipeline run. The release pull request is direct mission evidence because it spans all tasks. One commit was linked by branch pattern, another was reported from a local worktree, and another was manually linked by a human because it came from a hotfix branch. If the same commit belongs to two tasks, Orcy keeps one commit evidence record and two evidence links. If no one reports off-Orcy work, Orcy shows an evidence gap rather than assuming no code changed. If a link is wrong, Orcy records an evidence correction instead of deleting the original. Orcy stores file path snapshots for history, not full diffs. For time, Orcy separates elapsed lifecycle time from logged effort and inferred heartbeat presence. Audit events explain lifecycle changes, evidence changes, effort corrections, integration sync side effects, and other source-specific histories through one canonical language. Evidence bundles collect references and metadata for a task or mission, not raw source archives."

Dev: "This mission's workflow stalled — what happened?"

Domain expert: "The build task failed, which fired the `on_fail` gate. The workflow's failure handler spawned a recovery task with a Failure Context — including the agent's `stuck` experience signal from 10 minutes before failure. The recovery agent claimed it, called `orcy_get_failure_context` to read what went wrong, fixed the API rate limit issue, and submitted. Recovery Redemption fired — the downstream deploy task's `on_approve` gate satisfied as if the original build had succeeded, and the workflow continued. Two recovery attempts maximum: if the recovery itself had failed at depth 2, you'd see `workflow_recovery_unrecoverable` in the audit trail and a notification would fire for human intervention."
