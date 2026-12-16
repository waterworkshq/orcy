# Changelog

> Older releases: see [git tags](https://github.com/waterworkshq/orcy/tags) and [GitHub Releases](https://github.com/waterworkshq/orcy/releases).

## 0.52.0 — 2026-12-16

### Bug Fixes

#### preserve committed publication receipt on create-in-mission lookup failure (#813) ([`e0dff37`](https://github.com/waterworkshq/orcy/commit/e0dff374ca184a99d8594c54767bc8eb2ac63818))

- fix(mcp): preserve committed publication receipt on create-in-mission lookup failure

- When missionCreateTask commits a task publication with a taskId and only the follow-up task read fails, return a non-error committed-publication receipt carrying outcome, attemptId, taskId, the generated attemptKey, applicable recovering and recoveringState values, and an explanatory message so callers can inspect the committed task instead of creating a duplicate. Healthy reloads and pre-commitment or missing-taskId failures remain unchanged, and both MCP usage guides now document the failed-reload receipt.

- fix(mcp): tailor create-in-mission failed-reload guidance when recovering

- When a committed task publication is still recovering and the follow-up task lookup fails, distinguish the receipt message so it notes that recovery is still settling, warns against retrying create-in-mission (which generates a fresh key and creates a duplicate), and points to checking taskId or list-in-mission once settled. Updates the dispatch-handler tests and both MCP skill guides to match.

#### retain terminal outcomes on session start failures (#814) ([`d915334`](https://github.com/waterworkshq/orcy/commit/d9153340651eca100462ed33eed228258cccb839))

- Route the worktree validation, workdir creation, and CLI spawn failure branches in SessionManager.startSession through the same retain-then-send path used by settleTerminal so failed outcomes stay recorded in terminal-intents.json when the API rejects the write, retry in process, replay at the next daemon start, and preserve WorkdirError on validation and workdir failures.

#### validate limit and offset on message, notification, and run lists (#823) ([`d9cd700`](https://github.com/waterworkshq/orcy/commit/d9cd7001ee17402b90aadf1baee869f91c448a1d))

- fix(api): validate limit and offset on message, notification, and run lists

- Validate pagination query strings as strict decimal integers across the agent message lists, recipient notification inbox and history, and automation run lists so invalid, empty, fractional, or out-of-range parameters return HTTP 400 VALIDATION_ERROR without reaching the repository readers, while preserving defaults on omitted parameters, existing authorization, and response projections.

- test(api): consolidate list paging validation into a single suite

- Replace the three separate list-paging test files with one shared fixture suite covering invalid query rejection, auth-before-validation ordering, defaults, explicit pages, and boundary limits across all six routes.

#### show unavailable state with retry on failed settings list reads (#822) ([`252539a`](https://github.com/waterworkshq/orcy/commit/252539a37c614dd3401cb24f3c7603e9ed420cec))

- fix(ui): show unavailable state with retry on failed settings list reads

- Surface list-read failures in the Review Rules, Chat Integrations, Automation, and Scheduled Tasks settings tabs with an alert and retry button instead of falling through to empty states and offering creation controls against unknown configuration.

- test(ui): consolidate settings tab read-feedback tests into a single table

- Replace the four per-tab read-feedback test files with one parameterized test suite over Review Rules, Chat Integrations, Automation, and Scheduled Tasks so the query-client mount harness and fetch stub live in a single place.

#### commit automatic Mission column moves and history atomically (#821) ([`226721d`](https://github.com/waterworkshq/orcy/commit/226721ddbb38538c8b349e38ba21bfe186982441))

- fix(api): commit automatic Mission column moves and history atomically

- Wrap the automatic Mission column move and its moved history insert in withImmediateMissionWrite inside autoAdvanceMissionColumn, and publish the mission.moved SSE event only after the reservation commits. When history insertion fails, the Mission column and version roll back cleanly without publishing so a subsequent transition can advance the Mission.

- test(api): share helpers across automatic Mission move rollback tests

- Lift the moved-event expectation, SQLite history reader, history-failure trigger, and publish spy into file-level helpers shared by the direct and task-transition automatic-move tests, and drop assertions pinning behavior outside this change. Both tests keep their rollback, publication-ordering, retry, and stale-version checks.

#### return null from parseDurationWindow beyond Date range (#827) ([`64dfadd`](https://github.com/waterworkshq/orcy/commit/64dfaddafa236bee6594571ffa23817bfa739fa8))

- Reject a duration whose computed lower bound falls outside the Date range instead of letting toISOString throw, so callers that skip the filter on null keep working for very large inputs.

#### validate webhook delivery list limit and status filter (#815) ([`8266d18`](https://github.com/waterworkshq/orcy/commit/8266d183bf5ae13a7f5df12fc26deb96a6d9e730))

- fix(api): validate webhook delivery list limit and status filter

- Coerce and bound the deliveries limit to an integer from 1 through 100 with the existing default of 25 only when omitted, accept exactly pending, success, or failed as a status filter applied in the delivery query before the page is cut, and correct the outgoing-webhook API reference to describe the bare-array response with its real fields, state the administrator-only guard on every entry, and document secret rotation from a real route response.

- fix(api): reject non-decimal webhook delivery limits

- Parse the deliveries limit as a strict decimal integer string before applying the 1-100 bounds, matching the extraction routes, so hexadecimal, exponent, and padded values answer 400 instead of being silently reinterpreted by numeric coercion.

- test(api): cut webhook delivery route tests to criterion witnesses

- Replace the per-value rejection tests with one table-driven case list covering invalid limits and statuses, drop the supplied-limit and rotate-secret 404 tests already pinned by surviving witnesses, remove the redundant habitat team update now known to be stored by createHabitat, and map each remaining test to its acceptance criterion in the file header.

- test(api): trim webhook delivery list test header to one line per test

- Replace the multi-row acceptance mapping with a twelve-line header naming each route test's criterion and title.

- test(api): pin exact newest-first ids in webhook status filter test

- Assert all twenty seeded delivery ids in descending order for each status so dropped rows or reversed ordering fail the route test.

#### return disabled state after remote webhook URL change (#828) ([`974b85f`](https://github.com/waterworkshq/orcy/commit/974b85f598ac2e0396d0b03393d61dd6fcb24216))

- fix(api): return disabled state after remote webhook URL change

- Return the row written by the disable step when a remote webhook endpoint URL changes so the PATCH response matches the stored disabled state instead of the pre-disable row, while non-URL updates continue to return the updated row unchanged.

- refactor(api): simplify disabled webhook row fallback

- Fall back to the updated row with nullish coalescing when disabling a remote webhook endpoint after a URL change instead of adding an unreachable not-found branch.

#### claim uninstall completion only when nothing failed (#829) ([`14ba9d7`](https://github.com/waterworkshq/orcy/commit/14ba9d75e5459dff90fa2b64557af73edb624005))

- Move the closing completion line into the success branch beside the manifest deletion, so a partial uninstall ends on the retry line while a clean uninstall keeps its existing final line. Exit status, the returned outcome and the retry path are unchanged.

#### refuse non-numeric task update options (#830) ([`e1328a5`](https://github.com/waterworkshq/orcy/commit/e1328a5e76a5f04f77287af8bd909462f190164a))

- fix(cli): refuse non-numeric task update options

- The task update command converted --estimated-minutes and --version with a bare Number, so a typo became NaN and the patch sent null, clearing the stored estimate or failing the version check. Both values are now validated before the patch body is built: --estimated-minutes must be a positive whole number and --version a whole number, refused with the same usage error shape the create command uses.

- docs(cli): correct the task update option guard comment

- The update schema accepts a null estimate but rejects a null version, so the guard comment now states each outcome accurately and still points at the create command's refusal.

- fix(cli): refuse a blank task update version

- Number("") and Number(" ") are 0, which is an integer, so a blank --version slipped past the whole-number guard and was sent as version 0. The guard now refuses a blank value before the patch body is built, matching the empty --estimated-minutes refusal.

#### retire expired sessions automatically and harden transport error parsing (#816) ([`f31054c`](https://github.com/waterworkshq/orcy/commit/f31054cce0d05fa7184234eae5b3c860470bbb61))

- fix(ui): retire expired sessions automatically and harden transport error parsing

- Register a session-expiration recovery seam from SessionStateProvider into the shared UI transport helpers so the first active-session HTTP 401 response carrying code TOKEN_EXPIRED from request, requestBlob, or uploadFile retires the session through the full account-session logout boundary and returns to sign-in while ignoring stale responses from replaced sessions. Guard error parsing across request, requestBlob, and uploadFile so null, empty, whitespace-only, non-string, and malformed response bodies preserve the HTTP status and fall back to a readable status message without losing parsed response bodies or affecting successful responses. Document automatic sign-in return on session expiry or revocation in docs/HUMAN-GUIDE.md.

- test(ui): replace dead download assertion with non-qualifying 401 check

- Replace the swallowed blob download assertion in the expired-session recovery test suite with a real HTTP 401 non-qualifying blob failure check so the assertion verifies rejection status and active-session preservation.

- fix(ui): preserve pending auth epoch during automatic session retirement

- Allow replace() in SessionStateProvider to keep authEpoch unchanged when automatic expired-session recovery retires an earlier session, while manual logout and completed sign-in still advance the epoch so an in-flight sign-in is not silently discarded by a concurrent stale 401 TOKEN_EXPIRED response.

- test(ui): shrink the expired-session and transport error suites to their criteria

- The error-body coverage for the shared JSON, blob and upload helpers was written out three times, once per entry point, and the recovery suite repeated the transport seam's blob and upload cases end to end. Replace the three copies with one table-driven case list run through all three helpers, drop the redundant end-to-end repeat, and route every app fetch stub through one helper with a per-URL override. Each file now opens with a criterion-to-witness mapping so a reader can see which test pins which criterion.

- test(ui): pin the real recovery count and the statusText fallback

- The recovery-seam stub left the credential in storage, so it asserted three retirements where production retires once: the real logout boundary removes the token and installs a new session, after which the captured liveness predicate no longer holds. Make the stub clear the credential and assert a single retirement. The error-body table also only exercised the empty-statusText side of the fallback, leaving the statusText preference of the response and upload error builders unpinned, so add a row that carries a readable statusText and expect it.

- test(ui): give each transport helper its own session in the recovery test

- The recovery stub clears the credential as the production logout boundary does, so the blob and upload calls that followed the first request ran without a token and could no longer reach the recovery callback. A regression that dropped the recovery from either helper passed unnoticed. Re-seed the credential before each helper so every one retires its own live session, and assert the retirement count after each call.

- test(ui): name the recovery test after the retirement count it asserts

- The title still said the recovery was notified once while the assertions read one, two and three, once per helper from its own live session. Rename the test to match what it pins and update the criterion-mapping row that quotes the name.

#### return active workflow on task-bearing template replay (#838) ([`301a476`](https://github.com/waterworkshq/orcy/commit/301a47648c8c35c72456241d30d0427bf3edb720))

- Filter the Task-bearing template application replay's workflow lookup to the active row so a result Mission that retains detached Workflow history reports its active replacement, or null when only detached history remains. The replay stays read-only and returns the originally published Mission and Tasks.

#### validate triage numeric drafts before saving (#836) ([`0769385`](https://github.com/waterworkshq/orcy/commit/0769385a33cd89f6e5344b480561ee07e07ddc9e))

- fix(ui): validate triage numeric drafts before saving

- Parse each triage draft as a safe whole number within its server bounds, block the save with per-field inline errors when any draft is cleared or out of range, and clear a field's error once its draft becomes valid or the settings resync.

- refactor(ui): derive triage bounds from the numeric field specs

- Build each field's constraint message, NumberField min and max props, and description range from TRIAGE_NUMERIC_SPECS so the validation gate, input hints, and inline errors cannot diverge when a bound changes.

- test(ui): exercise every triage numeric field in blocked-save cases

- Loop the cleared, above-maximum, below-minimum, and fractional cases across all four numeric fields, restoring each valid value afterwards, so a wrong bound or missing error wiring on any field fails the suite.

#### guard Create Mission continuations per dialog presentation (#837) ([`892666f`](https://github.com/waterworkshq/orcy/commit/892666f8dc0b9c2f38249a8cd2dda2f988db83bd))

- fix(ui): guard Create Mission continuations per dialog presentation

- Scope each Create Mission submission continuation and pending button state to the presentation that started it, tracking open presentations across conditional mounts so a late success or failure after Cancel and reopen stays silent and leaves the reopened dialog and its draft open while still refreshing board caches and reporting outcomes when no newer presentation is showing.

- fix(ui): harden Create Mission presentation guard and cover report-only path

- Remove the unreachable prior-token cleanup branch from the layout effect since effect cleanup already unregisters the token, add a synchronous submit-guard ref alongside state to prevent duplicate requests before re-render, assert the reopened submit button stays enabled without a spinner, and cover late success after Cancel without reopening.

#### rebuild incomplete CLI output during test preparation (#847) ([`8bb8f94`](https://github.com/waterworkshq/orcy/commit/8bb8f944cede188b329f8a4127b5904fcb0f910f))

- Judge the CLI like shared, daemon, and API output by requiring every non-test TypeScript source under packages/cli/src to have its emitted JavaScript and declaration files in dist. A partial CLI build with index.js present but a missing command module now triggers a rebuild during workspace test preparation instead of failing later with ERR_MODULE_NOT_FOUND when a test spawns the CLI, while complete output is reused without rebuilding.

#### cancel held sprint reads before delivered-event invalidation (#848) ([`e8e29c4`](https://github.com/waterworkshq/orcy/commit/e8e29c40f200891bb6dd8532adcc0c4cd3d6cef1))

- Cancel in-flight Sprint list and active queries for the subscribed Habitat before invalidating them in the shared delivered Sprint event handler so a pre-event data-less request cannot satisfy the refresh, leaving Mission list, Habitat detail, and Sprint detail invalidations, reconnect policy, and server action guards unchanged.

#### read Mission details events by resolved Mission id (#852) ([`b0f6642`](https://github.com/waterworkshq/orcy/commit/b0f6642fa5900985a15c1187270f673cbf725623))

- Pass the resolved Mission id to the Mission event lookup on the details route so legacy aliases return the same event history as canonical ids.

#### validate interactive API port range (#849) ([`e20775f`](https://github.com/waterworkshq/orcy/commit/e20775fcb6823e78758f14b1ecf4840f7025dbbe))

- fix(installer): validate interactive API port range

- Reject explicitly entered API ports outside 1-65535 with range feedback, keep the existing non-numeric message, and remove the silent 3000 fallback so rejected input is never substituted. Pin non-numeric rejection, port boundaries, and the host fallback mechanism in the endpoint prompt tests.

- test(installer): drop redundant interior port row

- Remove the 4321 boundary row from the endpoint prompt test because the existing explicit-port test already covers interior port preservation through the same interactive path.

- test(installer): assert port prompt re-renders after validation error

- Replace the render-count check with an ordering assertion so the refusal tests prove the API port prompt is displayed again after the validation message.

#### drop unserved claim and submit from help (#855) ([`3da1a5a`](https://github.com/waterworkshq/orcy/commit/3da1a5a9dca4427a102d24c58a36683da997ecb5))

- The Slack and Discord help payloads now list only the commands the served chat dispatcher can execute: list, approve, reject, info, and help. The command routes, unknown-command response, and review decision path are unchanged.

#### stop advertising limit for list-in-mission (#853) ([`f9ae2b1`](https://github.com/waterworkshq/orcy/commit/f9ae2b109a915e86a97f5862688f2236cd2226d6))

- fix(mcp): stop advertising limit for list-in-mission

- Remove list-in-mission from the orcy_habitat_task limit parameter description so the served descriptor matches the unpaged Mission Task listing, update the task firewall snapshot and both MCP usage guides to state that list-in-mission returns all Tasks in the Mission without paging, and add a dispatch regression test confirming list-in-mission ignores limit while get-comments forwards paging arguments.

- fix(mcp): align habitatId and status descriptions on task tool

- Remove list-in-mission from the orcy_habitat_task habitatId description so it lists only the three batch actions, update the status description to reflect task status transitions on update rather than a list-in-mission filter, and update the firewall snapshot and descriptor assertions to match.

#### let a subcommand read its own --version (#833) ([`b2bac10`](https://github.com/waterworkshq/orcy/commit/b2bac107d923c091a8ec016f18d4c1b00f63cd45))

- Commander answered the root --version before a subcommand saw its own flag, so `orcy task update <id> --version 3` printed the CLI version and sent no request, and `orcy triage release-trigger --version <v>` never triggered. Positional options now bind each flag to the command it follows: a subcommand that defines --version or -V keeps it, the root `orcy --version` still prints the CLI version, and a --version after `--` stays operand text. The root version is written synchronously so a piped stdout cannot lose it. The entry test runs the built CLI and asserts both requests.

#### answer shared 503s with the SERVICE_UNAVAILABLE code (#856) ([`95d0e5e`](https://github.com/waterworkshq/orcy/commit/95d0e5ee3c70aa71962a711962d2239ece46460a))

- fix(api): answer shared 503s with the SERVICE_UNAVAILABLE code

- The shared serviceUnavailable helper paired HTTP 503 with INTERNAL_ERROR, the code reserved for 500, so a client branching on the code could not tell a retryable unavailability from a server fault. Emit the existing SERVICE_UNAVAILABLE registry code instead, pin it through a served caller and the error handler with a genuine 500 as the control, and list the code in the API and troubleshooting error tables.

- docs(api): qualify the 503 SERVICE_UNAVAILABLE table rows

- The error-code tables now note that SERVICE_UNAVAILABLE is the shared helper's code and that some 503 responses carry specific codes, so the new rows do not read as an exhaustive 503 registry.

- docs(api): state the 503 rows are the shared responses' code

- Both error-code tables now say SERVICE_UNAVAILABLE is the code of shared 503 responses and that some routes answer 503 with a route-specific code, without listing those codes.

#### keep loaded workflow graph when a background refresh fails (#846) ([`f73efd4`](https://github.com/waterworkshq/orcy/commit/f73efd4dc3e6dce31a7f77c1232b312aeaba089b))

- fix(ui): keep loaded workflow graph when a background refresh fails

- When React Query holds a previously loaded graph and a background refresh fails with a server or network error, keep the graph visible with an inline refresh-failure line and Retry instead of replacing it with the full error state, while a first-read failure with no cached data keeps that full error state and a later confirmed absence or administrator denial still replaces the graph with its matching state.

- fix(ui): rely on the Retry button disabled state to serialize refetches

- Drop the closure-based fetch guard from both Retry handlers and the double-click count assertion that could not prove it, since the button's loading-disabled state is the actual serialization mechanism as it was before this change and a repeat call issued before React re-renders is coalesced by React Query, leaving the disabled-state assertion as the witness that Retry stays guarded against concurrent refetches.

- fix(ui): do not resurrect a withheld workflow graph after absence is established

- Latch the mission for which a refetch established confirmed absence or administrator denial while cached graph data existed, keyed by mission id and kept entirely in component-local state with no cache writes, so a later failed refetch shows the full error state instead of bringing the withheld graph back, while a later successful read still renders the graph as normal.

- fix(ui): clear the withheld workflow latch after a successful read

- When the current read succeeds with data present, clear the mission withheld latch in the same effect that sets it on confirmed absence or denial, so a graph recovered by a successful read is again kept on a later transient refresh failure instead of being replaced by the full error state.

- fix(ui): hold the withheld workflow latch per mission

- Replace the single withheld mission id with a set of withheld mission ids held for the life of the mount, adding the current mission when a refetch with cached data establishes absence or denial and removing only the current mission when its read succeeds, so a successful read for one mission can no longer clear another mission's latch and resurrect its known-absent graph on a later failed refetch.

#### key direct skill contributions by full normalized insight (#859) ([`2d81646`](https://github.com/waterworkshq/orcy/commit/2d8164685c50b2fd423ba75c03b62006e9532617))

- fix(api): key direct skill contributions by full normalized insight

- Update contributeSignal to compute clusterKey from the full normalized insight instead of the 120-character truncated display subject so distinct long contributions sharing an opening each retain their own signal row and summary. Preserve existing truncated-key rows by falling back to the legacy subject key once when the stored summary matches the submitted insight verbatim, and update the corresponding Skill usage documentation and regression tests.

- fix(api): align legacy fallback normalization and contribution docs

- Use normalized summary comparison on the legacy subject-key fallback in contributeSignal so case and punctuation variants of older contributions reinforce the existing row, add a test case for normalized legacy repeats, and update the clusterKey and display subject descriptions in the API and skill documentation.

#### validate existing manifest before opening a wizard journal (#860) ([`213a76e`](https://github.com/waterworkshq/orcy/commit/213a76e0307dca13fbd0214b31f8909f65e643a1))

- fix(installer): validate existing manifest before opening a wizard journal

- When no recovery journal exists, the ordinary wizard now inspects an existing install manifest with the ledger validators and stops with repair guidance naming the manifest path before any prompt, journal creation, or artifact write, so a malformed manifest no longer surfaces as a TypeError behind a newly opened journal.

- test(installer): cover unreadable manifest refusal with no journal

- Add an invalid-JSON row to the no-journal malformed-manifest table so the inspection-error branch is exercised through the compiled wizard alongside the structural cases.

#### describe the Mission narrative cap in habitat summary help (#861) ([`9813450`](https://github.com/waterworkshq/orcy/commit/9813450fa54f65977bbcad9fb9f233f30bc7bc53))

- fix(cli): describe the Mission narrative cap in habitat summary help

- The --max-tasks option caps Mission narratives rather than Tasks, with a default of 20 and an accepted range of 1 to 50; the installed CLI guide now states the same cap.

- fix(cli): show the habitat summary default once in help

- The --max-tasks description now names only the Mission narrative cap and range 1 to 50, so commander's own default suffix prints the default 20 once; the command test pins the default from the option's defaultValue instead of the description.

- test(cli): cover both ends of the habitat summary task range

- The habitat summary wire case now checks the served 1 to 50 range at both ends, refusing 51 with the <=50 validation and 0 with the >=1 validation.

- fix(cli): describe --max-tasks as distinct narrated Missions

- Habitat summary --max-tasks limits the distinct Missions kept for narration, and each selected Mission appears under every activity period where it was active; the CLI help, usage guide and command test now say so.

#### return CHECKLIST_ATTACHMENT_FAILED on refused task start (#866) ([`ad4c68c`](https://github.com/waterworkshq/orcy/commit/ad4c68cf2b377704cf3b5359273063a35f5ab028))

- Register CHECKLIST_ATTACHMENT_FAILED in ErrorCodes and map required-checklist snapshot creation RepositoryError failures caught in POST /tasks/:id/start to HTTP 500 with CHECKLIST_ATTACHMENT_FAILED while preserving the message, diagnostic details, atomic rollback, and retry behavior, and update the API and architecture documentation.

#### order habitat activity events by instant (#867) ([`242c4e6`](https://github.com/waterworkshq/orcy/commit/242c4e6eb8417969bb52ad7199b7df7fb183ccd6))

- Order the habitat Task event feed by the normalized event instant instead of raw stored timestamp text, with event id descending as the tie-breaker for equal instants, so mixed stored formats page in true chronological order while each row keeps its raw timestamp, filters, access checks, and total count unchanged.

#### count Mission completion transitions in Habitat summaries (#868) ([`da69cd3`](https://github.com/waterworkshq/orcy/commit/da69cd3f17e7b44f9b244e7baf1afa04418c507e))

- fix(api): count Mission completion transitions in Habitat summaries

- Record a Mission event as a completion when its action is status_changed to done from a non-done status, alongside legacy completed events, so period aggregates and digests count each transition once.

- test(api): cover completion transition with missing from status

- Add a status_changed to done row with no fromStatus so the NULL branch of the completion predicate stays pinned alongside the explicit transition cases.

#### make ordinary external closes idempotent (#873) ([`abff43a`](https://github.com/waterworkshq/orcy/commit/abff43ab11491e97865b3c4cf25e852ba8b45fc6))

- fix(integrations): make ordinary external closes idempotent

- An ordinary external close now writes Mission fields and emits events only for real changes: the transition to done fires once with its previous status, an identical replay against an already-done Mission is skipped with no write, a changed field on the done Mission counts as an update without a second status event, and the close stores the provider's current labels in the link snapshot so ownership-only changes count as updates and removed provider labels leave the Mission while Orcy-only labels and the provider marker stay.

- fix(integrations): refresh stale warning state on ordinary close

- The ordinary-close skip predicate now also treats a link whose sync status is not synced or that still carries a warning as changed, so a warning left by an earlier guarded close is cleared to synced once the close becomes ordinary instead of being left stale by an identical replay that now skips.

#### parse agent findings limits as strict decimals (#874) ([`e28f406`](https://github.com/waterworkshq/orcy/commit/e28f40649e183fcd772a3c642064a8d83e20b290))

- Parse the agent extraction findings query `limit` and `maxChars` from plain decimal strings instead of coercing numbers, matching `maxAgeSeconds` and the human route, and document the accepted grammar.

#### validate insights paging and honor tags offset and total (#875) ([`730a065`](https://github.com/waterworkshq/orcy/commit/730a06533215de59d033cca6c3a8a409ad7317dd))

- fix(api): validate insights paging and honor tags offset and total

- Validate limit (1-200) and offset (>= 0) as strict decimal integers on GET /habitats/:habitatId/insights with 400 VALIDATION_ERROR on invalid values, apply offset and full filtered match count in getRelevantInsights while preserving branch defaults and ordering, and document the rules and items response key in docs/API.md.

- fix(api): order tag-filtered insight pages explicitly by rowid

- Add an explicit rowid ordering clause to getRelevantInsights so offset pagination uses a declared deterministic order without changing the branch's existing insertion-order rows or introducing a temporary sort, and document that ordering in docs/API.md.

#### harden terminal intent writes with mode and fsync (#882) ([`21bc8ab`](https://github.com/waterworkshq/orcy/commit/21bc8abac14ffa5cdd33439ddded2995ece68a46))

- fix(daemon): harden terminal intent writes with mode and fsync

- Create the daemon data directory owner-only, force the temporary outcome file to 0o600 before renaming it, and flush both the file and its directory so a stale temporary cannot publish a world-readable record or a power loss can lose the rename.

- fix(daemon): open intent temporary for reading and writing

- Open the terminal intent temporary for read and write so its flush works on Windows while preserving the stale-temporary overwrite path, and correct the save docstring to state when the directory is flushed.

- fix(daemon): keep intent record when directory flush fails

- Skip the directory flush on Windows and report a warning instead of a failed save when flushing a published outcome file's directory fails, since the record is already written and only its directory entry is not guaranteed to survive a crash.

#### read stored Mission deadlines as UTC instants in on-time metrics (#885) ([`6dca46b`](https://github.com/waterworkshq/orcy/commit/6dca46bd56e8b0bc8e63c28d22c9c1c35131eb40))

- Read a Mission's stored due date in getHabitatMetrics through storedDeadlineEpochMs so offsetless deadlines compare as UTC instants and explicit offsets keep their instant on every host. A missing due date still counts a completed Task as on time, an unreadable due date still counts it as late, and completion exactly at the due instant stays on time.

#### record and normalize pipeline event updatedAt timestamps (#886) ([`309fe8c`](https://github.com/waterworkshq/orcy/commit/309fe8c4fa49f0ccf044741b56c74759287b4651))

- Set updatedAt to createdAt on pipeline event creation and to the update timestamp when fields change, add updatedAt to the shared PipelineEvent type, normalize legacy datetime placeholder rows on read in the repository, and document the field in the API reference.

#### contain remote webhook settlement failures per endpoint (#884) ([`6c41f55`](https://github.com/waterworkshq/orcy/commit/6c41f554d306be8273ca320882283a9257ef8c9d))

- fix(api): contain remote webhook settlement failures per endpoint

- A failed delivery-status write in the HTTP or transport path no longer aborts the dispatch: settlement is attempted once through a contained helper that logs the habitat, endpoint, delivery, intended status and error, leaves the row as created, and lets the failure report (with a note when the record could not be updated) and later endpoints run. Counters follow the wire outcome, so a delivered endpoint whose record could not be written counts as dispatched with no failure report.

- docs(api): drop stale fallback-symmetry comments in remote webhook dispatcher

- The missing-secret branch keeps its own two-attempt settlement, but two comments still described it as mirroring the HTTP/transport fallback this change removed; reword both to describe only this branch's behaviour without claiming symmetry.

- fix(api): settle missing-secret remote webhook deliveries through the shared helper

- The unavailable-signing-secret branch now settles its delivery through the same single-write settlement helper as the HTTP and transport paths instead of retrying with the storage error recorded as the response body, so a failed write leaves the row as created, logs one warning with the habitat, endpoint, delivery and intended status, and still sends the failure report with the delivery-record note while later endpoints dispatch as usual.

- fix(api): contain non-Error transport rejections in remote webhook dispatch

- Transport failure is now tracked explicitly instead of being inferred from a failure message, and the reported reason is derived from Error or message-bearing rejection values with a string fallback, so a rejection without a message no longer masquerades as an HTTP status result or throws out of the dispatch before later endpoints run.

#### email mentioned humans on mission comments (#887) ([`05bfaf0`](https://github.com/waterworkshq/orcy/commit/05bfaf0773a150a68217609444780fd6f44567e5))

- fix(api): email mentioned humans on mission comments

- Mission comment human mentions now resolve the Mission title and comment text into the legacy mention email while keeping the taskMentioned preference; task mention emails keep the Task label.

- fix(api): keep mission mention payload at base shape

- Mission mention events keep their existing payload and Task mention behavior stays untouched while the Mission mention email uses the Mission title and label.

- fix(api): drop unresolvable mission mention emails

- Mission mention processing resolves the Mission once and returns before queueing when the Mission cannot be found, preserving task mention behavior.

#### count distinct separate corroborating pulses in finding rows (#893) ([`2cc68bc`](https://github.com/waterworkshq/orcy/commit/2cc68bc53896bb57823f88d0d93d94e5970b2300))

- fix(ui): count distinct separate corroborating pulses in finding rows

- Finding triage rows added one to the raw corroboratingPulseIds length and rendered every entry, so legacy findings that repeated their source Pulse or a corroborator double-counted evidence and named the source as its own corroborator. Compute each finding's distinct corroborating Pulses excluding its source once per row, and use that list for both the pulse count and the expanded corroborating pulses block.

- fix(ui): skip non-string corroborating pulse entries in finding rows

- Legacy corroboratingPulseIds JSON can contain non-string entries because the repository only checks that the parsed value is an array. Exclude non-string entries when deriving distinct corroborating Pulses so the row count matches the canonical cluster signalCount and malformed entries cannot render as React children.

#### keep published mission on template replay after task deletion (#894) ([`3080753`](https://github.com/waterworkshq/orcy/commit/308075332b1b45b72b04c26c19f2dca2a9461c00))

- fix(api): keep published mission on template replay after task deletion

- Keyed template application replays previously derived the published Mission identifier only from surviving Tasks, returning a null Mission and Workflow after the last generated Task was deleted. Preserve the committed Mission identifier on collected replay attempts from both committed-attempt lookups and attempt reservations, reject inconsistent committed Mission identifiers if they ever differ across a replay, and fall back to that committed Mission identifier when no generated Task remains while keeping deleted Tasks absent and the replay read-only.

- fix(api): guard replayed mission habitat and consistency on replay

- Resolve replayed Missions by exact identifier using getMissionByIdWithClient and reject any cross-habitat match against the path Mission before loading an active Workflow, preventing deleted-Mission alias fallback across Habitats. Verify that surviving Task Mission identifiers agree with the replay attempts' committed Mission identifiers, logging discrepancies via request.log.error and raising internalError instead of an uncurated Error.

#### refresh Mission page comment lists after a stream gap (#892) ([`ed87463`](https://github.com/waterworkshq/orcy/commit/ed87463611414d3c7cee8537ebcd872161acba60))

- fix(ui): refresh Mission page comment lists after a stream gap

- When the Mission page stream opens, cancel and invalidate the Mission comment list and both comment lists of each Task in the cached Mission details so comments changed during a stream-only interruption appear without a reload, and refresh a Mission's comment list on delivered mission comment events in the stream registry.

- test(ui): witness both Task comment lists in the stream-open reconciliation

- The stream-open test now also watches the comments list key of an in-Mission Task and of an outside Task, so dropping either Task comment key family from the reconciliation fails the test.

#### write failure diagnostics to stderr synchronously before exit (#872) ([`1432c05`](https://github.com/waterworkshq/orcy/commit/1432c052b55254a00651d961560df0d47a9013bc))

- fix(cli): write failure diagnostics to stderr synchronously before exit

- A failed CLI command logged its diagnostic with console.error and called process.exit(1) immediately, so a backpressured stderr pipe lost the tail of large messages before the queued write left the process. withErrorHandling now writes the formatted message to file descriptor 2 with writeSync, keeping the exact formatting, trailing newline, and exit status 1. Unit spies that captured console.error now capture the fd 2 write, a delayed-reader child-process test pins a 1 MiB diagnostic and the small-message control, and the CLI usage skill documents the synchronous stderr boundary.

- fix(cli): keep exit status 1 when stderr cannot be written

- A synchronous write to a closed or broken stderr pipe throws EPIPE or EBADF, which previously escaped the catch block before process.exit(1) ran and surfaced as an unhandled rejection. Guarding the write keeps the explicit exit status 1 contract, and the CLI usage note now scopes the synchronous write guarantee to failures handled by withErrorHandling.

- test(cli): capture Mission offset refusal at the synchronous stderr boundary

- Mission list offset validation runs through withErrorHandling, which now writes diagnostics to file descriptor 2 synchronously instead of calling console.error. Pointing the offset refusal spy at the node:fs writeSync seam keeps its three input rows and exact diagnostic text assertions unchanged.

#### compare audit archival and scheduled export bounds by instant (#895) ([`0243ced`](https://github.com/waterworkshq/orcy/commit/0243ced36b12fd648e1954585a26fd66ee7b9f12))

- fix(api): compare audit archival and scheduled export bounds by instant

- Archive cutoffs and scheduled audit export windows now read explicit ISO time bounds by instant, matching the served audit routes, so legacy space-separated and offset-form rows are selected or left live by their actual instant. Update the related documentation and comments.

- docs(audit): narrow scheduled export time-bound wording

- Document that scheduled audit exports read their rolling window and a stored explicit ISO until bound by instant, while a stored since filter is ignored.

#### parse stored mission deadlines as instants in carry-over and predictions (#896) ([`4341521`](https://github.com/waterworkshq/orcy/commit/43415215c342499e9fbb2cba1513b1fb6cfed223))

- fix(api): parse stored mission deadlines as instants in carry-over and predictions

- Route Mission due date comparisons in Sprint carry-over overdue detection, prediction daysUntilDue calculation, and at-risk overdue prediction checks through storedDeadlineEpochMs so offsetless timestamps resolve as UTC, explicit offsets keep their instant, and missing or unreadable values yield null with no deadline-based risk or overdue reason regardless of host time zone.

- test(api): limit stored deadline route test fake timers to Date

- Configure vi.useFakeTimers with toFake Date in storedDeadlineRoutes so Fastify request injection and shutdown timers remain unaffected while still pinning the clock across timezones.

#### fail update when the recorded service replay fails (#897) ([`f1b45d1`](https://github.com/waterworkshq/orcy/commit/f1b45d1902fa4da17f5f58590898a22f25c88e3c))

- fix(installer): fail update when the recorded service replay fails

- Record whether the update service replay succeeded, keep replaying the remaining MCP, markdown, and skill steps, and report an incomplete update with service-install remediation instead of Update complete when it fails, mapping that outcome to exit status 1 in the update command and documenting it in the installation guide.

- test(installer): cover MCP and skill replay after failed service update

- Seed a Claude Code MCP client and skill root in the failed service-replay update test, remove their generated config and skill directory before updating, and assert that update recreates both alongside the markdown patch before reporting the service failure and exiting nonzero.

#### give up terminal outcomes dated after the clock (#899) ([`a251f20`](https://github.com/waterworkshq/orcy/commit/a251f20d1a54fb5ed5b566410c1df3459c0e29db))

- fix(daemon): give up terminal outcomes dated after the clock

- A retained outcome whose recordedAt lies after the daemon's clock is now given up at load and before a retry, with an error line naming the record date and the daemon's clock, so it no longer blocks startup until the wall clock passes it.

- fix(daemon): allow five-minute clock skew for terminal outcomes

- A retained terminal outcome dated up to five minutes ahead of the daemon's clock is kept and retried, so a small backward clock step does not discard an outcome that is still being delivered; records more than five minutes ahead are still given up at load and before a retry, with the error naming the tolerance.

#### clarify unsupported Windows drive paths in worktree diagnostics (#904) ([`d70b73e`](https://github.com/waterworkshq/orcy/commit/d70b73efa06e86d41f9945a179e83dca71f35036))

- fix(daemon): clarify unsupported Windows drive paths in worktree diagnostics

- Refuse native Windows drive paths in standalone daemon worktree validation and auto-cleanup with an explicit diagnostic stating that repository and worktree paths must be absolute POSIX paths starting with a slash, and document the standalone daemon POSIX path requirement and native Windows drive-path refusal in the operator and installation guides.

- fix(daemon): order worktree path check first and broaden session wording

- Check for native Windows drive paths on worktreePath ahead of descriptor field validation in cleanupOwnedWorkdir so unrelated invalid fields do not mask the platform diagnostic, cover that case in the auto-cleanup test, and update the diagnostic and guide sentences to refer to daemon worktree sessions since both standalone and API in-process daemons share this validator.

- fix(daemon): report native Windows UNC paths with platform diagnostic

- Extend the Windows path check in worktree validation and auto-cleanup to match leading double-backslash UNC paths while leaving POSIX forward-slash paths unchanged, and cover UNC paths in the creation and cleanup tests.

- test(daemon): pin relative worktreePath descriptor rejection in cleanup

- Add a test case in the worktree auto-cleanup test suite verifying that a relative worktreePath with an otherwise valid descriptor preserves the worktree with unverified_ownership and the invalid workspace descriptor message.

#### clear repository fields sent as null (#918) ([`a639192`](https://github.com/waterworkshq/orcy/commit/a639192a00badbcafdad9684817738c9e476fa38))

- fix(code-evidence): clear repository fields sent as null

- Accept null for the nullable repository identity fields in the update schema, shared input type, and repository create/update types so a null clears the stored value while an omitted field keeps it, send null from the Repository settings tab for cleared Provider Base URL, Repository Slug, Display Name, and Local Path fields, and document the rule in the API field table.

- fix(code-evidence): only send null clears after the form has synced

- Guard Repository settings save so cleared fields are sent as null only once the form has been populated from a loaded repository; before that (still loading or read failed) the nullable fields are omitted so an early save cannot clear stored values, with the success toast still following only a successful request.

- fix(code-evidence): refuse repository save before identity loads

- Throw from the Repository settings save when the form has not synced from a loaded repository so no empty update is persisted and no success toast is shown; the existing error path surfaces the refusal instead.

- test(code-evidence): wrap unsynced save rejection in act

- Wrap the unsynced-save rejection assertion in act so the saving state transitions flush deterministically before asserting the update was never called.

#### refresh Habitat detail on Habitat stream reconnect (#921) ([`fa21c12`](https://github.com/waterworkshq/orcy/commit/fa21c12e94e1c1801c8f4badb9b400e4a4a77933))

- Cancel and invalidate the Habitat detail query alongside Sprint list and active on stream reconnect so an open Sprint panel converges on Mission renames and removals made during the gap, with regression coverage for the gap and for a cold pre-gap read.

#### put the Habitat Pulse composer on the shared Dialog overlay (#917) ([`ec22e13`](https://github.com/waterworkshq/orcy/commit/ec22e13fa9b0d7974c97ea6dbee3a78c113bb5a8))

- fix(ui): put the Habitat Pulse composer on the shared Dialog overlay

- Build the Habitat Pulse composer with the shared Dialog, DialogHeader, DialogTitle, and DialogDescription primitives so it renders as a named modal dialog, registers with the shared overlay stack for focus trapping and Escape dismissal, and blocks board single-key shortcuts while open.

- test(ui): exercise focus wrap-around from the composer's last enabled control

- Focus the Cancel button before pressing Tab so the focus-trap assertion reaches the wrap-around branch instead of passing on a disabled Post Signal button whose focus call was a no-op.

- fix(ui): make compose dialog overrides win and scope the backdrop test

- Use Tailwind important modifiers on the composer's width, padding, alignment, spacing, and text sizes and colors so they beat the shared Dialog primitives' base utilities under clsx, and anchor the backdrop-click test to the dialog's previous sibling instead of an unscoped query.

- fix(ui): block closing the composer while a signal post is pending

- Guard the shared Dialog onClose callback on mutation.isPending so Escape and backdrop dismissal cannot hide an in-flight post and swallow its error feedback, matching the disabled Cancel button, and assert Escape keeps the composer open while Posting is in progress.

- fix(ui): always allow closing the composer while a post is pending

- Remove the pending close guard so Escape, backdrop click, and Cancel dismiss the composer at any time, re-enable Cancel during an in-flight post while keeping Post Signal disabled, and assert all three dismissals work while Posting is shown.

#### validate tags query value (#925) ([`48c360a`](https://github.com/waterworkshq/orcy/commit/48c360a031e4923a73b01ffc96e3fd325ae7f8fb))

- fix(insights): validate tags query value

- Add tags to the insights query schema so repeated query keys fail validation with 400 VALIDATION_ERROR on both API prefixes, read the validated value in the list handler, and document the accepted comma-separated form in the API reference.

- fix(insights): refuse more than twenty tags in list query

- Reject tag filters with more than twenty parsed tags through the existing validation error path and document the bound in the API reference.

- fix(insights): allow up to one hundred tags in list query

- Raise the Insights tag bound to one hundred so Mission label lookups keep working, keep the validation error path, and document the limit in the API reference.

#### report legacy service setup failures during update (#922) ([`9450b52`](https://github.com/waterworkshq/orcy/commit/9450b52202c8dd28f393788b95c837465d3eebeb))

- fix(installer): report legacy service setup failures during update

- fix(installer): use the final requested service result

#### align Insights list types with the API response (#923) ([`5eccba7`](https://github.com/waterworkshq/orcy/commit/5eccba74ab13bd0814ca06c3100213826533bc97))

- fix(mcp): align Insights list types with the API response

- test(mcp): pin supported Insights filter types

#### map project insights by schema property names (#934) ([`f0742ad`](https://github.com/waterworkshq/orcy/commit/f0742adff0253a277d90ecb0addab17cb64139f7))

- Read project insight rows by the schema's property names so every served insight carries all twelve declared fields, correct the pulse mapper comment, and document the insight create request, response rows and deactivation contract.

### Chores

#### raise supported floors to newest releases (#942) ([`91d9246`](https://github.com/waterworkshq/orcy/commit/91d9246b1c69e4d42f32fb4edf7fc2740c57d6f0))

- chore(node): raise supported floors to newest releases

- Raise the supported Node range to >=24.24.0 <25.0.0 || >=26.15.0 <27.0.0 across the root and workspace manifests, the bootstrap preflight, the migration gate floors and the install and testing documentation, with the preflight tests updated to the new floors and their refusal boundaries.

- test(installer): report supported Node outside preflight

- Report a supported Node version from the default installer test stub and the transaction bootstrap stub so the suite does not depend on the runner's or developer's Node version, and restore the historical preflight case count in the local evidence paragraph.

- docs(node): clarify evidence below the new floors

- Label the remaining tested versions below the raised Node floors and scope the no-engine-refusal measurement to the base where it was taken.

- docs(node): say the engine range sets the lowest release of each line

- Describe the root engine range as setting the lowest release of each supported line without pinning one exact release, matching the raised floors and the linked support matrix.

- docs(node): scope the evidence recipe to the raised floors

- Scope the local evidence wording and reproduction recipe to the measured base and state that pnpm refuses the below-floor strict installs under the current range.

- test(installer): report a Node version far above the floor in stubs

- Report v24.9999.999 from the default installer and transaction bootstrap stubs so a later floor raise does not break scenarios that omit nodeVersion.

### Documentation

#### record the v0.51.1 release ([`15c3a35`](https://github.com/waterworkshq/orcy/commit/15c3a357c20fc1a9e41f74cc90262c12aae6b5eb))

#### document external contribution workflow ([`49cc838`](https://github.com/waterworkshq/orcy/commit/49cc838949287a37ce47800adcdead661c212067))

#### correct message send and webhook listing CLI examples (#835) ([`6a427fa`](https://github.com/waterworkshq/orcy/commit/6a427fa625771c0993b3b4556be2cfbcc8f6b597))

- docs: correct message send and webhook listing CLI examples

- Update the installation guide's Message & Subscription Operations block to show the registered message send and admin list-webhooks commands with their options.

- docs: clarify webhook listing requires an administrator

- The admin list-webhooks command requires a signed-in administrator account, matching the installed CLI usage skill and the admin-only webhook route.

#### name the human sign-in loopback HTTP allowlist (#880) ([`d953529`](https://github.com/waterworkshq/orcy/commit/d9535293644fe8ecea02519c181adb5807b74dbf))

- Document that human CLI sign-in accepts plain HTTP only for localhost, 127.0.0.1, and [::1] and requires HTTPS for other loopback spellings, and pin the existing URL gate with table-driven tests.

#### describe SQLite as shipped database and PostgreSQL branch as a seam (#907) ([`a307d70`](https://github.com/waterworkshq/orcy/commit/a307d70f8c357ce1bee8db61b04a3aa509ca8f2f))

- docs: describe SQLite as shipped database and PostgreSQL helper branch as a seam

- Update the architecture, configuration, database, and troubleshooting documents to state that SQLite via better-sqlite3 is the shipped runtime and the PostgreSQL branch in the dialect helpers is a seam with no driver or supported setup, replacing the PostgreSQL setup recipe while leaving SQLite installation, migration, and backup guidance unchanged.

- docs: place database seam statements in decisions and trade-offs

- Move the shipped-SQLite and no-driver PostgreSQL seam statements out of the ADR rationale lists into the decision text, keeping the seam limitation under trade-offs as requested by review.

- docs: correct database path default and remove legacy PostgreSQL reset note

- Point the DB_PATH and derived database file rows at the shipped getDefaultDbPath() location under ~/.orcy/orcy.db with the development ./orcy-dev.db override, and drop the stale PostgreSQL Docker volume reset step from the reset FAQ.

#### list every Mission event action and guard the table (#911) ([`7354547`](https://github.com/waterworkshq/orcy/commit/735454703bdb4789e55e2b5b8e175ec4faecdc0c))

- docs(api): list every Mission event action and guard the table

- Document all fifteen declared Mission event actions in docs/API.md with descriptions grounded in their writers, mark completed and dependency_resolved as declared without a current writer, and add a documentation guard that compares the table against the mission_events action enum.

- docs(api): qualify writer-less Mission completed action as legacy-only

- Clarify that historical completed rows remain readable by mission period counts and board summaries even though no current write path records them.

- docs(api): distinguish task-driven and manual Mission completion events

- Note that manual Mission status updates record an updated event rather than status_changed so the writer-less completed description matches the PATCH path.

#### document served Task publication request and outcome envelopes (#914) ([`107b862`](https://github.com/waterworkshq/orcy/commit/107b86231b91eb77389118daf7affc9749fb5f16))

- docs(api): document served Task publication request and outcome envelopes

- Replace the stale task-publications example and field table with the served taskPublicationSchema contract, including the required attemptKey, assignment intent, targeted deadline, and 1-500 title and 10000-character description bounds. Document the 201, 202 recovering, 200 replayed, and 422/403/409/503 refused envelopes with their mapper branches, the same-key retry and fingerprint rules, and reading a recovering attempt through GET /task-creation-attempts/:attemptId.

- docs(api): clarify agent access and recovery lookup errors for Task publication

- State that local agent keys bypass Habitat membership checks on any existing Habitat while nonmember humans receive 403 BOARD_ACCESS_DENIED, and distinguish 404 for an unknown attempt or Habitat from 403 for a nonmember human on the attempt lookup.

- docs(api): document task publication error precedence

- Describe the request lifecycle order for POST /missions/:missionId/task-publications: Fastify schema validation returns 400 VALIDATION_ERROR before any preHandler hook, the authentication guard returns 401 UNAUTHORIZED next, requireMissionAccess resolves the Mission and Habitat with 404 NOT_FOUND, and authorization and archived-mission checks return 403.

- docs(api): clarify retired order field handling

- State that the Task publication body schema is non-strict, so a supplied retired order field is silently stripped and ignored rather than rejected with a 400, and the server still allocates max(order) + 1.

- docs(api): document rate limit and auth error codes for task publication

- Add the scope perAgentRateLimit 429 RATE_LIMITED refusal ahead of route authentication, and distinguish the 401 error codes from agentOrHumanAuth: UNAUTHORIZED for missing or malformed Bearer credentials, INVALID_API_KEY for an unknown agent key, and TOKEN_EXPIRED for an expired token or revoked session.

- docs(api): scope validation error wording to parsed bodies

- Clarify that 400 VALIDATION_ERROR from Fastify schema validation applies when a successfully parsed request body fails the route schema, rather than claiming it for unparseable or empty request bodies.

#### add v0.52.0 operator notes ([`1655318`](https://github.com/waterworkshq/orcy/commit/1655318d1c5f8661f75af201cb5a18db7521c5ba))

### Features

#### add --offset to mission list (#862) ([`73b0f9b`](https://github.com/waterworkshq/orcy/commit/73b0f9be4e29db96631f5f10c066c77c7d47f0cf))

- feat(cli): add --offset to mission list

- The mission list command sent limit and the status, priority, and archive filters but never an offset, leaving later pages of matching Missions unreachable from the CLI. It now registers --offset (default "0"), refuses values that are not a whole number of 0 or more before sending a request, and forwards offset to the served Mission list route, with an example and the 100-Mission page cap documented in the installed CLI guide.

- test(api): fix union narrowing in mission list wire seed

- Read the created Mission id directly after marking it archived instead of reading .mission off updateMission's union return type, which failed the API package typecheck.

- fix(cli): forward canonical validated mission offset

- Send String(offset) rather than the raw option text so non-decimal forms such as 1e2 or padded values are normalized to the validated integer before reaching the query string.

- fix(cli): bound mission offset to safe integers

- Refuse offsets above Number.MAX_SAFE_INTEGER in the command so the CLI's whole-number guard matches the served Mission query schema before a request is sent.

- fix(cli): state maximum mission offset in refusal message

- Report the enforced safe-integer upper bound in the mission list offset refusal so operators see the full accepted range when a value is rejected.

#### report API readiness in doctor (#905) ([`41d528f`](https://github.com/waterworkshq/orcy/commit/41d528fe61d3df41dc52032755425f9d8eb4c927))

- feat(installer): report API readiness in doctor

- After a successful health probe, doctor now checks the readiness endpoint so a recovery-only API fails the summary instead of passing as healthy, while an older API without that route is reported as unverified.

- fix(installer): cover macOS service probe in doctor readiness test

- The readiness test hook now also answers the launchctl probe used on macOS so its summary assertions hold off Linux, and a failed readiness request now prints the underlying error reason.

- fix(installer): bound doctor API probes and release response bodies

- Both doctor probes now carry a thirty-second deadline so an unresponsive API cannot stall the command, and each response body is cancelled after its status is read so sockets are not held open.

- fix(installer): document doctor readiness gate in canonical docs

- Doctor keeps its pre-existing probe contract while still cancelling each consumed response body, and the architecture and capabilities descriptions now state that the API must be reachable and ready with a recovery-only API failing the check.

### Performance

#### skip unused reviewer workload projection in human allocation (#919) ([`3a59d87`](https://github.com/waterworkshq/orcy/commit/3a59d878cf508fc328c1917a8a9f93638e404465))

- perf(api): skip unused reviewer workload projection in human allocation

- getEligibleReviewers now accepts an option to skip the per-member pending-review projection (count 0), and the human allocator requests it only for least_loaded, so fixed, round-robin, and random allocation no longer compute workload inside the writer reservation while selection, exclusions, vacancy accounting, and insertion remain unchanged.

- refactor(api): centralize strategies needing reviewer workload

- Name the set of strategies whose selection reads pendingReviewCount next to selectReviewer and derive the allocator's workload flag from it, so a future count-reading strategy cannot silently receive a zero count.

### Tests

#### stub default DNS answers in outbound SSRF suite (#906) ([`20251fb`](https://github.com/waterworkshq/orcy/commit/20251fb46cfb1048797f60da3993dbd678a4e4c4))

- test(api): stub default DNS answers in outbound SSRF suite

- Give validateOutboundUrl tests a deterministic public IPv4 answer by default and restore resolver mocks after each case, so allow and posture checks no longer depend on live DNS while DNS-specific cases keep their own overrides.

- test(api): scope pinned-fetch DNS stubs and restore mocks

- Move the webhook-delivery pinned-fetch test inside its describe block so it uses that suite's resolver stub instead of a leaked spy, and restore resolver mocks after each test in the block.

- test(api): isolate pinned-fetch tests from ambient posture env

- Snapshot and clear ORCY_SSRF_ALLOWLIST, NODE_ENV, and HOST around the outbound surfaces fetch pinned suite so an ambient allowlist cannot skip DNS resolution and drop the pinned dispatcher.

#### wait for force-killed service to disappear in shutdown test (#913) ([`7743d6c`](https://github.com/waterworkshq/orcy/commit/7743d6c74734788c78b5d97f62917e27f491a49a))

- test(prod): wait for force-killed service to disappear in shutdown test

- Replace the one-shot liveness sample after the grace window with a bounded wait in the sibling tests' style, add a control proving the wait reports a surviving process as alive, and keep the grace seam, exit-code and grace-elapsed assertions unchanged.

- test(prod): settle control-test cleanup on spawn failure

- Wait for the spawned child's close event instead of only its exit event in the bounded-liveness control test, since close always fires after a spawn error and exit may never fire, which would otherwise hang the test file's cleanup indefinitely.

- test(prod): only ESRCH counts as gone in bounded liveness wait

- Probe before checking the deadline and treat only ESRCH from the liveness signal as proof the process is gone, rethrowing any other error so an invalid or unparseable pid fails loudly instead of passing the escalation assertion vacuously.

- test(prod): treat EPERM liveness probe as alive, not gone

- Count ESRCH alone as proof the process is gone and treat EPERM, which means the process exists under another user, as alive while polling to the deadline, while rethrowing any other probe error such as an invalid pid so a broken probe fails loudly instead of passing vacuously.

#### stop the recovery-wire daemon by its env marker, not the pid file (#920) ([`d7529fd`](https://github.com/waterworkshq/orcy/commit/d7529fd38ec5ffd1e109544234c1a004c8ce9eef))

- test(api): stop the recovery-wire daemon by its env marker, not the pid file

- The standalone recovery test now finds the detached daemon it started by the unique ORCY_DAEMON_DIR value in its environment, re-verifies that marker immediately before signalling, waits a bounded time for the process to be gone, and removes the scratch home only after that, covering normal completion, failures, and best-effort SIGINT/SIGTERM interruption; a control test pins that a process carrying a different marker is never signalled, and the existing wire assertions are unchanged.

- test(api): confirm Mira teardown findings on the recovery wire test

- Restore the prior pid-file stop as the non-Linux fallback where the /proc marker scan is unavailable, re-verify daemon ownership with a single-pid environ read immediately before signalling, register the interrupt handlers inside the try block with an unconditional exit path, and pin both halves of the teardown helper in the control test so a no-op helper cannot pass.

- test(api): route interrupt teardown through the shared daemon stop

- Capture the owned pid set once and poll only those pids during teardown, strengthen the control test to assert the matched sleeper process has actually ended, run the SIGINT/SIGTERM handler through the same stop routine as the finally block so a system without /proc never removes the home of a still-running daemon, and bound the non-Linux pid poll so teardown stays best-effort and cannot mask the original test failure.

## 0.51.1 — 2026-12-13

### Bug Fixes

#### limit admin notification clearance to the requested Habitat (#762) ([`be0984e`](https://github.com/waterworkshq/orcy/commit/be0984eaabaf54a855d987611fe188ef686f20a1))

#### guard API readiness when deferred enum checks block required migrations (#761) ([`a393b3d`](https://github.com/waterworkshq/orcy/commit/a393b3d9dd0562f42b6a3528b537c40b286d9985))

#### require HTTPS for remote standalone daemon connections (#763) ([`9890890`](https://github.com/waterworkshq/orcy/commit/98908900045a50136f8744bc448f129d43fc1091))

#### preserve column policies across v3 Habitat transfers (#765) ([`144d604`](https://github.com/waterworkshq/orcy/commit/144d6046885bbf3c7e05221deb6d20e3718b719c))

- Export explicit auto-advance and claim settings, validate optional booleans before replacement and keep defaults for older artifacts. Remove the inaccurate legacy warning for settings the adapter already preserves.

#### preserve Mission template Tasks and Workflows in v3 transfers (#767) ([`a9950d1`](https://github.com/waterworkshq/orcy/commit/a9950d194aa3ad1ed3c30c1d1d2d339faf791ac7))

- fix(api): preserve Mission template Tasks and Workflows in v3 transfers

- Validate template definitions and local Task references before replacement, then restore Task lists, Workflow configuration and requirements. Exercise application of restored templates and preserve older manifest defaults.

- fix(api): validate template requirements and bound nested recovery definitions

- Reject invalid Task estimates, ordering and reserved keys before replacement. Check collection limits before recursive parsing and substitute only explicitly resolved variables.

- fix(api): validate selected template definitions before v3 export

- Report an invalid stored template before emitting a manifest and skip reading templates when excluded. Cover deployment-wide recovery agent references and the shared condition evaluator contract.

- fix(api): validate template definitions when creating and updating them

- Check partial edits against the stored definition under a SQLite writer reservation so an edit cannot leave dangling Task references. Keep explicit Workflow removal and metadata-only edits available.

#### align outbound IPv6 address classification with link-local boundaries ([`cdea92a`](https://github.com/waterworkshq/orcy/commit/cdea92a74a9c907c40995e6567923635778e5197))

#### apply Mission access rules consistently to lifecycle changes ([`28f9b96`](https://github.com/waterworkshq/orcy/commit/28f9b96dce88d9d30082a39bb791ed1deae5e85c))

- Preserve local agent access and personal Habitat behavior while checking the stored Mission before lifecycle operations. Align the API guide and route inventories with both served prefixes.

#### apply Habitat access rules consistently across scoped operations ([`ca6681a`](https://github.com/waterworkshq/orcy/commit/ca6681a23db14882404326ad1c6ed1f1da79d99e))

- Resolve the owning Habitat for object-based requests and check membership before reads and writes. Preserve actor policies and cover both API prefixes in the route inventories and tests.

#### bound unverified credential quotas and isolate daemon budgets (#768) ([`a19fd4a`](https://github.com/waterworkshq/orcy/commit/a19fd4afc4b6816e27221be099f5a36b2728d6aa))

- fix(api): bound unverified credential quotas and isolate daemon budgets

- Select quotas by verified identity on both API prefixes. Keep unusable credentials in a bounded address window separate from login, and recheck session revocation and agent limits before granting a verified tier.

- fix(api): bound quota windows and verified signature caching

- Retain enough history for shared realtime counters and live agent overrides, keep quotas intact across cache eviction, and isolate transport tests in separate address windows.

- fix(api): isolate presence and invitation quotas and group IPv6 clients

- Use verified Bearer sessions on presence routes and pending invite IDs for manual invitations. Keep both address pools separate, group native IPv6 by /64 and account for mapped IPv4 addresses by their individual IPv4 identity.

- fix(api): separate verified realtime quotas from ordinary API traffic

- Share one realtime window across presence and streams for each verified session or agent. Preserve the common address pools for requests without a verified identity.

#### apply Habitat repository approvals to CI deliveries ([`3f87552`](https://github.com/waterworkshq/orcy/commit/3f87552b0406bdc8137b0385175d63762271121b))

- Check the provider identity against the existing approved IDs before processing pipeline events or activating a release. Document the configuration required when upgrading.

#### align Team authorization across Task, Mission and template operations ([`acf9f48`](https://github.com/waterworkshq/orcy/commit/acf9f489e7a8a8ecdd0445e8601f78ecc5c6c8fc))

- Check the stored Habitat before human review or decomposition, Mission evidence writes and scoped template operations. Preserve agent reviewer rules and personal Habitat and global template behavior.

#### scope provider review links to their owning Habitat ([`35d2c50`](https://github.com/waterworkshq/orcy/commit/35d2c50119679ad5200a2367edd96050d136f474))

- Resolve links through their Task and Mission on both providers. Require a unique match in the verified Habitat before merge approval and preserve independent links elsewhere.

### Documentation

#### record the v0.51.0 release ([`93f8af2`](https://github.com/waterworkshq/orcy/commit/93f8af2b31cff3a0b8c7aa6bf7e8afe577bdd562))

#### add v0.51.1 operator notes ([`5c6fef4`](https://github.com/waterworkshq/orcy/commit/5c6fef4278d456c489d266684508c2be9b8bc869))

## 0.51.0 — 2026-12-13

### Bug Fixes

#### validate scheduled audit export cron and preserve occurrence artifacts (#593) ([`f9575ce`](https://github.com/waterworkshq/orcy/commit/f9575ce41ec50aab1910cb347e9ddc0396d1522a))

- fix(api): validate scheduled audit export cron and preserve occurrence artifacts

- Validate audit export cron expressions with UTC next-occurrence semantics at schedule creation and before any artifact write, isolate malformed legacy rows by schedule ID without touching pre-existing files, and write distinct atomic artifacts per schedule and stored due occurrence while exposing lastScheduledFor and lastExportPath for operator discovery.

- fix(api): restrict direct export filenames to exact canonical UTC timestamps

- Use the direct unhashed occurrence token only when scheduledFor roundtrips through Date.toISOString() in UTC so timezone-less legacy strings always receive deterministic raw-token hashing across host timezone changes, and clarify JSON object filter parsing in docs/ARCHITECTURE.md.

- fix(api): reuse scheduled export path helper and document artifact retention

- Derive scheduled export paths in processDueAuditExports through getScheduledExportRelativePath so writer and persisted lastExportPath cannot drift, and document across API and operational docs that per-occurrence artifacts are retained without automatic pruning.

- docs(human-guide): clarify lossy hash suffix on scheduled export filenames

- Match docs/API.md by noting the deterministic SHA-256 suffix added when schedule ID sanitization is lossy or the stored due token is not an exact canonical UTC ISO timestamp.

#### create Tasks through the served publication route (#595) ([`444cff5`](https://github.com/waterworkshq/orcy/commit/444cff5071849b9464d52a07606459abde5ea3b6))

- fix(cli): create Tasks through the served publication route

- `orcy task create-in-mission` still posted to the retired /missions/:id/tasks route, so a valid agent got 404 and the CLI blamed the supplied IDs. Publish through /missions/:id/task-publications under one attempt key per invocation, or under the key given with the new --attempt-key to resend the same input without a second Task. A settling Task is reported together with the key that resumes it. A refusal, including one replayed as HTTP 200, prints the served refusal and exits 1 without a Task, while authentication, access and transport failures keep their CLI messages. An empty key and an estimate that is not a positive whole number are refused before any request, since the route accepts a null estimate. The installed CLI guide now lists the flags and outcomes of the command.

- fix(cli): name the attempt key when a publication's outcome is unknown

- A lost connection, a timeout or a server failure can hide a publication that already committed, and the key generated for the invocation left with the process, so a rerun could create a second Task. Print that key with the failure so the same command resumes the attempt; an answer that refused the request outright keeps its one-line CLI message. An empty --estimated-minutes value is refused like any other estimate that is not a positive whole number instead of being dropped, and the installed CLI guide repeats every option in its resend example and uses a placeholder key, since a key identifies the whole input.

- fix(cli): keep the attempt key when a retry is refused

- The shared client reports only its last attempt, so a 4xx answer could not show that an earlier attempt of the same request had published nothing, yet the command dropped the generated key on exactly that answer. A success body that could not be read also rejected outside the client's error type and lost the key the same way. Name the key on every failure the route did not answer with a publication refusal: with no claim either way when the last answer was a 4xx, and as an unknown outcome otherwise. The usual CLI message is unchanged. A supplied key is trimmed first, because the server matches it verbatim and a padded copy would name a new attempt.

- fix(cli): point at the input when the API rejects a Task publication

- The line printed after a failure offered to resend the exact input, which for a request the API refused as invalid advised resending it unchanged to fail again. When the API's validation refused the input, the line now says to correct it first and still names the attempt key for an exact resend.

- fix(cli): name the reported problem when the API rejects a request

- The API answers VALIDATION_ERROR both when its schema refuses the input and when a database constraint refuses the request, so the line that told the caller to correct "this input" could blame the caller's input for a constraint failure. It now points at the reported problem and still names the attempt key.

- test(cli): tell the two rejected-request cases apart by name

#### drain in-flight daemon claims on stop (#602) ([`e380440`](https://github.com/waterworkshq/orcy/commit/e380440eb1dd0bd5004e3f208bbe45e3d3037015))

#### keep Habitat shortcuts from intercepting typing and dialogs (#611) ([`32507d9`](https://github.com/waterworkshq/orcy/commit/32507d90b0452a7bf863ddf927d2a5cb753cc58e))

- fix(ui): scope Habitat shortcuts to non-editing board context

- Skip Habitat bare-key shortcuts during rich text or contenteditable editing, when Ctrl/Meta/Alt modifiers or defaultPrevented are present, and while modal dialogs or drawers are active, while preserving Shift+? Help toggling, guarded Task-draft dismissal/restore, and bringing StatsModal and DependencyGraphModal onto the shared modal overlay stack for topmost Escape handling.

- test(ui): assert dialog accessible names and Shift board shortcuts

- Verify the resolved accessible dialog names in StatsModal and DependencyGraphModal tests and pin intentional Shift+N and Shift+D board shortcuts.

- fix(ui): ignore IME-composing Escape in HabitatPage and modal overlays

- Check KeyboardEvent.isComposing before handling Escape in both HabitatPage and useModalOverlay so canceling IME composition does not dismiss active dialogs, while preserving ordinary topmost Escape, TaskDetailModal isolation, and guarded Task-draft behavior.

- fix(ui): preserve modal Tab focus trap during IME composition

- Scope useModalOverlay's isComposing guard to Escape only so IME cancellation does not close dialogs while Tab focus trapping remains active.

#### stop replaying ambiguous unkeyed writes (#601) ([`0f34f95`](https://github.com/waterworkshq/orcy/commit/0f34f95ef74850baa2c02c1801b75e0ba4b19b5b))

- fix(cli): stop replaying ambiguous unkeyed writes

- Use an explicit replay policy for the CLI and MCP shared client. Retain retry behavior for safe reads and server-keyed publications, preserve request bytes for opted-in replays, and tell CLI operators when a write may have committed. Exercise the policy over real authenticated HTTP routes under post-commit response faults.

- test(api): isolate MCP rejection receipt identities

- Use dedicated synthetic identities for the rejection cases so the served rate limiter does not consume their budget during earlier scenarios. Report any failed fixture claim directly before reading its execution token.

- fix(shared): stop replay when request serialization fails

- Require a dispatched attempt before retrying an explicitly replay-safe request. Keep the original body, key, and content type across actual retries, and cover serialization failure without sending a request.

- fix(cli): report uncertain outcomes for interrupted writes

- Keep local write deadlines as terminal 408 errors and report uncertainty after an interrupted successful response. Preserve raw body failures for the legacy and keyed transports. Treat a connection as definitively unmade only when all reported connection attempts establish it.

- fix(cli): distinguish uncertain API write failures

- Name the HTTP status or response failure alongside the verify-before-retry message. Keep ambiguous connection failures distinct from confirmed connection refusal and avoid printing raw upstream error bodies.

- fix(cli): surface uncertainty in local write handlers

- Share uncertain-write diagnostics with Pulse and Skill write commands while preserving their ordinary operation-specific errors. Exercise post-commit response loss through both real CLI commands against the assembled API.

- fix(cli): flush uncertain write diagnostics before exit

- Set the exit status and let Node finish pending stderr writes for uncertain outcomes. Cover deferred stderr on the real CLI wire paths and budget the combined subprocess timeout for the two-command cases.

#### page the extraction review queue by keyset (#610) ([`552baf7`](https://github.com/waterworkshq/orcy/commit/552baf771703e436332bb3b327715a475ad4ec02))

- fix(api): page the extraction review queue by keyset

- The served review queue returned only the newest 50 proposals with no way to reach older ones, and its documented `limit` failed validation because the query schema expected a number where the URL supplies a string. The queue is now read as keyset pages ordered by `lastSeenAt` then `id`: `limit` parses as a strict decimal integer in the 1-100 range, an opaque `cursor` continues after the last entry served, every page reports `nextCursor` (null on the last page), and the status and finding-type filters apply in SQL before the limit. Human-only and Habitat admission, the entry shape, detail and CAS decisions are unchanged.

- fix(api): accept a review queue cursor only exactly as issued

- Buffer's base64url decoder is lenient: it drops characters outside the alphabet and ignores padding, so a cursor with punctuation appended, a padded copy or a token in the standard base64 alphabet all decoded to the position of a valid one and was served, and a token naming any text as its instant was accepted as well. The parser now requires the instant in the form the queue issues and accepts a token only when encoding the decoded position reproduces it byte for byte. The contract text also states that newly proposed findings sort ahead of an earlier cursor and that a cursor nothing follows returns an empty page.

- fix(api): tighten review queue cursor and limit checks

- A canonical cursor could still name an instant the queue never writes: Date.parse accepts 2026-02-30 and 24:00:00 and silently moves them to the next valid instant, so such tokens passed the shape and finiteness check. The instant must now round-trip through Date unchanged. Separately, the service's own limit clamp bounded only the top of its range, so a caller bypassing the route schema could pass 0 or a negative limit and read an empty page or every row, or a fractional limit and hit a database error; any limit is now brought into 1-100. The contract text states that cursor validation covers form and field structure, not whether a token was issued.

- docs(api): say what review queue cursor validation checks

- The contract sentence could be read as checking that a cursor was issued: it called cursors "altered" and said edited copies are refused, while a token built in the canonical form is accepted as a position whether or not the queue issued it. The sentence now names what is checked (the canonical encoding of an instant in the form the queue writes, and a non-empty id), states that issuance is not checked, and limits refusal to copies outside that form.

#### count all qualifying events in Habitat summary periods (#600) ([`976b6f3`](https://github.com/waterworkshq/orcy/commit/976b6f3b48739f41df5eb98c6219d6ae8be15f1c))

- fix(api): count all qualifying events in Habitat summary periods

- Aggregate Task and Mission event counts per reporting period directly in SQL instead of counting from the 500-event narrative sample, while preserving bounded mission narratives, end-exclusive bucket boundaries, cycle-time calculation, and truthful digest period rendering. Fixes #250.

- fix(api): normalize event timestamps for Habitat summary comparisons

- Normalize space-separated datetime('now') defaults and explicit offset timestamps to UTC instants in SQL period aggregation, event window filters, and summary narrative bucketing so persisted events on period boundaries are counted accurately.

- fix(api): keep event timestamp bounds sargable and format digest UTC times consistently

- Add sargable +-1-day raw-column timestamp range bounds alongside normalized instant predicates, restore index-friendly timestamp ordering in event queries, and parse space-separated UTC timestamps via storedDeadlineEpochMs when formatting digest lines.

- fix(api): guard empty period lists in summary range helpers

- Add explicit empty-period precondition checks to periodRangeBounds and buildPeriodCaseSql with unit test coverage.

- perf(api): skip unused total count queries when sampling summary narratives

- Add optional includeTotal filtering (defaulting to true) to getEventsByHabitatId and getMissionEventsByHabitatId and pass includeTotal: false from boardSummaryService narrative fetches so summary requests avoid redundant full-window count queries while keeping existing caller total and order contracts unchanged.

- docs(api): clarify includeTotal JSDoc default behavior on event filters

- perf(api): materialize period timestamp normalization once per candidate row

- Use a MATERIALIZED CTE in getTaskEventCountsByPeriods and getMissionEventCountsByPeriods alongside a canonical UTC ISO GLOB fast-path in normalizedTimestampSql so coarse-filtered candidate rows normalize once instead of per bucket predicate, preserving complete aggregates, sargable bounds, and caller contracts.

- fix(api): restore full SQLite strftime normalization across all stored timestamps

- Drop the shape-only GLOB fast path in normalizedTimestampSql so noncanonical SQLite-valid timestamps (such as 24:00 midnight rollovers, non-leap Feb 29, and invalid clock fields) normalize identically to SQLite strftime while keeping the single-pass MATERIALIZED CTE in period aggregates, and add independent noncanonical boundary regression tests.

- test(api): cross midnight buckets in served 24:00 rollover summary test

- test(api): move invalid-clock timestamp inside today's summary window

#### consume served plugin enrollment and run arrays (#620) ([`0052d8a`](https://github.com/waterworkshq/orcy/commit/0052d8a6627a5a4f116b94c2884b55e5c3822e0b))

- fix(ui): consume served plugin enrollment and run arrays

- Habitat Plugin settings read the enrollment and run endpoints as wrapped objects and normalized fields, so served bare arrays always rendered as empty and enabled enrollments appeared off with missing enrollment dates. Update the UI plugins domain types and PluginsTab row mapping to read bare arrays, map integer enabled (0/1) and enrolledAt timestamps, reject non-array responses, and show independent per-query failure details alongside genuine empty states, while documenting the served endpoints and remaining catalog and mutation caveats.

- fix(ui): reject malformed plugin list entries and align docs

- Reject non-object array members in PluginsTab instead of silently dropping them, update the API reference table of contents anchor to match the Plugin Enrollments & Runs heading, and clarify that the pre-existing PATCH authorization check also blocks enrollment config updates.

- fix(ui): scope pending enrollment toggle state per row

- Track in-flight enrollment toggles per row ID in PluginsTab so updating one enrollment does not disable sibling rows' switches.

- docs(api): document plugin enrollment and run refusal codes

- Add refusal status codes for the plugin enrollment, run, and catalog endpoints in docs/API.md and rename the synthetic test header constant in pluginsContract.test.ts to avoid secret-scanner false positives.

- docs(api): document actual duplicate enrollment refusal

- Document that duplicate plugin enrollment returns 500 REPOSITORY_ERROR as served by pluginEnrollment.create rather than 409, keeping backend behavior untouched.

#### apply Habitat filters to each view's data (#619) ([`2e15751`](https://github.com/waterworkshq/orcy/commit/2e1575177ac31f1c25c35fe7be8a05ad5ea42f71))

- fix(ui): apply Habitat filters to each view's data

- test(ui): verify compatible Habitat saved filters

- fix(ui): keep Habitat search and selection in sync with filters

- fix(ui): scope Task selection to the mounted Habitat Table

#### keep parallel workflow gates distinct and selectable (#275) (#630) ([`b2bc2d4`](https://github.com/waterworkshq/orcy/commit/b2bc2d40b9f49a0420ce0c9474e66f0219ee2fd1))

- fix(ui): keep parallel workflow gates distinct and selectable (#275)

- test(ui): verify 12px SVG hit target via normal offset in Playwright fixture

- test(ui): compute CTM-scaled hit offset and assert transparent hit path

#### authorize enrollment mutations against the route's Habitat, administrators only for removal (#622) ([`557373a`](https://github.com/waterworkshq/orcy/commit/557373a4f705905a78cd581617ab8b5af5e5255e))

- fix(api): authorize enrollment mutations against the route's Habitat

- PATCH and DELETE on a Habitat's plugin enrollments ran the shared Habitat guard, which reads the `:id` route parameter first, and there `:id` names the enrollment. The enrollment was looked up as a Habitat, so both routes answered `404 Habitat not found` to every caller and an enrollment could not be enabled, reconfigured, or removed. The access check now runs on the Habitat named by the route; response shapes, the local-actor policy, and the missing-enrollment refusals are unchanged.

- refactor(api): use the habitat-id guard on the mark-run-lost route

- The mark-run-lost route spelled out the same `habitatId`-bound habitat check as an inline preHandler next to the shared `requireHabitatIdAccess` guard, so one check sat under two implementations and the route inventory recorded it as an anonymous handler. The route now uses the shared guard; its behavior is unchanged.

- fix(api): restrict enrollment removal to human administrators

- Removing a plugin enrollment now needs a human JWT with the admin role and access to the Habitat named by the route. An agent API key is refused, and so is a signed-in non-administrator before the Habitat or the enrollment is looked at. Enabling and reconfiguring an enrollment keep the local-actor policy and the membership check. The Settings tab integration test had pinned the earlier false "Habitat not found" answer for a toggle; it now expects the served update and covers the refusal a Team member gets on removal.

- docs: describe administrator-only enrollment removal

- The plugin enrollment guide and the API reference said that enabling, reconfiguring, and removing an enrollment fail with "Habitat not found". They now state that those calls work for anyone with access to the Habitat, that removal is for human administrators only, and which refusal each caller gets.

- test(api): pin the untouched sibling row and a member's reconfigure on enrollment removal

- The removal success cases only checked that the other Habitat's enrollment still existed, and a Team member without the admin role was never shown reconfiguring an enrollment. A successful removal now compares the other Habitat's enrollment with its state before the call, and the same non-admin member enables and reconfigures the enrollment, alongside the administrator.

#### expose audit exports on Habitat Activity (#634) ([`78f1f34`](https://github.com/waterworkshq/orcy/commit/78f1f3465b4ab117c7c8adf827003f800e5f0239))

- test(ui): download audit exports through the served route and a real browser

- The Audit Export dialog now has two proofs that it saves the attachment the server serves. A vitest crossing test drives the production transport against a real Fastify instance serving the real audit export route over a socket with a human JWT, and compares the Blob handed to the browser with an independent read byte for byte: two-event and empty CSV, JSON and JSONL exports, the dialog's filters, and the route's own 401 and 404 refusals. A standalone Chrome check bundles the real dialog with its session provider and toaster, clicks Export against byte recordings of the served route and reads the saved file from disk: verbatim bytes, the served MIME, a dated filename, no file on a refusal, and nothing saved or announced when the account changed while an export was in flight. The transport change both tests depend on arrived with the audit filter fix; no production code changes here.

- fix(ui): expose audit exports on Habitat Activity

- Make the existing audit export dialog available from the routed Habitat Activity page, associate its controls with their labels, and suppress late downloads or notifications after leaving its Habitat. Verify the route, focus, account and Habitat retirement, and native downloads alongside the served attachment contract.

- test(ui): keep standalone browser registrations mergeable

- Place the audit export test registration separately from other controls so concurrent additions retain both browser and typecheck coverage.

- test(ui): append audit browser coverage independently

- Keep the shared browser controls list compatible with concurrent additions while retaining the audit export spec.

- test(ui): isolate audit browser tests and stabilize filenames

- Keep the standalone audit export spec out of the general browser harness and compare independently generated filenames without assuming both requests cross UTC midnight together.

- test(ui): preserve concurrent browser harness exclusions

- Keep the standalone audit exclusion independent of other harness changes and exercise filename comparison across a UTC date boundary.

- fix(ui): finish audit exports after dialog dismissal

- Keep the current Habitat export mounted while its dialog is hidden so a pending response can complete, while remounting on Habitat changes retains the retirement boundary.

- test(ui): provide download icon in Activity page mock

- Keep the Activity page tests aligned with the audit dialog while it remains mounted for in-flight exports.

- fix(ui): allow cancelling pending audit exports

- Abort the active Habitat audit request on explicit cancellation or retirement, fence late results by request identity, and restore fresh filters when reopening an idle dialog.

#### attribute Agent review rates to submission attempts (#640) ([`76ee929`](https://github.com/waterworkshq/orcy/commit/76ee929290e5085c32fa3ee67b12f66e9a9080f8))

- fix: attribute Agent review rates to submission attempts

- perf: narrow review-rate event reads before linkage

#### fill only vacant human review slots (#599) ([`bc49d81`](https://github.com/waterworkshq/orcy/commit/bc49d81959d49504b599d50692d2e984a03a2a56))

- Count live human assignments against the frozen review rule and reserve the SQLite writer while filling vacancies. Keep reviewer history and finality on their existing paths.

#### preserve GitHub issue snapshot ordering (#606) ([`1fd5010`](https://github.com/waterworkshq/orcy/commit/1fd501038d18055ac47c2cec6f01d2346e62b6c4))

- fix(api): preserve GitHub issue snapshot ordering

- Skip stale GitHub snapshots before integration side effects and carry the candidate watermark when promoting its Mission. Apply equal-time and undated deliveries with the known provider time preserved.

- fix(api): preserve candidate ordering when enabling auto-import

- Check the same-connection GitHub candidate after reserving the admission transaction. Skip strictly older snapshots and carry the candidate watermark when an admitted snapshot has no comparable time.

- fix(api): commit GitHub issue snapshots atomically

- Commit linked Mission fields, audit rows, and the provider timestamp together. Include the automatic admission audit in its existing reservation so a failed write cannot leave a partial snapshot.

- fix(api): preserve automatic-import audit timing

- Keep the automatic creation audit after admission commits. Preserve the admitted provider timestamp if the audit fails, while committing linked GitHub refresh changes atomically.

#### verify wizard journal commit identity ([`333c158`](https://github.com/waterworkshq/orcy/commit/333c158675852a177959cf0d90681b85b75cb8e0))

- Require durable transaction proof before clearing an installer journal. Preserve committed files when an interrupted journal overlaps them.

#### preserve authoritative CI pipeline status ([`d66a7c2`](https://github.com/waterworkshq/orcy/commit/d66a7c27b9bbff5623c84d608e98604c6399a9f6))

- Keep parent pipeline results authoritative and record child jobs in Task history.

#### honor standalone daemon environment settings ([`652bbb7`](https://github.com/waterworkshq/orcy/commit/652bbb787caa5308d7e2d33461424619f20948eb))

- Apply flag, environment and default precedence for standalone daemon settings. Validate new environment inputs before startup.

#### show saved Habitat settings without false save feedback ([`e5814eb`](https://github.com/waterworkshq/orcy/commit/e5814ebfd9bc936ce1ef72cbcbc6efbeca752cbc))

- Show saved Worktree and Automation settings as read-only when the server would discard edits.

#### recover stranded extraction first attempts ([`4ec7abd`](https://github.com/waterworkshq/orcy/commit/4ec7abda5b6ffc3a1ea5f0e7cad5bb4f80e758b9))

- Reserve extraction work and its first attempt atomically. Reconcile older reservations after startup with durable progress and bounded pacing.

#### export a reachable API address from Agent registration ([`0e4f024`](https://github.com/waterworkshq/orcy/commit/0e4f0240fc17d4db533dec36d05ce0307899ddb3))

- Use the reachable API address consistently in the on-screen Agent setup instructions, clipboard bundle and download.

#### measure completed Mission stays ([`3a3dba1`](https://github.com/waterworkshq/orcy/commit/3a3dba190423758e69d9d6354ded35a1be33b783))

- Count one sample per completed Mission stay and report it by exit time.

#### associate Mission edit labels with their controls ([`45af173`](https://github.com/waterworkshq/orcy/commit/45af1734f9da3a32a52c3a44e2fb2b789b09e617))

- Give Mission edit fields accessible names, including the rich-text Description and release controls.

#### bind main pre-push checks to the proposed commit ([`19fd293`](https://github.com/waterworkshq/orcy/commit/19fd2934b27f3f51f50c2415f2265023dd43e138))

- Run the local main gate only when the pushing checkout can be verified against the proposed commit.

#### honor offset-only Habitat Task pagination ([`5426958`](https://github.com/waterworkshq/orcy/commit/5426958a34cb735cbfa61fa9adb1c28471458325))

- Apply offsets with or without a page-size limit and preserve the total across all matching Tasks.

#### display stored Scheduled Task times in UTC ([`5decca5`](https://github.com/waterworkshq/orcy/commit/5decca56f344a0e07c4afd072d106aa058d389d9))

- Show accepted end-of-day times as next-day midnight and preserve the stored instant on metadata-only saves.

#### report purge deletion failures and keep manifest for retry (#658) ([`1691f8e`](https://github.com/waterworkshq/orcy/commit/1691f8e12212984af79ca3236fa4d093c37f89f2))

- fix(installer): report purge deletion failures and keep the manifest for retry

- Name each purge file that could not be removed and exclude it from the removed list, mark the uninstall failed so the manifest is kept and the CLI exits nonzero, and keep already-absent targets successful so a retry after the fault is lifted can finish the purge.

- fix(installer): unlink purge targets unconditionally so stat failures cannot masquerade as removals

- existsSync returns false for dangling symlinks and unstattable paths, which counted those targets as removed and deleted the manifest while they remained; unlink directly and let the ENOENT branch treat only genuinely absent targets as success, with a dangling-symlink regression test.

#### keep CI log artifacts truthful and guard run ordering (#659) ([`2722781`](https://github.com/waterworkshq/orcy/commit/2722781c4bae1df0e34e87cb03db0e16a3d08024))

- fix(api): keep CI log artifacts truthful and guard run ordering

- Label GitHub and GitLab CI log artifacts accurately across queued, running, cancelled, passed, and failed states, converge progress and redeliveries to one log artifact per run and role while preserving unrelated and user-provided artifacts, and reject stale or older-attempt progress against terminal and further-progressed runs while accepting newer provider-backed attempts.

- fix(api): accept strictly newer provider timestamps on terminal retries

- Allow terminal and non-terminal pipeline runs to advance when a delivery carries a strictly newer provider updated_at timestamp and attempt numbers do not indicate the same or an older attempt, while still rejecting missing stored timestamps, older or equal timestamps, and older attempts. Also accept newer rerun attempts on legacy non-terminal rows and clarify contract docs.

- fix(api): guard CI artifact name and url types on webhook delivery

- Check that artifactInfo.name and artifactInfo.url are strings before trimming so payloads omitting workflow_run.name fall back cleanly to the provider default instead of throwing, and add a served regression test covering omitted names and out-of-order retry timestamps.

- fix(api): keep non-terminal progress rank check unconditional

- Enforce PIPELINE_PROGRESS_RANK unconditionally for non-terminal pipeline runs so GitLab states mapped to queued (such as manual or waiting_for_resource) with a newer timestamp cannot regress an in_progress run back to queued, reserving timestamp-based reopening for terminal runs.

- fix(api): order GitLab pipeline retries via documented finished_at

- Read object_attributes.finished_at on GitLab pipeline webhooks instead of synthetic updated_at or run_attempt fields so job retries that complete with a strictly later finished_at advance terminal runs and update the log artifact, while transient running deliveries without finished_at and older or equal finished_at values remain blocked. Also advance stored provider timestamp on strictly newer terminal outcomes, rebuild GitLab test fixtures on the documented payload, and clarify docs.

#### preserve padded dotenv secrets during update replay (#661) ([`c5d41f9`](https://github.com/waterworkshq/orcy/commit/c5d41f95243e79d111a448067c24ecdfe91ae7c4))

- fix(installer): preserve padded dotenv secrets during update replay

- Trim each existing .env key (and drop a dotenv export prefix) the way the API's dotenv parser does, so JWT_SECRET and ORCY_REGISTRATION_TOKEN assignments with whitespace before = are recognised as present instead of being treated as missing and appended again with generated values; managed PORT, HOST and ORCY_API_URL still follow the recorded intent, missing secrets are still generated, the backup behaviour is unchanged, and older manifests without endpoint intent still leave .env alone.

- fix(installer): share dotenv key normalization with the token reader

- Extract the trimmed, export-aware .env key normalization from the replay writer into one helper used by both env readers in the file, so a padded or export-prefixed ORCY_REGISTRATION_TOKEN assignment is recognised by readRegistrationToken exactly as the API's dotenv loader and the replay writer recognise it; canonical assignments behave exactly as before.

- fix(installer): regenerate blank dotenv secrets instead of preserving them

- Judge secret presence by the dotenv-effective value: whitespace-only and quote-only JWT_SECRET or ORCY_REGISTRATION_TOKEN assignments read back as empty and are now treated as missing and generated, while present values (including quoted ones) are still preserved verbatim and managed endpoint fields still follow the recorded intent.

- fix(installer): unquote the registration token the way dotenv does

- Lift the quote unwrapping used for secret-presence checks into a shared effective-value helper and use it in readRegistrationToken, so a quoted ORCY_REGISTRATION_TOKEN is returned unquoted (matching the API) and a quote-only value reads as absent instead of as a literal token.

- fix(installer): return the last duplicated registration token like dotenv

- Keep scanning .env in readRegistrationToken so duplicated ORCY_REGISTRATION_TOKEN assignments resolve to the last occurrence — the value dotenv 17 loads for the API — instead of returning the first, stale value that would be rejected at registration; a last empty value reads as absent.

- fix(installer): preserve quoted whitespace in the registration token

- Drop the trailing trim in readRegistrationToken so whitespace inside a quoted ORCY_REGISTRATION_TOKEN is preserved exactly as dotenv reads it; unquoted values are still trimmed by effectiveEnvValue and a quote-only value still reads as absent.

- fix(installer): treat a whitespace-only registration token as absent

- Judge token presence by the trimmed effective value while returning the value verbatim, so quoted whitespace inside a real token is preserved as dotenv reads it but a whitespace-only assignment reads as null and no blank registration header is sent.

#### preserve service and journal until rollback teardown is confirmed (#666) ([`2451b9c`](https://github.com/waterworkshq/orcy/commit/2451b9c6bff3e0bd8452632eb12ba0c1f56f8264))

- fix(installer): preserve service and journal until rollback teardown is confirmed

- Wizard rollback now gates file reversal on the managed service teardown: a denied or ambiguous systemd or launchd result reverses nothing, preserves the service definition, wrapper, runtime and the original journal, and fails recovery before any fresh install begins, while a manager-confirmed absent service proceeds as before. The noninteractive recovery command exits nonzero on incomplete rollback so a retry after the manager fault is lifted resumes from the retained state. Contract documented in the install guide and architecture docs.

- docs(installer): state that any incomplete rollback exits nonzero

- Recovery whose rollback is incomplete for any reason keeps the journal, does not start a fresh install, and exits nonzero; documented in the install guide and the transactional-installer architecture section.

- fix(installer): drop the staging record when a failed teardown restores the unit

- A failed managed teardown restores the staged unit backup to its original path but left the staging record behind, so a retry after the unit changed between attempts failed on a stale identity instead of restaging. The verified restore now removes the record it no longer needs; a failed delete is harmless because the retained record still matches the restored file. Covered by the rollback daemon-reload tests at unit and entry level.

- test(installer): lock the ledger-overlap gate for wrapper-only journals

- A committed manifest referencing the service definition also references the wrapper recorded before it, so a wrapper-only interrupted journal overlaps the manifest, classification withholds rollback, and the wizard preserves the prior service and both ledgers. Locking that invariant keeps the fixed-path rollback teardown safe by construction rather than by ordering accident.

#### add served replacement exports (#664) ([`ba742ac`](https://github.com/waterworkshq/orcy/commit/ba742ac9c380e5f651d968db37a3cfc3c1ddf553))

- fix(api): add served replacement exports

- Expose opt-in v3 Habitat replacement manifests with explicit domain dispositions and source-ID comment parents while preserving compatible v2 export and legacy import behavior.

- fix(api): harden replacement comment handling

- Enforce Habitat access for served v3 exports, carry comments with replaced Missions, and clear both comment stores for native comment dispositions while preserving legacy cleanup.

- fix(api): validate v3 export selections

- Reject incoherent replacement selections at the served boundary while preserving settings-only exports and legacy v2 section handling.

- fix(api): align v3 export contract

- Reject incoherent replacement selections, document portability limits, and pin parent-comment consistency and coherent partial imports.

#### count each source Pulse once in top clusters (#679) ([`ad916df`](https://github.com/waterworkshq/orcy/commit/ad916df8c5e2994e4d90f017e570010c7d7b4794))

- Top-clusters signalCount now adds each finding's source Pulse once plus each distinct corroborating Pulse once, so legacy findings that repeat their source in the corroborating projection no longer double-count or distort ranking; canonical data counts unchanged and the REST route and MCP top_issues agree.

#### keep legacy import receipts with their own attempts (#677) ([`bf6b387`](https://github.com/waterworkshq/orcy/commit/bf6b3872febfb873c2ba19be4a7e1a20f7275ff7))

- fix: distinguish legacy import attempts by content and intent

- Bind legacy import identity to canonical content, route mode, replacement target, and actor. Replay historical receipts only on equal durable evidence, proceed for provably different requests, and refuse ambiguous current or historical state before writing.

- docs: separate legacy retry capability from export row

- Place the legacy import retry capability after an unchanged table row so independent export documentation changes merge cleanly.

#### send explicit field clears from task update (#681) ([`89bd128`](https://github.com/waterworkshq/orcy/commit/89bd1284129a471c76d428579406aed0d8d55d39))

- fix(cli): send explicit field clears from task update

- Treat an empty --description value as an empty description and an empty --capabilities value as an empty capabilities array in the task update command, while an omitted option still sends no field, so a clear no longer collapses into an empty update that left the stored values in place.

- docs(cli): scope the task update clear wording to its fields

- State that an empty value clears only the description and capabilities options, and spell out that empty title or priority values leave the stored value unchanged, an empty estimate is refused, and an empty domain sends an empty domain.

#### report remote webhook failures when the signing secret is unavailable (#680) ([`3b8b98d`](https://github.com/waterworkshq/orcy/commit/3b8b98ddb0c19a0c349581e11a569fa156f99280))

- fix: report remote webhook failures when the signing secret is unavailable

- The missing-secret branch in the compact remote webhook dispatcher now attempts the same webhook.delivery_failed SSE and notification reporting as HTTP and transport failures, with the fixed secret-free reason that is already recorded in the delivery ledger, after recording the single failed delivery and making no send request. Operator guidance names where the failure appears and how a supported configuration is restored.

- fix: keep remote webhook failure reports when the ledger write fails

- Mirror the HTTP settlement fallback in the unavailable-signing-secret branch so a failed status write settles via the fallback update, still reports the fixed reason once, and does not abort dispatch to later endpoints.

- fix: contain a failed fallback settlement write for remote webhooks

- When both the unavailable-secret settlement write and its fallback fail, log the fallback failure and still attempt the operator report and later endpoints instead of aborting dispatch.

#### keep reopened Mission edit draft when an earlier save finishes (#678) ([`c0b8576`](https://github.com/waterworkshq/orcy/commit/c0b85763b7800020fa5fa31d912fafc8ad5a356b))

- fix(ui): keep reopened Mission edit draft when an earlier save finishes

- Scope each Mission edit save continuation to the presentation that started it: MissionDetailPage numbers each Edit opening and EditMissionForm ends its continuation token on dismiss, reopen, mission switch, or unmount (with the account-session liveness guard Create uses), so a late success or conflict neither closes nor toasts into a reopened draft while mutation cache reconciliation still runs.

- fix(ui): report a dismissed Mission save outcome when no newer Edit is open

- Make the Mission edit save continuation three-way: silent only while a newer presentation is showing (reopened, or another Mission with Edit open), toast-only when the starting presentation was merely dismissed and nothing newer is open, and toast-plus-close for the current presentation, with both dismissed-without-reopen journeys covered alongside the reopened and current controls.

- fix(ui): scope Mission edit pending state to its submitting presentation

- Derive the Save button loading and disabled state from the submitting presentation token instead of the shared mutation observer, so an abandoned pending save cannot hold a reopened editor behind it, and extend the stale-success journey to pin the reopened draft next-save conflict against its captured baseline.

- test(ui): pin concurrent reopened Mission save against held first PATCH

- Strengthen the reopened-editor journey to submit its own PATCH while the abandoned first save is still held, then settle the saves in order, keeping the three-way continuation rule pinned end to end.

- test(ui): assert reopened Mission save pending state clears on conflict settle

- Add the positive pending leg for a reopened Mission edit: while its own PATCH is held Save is disabled with its spinner even after the abandoned first save settles silently, and a conflict settle keeps the draft with Save enabled and no spinner.

#### label blocker score bonus with its four-task minimum (#708) ([`68e75ea`](https://github.com/waterworkshq/orcy/commit/68e75eaa52ab8cb56539b3bbb0b7664aaad9ca08))

- fix: label blocker score bonus with its four-task minimum

- The shipped default blocker rule matched strictly more than three dependents, so its name now says four or more tasks while the identifier, threshold, bonus, and precedence stay unchanged.

- fix: show effective minimum in dependency count summary

- The dependency count summary rendered the strict greater-than value as a plus minimum, so a greaterThan of three read as three-plus deps instead of the four that actually match.

- test: pin dependency count summary effective minimum

- Adds a settings-tab assertion that a strict greater-than-three dependency condition summarizes as blocking four-plus deps, so the display cannot drift back to the strict value.

#### bound agent extraction maxAgeSeconds at ten years (#710) ([`21c595c`](https://github.com/waterworkshq/orcy/commit/21c595c0235581efb0321a5667aa5abdaf641632))

- fix(api): bound agent extraction maxAgeSeconds at ten years

- The agent accepted-finding list route validated maxAgeSeconds as a positive integer with no upper bound, so values above the ten-year ceiling the human route already enforces were accepted and a value beyond the JavaScript Date range reached the cutoff construction and failed as a 500 instead of the typed validation response. The agent schema now applies the same MAX_FINDINGS_AGE_SECONDS ceiling, so the accepted maximum still filters, an omitted or small valid age is unchanged, and any larger value returns the existing 400 VALIDATION_ERROR response through the registered route. Route tests cover the omitted, small, maximum, and above-bound cases with a synthetic agent fixture, and the API reference states the bound for the agent parameter.

- fix(api): parse agent extraction maxAgeSeconds as a plain decimal

- The agent route coerced maxAgeSeconds with Number(), so exponent, hexadecimal, space-padded, and lossy fractional literals were silently reinterpreted (1000, 16, 5, and 1 seconds respectively) instead of refused, applying a different filter window than requested. The schema now parses the value as a strict decimal integer string and pipes it through the same positive ten-year bound the human route enforces, so plain decimal values filter exactly as before and every other form returns the existing typed validation response. Route tests cover the non-decimal literals alongside the omitted, small, maximum, and above-bound cases.

#### point subscription commands at the served Habitat stream (#711) ([`d41afb1`](https://github.com/waterworkshq/orcy/commit/d41afb1fa32d80ece73218f191224c7c9b95ff0e))

- fix(cli): point subscription commands at the served Habitat stream

- Keep subscription subscribe and unsubscribe registered but make each print one diagnostic line and exit 1 without any network request, since the API serves no HTTP subscription toggle. Replace the installed CLI guide's advertised toggle commands and the matching INSTALL.md example with the served SSE Habitat stream, its authorization, and its actual event capabilities.

- fix(cli): use the mounted stream path in the subscription diagnostic

- Name the exact wire path GET /sse/habitats/:id/stream in the unavailable-subscription diagnostic and the INSTALL.md example, since the stream routes mount under the /sse prefix. Extend the transport spy assertions to every mocked client verb so a switch to another HTTP method cannot pass the no-request test.

#### retain and replay unacknowledged terminal session outcomes (#686) ([`e3b6473`](https://github.com/waterworkshq/orcy/commit/e3b647386f9f698b0e07b44600607534553a87ea))

- fix(api): keep an accepted terminal daemon session unchanged on a repeated status write

- A status update that meets an already-terminal session no longer rewrites its last progress and timestamps. The monotonic fence already ignored the status, but the progress such a write carried was still stored. The recovery drive still runs, so repeating a terminal write whose acknowledgement was lost completes the accepted write's task-side effects without altering the accepted record. A PATCH without a status and a status write for an active row keep storing progress as before.

- fix(daemon): retain and replay unacknowledged terminal session outcomes

- The standalone daemon now records a session's terminal outcome before its first delivery and retries it every 30 seconds while the API has not acknowledged it, instead of forgetting it behind a healthy heartbeat. The record lives beside the daemon credentials, holds no credential or execution token, and is bounded to 64 outcomes kept for 24 hours. At the next start the recorded outcomes are replayed before startup recovery and the daemon does not poll until they are acknowledged, so a known result is no longer replaced by the generic restart result. A final refusal drops that record, and an outcome given up is logged as unresolved. The embedded engine keeps its best-effort writes.

- fix(daemon): send and retain one sanitized session progress

- The standalone daemon now sanitizes a session's progress once and uses that value for both its retained outcome and the first delivery: the execution token is removed, credentials are redacted and the text is capped to what the API accepts. The first attempt and every retry therefore carry the same text, and an over-long final chunk no longer leaves a session that cannot settle. A record read back from disk is sanitized the same way before it is replayed. When the first delivery itself meets a session the API already ended with a different terminal status, the daemon reports that its outcome was not applied, as it already did for retries.

- fix(daemon): keep an unacknowledged stop release and omit an empty progress

- A release sent while the standalone daemon stops now rejects when the API does not take it, so the session manager keeps the outcome and replays it at the next start instead of dropping it. A session that reported no progress sends no progress field on its terminal update: the API refuses a null, so that update was rejected on the first attempt and on every retry, and the outcome was then given up as a final refusal.

- fix(daemon): scrub an id-shaped execution token from a record read back from disk

- A record read back from disk no longer knows the claim's execution token, and that token has the shape of every other id a worker prints. Before such a record is replayed, any id in that shape is now removed from its progress except the record's own task and session ids, so a record this process did not write cannot carry an execution token to the API. Records this module writes were already scrubbed exactly.

- fix(daemon): match an echoed execution token in any case

- The by-value scrub of a claim's execution token now matches it without regard to case, like the scrub a record gets when it is read back from disk. A worker that echoed its token in upper case kept it in the retained record, in the session row and on the first delivery.

- fix(daemon): sanitize recorded and replayed session progress the same way

- One sanitizer now serves the outcome a daemon records and the record it reads back from disk, so the first attempt, every retry and every replay carry the same text. Besides credentials and the claim's execution token, it removes every other id in the token's shape except the session's own task and session ids, and it reads those ids without regard to case, so a worker that printed its own task id in upper case does not lose it on replay.

- fix(daemon): keep other ids in a session's final progress on the first attempt

- A fresh record again removes only the live execution token, credentials and the length over the API's limit; every other id stays as the worker printed it, as it always did. The id-shape scrub stays where the token is unknown: on a record read back from disk, which keeps its own task and session ids in any case.

#### disable wiki tree filters during published-only search (#720) ([`3f8533a`](https://github.com/waterworkshq/orcy/commit/3f8533a30d692b5cb087ad3d6b22cca0548fd98a))

- While a wiki search is showing, disable the status and tag selects and note that search covers published pages, leaving the selected tree filters untouched so clearing the search restores the filtered tree exactly as it was.

#### identify plugins by served id and separate load failures (#718) ([`42fd61a`](https://github.com/waterworkshq/orcy/commit/42fd61a773a85f85ac0fcf18eb6d2ef49f2dd021))

- fix(ui): identify plugins by served id and separate load failures

- The Habitat settings Plugins tab now falls back to the served plugin id when no name is present, partitions catalog entries carrying an error into a Failed to load group showing the identifier and a generic failure line without the raw error or the fallback version, and preserves the empty-catalog and failed-request states.

- fix(ui): fall back past empty plugin identifiers

- pluginDisplayName and the catalog list keys now use || instead of ?? so an empty-string name or id falls through to the served identifier instead of rendering a blank title, matching the surrounding version and description guards; a regression test pins the empty-name and empty-id fallbacks.

#### distinguish workflow read failures from an unattached workflow (#719) ([`bbb81ce`](https://github.com/waterworkshq/orcy/commit/bbb81ce4433f03d266f5ff825da5b71b09b20d3b))

- fix(ui): distinguish workflow read failures from an unattached workflow

- The Mission Workflow tab rendered the unattached message for every failed read. It now reserves that state for the confirmed no-workflow 404, shows an administrator-access message on a 403, and shows the server error with a Retry refetch for any other failure, including a missing-Mission 404.

- fix(ui): disable workflow Retry while a refetch is in flight

- Pass the query fetching state to the Retry button so it cannot launch concurrent refetches while one is already pending.

#### refresh open Sprint panel after stream reconnect and refused actions (#721) ([`915a18f`](https://github.com/waterworkshq/orcy/commit/915a18f14a8ed60e30b06dfa9f469aab45b70df4))

- fix(ui): refresh open Sprint panel after a stream reconnect and refused actions

- HabitatPage now passes an onReconnect callback to useSSE that invalidates the Sprint list and active queries for the open Habitat, so a Sprint completed by a peer during a stream gap converges instead of keeping its stale Complete action; each mutating Sprint action in the panel now also refreshes those queries in its error path alongside the error notification, since a refusal means the panel view is stale.

- fix(ui): cancel in-flight Sprint reads before reconnect invalidation

- A Sprint read started before a stream gap and still in flight at reconnect could satisfy the reconnect invalidation with its pre-gap response, because a refetch with no cached data reuses the in-flight request; cancelling the Sprint list and active queries before invalidating them (the ActivityPage pattern) forces fresh post-gap reads.

#### abort cleanly when the API port or host prompt is canceled (#722) ([`2aff02e`](https://github.com/waterworkshq/orcy/commit/2aff02ef41422b598cbcc2b5d5cd404b3e66b2c6))

- fix(installer): abort cleanly when the API port or host prompt is canceled

- Canceling either endpoint prompt now follows the wizard's existing clean abort path, printing Aborted. and returning before any later prompt, journal, env, package, or service work, instead of feeding Clack's cancel symbol into port parsing or carrying it into the install plan.

- fix(installer): let an empty API port submit accept the offered default

- Clack port validation ran before its finalize step substitutes the offered default, so pressing Enter alone was rejected instead of accepting that default; empty input now passes validation and takes the default, while non-empty non-digit input is still rejected.

#### label Habitat Board search as Mission search (#731) ([`e4a5371`](https://github.com/waterworkshq/orcy/commit/e4a537164387601fbb429ab371db5a5334be6e42))

- Board view searches Missions, so its placeholder now reads 'Search missions...' instead of 'Search features...'. Mounted typing and slash-to-focus tests use the new wording; Table search ('Search tasks...') and its behavior are unchanged.

#### summarize rejection count by its effective minimum (#734) ([`9557ea4`](https://github.com/waterworkshq/orcy/commit/9557ea42ae82e3add181ecc5f5171cf1e6e8bc53))

- The rejection_count condition matches strictly greater than its threshold, so greaterThan 3 first matches at four rejections while the settings summary read "rejected 3+ times". Derive the summary from Math.floor(greaterThan) + 1 so fractional thresholds (3.5 first matches at four) and the zero boundary (0 first matches at one) also read correctly.

- Stored thresholds, the API evaluator, the editor defaults and save behavior, and the adjacent dependency_count summary are unchanged. A settings-tab test pins 3, 3.5, and 0; an evaluator test checks one below and at each effective minimum.

#### keep Task Detail open on composing Escape (#733) ([`3a21e29`](https://github.com/waterworkshq/orcy/commit/3a21e29d3cbfea7bce5f8e2f3ef5fb53d9e12ff9))

- fix(ui): keep Task Detail open on composing Escape

- TaskDetailModal's document Escape handler called the ordinary close path even while an IME composition was active, dismissing a clean modal or starting dirty-draft confirmation when Escape meant to cancel composition. Guard composing Escape in the handler only, mirroring the shared modal stack (#611); ordinary Escape, Close, and backdrop keep the existing guarded dismissal.

#### expose multiline semantics on shared rich-text editors (#739) ([`abf243c`](https://github.com/waterworkshq/orcy/commit/abf243c380a8df152bc0a67d0b134843fbc92b90))

- Shared RichTextEditor only set aria-multiline when a caller supplied ariaLabelledBy (#651), so unlabelled editors (e.g. Create Mission Description and Acceptance Criteria) rendered a multi-paragraph textbox with single-line semantics. Always set aria-multiline="true" on the actual Tiptap editable element; aria-labelledby stays conditional, preserving #651 names and click-to-focus. The textbox role persists in read-only rendering, so multiline remains appropriate there and across editable transitions.

#### show first matching whole dependency count for fractional thresholds (#743) ([`7953bf4`](https://github.com/waterworkshq/orcy/commit/7953bf476ebe31e0d66b8d0c222b8a1014b0edc3))

#### keep shared overlay open on legacy IME Escape (#745) ([`dc135f4`](https://github.com/waterworkshq/orcy/commit/dc135f4ef81f3f378d3766a28ee1331aee922e97))

- fix(ui): keep shared overlay open on legacy IME Escape

- fix(ui): stop IME Escape reaching window shortcuts

#### restore ghost-border-t divider on risk sidebar (#747) ([`95af108`](https://github.com/waterworkshq/orcy/commit/95af108f960bb69c5c785297018228de3e06e5f8))

- fix(ui): restore ghost-border-t divider on risk sidebar

- RiskAnalysisSidebar's mounted footer used ghost-border-t, which design-system.css never defined (only ghost-border, -b and -r existed), so no top border was drawn. Define .ghost-border-t next to the other ghost utilities with the same 1px rgba(68,72,77,0.3) value, and list it in the design-system test alongside -b/-r.

#### restore browser tests and staged migration verification (#752) ([`4825ebc`](https://github.com/waterworkshq/orcy/commit/4825ebc46b96c5ac54c0bc191c6eb1304f8b5ae3))

- fix: restore browser tests and staged migration verification

- Defer access to Node-only exports when loading shared modules in the browser. Run the application scenarios against the current publication and stream contracts, and validate both overlapping migration runs against the collected suite.

- test: retry rate-limited browser fixtures and preserve scenario failures

- Retry login and cleanup only for HTTP 429, bounded to five requests. Report failed cleanup after success and preserve the original exception when both steps fail. Exercise the helpers against a local HTTP fixture with controlled backoff.

#### commit Mission moves with their history (#753) ([`fd6d99d`](https://github.com/waterworkshq/orcy/commit/fd6d99d59bd17f9184625dc08ea620a0cffda2e2))

- Reserve the writer across the origin read, versioned Mission update, and movement history insert. Publish both Mission stream events after commit so a failed history insert leaves the original version available for retry.

#### name habitat drawers from their headings (#754) ([`26834bd`](https://github.com/waterworkshq/orcy/commit/26834bdb4b0ee12f5fcf398d2a230c40e4a5f339))

#### name the wiki clear search button (#760) ([`f267f04`](https://github.com/waterworkshq/orcy/commit/f267f0441fb9f8baa6b41939f2ba202285663830))

#### isolate browser imports and exercise live workflows in end-to-end tests ([`d54d068`](https://github.com/waterworkshq/orcy/commit/d54d0680e4cf21a0979e70e48803900c8ea50fe2))

#### update transitive dependencies and verify scoped overrides ([`9ffe260`](https://github.com/waterworkshq/orcy/commit/9ffe260946ec4b5e4ee0b53ef4bd9b885a7f4f6c))

#### enforce Habitat access and isolate exported and Mission data ([`6f32213`](https://github.com/waterworkshq/orcy/commit/6f32213ac97db5747adbcad704e8ecee14fbb465))

### Documentation

#### record the v0.50.2 release ([`bdf6eea`](https://github.com/waterworkshq/orcy/commit/bdf6eea9eed179666d6b71b5c0568e1d46611a63))

#### document served Habitat Task sort parameter and defaults (#709) ([`89a6c5d`](https://github.com/waterworkshq/orcy/commit/89a6c5d341b3080bb1eba0d6a47a26c0eefa1c5a))

- Correct the Habitat Tasks query table to name the served direction parameter, state ascending for an explicit sort field without a direction, describe priority then creation-time ordering when the sort field is omitted, and show a descending title example using the served parameter.

#### correct Mission creation title limit to 500 chars (#738) ([`84a53f1`](https://github.com/waterworkshq/orcy/commit/84a53f1e289b9976df847cba82998344ff08b80b))

- docs(api): correct Mission creation title limit to 500 chars

- POST /habitats/:habitatId/missions documents 1-500 now, matching createMissionSchema which the route in routes/missions.ts actually validates against. Guard the sliced POST section against the schema's declared min/max (probed via safeParse at both boundaries), discriminating PATCH (optional title) and Task publication (#596, untouched). UI 200 cap and API behavior unchanged.

#### show correct API URL in standalone daemon registration (#735) ([`52453a3`](https://github.com/waterworkshq/orcy/commit/52453a328f70ec7e2d19c78d5ad30f37c770dfbc))

- docs: show correct API URL in standalone daemon registration

- The Human Guide taught a bare register command, which defaults to localhost:3000 and misses a default installer serve on port 4000. Show --api-url http://localhost:4000, distinguish the development (3000) and installer (4000) defaults and custom values, and name the registration-token credential. Guard the example in documentationValidation tests, cross-checked against INSTALL.md.

- test: pin exact development and installer port phrases in daemon guide guard

- docs: prefer env registration token and require TLS for remote daemon URLs

- Lead with ORCY_REGISTRATION_TOKEN and demote --registration-token to a fallback visible in process arguments; require https with reverse-proxy TLS for non-loopback APIs. Derive the guard port expectations from the CLI serve/register defaults and pin the README example.

- test: catch bare register examples and pin TLS guidance in daemon guard

- Restore the any-args register match so a bare command at line or backtick boundaries fails, rewording the token sentence to avoid a bare prose mention. Pin the env-first token ordering, process-argument visibility, and reverse-proxy TLS sentence.

- test: make CLI-source port assertions formatting-tolerant and pin standalone bare register

- test: document strict bare-register matching in daemon guide guard

#### show explicit API URL in standalone daemon registration (#744) ([`8cae693`](https://github.com/waterworkshq/orcy/commit/8cae69348d96fd7d253b74eef7cb6dad9ed84cf6))

- docs(skill): show explicit API URL in standalone daemon registration

- The agent guide taught a bare register command, which defaults to localhost:3000 without ORCY_API_URL and misses a default installer serve on port 4000. Show --api-url http://localhost:4000 matching the Human Guide, INSTALL.md and README, explain substituting the configured host/port (development 3000 vs installer 4000), require https with reverse-proxy TLS for non-loopback APIs, and teach ORCY_REGISTRATION_TOKEN env-first with --registration-token as fallback only.

- Guard it in documentationValidation tests: actual command examples (inline code spans and fenced lines starting with the command, prose excluded) must carry --api-url; installer skill copies are checked for equivalent examples (currently none, no new section); port expectations derive from the CLI serve/register defaults. CLI defaults, precedence and token handling unchanged; remote transport enforcement remains #742.

#### correct Task and Agent CLI examples (#748) ([`3dfb2ae`](https://github.com/waterworkshq/orcy/commit/3dfb2ae90acfef602a125c681e6c1fb5a352cfd8))

- docs(install): correct Task and Agent CLI examples

- The quick reference listed `task list`, `task create` and `agent stats <agent-id>`, none of which the CLI registers. Use `task list-in-mission <mission-id>`, `task create-in-mission <mission-id> <title>` and `agent get-stats` (no argument), matching the built CLI help and the installed orcy-cli-usage skill. Neighboring examples unchanged.

#### add v0.51.0 operator notes ([`b325987`](https://github.com/waterworkshq/orcy/commit/b325987e6ac6ae400f39e0acc82388e541149466))

### Tests

#### isolate the forced worker-exit fixture (#605) ([`f7211cd`](https://github.com/waterworkshq/orcy/commit/f7211cdd289f28ea725221c718ff570eb653b1ab))

- Exercise worker exit and reaping through a plain Node fixture so cold TypeScript and SQLite startup cannot consume the marker proof's test deadline. Keep both exit modes on the same ownership harness as the governance race tests.

#### isolate the MCP approval-refusal reviewer quota ([`fdc7551`](https://github.com/waterworkshq/orcy/commit/fdc7551afa898680961a9e10f046d0d188f85129))

- Keep earlier synthetic reviewer traffic from interfering with the genuine approval refusal fixture.

#### give attachment download fixture its own upload directory (#736) ([`e70f7d6`](https://github.com/waterworkshq/orcy/commit/e70f7d607f977570c73e2b0a5e68fd1ce4b4732d))

- test(api): give attachment download fixture its own upload directory

- Set UPLOAD_DIR in vi.hoisted to a dedicated temporary directory before fileStorage reads it, write safe-name.txt only there, and remove that directory and restore the prior UPLOAD_DIR in afterAll. A pre-existing file at an externally supplied upload path is left untouched, while the download Content-Disposition assertions are preserved.

#### pin clock in humanTaskMetadataPersistence updatedAt proof (#746) ([`fd88f1a`](https://github.com/waterworkshq/orcy/commit/fd88f1af0cd9b972d3056683841edf1ee39c406d))

- Control Date (fake only Date) at distinct creation/edit instants and assert the exact edited timestamp, so the proof passes when both writes share a wall-clock millisecond and fails if the edit omits the updatedAt write. Version, changed-fields, audit-event and no-op assertions preserved; no production change, wait, retry or timeout.

#### consolidate duplicate cases and strengthen regression coverage (#750) ([`42b50a6`](https://github.com/waterworkshq/orcy/commit/42b50a6d9c8e4fc84234ebdffe97ef2672874349))

- test: consolidate duplicate cases and strengthen regression coverage

- Consolidate overlapping checks and exercise persistence, authorization, scheduling and UI behavior through their production entry points. Include the MCP masking contract in typechecking while keeping tests out of build output.

- test: run approval subprocesses from the API package root

#### strengthen regression coverage and consolidate overlapping checks (#751) ([`89c37a3`](https://github.com/waterworkshq/orcy/commit/89c37a3ea580753e83ead77bb7f0f45725989d35))

- Exercise draft recovery, real editor payloads, stream shutdown, prioritization and installer recovery under targeted failures. Preserve active notification contracts and remove redundant checks and skipped diagnostics.

#### cover local authorization decision boundaries (#755) ([`e1feeee`](https://github.com/waterworkshq/orcy/commit/e1feeee6d40e02bc7d884a2dc92b6fe19887137f))

#### pin extraction recovery status and daemon startup ownership (#756) ([`eb5575a`](https://github.com/waterworkshq/orcy/commit/eb5575a1f797a189433016cfda51ee66d713a1ff))

#### cover transaction rollback and persisted linkage (#757) ([`48b1407`](https://github.com/waterworkshq/orcy/commit/48b1407cc13f84b81bc1aa9bf01dc0f4455afab5))

#### reject stale revision feedback (#759) ([`fa076aa`](https://github.com/waterworkshq/orcy/commit/fa076aa87ca5275ce15d00894356ca37f516fbf0))

#### cover notification retries, signed webhook replay, and SSE backoff (#758) ([`5d72eda`](https://github.com/waterworkshq/orcy/commit/5d72eda6f9497f1bd93973326189707b9012abab))

- test: cover notification retries, signed webhook replay, and SSE backoff

- test: verify the Slack call behind the monitored retry

- Reset the mock for each API prefix and require one call with the seeded delivery and event. A retryable plugin response could otherwise satisfy the timestamp check without reaching the sender.

#### verify concurrent staged migration runs with structured results ([`531d139`](https://github.com/waterworkshq/orcy/commit/531d13932734787afe2c29cdbdfb21f4985410fd))
