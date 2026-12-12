import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { closeDb, getDb, initTestDb } from '../db/index.js';
import { registerErrorHandler } from '../errors/plugin.js';
import { setJwtSecret } from '../middleware/jwt-verification.js';
import { requireHabitatAccess } from '../middleware/team.js';
import { createAgent } from '../repositories/agent.js';
import { createColumn } from '../repositories/column.js';
import { createHabitat } from '../repositories/habitat.js';
import { createOrganization } from '../repositories/organization.js';
import { listOccurrencesForScheduleWithClient } from '../repositories/scheduledOccurrences.js';
import * as schedules from '../repositories/scheduledTask.js';
import { createTeam } from '../repositories/team.js';
import { scheduledTaskRoutes } from '../routes/scheduledTasks.js';
import * as scheduleService from '../services/scheduledTaskService.js';

interface CapturedRoute {
  method: string;
  path: string;
  preHandler: unknown[];
  authPolicy: unknown;
}

async function captureScheduledTaskRoutes(): Promise<CapturedRoute[]> {
  const routes: CapturedRoute[] = [];
  const app = Fastify();
  app.addHook('onRoute', ({ method, url, preHandler, config }) => {
    // Fastify also registers implicit HEAD routes for GET.
    if (typeof method === 'string' && method !== 'HEAD') {
      routes.push({ method, path: url, preHandler: [preHandler].flat().filter(Boolean), authPolicy: config?.authPolicy });
    }
  });
  await scheduledTaskRoutes(app);
  await app.close();
  return routes;
}

describe('scheduledTaskRoutes', () => {
  it('registers 8 endpoints', async () => {
    const routes = await captureScheduledTaskRoutes();
    expect(routes).toHaveLength(8);
  });

  it('registers GET /habitats/:habitatId/scheduled-tasks', async () => {
    const routes = await captureScheduledTaskRoutes();
    const route = routes.find(r => r.method === 'GET' && r.path === '/habitats/:habitatId/scheduled-tasks');
    expect(route).toBeDefined();
  });

  it('registers GET /scheduled-tasks/:id', async () => {
    const routes = await captureScheduledTaskRoutes();
    const route = routes.find(r => r.method === 'GET' && r.path === '/scheduled-tasks/:id');
    expect(route).toBeDefined();
  });

  it('registers DELETE /scheduled-tasks/:id', async () => {
    const routes = await captureScheduledTaskRoutes();
    const route = routes.find(r => r.method === 'DELETE' && r.path === '/scheduled-tasks/:id');
    expect(route).toBeDefined();
  });

  it('registers POST /scheduled-tasks/:id/disable', async () => {
    const routes = await captureScheduledTaskRoutes();
    const route = routes.find(r => r.method === 'POST' && r.path === '/scheduled-tasks/:id/disable');
    expect(route).toBeDefined();
  });
});

