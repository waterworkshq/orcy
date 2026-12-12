import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { writeFileSync, unlinkSync, rmSync } from 'fs';
import { join } from 'path';
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";
import { initTestDb, closeDb } from '../db/index.js';
import * as agentRepo from '../repositories/agent.js';
import * as habitatRepo from '../repositories/habitat.js';
import * as columnRepo from '../repositories/column.js';
import * as missionRepo from '../repositories/mission.js';
import * as taskRepo from '../repositories/task.js';
import * as attachmentRepo from '../repositories/attachment.js';
import { attachmentRoutes } from '../routes/attachments.js';
import { authorizeAttachmentAccess } from '../middleware/attachmentAuth.js';
import { getPrincipalFromRequest } from '../middleware/taskAuth.js';
import { isAppError } from '../errors.js';

// `UPLOAD_DIR` is a module-load constant in fileStorage, so it is set in
// vi.hoisted, which vitest lifts above the imports — before any module reads
// it. The download fixture then owns a dedicated temporary directory instead
// of writing (and unlinking) a constant filename under whatever upload path
// the environment supplied; a pre-existing file there is never touched.
// mkdtemp creates the directory atomically with a random suffix, so this
// suite provably owns it — a pre-existing directory at a predictable name is
// never accepted, and recursively removing exactly this directory in afterAll
// cannot delete anyone else's files, even when the download test is filtered
// out. Async hoisted factory with dynamic node imports, because the hoisted
// callback runs before the static imports above are evaluated.
const env = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const priorUploadDir = process.env.UPLOAD_DIR;
  const uploadDir = await mkdtemp(join(tmpdir(), 'orcy-att-security-'));
  process.env.UPLOAD_DIR = uploadDir;
  return { uploadDir, priorUploadDir };
});

function mockReqRes(overrides: Record<string, any> = {}) {
  const request: any = {
    params: {},
    query: {},
    body: {},
    agent: undefined,
    user: undefined,
    headers: {},
    ...overrides,
  };
  const sent: any = { code: null, body: null };
  const reply: any = {
    code: vi.fn((c: number) => { sent.code = c; return reply; }),
    send: vi.fn((b: any) => { sent.body = b; return reply; }),
    header: vi.fn(() => reply),
    status: vi.fn((c: number) => { sent.code = c; return reply; }),
  };
  return { request, reply, sent };
}

async function callHandler(handler: any, request: any, reply: any, sent: any): Promise<void> {
  try {
    await handler(request, reply);
  } catch (err: unknown) {
    if (isAppError(err)) {
      sent.code = err.statusCode;
      sent.body = { error: err.message, code: err.code, details: err.details };
      return;
    }
    throw err;
  }
}

type RouteHandler = (req: any, reply: any) => Promise<void>;
interface CapturedRoute {
  method: string;
  path: string;
  handler: RouteHandler;
}

function captureRoutes(): CapturedRoute[] {
  const routes: CapturedRoute[] = [];
  const fakeFastify: any = {
    addHook: vi.fn(),
    register: vi.fn(),
    post: vi.fn((path: string, opts: any, handler: any) => {
      routes.push({ method: 'POST', path, handler: typeof opts === 'function' ? opts : handler });
    }),
    get: vi.fn((path: string, opts: any, handler: any) => {
      routes.push({ method: 'GET', path, handler: typeof opts === 'function' ? opts : handler });
    }),
    put: vi.fn((path: string, opts: any, handler: any) => {
      routes.push({ method: 'PUT', path, handler: typeof opts === 'function' ? opts : handler });
    }),
    delete: vi.fn((path: string, opts: any, handler: any) => {
      routes.push({ method: 'DELETE', path, handler: typeof opts === 'function' ? opts : handler });
    }),
  };
  attachmentRoutes(fakeFastify);
  return routes;
}

