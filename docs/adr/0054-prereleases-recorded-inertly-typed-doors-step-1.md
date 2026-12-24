# Prereleases recorded inertly through typed doors (Step 1) and the two-step prerelease rule

Status: accepted · 2026-12-24

Amends ADR-0030 (Release-type classification by server-side semver diff against a release tracking table). A prerelease is now its own Release row with its exact suffix preserved rather than a stripped-base alias, classification baselines are final-only, and readers separate shipped history from recorded history. Related: ADR-0029 (Release-type-targeted deferrals — cascading-type and version-pin matchers), ADR-0031 (Unconditional auto-promotion on release — historical promotion model, retained kill switch, pre-release control), ADR-0032 (Mission dependency DAG as the roadmap; release-gates elevated to mission level), ADR-0048 (Restored Finding Triage lifecycle — existing-Mission activation kernel and Release epochs).

Records the maintainer decision for [Issue #808](https://github.com/waterworkshq/orcy/issues/808) (agent brief `second replacement of 2026-12-14`). Decision history lives here; accepted ADRs are not edited in place.

## Context

Before this decision, `detectAndActivate` normalised every parsed version to `major.minor.patch`, dropping any prerelease suffix. A caller sending `v1.0.0-rc.1` to `POST /triage/release-trigger` (including via `orcy triage release-trigger`) wrote or replayed the `1.0.0` row, self-classified it, froze an activation epoch, activated deferred work, posted a Retrospective Pulse, and emitted `release.shipped`. When the real `1.0.0` arrived later it replayed that row as an idempotent duplicate, so the premature activation could not be undone by the real release. The GitHub `release` webhook and the release-workflow (`workflow_run`) detector avoided that collision only because they skipped suffixed versions before calling the seam.

A prerelease is a real recorded Release of its own — not a refusal and not an alias for its final version. Its suffix is part of its identity: `1.0.0-rc.1`, `1.0.0-rc.2`, and `1.0.0` are three different Releases. Recording that fact must never trigger the effects of shipping a final release.

## The complete two-step decision across all four doors

The adopted end state is that **all four doors** — the CLI `orcy triage release-trigger`, the HTTP `POST /triage/release-trigger`, the GitHub `release` webhook, and the CI/CD `workflow_run` release-workflow detector — record a prerelease as itself. The work is split into two steps and three issues:

- **Step 1a — [Issue #808](https://github.com/waterworkshq/orcy/issues/808) (this tree; typed doors record-only):** the two typed doors accept a suffixed version, write one inert Release row under its exact version with `prerelease: true` derived on projections, and run zero release effects. Every reader of "what has shipped" ignores record-only prereleases. There is no Habitat prerelease setting in Step 1 and every prerelease is record-only.
- **Step 1b — [Issue #812](https://github.com/waterworkshq/orcy/issues/812) (automatic doors open on the same rule):** the GitHub `release` webhook and the release-workflow detector stop skipping prereleases and record them on the same record-only rule. Until #812 lands, **the two automatic doors keep their current skip**: they answer `ignored` for a prerelease and write no row. Only the typed doors produce prerelease rows in the tree this ADR leaves behind.
- **Step 2 — [Issue #801](https://github.com/waterworkshq/orcy/issues/801) (optional activation switch):** add a Habitat-owned switch `treatPrereleasesAsReleases` (**default off**). When enabled, prereleases arriving through the opened doors get full activation, notification, Retrospective Pulse, and `release.shipped` automation behavior. #801 also adds the **additive `prerelease` field on the `release.shipped` Automation payload**. Neither Step 1 issue adds that Habitat switch or changes any `release.shipped` row or payload; in Step 1 no `release.shipped` fires for a prerelease at all, and final payloads stay unchanged.

Step 2 builds on an explicit shipped rule so it does not rewrite gate readers: a prerelease that actually acted with the switch on has an **activation epoch**, while a prerelease recorded while inert never does.

## Rules in the tree left by #808 (Step 1a)

### Version identity and storage

- Use the existing `parseVersion` and `isPreRelease` (`@orcy/shared`). Any non-empty alphanumeric dot-separated suffix counts — `alpha.1`, `beta`, `rc.1`, `RC1`, `preview`, `snapshot`, `nightly.20261214`, `hotfix.1`; there is no allowlist of prerelease kinds.
- Strip one leading `v`/`V` and drop build metadata (`+...`), but preserve `preRelease` exactly, including case and dots. `1.0.0+build.5` normalises to final `1.0.0`; `v1.0.0-RC1+build.5` normalises to prerelease `1.0.0-RC1`.
- Parser validation is not loosened: underscores, missing components, or leading-zero numeric components still fail with HTTP 400 `Invalid version` and write nothing.
- `release_type` remains closed to `patch | minor | major`. No fourth type, no stored `prerelease` column, and no migration. The existing unique index on `(habitat_id, version)` gives suffixed strings distinct durable identities. Every projected `Release` carries required `prerelease: boolean` derived from its stored `version` in `rowToRelease` (via total `isPrereleaseVersion` — `isPreRelease(parseVersion(version))` for valid semver, falling back to `version.includes("-")` on non-semver legacy rows so read paths never throw), `false` for finals (including pre-cutover finals) and `true` for suffixed rows.

### Record-only bootstrap (`recorded`) versus pre-cutover `legacy`

`bootstrapReleaseWithEpoch` returns `created`, `loaded`, `legacy`, or `recorded`. `recorded` and `legacy` are distinct states with different meanings:

- **`recorded`** means a prerelease recorded inertly (Step 1). Inside the same `withImmediateLifecycleTransaction` (`BEGIN IMMEDIATE`), the existing-first lookup by exact `(habitatId, version)` runs before anything else:
  - An existing prerelease row **with no activation epoch** (`!epoch`) returns `{ status: "recorded", release }` immediately — never creating an epoch or projections (`isPrereleaseVersion` derives prerelease-ness without throwing on malformed stored `version` text). An existing prerelease **with** an activation epoch (created only by a future switch-on activation, never by Step 1) falls through to `loaded` so its projections reconcile rather than reporting false `incompleteProjections: []`.
  - A new prerelease writes **exactly one `releases` row** via `createReleaseWithClient` and returns `recorded` immediately, skipping `resolveFreezeInputs`, `deriveEligibleGroups`, epoch-group and epoch creation, and `ensureProjectionsWithClient`.
- **`legacy`** remains reserved for pre-cutover **final** rows created before epochs existed (an epoch-less unsuffixed row). Such a row still replays with zero new effects, reports `prerelease: false`, counts as final shipped history, and can serve as a final classification baseline. Lacking an epoch never turns a final into a prerelease or a prerelease into `legacy`.

`detectAndActivate` handles `recorded` and `legacy` with the zero-count result without calling `reconcileReleaseProjections`: `release` carries `prerelease: true` for a prerelease (`false` for a `legacy` final), all six numeric result fields (`promotedCount`, `createdMissionCount`, `skippedCount`, `erroredCount`, `missedDeadlineCount`, `cappedCount`) are `0`, and `incompleteProjections` is `[]`. A record-only operation is complete, never pending or partially reconciled. Its one write produces none of: an activation epoch, epoch-group rows, projection-delivery rows, Finding or Mission activation/mutation, `triage.finding_updated` activation broadcasts, deadline-missed or activation notification events/deliveries, a Retrospective Pulse, or a `release.shipped` inbox row/delivery/drain/rule run.

Replaying an exact `(habitatId, version)` returns the original row id, `releaseType`, `detectedBy`, `releaseNotes`, and `metadata` without reclassifying or overwriting first-writer fields, even when the replay supplies a different `releaseType`, `releaseNotes`, or requested provenance. Unique-constraint and busy/contention retry semantics inside the immediate transaction are unchanged.

### Final-only classification baseline and same-triple inheritance

Every new Release — final or prerelease — is classified against **the most recent final Release row** (`findMostRecentPriorWithClient` filters `version NOT LIKE '%-%'`, keeps `ne(releases.version, excludeVersion)` and `orderBy(desc(detectedAt), desc(id))`). A prerelease row is never a baseline.

For a **new prerelease**, in order:

1. Caller `releaseType`, if supplied → stored as given with `metadata.classificationMethod: "caller"`.
2. Otherwise read the most recent final baseline on the same client (`classificationMethod: "self"`):
   - If the baseline's `(major, minor, patch)` equals the incoming prerelease's triple, the prerelease **inherits `prior.releaseType`** ("a prerelease has the type its final version has"). `classifyReleaseType` is never called for this comparison because it rejects equal triples even when `preRelease` differs (#792's helper semantics are unchanged).
   - Otherwise `releaseType = classifyReleaseType(prior, incoming)` (the two numeric triples differ).
3. If no final row exists, throw the existing `badRequest("First detected release requires an explicit type")` — **even when record-only prerelease rows already exist**, because a prerelease never creates a final baseline. In Step 1a that refusal is observable on the typed doors; once #812 opens the automatic doors, detectors (which supply no `releaseType`) answer `ignored` for a first prerelease with no explicit type, as specified for #812.

For a **new final Release**, the baseline is the same most recent final row. Because exact-version lookup already answered a replay for the same `version` string, no final row with the incoming numeric triple can exist, so `classifyReleaseType` always receives differing triples and an rc/final pair never hits its equal-triple error. A Habitat's first final still requires an explicit `releaseType` when no final baseline exists.

### Typed doors and provenance

Both typed doors call `detectAndActivate` and need no transport change:

- `orcy triage release-trigger <habitat-id> --version <version> [--type <type>] [--notes <notes>]` forwards the version string verbatim to `/api/triage/release-trigger` (the server normalises leading `v`) and `--type` / `--notes` as `releaseType` / `releaseNotes`. It adds no client-side prerelease refusal, exits 0 on success, and prints the returned JSON with the suffixed `release.version` and `release.prerelease: true`.
- `POST /triage/release-trigger` keeps `local_actor` auth and `verifyHabitatAccess` unchanged, forces `detectedBy: "api"` for every HTTP caller (including CLI and spoof attempts — #809 stands), and returns HTTP 200 with the normal result shape.

### What counts as shipped (readers)

One shipped-history predicate is shared by every gate/scoring reader: **a row is shipped iff it is final (`version` has no `-`) or has a row in `release_activation_epochs`**. Finals always count, including pre-cutover epoch-less finals. A prerelease counts only when it has an activation epoch, and neither Step 1 issue creates prerelease epochs, so **no prerelease counts as shipped in Step 1**. The pure matchers (`matchesReleaseType`, `matchesReleaseVersion`, `isReleaseGateSatisfied`, and `classifyReleaseType`) are not modified; only the shipped sets/lists fed to them change.

Applied to:

1. **Available-task and suggestion eligibility** (`getAvailableTasksForAgent`, which also backs `getSuggestionsForAgent`): `habitatReleaseTypes` and `habitatReleaseVersions` come from shipped rows only.
2. **Canonical claim eligibility** (`isReleaseGateSatisfiedForTask`, used by `checkClaimability` and therefore by the claim authority, remote claims, and batch claims): same shipped-only sets. Early returns and guard ordering/reason strings are unchanged.
3. **Roadmap `nextInLine`**: gate sets use the same shipped-only helper, so a record-only prerelease cannot satisfy a type gate, a prefix pin, or an exact version pin.
4. **Release-proximity scoring** (`release_proximity`): selects the **5 newest shipped rows with SQL `limit(5)` applied after the shipped filter** — never fetching 5 mixed rows and filtering in JS — so a run of prereleases cannot evict qualifying finals from the window, and gate sets and the resolving timestamp are chosen from those shipped rows only.
5. **Roadmap `recentReleases`** (the deliberate exception — recorded history, not shipped proof): returns the **10 most recent finals plus the 10 most recent prereleases**, merged newest-first (`desc(detectedAt)`, `desc(id)` tie-break), **at most 20 entries, computed before any summary/limit**. Two `LIMIT 10` queries (final-only and prerelease-only) merged and sorted in the repository bound the list without letting a prerelease burst evict finals or grow it past 20. Both summary and full responses map each entry to `{ version, releaseType, detectedAt, prerelease }`. `findRecentByHabitat` keeps its default signature/semantics (an optional `shippedOnly` flag serves proximity). The existing MCP investigation passthrough forwards `roadmap.recentReleases` as returned, with `RoadmapContext.recentReleases` typing the added `prerelease: boolean`; no new MCP tool or action is added, and no UI screen or source changes.

A Mission pinned to final `1.1.0` is never activated or made claimable by prerelease `1.1.0-rc.1`. Because exact matching compares `preRelease`, an exact `1.1.0-rc.1` pin is not satisfied by final `1.1.0` either; without an epoch on `1.1.0-rc.1` that exact pin stays blocked in Step 1.

### Final and legacy behavior

Final Releases keep full existing behavior: exact-row idempotency, caller/self classification, one immutable epoch, frozen groups, five ordered projections (`activation` → `deadline_notification` → `activation_notification` → `retrospective_pulse` → `automation_handoff`), activation under existing gates/cap via the ADR-0048 kernel, deadline and activation notifications when applicable, one Retrospective Pulse, and one `release.shipped` inbox handoff. The two-layer kill switch (`ORCY_RELEASE_AUTO_PROMOTE` and `releaseSettings.autoPromote`) still freezes an empty epoch on a **final** whose projections and Pulse complete; that state is not a record-only prerelease.

## Relationship to existing ADRs

- **ADR-0030 (amended, not edited in place):** retains server-side semver-diff classification, the `releases` table as source of truth, explicit-type requirement when no baseline exists, and server-owned provenance. This ADR narrows two ADR-0030 statements: (a) "normalised to strict `MAJOR.MINOR.PATCH`" / suffix-stripping assumptions — stored versions preserve `preRelease` and drop only build metadata; and (b) "most recent prior release row is the diff baseline" and step 5's universal activate/Pulse/`release.shipped` sequence — baselines are final-only, same-triple prereleases inherit the final's type, and record-only prereleases stop after the single row insert.
- **ADR-0029:** its pure cascading-type (`matchesReleaseType`) and version-pin (`matchesReleaseVersion`) matchers remain authoritative and unchanged (as does ADR-0048's supersession of finding-level auto-promotion targeting). Release gates still use those matchers; only their shipped-history inputs are filtered.
- **ADR-0031:** its unconditional promotion loop was already superseded by ADR-0048, and its two-layer kill switch is retained for finals. ADR-0031's observability bullet `"**Pre-release control** — humans can re-defer or wontfix any finding before the release ships; it will not match."` refers to the human window **before a release ships** (pre-shipping control over findings), **not to a semver prerelease**. It is not a prerelease gate, refusal, or activation rule, and does not conflict with recording a semver prerelease inertly.
- **ADR-0032:** keeps mission-level release gates on the Mission DAG and read-time gate derivation (`isReleaseGateSatisfied`). What changes is that gate derivation reads shipped rows only, so an inert record-only prerelease cannot unblock `nextInLine`, available tasks, suggestions, or claims.
- **ADR-0048:** keeps existing-Mission activation, command authority, and Release attribution untouched for finals. Release epochs in ADR-0048's restored lifecycle are frozen only for final releases (and for an acting prerelease once #801 enables activation). `recorded` is a separate bootstrap outcome from T7's `created`/`loaded` and from pre-cutover `legacy`, and record-only prereleases never reach ADR-0048's activation kernel.

## Rejected alternatives

- **Strip the suffix / collapse onto the final `MAJOR.MINOR.PATCH` (status quo before #808).** This is the defect: a prerelease records or replays the final's row, runs every release effect early, and consumes the final's exact-version identity so the real release later no-ops.
- **Refuse prereleases outright on the typed doors (400 / client-side rejection — the superseded first #808 brief).** Contradicts the adopted decision that a prerelease is a real recorded Release; discards release-candidate history operators want to see in `recentReleases`; and only defers the parsing/identity work #801 and #812 need anyway. An inert row is durable, non-destructive, and cheaper than a special error contract at every door.
- **Use prerelease rows as the classification baseline.** Breaks `classifyReleaseType`'s contract on same-triple successors (`0.9.0` → `1.0.0-rc.1` → `1.0.0-rc.2` or `1.0.0` hits equal triples differing only in prerelease), or lets an rc's stored/caller type distort later classification. A prerelease's own type describes its final version, never the other way around.
- **Count inert prereleases as shipped.** Lets an unshipped candidate satisfy release gates and proximity scoring — opening `minor`/`1.1`/exact-rc gated work before any release shipped — conflating "a row was recorded" with "this release acted".
- **Add a stored `prerelease` column or migration.** Duplicates `isPreRelease(parseVersion(version))` on validated stored versions, risks schema/migration drift, and buys no new fact. Deriving the boolean in `rowToRelease` keeps one source of truth.
- **Add a fourth `releaseType` (`"prerelease"`).** Conflates semver maturity (final vs prerelease) with bump scope (`patch`/`minor`/`major`), breaks the closed `patch | minor | major` unions shared by API, MCP, CLI, and UI, and breaks the `patch ⊂ minor ⊂ major` cascade.

## Consequences for later issues and boundaries

- **#812 (Step 1b):** opens the GitHub `release` webhook and release-workflow detector to prereleases on the same record-only rule without adding epochs or gates effects for them; per the maintainer decision a prerelease that has no final baseline and no explicit type gets `ignored` from the automatic doors (detectors carry no `releaseType`). #812 replaces the six tests pinning today's skips, keeps the automatic doors' `published`/`released`/draft and validation semantics per its own brief, and updates the automatic-door skip notes in current-state docs (`ARCHITECTURE.md`, `API.md` trigger cross-reference, `CAPABILITIES.md`, `HUMAN-GUIDE.md`, `CONTEXT.md`, and this ADR's current-tree statements via the normal ADR process — ADR-0054 itself stays history). Readers already filter on the shared shipped rule, so #812's new inert prerelease rows need no reader changes.
- **#801 (Step 2):** adds default-off Habitat `treatPrereleasesAsReleases`, activation/notification/Retrospective/`release.shipped` effects for prereleases only while the switch is on (creating an activation epoch for a prerelease that acts), and the additive `prerelease` field on `release.shipped`. Because shipped-history readers already test `final OR has epoch`, a prerelease with an activation epoch counts as shipped without rewriting gate readers. Prereleases recorded inertly before the switch was on remain epoch-less: #801 does not retroactively activate them. `recentReleases` already marks prereleases and needs no change.
- **Boundaries held in #808:** tag listing/tag-cut routes, `--tag`, repository selection, and `tag_cut` provenance belong to #810; caller-asserted `detectedBy` stays rejected/ignored (#809); `classifyReleaseType` equal-triple errors stay unchanged (#792); `githubReleaseWebhook.ts` and `ciCdWebhooks.ts` handlers are untouched here. No database column, migration, new route or route index change (`docs/API-ROUTES.md` unchanged), fourth release type, new Habitat setting, `release.shipped` payload change, UI screen/source edit, or new MCP tool/action is introduced.
