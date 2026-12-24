import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join, relative, resolve } from 'path';
import { pathToFileURL } from 'url';
import { AUDIT_EXPORT_PRESETS, AUDIT_QUERY_ENTITY_TYPES, AUDIT_SOURCES, EVENT_ACTIONS, MISSION_EVENT_ACTIONS, ORCY_PATHS } from '@orcy/shared';
import { AUTH_POLICY_IDS } from '../authPolicy.js';
import { taskEvents } from '../db/schema/task.js';
import { missionEvents } from '../db/schema/habitat.js';
import { createMissionSchema, updateMissionSchema } from '../models/schemas.js';
import {
  BOARD_REQUEST_COLLECTION_CAP,
  CODE_EVIDENCE_REQUEST_COLLECTION_CAP,
  DEFAULT_REQUEST_COLLECTION_CAP,
  MAX_REQUEST_DEPTH,
} from '../middleware/requestCollectionCap.js';
import type { createTask } from '../services/taskService.js';
import * as taskServiceModule from '../services/taskService.js';

const DOCS_DIR = resolve(import.meta.dirname, '../../../..', 'docs');
const ROOT_DIR = resolve(import.meta.dirname, '../../../..');
const devDbResolver = (await import(
  pathToFileURL(resolve(ROOT_DIR, 'scripts/dev-db-path.mjs')).href
)) as { canonicalDevDbPath: string };

function readDoc(name: string): string {
  return readFileSync(resolve(DOCS_DIR, name), 'utf-8');
}

function readRootFile(name: string): string {
  return readFileSync(resolve(ROOT_DIR, name), 'utf-8');
}

interface BaselineRoute {
  method: string;
  path: string;
  authKind: string;
}

/**
 * Behavior-derived route facts from the regen-gated route baseline
 * (see routeSurfaceCharacterization.test.ts) — never a hand-maintained
 * route list. Documentation guards use these as the truth the prose must
 * state, so removing a semantic distinction from the docs fails here.
 */
function readBaselineRoutes(mode: 'apiOnly' | 'uiInstalled' | 'fixturePlugin'): BaselineRoute[] {
  const fixturePath = resolve(import.meta.dirname, 'fixtures/routeBaseline', `${mode}.json`);
  return JSON.parse(readFileSync(fixturePath, 'utf-8')).routes;
}

/** Compare one entity's three action lists; each mismatch names the entity and the side that differs from the shared array. Order-insensitive; duplicates fail. */
function actionDrift(entity: string, shared: readonly string[], enumValues: readonly string[], documented: readonly string[]): string[] {
  const errors: string[] = [];
  const sides = { shared: [...shared], 'enum list': [...enumValues], 'documented rows': [...documented] };
  for (const [side, values] of Object.entries(sides)) {
    if (new Set(values).size !== values.length) errors.push(`${entity}: duplicate entries in ${side}`);
  }
  for (const side of ['enum list', 'documented rows'] as const) {
    if (JSON.stringify(sides[side].toSorted()) !== JSON.stringify(sides.shared.toSorted())) {
      errors.push(`${entity}: ${side} differs from the shared event actions`);
    }
  }
  return errors;
}

/** First-cell values of every markdown table row: the whole cell is captured and backticks stripped, so a row carrying several code spans surfaces (merged) instead of being dropped. */
function parseDocumentedRows(markdown: string): string[] {
  return Array.from(markdown.matchAll(/^\|[ \t]*`([^|\n]+)`[ \t]*\|/gm), (match) => match[1].replaceAll('`', ''));
}

/** A database file whose directory is missing or `.`: `orcy.db`, `./orcy.db` and their `-wal`/`-shm` sidecars, which read as files in the working directory. Any other directory (`~/.orcy/orcy.db`, `/path/to/orcy.db`, `../orcy.db`) and a suffixed backup name (`orcy.db.backup-...`) are not bare. */
const BARE_DATABASE_FILE = /(?:^|[^\w./-])(?:\.\/)?orcy\.db(?!\.\w)/;
/** File commands, and their prose forms, that take a database as their operand (`better-sqlite3` is not the `sqlite3` command). */
const DATABASE_FILE_COMMAND = /(?<![\w-])(?:rm|sqlite3|cp|lsof|ls|delete|copy)\b/i;
/** Locators that place a bare file name in the working directory. */
const WORKING_DIRECTORY_CLAIM = /\b(?:working|current) directory\b|\b(?:workspace|project|repo(?:sitory)?) root\b/i;
/** The legacy root-level development seed database, not the canonical development API database at `packages/api/orcy-dev.db`. */
const ROOT_RELATIVE_DEV_DATABASE = /(?:^|[^\w./-])(?:\.\/)?orcy-dev\.db/;

// ponytail: line-level only; a reset block whose rm targets another file than the scripts after it needs a block-level check.
/** True when a line points a file command at a database name without a directory, places the installed one in the working directory, or prose claims `db:seed` writes the legacy root file. */
function misleadingDatabasePathLine(line: string): boolean {
  if (!DATABASE_FILE_COMMAND.test(line)) {
    return (BARE_DATABASE_FILE.test(line) && WORKING_DIRECTORY_CLAIM.test(line)) ||
      (ROOT_RELATIVE_DEV_DATABASE.test(line) && /\bpnpm db:seed\b[^.]*\bwrites?\b/i.test(line));
  }
  // No file command may take a root-relative/bare development database; only the canonical `packages/api/orcy-dev.db` is valid.
  return BARE_DATABASE_FILE.test(line) || ROOT_RELATIVE_DEV_DATABASE.test(line);
}

/** A path spelled the way the documents spell it, with `/` between directories; `path` uses `\` on Windows. */
const asDocPath = (value: string): string => value.replaceAll('\\', '/');

