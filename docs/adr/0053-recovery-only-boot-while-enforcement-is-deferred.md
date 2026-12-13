# Recovery-only boot while an enforcement migration is deferred

Status: accepted · 2026-11-29

Amends ADR-0048 (Restored Finding Triage lifecycle). Its additive schema still lets production boot against dirty legacy data; it no longer lets production serve against it. Related: ADR-0049 (authoritative HTTP assembly), ADR-0050 (core-owned plugin HTTP routes).

The follow-up applies this recovery-only mode when a withheld enum CHECK (`0090`) holds a required or unreviewed successor. [Issue #695](https://github.com/waterworkshq/orcy/issues/695) · [Migration policy](../DATABASE.md#staged-production-migration-runner-0068--0090-enforcement-protocols)

When the staged production migration runner withholds Finding Triage enforcement (`0068`) because blocking preflight anomalies exist, every later journal entry stays pending with it. The schema is then behind the code that serves it, and current reads project columns it does not have. Orcy will treat that state as recovery-only: the process boots and stays alive, application readiness fails, every route except liveness and readiness answers one explicit refusal, and nothing that reads the schema — worker, scheduler, boot reconciliation, plugin discovery, detector hook, seed — runs until a restart finds enforcement no longer deferred.

## Considered options

- **Keep serving on the additive schema** (the state this ADR replaces). Rejected: the additive watermark was designed for the code that shipped it. Every later release adds columns and tables that current reads project, so "all features work" held only until the next migration — Habitat lists answered `500` and workers failed on every tick.
- **Refuse to boot.** Rejected: an exiting process gives operators no liveness signal, restart-loops under the service policy, and hides a durable, repairable deferral behind a crash.
- **Serve normal operation to authenticated humans only.** Rejected: authentication is itself partly schema-backed (agent, daemon, and remote credentials read tables), so no route can be declared safe ahead of the schema, and it would introduce an authorization distinction that does not exist elsewhere.
- **Treat every deferred stage alike.** Rejected: a withheld documented enum CHECK (`0090`) leaves a serviceable schema and keeps its own contract — reads and heartbeats continue, Stop refuses. Recovery-only is reserved for the deferral that withholds the whole later journal.

## Consequences

`GET /health` stays liveness and `GET /ready` is application readiness. Readiness is distinct from the framework readiness the assembly enforces: every route still carries an authentication policy, so a recovery-only boot finalizes normally. The refusal is the first root hook — ahead of CORS and of any hook, guard, or handler — and carries the stable deferral code and a runbook pointer, never report data; the anomaly report stays in the database and the log. Refusals are not logged per request; the mode is logged once at boot. The assembly skips its own worker waypoint while the deferral is present, so no caller can start schema-dependent work through it, requires an initialized database handle before invoking that waypoint at all, and installs an empty plugin catalog, so no plugin module is discovered or loaded. Repair stays an offline operator procedure (back up with SQLite, stop the API, remediate, restart); no online repair route is added. Callers that initialize the database directly (`scripts/seed.ts`, `scripts/reset-password.ts`, `packages/api/scripts/migrate_archival.ts`) do not consult the deferral.