describe('scheduled task route auth', () => {
  it('POST /habitats/:habitatId/scheduled-tasks declares human policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const create = routes.find(r => r.method === 'POST' && r.path === '/habitats/:habitatId/scheduled-tasks');
    expect(create!.authPolicy).toBe('human');
  });

  it('GET /habitats/:habitatId/scheduled-tasks declares local_actor policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const list = routes.find(r => r.method === 'GET' && r.path === '/habitats/:habitatId/scheduled-tasks');
    expect(list!.authPolicy).toBe('local_actor');
  });

  it('GET /scheduled-tasks/:id declares local_actor policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const get = routes.find(r => r.method === 'GET' && r.path === '/scheduled-tasks/:id');
    expect(get!.authPolicy).toBe('local_actor');
  });

  it('PATCH /scheduled-tasks/:id declares human policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const patch = routes.find(r => r.method === 'PATCH' && r.path === '/scheduled-tasks/:id');
    expect(patch!.authPolicy).toBe('human');
  });

  it('DELETE /scheduled-tasks/:id declares human policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const del = routes.find(r => r.method === 'DELETE' && r.path === '/scheduled-tasks/:id');
    expect(del!.authPolicy).toBe('human');
  });

  it('POST /scheduled-tasks/:id/run declares human policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const run = routes.find(r => r.method === 'POST' && r.path === '/scheduled-tasks/:id/run');
    expect(run!.authPolicy).toBe('human');
  });

  it('POST /scheduled-tasks/:id/enable declares human policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const enable = routes.find(r => r.method === 'POST' && r.path === '/scheduled-tasks/:id/enable');
    expect(enable!.authPolicy).toBe('human');
  });

  it('POST /scheduled-tasks/:id/disable declares human policy', async () => {
    const routes = await captureScheduledTaskRoutes();
    const disable = routes.find(r => r.method === 'POST' && r.path === '/scheduled-tasks/:id/disable');
    expect(disable!.authPolicy).toBe('human');
  });

  it('habitat-scoped endpoints require habitat access', async () => {
    const routes = await captureScheduledTaskRoutes();
    const habitatScoped = routes.filter(r => r.path.includes('habitats/:habitatId'));
    for (const route of habitatScoped) {
      expect(route.preHandler).toContain(requireHabitatAccess);
    }
  });
});

const secret = 'schedule-routes-test-secret';
const headers = {
  authorization: `Bearer ${jwt.sign({ sub: 'schedule-user', username: 'scheduler', role: 'admin' }, secret, { issuer: 'orcy' })}`,
};
const start = '2026-10-18T12:10:00.000Z';
const firstRun = '2026-10-20T14:00:00.000Z';
const cron = { scheduleType: 'cron', cronExpression: '0 * * * *' } as const;
const interval = { scheduleType: 'interval', intervalMinutes: 30, cronExpression: null } as const;
const mission = { name: 'Test Schedule', missionTitle: 'Weekly Review' };

