import { applyDeclaredAuthPolicies } from "../authPolicy.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import * as daemonRepo from "../repositories/daemon.js";
import { adminOnly } from "../middleware/rbac.js";
import {
  daemonRegisterSchema,
  daemonHeartbeatSchema,
  daemonClaimNextSchema,
  daemonSessionUpdateSchema,
} from "../models/schemas.js";
import type {
  DaemonRegisterInput,
  DaemonHeartbeatInput,
  DaemonClaimNextInput,
  DaemonSessionUpdateInput,
} from "../models/schemas.js";
import { badRequest, notFound, forbidden, conflict } from "../errors.js";
import * as daemonEngine from "../services/daemonEngine.js";
import { daemonStopIntentRef } from "../services/daemonOwnerWitness.js";
import { recoverDaemonStop } from "../services/daemonVerifiedRecovery.js";
import { driveDaemonSessionOutcome, TERMINAL_SESSION_STATUSES } from "../services/daemonSessionRecovery.js";

export async function daemonRoutes(fastify: FastifyInstance): Promise<void> {
  // Heterogeneous module: routes declare policy individually; this applier
  // installs their guards (a no-op on seam-constructed instances, where the
  // root installer has already done so).
  applyDeclaredAuthPolicies(fastify);

  fastify.post<{ Body: DaemonRegisterInput }>(
    "/daemon/register",
    { config: { authPolicy: "registration" } },
    async (request: FastifyRequest<{ Body: DaemonRegisterInput }>, reply: FastifyReply) => {
      const parsed = daemonRegisterSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const result = daemonEngine.registerHttpDaemon(parsed.data);

      reply.code(201);
      return result;
    },
  );

  fastify.get(
    "/daemon/sessions",
    { config: { authPolicy: "daemon" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const daemonId = request.daemon!.id;
      const sessions = daemonRepo.getActiveSessionsByDaemonId(daemonId);
      return { sessions, maxConcurrent: request.daemon!.maxConcurrent };
    },
  );

  fastify.post<{ Body: DaemonHeartbeatInput }>(
    "/daemon/heartbeat",
    { config: { authPolicy: "daemon" } },
    async (request: FastifyRequest<{ Body: DaemonHeartbeatInput }>, _reply: FastifyReply) => {
      const parsed = daemonHeartbeatSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const daemonId = request.daemon!.id;
      daemonRepo.updateDaemonHeartbeat(daemonId);

      if (parsed.data.agentStatuses) {
        for (const { agentId, status } of parsed.data.agentStatuses) {
          const da = daemonRepo.getDaemonAgentByAgentId(agentId);
          if (da && da.daemonId === daemonId) {
            daemonRepo.updateDaemonAgentStatus(da.id, status);
          }
        }
      }

      if (parsed.data.sessionProgresses) {
        for (const { sessionId, lastProgress } of parsed.data.sessionProgresses) {
          const session = daemonRepo.getSessionById(sessionId);
          if (session && session.daemonId === daemonId) {
            const updates: Record<string, unknown> = {};
            if (lastProgress) updates.lastProgress = lastProgress;
            if (Object.keys(updates).length > 0) {
              daemonRepo.updateSessionProgress(sessionId, updates);
            }
          }
        }
      }

      return { nextCheckInSeconds: 30 };
    },
  );

  fastify.post<{ Body: DaemonClaimNextInput }>(
    "/daemon/tasks/claim-next",
    { config: { authPolicy: "daemon" } },
    async (request: FastifyRequest<{ Body: DaemonClaimNextInput }>, _reply: FastifyReply) => {
      const parsed = daemonClaimNextSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const daemonId = request.daemon!.id;
      const { agentId, habitatId } = parsed.data;

      const result = daemonEngine.claimNextDaemonTask({
        daemonId,
        agentId,
        habitatId,
        maxConcurrent: request.daemon!.maxConcurrent,
      });

      if (!result.claimed) {
        return _reply.code(204).send();
      }

      return result;
    },
  );

  fastify.patch<{ Params: { id: string }; Body: DaemonSessionUpdateInput }>(
    "/daemon/sessions/:id",
    { config: { authPolicy: "daemon" } },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: DaemonSessionUpdateInput }>,
      reply: FastifyReply,
    ) => {
      const parsed = daemonSessionUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const daemonId = request.daemon!.id;
      const session = daemonRepo.getSessionById(request.params.id);

      if (!session) {
        throw notFound("Session not found");
      }

      if (session.daemonId !== daemonId) {
        throw forbidden("Session does not belong to this daemon");
      }

      const updates = parsed.data;
      // First-accepted rule: a status write that meets a terminal row leaves the
      // accepted record as it is. The monotonic fence already ignores the status;
      // the progress such a write carries is skipped too. The drive still runs:
      // a lost acknowledgement may have cut off the accepted write's task-side effects.
      const keptTerminal = updates.status !== undefined && TERMINAL_SESSION_STATUSES.has(session.status);
      let updated = session;
      if (updates.status) {
        updated =
          daemonRepo.updateSessionStatus(session.id, updates.status, updates.lastProgress) ??
          updated;
        // Convergence seam (daemon-worker contract): post-terminal-write the
        // recovery drive runs synchronously — the standalone transport's
        // awaited PATCH therefore covers its task-side effects (fail/release
        // bundles + receipts) before the daemon process exits its stop path.
        // Fixed-code catch only; a failure is swept and retried.
        try {
          driveDaemonSessionOutcome(session.id);
        } catch {
          reply.log.error(
            { sessionId: session.id, errorCode: "daemon_recovery_db_write_failed" },
            "Daemon session drive failed after terminal PATCH; sweep retries",
          );
        }
      }

      if (
        !keptTerminal &&
        (updates.lastProgress ||
          updates.pid !== undefined ||
          updates.workdir ||
          updates.cliSessionId)
      ) {
        updated = daemonRepo.updateSessionProgress(session.id, updates) ?? updated;
      }

      return { session: updated };
    },
  );
}