describe('Documentation validation', () => {
  describe('SECURITY.md', () => {
    const doc = readDoc('SECURITY.md');

    it('documents the dual posture model (local-dev vs remote)', () => {
      expect(doc).toContain('local-dev');
      expect(doc).toContain('remote');
      expect(doc).toContain('ADR-001');
    });

    it('documents agent identity binding from request.agent.id', () => {
      expect(doc).toContain('request.agent.id');
      expect(doc).toMatch(/never.*accept.*agent.*ID.*from.*URL|body|path/i);
    });

    it('documents all auth middleware types', () => {
      expect(doc).toContain('agentAuth');
      expect(doc).toContain('humanAuth');
      expect(doc).toContain('agentOrHumanAuth');
      expect(doc).toContain('authenticateRealtime');
    });

    it('documents startup validation for remote posture', () => {
      expect(doc).toContain('assertSecurityConfigOrExit');
      expect(doc).toContain('JWT_SECRET');
      expect(doc).toContain('ORCY_REGISTRATION_TOKEN');
    });

    it('documents inbound webhook fail-closed behavior', () => {
      expect(doc).toMatch(/fail.closed|fail-closed/i);
      expect(doc).toMatch(/constant.time/i);
    });

    it('documents outbound SSRF protections', () => {
      expect(doc).toContain('SSRF');
      expect(doc).toContain('ORCY_SSRF_ALLOWLIST');
    });

    it('documents git worktree safe execution', () => {
      expect(doc).toContain('execFileSync');
      expect(doc).toMatch(/no shell.*interpolation|without.*shell/i);
    });

    it('documents realtime stream tokens', () => {
      const heading = /^### 4\. Realtime Authentication[ \t]*\r?$/m.exec(doc);
      expect(heading).not.toBeNull();
      const afterHeading = doc.slice(heading!.index + heading![0].length);
      const [realtime] = afterHeading.split(/^#{1,3} /m, 1);
      expect(realtime).toContain('/api/auth/stream-token');
      expect(realtime).toMatch(/^- Stream tokens expire after 30 seconds\b/m);
    });

    it('documents task lifecycle authorization', () => {
      expect(doc).toMatch(/owner.only/i);
      expect(doc).toMatch(/reviewer.only/i);
    });

    it('documents known limitations without overstating protections', () => {
      expect(doc).toContain('Known Security Limitations');
      expect(doc).not.toContain('Agent impersonation\n**Severity');
    });
  });

  describe('DEPLOYMENT.md', () => {
    const doc = readDoc('DEPLOYMENT.md');

    it('documents ORCY_DEV_ALLOW_OPEN_REGISTRATION override', () => {
      expect(doc).toContain('ORCY_DEV_ALLOW_OPEN_REGISTRATION');
    });

    it('documents ORCY_SSRF_ALLOWLIST', () => {
      expect(doc).toContain('ORCY_SSRF_ALLOWLIST');
    });

    it('production checklist includes JWT_SECRET and REGISTRATION_TOKEN', () => {
      const heading = /^## Production Checklist[ \t]*\r?$/m.exec(doc);
      expect(heading).not.toBeNull();
      const afterHeading = doc.slice(heading!.index + heading![0].length);
      const [checklistSection] = afterHeading.split(/^#{1,2} /m, 1);
      expect(checklistSection).toMatch(/^- \[ \] Set `JWT_SECRET` to /m);
      expect(checklistSection).toMatch(/^- \[ \] Set `ORCY_REGISTRATION_TOKEN` to /m);
    });
  });

  describe('CONFIGURATION.md', () => {
    const doc = readDoc('CONFIGURATION.md');

    it('documents ORCY_DEV_ALLOW_OPEN_REGISTRATION', () => {
      expect(doc).toContain('ORCY_DEV_ALLOW_OPEN_REGISTRATION');
    });

    it('documents ORCY_SSRF_ALLOWLIST', () => {
      expect(doc).toContain('ORCY_SSRF_ALLOWLIST');
    });

    it('documents security posture classification', () => {
      expect(doc).toContain('local-dev');
      expect(doc).toContain('remote');
      expect(doc).toContain('NODE_ENV');
    });

    it('documents JWT_SECRET with production warning', () => {
      expect(doc).toMatch(/^\| `JWT_SECRET` \|[^\n]*\*\*Change in production!\*\*/m);
    });
  });

  describe('API.md', () => {
    const doc = readDoc('API.md');
    const securityDoc = readDoc('SECURITY.md');
    // Guard both boundaries before slicing: a missing heading would otherwise
    // make substring(x, -1) swap its arguments and fail confusingly.
    const authStart = doc.indexOf('## Authentication');
    const authEnd = doc.indexOf('## Error Responses');
    expect(authStart, 'API.md must keep its ## Authentication heading').toBeGreaterThan(-1);
    expect(authEnd, 'API.md must keep the ## Error Responses heading that bounds the auth section').toBeGreaterThan(authStart);
    const authSection = doc.substring(authStart, authEnd);

    // SECURITY.md's closed-catalog statement lives in its Route-Level Auth
    // Summary — scope the agreement check to that section, not the whole file.
    const secStart = securityDoc.indexOf('### Route-Level Auth Summary');
    const secEnd = securityDoc.indexOf('### Auth Middleware by Route Group');
    expect(secStart, 'SECURITY.md must keep its Route-Level Auth Summary heading').toBeGreaterThan(-1);
    expect(secEnd, 'SECURITY.md must keep the Auth Middleware by Route Group heading that bounds the summary').toBeGreaterThan(secStart);
    const securityAuthSummary = securityDoc.substring(secStart, secEnd);

    it('documents agent identity binding', () => {
      expect(doc).toMatch(/agent.*identity.*derived.*from.*API.*key/i);
    });

    it('documents policy-installed authentication with a 401 outcome', () => {
      // ADR-0049 phrasing: policy-installed authentication. Pins both the
      // declaration-installs-enforcement statement and the 401 outcome.
      expect(authSection).toMatch(/Every route declares its authentication policy.*declaration installs the enforcement guard/i);
      expect(authSection).toContain('401 Unauthorized');
    });

    it('documents every policy in the production closed catalog', () => {
      // Truth source: the production catalog itself (AUTH_POLICY_IDS), not a
      // copied list. Collapsing the prose to human/agent auth drops policy IDs
      // and fails here.
      for (const policy of AUTH_POLICY_IDS) {
        expect(authSection, `API.md authentication section must mention policy "${policy}"`).toContain(policy);
        expect(securityAuthSummary, `SECURITY.md Route-Level Auth Summary must mention policy "${policy}"`).toContain(policy);
      }
    });

    it('documents every accepted audit source, entity type and preset with the events and export filters', () => {
      // Truth source: the shared vocabularies the audit route schemas validate
      // against, not a copied list.
      const start = doc.indexOf('### GET /habitats/:id/audit/events');
      const end = doc.indexOf('### GET /habitats/:id/audit/summary');
      expect(start, 'API.md must keep its audit events heading').toBeGreaterThan(-1);
      expect(end, 'API.md must keep its audit summary heading after the audit events heading').toBeGreaterThan(start);
      const filters = doc.substring(start, end);
      for (const value of [...AUDIT_SOURCES, ...AUDIT_QUERY_ENTITY_TYPES, ...AUDIT_EXPORT_PRESETS]) {
        expect(filters, `API.md audit events/export filters must list "${value}"`).toContain('`' + value + '`');
      }
    });

    it('describes the anonymous surface as examples with the installed-only static UI', () => {
      // Behavior-derived truth: the assembled surface has no /app routes in
      // API-only mode and serves /app/* anonymously only when the UI is
      // installed — so the prose must present examples (not an exhaustive
      // enumeration) and must state the /app/* anonymity conditionally.
      const apiOnly = readBaselineRoutes('apiOnly');
      const uiInstalled = readBaselineRoutes('uiInstalled');
      expect(apiOnly.filter((r) => r.path.startsWith('/app'))).toHaveLength(0);
      expect(
        uiInstalled.filter((r) => r.path.startsWith('/app') && r.authKind === 'anonymous').length,
      ).toBeGreaterThan(0);

      expect(authSection).toMatch(/for example/i);
      expect(authSection).toMatch(/not exhaustive|representative/i);
      // Load-bearing conditional-UI discriminator: "installed" must couple to
      // the /app/* mention in the same sentence. The bare /install/i form was
      // satisfiable by "declaration installs the enforcement guard".
      expect(authSection).toMatch(/installed[^.]{0,120}\/app\/\*/i);
    });

    it('scopes current/deprecated parity to the local API groups and keeps /api/shared independent', () => {
      // Behavior-derived truth: every remote_participant route lives only
      // under /api/shared — none exists under /api/v1 — so the 1:1 mirror
      // claim must be scoped to the paired local groups and must exclude the
      // shared namespace in the same breath, not imply every /api/* route has
      // a current twin.
      const apiOnly = readBaselineRoutes('apiOnly');
      const remoteParticipantRoutes = apiOnly.filter((r) => r.authKind === 'remote_participant');
      expect(remoteParticipantRoutes.length).toBeGreaterThan(0);
      expect(
        remoteParticipantRoutes.filter((r) => r.path.startsWith('/api/v1')),
        'fixture drift: remote_participant routes unexpectedly exist under /api/v1',
      ).toHaveLength(0);

      const parityAt = authSection.indexOf('1:1');
      expect(parityAt, 'the 1:1 parity claim must exist').toBeGreaterThan(-1);
      const parityContext = authSection.slice(parityAt, parityAt + 400);
      expect(parityContext).toContain('/api/shared');
      expect(parityContext).toMatch(/counterpart|independent|separate|not part of/i);
    });

    it('includes the remote-participant key in the realtime credential set', () => {
      // authenticateRealtime checks X-Orcy-Remote-Key first, delegating to
      // remoteParticipantAuth — remote participants open SSE channels with
      // their remote key, so the documented credential set must include it.
      const realtimeRow = authSection.split('\n').find((line) => line.startsWith('| `realtime` |'));
      expect(realtimeRow, 'realtime credential row must exist').toBeDefined();
      expect(realtimeRow).toContain('X-Orcy-Remote-Key');
      expect(realtimeRow).toContain('stream token');
    });

    it('scopes the daemon and registration rows to their actual routes', () => {
      // Behavior-derived: daemon-policy routes exist only under
      // /api/v1/daemon/* and deprecated /api/daemon/*; the registration
      // policy guards both agent registration and daemon self-registration.
      const daemonRow = authSection.split('\n').find((line) => line.startsWith('| `daemon` |'));
      expect(daemonRow, 'daemon credential row must exist').toBeDefined();
      expect(daemonRow).toContain('/api/v1/daemon');
      expect(daemonRow).toContain('/api/daemon');
      expect(daemonRow).not.toMatch(/standalone `?\/daemon\/\*/);

      const registrationRow = authSection.split('\n').find((line) => line.startsWith('| `registration` |'));
      expect(registrationRow, 'registration credential row must exist').toBeDefined();
      expect(registrationRow).toContain('daemon');
    });

    it('qualifies the rejection claim with the local-dev open registration posture', () => {
      // registrationAuth returns early when no token is configured: local-dev
      // posture accepts registration with no credential at all, so the
      // universal rejection sentence must disclose that exception itself.
      const claimAt = authSection.indexOf('Every other policy');
      expect(claimAt, 'the universal rejection claim must exist').toBeGreaterThan(-1);
      const claim = authSection.slice(claimAt, claimAt + 700);
      expect(claim).toMatch(/only when one is configured/);
      expect(claim).toMatch(/local-dev posture|open in local/i);
    });

    it('names the mirrored manual-invite exception inside the shared namespace scope', () => {
      // The /api/shared path space hosts two registrations: the separately
      // mounted Remote Participant API, and the deprecated twins of the
      // mirrored /shared/invites/* manual-invite routes. The prose must not
      // call the whole path space remote-only — it must name the exception.
      const parityAt = authSection.indexOf('1:1');
      expect(parityAt, 'the 1:1 parity claim must exist').toBeGreaterThan(-1);
      const parityContext = authSection.slice(parityAt, parityAt + 500);
      expect(parityContext).toContain('/api/shared');
      expect(parityContext).toMatch(/\/shared\/invites\/\*/);
      expect(parityContext).toMatch(/part of the (paired|mirrored|local)/i);
    });

    it('claim endpoint documents agent auth requirement', () => {
      const heading = /^### POST \/tasks\/:id\/claim\s*$/m.exec(doc);
      expect(heading, 'claim endpoint heading present in API.md').not.toBeNull();
      const from = heading!.index + heading![0].length;
      const next = /^### /m.exec(doc.slice(from));
      const claimSection = doc.slice(from, next ? from + next.index : undefined);
      expect(claimSection).toMatch(/Agent auth required/i);
    });

    it('approve/reject endpoints document principal-derived reviewer auth (human JWT or agent key)', () => {
      const approveSection = doc.substring(doc.indexOf('POST /tasks/:id/approve'));
      expect(approveSection.substring(0, 500)).toMatch(/human JWT \*\*or\*\* agent API key/i);

      const rejectSection = doc.substring(doc.indexOf('POST /tasks/:id/reject'));
      expect(rejectSection.substring(0, 500)).toMatch(/human JWT \*\*or\*\* agent API key/i);
      expect(approveSection.substring(0, 700)).toMatch(/pending agent-typed reviewer row/i);
    });

    it('POST /habitats/:habitatId/missions documents the createMissionSchema title, description, and acceptanceCriteria bounds', () => {
      // Truth source: the served create schema itself — the route in
      // routes/missions.ts validates POST /habitats/:habitatId/missions
      // against createMissionSchema. Slicing that one section (and requiring
      // its `yes` row) discriminates Mission creation from PATCH
      // /missions/:id (optional title, updateMissionSchema) and from
      // POST /missions/:missionId/task-publications (Task publication,
      // #596 — deliberately not asserted here).
      const titleSchema = createMissionSchema.shape.title;
      const { minLength, maxLength } = titleSchema;
      expect(minLength, 'createMissionSchema title must declare a minimum length').not.toBeNull();
      expect(maxLength, 'createMissionSchema title must declare a maximum length').not.toBeNull();
      // The declared bounds are the served bounds, not just schema metadata.
      expect(createMissionSchema.safeParse({ title: 'x'.repeat(minLength!) }).success).toBe(true);
      expect(createMissionSchema.safeParse({ title: 'x'.repeat(minLength! - 1) }).success).toBe(false);
      expect(createMissionSchema.safeParse({ title: 'x'.repeat(maxLength!) }).success).toBe(true);
      expect(createMissionSchema.safeParse({ title: 'x'.repeat(maxLength! + 1) }).success).toBe(false);

      const heading = /^### POST \/habitats\/:habitatId\/missions\s*$/m.exec(doc);
      expect(heading, 'POST /habitats/:habitatId/missions heading present in API.md').not.toBeNull();
      const from = heading!.index;
      const next = /^### /m.exec(doc.slice(from + heading![0].length));
      expect(next, 'POST missions section must be bounded by a following heading').not.toBeNull();
      const section = doc.slice(from, from + heading![0].length + next!.index);
      const titleRow = section.split('\n').find((line) => line.startsWith('| `title` |'));
      expect(titleRow, 'POST missions section must document a title row').toBeDefined();
      expect(titleRow).toContain('| yes |');
      expect(titleRow).toContain(`${minLength}-${maxLength} chars`);

      // Optional long-text fields: public removeDefault() unwrap of the
      // ZodDefault-wrapped strings, then the same served-boundary probes.
      for (const field of ['description', 'acceptanceCriteria'] as const) {
        const fieldMax = createMissionSchema.shape[field].removeDefault().maxLength;
        expect(fieldMax, `createMissionSchema ${field} must declare a maximum length`).not.toBeNull();
        expect(createMissionSchema.safeParse({ title: 'x', [field]: 'x'.repeat(fieldMax!) }).success).toBe(true);
        expect(createMissionSchema.safeParse({ title: 'x', [field]: 'x'.repeat(fieldMax! + 1) }).success).toBe(false);
        const row = section.split('\n').find((line) => line.startsWith(`| \`${field}\` |`));
        expect(row, `POST missions section must document a ${field} row`).toBeDefined();
        expect(row).toContain('| no |');
        expect(row).toContain(`max ${fieldMax} chars`);
      }
    });

    it('PATCH /missions/:id documents the dependency and release-deadline fields the live updateMissionSchema accepts', () => {
      // Truth source: updateMissionSchema itself (schemas.ts) — the shape the
      // rows must describe is probed from the served schema, not copied, so a
      // schema drift or a docs drift both fail. #1108.
      const heading = /^### PATCH \/missions\/:id\s*$/m.exec(doc);
      expect(heading, 'PATCH /missions/:id heading present in API.md').not.toBeNull();
      const from = heading!.index;
      const next = /^### /m.exec(doc.slice(from + heading![0].length));
      expect(next, 'PATCH missions section must be bounded by a following heading').not.toBeNull();
      const section = doc.slice(from, from + heading![0].length + next!.index);
      const rowOf = (field: string) => section.split('\n').find((line) => line.startsWith(`| \`${field}\` |`));
      const uuid = '123e4567-e89b-12d3-a456-426614174000';

      for (const field of ['dependsOn', 'blocks'] as const) {
        const schema = updateMissionSchema.shape[field];
        // Live contract: optional UUID array — empty accepted, null/scalar/non-UUID rejected.
        expect(schema.safeParse([]).success, `${field} must accept an empty array`).toBe(true);
        expect(schema.safeParse([uuid]).success, `${field} must accept a Mission UUID array`).toBe(true);
        expect(schema.safeParse(null).success, `${field} must reject null`).toBe(false);
        expect(schema.safeParse(uuid).success, `${field} must reject a scalar`).toBe(false);
        expect(schema.safeParse(['not-a-uuid']).success, `${field} must reject non-UUIDs`).toBe(false);
        expect(updateMissionSchema.safeParse({}).success, `${field} must be optional (omitted leaves unchanged)`).toBe(true);
        const element = (schema as unknown as { unwrap(): { element?: { format?: string } } }).unwrap().element;
        expect(element?.format, `${field} element must be a UUID string`).toBe('uuid');

        const row = rowOf(field);
        expect(row, `PATCH missions table must document a ${field} row`).toBeDefined();
        expect(row).toContain('| no |');
        expect(row).toMatch(/UUID\[\]/);
        expect(row).toMatch(/empty array/i);
        expect(row).toMatch(/omitted leaves unchanged/i);
        expect(row).toMatch(/`null`.*rejected/i);
      }

      // Live contract: optional nullable enum.
      const deadlineType = updateMissionSchema.shape.releaseDeadlineType;
      const enumValues = (deadlineType as unknown as { unwrap(): { unwrap(): { options: readonly string[] } } })
        .unwrap().unwrap().options;
      for (const value of enumValues) {
        expect(deadlineType.safeParse(value).success, `releaseDeadlineType must accept "${value}"`).toBe(true);
      }
      expect(deadlineType.safeParse(null).success, 'releaseDeadlineType must accept explicit null to clear').toBe(true);
      expect(deadlineType.safeParse('bogus').success, 'releaseDeadlineType must reject non-enum values').toBe(false);
      expect(updateMissionSchema.safeParse({}).success, 'releaseDeadlineType must be optional').toBe(true);

      const typeRow = rowOf('releaseDeadlineType');
      expect(typeRow, 'PATCH missions table must document a releaseDeadlineType row').toBeDefined();
      expect(typeRow).toContain('| no |');
      expect(typeRow).toMatch(/enum\/null/);
      for (const value of enumValues) expect(typeRow).toContain(`\`${value}\``);
      expect(typeRow).toMatch(/`null` to clear/);

      // Live contract: optional nullable string.
      const deadlineVersion = updateMissionSchema.shape.releaseDeadlineVersion;
      expect(deadlineVersion.safeParse('1.2.3').success, 'releaseDeadlineVersion must accept a string pin').toBe(true);
      expect(deadlineVersion.safeParse(null).success, 'releaseDeadlineVersion must accept explicit null to clear').toBe(true);
      expect(deadlineVersion.safeParse(42).success, 'releaseDeadlineVersion must reject non-strings').toBe(false);
      expect(updateMissionSchema.safeParse({}).success, 'releaseDeadlineVersion must be optional').toBe(true);

      const versionRow = rowOf('releaseDeadlineVersion');
      expect(versionRow, 'PATCH missions table must document a releaseDeadlineVersion row').toBeDefined();
      expect(versionRow).toContain('| no |');
      expect(versionRow).toMatch(/string\/null/);
      expect(versionRow).toMatch(/`null` to clear/);

      // Prose and request example must agree with the rows: the null-clearing
      // sentence names both deadline fields as clearable, and the example
      // only carries fields (with schema-valid shapes) the table documents.
      expect(section).toMatch(/nullable fields \([^)]*`releaseDeadlineType`[^)]*`releaseDeadlineVersion`[^)]*\) take an explicit `null` to clear/);
      const example = /```json\n([\s\S]*?)\n```/.exec(section)?.[1];
      expect(example, 'PATCH missions request example must exist').toBeDefined();
      const exampleBody = JSON.parse(example!) as Record<string, unknown>;
      for (const field of ['dependsOn', 'blocks', 'releaseDeadlineType', 'releaseDeadlineVersion'] as const) {
        expect(exampleBody, `PATCH example must illustrate ${field}`).toHaveProperty(field);
        expect(updateMissionSchema.shape[field].safeParse(exampleBody[field]).success, `PATCH example ${field} must satisfy the live schema`).toBe(true);
      }
      // Reverse direction: every example key must be a documented table field,
      // so the example cannot claim a field the table never defines.
      for (const key of Object.keys(exampleBody)) {
        expect(rowOf(key), `PATCH example key "${key}" must have a documented row`).toBeDefined();
      }
    });
  });

  describe('Task events and Task comment live events in API.md', () => {
    const doc = readDoc('API.md');

    // Every row counts, dotted names included, so foreign rows cannot slip past.
    const documentedRows = (from: string, to: string): string[] => {
      const start = doc.indexOf(from);
      expect(start, `API.md must keep ${from}`).toBeGreaterThan(-1);
      const end = doc.indexOf(to, start);
      expect(end, `API.md must keep ${to} bounding ${from}`).toBeGreaterThan(start);
      return parseDocumentedRows(doc.substring(start, end));
    };

    it('Task event actions agree across the shared array, enum list and documented table', () => {
      expect(actionDrift('Task', EVENT_ACTIONS, taskEvents.action.enumValues, documentedRows('### Event Actions', 'Mission events (`mission_events` table)'))).toEqual([]);
    });

    it('Mission event actions agree across the shared array, enum list and documented table', () => {
      expect(actionDrift('Mission', MISSION_EVENT_ACTIONS, missionEvents.action.enumValues, documentedRows('Mission events (`mission_events` table)', '## Task Comments'))).toEqual([]);
    });

    it('drift controls name the entity and differing side for both entities', () => {
      expect(parseDocumentedRows('| `habitat.created` `bogus_extra` | desc |')).toEqual(['habitat.created bogus_extra']);
      const extra = 'zz_synthetic_extra';
      for (const [entity, shared, enumValues] of [
        ['Mission', MISSION_EVENT_ACTIONS, missionEvents.action.enumValues],
        ['Task', EVENT_ACTIONS, taskEvents.action.enumValues],
      ] as const) {
        const cases: Array<[string, readonly string[], readonly string[], readonly string[], boolean]> = [
          ['unchanged lists pass', shared, enumValues, [...shared], true],
          ['reordered documented rows pass', shared, enumValues, [...shared].toReversed(), true],
          ['shared-array-only addition fails', [...shared, extra], enumValues, [...shared], false],
          ['enum-list-only addition fails', shared, [...enumValues, extra], [...shared], false],
          ['documented-only addition fails', shared, enumValues, [...shared, extra], false],
          ['enum+documented addition with stale shared array fails', shared, [...enumValues, extra], [...shared, extra], false],
          ['duplicate documented row fails', shared, enumValues, [...shared, shared[0]], false],
          ['foreign action inside a multi-backtick cell fails', shared, enumValues, [...shared, 'habitat.created bogus_extra'], false],
        ];
        for (const [label, s, e, d, ok] of cases) {
          const errors = actionDrift(entity, s, e, d);
          if (ok) expect(errors, `${entity}: ${label}`).toEqual([]);
          else { expect(errors.length, `${entity}: ${label}`).toBeGreaterThan(0); expect(errors[0]).toContain(entity); }
        }
      }
    });

    it('Event Types table lists each Task comment live event once with its served payload', () => {
      const start = doc.indexOf('### Event Types');
      const end = doc.indexOf('### Reconnection');
      expect(start, 'API.md must keep its ### Event Types heading').toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const rows = doc
        .substring(start, end)
        .split('\n')
        .filter((line) => line.startsWith('| `task.comment'))
        .map((line) => line.split('|').slice(1, 3).map((cell) => cell.trim()));
      expect(rows).toEqual([
        ['`task.commented`', '`{ taskId, comment }`'],
        ['`task.comment_deleted`', '`{ taskId, commentId }`'],
      ]);
    });
  });

  describe('live Event Types payloads in API.md', () => {
    const doc = readDoc('API.md');
    const start = doc.indexOf('### Event Types');
    const end = doc.indexOf('### Reconnection', start);
    const section = start > -1 && end > start ? doc.substring(start, end) : '';
    const rows = section.split('\n').flatMap((line) => {
      const match = /^\| `([^`]+)` \| `([^`]*)` \| (.*) \|$/.exec(line.trim());
      return match ? [{ type: match[1], data: match[2], text: line }] : [];
    });
    const fieldsOf = (data: string): string[] | null => {
      const inner = /^\{([\s\S]*)\}$/.exec(data.trim());
      return inner ? inner[1].split(',').map((s) => s.trim()).filter(Boolean) : null;
    };
    const documentedFields = new Map(rows.map((row) => [row.type, fieldsOf(row.data)]));
    // Every member of the shared union, read from its source, plus the route-written `connected` frame.
    const union = readRootFile('packages/shared/src/types/events.ts').split('export type SSEEvent =')[1]?.split('\nexport ')[0] ?? '';
    const UNION = [...new Set(Array.from(union.matchAll(/type:\s*"([^"]+)"/g), (match) => match[1]))];
    const EXPECTED = [...UNION, 'connected'];
    // Named-type rows state the public shape name instead of inline fields.
    const NAMED: Record<string, string> = {
      'mission.created': 'Mission', 'mission.updated': 'Mission', 'task.created': 'Task', 'task.updated': 'Task',
      'habitat.created': 'PublicHabitat', 'habitat.updated': 'PublicHabitat', 'column.created': 'Column', 'column.updated': 'Column',
    };
    // Declared in the shared union but published by no production code on the local wire today.
    const NO_PUBLISHER = ['task.moved', 'column.wip_limit_reached', 'scheduled_task.created', 'triage.finding_created'];
    // Events whose wire shape differs from the shared declaration (or is absent
    // from it): the publisher is the source. Each entry pins the exact `data`
    // literal at its publishing call site(s) beside the documented fields, so a
    // publisher change fails closed and forces a re-read of the row.
    const EXPLICIT_FIELDS: Record<string, string[]> = {
      connected: ['habitatId'],
      'anomaly.detected': ['type', 'severity', 'message', 'data', 'habitatId', 'detectedAt'],
      'scheduled_task.executed': ['scheduleId', 'missionId?'],
      'code_evidence.updated': ['targetType', 'targetId', 'evidenceLinkId', 'changeKind'],
      'webhook.delivery_failed': ['habitatId', 'endpointId', 'error'],
      // The wiki and presence publishers cast to `SSEEvent`, so the compiler
      // cannot tie their payloads to the declaration; their call sites are pinned.
      'wiki_page_created': ['pageId', 'habitatId', 'title', 'status', 'parentId'],
      'wiki_page_updated': ['pageId', 'habitatId', 'title', 'versionNumber', 'status'],
      'wiki_page_deleted': ['pageId', 'habitatId', 'parentId'],
      'wiki_coverage_changed': ['habitatId', 'watermark', 'markerType'],
      'presence.joined': ['habitatId', 'presence'],
      'presence.left': ['habitatId', 'sessionId'],
      'presence.refresh': ['habitatId', 'presence'],
      'presence.summary': ['habitatId', 'viewers'],
    };
    const WIKI = 'packages/api/src/services/wikiService.ts';
    const PRESENCE = 'packages/api/src/sse/presence.ts';
    // [event, publisher file, literal, times the literal must occur]. Every
    // publishing call site of an explicit row is listed; identical sites are counted.
    const PUBLISHER_LITERALS: Array<[string, string, string, number?]> = [
      ['connected', 'packages/api/src/routes/sse.ts', 'data: { habitatId }'],
      ['anomaly.detected', 'packages/api/src/services/anomalyService.ts', 'data: { ...anomaly, habitatId, detectedAt: now }'],
      ['scheduled_task.executed', 'packages/api/src/services/scheduledTaskService.ts', 'data: { scheduleId: schedule.id, ...(projection.missionId ? { missionId: projection.missionId } : {}) }'],
      ['code_evidence.updated', 'packages/api/src/routes/codeEvidence/shared.ts', 'data: { targetType, targetId, evidenceLinkId, changeKind }'],
      ['code_evidence.updated', 'packages/api/src/routes/codeEvidence/taskRoutes.ts', 'data: {\n          targetType: "task",\n          targetId: task.id,\n          evidenceLinkId: "",\n          changeKind: "not_applicable",\n        }'],
      ['code_evidence.updated', 'packages/api/src/routes/codeEvidence/taskRoutes.ts', 'data: {\n          targetType: "task",\n          targetId: task.id,\n          evidenceLinkId: "",\n          changeKind: "verified",\n        }'],
      ['code_evidence.updated', 'packages/api/src/routes/codeEvidence/missionRoutes.ts', 'data: {\n          targetType: "mission",\n          targetId: mission.id,\n          evidenceLinkId: "",\n          changeKind: "not_applicable",\n        }'],
      ['code_evidence.updated', 'packages/api/src/routes/codeEvidence/missionRoutes.ts', 'data: {\n          targetType: "mission",\n          targetId: mission.id,\n          evidenceLinkId: "",\n          changeKind: "verified",\n        }'],
      ['webhook.delivery_failed', 'packages/api/src/services/compactRemoteWebhookDispatcher.ts', 'data: {\n        habitatId,\n        endpointId,\n        error,\n      }'],
      ['wiki_page_created', WIKI, '"wiki_page_created", {\n    pageId: page.id,\n    habitatId: page.habitatId,\n    title: page.title,\n    status: page.status,\n    parentId: page.parentId,\n  }'],
      ['wiki_page_updated', WIKI, '"wiki_page_updated", {\n    pageId: updated.id,\n    habitatId: updated.habitatId,\n    title: updated.title,\n    versionNumber: updated.currentVersionNumber,\n    status: updated.status,\n  }', 2],
      ['wiki_page_deleted', WIKI, '"wiki_page_deleted", {\n    pageId: page.id,\n    habitatId: page.habitatId,\n    parentId: page.parentId,\n  }'],
      ['wiki_coverage_changed', WIKI, '"wiki_coverage_changed", {\n      habitatId,\n      watermark: wikiCoverageRepo.getWatermark(habitatId),\n      markerType: "page",\n    }'],
      ['wiki_coverage_changed', WIKI, '"wiki_coverage_changed", {\n      habitatId: updated.habitatId,\n      watermark: wikiCoverageRepo.getWatermark(updated.habitatId),\n      markerType: isPublishing ? "page" : "no_update_needed",\n    }'],
      ['wiki_coverage_changed', WIKI, '"wiki_coverage_changed", {\n      habitatId: page.habitatId,\n      watermark: wikiCoverageRepo.getWatermark(page.habitatId),\n      markerType: "no_update_needed",\n    }'],
      ['wiki_coverage_changed', WIKI, '"wiki_coverage_changed", {\n    habitatId,\n    watermark: wikiCoverageRepo.getWatermark(habitatId),\n    markerType: "no_update_needed",\n  }'],
      ['presence.summary', PRESENCE, "type: 'presence.summary', data: { habitatId, viewers }"],
      ['presence.joined', PRESENCE, "type: 'presence.joined', data: { habitatId, presence: newEntry }"],
      ['presence.left', PRESENCE, "type: 'presence.left', data: { habitatId, sessionId }", 2],
      ['presence.refresh', PRESENCE, "type: 'presence.refresh', data: { habitatId, presence: entry }"],
    ];
    const EMITTER_ACTIONS = [
      'claimed', 'submitted', 'approved', 'completed', 'rejected', 'released', 'failed', 'delegated', 'deleted',
      'retry_scheduled', 'retry_executed', 'escalated',
    ] as const;
    // Balanced-block capture and top-level splitting: nested members never
    // surface as top-level fields of the enclosing type or payload.
    const captureBlock = (src: string, open: number): string | null => {
      let depth = 0;
      for (let i = open; i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        if (src[i] === '}' && (depth -= 1) === 0) return src.slice(open + 1, i);
      }
      return null;
    };
    const splitTopLevel = (text: string, separator: string): string[] => {
      const parts: string[] = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < text.length; i += 1) {
        if ('{(['.includes(text[i])) depth += 1;
        else if ('})]'.includes(text[i])) depth -= 1;
        else if (text[i] === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
      }
      parts.push(text.slice(start));
      return parts;
    };
    const topFieldNames = (block: string): string[] => splitTopLevel(block, ';')
      .map((part) => {
        const match = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*(\?)?\s*:/.exec(part);
        return match ? `${match[1]}${match[2] ?? ''}` : '';
      })
      .filter(Boolean);
    // A type declared with an inline block in a sibling file, as `Anomaly` is in `data: Anomaly & { … }`.
    function importedFields(name: string): string[] {
      const dir = resolve(ROOT_DIR, 'packages/shared/src/types');
      for (const file of readdirSync(dir)) {
        const src = readFileSync(resolve(dir, file), 'utf-8');
        const at = src.search(new RegExp(`export (?:interface|type) ${name}\\s*=?\\s*\\{`));
        const block = at < 0 ? null : captureBlock(src, src.indexOf('{', at));
        if (block !== null) return topFieldNames(block);
      }
      return [];
    }
    // Inline fields of the member's `data`, preceded by the fields of a named
    // type it is intersected with; null when `data` names a type without one.
    function sharedFields(event: string): string[] | null {
      const src = readRootFile('packages/shared/src/types/events.ts');
      const at = src.indexOf(`"${event}"`);
      const dataAt = at < 0 ? -1 : src.indexOf('data:', at);
      const data = src.slice(dataAt + 5);
      const named = /^\s*(\w+)\s*&\s*\{/.exec(data);
      const open = dataAt >= 0 && (named || /^\s*\{/.test(data)) ? src.indexOf('{', dataAt) : -1;
      if (open < 0) return null;
      const block = captureBlock(src, open);
      return block === null ? null : [...(named ? importedFields(named[1]) : []), ...topFieldNames(block)];
    }
    const sameFields = (a: readonly string[] | null, b: readonly string[] | null): boolean =>
      a !== null && b !== null && a.length === b.length && a.every((v, i) => v === b[i]);

    it('lists each local row once, with fields matching its source and no-publisher marks intact', () => {
      const errors: string[] = [];
      const names = rows.map((row) => row.type);
      for (const type of EXPECTED) {
        if (!names.includes(type)) errors.push(`${type}: row missing from the local Event Types table`);
        if (names.filter((n) => n === type).length > 1) errors.push(`${type}: row duplicated in the local Event Types table`);
      }
      for (const name of names) if (!EXPECTED.includes(name)) errors.push(`${name}: unexpected row in the local Event Types table`);
      for (const row of rows) {
        const emitterEvent = EMITTER_ACTIONS.some((action) => `task.${action}` === row.type);
        if (row.type in NAMED) {
          if (row.data !== NAMED[row.type]) errors.push(`${row.type}: named-type row must say ${NAMED[row.type]}, found ${row.data}`);
        } else if (row.type in EXPLICIT_FIELDS) {
          if (!sameFields(documentedFields.get(row.type) ?? null, EXPLICIT_FIELDS[row.type])) errors.push(`${row.type}: fields ${JSON.stringify(documentedFields.get(row.type) ?? null)} != publisher fields ${JSON.stringify(EXPLICIT_FIELDS[row.type])}`);
          // Order- and optionality-blind: the publisher fixes the wire, so the
          // declaration only has to keep every documented field.
          const declaredFields = sharedFields(row.type);
          const declared = (declaredFields ?? []).map((field) => field.replace(/\?$/, ''));
          if (!declared.length) {
            // Only a row outside the union (`connected`) has no declaration to read.
            if (UNION.includes(row.type)) errors.push(`${row.type}: in the shared union but no declaration fields were parsed`);
          } else {
            for (const field of documentedFields.get(row.type) ?? []) {
              if (!declared.includes(field.replace(/\?$/, ''))) errors.push(`${row.type}: documented field ${field} is absent from the shared declaration`);
            }
          }
        } else if (!emitterEvent) {
          const expected = sharedFields(row.type);
          if (!sameFields(documentedFields.get(row.type) ?? null, expected)) errors.push(`${row.type}: fields ${JSON.stringify(documentedFields.get(row.type) ?? null)} != shared declaration ${JSON.stringify(expected)}`);
        }
        if (NO_PUBLISHER.includes(row.type) && !/no current publisher/i.test(row.text)) errors.push(`${row.type}: no-publisher mark missing`);
      }
      for (const [event, file, literal, times = 1] of PUBLISHER_LITERALS) {
        const seen = readRootFile(file).split(literal).length - 1;
        if (seen !== times) errors.push(`${event}: publisher literal in ${file} occurs ${seen} times, expected ${times}`);
      }
      expect(topFieldNames('a: string; nested: { x: string; y: number }; b: string; c ?: string'), 'nested members are not top-level fields').toEqual(['a', 'nested', 'b', 'c?']);
      expect(errors).toEqual([]);
    });

    it('Task transition rows match the keys the real transition emitter publishes', async () => {
      vi.resetModules();
      vi.doMock('../sse/broadcaster.js', () => ({ sseBroadcaster: { publish: vi.fn() } }));
      vi.doMock('../lib/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
      vi.doMock('../repositories/task.js', () => ({ getTaskById: vi.fn(), getTasksByDependency: vi.fn().mockReturnValue([]), areAllDependenciesMet: vi.fn(), getHabitatIdForTask: vi.fn() }));
      vi.doMock('../repositories/event.js', () => ({ createEvent: vi.fn() }));
      vi.doMock('../services/watcherService.js', () => ({ notifyWatchers: vi.fn() }));
      vi.doMock('../services/retryService.js', () => ({ shouldRetry: vi.fn().mockReturnValue(false), scheduleRetry: vi.fn(), escalateToHuman: vi.fn(), getEffectivePolicy: vi.fn().mockReturnValue(null) }));
      vi.doMock('../services/missionService.js', () => ({ recalculateMissionStatus: vi.fn() }));
      vi.doMock('../services/pulseService.js', () => ({ emitAutoSignal: vi.fn() }));
      const emitter = await import('../services/tasks/transition-emitter.js');
      const broadcaster = await import('../sse/broadcaster.js') as unknown as { sseBroadcaster: { publish: { mock: { calls: unknown[][] } } } };
      const errors: string[] = [];
      for (const action of EMITTER_ACTIONS) {
        emitter.emitTransition('task-1', action, 'hab-1', {
          actorId: 'agent-1', reviewerId: 'reviewer-1', reason: 'r', fromAgentId: 'agent-0', toAgentId: 'agent-2',
          nextRetryAt: '2026-01-01T00:00:00.000Z', retryCount: 3,
        });
        const published = broadcaster.sseBroadcaster.publish.mock.calls
          .map((call) => call[1] as { type: string; data: Record<string, unknown> })
          .filter((event) => event.type === `task.${action}`);
        const keys = published.length === 1 ? Object.keys(published[0].data) : null;
        const documented = documentedFields.get(`task.${action}`) ?? null;
        if (!sameFields(documented, keys)) errors.push(`task.${action}: documented ${JSON.stringify(documented)} != emitter keys ${JSON.stringify(keys)}`);
        broadcaster.sseBroadcaster.publish.mock.calls.length = 0;
      }
      expect(errors).toEqual([]);
    });
  });

  describe('DATABASE.md mission_events action list', () => {
    const doc = readDoc('DATABASE.md');
    const heading = /^#### `mission_events`[ \t]*\r?$/m.exec(doc);
    const table = heading ? doc.slice(heading.index + heading[0].length).split(/^#{1,4} /m, 1)[0] : '';
    const row = /^\|[ \t]*`action`[ \t]*\|.*$/m.exec(table)?.[0];
    const oneOf = row ? /one of ([^)]*)/.exec(row)?.[1] : undefined;
    const documented = (oneOf?.match(/'([^']+)'/g) ?? []).map((s) => s.slice(1, -1));

    it('Mission event action list matches MISSION_EVENT_ACTIONS in order', () => {
      expect(heading, 'DATABASE.md must keep its #### `mission_events` heading').not.toBeNull();
      expect(row, 'DATABASE.md mission_events table must document an `action` row').toBeDefined();
      expect(oneOf, 'DATABASE.md mission_events `action` row must list actions as "one of ..."').toBeDefined();
      const expected: readonly string[] = MISSION_EVENT_ACTIONS;
      const missing = expected.filter((a) => !documented.includes(a));
      const uniqueDocumented = [...new Set(documented)];
      const duplicates = uniqueDocumented.filter((a) => documented.filter((v) => v === a).length > 1);
      const extra = uniqueDocumented.filter((a) => !expected.includes(a));
      const renamed = missing.length === 1 && extra.length === 1 && duplicates.length === 0 && documented.length === expected.length
        ? [`'${extra[0]}' -> '${missing[0]}'`] : [];
      const commonExpected = expected.filter((a) => uniqueDocumented.includes(a));
      const commonDocumented = uniqueDocumented.filter((a) => expected.includes(a));
      const displaced = commonExpected
        .filter((action, index) => commonDocumented[index] !== action)
        .map((action) => `'${action}' (expected ${expected.indexOf(action) + 1}, found ${documented.indexOf(action) + 1})`);
      const duplicateNames = duplicates.map((a) => `'${a}' (duplicate)`);
      const problems = [
        renamed.length ? `renamed ${renamed.join(', ')}` : '',
        missing.length && !renamed.length ? `missing ${missing.map((a) => `'${a}'`).join(', ')}` : '',
        (extra.length || duplicateNames.length) && !renamed.length ? `extra ${[...extra.map((a) => `'${a}'`), ...duplicateNames].join(', ')}` : '',
        displaced.length ? `displaced ${displaced.join(', ')}` : '',
        documented.length !== expected.length ? `count ${documented.length}, expected ${expected.length}` : '',
      ].filter(Boolean);
      expect(problems, `DATABASE.md mission_events \`action\` row must match MISSION_EVENT_ACTIONS in order: ${problems.join('; ')}`).toEqual([]);
    });
  });

  describe('SKILL.md', () => {
    const doc = readDoc('SKILL.md');

    it('documents agent identity binding in MCP context', () => {
      expect(doc).toMatch(/agent.*identity.*request\.agent\.id|derived from.*API key/i);
    });

    it('documents that impersonation is prevented', () => {
      expect(doc).toMatch(/cannot.*impersonate|impersonating another agent/i);
    });
  });

  describe('.env.example', () => {
    const doc = readRootFile('.env.example');

    it('includes JWT_SECRET with production warning', () => {
      expect(doc).toContain('JWT_SECRET');
      expect(doc).toMatch(/remote posture|production/i);
    });

    it('includes ORCY_REGISTRATION_TOKEN', () => {
      expect(doc).toContain('ORCY_REGISTRATION_TOKEN');
    });

    it('includes ORCY_DEV_ALLOW_OPEN_REGISTRATION (commented)', () => {
      expect(doc).toMatch(/^# +ORCY_DEV_ALLOW_OPEN_REGISTRATION=true(?:[^\S\r\n]+#.*)?[^\S\r\n]*$/m);
    });

    it('includes ORCY_SSRF_ALLOWLIST (commented)', () => {
      expect(doc).toMatch(/^# +ORCY_SSRF_ALLOWLIST=[^\s#]+(?:[^\S\r\n]+#.*)?[^\S\r\n]*$/m);
    });

    it('does not contain actual secret values', () => {
      const weakDefaults = [
        /JWT_SECRET=(?!change-me|$)/,
        /ORCY_REGISTRATION_TOKEN=(?!change-me|$)/,
      ];
      for (const pattern of weakDefaults) {
        expect(doc).not.toMatch(pattern);
      }
    });
  });

  describe('HUMAN-GUIDE.md standalone daemon registration', () => {
    const doc = readDoc('HUMAN-GUIDE.md');
    const installDoc = readDoc('INSTALL.md');
    const cliStart = doc.indexOf('**From the CLI:**');
    const cliEnd = doc.indexOf('### Monitoring the Daemon');
    expect(cliStart, 'HUMAN-GUIDE.md must keep its standalone CLI daemon setup').toBeGreaterThan(-1);
    expect(cliEnd, 'HUMAN-GUIDE.md must keep the Monitoring the Daemon heading that bounds the CLI setup').toBeGreaterThan(cliStart);
    const cliSection = doc.substring(cliStart, cliEnd);

    it('shows the installer production API URL in the register example, matching INSTALL.md', () => {
      expect(cliSection).toContain('orcy daemon register --api-url http://localhost:4000 --habitat-ids');
      expect(installDoc).toContain('orcy daemon register --api-url http://localhost:4000 --habitat-ids');
    });

    it('distinguishes the development default, the installer default and custom configured values', () => {
      expect(cliSection).toContain('http://localhost:3000');
      expect(cliSection).toContain('development API defaults to port 3000');
      expect(cliSection).toContain('installer production serve (`orcy serve start`) listens on port 4000');
      expect(cliSection).toContain('ORCY_API_URL');
      expect(cliSection).toMatch(/configured/i);
    });

    it('never teaches a bare register without --api-url', () => {
      // Deliberately strict within this setup section: any register mention
      // without --api-url fails, including prose. Name the command only with
      // its URL here (see the PR description's editor note).
      const registerCommands = cliSection.match(/orcy daemon register[^\n`]*/g) ?? [];
      expect(registerCommands.length).toBeGreaterThan(0);
      for (const command of registerCommands) {
        expect(command, 'every standalone register example must pass --api-url').toContain('--api-url');
      }
      // Explicit standalone form (own line or bare code span), also captured above.
      expect(cliSection).not.toMatch(/^\s*`?orcy daemon register`?\s*$/m);
    });

    it('documents the registration token credential as the CLI accepts it', () => {
      expect(cliSection).toContain('--registration-token');
      expect(cliSection).toContain('ORCY_REGISTRATION_TOKEN');
      // Env credential is taught first; the flag is only a fallback.
      expect(cliSection.indexOf('ORCY_REGISTRATION_TOKEN')).toBeLessThan(
        cliSection.indexOf('--registration-token'),
      );
      expect(cliSection).toContain('visible in process arguments');
    });

    it('requires TLS via a reverse proxy for non-loopback APIs', () => {
      expect(cliSection).toContain('use an `https://` URL with TLS terminated by a reverse proxy for any non-loopback API');
    });

    it('keeps the README register example on the installer URL', () => {
      expect(readRootFile('README.md')).toContain('orcy daemon register --api-url http://localhost:4000 --habitat-ids');
    });
  });

  describe('SKILL.md standalone daemon registration', () => {
    const doc = readDoc('SKILL.md');
    const daemonStart = doc.indexOf('### Autonomous Daemon Runtime');
    const daemonEnd = doc.indexOf('### Subscriptions', daemonStart);
    expect(daemonStart, 'SKILL.md must keep its Autonomous Daemon Runtime section').toBeGreaterThan(-1);
    expect(daemonEnd, 'SKILL.md must keep the Subscriptions heading that bounds the daemon section').toBeGreaterThan(daemonStart);
    const daemonSection = doc.substring(daemonStart, daemonEnd);

    // Actual command examples only: inline code spans and fenced-block
    // lines containing the command anywhere (prompt- or tool-prefixed
    // forms such as `$ orcy daemon register ...` count too). Prose outside
    // code (including sentences that discuss the registered URL or token
    // fallback) never counts as a registration example.
    const actualRegisterCommands = (text: string): string[] => {
      const extractRegisterCommands = (candidate: string): string[] =>
        [...candidate.matchAll(/orcy daemon register[^\n`]*/g)].map((match) => match[0].trim());
      const inline = [...text.matchAll(/`([^`\n]+)`/g)]
        .flatMap((match) => extractRegisterCommands(match[1]));
      const fenced = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)]
        .flatMap((match) => match[1].split('\n'))
        .flatMap((line) => extractRegisterCommands(line));
      return [...inline, ...fenced];
    };

    // The documented split: cleartext HTTP only on loopback; any
    // non-loopback API must use https (TLS via a reverse proxy). Parse the
    // URL so a remote cleartext example cannot slip through a scheme check.
    // Commander accepts both `--api-url <url>` and `--api-url=<url>`.
    const expectSafeRegisterApiUrl = (command: string, context: string): void => {
      const apiUrl = command.match(/--api-url(?:=|\s+)(https?:\/\/[^\s`]+)/)?.[1];
      expect(apiUrl, `${context}: every daemon register command example must pass an explicit --api-url`).toBeTruthy();
      if (!apiUrl) return;
      let url: URL | undefined;
      try {
        url = new URL(apiUrl);
      } catch {
        url = undefined;
      }
      expect(url, `${context}: daemon register command example must pass a valid --api-url URL`).toBeDefined();
      if (!url) return;
      // WHATWG URL keeps brackets on IPv6 hostnames ("[::1]"); strip them
      // so the loopback comparison matches the bare "::1" form too.
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const loopback = ['localhost', '127.0.0.1', '::1'].includes(hostname);
      expect(
        loopback || url.protocol === 'https:',
        `${context}: non-loopback daemon register command examples must use https:// with TLS via a reverse proxy`,
      ).toBe(true);
    };

    it('shows the installer production API URL, matching HUMAN-GUIDE.md and INSTALL.md', () => {
      const example = 'orcy daemon register --api-url http://localhost:4000 --habitat-ids';
      expect(daemonSection).toContain(example);
      expect(readDoc('HUMAN-GUIDE.md')).toContain(example);
      expect(readDoc('INSTALL.md')).toContain(example);
    });

    it('distinguishes development, installer and custom configured endpoints, requiring TLS remotely', () => {
      expect(daemonSection).toContain('http://localhost:3000');
      expect(daemonSection).toContain('development API defaults to port 3000');
      expect(daemonSection).toContain('installer production serve (`orcy serve start`) listens on port 4000');
      expect(daemonSection).toContain('ORCY_API_URL');
      expect(daemonSection).toContain('Substitute your configured host and port');
      expect(daemonSection).toContain('use an `https://` URL with TLS terminated by a reverse proxy for any non-loopback API');
    });

    it('never teaches a bare or cleartext-remote register command example', () => {
      const commands = actualRegisterCommands(daemonSection);
      expect(commands.length).toBeGreaterThan(0);
      for (const command of commands) {
        expectSafeRegisterApiUrl(command, 'SKILL.md daemon section');
      }
    });

    it('checks installer skill copies for equivalent register examples', () => {
      // The installer skills currently carry no registration example and need
      // not gain a new section; any example added later must still pass an
      // explicit loopback-HTTP or HTTPS --api-url.
      for (const skill of ['packages/installer/skills/orcy-mcp-usage/SKILL.md', 'packages/installer/skills/orcy-cli-usage/SKILL.md']) {
        for (const command of actualRegisterCommands(readRootFile(skill))) {
          expectSafeRegisterApiUrl(command, skill);
        }
      }
    });

    it('applies the same loopback/HTTPS rule to user-facing register examples', () => {
      // README.md, INSTALL.md and the HUMAN-GUIDE CLI setup teach the same
      // standalone registration; their presence pins above would not catch an
      // added cleartext-remote example, so run the same actual-example check.
      const humanGuide = readDoc('HUMAN-GUIDE.md');
      const humanStart = humanGuide.indexOf('**From the CLI:**');
      const humanEnd = humanGuide.indexOf('### Monitoring the Daemon', humanStart);
      expect(humanStart, 'HUMAN-GUIDE.md must keep its standalone CLI daemon setup').toBeGreaterThan(-1);
      expect(humanEnd, 'HUMAN-GUIDE.md must keep the Monitoring the Daemon heading that bounds the CLI setup').toBeGreaterThan(humanStart);
      const userFacing: Array<[string, string]> = [
        ['README.md', readRootFile('README.md')],
        ['docs/INSTALL.md', readDoc('INSTALL.md')],
        ['docs/HUMAN-GUIDE.md CLI section', humanGuide.substring(humanStart, humanEnd)],
      ];
      for (const [name, text] of userFacing) {
        const commands = actualRegisterCommands(text);
        expect(commands.length, `${name}: must keep at least one register command example`).toBeGreaterThan(0);
        for (const command of commands) {
          expectSafeRegisterApiUrl(command, name);
        }
      }
    });

    it('documents the registration token credential as the CLI accepts it', () => {
      expect(daemonSection).toContain('--registration-token');
      expect(daemonSection).toContain('ORCY_REGISTRATION_TOKEN');
      // Env credential is taught first; the flag is only a fallback.
      expect(daemonSection.indexOf('ORCY_REGISTRATION_TOKEN')).toBeLessThan(
        daemonSection.indexOf('--registration-token'),
      );
      expect(daemonSection).toContain('visible in process arguments');
    });

    it('derives the port expectations from the production CLI defaults', () => {
      // Guard both CLI defaults that the daemon registration examples depend on.
      const serveSource = readRootFile('packages/cli/src/commands/serve.ts');
      const daemonSource = readRootFile('packages/cli/src/commands/daemon.ts');
      expect(serveSource).toMatch(/\.option\(\s*"--port <port>",\s*"Port to listen on",\s*"4000"\s*\)/);
      expect(daemonSource).toMatch(/process\.env\.ORCY_API_URL\s*\?\?\s*"http:\/\/localhost:3000"/);
    });
  });

  describe('request collection cap', () => {
    // Every number comes from the production constants, never a copied
    // literal, so changing a cap without changing the docs fails here.
    const apiDoc = readDoc('API.md');
    const securityDoc = readDoc('SECURITY.md');
    const thousands = (value: number) => value.toLocaleString('en-US');

    it('API.md documents every cap, the depth bound, and the fixed error', () => {
      const start = apiDoc.indexOf('### Request Collection Cap');
      const end = apiDoc.indexOf('### Rate Limit Headers');
      expect(start, 'API.md must keep its ### Request Collection Cap heading').toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const section = apiDoc.substring(start, end);
      for (const fact of [
        thousands(DEFAULT_REQUEST_COLLECTION_CAP),
        thousands(BOARD_REQUEST_COLLECTION_CAP),
        thousands(CODE_EVIDENCE_REQUEST_COLLECTION_CAP),
        MAX_REQUEST_DEPTH,
        `Request contains a collection with more than ${DEFAULT_REQUEST_COLLECTION_CAP} items`,
        'VALIDATION_ERROR',
        'never echoes the request',
        'not configuration settings',
      ]) {
        expect(section, `API.md collection-cap section must state ${fact}`).toContain(String(fact));
      }
    });

    it('SECURITY.md states the central collection cap, not array limits the schemas do not have', () => {
      const start = securityDoc.indexOf('## Input Validation');
      const end = securityDoc.indexOf('## Audit Trail');
      expect(start, 'SECURITY.md must keep its ## Input Validation heading').toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const section = securityDoc.substring(start, end);
      for (const fact of [
        'Request collection cap',
        `longer than ${thousands(DEFAULT_REQUEST_COLLECTION_CAP)} elements`,
        `workflow routes ${thousands(BOARD_REQUEST_COLLECTION_CAP)}`,
        `code-evidence link routes ${thousands(CODE_EVIDENCE_REQUEST_COLLECTION_CAP)}`,
        'no element of an oversized collection is validated',
        'bounds one collection, not the sum',
        'after `preValidation` hooks and before `preHandler` hooks',
        'bounded by the URL length limit',
        'sized for records',
      ]) {
        expect(section, `SECURITY.md Input Validation must state ${fact}`).toContain(fact);
      }
      // The claim the schemas never backed: labels, capabilities, and
      // artifacts carry no schema-level upper bound.
      expect(securityDoc).not.toContain('Array size limits for labels, capabilities, artifacts');
    });

    it('SECURITY.md places rate limiting after declared-schema validation', () => {
      const start = securityDoc.indexOf('## Rate Limiting');
      const end = securityDoc.indexOf('## CORS Policy');
      expect(start, 'SECURITY.md must keep its ## Rate Limiting heading').toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const section = securityDoc.substring(start, end);
      expect(section).toMatch(/after a route's declared schema is validated/);
      expect(section).toContain('before authentication');
      expect(section).toContain('/api/shared');
    });
  });

  describe('contributor service example and MCP client name', () => {
    type RequiredKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? never : K }[keyof T];
    const createTaskInput = {
      missionId: true,
      title: true,
      description: true,
      labels: true,
      priority: true,
      requiredDomain: true,
      requiredCapabilities: true,
      createdBy: true,
      order: true,
      estimatedMinutes: true,
    } satisfies Record<keyof Parameters<typeof createTask>[0], true>;
    const createTaskRequired = { missionId: true, title: true, createdBy: true } satisfies Record<RequiredKeys<Parameters<typeof createTask>[0]>, true>;
    const testingDoc = readDoc('TESTING.md');
    const sectionStart = testingDoc.indexOf('### Testing Service Functions');
    const sectionEnd = testingDoc.indexOf('\n### ', sectionStart + 1);
    const section = sectionStart === -1 ? '' : testingDoc.slice(sectionStart, sectionEnd === -1 ? undefined : sectionEnd);
    const code = /```typescript\r?\n([\s\S]*?)```/.exec(section)?.[1] ?? '';
    const createTaskFieldKeys = (): string[][] =>
      [...code.matchAll(/createTask\(\{([^}]*)\}\)/g)].map((match) => match[1].split(',').map((part) => part.split(':')[0].trim()).filter((key) => /^[A-Za-z_$][\w$]*$/.test(key)));

    it('imports only names exported by the service module', () => {
      expect(sectionStart, 'TESTING.md must keep its ### Testing Service Functions heading').toBeGreaterThan(-1);
      expect(code, 'TESTING.md service section must contain a TypeScript code block').not.toBe('');
      const imported = [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/services\/taskService\.js['"]/g)]
        .flatMap((match) => match[1].split(',').map((name) => name.trim()).filter(Boolean));
      expect(imported.length, 'example must import from ../services/taskService.js').toBeGreaterThan(0);
      const errors = imported.filter((name) => !Object.hasOwn(taskServiceModule, name));
      expect(errors, `example imports names taskService.js does not export: ${errors.join(', ')}`).toEqual([]);
    });

    it('passes only current createTask fields', () => {
      const calls = createTaskFieldKeys();
      expect(calls.length, 'example must call createTask({...})').toBeGreaterThan(0);
      const errors = calls.flatMap((keys) => keys.filter((key) => !Object.hasOwn(createTaskInput, key)).map((key) => `unknown createTask field '${key}'`));
      expect(errors).toEqual([]);
    });

    it('passes every required createTask field', () => {
      const calls = createTaskFieldKeys();
      expect(calls.length, 'example must call createTask({...})').toBeGreaterThan(0);
      const errors = calls.flatMap((keys) => Object.keys(createTaskRequired).filter((required) => !keys.includes(required)).map((required) => `missing createTask field '${required}'`));
      expect(errors).toEqual([]);
    });

    it('passes a Task id and an agent id to every claimTask call', () => {
      const calls = [...code.matchAll(/claimTask\(([^)]*)\)/g)].map((match) => match[1].split(',').map((arg) => arg.trim()));
      expect(calls.length, 'example must call claimTask(...)').toBeGreaterThan(0);
      for (const [taskArg, agentArg] of calls) {
        expect(taskArg, 'claimTask first argument must be a Task id').toMatch(/(?:task.*(?:\.id|Id)\b|['"`]task[-_])/i);
        expect(agentArg, 'claimTask second argument must be an agent id').toMatch(/(?:agent.*(?:\.id|Id)\b|['"`]agent[-_])/i);
      }
    });

    it('names the real MCP API client class in CONTRIBUTING.md and top-level docs', () => {
      const clientClass = /export\s+class\s+(\w*ApiClient)\b/.exec(readRootFile('packages/mcp/src/api.ts'))?.[1];
      expect(clientClass, 'packages/mcp/src/api.ts must export the API client class').toBeTruthy();
      const contributing = readRootFile('CONTRIBUTING.md');
      expect(contributing).toContain(clientClass!);
      expect(contributing).not.toContain('OrcyApiClient');
      const stale = readdirSync(DOCS_DIR).filter((name) => name.endsWith('.md') && readDoc(name).includes('OrcyApiClient'));
      expect(stale, `top-level docs must not name OrcyApiClient: ${stale.join(', ')}`).toEqual([]);
    });
  });

  describe('database file paths', () => {
    const scripts: Record<string, string> = JSON.parse(readRootFile('package.json')).scripts;
    const apiPackage = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf-8')) as {
      name: string;
      scripts: Record<string, string>;
    };
    // ponytail: "~" stands for the home directory; a default outside it needs a real renderer
    const installedDb = `~/${asDocPath(relative(homedir(), ORCY_PATHS.databaseFile))}`;
    // The one canonical development database comes from the repository-anchored resolver, not a regex over relative paths.
    const devApiDb = asDocPath(relative(ROOT_DIR, devDbResolver.canonicalDevDbPath));
    const resolverInvocation = 'node scripts/dev-db-path.mjs';
    /** The single canonical development DB a script targets, or '' when it still uses a relative/legacy path. */
    const resolveScriptDb = (name: string, table: Record<string, string>): string => {
      const script = table[name] ?? '';
      if (script.includes(`DB_PATH="$(${resolverInvocation})"`)) return devApiDb;
      if (script.includes('DB_PATH=')) return '';
      if (script.includes(`--filter ${apiPackage.name}`)) return devApiDb;
      if (script === 'tsx scripts/seed.ts' || script === 'tsx ../../scripts/seed.ts') return devApiDb;
      const delegated = /\bpnpm (?:run )?([\w:-]+)/.exec(script)?.[1];
      return delegated ? resolveScriptDb(delegated, table) : '';
    };
    const scriptDatabase = (name: string): string => resolveScriptDb(name, scripts);
    /** `path` as a regular-expression source that matches exactly that text. */
    const asRegExp = (path: string): string => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    /** True when `path` appears as a whole name, not as the tail of a longer path or the stem of a dot-suffixed name such as `orcy.db.backup-...` (so a path derived too short does not pass). */
    const namesExactly = (doc: string, path: string): boolean => new RegExp(`(?<![/\\w.-])${asRegExp(path)}(?![/\\w-]|\\.\\w)`).test(doc);
    /** True when one paragraph names `pnpm <script>` together with two files: the statement that two scripts do not share a database. */
    const paragraphNamesBoth = (doc: string, script: string, first: string, second: string): boolean =>
      doc.split(/\r?\n\s*\r?\n/).some((paragraph) => paragraph.includes(`\`pnpm ${script}\``) && namesExactly(paragraph, first) && namesExactly(paragraph, second));
    const currentDocs: Record<string, string> = {
      'CONTRIBUTING.md': readRootFile('CONTRIBUTING.md'),
      ...Object.fromEntries(['ARCHITECTURE.md', 'CONFIGURATION.md', 'DATABASE.md', 'DEPLOYMENT.md', 'INSTALL.md', 'TROUBLESHOOTING.md'].map((name) => [name, readDoc(name)])),
    };
    const DATABASE_LINES: [string, string, boolean][] = [
      // [label, documentation line, misleading]
      ['bare rm', 'rm orcy.db', true],
      ['explicit relative path', 'sqlite3 ./orcy.db ".tables"', true],
      ['explicit relative sidecar', '[ -f ./orcy.db-wal ] && cp ./orcy.db-wal "${backup}-wal"', true],
      ['bare sqlite3', 'sqlite3 orcy.db ".tables"', true],
      ['bare sqlite3 beside a backup destination name', `sqlite3 orcy.db ".backup 'orcy.db.backup-$(date +%Y%m%d)'"`, true],
      ['bare lsof', 'e.g. `lsof orcy.db` returns nothing', true],
      ['bare ls', 'ls -lh orcy.db', true],
      ['bare cp of the wal sidecar', '[ -f orcy.db-wal ] && cp orcy.db-wal "${backup}-wal"', true],
      ['bare cp in prose', 'a `cp orcy.db` taken while any connection is open', true],
      ['bare delete in prose', '- Easy to reset (delete `orcy.db`)', true],
      ['bare copy in prose', '- [ ] Set up automated database backups (copy `orcy.db`)', true],
      ['working-directory default', 'Data is stored in `orcy.db` in the working directory.', true],
      ['workspace-root default', '`DB_PATH` (default: `orcy.db` in the workspace root)', true],
      ['installed default', 'sqlite3 ~/.orcy/orcy.db ".tables" | grep pulse', false],
      ['installed sidecar', '[ -f ~/.orcy/orcy.db-wal ] && cp ~/.orcy/orcy.db-wal "${backup}-wal"', false],
      ['legacy seed file at the repository root', 'rm ./orcy-dev.db', true],
      ['canonical development API database', 'rm packages/api/orcy-dev.db', false],
      ['obsolete prose claiming db:seed writes the legacy root file', '`pnpm db:seed` runs from the repository root and writes `orcy-dev.db` there', true],
      ['driver name beside a bare name in obsolete prose', 'SQLite via `better-sqlite3`; `pnpm db:seed` writes `orcy-dev.db`', true],
      ['legacy root file named as a migration leftover', 'A legacy root `orcy-dev.db` is ignored when the canonical file exists.', false],
      ['DB_PATH variable', `sqlite3 "$DB_PATH" ".backup '$DB_PATH.bak-$(date +%Y%m%d%H%M%S)'"`, false],
      ['placeholder path', 'node scripts/audit-zod4-stored-data.mjs /path/to/orcy.db --json', false],
      ['backup destination name', 'backup="orcy.db.backup-$(date +%Y%m%d)"', false],
      ['backup destination beside the installed default', `sqlite3 ~/.orcy/orcy.db ".backup 'orcy.db.backup-$(date +%Y%m%d)'"`, false],
      ['another database file', 'rm test-orcy.db', false],
      ['longer file name', 'rm kanbanorcy.db', false],
      ['file name with a dot', 'rm backup.orcy.db', false],
      ['home-relative path', 'rm ~/orcy.db', false],
      ['root-absolute path', 'sqlite3 /orcy.db ".tables"', false],
      ['parent-relative path', 'cp ../orcy.db backup', false],
      ['path built from a variable', 'cp "${backup}/orcy.db" "$target"', false],
      // The line ends of the docs/INSTALL.md tree entry and the docs/DEPLOYMENT.md diagram label; the matcher reads
      // the name and its neighbours, and the full lines are scanned with the documents below.
      ['tree entry line', 'orcy.db            # SQLite database (auto-created)', false],
      ['uninstall shorthand', 'If `uninstall --purge` cannot remove one of `.env`, `orcy.db`, or', false],
      ['diagram label line', 'orcy.db)', false],
      ['working directory beside a real path', 'Data is stored at `~/.orcy/orcy.db`, not in the working directory.', false],
    ];

    it('derives one canonical development database for dev, dev:api, db:seed and packages/api db:seed', () => {
      expect(devApiDb).toBe('packages/api/orcy-dev.db');
      expect(devDbResolver.canonicalDevDbPath).toBe(resolve(ROOT_DIR, devApiDb));
      for (const name of ['dev', 'dev:api', 'db:seed']) {
        expect(scriptDatabase(name), `${name} targets the canonical development database`).toBe(devApiDb);
      }
      expect(resolveScriptDb('db:seed', apiPackage.scripts)).toBe(devApiDb);
      expect(apiPackage.scripts['db:seed']).toBe('tsx ../../scripts/seed.ts');
      expect(JSON.stringify({ ...scripts, ...apiPackage.scripts })).not.toContain('./orcy-dev.db');
      expect(scripts['dev:api']).toContain(resolverInvocation);
      expect(scripts['dev:api']).toContain(`DB_PATH="$(${resolverInvocation})"`);
      // Canonical commands are recognized as the development database; legacy root paths are not.
      expect(namesExactly('rm packages/api/orcy-dev.db', devApiDb)).toBe(true);
      expect(namesExactly('rm -f packages/api/orcy-dev.db packages/api/orcy-dev.db-wal packages/api/orcy-dev.db-shm', devApiDb)).toBe(true);
      expect(namesExactly('rm ./orcy-dev.db', devApiDb)).toBe(false);
      expect(namesExactly('rm orcy-dev.db', devApiDb)).toBe(false);
      // A derived path is matched as text, metacharacters included.
      expect(namesExactly(`opens ${devApiDb}+old`, `${devApiDb}+old`)).toBe(true);
      // A dot-suffixed name (a backup such as `orcy.db.backup-…`) is not the path; a sentence-final period is.
      expect(namesExactly(`backup of ${installedDb}.backup-2026-12-22`, installedDb)).toBe(false);
      expect(namesExactly(`delete ${installedDb}. Then restart.`, installedDb)).toBe(true);
    });

    it('spells derived paths with "/" on every platform', () => {
      expect(asDocPath('.orcy\\orcy.db')).toBe('.orcy/orcy.db');
    });

    it.each(Object.entries(currentDocs))('%s names the installed default database and the DB_PATH override', (_name, doc) => {
      expect(namesExactly(doc, installedDb), `${_name}: ${installedDb} as a whole name`).toBe(true);
      expect(doc).toContain('DB_PATH');
    });

    it('names the development API database everywhere it shows a development recipe', () => {
      for (const name of ['DATABASE.md', 'TROUBLESHOOTING.md', 'CONTRIBUTING.md', 'ARCHITECTURE.md', 'CONFIGURATION.md', 'INSTALL.md']) {
        expect(namesExactly(currentDocs[name], devApiDb), `${name}: ${devApiDb} as a whole name`).toBe(true);
      }
    });

    it('says that db:seed writes the canonical development API database and documents migration and re-seed refusal', () => {
      const seedDb = scriptDatabase('db:seed');
      expect(seedDb).toBe(devApiDb);
      for (const name of ['DATABASE.md', 'CONFIGURATION.md', 'INSTALL.md', 'TROUBLESHOOTING.md']) {
        const paragraphs = currentDocs[name].split(/\r?\n\s*\r?\n/);
        expect(
          paragraphs.some((paragraph) => paragraph.includes('`pnpm db:seed`') && namesExactly(paragraph, devApiDb)),
          `${name}: \`pnpm db:seed\` names ${devApiDb}`,
        ).toBe(true);
      }
      const seedProse = ['DATABASE.md', 'CONFIGURATION.md', 'INSTALL.md', 'TROUBLESHOOTING.md']
        .map((name) => currentDocs[name])
        .join('\n');
      expect(seedProse).toMatch(/legacy[^\n]*orcy-dev\.db/i);
      expect(seedProse).toMatch(/already contains seeded agents|second run[^\n]*refus|re-?seed[^\n]*refus/i);
      // A paragraph counts only when it names the script together with the canonical file.
      expect(paragraphNamesBoth(`\`pnpm db:seed\` writes ${devApiDb}`, 'db:seed', devApiDb, seedDb)).toBe(true);
      expect(paragraphNamesBoth('`pnpm db:seed` writes another file', 'db:seed', devApiDb, seedDb)).toBe(false);
    });

    it('documents that db:reset-password opens the installed default', () => {
      expect(scripts['db:reset-password']).not.toMatch(/DB_PATH=/);
      const heading = /^### Database[ \t]*\r?$/m.exec(currentDocs['CONFIGURATION.md']);
      expect(heading).not.toBeNull();
      const afterHeading = currentDocs['CONFIGURATION.md'].slice(heading!.index + heading![0].length);
      const [databaseSection] = afterHeading.split(/^#{1,3} /m, 1);
      expect(namesExactly(databaseSection, installedDb)).toBe(true);
      expect(namesExactly(databaseSection, devApiDb)).toBe(true);
      expect(databaseSection).toMatch(/db:reset-password[\s\S]*\bDB_PATH\b/);
    });

    it('fails when a current document recommends a password argument for db:reset-password', () => {
      const docRecommendsPasswordArg = (text: string): boolean =>
        text.split(/\r?\n/).some((line) => {
          const marker = 'db:reset-password';
          let index = line.indexOf(marker);
          while (index !== -1) {
            let rest = line.slice(index + marker.length);
            const closingBacktick = rest.indexOf('`');
            if (closingBacktick !== -1) rest = rest.slice(0, closingBacktick);
            const tokens = rest.trim().split(/\s+/).filter(Boolean);
            if (!tokens.includes('--password-stdin')) {
              const positionals = tokens.filter((token) => token !== '--' && !token.startsWith('-'));
              if (positionals.length >= 2) return true;
            }
            index = line.indexOf(marker, index + marker.length);
          }
          return false;
        });
      const cases: [string, string, boolean][] = [
        ['positional username and password', 'pnpm db:reset-password admin secret123', true],
        ['stdin flag beside a positional-looking extra', 'DB_PATH=... pnpm db:reset-password admin hunter2 --password-stdin', false],
        ['stdin flag before username', 'pnpm db:reset-password -- --password-stdin alice', false],
        ['stdin flag after username', 'pnpm db:reset-password alice --password-stdin', false],
        ['interactive username only', 'pnpm db:reset-password alice', false],
        ['literal separator with positional password', 'pnpm db:reset-password -- admin secret123', true],
      ];
      for (const [label, text, expected] of cases) {
        expect(docRecommendsPasswordArg(text), label).toBe(expected);
      }
      const offending = Object.entries(currentDocs)
        .filter(([, doc]) => docRecommendsPasswordArg(doc))
        .map(([name]) => name);
      expect(offending).toEqual([]);
    });

    it.each(DATABASE_LINES)('%s: %s', (_label, line, misleading) => {
      expect(misleadingDatabasePathLine(line)).toBe(misleading);
    });

    it.each(Object.entries(currentDocs))('%s points no command at a bare database name', (_name, doc) => {
      const misleading = doc.split(/\r?\n/).flatMap((line, index) => (misleadingDatabasePathLine(line) ? [`${index + 1}: ${line.trim()}`] : []));
      expect(misleading).toEqual([]);
    });

    // Reset-procedure guards (#1093 will revise the seed-path sentence and its expectation when script paths converge).
    // Flags may sit between the runtime/compose words and the action (`docker compose -f x down`); the match may be
    // inline, backticked, or sudo-prefixed — anywhere in the text, not only at a line start.
    // Space-separated flag values may not start with `-` (attached `--flag=value` values may), so each dash token parses one way and cannot backtrack combinatorially.
    const containerStop = /(?:^|[^\w-])(?:sudo[ \t]+)?(?:docker(?:[ \t]+compose)?|docker-compose|podman(?:[ \t]+compose)?|podman-compose)(?:[ \t]+--?[\w-]+(?:=[^\s`]+|[ \t]+(?![-\s`])[^\s`]+)?)*[ \t]+(?:down|stop|restart|kill)\b/i;
    const hasContainerStop = (text: string): boolean => containerStop.test(text);
    const occursBefore = (text: string, first: string, second: string): boolean => {
      const a = text.indexOf(first);
      const b = text.indexOf(second);
      return a > -1 && b > -1 && a < b;
    };
    /** Warning must precede the delete within the same heading subsection, so a dev warning cannot serve an installed delete in a later subsection. Fenced lines are not headings: a `#` comment inside a code fence does not reset the subsection. */
    const warnedBefore = (text: string, target: string): boolean => {
      const lines = text.split(/\r?\n/);
      const rmLine = lines.findIndex((line) => line.includes(`rm -f ${target}`));
      if (rmLine < 0) return false;
      let inFence = false;
      let boundary = 0;
      for (let i = 0; i < rmLine; i++) {
        if (lines[i].trimStart().startsWith('```')) inFence = !inFence;
        else if (!inFence && /^#{1,6}\s/.test(lines[i])) boundary = i + 1;
      }
      const beforeOnDeleteLine = lines[rmLine].slice(0, lines[rmLine].indexOf('rm -f'));
      return [...lines.slice(boundary, rmLine), beforeOnDeleteLine].join('\n').includes('whole-database data loss');
    };
    const sectionBetween = (doc: string, start: string, end: string): string => {
      const from = doc.indexOf(start);
      const to = end ? doc.indexOf(end, from + start.length) : -1;
      return from < 0 || (end !== '' && to < 0) ? '' : doc.slice(from, to < 0 ? undefined : to);
    };
    /** One reset procedure: every stop before the delete, warning before the delete in its subsection, exact sidecars on the delete line, every restart after it. */
    const assertResetProcedure = (label: string, section: string, stops: string[], target: string, restarts: string[]) => {
      const rm = section.indexOf(`rm -f ${target}`);
      expect(section, `${label}: section heading present`).not.toBe('');
      expect(rm, `${label}: delete of ${target}`).toBeGreaterThan(-1);
      for (const stop of stops) expect(occursBefore(section, stop, `rm -f ${target}`), `${label}: ${stop} before delete`).toBe(true);
      expect(warnedBefore(section, target), `${label}: warning before delete in its subsection`).toBe(true);
      const rmLine = section.split(/\r?\n/).find((line) => line.includes(`rm -f ${target}`)) ?? '';
      const rmTokens = rmLine.split(/[\s`]+/);
      for (const token of [target, `${target}-wal`, `${target}-shm`]) {
        expect(rmTokens.includes(token), `${label}: delete line includes whole token ${token}`).toBe(true);
      }
      for (const restart of restarts) expect(section.slice(rm), `${label}: ${restart} after delete`).toContain(restart);
    };
    const troubleshooting = currentDocs['TROUBLESHOOTING.md'];
    const resetFaq = sectionBetween(troubleshooting, '### How do I reset everything?', '### How do I create a new agent?');
    const databaseReset = sectionBetween(currentDocs['DATABASE.md'], '### Resetting the Database', '### Monitoring Database Size');
    const installedStops = ['orcy serve stop', 'systemctl --user stop orcy-api'];
    const installedRestarts = ['orcy serve start', 'systemctl --user start orcy-api'];

    it('installed reset procedures distinguish detached and foreground serve', () => {
      const qualification = '`orcy serve stop` for a detached `orcy serve` process (Ctrl-C in its terminal for a foreground one)';
      const dbStartup = sectionBetween(troubleshooting, '### Database startup issues', '## SSE');
      for (const section of [resetFaq, dbStartup, databaseReset]) expect(section).toContain(qualification);
    });

    it.each([
      'docker compose down',
      'docker-compose down',
      'podman compose down',
      'podman-compose down',
      'docker stop orcy',
      'Run `docker compose down` now.',
      'sudo docker compose down',
      'docker compose -f x down',
      'Please run docker-compose down',
    ])('flags container-runtime stop mutant: %s', (line) => {
      expect(hasContainerStop(line)).toBe(true);
    });

    it.each([
      'Orcy ships no Compose deployment.',
      'orcy serve stop',
      'systemctl --user stop orcy-api',
      'Stop the foreground process with Ctrl-C.',
      'If using Docker networking, ensure the host is reachable.',
      'docker compose --alpha --bravo --charlie --delta --echo --foxtrot',
    ])('does not flag supported stop wording: %s', (line) => {
      expect(hasContainerStop(line)).toBe(false);
    });

    it('warns before a delete only in its own subsection (mutant controls)', () => {
      const devOnly = `\n#### Development checkout\nwhole-database data loss\nrm -f ${devApiDb}\n#### Installed instance\nrm -f ${installedDb}`;
      expect(warnedBefore(devOnly, devApiDb)).toBe(true);
      // Removing only the installed warning must fail: the dev warning is in an earlier subsection.
      expect(warnedBefore(devOnly, installedDb)).toBe(false);
      const bothWarned = devOnly.replace(`\nrm -f ${installedDb}`, `\nwhole-database data loss\nrm -f ${installedDb}`);
      expect(warnedBefore(bothWarned, installedDb)).toBe(true);
      expect(warnedBefore(`rm -f ${devApiDb}\nwhole-database data loss`, devApiDb)).toBe(false);
      expect(warnedBefore(`rm -f ${devApiDb}`, devApiDb)).toBe(false);
      // A `#` comment inside a code fence is not a heading boundary and must not hide the warning above it.
      const fenced = `\n#### Development checkout\nwhole-database data loss\n\`\`\`bash\n# Start the API afterwards\nrm -f ${devApiDb}\n\`\`\``;
      expect(warnedBefore(fenced, devApiDb)).toBe(true);
    });

    it('ordering controls: a stop after the delete does not count as before it', () => {
      expect(occursBefore(`orcy serve stop\nrm -f ${installedDb}`, 'orcy serve stop', `rm -f ${installedDb}`)).toBe(true);
      expect(occursBefore(`rm -f ${installedDb}\norcy serve stop`, 'orcy serve stop', `rm -f ${installedDb}`)).toBe(false);
    });

    it('sidecars must be on the delete line, not merely mentioned in prose (mutant control)', () => {
      const onDeleteLine = `Ctrl-C\nwhole-database data loss\nrm -f ${devApiDb} ${devApiDb}-wal ${devApiDb}-shm\npnpm dev`;
      expect(() => assertResetProcedure('mutant-control', onDeleteLine, ['Ctrl-C'], devApiDb, ['pnpm dev'])).not.toThrow();
      const proseOnly = `Ctrl-C\nwhole-database data loss\nrm -f ${devApiDb}\nalso mentions ${devApiDb}-wal and ${devApiDb}-shm\npnpm dev`;
      expect(() => assertResetProcedure('mutant-control', proseOnly, ['Ctrl-C'], devApiDb, ['pnpm dev'])).toThrow();
      // A sidecar-only delete line must not pass by prefix: the main file token itself is required.
      const sidecarOnly = `Ctrl-C\nwhole-database data loss\nrm -f ${devApiDb}-wal ${devApiDb}-shm\npnpm dev`;
      expect(() => assertResetProcedure('mutant-control', sidecarOnly, ['Ctrl-C'], devApiDb, ['pnpm dev'])).toThrow();
    });

    it('reset FAQ states no Compose deployment and uses no container-runtime stop command', () => {
      expect(resetFaq, 'reset FAQ heading').not.toBe('');
      expect(resetFaq).toContain('ships no Compose deployment');
      expect(hasContainerStop(troubleshooting)).toBe(false);
      expect(hasContainerStop(currentDocs['DATABASE.md'])).toBe(false);
    });

    it('reset FAQ separates dev and installed stop, warned delete with sidecars, and restart in order', () => {
      assertResetProcedure('FAQ development', sectionBetween(resetFaq, '#### Development checkout', '#### Installed instance'), ['Ctrl-C'], devApiDb, ['pnpm dev']);
      assertResetProcedure('FAQ installed', sectionBetween(resetFaq, '#### Installed instance', 'For a production deployment'), installedStops, installedDb, installedRestarts);
      expect(resetFaq).toContain('DEPLOYMENT.md');
      expect(resetFaq).toContain('DB_PATH');
    });

    it('neighbouring TROUBLESHOOTING reset snippets stop before a warned delete with sidecars, then restart', () => {
      const dbInit = sectionBetween(troubleshooting, "### API won't start — Database initialization error", '### Request returns 404');
      const dbStartup = sectionBetween(troubleshooting, '### Database startup issues', '## SSE');
      assertResetProcedure('Database initialization error', dbInit, ['Ctrl-C'], devApiDb, ['Restart the API']);
      expect(dbInit).not.toMatch(/re-?seed\s*:/i);
      assertResetProcedure('Database startup issues (development)', dbStartup, ['Ctrl-C'], devApiDb, ['pnpm dev']);
      assertResetProcedure('Database startup issues (installed)', dbStartup, installedStops, installedDb, installedRestarts);
      expect(dbStartup).toContain('DB_PATH');
      expect(dbStartup).not.toMatch(/re-?seed\s*:/i);
    });

    it('reset FAQ describes converged seed behaviour truthfully with no false DB_PATH override', () => {
      expect(resetFaq).toContain('seeds the same database');
      expect(resetFaq).toContain('already contains seeded agents');
      expect(resetFaq).toMatch(/reset[^\n]*before re-?seeding|delete[^\n]*before re-?seeding/i);
      expect(resetFaq).not.toContain('does not repopulate');
      expect(resetFaq).not.toContain('unique agent name');
      expect(resetFaq).not.toContain('partial board');
      expect(resetFaq).not.toMatch(/DB_PATH=\S+\s+(?:corepack\s+)?pnpm db:seed/);
      expect(/DB_PATH=\S+\s+(?:corepack\s+)?pnpm db:seed/.test(`DB_PATH=${devApiDb} pnpm db:seed`)).toBe(true);
    });

    it('DATABASE.md reset section stops before a warned delete with sidecars, then restarts', () => {
      assertResetProcedure('DATABASE.md development', databaseReset, ['Ctrl-C'], devApiDb, ['corepack pnpm dev']);
      for (const named of [installedDb, `${installedDb}-wal`, `${installedDb}-shm`, 'DB_PATH', ...installedStops]) {
        expect(databaseReset, `DATABASE.md reset names ${named}`).toContain(named);
      }
      // Installed procedure is prose (no `rm` block): both stops before the delete wording, restarts after it.
      for (const stop of installedStops) expect(occursBefore(databaseReset, stop, `delete \`${installedDb}\``), `DATABASE.md installed: ${stop} before delete`).toBe(true);
      const installedAt = databaseReset.indexOf(`delete \`${installedDb}\``);
      for (const restart of installedRestarts) expect(databaseReset.slice(installedAt), `DATABASE.md installed: ${restart} after delete`).toContain(restart);
    });
  });
});