describe.each(['/api/v1', '/api'])('scheduled task HTTP through %s', (prefix) => {
  let app: FastifyInstance;
  let habitatId: string;

  beforeEach(async () => {
    await initTestDb();
    setJwtSecret(secret);
    habitatId = createHabitat({ name: 'Public schedule habitat' }).id;
    app = Fastify({ logger: false });
    await registerErrorHandler(app);
    await app.register(scheduledTaskRoutes, { prefix });
    await app.ready();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(start));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await app.close();
    closeDb();
  });

  function seed(overrides: Partial<schedules.CreateScheduledTaskInput> = {}) {
    return schedules.createScheduledTask({
      habitatId, ...mission, ...cron, nextRunAt: firstRun, createdBy: 'schedule-user', ...overrides,
    });
  }

  function privateHabitat() {
    const organization = createOrganization({ name: 'Schedule org', slug: 'schedule-org' });
    const team = createTeam({ organizationId: organization.id, name: 'Schedule team', slug: 'schedule-team' });
    return createHabitat({ name: 'Private schedule habitat', teamId: team.id });
  }

  function agentHeaders() {
    const { plainApiKey } = createAgent({ name: 'Schedule reader', type: 'codex', domain: 'testing' });
    return { 'x-agent-api-key': plainApiKey };
  }

  const detailUrl = (id: string) => `${prefix}/scheduled-tasks/${id}`;
  const listUrl = (id: string) => `${prefix}/habitats/${id}/scheduled-tasks`;

  describe('POST /habitats/:habitatId/scheduled-tasks handler', () => {
    it('creates a scheduled task and returns 201', async () => {
      const response = await app.inject({ method: 'POST', url: listUrl(habitatId), headers, payload: { ...mission, ...cron } });
      expect(response.statusCode, response.body).toBe(201);
      const rows = schedules.getScheduledTasksByHabitatId(habitatId);
      expect(rows).toHaveLength(1);
      const [saved] = rows;
      expect(saved).toMatchObject({
        ...mission, ...cron, habitatId, createdBy: 'schedule-user', timezone: 'UTC', scheduledAt: null,
        nextRunAt: '2026-10-18T13:00:00.000Z', runCount: 0,
      });
      expect(response.json()).toEqual({ scheduledTask: saved });
    });

    it('returns 400 for invalid payload', async () => {
      const response = await app.inject({ method: 'POST', url: listUrl(habitatId), headers, payload: { name: '' } });
      expect(response.statusCode).toBe(400);
    });
  });

  it('requires authentication on the mounted detail route', async () => {
    const saved = seed();
    const response = await app.inject({ method: 'GET', url: detailUrl(saved.id) });
    expect(response.statusCode).toBe(401);
  });

  it('returns list of scheduled tasks for habitat', async () => {
    const saved = seed();
    const other = createHabitat({ name: 'Other public habitat' });
    seed({ habitatId: other.id, name: 'Other schedule' });
    const response = await app.inject({ method: 'GET', url: listUrl(habitatId), headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ scheduledTasks: [saved] });
  });

  describe('GET /scheduled-tasks/:id handler', () => {
    it('returns scheduled task details', async () => {
      seed({ name: 'Another schedule' });
      const saved = seed();
      const response = await app.inject({ method: 'GET', url: detailUrl(saved.id), headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ scheduledTask: saved });
    });

    it('denies access when user is not a habitat team member', async () => {
      const saved = seed({ habitatId: privateHabitat().id });
      const response = await app.inject({ method: 'GET', url: detailUrl(saved.id), headers });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'BOARD_ACCESS_DENIED', error: 'You do not have access to this habitat' });
    });

    it('allows agents on public habitats (no teamId)', async () => {
      const saved = seed();
      const response = await app.inject({ method: 'GET', url: detailUrl(saved.id), headers: agentHeaders() });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ scheduledTask: saved });
    });

    it('denies agents on team habitats', async () => {
      const saved = seed({ habitatId: privateHabitat().id });
      const response = await app.inject({ method: 'GET', url: detailUrl(saved.id), headers: agentHeaders() });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'BOARD_ACCESS_DENIED', error: 'Agents cannot access team habitats' });
    });
  });

  it.each(['GET', 'PATCH', 'DELETE'] as const)('%s returns not found for a missing scheduled task', async (method) => {
    const response = await app.inject({
      method, url: detailUrl('missing'), headers, payload: method === 'PATCH' ? { name: 'X' } : undefined,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'NOT_FOUND', error: 'Scheduled task not found', details: 'SCHEDULED_TASK_NOT_FOUND' });
  });

  describe('PATCH /scheduled-tasks/:id handler', () => {
    it('returns 400 for invalid payload', async () => {
      const saved = seed();
      const response = await app.inject({ method: 'PATCH', url: detailUrl(saved.id), headers, payload: { name: '' } });
      expect(response.statusCode).toBe(400);
    });

    it.each([
      { change: 'interval minutes alone', initial: interval, payload: { intervalMinutes: 60 },
        expected: { scheduleType: 'interval', intervalMinutes: 60, cronExpression: null, nextRunAt: '2026-10-18T13:10:00.000Z' } },
      { change: 'cron expression alone', initial: cron, payload: { cronExpression: '0 0 * * *' },
        expected: { scheduleType: 'cron', cronExpression: '0 0 * * *', intervalMinutes: null, nextRunAt: '2026-10-19T00:00:00.000Z' } },
      { change: 'an explicit type switch', initial: cron, payload: { scheduleType: 'interval', intervalMinutes: 15 },
        expected: { scheduleType: 'interval', intervalMinutes: 15, cronExpression: cron.cronExpression, nextRunAt: '2026-10-18T12:25:00.000Z' } },
    ])('persists the effective schedule after $change', async ({ initial, payload, expected }) => {
      const saved = seed(initial);
      const response = await app.inject({ method: 'PATCH', url: detailUrl(saved.id), headers, payload });
      expect(response.statusCode, response.body).toBe(200);
      const edited = schedules.getScheduledTaskById(saved.id);
      expect(edited).toMatchObject({ ...expected, timezone: 'UTC' });
      expect(response.json()).toEqual({ scheduledTask: edited });
    });

    it('does not recalculate nextRunAt when no schedule fields are changed', async () => {
      const saved = seed();
      const calculate = vi.spyOn(scheduleService, 'calculateNextEligibleRun');
      const response = await app.inject({ method: 'PATCH', url: detailUrl(saved.id), headers, payload: { name: 'Just a name change' } });
      expect(response.statusCode, response.body).toBe(200);
      expect(calculate).not.toHaveBeenCalled();
      const edited = schedules.getScheduledTaskById(saved.id);
      expect(edited).toMatchObject({ name: 'Just a name change', nextRunAt: firstRun });
      expect(response.json()).toEqual({ scheduledTask: edited });
    });
  });

  it('deletes a scheduled task and returns 204', async () => {
    const saved = seed();
    const sibling = seed({ name: 'Keep this schedule' });
    const response = await app.inject({ method: 'DELETE', url: detailUrl(saved.id), headers });
    expect(response.statusCode, response.body).toBe(204);
    expect(response.body).toBe('');
    expect(schedules.getScheduledTasksByHabitatId(habitatId)).toEqual([sibling]);
  });

  it.each(['PATCH', 'DELETE'] as const)('%s denies a nonmember and preserves the private schedule', async (method) => {
    const saved = seed({ habitatId: privateHabitat().id });
    const response = await app.inject({
      method, url: detailUrl(saved.id), headers, payload: method === 'PATCH' ? { name: 'X' } : undefined,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'BOARD_ACCESS_DENIED', error: 'You do not have access to this habitat' });
    expect(schedules.getScheduledTaskById(saved.id)).toEqual(saved);
  });

  it('denies a bodyless manual run on a private habitat for a nonmember', async () => {
    const habitat = privateHabitat();
    createColumn({ habitatId: habitat.id, name: 'Backlog', order: 0, requiresClaim: false });
    const saved = seed({ habitatId: habitat.id, tasksTemplate: [{ title: 'Scheduled task' }] });
    const response = await app.inject({ method: 'POST', url: `${detailUrl(saved.id)}/run`, headers });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'BOARD_ACCESS_DENIED', error: 'You do not have access to this habitat' });
    expect(schedules.getScheduledTaskById(saved.id)).toEqual(saved);
    expect(listOccurrencesForScheduleWithClient(getDb(), saved.id)).toEqual([]);
  });

  it.each([
    { configuration: cron, nextRunAt: '2026-10-18T13:00:00.000Z' },
    { configuration: interval, nextRunAt: '2026-10-18T12:40:00.000Z' },
  ])('recalculates an enabled $configuration.scheduleType schedule using its existing cadence', async ({ configuration, nextRunAt }) => {
    const saved = seed(configuration);
    const response = await app.inject({ method: 'POST', url: `${detailUrl(saved.id)}/enable`, headers });
    expect(response.statusCode, response.body).toBe(200);
    const enabled = schedules.getScheduledTaskById(saved.id);
    expect(enabled).toMatchObject({ ...configuration, timezone: 'UTC', enabled: true, nextRunAt });
    expect(response.json()).toEqual({ scheduledTask: enabled });
  });

  it('disables a scheduled task', async () => {
    const saved = seed();
    const response = await app.inject({ method: 'POST', url: `${detailUrl(saved.id)}/disable`, headers });
    expect(response.statusCode, response.body).toBe(200);
    const disabled = schedules.getScheduledTaskById(saved.id);
    expect(disabled).toMatchObject({ id: saved.id, enabled: false, nextRunAt: saved.nextRunAt });
    expect(response.json()).toEqual({ scheduledTask: disabled });
  });
});