export async function daemonAdminRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  const adminPreHandlers = [adminOnly];

  fastify.get("/daemons", { config: { authPolicy: "human" }, preHandler: adminPreHandlers }, async () => {
    const daemons = daemonRepo.listDaemons();
    return {
      daemons: daemons.map((d) => {
        const agents = daemonRepo.getDaemonAgentsByDaemonId(d.id);
        const sessions = daemonRepo.getActiveSessionsByDaemonId(d.id);
        const isOnline =
          (daemonEngine.isRunning(d.id) && !daemonEngine.isStopping(d.id)) ||
          (d.status !== "offline" &&
            d.lastHeartbeatAt &&
            Date.now() - new Date(d.lastHeartbeatAt).getTime() < 60000);
        return {
          id: d.id,
          name: d.name,
          hostname: d.hostname,
          status: d.stopIntent != null ? "unknown" : isOnline ? "online" : "offline",
          stopIntentRef: daemonStopIntentRef(d.stopIntent),
          agentCount: agents.length,
          activeSessionCount: sessions.length,
          lastHeartbeat: d.lastHeartbeatAt,
          createdAt: d.createdAt,
          maxConcurrent: d.maxConcurrent,
        };
      }),
    };
  });

  fastify.get<{ Params: { id: string } }>(
    "/daemons/:id",
    { config: { authPolicy: "human" }, preHandler: adminPreHandlers },
    async (request: FastifyRequest<{ Params: { id: string } }>, _reply: FastifyReply) => {
      const daemon = daemonRepo.getDaemonById(request.params.id);
      if (!daemon) {
        throw notFound("Daemon not found");
      }

      const agents = daemonRepo.getDaemonAgentsByDaemonId(daemon.id);
      const sessions = daemonRepo.getActiveSessionsByDaemonId(daemon.id);
      const isOnline =
        (daemonEngine.isRunning(daemon.id) && !daemonEngine.isStopping(daemon.id)) ||
        (daemon.status !== "offline" &&
          daemon.lastHeartbeatAt &&
          Date.now() - new Date(daemon.lastHeartbeatAt).getTime() < 60000);

      return {
        daemon: {
          id: daemon.id,
          name: daemon.name,
          hostname: daemon.hostname,
          status: daemon.stopIntent != null ? "unknown" : isOnline ? "online" : "offline",
          stopIntentRef: daemonStopIntentRef(daemon.stopIntent),
          maxConcurrent: daemon.maxConcurrent,
          lastHeartbeat: daemon.lastHeartbeatAt,
          createdAt: daemon.createdAt,
          updatedAt: daemon.updatedAt,
        },
        agents: agents.map((a) => ({
          id: a.agentId,
          cliType: a.cliType,
          cliVersion: a.cliVersion,
          cliPath: a.cliPath,
          status: a.status,
        })),
        activeSessions: sessions.map((s) => ({
          id: s.id,
          taskId: s.taskId,
          agentId: s.agentId,
          habitatId: s.habitatId,
          status: s.status,
          startedAt: s.startedAt,
          workdir: s.workdir,
          lastProgress: s.lastProgress,
        })),
      };
    },
  );

  fastify.post<{
    Body: { name: string; habitatIds: string[]; maxConcurrent?: number; cliPreferences?: string[] };
  }>(
    "/daemons/register",
    { config: { authPolicy: "human" }, preHandler: adminPreHandlers },
    async (
      request: FastifyRequest<{
        Body: {
          name: string;
          habitatIds: string[];
          maxConcurrent?: number;
          cliPreferences?: string[];
        };
      }>,
      reply: FastifyReply,
    ) => {
      const { name, habitatIds, maxConcurrent, cliPreferences } = request.body;

      if (!name || !habitatIds || habitatIds.length === 0) {
        throw badRequest("name and habitatIds are required");
      }

      const result = daemonEngine.register(name, habitatIds, maxConcurrent, cliPreferences);
      reply.code(201);
      return result;
    },
  );

  fastify.post<{ Params: { id: string }; Body?: { dataDir?: string } }>(
    "/daemons/:id/start",
    { config: { authPolicy: "human" }, preHandler: adminPreHandlers },
    async (request: FastifyRequest<{ Params: { id: string }; Body?: { dataDir?: string } }>) => {
      const daemon = daemonRepo.getDaemonById(request.params.id);
      if (!daemon) {
        throw notFound("Daemon not found");
      }

      if (daemonEngine.isStopping(daemon.id)) {
        throw conflict("Daemon is stopping; try again after shutdown completes");
      }
      if (daemonEngine.isRunning(daemon.id)) {
        return { status: "already_running" };
      }

      const dataDir = request.body?.dataDir;
      daemonEngine.start(daemon.id, dataDir);
      return { status: "started" };
    },
  );

  fastify.post<{ Params: { id: string }; Body: { expectedIntent?: unknown } }>(
    "/daemons/:id/recover",
    { config: { authPolicy: "human" }, preHandler: adminPreHandlers },
    async (request: FastifyRequest<{ Params: { id: string }; Body: { expectedIntent?: unknown } }>) => {
      const expectedIntent = request.body?.expectedIntent;
      if (typeof expectedIntent !== "string" || expectedIntent.length > 128 || expectedIntent.length === 0) {
        throw badRequest("expectedIntent is required");
      }
      recoverDaemonStop(request.params.id, expectedIntent);
      return { status: "offline" };
    },
  );

  fastify.post<{ Params: { id: string } }>(
    "/daemons/:id/stop",
    { config: { authPolicy: "human" }, preHandler: adminPreHandlers },
    async (request: FastifyRequest<{ Params: { id: string } }>) => {
      const daemon = daemonRepo.getDaemonById(request.params.id);
      if (!daemon) {
        throw notFound("Daemon not found");
      }

      await daemonEngine.stop(daemon.id);
      return { status: "stopped" };
    },
  );

  fastify.get("/daemons/detect-clis", { config: { authPolicy: "human" }, preHandler: adminPreHandlers }, async () => {
    const detected = daemonEngine.detectClisOnHost();
    return { clis: detected };
  });
}
