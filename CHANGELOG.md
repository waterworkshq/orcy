# Changelog

> Older releases: see [git tags](https://github.com/waterworkshq/orcy/tags) and [GitHub Releases](https://github.com/waterworkshq/orcy/releases).

## 0.50.2 — 2026-12-04

### Bug Fixes

#### show read-only task dependencies in the detail modal ([`59752e8`](https://github.com/waterworkshq/orcy/commit/59752e8c20031b22a6d450ba11290f72ef88b050))

#### refresh visible task dependencies ([`de37a0f`](https://github.com/waterworkshq/orcy/commit/de37a0f2085ec8f6694c80fd2891a0605af7544e))

#### render served Habitat bottleneck wrapper ([`bf92f92`](https://github.com/waterworkshq/orcy/commit/bf92f924e80546d4bf45362d692fba77c4ff9499))

- The scoped Dashboard expected findings from GET /habitats/:id/bottlenecks while the route has always served bottlenecks. The mismatch crashed FlowAnalyticsPanel as soon as scoped data arrived.

- Align the UI response and item types with the served wrapper, render the bottleneck array, and correct the API.md reference. Pin the authenticated real-Fastify/SQL.js populated and empty responses to a shared fixture that the mounted Dashboard test consumes, and assert MCP keeps the nonempty array observable.

#### preserve unresolved Task publication drafts ([`2643387`](https://github.com/waterworkshq/orcy/commit/26433876fff68be5801e2e83d32b66d8215320c9))

#### preserve pending Task drafts across deliberate dismissal ([`5718f08`](https://github.com/waterworkshq/orcy/commit/5718f08a77e0afb6d8baf60e14cd563d350885b4))

#### preserve task rejection receipts when name lookup fails ([`9dde6f7`](https://github.com/waterworkshq/orcy/commit/9dde6f70844247b5b834bfb61c8ddacaed44a6e7))

#### require operands for binary automation field comparisons ([`841d778`](https://github.com/waterworkshq/orcy/commit/841d778073dbb1405c489e6c4c9b0e6013aeaa08))

- Require an explicit non-undefined comparison operand for binary field condition operators in the shared bounded schema while preserving null, zero, false, and unary existence checks, and validate the effective condition in human rule simulation so malformed persisted conditions report invalidity instead of evaluating.

#### create the executable for launchd service setup ([`40421df`](https://github.com/waterworkshq/orcy/commit/40421df5d688fe12052b6ce4ebb91bf35a6800dc))

#### stage the launchd wrapper privately ([`dc89a51`](https://github.com/waterworkshq/orcy/commit/dc89a51ef98f322aa643f17ffb2fdbfbd60294c5))

- Create the executable through an exclusive descriptor in a private staging directory and document service setup and refusal behavior.

#### sync the launchd wrapper directory before bootstrap ([`461bad9`](https://github.com/waterworkshq/orcy/commit/461bad94f243ee7e00c8676ee57371fb9cce3e5e))

#### keep the wiki cadence pair intact when a replacement is rejected ([`bbd9a2c`](https://github.com/waterworkshq/orcy/commit/bbd9a2c3f5ccf0548a16d8b16265ed92a8128f31))

- A cadence replacement deleted the habitat's active scheduled Task before it validated the proposed schedule, so a rejected replacement — missing intervalMinutes, an invalid cron expression, an unknown timezone — left wiki_settings enabled and pointing at a schedule row that no longer existed.

- Validate the replacement before any write, reusing the generic scheduled-task policy unchanged (so an invalid cron expression or timezone now answers 400 instead of falling through as a 500). Then resolve the live settings/schedule pair under one immediate write lock and swap both inside that transaction: the prior id is re-read under the lock, so a concurrent replacement that committed in between is the pair this swap retires rather than a stale id. A storage failure rolls the swap back, and a vanished write target is refused instead of being reported as a success. Valid replacement and intentional disable behave as before.

- Adds tx-aware createScheduledTaskWithClient / deleteScheduledTaskWithClient, getHabitatByIdWithClient and updateHabitatWithClient; the existing accessors become delegating wrappers with unchanged behavior.

#### select audit events by instant for equivalent UTC offsets ([`f72669a`](https://github.com/waterworkshq/orcy/commit/f72669aacc53d3de16e8ce218727c8af3e1d6185))

- Audit `since` and `until` were compared with each stored timestamp as text, so an explicit UTC offset selected a different event set than the UTC form of the same instant, and the completeness summary described that set as complete. Caller-supplied bounds written as explicit ISO instants now select stored timestamps by the instant they denote, with a stored timestamp that has no zone read as UTC, on the events, export and summary routes. Date-only, offsetless and malformed bounds keep text order, and archival and evidence bundles are unchanged.

#### keep audit time-bound fractions linear and scheduled exports on text order ([`4074f18`](https://github.com/waterworkshq/orcy/commit/4074f1855f962157d99daa4346e41c00a21c80c1))

- Stripping a fraction's trailing zeros with a regex retried from every digit of a long zero run, so a caller-supplied audit `since` or `until` with a long fractional part could hold the event loop for seconds. The digits are now scanned once from the end and compared as they are, and the bound's UTC text is built once per query. Reading bounds as instants is also now an explicit choice of the served events, export and summary routes: scheduled exports keep text order for their rolling window, as do archival and evidence bundles. Summary day labels and the archival cutoff are unchanged, and the docs say an empty bound is ignored.

#### refresh Mission Task comment panels live and drop the first-Task composer ([`08dad60`](https://github.com/waterworkshq/orcy/commit/08dad604879b8bc54a02662044f341890c77bbde))

- The Mission Code Review and Agent Reasoning Trace panels read Task comments under a key the live comment events never invalidated, so a comment added or deleted elsewhere stayed on screen until a reload. Both comment events now refresh every cached comment list of the affected Task and no other. A list still on its first read is cancelled first, because an invalidation would only join that read and a page fetched before the comment could land as current.

- The Tasks tab composer is removed: it always posted to the Mission's first Task through an agent-only route, so a signed-in human could never send from it. The tab now points to Communication, where Mission comments can be posted.

#### qualify the comment panel refresh note and tighten the event-actions guard ([`f7384bf`](https://github.com/waterworkshq/orcy/commit/f7384bf93d62e9132a78066a0567f32a72c97545))

- The Human Guide said the Mission Task comment panels refresh when a comment is added or deleted while the Mission is open. An open page alone does not guarantee that, so the note now says the refresh follows the live event delivered to the browser. The API reference names the mention notification beside the create and delete ones, and the Tasks tab notice uses a defined top border. The event-actions guard matched only undotted action names, so a reintroduced dotted row such as habitat.created passed unseen; it now compares every action row with the persisted set.

#### separate sprint card expansion from action buttons ([`627e489`](https://github.com/waterworkshq/orcy/commit/627e489f7680be2be8a53e333c095f104609ef4d))

- Render SprintCard expansion as a sibling disclosure button beside its lifecycle action buttons instead of nesting Start, Complete, and Cancel controls inside the toggle button. Expose aria-expanded and aria-controls on the expansion button, give the Cancel icon button an explicit accessible label, and add mounted and browser keyboard-navigation regression tests.

#### name sprint lifecycle actions after their sprint ([`445599b`](https://github.com/waterworkshq/orcy/commit/445599bf0230bb78024f5cb417c372aef1470bfd))

- Give the Start and Complete buttons a sprint-specific accessible name through the same label rule the Cancel button already uses, so repeated actions across Sprint cards can be told apart by screen readers.

#### preserve notification settings drafts and save outcomes ([`2d5b54f`](https://github.com/waterworkshq/orcy/commit/2d5b54f56892a6ece0396147529a32351275cbe4))

#### surface pending notification scope edits ([`faf1622`](https://github.com/waterworkshq/orcy/commit/faf1622541beb2419cdc47a3d4b002c99ca44e93))

#### reload notification settings after cache eviction ([`6912c4a`](https://github.com/waterworkshq/orcy/commit/6912c4accdea3dafd69e05be21b4a63492d13304))

#### reconcile overlapping notification writes ([`bed5f99`](https://github.com/waterworkshq/orcy/commit/bed5f999ae979dca07d57bd2b2b16fc61072eebf))

#### preserve notification refresh across saves ([`7867907`](https://github.com/waterworkshq/orcy/commit/7867907f9295214f7053d0359475536bf9c1df14))

#### distinguish notification refresh errors ([`15cd6dc`](https://github.com/waterworkshq/orcy/commit/15cd6dce042f3ab420df1811b9dbe1b0913684a7))

#### attach required Task checklists inside the start transaction ([`e89ffe1`](https://github.com/waterworkshq/orcy/commit/e89ffe10bf844db18a41e2008c3b8d9c11e5d900))

- A required checklist snapshot is now written with all of its items or not at all, and a local Task start attaches every required snapshot in the start's own transaction. A failed attachment refuses the start and leaves the Task on its status and execution token, so a retry attaches exactly one complete snapshot per required template.

- The quality report, validation and approval status answer blocked while a claimed or rejected Task assigned to a local agent has no snapshot for a required template, and the report reads the Task status before its snapshots, so a start that commits in between is never read as started with no checklist.

#### report actual Learning Loop Ensure outcome ([`efbdd7e`](https://github.com/waterworkshq/orcy/commit/efbdd7e9ee325f215cfd5a925fff8ca9b00329b4))

#### guard partial source entries and consolidate mounted Ensure transport fixture ([`1add507`](https://github.com/waterworkshq/orcy/commit/1add5072a6b20f0cff6bd36b7bd5d86106e4bcd1))

#### align Ensure deduplication, invalid policy, and rejected-candidate feedback ([`ff2ff38`](https://github.com/waterworkshq/orcy/commit/ff2ff386767a291698351bfadcb2fb653a905b0f))

#### prioritize skipped attempt status over stale pending/running workItem ([`1c056e9`](https://github.com/waterworkshq/orcy/commit/1c056e9067bf49df8c492df807548d5d7a203a0e))

#### publish audit archives atomically (#547) ([`e9387c2`](https://github.com/waterworkshq/orcy/commit/e9387c2fb6ee642d71343b0f84030580f8aca8df))

- fix: publish audit archives atomically

- fix: preserve audit archive permissions on replacement

- fix: refuse symlinks when opening audit archives

- docs: document audit archive staging space

#### interpret stored deadline and Sprint dates consistently (#548) ([`d6acd94`](https://github.com/waterworkshq/orcy/commit/d6acd943e05a8164d7634a78e736fe1994e6edd1))

- refactor: share the stored Sprint date parser

- fix: interpret stored deadline and Sprint dates consistently

- fix: preserve UTC for legacy Sprint date variants

- fix: align task suggestion SLA reasons with scoring

- fix: keep numeric offsets on named Sprint time zones

- test: preserve Sprint analytics for interior offsets

- fix: validate Sprint legacy dates before normalization

- test: exercise persisted deadlines in a non-UTC timezone

#### complete expired Sprints by their stored end instant (#549) ([`acfb8ba`](https://github.com/waterworkshq/orcy/commit/acfb8ba5e98aa94f8349cbd5222a94b341218b33))

- fix: complete expired Sprints by their stored end instant

- fix: scan Sprint expiry without loading active Sprint details

- test: verify Sprint expiry at explicit offset cutoffs

- test: cover malformed and admitted comments at Sprint expiry

#### honor cancellation of API autostart prompt (#551) ([`3894293`](https://github.com/waterworkshq/orcy/commit/389429304b2975f11a0d4709608ed856e6017fdf))

- fix(installer): honor cancellation of API autostart prompt

- test(installer): surface console.error immediately in autostart test

#### preserve all Task comments in portable Habitat exports (#552) ([`2b3d9ec`](https://github.com/waterworkshq/orcy/commit/2b3d9ec612a0f4a77b4c9680f552dbe781f77ad4))

#### reconcile Mission board and live progress after batch claims (#553) ([`656412e`](https://github.com/waterworkshq/orcy/commit/656412e1afedd7a2b35db08c3a239a841f1e9551))

- fix(api): reconcile Mission board and live progress after batch claims

- Run ordinary Mission column advancement, claimant-attributed status/move history, and once-per-Mission progress SSE refresh post-commit for successful batch task assignments while leaving failed and no-op claims isolated.

- fix(api): preserve batch audit actor and clarify transition JSDoc

- Keep the initiating batch caller as the audit provenance actor while recording triggering claimant identity in Mission transition metadata, and document that the status transition argument is optional.

- docs(api): describe Mission effects of batch assignment

#### add retries for remaining Wiki read failures (#555) ([`b83f2ac`](https://github.com/waterworkshq/orcy/commit/b83f2ac177a6e8df5e13d1f5ba3122dd3ec035bf))

- fix(ui): add retries for remaining Wiki read failures

- fix(ui): show current Wiki parent and paused page reads

#### distinguish integration writes with warnings from skipped issues (#554) ([`ebe0f13`](https://github.com/waterworkshq/orcy/commit/ebe0f13d4e5d81681f472839bb483f47b12ebd60))

- fix(api): count warned integration writes as updated and skip unchanged replays

- fix(api): preserve ordinary integration replay behavior

- docs: clarify integration warning receipts

- test: clarify integration replay preservation

#### retire habitat settings write (#559) ([`9cfcc40`](https://github.com/waterworkshq/orcy/commit/9cfcc40c942eb2a92ea0c7885e8e6d633ab5fa36))

#### clarify audit bundle snapshot option (#560) ([`bedb98c`](https://github.com/waterworkshq/orcy/commit/bedb98c262233aed9c1f93af1ea6bf270ccf62dd))

#### report per-Habitat failures from scheduled notification clearance (#561) ([`163bdfe`](https://github.com/waterworkshq/orcy/commit/163bdfe1928741351fa3d661249acd4a7afdf15c))

- The scheduled clearance sweep keeps a Habitat's failures inside its own result, so they never reached the timer's error log: a run that failed and cleared nothing logged nothing, and a run where another Habitat cleared a delivery logged only its completion line. The timer now logs one error line per failed Habitat with its ID, the deliveries it did clear, and its error strings, followed by a completion line that carries the failed Habitat count. A failed Habitat's own transitions stay counted, a healthy run keeps its existing line, and a failure that aborts the whole sweep keeps its own error.

#### safely address stored Task IDs in evidence (#564) ([`dc2f8be`](https://github.com/waterworkshq/orcy/commit/dc2f8bec07491e13b6e4751ffc600cee91270e02))

- fix: safely address stored task IDs in evidence

- fix: keep mission child evidence read only

- fix: clarify mission evidence empty state

- docs: clarify task evidence path encoding

- test: cover encoded task paths and mission reselection

#### apply retention to newly acknowledged notifications (#569) ([`67431eb`](https://github.com/waterworkshq/orcy/commit/67431ebe24e5b7af89b0de7ac1b0d3a33fe66473))

- fix(api): retain acknowledged notifications for configured interval

- test(api): exercise clearance anchors through acknowledgement

- fix(api): fence scheduled clearance against renewed acknowledgement

#### stop advertising paging for the wiki list action (#570) ([`9ff2bc8`](https://github.com/waterworkshq/orcy/commit/9ff2bc84df8e24bb812389bb88f3c1d636b74313))

- fix(mcp): stop advertising paging for the wiki list action

- The orcy_wiki descriptor described limit/offset as applying to both search and list_pages, but only search forwards paging to the client; the list route returns every matching page. Describe the parameters as search-only with their served bounds, and state in the Wiki skill guide that list_pages is not paged.

- The installed usage skill now shows search with an explicit limit and offset while leaving the list example unpaged. New guards pin the descriptor and guide wording and prove through the served dispatcher that list_pages ignores paging while search forwards it.

- fix(mcp): document integer wiki search paging bounds

- Describe limit as an integer 1-100 default 20 and offset as an integer >= 0 default 0 in the orcy_wiki descriptor and the Wiki skill guide, matching the served searchQuerySchema integer checks.

- Scope the guide guards to the individual action bullet, bounded at the next action bullet, so the list_pages cross-reference cannot satisfy the search-paging assertion. Add a negative control in which the search bullet loses paging while list still mentions limit/offset.

- Identify parentId and status as list_pages filters, and state that a parent page ID filters the list while omission or null leaves it unfiltered (no root-only null mode). Runtime behavior is unchanged.

#### normalize Mission dependency aliases in new Habitat imports (#558) ([`55a2776`](https://github.com/waterworkshq/orcy/commit/55a2776f6f3aa317846fcbe22607daf9d4ef5df7))

- fix(api): normalize Mission dependency aliases in new Habitat imports

- fix(api): preserve imported self-block behavior

- docs(api): clarify Mission alias handling during replacement

- fix(api): reject cycles introduced by imported Mission blocks

- fix(api): identify the Mission edge in import cycle errors

- fix(api): clarify imported Mission cycle diagnostics

- docs(api): describe Mission source ID preview normalization

#### report the effective standalone polling cap (#573) ([`43606ec`](https://github.com/waterworkshq/orcy/commit/43606ec0c935d6020e9f8e2fae4e1818494acb8d))

- fix(daemon): report the effective standalone polling cap

- Read the persisted server quota with the startup recovery request and show it alongside the local polling limit. Keep claim admission and recovery behavior intact, including startup against older servers.

- fix(daemon): keep quota reporting outside session recovery

- Return the quota alongside the session snapshot so reporting cannot interrupt orphan cleanup. Exercise recovery with and without quota metadata through the built CLI and explain unknown capacity in the install guide.

- fix(daemon): report zero and legacy numeric quotas accurately

- Keep stored numeric quotas visible and report their whole-session admission limit. Explain unparsable local settings while preserving flag acceptance and startup recovery.

- fix(daemon): tolerate a malformed startup session list

- Keep a valid registered quota when the session list is missing or is not an array. Start without recovery entries in that case, matching the existing best-effort behavior for failed reads.

- fix(daemon): skip malformed recovery session entries

- Validate each session record before recovery uses it. A malformed entry no longer blocks startup or prevents a valid orphaned session in the same response from being released.

#### show Dashboard predictive analytics loading and retry (#574) ([`2db7108`](https://github.com/waterworkshq/orcy/commit/2db7108aff007f8f3c3038e709908c08711a5176))

- fix(ui): make Dashboard predictive analytics retryable

- Show loading and failed reads in the Habitat-scoped section while main stats stay available. Retry missing predictions or burndown without reloading successful requests.

- fix(ui): surface failed predictive refreshes with cached data

#### expose subtask completion in task discovery (#447) (#572) ([`fd26e04`](https://github.com/waterworkshq/orcy/commit/fd26e0471ca684511fa17e9e07c926ea8df04add))

- fix(mcp): expose subtask completion in task discovery (#447)

- The served orcy_habitat_task descriptor omitted the documented optional subtaskCompleted boolean, so clients relying on tools/list could not learn the completion input both skill copies teach. Add the field to the shared registry and describe subtaskId for update as well as delete.

- Cover real MCP stdio tools/list, guide/descriptor agreement, and synthetic no-write dispatch: true and false both forward as `completed`, omission preserves the existing no-op update, and other task-update and standalone subtask operations are unchanged.

- fix(mcp): document subtaskCompleted requires subtaskId (#447)

- The dispatch only enters the subtask branch when subtaskId is present, so a lone subtaskCompleted is ignored. Say so in the descriptor and lock the wording in the discovery and firewall guards.

- fix(mcp): harden subtask doc guard and clarify subtaskId (#447)

- The discovery guard now extracts brace-balanced calls and top-level keys, so multiline examples and colons inside quoted or nested values no longer false-fail. SubtaskId is described as the completion-update/deletion identifier, matching the existing handler contract: task-level title routing and lone completion input are unchanged.

#### persist Habitat prioritization rules (#575) ([`a2d77d3`](https://github.com/waterworkshq/orcy/commit/a2d77d3f21292ab6591722c3df4e0d2cd140504f))

- fix(ui): persist Habitat prioritization rules

- docs: show the built-in prioritization response

- fix(ui): clear stale prioritization validation after save

- fix(ui): load prioritization defaults before first save

- fix(ui): block prioritization saves until rules are available

- fix(ui): preserve prioritization drafts across equivalent reads

#### forward approved Automation producer events (#576) ([`0e15685`](https://github.com/waterworkshq/orcy/commit/0e1568555f0f3314cb4f5978fc8d3fef6fb3353a))

- Forward approved Automation producer events

- Cover Automation approval route in API baselines

- Check Pulse reply ancestry in one SQLite query

- Regenerate API index for Automation event approval

#### schedule notification digests on the local calendar (#571) ([`eb98358`](https://github.com/waterworkshq/orcy/commit/eb98358946a70b6605a32163bc58eda3c1d6498a))

- fix(api): schedule notification digests on the local calendar

- docs(api): clarify notification digest schedule guarantees

- fix(api): bound calendar digest retries and scan work

- fix(api): retry failed calendar digest discovery

#### deduplicate Task template replay across Mission aliases (#585) ([`9e3fee4`](https://github.com/waterworkshq/orcy/commit/9e3fee4482ffca12d17c1bd264a2c5436596b2c8))

- fix(api): scope keyed Task template replay to the resolved Mission

- docs(api): clarify template retry keys and error responses

- docs(api): scope legacy alias replay to explicit keys

#### return an empty effort report for a Mission without Tasks (#565) ([`d68ba9b`](https://github.com/waterworkshq/orcy/commit/d68ba9b56645731db166e5268a4b77875ad3a538))

- fix(api): return an empty effort report for a Mission without Tasks

- An existing Mission with no Tasks answered the served effort-report route with HTTP 200 and a JSON `null` body, because the aggregation service treated an empty Task list as a missing Mission. The published contract describes a report object and reserves 404 for a missing Mission.

- Mission existence is now the service's only null condition (mirroring getTaskEffortReport): an existing Mission always yields a report, and one without Tasks yields the documented empty aggregate — Mission target, null planned estimate, zero totals, and empty tasks/byActor/warnings arrays. The route delegates existence to the service and keeps the same 404.

- Nonempty aggregates, planned-estimate semantics, Task report completeness, and the local_actor admission policy are unchanged.

- Adds an assembled-HTTP wire matrix over both served prefixes (/api/v1 and the deprecated /api) covering empty (human and agent), nonempty, missing, and credential-refusal controls, and checks the body against the shared MissionEffortReport type and the documented field set.

- fix(api): resolve the canonical Mission id in the effort report

- A Mission stored under a legacy `mission-<uuid>` id is reachable through its bare UUID, but getTasksByMissionId only expands the `miss-` alias. Consuming the request id therefore missed that Mission's Tasks and served an empty report under an aliased target id. Use the resolved row's id for both the task query and the report target.

- Pins the alias path with a service test; bare-UUID Missions are unchanged.

- fix(api): keep legacy Mission Tasks from either id spelling in effort reports

- Resolving the canonical `mission-<uuid>` row is required for the report target, but reading Tasks only under that id could drop rows stored under the bare UUID. Gather Tasks from both the requested and resolved spellings, de-duplicated by Task id, and keep the canonical target.

- Adds a regression case with a `mission-`-prefixed Mission row and a bare-stored Task (seeded with FK off to model pre-enforcement history, then restored and asserted ON).

- style(api): keep the Mission report helper above the report JSDoc

- Move getMissionTasksForReport above getMissionEffortReport's doc block so each JSDoc documents its own declaration. No behaviour change.

- fix(api): aggregate Mission effort by the resolved Mission id only

- The prior union queried Tasks under both the requested and the resolved id. That made the report request-dependent for the two spellings the Mission resolver admits, and it could absorb Tasks owned by a distinct persisted Mission through getTasksByMissionId's `miss-` alias expansion.

- Tasks are FK-bound to exactly one existing Mission id, so aggregate under the resolved row only. Every admitted spelling of one Mission now returns the same report, and distinct Missions stay separate.

#### keep Agents drawer open on nested dialog Escape (#583) ([`d3aa775`](https://github.com/waterworkshq/orcy/commit/d3aa7758203e0c123bd91831f124ddcb57ec8e8e))

- fix(ui): keep Agents drawer open when Escape closes a nested dialog (#380)

- fix(ui): handle initial nested overlay order and panel Shift+Tab (#380)

- fix(ui): clean up modal overlay listeners synchronously in layout effect (#380)

- fix(ui): run focus restore in passive cleanup and skip covered background overlays (#380)

#### show field-specific errors for enabled anomaly detection settings (#374) (#584) ([`6bc78e6`](https://github.com/waterworkshq/orcy/commit/6bc78e6f6dcdac69b01c9cd59c8ecd2b2d415597))

- fix(ui): show field-specific errors for enabled anomaly detection settings (#374)

- fix(ui): address review feedback on NumberField aria and bounds helper

- fix(ui): clear stale transport error and revalidate edited anomaly fields

- fix(ui): keep transport error readable during edits and apply fallback id to label

### Documentation

#### record the v0.50.1 release ([`4052134`](https://github.com/waterworkshq/orcy/commit/40521345ff14bcfe3469abd67bc60e89718660ee))

#### document automation field operand and simulate contracts ([`614e2ed`](https://github.com/waterworkshq/orcy/commit/614e2ed76d58806fdede384a3fdb983f55f2a9ab))

- Update the Automation API reference to document that binary field comparisons require a non-undefined value operand while retaining explicit null, zero, false, and unary existence checks, and that human simulation reports invalid stored conditions without evaluation while supporting valid overrideCondition values.

#### distinguish cadence PUT disable from DELETE ([`623b535`](https://github.com/waterworkshq/orcy/commit/623b535ea5dc18b1e1b336ebabda467bb9846596))

- PUT { enabled: false } retires the cadence schedule but persists a disabled wiki_settings blob; only DELETE clears the settings entirely. Spell that asymmetry out rather than claiming an intentional disable removes both.

#### state the audit fraction comparison rule precisely ([`138391f`](https://github.com/waterworkshq/orcy/commit/138391f46337b960f13cf86b848c1d9db7358846))

- The comment on the audit reader's instant comparison said a longer fraction is always the later instant. That holds only where the shorter one is a prefix of the longer; otherwise the first differing digit decides, as `19` is less than `2`. The comment now states both cases, which is why the fraction digits are compared as written rather than padded to the same length. No behavior change.

#### align the Task comment event and capability references with the served contract ([`43898e4`](https://github.com/waterworkshq/orcy/commit/43898e4913a41b86afccd9a16480a5c9fa04bb28))

- The Task event-actions table now lists exactly the persisted Task event actions, which include no comment action. The duplicated task.commented row with the wrong payload is gone and the live create and delete rows remain, and the shared-Habitat comment write no longer claims an audit event. The capability register states the local agent-only write, the scoped shared-Habitat write, the read surface and the operator panels for Task comments, and the human guide drops its warning about the removed Mission composer. A documentation guard pins both API tables.

#### align the Mission PATCH text limits with the served schema ([`225eb25`](https://github.com/waterworkshq/orcy/commit/225eb25facc23985cf5b961ffa0c13d062b22aa1))

- The request table for PATCH /missions/:id advertised a 1-200 character title and a 5,000 character maximum for description and acceptanceCriteria, while the served validator accepts a 1-500 title and 10,000 for each of the other two. The three rows now state the served limits; the validator and the Mission deadline behavior are unchanged.

#### state the pending required checklist reading precisely ([`b808829`](https://github.com/waterworkshq/orcy/commit/b80882987ee58788170114f589373bb3ffc14719))

- For a required checklist that a start has not attached yet, the quality report answers `blocked` and validation returns `passed: false`, and only on a claimed or rejected Task assigned to a local agent. The start endpoint, the Quality Gates introduction, the report and validation summaries and the architecture page now say so. The summaries name the Tasks the reading applies to and how other Tasks are judged, the introduction says a Task gets its required instances when it starts, and the report's response example carries the `blocked` value the route returns.

#### name the Tasks the pending checklist reading applies to ([`992abe7`](https://github.com/waterworkshq/orcy/commit/992abe7912f3a7d1f13330abae63d642a4115ce0))

- The start endpoint's paragraph said a required template with no instance on the Task is still missing, and the Quality Gates introduction said a task gets its required checklist instances when it starts. Both now say which Tasks they mean, a claimed or rejected Task assigned to a local agent, as the report and validation sections already do. A Task claimed by a remote participant attaches no checklists when it starts and is judged on the ones it has.

#### add required args to installed Wiki examples (#566) ([`8d0872e`](https://github.com/waterworkshq/orcy/commit/8d0872e84f1055c55bad3d0eff73cfa7941ebdda))

- docs(mcp): add required args to installed Wiki examples

- The installed orcy-mcp-usage skill documented orcy_wiki calls that the served handlers reject: get_page/save_version/restore_version/ update_metadata/add_link/remove_link/mark_no_update_needed omitted habitatId, save_version omitted title, trigger_refresh passed pageId instead of habitatId, and get_authoring_context passed neither the page-specific pageId nor the from/to date window.

- Add the required inputs and document both authoring-context modes. Add a doc-example guard that drives every documented call through the real dispatcher with a synthetic recording client, asserts the expected client method is reached, and checks both the installed and root action listings against the live registry.

#### document Plugin enrollment creation via the API (#567) ([`7369e9f`](https://github.com/waterworkshq/orcy/commit/7369e9f2e52217d10a5b9c83b16987bd6ea60d0e))

- docs(human-guide): document Plugin enrollment creation via the API

- The Plugin Enrollment section told operators to enroll a contribution in Habitat Settings, but the mounted Plugins tab only lists state and offers enable/remove controls for existing rows. Creation is served separately by POST /habitats/:habitatId/plugins/enrollments.

- Rewrite the section around the served operator path: the endpoint, fields and access, the loaded habitat-scoped contribution prerequisite, the fail-closed detector allowlist, manifest config validation, and the disabled initial row. Record the current limits rather than promising an enable flow: the settings lists do not render enrollments or runs, and the PATCH/DELETE routes refuse with a habitat lookup against the enrollment id. Also correct the quarantine recovery action, which is a dedicated clear call, not an enrollment re-enable.

- docs(human-guide): sharpen Plugin enrollment review points

- Name the enrollment mutation fault as an authorization-check defect rather than a bare 404, match the quarantine boundary to the served count >= threshold check, and point the creation example at the installed default port with the dev default noted.

- docs(human-guide): state the agent credential's habitat admission

- Agent API keys are admitted for any existing habitat by the shared habitat access check; only human credentials are gated on membership. Say so next to the enrollment route's credential paragraph instead of leaving agent keys looking habitat-scoped.

#### document full task.overdue event payload (#582) ([`e59d948`](https://github.com/waterworkshq/orcy/commit/e59d948f395dfdb0469cddd5aa168acfb5fd0259))

- docs(api): document full task.overdue event payload (#442)

- The SSE event catalog listed only taskId for task.overdue, while the scheduled overdue scan publishes taskId, habitatId and detectedAt. Document all three fields and clarify that detectedAt is the ISO 8601 UTC detection instant from the once-per-minute scan, not the Mission deadline.

- docs(api): note task.overdue detectedAt re-publication semantics (#442)

- The overdue scan's notified-id set is process-local, so a restart (or a Task leaving and re-entering the overdue set) republishes task.overdue with a new detectedAt. Clarify that detectedAt is the detection time of the published occurrence, not the original detection or the deadline.

#### add v0.50.2 operator notes ([`51a649f`](https://github.com/waterworkshq/orcy/commit/51a649f2ba206d7b32d126b0e1d95d7d7510360f))

### Performance

#### batch v2 Habitat export reads (#562) ([`70c8fcf`](https://github.com/waterworkshq/orcy/commit/70c8fcff39b72c827b6465e6c73fa17ac25488b0))

- perf(api): batch v2 Habitat export reads

- test(api): cover Habitat export batch boundaries

- docs(api): clarify Habitat export selection and redaction

### Tests

#### harden bottleneck wire contract ([`5c34f98`](https://github.com/waterworkshq/orcy/commit/5c34f98ff0970de3df7481feaf9165415d36dcce))

- Generate the test-only JWT secret instead of committing a literal, and fail the contract when generatedAt is missing or not a canonical ISO timestamp before it is normalized.

#### prove bottleneck lookback scoping ([`21169ae`](https://github.com/waterworkshq/orcy/commit/21169aea77c1c2b2a5cfa6f946ce192b8bce00ec))

- Seed dwell-time events inside the 30-day window and outside the 7-day window so the served-contract test fails if the requested lookback is ignored, then assert the short and long responses differ.

#### verify persisted rejection reviewer identity ([`0528a3a`](https://github.com/waterworkshq/orcy/commit/0528a3a8dad9e914f725bf5e363aa910328c2098))

#### sync sprint card control specs on the intercepted request ([`56dd5a5`](https://github.com/waterworkshq/orcy/commit/56dd5a58092cf67d9b30bf8acf0f4a86a1527163))

- Wait for the intercepted Start request to reach the route handler before releasing it, because the release could run first and strand the request until a misleading timeout. Assert nested buttons structurally once a card's details are mounted, replacing a console-warning check that React only emits in development builds, and match the unit check against the raw warning text React logs.

#### name the remote start pin for the case it runs ([`27db201`](https://github.com/waterworkshq/orcy/commit/27db201402c3b4bd20f9b1e0d84394c130a97e67))

- The title said a remote participant start was covered with the snapshot-item fault armed or not. The body starts the Task only with the fault armed, which is the case that proves no snapshot write is reached. The title now says that. The body is unchanged.

#### ensure stale-account test awaits POST and body parse, narrow extractionApi comment ([`b60784a`](https://github.com/waterworkshq/orcy/commit/b60784a80f2e16503885580b854fc41903472479))

#### control Mission trailing-read departure timing (#563) ([`05c649f`](https://github.com/waterworkshq/orcy/commit/05c649f2a2ad723d4e204bd5a272cd11c55628a1))

#### build missing workspace output before test entry points (#587) ([`81109f7`](https://github.com/waterworkshq/orcy/commit/81109f7efe2f286e6c9b82952d6c757f6e6cb543))

- test: build missing workspace output before test entry points

- A fresh checkout has no compiled output, and a `workspace:*` import resolves to built files, so `pnpm test`, the root script tests and the ui, api, daemon and mcp suites failed before their first test. Each vitest entry now builds the output its tests load when `dist/index.js` is absent — `@orcy/shared`; the API suite also `@orcy/daemon` and its own `dist/` — once per run before any worker spawns, and `test:scripts` runs the same step first. Output that exists is left untouched.

- docs(testing): name the rebuild step for the daemon package too

- The fresh-checkout note told readers to rebuild after editing `@orcy/shared` or `@orcy/daemon` but showed only the shared build command. Say that the same command applies to the daemon package.

- Cover fresh CLI tests and incomplete Shared builds

- Check API test entry files before reusing build output

- Check compiled workspace output for production sources

## 0.50.1 — 2026-11-30

### Bug Fixes

#### abort canceled confirmations ([`3c3330e`](https://github.com/waterworkshq/orcy/commit/3c3330e5ef5cca4bdcc5276e4f1965d4362c9787))

#### keep mission tasks fresh on detail pages ([`55eef8a`](https://github.com/waterworkshq/orcy/commit/55eef8a5bee00df76c84789f3f43da6f8d7a8e6b))

#### refresh mission details after reconnect ([`1dc4f93`](https://github.com/waterworkshq/orcy/commit/1dc4f93b977532a97530ad2bd89870c8a20df41d))

#### reconcile mission task event bursts ([`22222c6`](https://github.com/waterworkshq/orcy/commit/22222c69244116ca651d1957e72b1459c494d0ae))

#### let mission refreshes finish during bursts ([`cf8faf1`](https://github.com/waterworkshq/orcy/commit/cf8faf1c83aeb4fd09ad6f7f13cbed7e30f619fc))

#### retain mission invalidation across navigation ([`19a119d`](https://github.com/waterworkshq/orcy/commit/19a119d6b0de19f317b5b559908d0121559cb1f8))

#### derive mission status for batch assignments ([`be87e1f`](https://github.com/waterworkshq/orcy/commit/be87e1f171b398df4e0b241c34ea76f0b9a6404a))

#### avoid redundant mission derivation on batch claims ([`bc0fc6c`](https://github.com/waterworkshq/orcy/commit/bc0fc6c71523fcfef546c6c66f3608f9b7f8caf0))

#### boot recovery-only when a deferred migration blocks the schema ([`ce74cc4`](https://github.com/waterworkshq/orcy/commit/ce74cc499559d9001fc34003ce6afc2961bd50fa))

- When blocking preflight anomalies withhold Finding Triage enforcement, every later migration stays pending and the schema is behind the running version. The staged runner now reports that deferral and the API boots recovery-only: liveness is served, a new readiness route fails, and every other route answers one explicit 503 from the first root hook, ahead of CORS, every policy guard and the schema. No worker, scheduler, boot reconciliation, plugin discovery or seed runs until a restart finds the schema current, so operator rows are left exactly as they are.

#### keep the worker waypoint silent in the assembly while recovery-only ([`c22a1b0`](https://github.com/waterworkshq/orcy/commit/c22a1b0b5a73697a34f4b4d009e079935bb62b32))

- The assembly documented that its worker waypoint stays silent while a deferred enforcement migration keeps the API recovery-only, but left that to each caller's callback. It now skips its own invocation when the database has a deferral, so no caller can start schema-dependent work through it, and the executable's callback no longer guards itself.

- Readiness is also documented as "enforcement not deferred" rather than "schema current": a withheld documented enum CHECK leaves later entries pending and readiness still answers 200.

#### harden the recovery-only gate and its worker waypoint ([`609a0c9`](https://github.com/waterworkshq/orcy/commit/609a0c907bb7443d61dd3973e252d279a7234f80))

- The recovery-only gate exempted routes by path, logged a warning with a stack for every refused request, and let a caller supply the worker waypoint before any database was initialized. It now exempts only the routes core flags for that purpose, sends the refusal without per-request logging, and refuses a waypoint until a database handle exists, while still assembling without one when no waypoint is given.

#### scope E2E cleanup to owned process groups ([`f2f7da6`](https://github.com/waterworkshq/orcy/commit/f2f7da6238391344141bfb8607abe3c81341586e))

#### stop E2E startup after interruption ([`fb803cd`](https://github.com/waterworkshq/orcy/commit/fb803cd7ad1a8c1d5c6b60a683d490586f83f449))

#### await owned E2E server drains ([`d692079`](https://github.com/waterworkshq/orcy/commit/d692079ffdb3b0abf409dff7c3d98a8a850620bc))

#### reject oversized E2E shutdown timers ([`e798a7c`](https://github.com/waterworkshq/orcy/commit/e798a7c7054494f0c1e84df8aee7d80592fce4c4))

#### contain E2E cleanup observers ([`c2c42c3`](https://github.com/waterworkshq/orcy/commit/c2c42c337c8bf2fd890b4a5843cf40117ad7e19b))

#### clear team selection after organization creation ([`7b30bc7`](https://github.com/waterworkshq/orcy/commit/7b30bc7ec2dd6c51ca6a3496f2da54a5c8246717))

#### preserve newer selection after delayed organization creation ([`2041275`](https://github.com/waterworkshq/orcy/commit/20412752adbf7d8f65c6a24f35d35243a614e7b8))

#### clear completed organization draft safely ([`2d865be`](https://github.com/waterworkshq/orcy/commit/2d865be2627401c567366bf0b6065b1f7c9a8d62))

#### prevent duplicate organization submissions ([`5ad1a4e`](https://github.com/waterworkshq/orcy/commit/5ad1a4e4a1ac9b64d584ef33cd4d297783a69229))

#### close member form on organization switch ([`2b81489`](https://github.com/waterworkshq/orcy/commit/2b814891c21bd084bfa3089318c84bab451c0990))

- Move the Add Member close and draft reset into the shared organization-selection handler so an explicit switch drops the previous roster's user id and role before any team is selected. The successful-create path now reuses that behavior instead of duplicating it, and failed creates still leave the current context untouched.

#### treat canceled Linear issues as closed ([`0c4162f`](https://github.com/waterworkshq/orcy/commit/0c4162f6fad99f31580bf312b307c740bd864d44))

#### preserve missions when Linear issues are canceled ([`5fb8467`](https://github.com/waterworkshq/orcy/commit/5fb84674515193dd823f019867f8fdbd95df1a1b))

#### avoid sticky labels for canceled Linear issues ([`2cf090c`](https://github.com/waterworkshq/orcy/commit/2cf090ccd8483ad1b32dcfad06191ce0787ebef6))

#### surface failed Wiki reads instead of empty results ([`98cc9a0`](https://github.com/waterworkshq/orcy/commit/98cc9a0401fa0828ca4e1e2668168b68a932b604))

- The Wiki page list, search, version history, and citation panels now report a failed read with retry instead of rendering a successful empty result, keep cached data visible when a refresh fails — including a cached empty result — and never let a disabled query's stale error speak for the surface on screen.

#### report served integration sync outcomes ([`39a3caf`](https://github.com/waterworkshq/orcy/commit/39a3caf375d7a03ddac6418a291be5af15e75d7e))

- Sync Now reads the served manual-sync receipt (status plus count-suffixed fields) instead of the obsolete created/updated/skipped keys, so success, partial and failed runs each surface real counts with distinct feedback and the server's own error text when present. The result type now lives in @orcy/shared so the client and API cannot drift apart again.

#### fall back when a sync error message is empty ([`59da510`](https://github.com/waterworkshq/orcy/commit/59da5105deea7c3159c12aafdc8c9a3289aa52db))

- A whitespace-only or empty error string in the served sync receipt is treated as absent, so a failed sync still explains itself with the actionable fallback instead of dropping the description. Partial runs only attach the server detail when there is real text.

#### preserve mission dependencies in habitat exports ([`a98e2f1`](https://github.com/waterworkshq/orcy/commit/a98e2f1f751ebf8ba58aa985f0175bc15efef2f5))

#### bound mission dependency export queries ([`17f397d`](https://github.com/waterworkshq/orcy/commit/17f397d0a071731bf0f1f397e8fce4ab551b99ed))

#### honor explicit false for audit bundle health snapshots ([`d240535`](https://github.com/waterworkshq/orcy/commit/d240535455a65c13e1624b8c281b2d73b73bce55))

- The Task and Mission audit bundle routes parsed includeHealthSnapshots with z.coerce.boolean(), so ?includeHealthSnapshots=false became true and activated the habitat health snapshot collector while omission did not.

- Parse the option deliberately instead: absence means not requested, the literal string false disables, true opts in, and other lexical readings keep their previous Boolean(value) meaning. The option is read as one token, so a repeated parameter is refused as an ambiguous boolean rather than read as true.

- The collector catalog, entity scope, filters, and route access are unchanged, and the API reference now states the supported true/false arguments.

#### keep legacy query coercion for repeated bundle option ([`3207f2c`](https://github.com/waterworkshq/orcy/commit/3207f2c3ccb75fb44a54cc949c18fa34f1c261c2))

- Restore z.coerce.boolean() and apply the single literal exception through preprocess: only the single token "false" disables the health snapshot source. Repeated parameters, "1"/"yes", and the empty string keep their existing Boolean(value) reading, so the fix changes no undocumented admission or reading.

- Replace the duplicate-400 control with registered-route 200 and collector opt-in controls, including a pair of false values that the legacy array coercion also reads as truthy.

#### only scan sprint-ending automations in the final day ([`898ec51`](https://github.com/waterworkshq/orcy/commit/898ec51ee0795ba3b0bf0f96050b13c43c5b2028))

- Require an active Sprint's end to fall in [end - 24h, end) before the sprint_ending scan dispatches, reusing the overdue pass's storedDeadlineEpochMs so date-only and offsetless values read as UTC while explicit offsets keep their instant. Cover the boundary, overdue, invalid, non-active and cooldown cases and document the window without claiming a once-per-Sprint run.

#### read non-ISO sprint ends for the ending window ([`7634c61`](https://github.com/waterworkshq/orcy/commit/7634c6106ee2a3a4fde2c9494e7068db79b0f8cf))

- Fall back to Date.parse for the end-date values the Sprint write path accepts beyond the canonical stored shapes, keeping an explicit offset's instant and reading offsetless text as UTC. Cover worded and RFC 2822 values so an accepted but non-ISO end no longer silently disables sprint-ending scans.

#### keep named-zone sprint ends in the ending window ([`9a8c2ad`](https://github.com/waterworkshq/orcy/commit/9a8c2adbce0b79b1613e41e882bdb35bb0cfd21b))

- Treat the US zone abbreviations Date.parse supports (EST/EDT, CST/CDT, MST/MDT, PST/PDT) as explicit zones instead of appending UTC, so RFC-style sprint end values keep their instant and stay eligible in the final day. Cover EST and PDT in the scan fixture.

#### keep offsets before trailing zone comments ([`a5e6c31`](https://github.com/waterworkshq/orcy/commit/a5e6c3148bb05904760bd05d5c11bdcfe2b4451d))

- Strip trailing parenthetical zone comments (balanced, including nested ones) before deciding whether a stored sprint end carries an explicit offset, so Date.toString-shaped and RFC-with-comment values keep their instant instead of being read as offsetless UTC. Comment-only names stay offsetless and therefore UTC, and unreadable text stays ineligible.

#### only treat a numeric offset after a time as an offset ([`c06c0bd`](https://github.com/waterworkshq/orcy/commit/c06c0bd83db15825cdd87cda9e73361c54bbfeba))

- A dashed date such as 06-16-2026 ends in a sign and four digits, so the offset check mistook the year for a UTC offset and handed the value to Date.parse as host-local time. Require a time component before a numeric offset and keep an offset that follows one working, with a host-zone-pinned fixture for the dashed date.

#### recognize short numeric sprint-end offsets ([`3067d3f`](https://github.com/waterworkshq/orcy/commit/3067d3fbfb3457e2f3b2378ab679a2ff3260c354))

- Accept hour-only and single-digit numeric offsets that Date.parse honors, while keeping the time-component guard that stops a trailing year in a dashed or hyphenated date from being read as an offset. The numeric-offset fixture now runs at a clock where a dropped offset leaves the window.

#### use the selected API port throughout local E2E runs ([`c44d84b`](https://github.com/waterworkshq/orcy/commit/c44d84bc6a5ce5c5dbb90d6face8cb892c69f5a7))

- Resolve the API port once before anything starts (--api-port, then PORT, then 3000) and export it for the whole run, so API startup, its /health readiness poll, the Playwright webServer configuration and the Vite dev/preview /api and /sse proxies all target the same endpoint instead of independently assuming 3000. A healthy service on an unrelated port can no longer satisfy readiness for the requested port, and the separate seeded harness keeps its own ports.

#### keep E2E API port distinct from the UI port ([`08bb18c`](https://github.com/waterworkshq/orcy/commit/08bb18c413b9d6f3a2ddc4432f1e7a418f8e133f))

- Reject 5173 for both --api-port and PORT before the build: the UI dev server owns that fixed port, so the collision would leave Vite unable to bind and let the UI readiness poll be answered by the API. Also make the unrelated-default- port regression deterministic by keeping the selected port unhealthy for that scenario instead of depending on stub-child scheduling.

#### parse the --api-port=<port> spelling ([`4207748`](https://github.com/waterworkshq/orcy/commit/4207748a003fae2c5aefe1f70fdaa7ba89b6b493))

- Treat `--api-port=<port>` like `--api-port <port>` instead of silently falling back to PORT or 3000, and reject an invalid `=` value with the same clear error. A silently ignored selection would let the API, readiness poll and Vite proxy target a port the caller did not request.

#### reject the reserved API port in standalone Playwright ([`75e29db`](https://github.com/waterworkshq/orcy/commit/75e29db955c9caff692152e387637434207162a7))

#### preserve task approval receipts when name lookup fails ([`443f060`](https://github.com/waterworkshq/orcy/commit/443f060995d615e54ffb61998192d885d8832634))

- Return the committed Task from both MCP approval entry points for partial and final approval when only the optional assignee display-name lookup fails. A healthy or absent name still resolves to a name or null, while genuine refusals, lost mutations, rejection, metadata edits and rework keep their existing behavior.

#### expire cached notification history summaries ([`b938084`](https://github.com/waterworkshq/orcy/commit/b9380842d301c430d3e7ee43e7142d61bbf18057))

#### batch notification summary expiry writes ([`e83e260`](https://github.com/waterworkshq/orcy/commit/e83e2609b72d78b33e4432f4e2045a20a367d102))

#### bound notification summary sweep reads ([`67e85c1`](https://github.com/waterworkshq/orcy/commit/67e85c1d86a67965f18410522fda803da8a368aa))

#### continue summary sweeps after batch failures ([`04526d7`](https://github.com/waterworkshq/orcy/commit/04526d7ae88ca958b9305ccb91af06d070afc1e2))

#### seek notification summary cursor within timestamp ties ([`b77ea46`](https://github.com/waterworkshq/orcy/commit/b77ea46105a6b1d4154efa8aaa72fd551eb7a1bb))

#### replay keyed mission-only template applications ([`687d642`](https://github.com/waterworkshq/orcy/commit/687d64250e3fe2a8d8acdecb4b53f468fc3b0b9b))

#### honor committed template receipts after edits ([`aec187c`](https://github.com/waterworkshq/orcy/commit/aec187cf7351447c2aa92bbd29e0ae21b90dbcc5))

#### replay template receipts using the stored Mission identity ([`dd0bd14`](https://github.com/waterworkshq/orcy/commit/dd0bd140558aad1e6cd02ffe6d07d88008cbf0db))

#### deduplicate Mission-only template replay across aliases ([`1bbdd48`](https://github.com/waterworkshq/orcy/commit/1bbdd48619137cc5acbdd08d1466113be8eda2f7))

#### report provider pulls that stop at the page cap as partial ([`86fc63b`](https://github.com/waterworkshq/orcy/commit/86fc63b91c5fd31e5502629fa1fa035fc9d5c59a))

- The Jira and Linear adapters stop after 100 pages and returned the fetched issues as the same array a complete pull returns, so a capped sync reported success with provider data still behind the cap. An adapter that hits its cap now returns a capped list instead of the bare array, and the sync service keeps the fetched work, reports `partial`, and stores a page-limit note on the receipt, the sync run and the connection's last-sync state. A pull that ends exactly at the cap is unchanged, a capped run that commits nothing while issues fail still reports `failed`, and the cap itself is untouched.

#### fail a provider page that announces more issues without a cursor ([`2c026b5`](https://github.com/waterworkshq/orcy/commit/2c026b53a64832ec5f9645d83e7f897faf4f0a9b))

- A Jira or Linear page that said more issues existed but carried no continuation cursor ended the pagination loop as if the provider had run out of issues, so the sync reported success for incomplete data. Both adapters now treat that page as a provider error: the run fails with a message and commits nothing, like any other unusable response.

#### keep the page-limit note off the connection's last error ([`1837b79`](https://github.com/waterworkshq/orcy/commit/1837b79d9ec1fad692543dded9e8f97473e2f39d))

- The connection panel shows `lastSyncError` as an error, so storing the page-limit note there made a capped `partial` sync look like a failure. The note stays on the receipt and the sync run, and `lastSyncError` keeps carrying only errors, as before. The panel readback test that pinned the old placement goes with it.

#### say in the page-limit note that syncing again starts from the first page ([`6a585e5`](https://github.com/waterworkshq/orcy/commit/6a585e5d15b991f48551d2e516ade74776d50ce1))

- Every sync begins at the first page, so repeating a capped sync fetches the same pages instead of resuming where the last one stopped. The served note now says so, the API contract, the architecture page and the capability register state it, and a served-route test pins that a repeated capped sync is offered page 1 again for both adapters.

- The route test now keys each synthetic page on the cursor presented, as a real provider does, and gives each scenario its own session token, so the API rate limiter's per-token budget is not shared across the file.

#### preserve Jira pulls without isLast ([`e85dce6`](https://github.com/waterworkshq/orcy/commit/e85dce642413ba5295de4237ca3d992e0392cdb0))

### Documentation

#### record the v0.50.0 release ([`2feb0fd`](https://github.com/waterworkshq/orcy/commit/2feb0fd03bfd74031fe8fb897815ba8a2061b33c))

#### keep partial sync feedback claims off the fallback ([`7b6aded`](https://github.com/waterworkshq/orcy/commit/7b6aded096af49246eab9d4bc5c6ac45b57de34e))

- The API doc no longer implies an actionable fallback for partial runs, which only carry counts, and the mounted partial test uses the served receipt without a provider error instead of a shape the service cannot return.

#### show zero counts for a failed provider request ([`62632a1`](https://github.com/waterworkshq/orcy/commit/62632a137bbafa887c74d588f3a9084839ae6c10))

- The sync response example paired a provider rejection with a nonzero failed count, which the service cannot produce: listIssues rejects before the per-issue loop, so the run reports zero counts with the provider message. The error-field sentence now names the provider-request case explicitly.

#### clarify manual integration sync failure receipts ([`1968f2c`](https://github.com/waterworkshq/orcy/commit/1968f2cd3de06278d6a9654d6585cec8ce1491b1))

#### describe integration intake and sync counts ([`7e0ef92`](https://github.com/waterworkshq/orcy/commit/7e0ef92ad4db80da800ece97c3a29585b126809c))

#### describe page-capped provider pulls ([`80e634f`](https://github.com/waterworkshq/orcy/commit/80e634f59d2779ee800291bdeb2b17d8e1691e3d))

- The API contract now states that Jira and Linear pulls stop at 100 pages and how a capped run is reported and stored, the architecture page shows the real adapter interface and names the capped result, the capability register records the limit as a known limitation, and the storage contract says which rows carry the page-limit note.

#### qualify the outcomes of capped and exactly-at-cap pulls ([`1716957`](https://github.com/waterworkshq/orcy/commit/171695724df4c7ea8d7887976bf24861ccaa7926))

- The API contract called a pull that ends exactly at the page limit a `success`, though the run still follows the usual issue-failure rules, and the capability register said every capped pull reports `partial`, though one that commits nothing while issues fail reports `failed`. Both now match the served receipt.

#### add v0.50.1 operator notes ([`9460ab3`](https://github.com/waterworkshq/orcy/commit/9460ab3df9abbe5bf332944aa5651eb0b56b8bbc))

### Tests

#### mirror served integration sync failure shapes ([`102d9c1`](https://github.com/waterworkshq/orcy/commit/102d9c164210ebdef099ad3b7343efa858e12be6))

- The mounted sync tests now use the served provider-failure shape (all-zero counts with the provider error) and keep a separate per-issue-failure fixture with a nonzero failed count and no provider-level detail; API.md documents the distinction so zero counts read correctly.

#### pin the host zone in offsetless sprint-end checks ([`3335c81`](https://github.com/waterworkshq/orcy/commit/3335c8171f544dca686006918882a8435f77374f))

- Run the offsetless datetime, non-ISO date and comment-only cases under an Asia/Kolkata host so a local-time reading differs from UTC even on a UTC worker; a mutated local-reading parser fails them. Comments now name the pinned zone.

#### discriminate the hour-only offset case ([`91aa3bc`](https://github.com/waterworkshq/orcy/commit/91aa3bc5138a7a95ad1ab958b49af27a24754d39))

- Move the fixture to a clock where the honored +05 instant is inside the window while the offset-dropped UTC reading has not reached its lower bound, so the case fails when the short-offset pattern regresses.

#### protect numeric summary cursor ordering ([`6a8d11c`](https://github.com/waterworkshq/orcy/commit/6a8d11cd493e8245d16afc87474c0c2e05917fd7))

#### cover the page-capped sync receipt and its readback ([`93a5838`](https://github.com/waterworkshq/orcy/commit/93a58383478366997a55b5217729180a24f27df5))

- The mounted sync test now pins the served shape of a pull that stopped at the page cap: a partial receipt with no failures and the server's note as the warning's description. A panel test reads the persisted last-sync state back, so the Partial label and its reason stay visible after the toast is gone. No UI source changes; both pin the existing rendering.

#### correct the sequence list in the page-cap test header ([`facd138`](https://github.com/waterworkshq/orcy/commit/facd13805ad4afe89b981db86f00d195d7d0bb1e))

- The header said five provider sequences and listed six cases. The second case is the capped pull repeated, not another sequence, so the header now says what the file pins for each sequence and what a repeat does.

## 0.50.0 — 2026-11-29

### Bug Fixes

#### restore Task claims through the local MCP tool ([`8a7a090`](https://github.com/waterworkshq/orcy/commit/8a7a090a3d5d7502ee5b61fe90c9b2f8ca643e6d))

- Send the object body the claim route validates and project its `{ task }` envelope onto the documented success receipt. Read blocked capabilities from `details.missingCapabilities`, and return the committed receipt with its execution token when the optional display-name lookup fails.

#### type the domain and not-found claim refusals ([`48f7bd4`](https://github.com/waterworkshq/orcy/commit/48f7bd4c84cad17ba863668b608c91facee1da1f))

- Map the claim route's "Domain mismatch" and "Task not found" refusals to the documented `domain_mismatch` and `not_found` reasons, so every refused claim keeps its typed failure.

#### keep claim requests on the task claim route ([`cf05f21`](https://github.com/waterworkshq/orcy/commit/cf05f2130943c6080254fd6a8f97fdda1340cd05))

- Refuse a task ID that could retarget the authenticated POST to another route before any request is sent, and let the claim wire test tear down a partially initialized suite.

#### show sprint-scoped burndown in expanded cards ([`21a8455`](https://github.com/waterworkshq/orcy/commit/21a84554607c4ef5dd253fac28525498027fdea6))

#### report stopped daemons offline immediately ([`8fb909b`](https://github.com/waterworkshq/orcy/commit/8fb909b993e0faa2cb81a9c576fbde4e4123fd31))

#### preserve daemon lifecycle during stop failures ([`8867199`](https://github.com/waterworkshq/orcy/commit/88671994b3081ed0568d5544466ea85fd0428974))

#### retry failed daemon offline writes ([`5a648e6`](https://github.com/waterworkshq/orcy/commit/5a648e64d3122233f78397b481791210bea8de70))

#### report daemon shutdown conflicts accurately ([`9ab6f07`](https://github.com/waterworkshq/orcy/commit/9ab6f075ad256de95d0c741272d8284c076386aa))

#### persist indeterminate daemon stop intent ([`dcdb3cb`](https://github.com/waterworkshq/orcy/commit/dcdb3cbf82c57934695bf3ba8cda51879529d390))

#### preserve daemon shutdown and retry controls ([`744ad06`](https://github.com/waterworkshq/orcy/commit/744ad062281a7766d6bfb90ba84fb85f2e40b331))

#### show pending daemon control actions ([`fdece78`](https://github.com/waterworkshq/orcy/commit/fdece7848ace7fb181e6532f4dd110d6ca0fc465))

#### align published Skill usage with the served Skill contract ([`1d0f25a`](https://github.com/waterworkshq/orcy/commit/1d0f25a071b0127adab578482e89944a2c549b6f))

- docs/SKILL.md and docs/API.md taught the unsupported singular skillCategory anti_pattern, the wrong default category, a larger contribution response than the route returns, and an async refresh plus an agent-readable signal listing that the served route does not implement. The Skill guides now publish the shared registry categories with the agent_insight default, the compact contribution response, the synchronous refresh response, and the human-only signal listing; docs/ARCHITECTURE.md's refresh row drops the async claim. A new api contract test pins the published category list and the served behavior together.

#### address review findings on the Skill contract guard ([`bb46137`](https://github.com/waterworkshq/orcy/commit/bb46137c73b00020846a9e1b239183099ca7f8e1))

- The contract test signed its human JWT with the runtime development fallback key, so it depended on the ambient JWT_SECRET and on a key local development instances accept. It now generates a test-only key, installs it with setJwtSecret, and signs with the same key. The documentation guard extracts every backticked value in a skillCategory row instead of only lowercase underscore tokens, so an unsupported spelling such as anti-pattern is detected rather than ignored, and the file header now describes the listing drift correctly. The Skill guides state that the API rejects a supplied category outside the registry with 400, and both contribution examples show the server-generated normalized clusterKey instead of a fabricated one.

#### publish the cluster key the contribution route returns ([`234e11b`](https://github.com/waterworkshq/orcy/commit/234e11b90741941abcec82bb594427fe6b2f734f))

- The published contribution example carried a cluster key whose hash suffix was not the hash of the shown insight, and the format description left out the truncation rules. Both guides now show the value the route actually returns for the documented insight and describe the key as the normalized subject capped at 80 visible characters plus a hash of the whole normalized subject, with the contribution subject itself capped at 120 characters. The signal-list example carried the same fabricated shape and is corrected too. The contract guard now pins the published cluster key to the served value.

#### scope the Skill category default to newly created signals ([`b71c0f2`](https://github.com/waterworkshq/orcy/commit/b71c0f2fe846248b7639ed63f0f4ae8d7f5ee09d))

- The guides said an omitted skillCategory is stored as agent_insight. The default only applies on insert: a contribution that clusters into an existing signal reinforces it and leaves its category untouched, so an uncategorized contribution matching a convention signal stays a convention. Both guides now say so, and a guard test pins the behavior.

#### validate quality checklist template input and save it atomically ([`92eec68`](https://github.com/waterworkshq/orcy/commit/92eec681b52278319921b229f3855d83415dc3d6))

- Human template authoring only checked for a non-empty item list and then inserted the template and each item as separate statements, so an invalid later item failed after the template and earlier items had committed and left a required template that later Task starts adopted. The route now validates the whole body before any write and answers 400 VALIDATION_ERROR with the failing field's path, and the repository writes the template and its items in one immediate transaction so a refused or failed create leaves nothing behind; regression coverage drives both live prefixes over the real HTTP assembly plus the production driver.

#### read the created quality template inside its transaction ([`bb6c65b`](https://github.com/waterworkshq/orcy/commit/bb6c65b63c7caf162550b24aabc10cb07e038fe2))

- The create returned a template that was read back only after the transaction had committed, so a failed read answered with an error while the template and all of its items stayed saved, and a retry could add a duplicate required template. The template is now selected on the transaction client and returned from the transaction, so a failed read rolls the inserts back too. The regression coverage forces that read to fail on the production driver, the wire test pins that the request collection cap refuses an oversized item list before the schema runs, and the endpoint's documented error contract now lists each rule per field and points at that cap.

#### count distinct at-risk tasks ([`bff212d`](https://github.com/waterworkshq/orcy/commit/bff212d59968af37e537a097dd897f0ffe205763))

#### count cross-mission skill evidence ([`4a5cd66`](https://github.com/waterworkshq/orcy/commit/4a5cd66ca905284dafe37b0db2e4147ce368a06d))

#### validate skill evidence during scoring ([`a3fb0d0`](https://github.com/waterworkshq/orcy/commit/a3fb0d00da9e0d8f8789655943cb0552ed94c53e))

#### keep skill evidence batch bounds aligned ([`45def1c`](https://github.com/waterworkshq/orcy/commit/45def1c85fe5e02666b6acfe8cd5d86300e96652))

#### preserve rework receipt when name lookup fails ([`33074f0`](https://github.com/waterworkshq/orcy/commit/33074f0faaf552ed46ce2d6de7ccf74ac5201877))

#### report a failed worktree lookup as a failure ([`cdeeaa1`](https://github.com/waterworkshq/orcy/commit/cdeeaa17ce6f6f7d5243b6a79ee4c3aa5e7cf28c))

- The local MCP worktree client caught every read failure and answered with the disabled projection, so an unavailable or denied lookup was indistinguishable from worktree integration being switched off. The client now lets the typed ApiClientError propagate, and the dispatch handler surfaces it as an error result carrying the HTTP status. A genuine disabled read, an enabled read without a worktree, and an existing worktree keep their established shapes, and the read retry policy is unchanged, so a transient 503 is still retried before it is reported.

#### gate habitat onboarding on successful list ([`46c29c9`](https://github.com/waterworkshq/orcy/commit/46c29c9b5225d9851d21dfc3c7cddf17c84f7655))

#### handle paused and stale habitat queries ([`c737cbc`](https://github.com/waterworkshq/orcy/commit/c737cbc4bbaa9ef38561e3ece68c9d2421acf11c))

#### preserve active onboarding during refresh ([`5cc2fb6`](https://github.com/waterworkshq/orcy/commit/5cc2fb6648b4acd362db38788f4c7956e77b6e6c))

#### serialize sprint activation within a habitat ([`ec6b8d1`](https://github.com/waterworkshq/orcy/commit/ec6b8d1c3479334f882c3b59e09f056b1f788fb7))

#### clear discarded mission move previews ([`18866d9`](https://github.com/waterworkshq/orcy/commit/18866d91dc96f7e61629a07eccaa90f10161a558))

#### avoid resubmitting inherited drag previews ([`70f9dd8`](https://github.com/waterworkshq/orcy/commit/70f9dd859652a780e0c78fc98755ad25bcf72ffd))

#### accept numeric query filters on human accepted-finding reads ([`487aa2b`](https://github.com/waterworkshq/orcy/commit/487aa2b626b8dc7119831e53baf25db61f961f46))

- The human accepted-finding route validated `limit` and `maxAgeSeconds` as raw numbers, so the documented numeric query values were rejected with a 400 type error on every normal HTTP request. The schema now coerces them from the URL string like the neighboring agent route, keeping the same integer bounds, the omitted-value defaults, and the existing typed validation response for invalid, fractional, out-of-range and repeated values. A new integration test drives the real route with authenticated requests over timestamped fixtures and covers both filters, the other filter controls and the unchanged authorization behavior.

#### parse the accepted-finding query numbers as strict integers ([`872b34b`](https://github.com/waterworkshq/orcy/commit/872b34b4b22a72d02f92b422358dd47544141c55))

- The coerced numeric query params accepted values that are not plain decimal integers: `Number()` rounds "1.0000000000000001" to 1 and reads "0x10" as 16 before the integer and bounds checks run. The schema now parses the raw query string as a decimal integer, and the max-age filter is capped at ten years — the same ceiling the MCP tool applies — so an out-of-range value is a typed 400 instead of an invalid-date 500 in the service. The test signs with a per-run key rather than a committed secret literal.

#### preserve wiki drafts during page creation ([`c0e9e41`](https://github.com/waterworkshq/orcy/commit/c0e9e411e9470f848a777912eaf4e86890d72023))

#### load complete wiki page details after creation ([`82be2d9`](https://github.com/waterworkshq/orcy/commit/82be2d984a3111b8a02a521cb54e417c6bdd6fa2))

#### refresh initial wiki reads after saving drafts ([`c11b335`](https://github.com/waterworkshq/orcy/commit/c11b335b40acba050d7b111ac1b5cc899339fb3a))

#### persist disabled anomaly detection settings ([`a485ff3`](https://github.com/waterworkshq/orcy/commit/a485ff3cd79a9135c71ad8ec3f73f8065aa58d7b))

#### ignore hidden anomaly drafts when disabling ([`7745c44`](https://github.com/waterworkshq/orcy/commit/7745c442eae0e4153b011dff48534789cf9f787f))

#### preserve valid anomaly settings when disabling ([`26affba`](https://github.com/waterworkshq/orcy/commit/26affba5bb6d5a24a7352df65bd7c4e92b59c0ab))

#### reject unsafe anomaly threshold drafts ([`82513cb`](https://github.com/waterworkshq/orcy/commit/82513cbd2b066f65f7fca3b8d328692ebdd5015f))

#### parse anomaly numeric drafts consistently ([`bbff570`](https://github.com/waterworkshq/orcy/commit/bbff5709e2f3a2dd66c70b3558f1843596b52046))

#### wait for detached daemon readiness ([`a49b306`](https://github.com/waterworkshq/orcy/commit/a49b30682db2f32e6f16c698882cd72af822cf6c))

#### reserve daemon startup during recovery ([`0b8d07c`](https://github.com/waterworkshq/orcy/commit/0b8d07c9f96e479d87d5aea396ebe97a8996f88b))

#### coordinate daemon startup ownership ([`843a2ea`](https://github.com/waterworkshq/orcy/commit/843a2ea328d36fe55461ec77403afdb506f30acd))

#### recover owned startup lock after timeout ([`f484fe6`](https://github.com/waterworkshq/orcy/commit/f484fe62edbcb04eca14154ac42fa4092dcf38de))

#### preserve startup lock acquisition outcome ([`8815c0b`](https://github.com/waterworkshq/orcy/commit/8815c0b0e0535ed07e4a25bafb4b8a916feedc01))

#### honor audit event pagination controls ([`bff2b29`](https://github.com/waterworkshq/orcy/commit/bff2b296a33d6b45ee2a7574689056bd07610e3f))

#### apply audit filters before pagination ([`057d82e`](https://github.com/waterworkshq/orcy/commit/057d82e3b82e65ee798bcd6bdffd2147aae9afe7))

#### surface partial audit exports safely ([`0e6bcb9`](https://github.com/waterworkshq/orcy/commit/0e6bcb9ef6fcac1594072190a7ca197701820617))

#### clarify audit export warnings ([`a40cdb5`](https://github.com/waterworkshq/orcy/commit/a40cdb57d8bb11bada0d21d8a5d3b41fc6f64061))

#### retain pending daemon actions on refresh ([`c0b6817`](https://github.com/waterworkshq/orcy/commit/c0b6817c5665bac898536c31c58f4de0c3483427))

#### validate daemon credentials before recovery ([`4ac3fbc`](https://github.com/waterworkshq/orcy/commit/4ac3fbc79f2f85685deeb8140116d95edd77ef79))

#### let the daemon setup wizard retry detection after zero CLIs ([`7dcaa01`](https://github.com/waterworkshq/orcy/commit/7dcaa0113d8ae13c43036bd9546facfdf19ad9a9))

- Detection that returns no CLIs moved the wizard to the Configure step, where registration was disabled and no Detect or Back control existed. The dialog is kept mounted by AgentPanel, so closing and reopening left the operator in that unusable empty state.

- Keep the wizard on the detect step when nothing is detected, so the operator can install a CLI and run detection again in the same workflow. Also retire an in-flight detection when the dialog closes or a newer detection starts, so a late response cannot move the wizard forward.

#### keep daemon registration disabled while a registration is in flight ([`0ec42d4`](https://github.com/waterworkshq/orcy/commit/0ec42d4c4656166bb64fb7c56b835e740c005caa))

- Closing the setup wizard cleared the shared busy flag, which re-enabled the Register Daemon button on reopen while the registration request was still pending, allowing a second registration of the same daemon.

- Track detection and registration progress separately so closing the wizard retires only the detection request.

#### count only distinct new deliveries in the admin clearance receipt ([`a57fcc9`](https://github.com/waterworkshq/orcy/commit/a57fcc98c76996ce30d642f074df02019cd5046f))

- The admin clearance service incremented its `cleared` count after any successful call to its internal helper, even when the delivery was already cleared and the helper made no change. A repeat clear reported one, and a request naming the same eligible delivery twice reported two transitions while changing one row.

- The count now comes from the write itself. The clearance transition applies the same statement-time terminal predicate the recipient writers use, so an already-cleared delivery is never re-transitioned, only one of two racing transitions applies, and the count reports the transitions that actually happened. The event history summary is written only when a transition occurred, so a repeat leaves the persisted rows untouched.

- Scope is the count: access policy, payload handling, and channel-attempt scheduling are unchanged — the admin path still does not cancel channel units (#323 stays open).

- Verified through the served administrator route with synthetic fixtures and outbound fan-out disabled: the first eligible clear reports one, an exact repeat reports zero with the persisted state preserved, duplicate ids report one transition, and a mixed eligible/ineligible/unknown request keeps the established per-id errors and the route's admission outcomes.

#### keep a committed clearance counted when the summary write fails ([`c281a0c`](https://github.com/waterworkshq/orcy/commit/c281a0ceae0be3fa2f43392f325020cdb36e0dca))

- The transition is committed before the event history summary is written, so the summary step sits on the far side of a commit boundary. Its read was outside the best-effort catch, so a failure there escaped to the caller and dropped the count of a transition that had already happened: the receipt reported zero while the row was cleared.

- `processClearance` now returns the outcome — whether the transition happened, plus any failure raised after it. The admin and scheduler callers count the committed transition and report the failure alongside it, so a summary failure no longer contradicts the persisted state.

- A failure of the transition itself still leaves the row untouched and stays uncounted. No transaction changes: the transition and the summary remain separate writes, as before.

- Verified with narrow synthetic failure controls on the event lookup and on the transition itself, across both the served administrator route and the scheduled sweep: a committed transition with a failing summary lookup counts one and reports the failure; a failing transition counts zero, reports the failure, and leaves the row untouched.

#### report a failed clearance summary write instead of swallowing it ([`7e04a92`](https://github.com/waterworkshq/orcy/commit/7e04a9261d7d59e32b1e84b47ed179af3fe5bcf0))

- The outcome contract says a failure after the committed transition is reported, but the event history summary write still had its own inner catch, so a summary-write failure vanished from the receipt: the delivery counted as cleared with no diagnostic at all.

- Both the summary lookup and the summary write now flow through the outer catch. Either failure keeps the committed transition counted and reports the failure, so the receipt never contradicts the persisted state.

- Verified with a narrow synthetic failure control on the summary write: RED before (the failure was absent from `errors`), GREEN after.

#### report a clearance failure whose message is empty ([`1d3668f`](https://github.com/waterworkshq/orcy/commit/1d3668f9ae7eddf30715130e0fe8e7192ef7d33b))

- The outcome's error was checked for truthiness, so a failure carrying an empty message was dropped from the receipt entirely — the failure vanished while the transition still counted. The other error paths on these routes push the message unconditionally, so the empty one belongs in the receipt too.

- The check is now for presence rather than truthiness.

- Verified with a narrow synthetic failure control that throws an empty message: RED before (the failure was absent), GREEN after.

#### keep the event lookup ahead of the clearance transition ([`a7dca6f`](https://github.com/waterworkshq/orcy/commit/a7dca6fb1c50138558d694257e272c068a61c6a4))

- The transition was moved ahead of the event lookup, which inverted the established order: a failed lookup left the delivery cleared with no history summary, and a retry could not recover it because the terminal guard refuses a second transition.

- The lookup is a read that writes nothing, so it belongs ahead of the transition, as it was before. It is now back there: a failed lookup leaves the delivery live with no summary recorded, and a later attempt can still clear it and record its history.

- The history summary stays written after the transition. The transition is committed by then, so a failed summary write cannot un-commit it: the transition still counts and the failure is still reported.

- The two failure kinds are now distinct and both truthful:

- lookup failure  -> nothing written, delivery live, retryable, count 0 - summary write failure -> transition stands and counts, failure reported - transition failure -> row untouched, count 0, failure reported

- No transaction was introduced: the lookup writes nothing, so ordering alone keeps the two apart.

- Verified with narrow synthetic failure controls on the event lookup, the summary write and the transition, across both the served administrator route and the scheduled sweep: RED before (4 failing), GREEN after.

#### preserve the Mission deadline on an unrelated edit ([`f926ff9`](https://github.com/waterworkshq/orcy/commit/f926ff94190204f8b38f4f2fd5434f6a2d5edbd7))

- Editing a Mission's title changed its deadline. The edit mapper sliced the stored UTC instant into the zone-free datetime-local field, and the update mapper then read that text back as local time, so the saved deadline moved by the browser's UTC offset on every save.

- The deadline is now authored in the browser's local time: the draft shows the stored instant as local wall-clock text and the same text is read back as local time, so display and saved instant agree. A deadline the user never touched is left out of the PATCH, so the server keeps the stored instant exactly, down to its precision; an edited deadline is sent as the chosen wall clock and a cleared one as an explicit null.

- The served PATCH contract is unchanged — an omitted dueAt was already left alone by the route — and is now covered by an API test.

#### use the server's own JWT secret and scope the null-clearing docs ([`fff0c44`](https://github.com/waterworkshq/orcy/commit/fff0c44d012921e1470c4dadbd5f22474d1722b3))

- Address two review findings on PR #422:

- The deadline test hardcoded the dev JWT secret; it now signs with   getJwtSecret(), the same resolver the route's verification uses, so the   token and the check can never drift apart. - The API doc said "send an explicit null to clear a field", which is only   true of the nullable fields; the non-nullable ones reject null and take   their own empty value. Name which fields are nullable and say what the   rest take instead.

#### omit null triggerEventId in AutomationTab default simulation ([`36bad02`](https://github.com/waterworkshq/orcy/commit/36bad023f255ce6b43c41cf06c51aa0fff37e913))

- Send an empty payload from AutomationTab's default Simulate action instead of triggerEventId: null so requests satisfy the human simulation route schema, type the UI simulate client input/result against shared types, clear stale simulation output on error, and cover the mounted UI-to-Fastify crossing and human route contract with regression tests.

#### guard out-of-order simulation updates and clean test keys ([`ecaca8d`](https://github.com/waterworkshq/orcy/commit/ecaca8d050a43cffaa0fc7db44fb2a25155f3912))

- Ignore stale simulation settlements via a request-id ref in AutomationTab, re-export SimulateAutomationRuleInput from the UI types barrel, and generate ephemeral per-run JWT signing keys in the simulation tests.

#### route Habitat reads through the served /habitats paths ([`6e90599`](https://github.com/waterworkshq/orcy/commit/6e90599a540d886c45a5e6041b049e0e8d1b20ae))

- list, find, get-settings, summary and metrics still called the retired /api/boards routes, so a valid agent got 404 from all five. Align them with the registered Habitat routes on the CLI's existing /api prefix. The search term, summary options, JSON output and error handling are unchanged.

- update-settings keeps its path: its served destination is human-only, so moving that write needs an agent auth contract of its own.

#### scope dashboard activity to selected filters ([`e7b08d1`](https://github.com/waterworkshq/orcy/commit/e7b08d16a6bce65889ab97aa2bd47e45c569da28))

#### clarify dashboard metric scopes ([`8b61a3a`](https://github.com/waterworkshq/orcy/commit/8b61a3a7cdd83a16d070c07fb81bdee463cc288a))

#### enforce deadline on successful response bodies ([`5462757`](https://github.com/waterworkshq/orcy/commit/5462757af5302ee867e9ddff041f6c740fd23b70))

#### distinguish failed Teams reads from empty states (#287) ([`c150563`](https://github.com/waterworkshq/orcy/commit/c150563395f24a22c8892333658eb3349819c65f))

#### show connectivity state on paused empty Teams refreshes ([`e7342cc`](https://github.com/waterworkshq/orcy/commit/e7342cc5d63e7016b485972f1d1f273f27470d19))

#### show task rejection feedback ([`9fc120c`](https://github.com/waterworkshq/orcy/commit/9fc120c5881559736b975a72152951ab1d6765f2))

#### allow scrolling stacked task details ([`abe50a5`](https://github.com/waterworkshq/orcy/commit/abe50a59b4ba4cf825dd7d23438b1ae8281edbcc))

#### distinguish unavailable learning loop reads ([`4e8db2a`](https://github.com/waterworkshq/orcy/commit/4e8db2aa5fc76b683f474c708161871b146a6deb))

#### guard wiki editor until page loads ([`df18de8`](https://github.com/waterworkshq/orcy/commit/df18de89e4b591abaa1d820421c4619752f30cab))

#### handle paused wiki page reads ([`c8744af`](https://github.com/waterworkshq/orcy/commit/c8744af93af661dc79211612418d086d6dfde4b4))

#### exit unavailable wiki editor to browser ([`14e5a59`](https://github.com/waterworkshq/orcy/commit/14e5a59f0a5a6cf4f893de7106f75fb4576f7a3b))

#### offer only eligible Missions in the Add Task picker ([`68cbc4f`](https://github.com/waterworkshq/orcy/commit/68cbc4fcd14fbb2db422ddcfe6ea66975439fc09))

- The Habitat Add Task picker listed every non-archived Mission, including completed and failed ones, so an operator could fill in a Task and only learn on submit that it cannot be published. The picker now offers only Missions whose status still accepts a Task, explains why none can when every Mission is terminal, and applies the same rule to the local submit check. An attempt that already holds a key stays bound to its original Mission, and the server remains the authority for a Mission that went terminal after selection.

#### re-read the Habitat inventory when the Add Task picker opens ([`5b59567`](https://github.com/waterworkshq/orcy/commit/5b595674ce40334543866d647979a7da71700f53))

- The picker now hides Missions by the status the board holds, and that copy can be stale. A status change made while the stream was down is not replayed, and the Habitat detail is not re-read on window focus, so a Mission reopened elsewhere could stay hidden, with the form saying no Mission can accept a Task. The form now invalidates the Habitat detail query whenever the picker opens, so eligibility is decided against a fresh read. The server stays the authority when that read fails.

#### recover invalid dashboard habitat scope ([`3231147`](https://github.com/waterworkshq/orcy/commit/323114784cad58af4ccce3666b3cfddf02fb518b))

#### preserve task metadata update receipt on failed name lookup ([`9c5f356`](https://github.com/waterworkshq/orcy/commit/9c5f3562db115fadded7cd29ec05b1c98ee67e20))

#### reject missing task update receipts ([`58b5dfa`](https://github.com/waterworkshq/orcy/commit/58b5dfadbe9e40609efc413d4c8c05abc075803e))

#### return 400 on ambiguous legacy import comment titles ([`e217246`](https://github.com/waterworkshq/orcy/commit/e217246fe2c2c4fe4fb605af67cff212698cd3c9))

#### bound sanitized ambiguous title preview within cap ([`4d98a8a`](https://github.com/waterworkshq/orcy/commit/4d98a8acaa708602e00fc8ad22e1e1ddc0f99d15))

#### guard habitat metrics access ([`495bfd6`](https://github.com/waterworkshq/orcy/commit/495bfd6f2a3c4d62976450580961509b814e0a83))

#### give the handed-off installer and installed runtime a real dependency closure ([`1341dab`](https://github.com/waterworkshq/orcy/commit/1341dabc83d4f519e5e9f302c4f10c3aba49a340))

- The bootstrap copied only the installer's built files outside the workspace it was built in, so the copy failed on its first import and never reached the wizard; it now deploys the built installer package, production-only, through the same source-pinned pnpm — carrying the dependency graph the workspace lockfile resolved, workspace packages included — and swaps it in only once its entry point exists, so a failed deploy leaves a previous installer in place and exits non-zero naming the cause instead of printing a completion banner before the wizard has run. The wizard handed the destination manifest the selected components' workspace-protocol dependencies, which the pinned pnpm rejects outside a workspace, and copied no workspace packages beside them; it now installs registry dependencies only, for the components and the workspace packages they load, followed transitively through either dependency section, repairs the workspace specs an earlier installer left in that manifest, and copies the workspace packages next to the components without journalling them, so manifest ownership is unchanged. An unbuilt or misnamed workspace dependency fails the install before anything is installed or copied, a pinned-pnpm failure now reports pnpm's own diagnostic or the spawn error, and an opt-in end-to-end test runs the real bootstrap, build, wizard, and installed API and MCP entry points against a disposable destination.

#### let the interactive wizard read its answers from the piped bootstrap ([`c782cbf`](https://github.com/waterworkshq/orcy/commit/c782cbf9ba82c3a03daf69c40607a69f457757e3))

- The documented `curl … | bash` leaves the installer a drained pipe as stdin, so the interactive wizard printed its first question and exited 0 having installed nothing. The bootstrap now hands the installer the terminal when one exists, and a wizard started without an interactive stdin exits non-zero with a non-interactive command that runs this very entry point, since no `orcy-install` shim exists yet.

#### make installer promotion recoverable and keep pnpm output out of failure reports ([`0e26e07`](https://github.com/waterworkshq/orcy/commit/0e26e07dfdceb7d71d3d8f26ffbd26f9d49c87af))

- Review follow-up to the dependency-closure change. The bootstrap deleted the previous installer before moving the staged one into place, so an interruption or a failed move left none; the staged copy is now deployed beside the active one and takes its place only once its entry point exists, the previous installer is moved aside and put back when the move fails, a previous installer left moved aside by an interrupted run is restored before anything else can fail, and the backup is deleted only after the promotion succeeded. A pinned-pnpm failure reported the captured output verbatim; it now reports the exit status or spawn code and pnpm's own ERR_PNPM_* identifier, with a pointer to re-run the command, because that output can carry credential-bearing URLs and whatever a lifecycle script printed. The headless wizard error names this module's own file rather than argv, which is undefined when node runs from a string or stdin.

#### serialize bootstrap runs and restore an interrupted handoff before anything fallible ([`efa3133`](https://github.com/waterworkshq/orcy/commit/efa3133d9e54a18fe6c3e182d08a4e08b759b3a7))

- Review follow-up. Two bootstraps for the same user raced on the staged installer and its promotion, and a move into a directory recreated by the other run could nest the staged copy while reporting success; the bootstrap now takes a per-user lock — the exclusive creation of a file holding its PID — before it touches anything, refuses to run while a live process holds it, takes over one left by a run that is gone, and releases it at the handoff and on failure. An installer left moved aside by an interrupted promotion was restored only after the download, install and build, so a failure in any of them still left none; it is now restored first. The command a pinned-pnpm failure suggests re-running now names that working directory, shell-quoted, so a retry cannot act on whatever project the user happens to be in.

#### hold the bootstrap lock through the installer and never take a lock over ([`d1511ac`](https://github.com/waterworkshq/orcy/commit/d1511acdba8bb9c6a8277a99edf1c5a81ab30171))

- Review follow-up. The bootstrap lock was a PID file, taken over automatically when its owner looked gone and released before the installer started. Reading the PID and removing the file were separate steps, so two runs could each remove a lock the other had just acquired, and a run interrupted between creating the file and writing its PID left one that looked stale; releasing before the handoff let a second bootstrap rebuild the source tree under a running wizard. The lock is now a directory, created atomically: a run that finds it stops before it touches anything and is told which lock to remove by hand if no run is active, it is held until the installer has exited — on success, failure, Ctrl-C or a termination request — and it is released only by the run that created it, which recognises the directory it made. The installer runs in the foreground instead of through `exec`, so its exit status becomes the script's. A previous installer's backup that cannot be cleared now stops the promotion with the working installer untouched and names the backup to remove, and one that cannot be deleted after the promotion no longer keeps the new installer from running.

#### hand off under a signal-aware supervisor and tie the bootstrap lock to an owner marker ([`b4aadb8`](https://github.com/waterworkshq/orcy/commit/b4aadb8082f557a77b6305011a85f062dad82fd6))

- Review follow-up. The bootstrap lock was recognised by its directory's inode, which a replacement directory can reuse, so its release could remove a lock another run had just taken. The installer also ran as a foreground child of the script: a signal sent to the script's process was deferred until the installer exited on its own, and an interruption before the handoff exited with the status of whichever step had just finished — 0 when that step had succeeded. The lock directory now holds its run's PID, and the lock is released only when that marker is the one in the directory and it is the only thing left in it. At the handoff a small supervisor takes the script's process: it passes SIGINT, SIGTERM and SIGHUP on to the installer, releases the lock once the installer has exited, and exits with the installer's status, or 128 plus the signal number when the run was cancelled — never 0 for a cancelled run. Before the handoff, those signals end the run with 130, 143 and 129 once the step in the foreground has exited.

#### stop the installer's build processes before releasing the bootstrap lock ([`e2ffeb0`](https://github.com/waterworkshq/orcy/commit/e2ffeb09e93f2561001879833948593412a84d86))

- Review follow-up. The supervisor passed a stop signal on to the installer only, and released the lock as soon as the installer had exited. The installer runs its builds through blocking child processes, which outlived it and kept working in the shared source tree: after a SIGTERM to the bootstrap's PID, twelve of the thirteen processes below it were still running when the lock was released. A stop now ends every process below the installer first — listed from `ps`, deepest first, with a bounded number of passes for anything started in between — and only then the installer itself. A cancelled run always exits with 128 plus the number of the signal that cancelled it.

#### run the install as one process group so a stop leaves nothing behind ([`22d7ca2`](https://github.com/waterworkshq/orcy/commit/22d7ca26e8297e50a0a800625b3922501daf0a7e))

- Review follow-up. The supervisor stopped a run by walking the installer's process tree with ps. A snapshot could miss a worker or name a reused PID, and a missing or failing ps released the lock over processes still building.

- The installer now runs in a session of its own, so everything it starts is one process group. A stop is a single signal to that group, sent only while the installer is unreaped — its PID is the group's number, so the group can be no one else's — and the lock is released only once nothing of the group is running. Zombies are told from live processes through /proc, which is read to look and never to signal by, so an init that never reaps does not keep the lock. If something of the run is still running after the installer has exited, the lock is kept and named for removal.

- The installer keeps this process's stdio and, owning no terminal, reads it without job-control stops. Ctrl-Z and resume are passed on, the stop as SIGSTOP, which an orphaned group cannot decline.

- The supervisor is a quoted heredoc, and the suite parses it as a program: `sh -n` alone accepted a broken one.

#### anchor the install's process group so a late stop still reaches what is left ([`5ab3f12`](https://github.com/waterworkshq/orcy/commit/5ab3f12940000ce8e34fa2f61b2d94751d40c45e))

- Review follow-up. The installer led the install's process group, so once it was reaped the group's number could be anyone's and nothing was signalled any more: a stop asked for while the supervisor waited on a surviving worker did not reach it, and resume no longer reached workers stopped earlier.

- The installer now runs under an anchor: the group's leader, which reports the installer's exit and stays until the run is over. The group can be signalled at any moment until then, and never by a number that might have been reused.

- Liveness could be read wrong. The /proc line was parsed with `.*`, which a newline in a process name breaks; an unreadable entry counted as absent; and one look could miss a process forked while it was taken. The line is now parsed from its last parenthesis, anything /proc cannot vouch for counts as running, and the lock is released only on two clear looks in a row.

- A stop freezes the group before it kills. A stopped process cannot fork, so the kill also reaches a worker that was being forked as an earlier signal was delivered.

#### tell a finished install from a kept lock where there is no /proc, and tighten its tests ([`150e2a8`](https://github.com/waterworkshq/orcy/commit/150e2a86b1aa8b3c2a807e98c295b9c87748a4ee))

- Review follow-up. The anchor is a live member of the install's group, and without /proc nothing could tell it from a surviving worker: on macOS and the BSDs every install would have waited five seconds, kept the lock and exited 1. Where there is no /proc, ps now stands in, for looking only. With neither, the run still fails closed.

- The tests follow the review. Input is typed only once the installer has the terminal in raw mode and says so. The orphaned-worker fixture is a real orphan, its parent reaped before the stop. The subreaper test never signals process group 0. A terminal scenario that never ends is closed rather than left to hang.

#### look only at this user's processes, bound the ps fallback, and pass Ctrl-\ on ([`ac071fc`](https://github.com/waterworkshq/orcy/commit/ac071fc8b804d3b4f08a78b3e5f01188a97f6137))

- Review follow-up, with two regressions of the anchor found while re-reading it.

- Where /proc hides other users' entries (hidepid=1), one unreadable unrelated process made the whole scan unknown, so a finished install kept its lock. The scan now goes by the directory's owner: a process of another user is not one this run started, and is not opened. What is this user's and still cannot be read counts as running, as before.

- The ps fallback is bound to a second. A listing that hung blocked the supervisor's event loop, and a stop that had already frozen the group never reached its kill. With ps silent, the run still ends and fails closed.

- Ctrl-\ is a termination request again. In a session of its own the install no longer got the terminal's SIGQUIT, so only the supervisor died and the install ran on.

- The anchor no longer outlives a supervisor that was killed outright: once the install has ended and no supervisor is left, it leaves by itself.

#### confirm an emptied group past the deadline and look less often while waiting ([`087a9cf`](https://github.com/waterworkshq/orcy/commit/087a9cf837f6cb2465ffb7a5ff2c56b6732f83db))

- Review follow-up. A group that emptied in the last moment before the deadline was seen empty once, never a second time, and cost a lock. A first clear look is now confirmed even past the deadline. The looks grow apart while nothing changes, in both the wait and the freeze, instead of scanning every 20 ms.

- The scan reads every process first and asks whose an entry is only when it is denied, so a process of this user's behind a root-owned directory is still counted rather than skipped.

- The test now pins that the awkwardly named worker really carries a newline in the kernel's own record.

#### trust only a /proc that shows the supervisor itself, and make the bootstrap suite runnable off Linux ([`460d468`](https://github.com/waterworkshq/orcy/commit/460d468ce452e4116fa50e94a8fb10c14b0bd8fc))

- Review follow-up. A /proc that is mounted but does not list this very process showed nothing of the install, and the lock was released over a surviving worker. The scan now vouches for itself first: a listing without this process in it counts as unknown, and the lock is kept.

- In the hermetic suite the failing ps stub is Linux-only now. Where the script has no /proc to look at, ps is what it looks at, so there the real one stands in — or no run would ever end, and every scenario would keep its lock. The anchor lookup reads ps output as records rather than lines, so a ps that prints the anchor's embedded newlines still finds it.

#### keep the bootstrap's lock while any process of the run is still at work ([`931ff24`](https://github.com/waterworkshq/orcy/commit/931ff24fe92ce9b0a51053284de1e97d1b70a9b4))

- The lock was released by the shell as soon as the steps before the installer had ended, by failure or by interruption, with no regard for workers those steps had left behind. A build that left one and a staging that then failed gave the lock back while that worker was still writing into the source tree, and a second run deleted and extracted the tree under it. Download, install, build, staging, promotion and the installer now all run in the run's own process group under the supervisor, which lets go of the lock only once the installer has exited and nothing of the run is running. The terminal is opened in the calling shell's session, where /dev/tty still resolves, and handed to the installer alone.

#### keep mounted Habitat Activity feed live via SSE ([`df65834`](https://github.com/waterworkshq/orcy/commit/df6583490d03209a93e6ff5cc01801bd78b4ee33))

#### constrain habitatId SSE path segment ([`a745076`](https://github.com/waterworkshq/orcy/commit/a745076fc9c60268eab8293348bc2254ef63d3dd))

#### honor habitat export section selection ([`b4d0bfe`](https://github.com/waterworkshq/orcy/commit/b4d0bfebafe069ec0a09300f7222ec9d185f9373))

#### clarify partial habitat exports ([`b3d37be`](https://github.com/waterworkshq/orcy/commit/b3d37befcaa09a0dc827a612c7a2aa3fc9c4e7c4))

#### warn about standalone comment exports ([`eba4099`](https://github.com/waterworkshq/orcy/commit/eba4099a1b360815ba3263324c3aae78285c0801))

#### keep General Habitat settings open on save failure ([`89f7b8e`](https://github.com/waterworkshq/orcy/commit/89f7b8ed51f84ba423ba27e14e19b6a75653070d))

#### preserve failed General settings draft across other-tab saves ([`b9ead17`](https://github.com/waterworkshq/orcy/commit/b9ead172a60f121739b727ce41551598c3314adc))

#### fence Habitat settings dialog close actions to initiating instance ([`8c2ae63`](https://github.com/waterworkshq/orcy/commit/8c2ae63457e67221e29910c1983a3757a63585a0))

#### keep failed General draft protected while retry is pending ([`fe9a9ae`](https://github.com/waterworkshq/orcy/commit/fe9a9aea968342f0e440bea46e4038614e22f45e))

#### read live failed-draft state on other-tab completion ([`bde2475`](https://github.com/waterworkshq/orcy/commit/bde2475d4c2829fcf6f2ccf0e6f79dacca4b5646))

#### read top-level repository on GitHub workflow_job webhooks (#320) ([`9e67ad2`](https://github.com/waterworkshq/orcy/commit/9e67ad28759f19bc7c5c7d755a783e525a1b4c1e))

#### validate workflow_job status and completed conclusion ([`5a994b6`](https://github.com/waterworkshq/orcy/commit/5a994b6d90963ed8dfe69f4b43a8900a1b3d2aa6))

#### bind CI/CD webhook handling to authenticated habitat scope ([`d92bbff`](https://github.com/waterworkshq/orcy/commit/d92bbff03f636285407a637d60b4373f68dcc119))

#### scope pipeline lookup by habitat ancestry and require habitat scope ([`8dd606d`](https://github.com/waterworkshq/orcy/commit/8dd606d50e174094efa7c53cb85149004b69c989))

#### include taskId in scoped pipeline event lookup ([`4750d6d`](https://github.com/waterworkshq/orcy/commit/4750d6dc35ea7fb78140f1c4e25a7b241f1e92a8))

#### handle null head_branch on tag jobs and cover GitLab CI habitat scope ([`010a6a0`](https://github.com/waterworkshq/orcy/commit/010a6a08757b328f73003203b842d4a063536e5d))

#### validate workflow_job status, conclusion, and head_sha before null head_branch return ([`1715a2c`](https://github.com/waterworkshq/orcy/commit/1715a2cb9091d35c20f76d8fe0bf5727a840f121))

#### widen GitHubWorkflowJobEvent.workflow_job.head_branch to string | null ([`42f6c45`](https://github.com/waterworkshq/orcy/commit/42f6c4546cf9b21171ca18480148295e3f6b0062))

#### reconcile activity after stream reconnect ([`2e11b61`](https://github.com/waterworkshq/orcy/commit/2e11b614d7164361526bae95aa1030ddf4b53b7c))

#### reconcile cached activity filters on reconnect ([`9e6cbd2`](https://github.com/waterworkshq/orcy/commit/9e6cbd297eaf67e061b4a3348544de8752450386))

#### process live notification occurrences after buffer rotation ([`5e93d48`](https://github.com/waterworkshq/orcy/commit/5e93d48d74bd17a4bb7f891c665497c78949ad8e))

#### separate habitat signals controls ([`49041e9`](https://github.com/waterworkshq/orcy/commit/49041e9fd73cc7ee5942cfa992f3c2949a063876))

#### compare overdue scan deadlines as instants ([`199b623`](https://github.com/waterworkshq/orcy/commit/199b6238d009b4ba8ce2a1bdfe526d3773104751))

- Compare Mission due dates and SLA deadlines with julianday() against the current instant in the scheduled overdue scan. The text comparison against SQLite's space-separated clock sorted every same-day ISO deadline after it, so an elapsed Task got no overdue event until the date changed. Eligibility, the OR across deadlines, the event payload and per-Task deduplication are unchanged; an empty stored deadline no longer counts as elapsed.

#### read compact-offset deadlines in the overdue scan ([`7a56780`](https://github.com/waterworkshq/orcy/commit/7a56780c0d0196234d2629e46d660c9821a8321c))

- Give a stored compact `±HHMM` offset its colon before `julianday()` reads a Mission due date or SLA deadline in the scheduled overdue scan. SQLite's date parser accepts only `±HH:MM`, and the import routes persist the compact form verbatim, so those deadlines had stopped counting as elapsed. Anything SQLite still cannot parse, offsets out of range included, stays excluded, and the comparison remains a strict less-than.

#### reconsider overdue rules once their threshold is reached ([`4632669`](https://github.com/waterworkshq/orcy/commit/4632669ac68c3c7d98edd37aae6b203bab259b07))

- A `task.overdue` rule with an `overdue_by` threshold is evaluated when the event arrives, which is now about a minute after the deadline, and the per-Task deduplication keeps that event from coming back, so the rule never ran. Park such a rule while its threshold is unmet and attempt it once through the canonical lifecycle when the threshold is reached, without publishing `task.overdue` again and without touching rules that have no threshold. The scheduler runs the pass every minute, one pass at a time, and a parked rule is dropped when its rule, Task or deadline is no longer eligible.

- Read the stored deadline in the `overdue_by` condition the way the overdue scan reads it: a timestamp without an offset is UTC, so a legacy SQLite timestamp no longer moves by the host's offset.

#### keep overdue threshold waits correct after edits and failures ([`49a5b8c`](https://github.com/waterworkshq/orcy/commit/49a5b8cb44355d5b1a5428938f652cfa3352e5bc))

- Three fixes to the reconsideration of `task.overdue` rules that wait on an `overdue_by` threshold.

- A rule edited while its wait is parked is evaluated against its current condition at the next pass, so a lowered or removed threshold no longer waits for the one it parked with, and the lifecycle parks the rule again if it is still waiting. A wait that a newer overdue event replaced is dropped, so an occurrence that already ran is not run again.

- An attempt that throws no longer strands its wait or stops the pass. One that threw before the lifecycle reserved its run row applied nothing and is tried on the next pass; one that threw after it started may have left effects behind and is not retried. A pass visits only the waits parked when it began, so a requeued wait is not revisited in the same pass.

- The stored-deadline reader builds the instant for the written year, so December 31 at 24:00 rolls over to the next year and a February 29 in years 0-99 is read as the leap day it is, as SQLite reads both.

#### schedule overdue threshold waits for when they can hold ([`053c87c`](https://github.com/waterworkshq/orcy/commit/053c87c3b558687adc0e2406bd96c7ad4fac669e))

- An `and` condition was parked for its earliest threshold, so the pass attempted the rule before every threshold was met. Each such attempt is admitted against the rule's hourly budget, so a rule could be rate limited by the time all its thresholds were met. Park an `and` for its latest threshold and an `or` for its earliest, through nesting and `not`; a condition no threshold can make hold is not parked at all.

- Tell overdue occurrences apart by counting the event runs recorded for the rule and Task, instead of taking the newest by `startedAt`, which keeps milliseconds only and cannot order two runs of the same tick. The same count fences a retried attempt: it reserved a run row when one more run is recorded than when it began.

- A pass reads each rule once and looks for a newer occurrence only when a wait is about to be attempted. A cooldown, rate-limit or kill-switch skip at the threshold stays final, as it does for an event.

#### re-read overdue rules and count runs inside the attempt ([`e01e670`](https://github.com/waterworkshq/orcy/commit/e01e6707d45beb3540aebac728fa8e2a02a27723))

- Two fixes to the pass that reconsiders `task.overdue` rules waiting on an `overdue_by` threshold.

- A pass cached each rule for its whole run. With several Tasks waiting on one rule, a rule disabled, edited or deleted while an earlier attempt was running was still handed to the later Tasks. The cache is dropped after every attempt, so a rule is read once between attempts and again for each wait that follows one.

- The run count a pass takes before an attempt sat outside the attempt's error handling, after the wait was removed. A failing count rejected the pass and lost the wait. The count now runs inside it: a failure there means the attempt never began, so the wait is tried on the next pass and the other waits still run.

#### keep a failed read from stopping the overdue threshold pass ([`e65df9c`](https://github.com/waterworkshq/orcy/commit/e65df9ccd7815b1aef7e04638275e1f5505341e8))

- The reads a pass makes before claiming a wait, of its rule, Task, deadline and recorded event runs, sat outside the per-wait error handling. A read that failed left the wait parked but rejected the whole pass, so with a persistently failing first wait every later wait was skipped on every pass.

- Each wait now carries its own boundary. A read that fails is logged, leaves the wait parked for the next pass, and counts as neither an attempt nor an execution: nothing had been attempted for it, so nothing can have been applied.

#### log overdue threshold read failures once per pass ([`434f8d4`](https://github.com/waterworkshq/orcy/commit/434f8d4bcb22f1e80b1dd848276ee1d78a824eb2))

- Isolating each wait let one persistently failing rule read repeat for every Task waiting on the rule and log an error for each, so a broken repository produced one failing read and one error line per parked wait on every pass.

- A rule read that failed is remembered until the next attempt, so a rule is read once per pass however many waits sit on it. Read failures, and attempts that threw before they began, are logged once per pass with the first error and how many waits and rules were hit. An attempt that threw after it started is still logged on its own, since it is not retried.

#### try a failed overdue rule read once more per pass ([`ea177fb`](https://github.com/waterworkshq/orcy/commit/ea177fb96d303548560bdbe155d29affe73cc4da))

- A rule read that failed was remembered until the next attempt, so one failed read left every Task waiting on the rule unattempted for the rest of the pass.

- The read is now tried once more, for the next Task waiting on the rule. A failure that repeats is remembered until the next attempt, so a broken repository still costs a rule at most two reads per pass and one log line for the pass.

### Documentation

#### state the nullable quality template request fields ([`e24882f`](https://github.com/waterworkshq/orcy/commit/e24882f23156d78ed42257f09326cc24eff983fa))

- The request table for `POST /quality/templates` listed `description`, `isRequired`, `items[].description`, and `items[].required` as plain `string` or `boolean`, while the route accepts `null` for them and the error contract says so. The table now gives their types as `string/null` or `boolean/null` and states what an omitted or `null` value stores.

#### state the minimum for the accepted-finding age filter ([`f2c3920`](https://github.com/waterworkshq/orcy/commit/f2c3920046be853f10501770faa2483d063e3c79))

- The route rejects a zero age, so the query table says positive whole seconds alongside the ten-year maximum.

#### clarify audit pagination filter limits ([`783e9b2`](https://github.com/waterworkshq/orcy/commit/783e9b27638ba70ce770f6248ba466ffc4185db9))

#### list audit event filters ([`5e24f7c`](https://github.com/waterworkshq/orcy/commit/5e24f7c7f66fbe0bae0c069454b0f1d4b7626fd3))

#### correct documented sidetracked experience category mapping ([`c00a849`](https://github.com/waterworkshq/orcy/commit/c00a84920115e5ccc0806bd0af69caec9dd85698))

- The Capability register, Testing guide and Troubleshooting guide still described `sidetracked` as mapping to `pitfall` via an obsolete stopgap. Ingestion maps it to `anti_patterns` since v0.20.1, which the Architecture guide already records.

- Updated the three guides to state `sidetracked → anti_patterns` and, in the Troubleshooting guide, to name the "Anti-Patterns" section the skill document renderer actually emits. Runtime, API and the published Skill contracts are unchanged.

#### point ingestExperienceSignal JSDoc at the canonical category map ([`7a1b8a6`](https://github.com/waterworkshq/orcy/commit/7a1b8a6eca986fdab6ba9e11b002a0554e17f71b))

- The JSDoc repeated an obsolete category table that still routed `sidetracked` to `pitfall`, contradicting EXPERIENCE_CATEGORY_TO_SKILL directly above it. Referencing the exported map keeps the comment useful without restating the mapping, so it cannot drift again.

- Comment-only — no executable code changed.

#### name the Domain Knowledge section in the troubleshooting guide ([`142d33a`](https://github.com/waterworkshq/orcy/commit/142d33a6367eec8c91af19594ba7bcda7e8ab0f9))

- The visible-section list named only Pitfalls, Patterns and Anti-Patterns, which implied that surprised/ambiguous signals (mapped to domain_knowledge) would never appear even though the renderer emits them under "Domain Knowledge".

- Addresses the cubic review finding on #375.

#### correct the troubleshooting guide's account of signal placement ([`13f9a9a`](https://github.com/waterworkshq/orcy/commit/13f9a9a4a80755d009b2e77a5e42b6d48ea0c969))

- The guide stated that a signal stays invisible when the skill document lacks the section for its mapped category. That is not how placement works: signals merge by normalized subject and a merged signal keeps the existing cluster's category, and scoring can reclassify a cluster to `pattern`. A `sidetracked` pulse can therefore surface under a section other than "Anti-Patterns".

- The guide now states that the mapping is where a new cluster starts, explains the merge and reclassification paths, and points the reader at the other sections before concluding a signal is missing.

- Addresses the Mira review finding on #375.

#### name the promotion gate in the troubleshooting guide ([`47d8020`](https://github.com/waterworkshq/orcy/commit/47d8020c923f804dfdb2616e0705b4178a2d37ec))

- The skill document is generated from promoted signals only, so an unpromoted signal renders in no section at all. The guide now tells the reader to check the signal's promotedToSkill/strength before looking for it in a section, since promotion requires strength >= 0.6.

#### state the promotion thresholds exactly in the troubleshooting guide ([`f52aa2d`](https://github.com/waterworkshq/orcy/commit/f52aa2dad572642652107ee8cc4f5bb3b7e287da))

- Scoring promotes a signal at strength >= 0.6, demotes it below 0.2, and keeps the existing promoted state in between, so a promoted signal can sit below 0.6. The guide now says so instead of implying a promotion threshold is a floor every visible signal clears.

#### clarify Quality Gates route authorization in the security guide ([`32026db`](https://github.com/waterworkshq/orcy/commit/32026db2d8f92a90bb877a990358a43b62d41b83))

- The Auth Middleware by Route Group row described every Quality Gates route as agent-or-human, which obscured the served boundaries: the Task-scoped checklist and approval routes admit a local actor behind the Task-access guard, template reads admit a local actor, and template authoring is human-only.

#### state the Habitat Templates route policies accurately ([`6a373c0`](https://github.com/waterworkshq/orcy/commit/6a373c07edd4323494cdc5bd621146084e78e37b))

- The security guide described the whole Templates route group as uniformly `humanAuth`. The served declarations in packages/api/src/routes/templates.ts split it: list and usage recording are `local_actor`, create and update are `human`, delete adds the `adminOnly` guard, and apply adds the Mission-access guard.

- Name each route's policy and guard, and record that neither the create nor the update route re-checks Habitat membership and that apply keeps its template-side Habitat check after the Mission-access admission.

- Verified against the served route declarations, the generated route index (unchanged, byte-for-byte) and the route baseline fixture. The adjacent Quality Gates row, runtime authorization and the generated index are untouched.

#### state the admin role requirement for template deletion ([`a1b2173`](https://github.com/waterworkshq/orcy/commit/a1b2173596ceb7a43740f9004b6558732192d55b))

- The API guide described DELETE /templates/:id as needing only a human JWT, while the served route also installs the adminOnly guard. State the admin role, the INSUFFICIENT_PERMISSIONS refusal for a non-admin human, and the default-template refusal that applies to admins too.

- Docs only: runtime authorization, the route registry, the generated route index and SECURITY.md are unchanged.

#### complete habitat templates reference ([`c5572af`](https://github.com/waterworkshq/orcy/commit/c5572af999eb8d12a2382be106a4db45d7976cbd))

- Document local-actor authentication and the habitatId path parameter on GET /habitats/:habitatId/templates, add the POST /templates/:id/usage endpoint (local-actor auth, { success: true } receipt, and 404 response), and document the authorized admin 404 response on DELETE /templates/:id.

#### describe the clearance outcome error precisely ([`54ed850`](https://github.com/waterworkshq/orcy/commit/54ed850571520a474a04dbe63598ccdb3b6b29c1))

- The outcome's `error` is raised around the attempt, not only after the transition: a failure before it leaves the row untouched and is reported uncounted, a failure after it leaves the transition standing and is reported counted.

#### state the clearance write order and its failure outcomes ([`bd185fc`](https://github.com/waterworkshq/orcy/commit/bd185fcffc4a12395e23192c6cd66d7f04e3c569))

- The contract paragraph said the history summary and the `cleared` state are "written in that order", which contradicted the implementation: the event is read first, then the transition is committed, then the summary is written.

- It also left the summary-write outcome implicit. That failure leaves the delivery cleared with no history summary recorded for it — the delivery counts and the failure is reported — so the contract now says so instead of implying a summary always accompanies a cleared delivery.

#### state that a cleared delivery need not carry a history summary ([`b1004ab`](https://github.com/waterworkshq/orcy/commit/b1004abd602dc6275c998a3fb7d69bd8c913f997))

- The contract implied a cleared delivery always has its history summary recorded. Two paths leave it cleared without one: the summary write fails after the transition is committed, and the event row is missing so there is nothing to summarise. Both are verified — the first reports the failure in `errors`, the second reports no error at all, and both count the transition.

- The docs now state the narrower contract the receipt actually provides, and the missing-event path is pinned by a test.

#### describe ambiguous legacy import errors ([`c638e3b`](https://github.com/waterworkshq/orcy/commit/c638e3bf53e3ee6bb38b801ab688d9329bb27815))

#### document CI/CD webhook habitat authentication and receipt shape ([`6f1f5ae`](https://github.com/waterworkshq/orcy/commit/6f1f5ae36dc76e17177ff23477375113ec7b49c1))

#### add v0.50.0 operator notes ([`7d12dc7`](https://github.com/waterworkshq/orcy/commit/7d12dc7f09256c7deb33841b48c3caaf1e83b1b1))

### Tests

#### verify sprint dashboard task counts ([`e99c9a2`](https://github.com/waterworkshq/orcy/commit/e99c9a20a042dbd439de04a56970c2f8e72227c8))

#### check every published Skill cluster key, not only the first ([`d512883`](https://github.com/waterworkshq/orcy/commit/d5128835f5d96cdd406e45a4043043bcbd7fa6a8))

- The documentation guard compared only the first published cluster key with the served normalized form, so a later example could stay wrong while the guard still passed. It now reads every published cluster key, pairs each with the subject or insight it documents, and requires it to equal the normalized form the server returns.

#### pin the published Skill cluster keys without proximity matching ([`a9d0160`](https://github.com/waterworkshq/orcy/commit/a9d01607202fff99209b92e415d33fb0fa2c34f8))

- The guard paired each published cluster key with the nearest subject by line distance, so a key could be validated against an unrelated example's subject. The expectation is now explicit: each guide's published keys must equal, in order, the normalized forms of the subjects it documents, every documented subject must appear in the guide, and the route must return that exact key for that subject.

#### declare the published cluster-key examples before the suites read them ([`c087d66`](https://github.com/waterworkshq/orcy/commit/c087d66cb7d6311fec4e207b78d7ef3640a154de))

- The expectation table was declared after the suite that reads it, which relies on the runner deferring suite collection past module evaluation. It is now declared with the other module constants, so the table is initialized before any suite body can observe it.

#### verify at-risk reason order ([`9ccca2c`](https://github.com/waterworkshq/orcy/commit/9ccca2c59f710d8ad360d9c1935b9cfa9f661062))

#### prove sprint start writer reservation ([`2d700f2`](https://github.com/waterworkshq/orcy/commit/2d700f2901631ad90f6faaa6128f35d1f5db6d5d))

#### retain task metadata worker results ([`97c6160`](https://github.com/waterworkshq/orcy/commit/97c61601b41cc8ed6787d8c84a2935165f5d69e5))

#### cover superseded detection responses in the daemon setup wizard ([`ff623dd`](https://github.com/waterworkshq/orcy/commit/ff623dd74f84a8fcc0ed7a5aed2d78dda7e3b010))

- The retirement test asserted before the released response ran its handler, so it could pass without the stale-request guard. Flush the response first, and add a case where a newer detection is running when an older one resolves.

- Both tests verified RED against a component without the request-id guard and RED when closing stops retiring the pending request.

#### allow for cold Task metadata worker startup ([`4366979`](https://github.com/waterworkshq/orcy/commit/4366979af74990f419471b06b9f33b88f46f78d3))

#### cover Mission deadline preservation across create, edit and the API ([`10c144e`](https://github.com/waterworkshq/orcy/commit/10c144ef394e23949f96607a08f8eaccd0a903bf))

- Adds the focused controls for the deadline fix: a create->edit round trip through the real form and transport in a non-UTC zone, the SLA deadline column surviving an unrelated PATCH, and an API assertion that an omitted deadline is neither rewritten nor reported as a changed field.

#### pin mounted deadline revert and repeated-hour preservation ([`59d8de6`](https://github.com/waterworkshq/orcy/commit/59d8de6e021b5a3b776d2dc64a8a3f2f09f3bfa2))

#### synchronize stale simulation gate before releasing ([`e580a5d`](https://github.com/waterworkshq/orcy/commit/e580a5df65f3f0eb310dcd3a63ada392dcf4ddd0))

- Initialize the deferred release gate before firing the first simulation request and await firstFailureHeld before starting the overlapping request so releaseFirstFailure is always initialized and held.

#### fix dashboard authorization assertion lint ([`d324012`](https://github.com/waterworkshq/orcy/commit/d32401275397d0f553e2940f5892a26717502823))

#### declare dashboard schema test dependency ([`442454d`](https://github.com/waterworkshq/orcy/commit/442454d2481594fc00913b988d439b1a73d9efa8))

#### cover missing habitat metrics response ([`a03d35b`](https://github.com/waterworkshq/orcy/commit/a03d35beb2f090f504fa7a2db8c122b8eeb52651))

#### remove hermetic bootstrap scenario directories after the run ([`4fe4686`](https://github.com/waterworkshq/orcy/commit/4fe4686a1b8b899b73f7e6c2893d41486f727b30))

- Each install.sh scenario built a disposable HOME under the system temp directory and never removed it, and the staging and failure cases added more of them; the file now removes every scenario directory once it has finished.

#### stop the local-source runner check before the build state matters ([`89d4959`](https://github.com/waterworkshq/orcy/commit/89d4959b2bb5f941581ada3c54819731e12c661d))

- The local-source path installs from the real checkout, and the workspace test job builds only @orcy/shared there, so the check that derives the pnpm pin from the repository root fails closed on the unbuilt @orcy/daemon the API's closure needs. It now stops at the runner probes — the calls that do not depend on the checkout's build state — and asserts the pin both probes ran with; the install path after the runner is resolved is the archive path's, covered by the neighbouring checks.

#### keep the shell-quoting fixture side-effect free and require a clean exit ([`3623199`](https://github.com/waterworkshq/orcy/commit/362319993fcb1aa48ac2d73ece066fcf1aedbb2f))

- Review follow-up to the re-run command's quoting tests. The injection fixture no longer contains a removal command — a plain substitution shows the same thing — and the shell round-trip now also requires a zero exit status, so a quoted command that prints the expected text while failing cannot pass.

#### start the deadline test's worker on the installer's own clock ([`4fce70a`](https://github.com/waterworkshq/orcy/commit/4fce70a7749133eb590ccdc57f0d27398d9aa503))

- Review follow-up. The worker's timer began when its Node process had started, while the supervisor's deadline begins at the installer's exit. A slow start could keep the worker alive at the first look past the deadline and fail a correct implementation.

- The installer now hands the worker its last moment, and the worker counts from that: both clocks start on the same event. The test keeps its teeth — without the confirming look past the deadline it fails — and passed six times in a row under sixteen busy loops.

#### count the deadline test's worker from the installer's exit and end it at the deadline ([`b00efd6`](https://github.com/waterworkshq/orcy/commit/b00efd6d2c45fc8d99ca3af21a768d48fe054a22))

- The worker took its start from a moment handed to it before it was spawned, so an installer held up after that could let it end before the supervisor's last look before the deadline, and the test then passed with a supervisor that does not confirm past the deadline. The installer now marks its own exit on its way out, and the worker ends 15 ms past the deadline counted from that mark, so a release can only come through a confirming look. The stop tests' claim that no process-listing tool was run is now stated for Linux alone: elsewhere the script looks with the real ps, which logs nothing.

#### put the deadline test's clock in the test's own hand ([`e9747cc`](https://github.com/waterworkshq/orcy/commit/e9747cc444fc48aa3c7de8fe1fcf8f1bc392e7e3))

- The worker ended by the wall clock, 15 ms past a deadline the supervisor also took from the wall clock, and each look runs late by as long as its own scan took: under 16 busy loops a scan straddled the worker's end in 3 of 16 runs and the test failed, where the worker before it had passed 3 of 10 such runs without exercising the boundary. The scenario's `node` now loads a small preload into the supervisor alone, which tells it the time a file holds, started at the installer's exit. The test lets the supervisor find the group occupied five times, then, in the pause before its next look, ends the worker and moves the clock past the deadline; the release has to come one confirming look later. A supervisor that does not confirm past the deadline keeps the lock, one that releases without confirming ends the run one look too soon, and both fail.

#### end the deadline test's wait for a supervisor that has stopped looking ([`7aa59d1`](https://github.com/waterworkshq/orcy/commit/7aa59d1ef81b017af71eb1de956916b576668eb8))

- `justLooked` waited for the supervisor's next reading of the clock and closed its watcher only once one came. A supervisor that had ended, or had stopped asking, left the promise pending and the watcher open: the test hung until its timeout, and the cleanup in its `finally` never ran. The wait now fails — and the timer, the error listener and the watcher go with it — once the run is over, once no reading has come for 3 s, or on a watcher error.

#### isolate and typecheck habitat controls harness ([`a90f118`](https://github.com/waterworkshq/orcy/commit/a90f118a0bec685068f0d15ad095db60bd9756e5))

### ci

#### run habitat controls keyboard test ([`9d7c2a6`](https://github.com/waterworkshq/orcy/commit/9d7c2a6337e11a2d5c943bcaf052146181da69cd))
