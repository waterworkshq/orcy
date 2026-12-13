import { applyDeclaredAuthPolicies } from "../authPolicy.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { getDb } from "../db/index.js";
import { humanSessionVersions, users } from "../db/schema/index.js";
import { and, eq, sql } from "drizzle-orm";
import { issueHumanToken } from "../middleware/jwt-verification.js";
import { badRequest, unauthorized } from "../errors.js";
import {
  getSetupStatus,
  registerInitialAdmin,
  getCurrentUserProfile,
} from "../services/authService.js";

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

const registerSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(4).max(128),
  displayName: z.string().max(128).optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(4).max(128),
});

const updateProfileSchema = z.object({
  displayName: z.string().max(128).optional(),
});

// Read or compare the version alongside the password hash in one statement.
const sessionVersion = sql<number>`coalesce((
  select ${humanSessionVersions.version} from ${humanSessionVersions}
  where ${humanSessionVersions.userId} = ${users.id}
), 0)`;

export async function authRoutes(fastify: FastifyInstance): Promise<void> {
  // Heterogeneous module: routes declare policy individually; this applier
  // installs their guards (a no-op on seam-constructed instances, where the
  // root installer has already done so).
  applyDeclaredAuthPolicies(fastify);

  fastify.post<{ Body: z.infer<typeof loginSchema> }>(
    "/auth/login",
    { config: { authPolicy: "anonymous" } },
    async (
      request: FastifyRequest<{ Body: z.infer<typeof loginSchema> }>,
      _reply: FastifyReply,
    ) => {
      const parsed = loginSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Invalid request");
      }

      const { username, password } = parsed.data;
      const db = getDb();

      const row = db
        .select({
          id: users.id,
          username: users.username,
          passwordHash: users.passwordHash,
          sessionVersion,
          role: users.role,
        })
        .from(users)
        .where(eq(users.username, username))
        .get();

      if (!row) {
        throw unauthorized("Invalid credentials", "INVALID_CREDENTIALS");
      }

      const valid = await bcrypt.compare(password, row.passwordHash);
      if (!valid) {
        throw unauthorized("Invalid credentials", "INVALID_CREDENTIALS");
      }

      // A password may have changed while bcrypt was yielding. Record sign-in
      // only for the credentials we checked and issue that version of the token.
      const signedIn = db.update(users)
        .set({ lastLoginAt: new Date().toISOString() })
        .where(and(
          eq(users.id, row.id),
          eq(users.passwordHash, row.passwordHash),
          eq(sessionVersion, row.sessionVersion),
        ))
        .returning({ id: users.id })
        .get();
      if (!signedIn) {
        throw unauthorized("Invalid credentials", "INVALID_CREDENTIALS");
      }

      const token = issueHumanToken(row, "24h");
      return { token, user: { id: row.id, username: row.username, role: row.role } };
    },
  );

  fastify.get(
    "/auth/stream-token",
    { config: { authPolicy: "human" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      // Carry the admitted version forward even if rotation raced this request.
      return { token: issueHumanToken(request.user!, "30s") };
    },
  );

  fastify.get("/auth/setup-status", { config: { authPolicy: "anonymous" } }, async () => {
    return getSetupStatus();
  });

  fastify.post(
    "/auth/register",
    { config: { authPolicy: "anonymous" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const parsed = registerSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Invalid request");
      }

      const result = registerInitialAdmin(parsed.data);

      return result;
    },
  );

  fastify.get("/auth/me", { config: { authPolicy: "human" } }, async (request: FastifyRequest) => {
    const user = request.user!;
    return getCurrentUserProfile(user);
  });

  fastify.post("/auth/logout", { config: { authPolicy: "human" } }, async () => {
    return { success: true };
  });

  fastify.post(
    "/auth/change-password",
    { config: { authPolicy: "human" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const parsed = changePasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Invalid request");
      }

      const user = request.user!;
      const { currentPassword, newPassword } = parsed.data;
      const db = getDb();

      const row = db
        .select({ passwordHash: users.passwordHash })
        .from(users)
        .where(and(eq(users.id, user.id), eq(sessionVersion, user.sessionVersion)))
        .get();
      if (!row) {
        throw unauthorized("Session expired. Sign in again.", "TOKEN_EXPIRED");
      }

      const valid = await bcrypt.compare(currentPassword, row.passwordHash);
      if (!valid) {
        throw unauthorized("Current password is incorrect", "INVALID_CREDENTIALS");
      }

      const newHash = await bcrypt.hash(newPassword, 10);
      const changed = db.update(users)
        .set({ passwordHash: newHash, updatedAt: new Date().toISOString() })
        .where(and(
          eq(users.id, user.id),
          eq(sessionVersion, user.sessionVersion),
          eq(users.passwordHash, row.passwordHash),
        ))
        .returning({ id: users.id })
        .get();
      if (!changed) {
        throw unauthorized("Session expired. Sign in again.", "TOKEN_EXPIRED");
      }

      return { success: true };
    },
  );

  fastify.patch(
    "/auth/me",
    { config: { authPolicy: "human" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const parsed = updateProfileSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Invalid request");
      }

      const user = request.user!;
      const { displayName } = parsed.data;
      const db = getDb();

      const updateData =
        displayName !== undefined
          ? { displayName, updatedAt: new Date().toISOString() }
          : { updatedAt: new Date().toISOString() };
      db.update(users).set(updateData).where(eq(users.id, user.id)).run();

      const row = db
        .select({
          id: users.id,
          username: users.username,
          role: users.role,
          displayName: users.displayName,
        })
        .from(users)
        .where(eq(users.id, user.id))
        .get();

      return {
        user: {
          id: row!.id,
          username: row!.username,
          role: row!.role,
          displayName: row!.displayName,
        },
      };
    },
  );
}