function findRoute(routes: CapturedRoute[], method: string, pathPattern: string): RouteHandler {
  const r = routes.find(route => route.method === method && route.path.includes(pathPattern));
  if (!r) throw new Error(`Route ${method} ${pathPattern} not found`);
  return r.handler;
}

describe('Attachment Security', () => {
  let habitatId: string;
  let columnId: string;
  let missionId: string;
  let taskId: string;
  let agent1Id: string;
  let agent2Id: string;
  /** Actual plain keys: the DB-first command revalidates the served
   * x-agent-api-key header under its transaction, so captured DELETE
   * fixtures must present a real key — a fabricated agent id alone is 401. */
  let agent1Key: string;
  let agent2Key: string;
  let routes: CapturedRoute[];

  beforeEach(async () => {
    await initTestDb();

    const habitat = habitatRepo.createHabitat({ name: 'Attachment Security Habitat' });
    habitatId = habitat.id;

    const col = columnRepo.createColumn({
      habitatId,
      name: 'Todo',
      order: 0,
    });
    columnId = col.id;

    const mission = missionRepo.createMission({
      habitatId,
      columnId,
      title: 'Test Mission',
      description: 'desc',
      priority: 'medium',
      labels: [],
      createdBy: 'test',
    });
    missionId = mission.id;

    const task = taskRepo.createTask({
      missionId,
      title: 'Test Task',
      description: 'desc',
      priority: 'medium',
      createdBy: 'test',
    });
    taskId = task.id;

    const a1 = agentRepo.createAgent({ name: 'agent-a', type: 'claude-code', domain: 'backend' });
    agent1Id = a1.agent.id;
    agent1Key = a1.plainApiKey;

    const a2 = agentRepo.createAgent({ name: 'agent-b', type: 'opencode', domain: 'frontend' });
    agent2Id = a2.agent.id;
    agent2Key = a2.plainApiKey;

    routes = captureRoutes();
  });

  afterEach(() => { closeDb(); });

  afterAll(() => {
    try {
      rmSync(env.uploadDir, { recursive: true, force: true });
    } finally {
      if (env.priorUploadDir === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = env.priorUploadDir;
    }
  });

  describe('authorizeAttachmentAccess — unit', () => {
    it('allows human admin to read any attachment', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'human',
        id: 'human-1',
        role: 'admin',
      }, 'read');

      expect(result.allowed).toBe(true);
    });

    it('allows assigned agent to read attachment on assigned task', () => {
      updateTaskFixtureForTests(taskId, { assignedAgentId: agent2Id });

      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'agent',
        id: agent2Id,
      }, 'read');

      expect(result.allowed).toBe(true);
    });

    it('denies non-assigned agent from reading attachment', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'agent',
        id: agent2Id,
      }, 'read');

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('not assigned');
    });

    it('denies read when no principal provided', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, undefined, 'read');

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('Authentication required');
    });

    it('allows uploader to delete', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'agent',
        id: agent1Id,
      }, 'delete');

      expect(result.allowed).toBe(true);
    });

    it('allows assigned agent to delete', () => {
      updateTaskFixtureForTests(taskId, { assignedAgentId: agent1Id });

      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent2Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'agent',
        id: agent1Id,
      }, 'delete');

      expect(result.allowed).toBe(true);
    });

    it('allows human admin to delete', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'human',
        id: 'human-1',
        role: 'admin',
      }, 'delete');

      expect(result.allowed).toBe(true);
    });

    it('allows human editor to delete', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'human',
        id: 'human-1',
        role: 'editor',
      }, 'delete');

      expect(result.allowed).toBe(true);
    });

    it('denies human viewer from deleting', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'human',
        id: 'human-1',
        role: 'viewer',
      }, 'delete');

      expect(result.allowed).toBe(false);
    });

    it('denies unrelated agent from deleting', () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const result = authorizeAttachmentAccess(attachment, {
        type: 'agent',
        id: agent2Id,
      }, 'delete');

      expect(result.allowed).toBe(false);
    });
  });

  describe('Cross-agent access denial — integration', () => {
    it('agent cannot delete another uploader\'s unrelated attachment', async () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const handler = findRoute(routes, 'DELETE', '/attachments/:id');
      const { request, reply, sent } = mockReqRes({
        params: { id: attachment.id },
        agent: { id: agent2Id, name: 'agent-b', domain: 'backend' },
        headers: { 'x-agent-api-key': agent2Key },
      });

      await callHandler(handler, request, reply, sent);
      expect(sent.code).toBe(403);
      expect(attachmentRepo.getAttachmentById(attachment.id)).not.toBeNull();
    });

    it('authorized uploader can delete their own attachment', async () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const handler = findRoute(routes, 'DELETE', '/attachments/:id');

      const { request, reply, sent } = mockReqRes({
        params: { id: attachment.id },
        agent: { id: agent1Id, name: 'agent-a' },
        headers: { 'x-agent-api-key': agent1Key },
      });

      await handler(request, reply);

      expect(sent.code).toBe(204);
      expect(attachmentRepo.getAttachmentById(attachment.id)).toBeNull();
    });

    it('human admin can delete any attachment', async () => {
      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const handler = findRoute(routes, 'DELETE', '/attachments/:id');

      const { request, reply, sent } = mockReqRes({
        params: { id: attachment.id },
        user: { id: 'admin-1', username: 'admin', role: 'admin', type: 'human' },
      });

      await handler(request, reply);

      expect(sent.code).toBe(204);
    });

    it('assigned agent can delete attachment on their task', async () => {
      updateTaskFixtureForTests(taskId, { assignedAgentId: agent1Id });

      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'test.txt',
        originalName: 'test.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent2Id,
      });

      const handler = findRoute(routes, 'DELETE', '/attachments/:id');

      const { request, reply, sent } = mockReqRes({
        params: { id: attachment.id },
        agent: { id: agent1Id, name: 'agent-a' },
        headers: { 'x-agent-api-key': agent1Key },
      });

      await handler(request, reply);

      expect(sent.code).toBe(204);
    });
  });

  describe('Download filename encoding — integration', () => {
    it('download uses safe Content-Disposition header', async () => {
      updateTaskFixtureForTests(taskId, { assignedAgentId: agent1Id });

      const attachment = attachmentRepo.createAttachment({
        taskId,
        filename: 'safe-name.txt',
        originalName: 'my "report"; 1.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        uploadedBy: agent1Id,
      });

      const uploadDir = env.uploadDir;
      writeFileSync(join(uploadDir, 'safe-name.txt'), 'test content');

      let capturedStream: NodeJS.ReadableStream | null = null;
      try {
        const handler = findRoute(routes, 'GET', '/attachments/:id/download');

        const headers: Record<string, string> = {};
        const { request, reply, sent } = mockReqRes({
          params: { id: attachment.id },
          agent: { id: agent1Id, name: 'agent-a' },
        });

        reply.header = vi.fn((key: string, value: string) => {
          headers[key] = value;
          return reply;
        });

        reply.send = vi.fn((data: any) => {
          if (data && typeof data === 'object' && typeof data.pipe === 'function') {
            capturedStream = data;
          }
          return reply;
        });

        await handler(request, reply);

        expect(sent.code).toBeNull();
        const cd = headers['Content-Disposition'];
        expect(cd).toBeDefined();
        expect(cd).toContain("filename*=UTF-8''");
        expect(cd).toContain('filename="');
        expect(cd).not.toContain('"report"');
      } finally {
        if (capturedStream && typeof (capturedStream as NodeJS.ReadableStream & { destroy: () => void }).destroy === 'function') {
          await new Promise<void>((resolve) => {
            capturedStream!.once('close', resolve);
            capturedStream!.once('error', resolve);
            (capturedStream as NodeJS.ReadableStream & { destroy: () => void }).destroy();
          });
        }
        try { unlinkSync(join(uploadDir, 'safe-name.txt')); } catch {}
      }
    });
  });
});
