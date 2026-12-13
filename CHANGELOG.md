# Changelog

> Older releases: see [git tags](https://github.com/waterworkshq/orcy/tags) and [GitHub Releases](https://github.com/waterworkshq/orcy/releases).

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
