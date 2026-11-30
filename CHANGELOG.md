# Changelog

> Older releases: see [git tags](https://github.com/waterworkshq/orcy/tags) and [GitHub Releases](https://github.com/waterworkshq/orcy/releases).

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

## 0.49.0 — 2026-11-26

### Bug Fixes

#### accept undefined input in the wizard port validator ([`4ba8301`](https://github.com/waterworkshq/orcy/commit/4ba83015aa7504a54fbe6143e637c7f32b945d2c))

- @clack/prompts v1 passes `string | undefined` to text validators (async validation support), so infer the parameter type and treat missing input as an invalid port.

#### migrate request validation to zod 4 ([`b588193`](https://github.com/waterworkshq/orcy/commit/b5881935a907cbc84ba855dea52c7ca8cc391bbc))

- zod 4 requires the two-argument `z.record` form, renames `ZodError.errors` to `issues`, and keeps refinements on the object schema, so the 22 single-argument record schemas and the three error readers are updated. `fastify-type-provider-zod` moves to v5, the first line that supports zod 4; v5 declares `@fastify/swagger` and `openapi-types` as required peers, so they join the lockfile. Validation is stricter than before: ids must be RFC 4122 versioned UUIDs and `datetime` fields must include seconds, and the default error wording changes (the API and troubleshooting examples now show the real messages). Test fixtures use real UUIDs.

#### migrate the task table to TanStack Table v9 ([`1143ce3`](https://github.com/waterworkshq/orcy/commit/1143ce31a6b433a8d10a85fc1ae6795b3173799c))

- v9 registers features, row models, and their function registries explicitly instead of bundling everything, so DataTable now declares one stable feature set (filtering, sorting, selection, visibility) with the sorted and filtered row models. The sort and filter registries cover every built-in `auto` can resolve to, because v9 silently degrades when they are missing (lexicographic sort fallback, or no filtering at all); two tests pin both. Column definitions carry the feature-set type, and the unused `size` hints are dropped since nothing reads column sizes and they would otherwise require the sizing feature.

#### tolerate stored seconds-less grant deadlines under zod 4 ([`a507c9a`](https://github.com/waterworkshq/orcy/commit/a507c9a57e271edc9d2d02a5c0efaa2829d4afcf))

- Normalize legacy UTC minute-precision stored expiresAt values (YYYY-MM-DDTHH:MMZ) to :00Z on read inside the remote grant time evaluator before validating with z.string().datetime(), keeping new provisioning requests, server-generated expiredAt/revokedAt stamps, and all other non-canonical values fail-closed.

#### keep omitted z.unknown() keys optional under zod 4 ([`2ae1aae`](https://github.com/waterworkshq/orcy/commit/2ae1aaeb3f21461ce14af9559444047e81f09a30))

- zod 4 rejects omitted keys on bare `z.unknown()` fields, which broke JSON `exists`/`not_exists` automation conditions omitting `value` (including persisted rules re-validated by `validatePersistedCondition`) and `preserve`/`reset` import domain envelopes omitting `data`. Mark both `z.unknown().optional()` to preserve the zod 3 contract and add regression tests for both.

#### cap request collection size before validation ([`acd72c7`](https://github.com/waterworkshq/orcy/commit/acd72c7a1bf53547daf09540d0bc2e3a8599c88d))

- A root preValidation hook rejects a request whose parsed body or query string contains, at any nesting level, an array longer than 256 elements or an object with more than 256 keys, or nesting deeper than 64 levels, with a fixed-size 400 VALIDATION_ERROR that echoes nothing. It runs ahead of declared-schema validation, authentication, and rate limiting, so no element of an oversized collection is validated on any route. The two board import routes raise the cap to 16,384 through route config, a value that follows from the request body limit and the smallest record an export writes.

#### raise the request collection cap for board-scale payloads ([`fe43537`](https://github.com/waterworkshq/orcy/commit/fe435372b830f98bc17cd3a9a25a9079293f8ffd))

- The default cap becomes 2,048, which stays an order of magnitude above every collection size the repository defines and covers the collections that grow with a board without a route of their own. Routes whose payload is a whole board raise it through route config, each with its own derivation from what the 1 MiB body limit holds per record: the import and workflow routes to 16,384, the code-evidence link routes to 32,768. The assembly tests cover each raised route at its cap and one past it, the export round trip stays small instead of scaling with the default, and every assembly step gets an explicit 60 s budget for a loaded CI runner.

#### require data only on replace import envelopes ([`881f1d8`](https://github.com/waterworkshq/orcy/commit/881f1d8ab0d458e09bb38ffde128c664ba043594))

- A `replace` domain envelope is dereferenced by its domain handler (`envelope.data.sourceId`), so an envelope that omits `data` now fails the import schema instead of reaching it; `preserve` and `reset` still accept an envelope without `data`, as they did under zod 3. The envelope is a discriminated union on `disposition`, with a regression test for the rejected `replace` case.

#### validate full Node version string and document Node 26 Corepack setup ([`2a01a31`](https://github.com/waterworkshq/orcy/commit/2a01a313d1a5f79c0d9385371eeda8aa8d11cb2c))

- Require single-line v<major>.<minor>.<patch> output in install.sh before matching the supported majors, cover malformed supported-prefix versions in the offline preflight tests, and document installing corepack@0.34.2 on Node.js 26 in docs/DEPLOYMENT.md.

### Chores

#### add read-only zod 4 stored-data audit script ([`6f37773`](https://github.com/waterworkshq/orcy/commit/6f377736883f0fd5303b6d1af1de3dce39fbf336))

- Add a maintained Node 24 snapshot-based audit script (scripts/audit-zod4-stored-data.mjs) and fixture tests (scripts/audit-zod4-stored-data.test.mjs) that classify stored UUIDs and ISO datetimes against zod 4 without modifying the source database or printing any values or identifiers, and document its pre-upgrade usage in docs/DEPLOYMENT.md.

### Documentation

#### document zod 4 validation strictness and details shape ([`6b41eaf`](https://github.com/waterworkshq/orcy/commit/6b41eaf0af74d613fd9ac0dc46b981a9586e7329))

- Document RFC 4122/9562 UUID and ISO 8601 datetime-with-seconds request validation, the route-declared fastify-type-provider-zod 5 details item shape, and the narrow read-compatibility exception for legacy stored grant deadlines in docs/API.md and docs/SECURITY.md.

#### document the request collection cap ([`cd731f4`](https://github.com/waterworkshq/orcy/commit/cd731f497e2ede5267699f925876aae6c3771f69))

- Document the cap, its error, and its behaviour in the API reference, and correct the Input Validation and Rate Limiting sections of the security documentation, which claimed array size limits the schemas do not have and did not say that rate limiting runs after declared-schema validation. The documented numbers are pinned to the production constants by the documentation validation test.

#### state where the default request collection cap comes from ([`5d2204c`](https://github.com/waterworkshq/orcy/commit/5d2204cf9a42d4272f556177cd66f96c1c2578aa))

- The largest upper bound a request array schema declares is 100 and the largest task, mission, or event page is 200, so the default cap of 256 is the smallest power of two with headroom above both. Record that next to the constant and in the security documentation.

#### say which request bodies the collection cap skips ([`c7cfffd`](https://github.com/waterworkshq/orcy/commit/c7cfffd61831d61a35385b6b8916381a6d9cc081))

- The cap skips bodies that are not objects or arrays: plain text, raw bytes, and multipart uploads. A form post is an object whose values are strings, so only its key count is checked.

#### document the collection caps per route ([`bed8f6a`](https://github.com/waterworkshq/orcy/commit/bed8f6a27a7035a24e42ade084cd9f7760f3ef89))

- The API reference lists the cap of each route kind and defines the depth count. The security documentation says where each cap comes from and what it still allows, that declared schemas are validated after preValidation hooks and before preHandler hooks, and that the query-string walk is bounded by URL length. The documentation test pins the new numbers to the production constants.

#### correct the record sizes behind the collection caps ([`95d88ae`](https://github.com/waterworkshq/orcy/commit/95d88ae87f6804c6b1e8fac2c5a42c5d4467bd1f))

- The caps are derived from the smallest record each schema accepts, on the wire with its separator. A changed file with an empty path is 33 bytes, so the 1 MiB body limit holds at most 31,775 of them and the 32,768 cap rejects none. A workflow gate with its shortest gate type, on_fail, is 69 bytes, so a workflow holds at most 15,196, still under 16,384. A legacy webhook entry with the smallest values the import schema accepts is 81 bytes, so an exported collection holds at most 12,945 records. The smallest commit record is 11 bytes: a list of more than 32,768 such records is rejected on purpose, because schema validation on those routes runs before authentication.

#### use shortest legacy webhook format in collection cap derivation ([`56b61a0`](https://github.com/waterworkshq/orcy/commit/56b61a07b855ffe035af12fcc19b563c364d103c))

- `format` accepts `"slack"` (shorter than `"standard"`), so the smallest exported legacy webhook record is 78 bytes on the wire (13,443 records per MiB, still under 16,384); also clarify in SECURITY.md that oversized commit lists are another rejected schema-accepted case alongside unbounded export arrays.

#### record that schema-level array bounds are not planned ([`26e9f46`](https://github.com/waterworkshq/orcy/commit/26e9f460b224d4758b9259161f06a9fe4d7dc47d))

- The security overview called schema-level upper bounds on the remaining request arrays follow-up work and listed them as the mitigation for nested collections summing past the cap. Both were inaccurate: such a bound limits one collection at a time like the cap does, and the decision is recorded in #232.

#### align the unbounded-array guard comments with the bounds decision ([`56f8f5b`](https://github.com/waterworkshq/orcy/commit/56f8f5bbddadc4410070bc35cc3fe7cdc0d28c56))

- The guard test header still described a schema-level upper bound as the contract that follows the cap and called its list accepted "for now", which contradicted the decision recorded in SECURITY.md. Both comments now say the bounds are not planned, and the SECURITY.md bullet states that the request body limit still applies alongside the collection cap. Comment-only change.

#### align install prerequisites, bootstrap preflight, and priority docs ([`6749c20`](https://github.com/waterworkshq/orcy/commit/6749c2013fe5e973fbdd2cbf1608ff503f36da80))

- Require Node.js 24 (LTS) or 26 (Current) in install.sh before downloading source, pin the preflight with offline installer tests, reconcile README.md, docs/INSTALL.md, docs/DEPLOYMENT.md, docs/TESTING.md, and the CONTRIBUTING.md Node rollover checklist with the supported runtime policy and live installer behavior, and add the Zod 4 request validation and collection cap entry to docs/CAPABILITIES.md.

#### fix remaining deployment checklist, seed task count, and collection-cap phrasing ([`09fde7e`](https://github.com/waterworkshq/orcy/commit/09fde7e19c75c676b8e61766b9ae00b7058f0f7d))

- Replace the stale bun commands in the docs/DEPLOYMENT.md Production Checklist with corepack pnpm equivalents, restore the accurate 10-task seed count in docs/INSTALL.md and CONTRIBUTING.md, and state the depth boundary, conditional offset acceptance, and body/query walk limits in docs/CAPABILITIES.md.

#### add v0.49.0 operator notes ([`d1a4476`](https://github.com/waterworkshq/orcy/commit/d1a44761c9827ce89779e6c368c244a7a5b4d21c))

- Record the Zod 4 request validation migration and pre-upgrade audit script, root preValidation request collection caps, major dependency upgrades, and Node 24/26 install alignment, and update ROADMAP.md and README.md for v0.49.0.

### Refactors

#### use z.ZodType instead of the deprecated ZodTypeAny alias ([`bac96a9`](https://github.com/waterworkshq/orcy/commit/bac96a9a635ff51dc54a60b3aff4bf6af78f7f1f))

- `z.ZodTypeAny` and the "v3-compatible" wording predate zod 4. Use `z.ZodType`, which both majors export, in the type-provider smoke test (also renamed accordingly) and in the role-admin `parseOr400` constraint.

### Tests

#### guard request schemas against unbounded arrays ([`9bb6ad0`](https://github.com/waterworkshq/orcy/commit/9bb6ad0caccac5149949417ae84c9c0758b99aee))

- A source scan over production API and shared source fails when a schema declares a zod array with no upper bound that is not counted on an explicit list. Sites are keyed by file and anchor rather than line number, so moving code never changes the list while a new unbounded array does.

#### read a regex after a control head in the array guard ([`c6db98f`](https://github.com/waterworkshq/orcy/commit/c6db98faa8c251dd61c71b38b333db59379fa37a))

- The source scan behind the unbounded-array guard treated every slash after a closing parenthesis as division, so a regex literal that follows the head of an if, while, for, or with statement was read as code. It now opens a regex there and still reads division after a call or a plain group; both cases are pinned.
