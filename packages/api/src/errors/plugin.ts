import type { FastifyError, FastifyInstance } from "fastify";
import { isAppError, ErrorCodes } from "../errors.js";
import { isSqliteError, mapSqliteErrorToHttp } from "./sqlite.js";
import { RepositoryError } from "./repository.js";
import { TemplateValidationError } from "../repositories/template.js";

/**
 * Registers Fastify error and 404 handlers that convert exceptions and validation
 * failures into structured JSON error responses.
 */
export async function registerErrorHandler(fastify: FastifyInstance): Promise<void> {
  fastify.setErrorHandler((error: FastifyError, request, reply) => {
    const requestId = request.id as string;

    // Workflow template validation errors — map to 400 with the validation message.
    if (error instanceof TemplateValidationError) {
      fastify.log.warn(
        {
          requestId,
          err: error,
          code: ErrorCodes.VALIDATION_ERROR,
          path: request.url,
          method: request.method,
        },
        "Template validation error",
      );
      reply.status(400).send({
        error: error.message,
        code: ErrorCodes.VALIDATION_ERROR,
      });
      return;
    }

    // Application errors (AppError subclass) — log as warning and return structured response
    if (isAppError(error)) {
      const logContext: Record<string, unknown> = {
        requestId,
        err: error,
        code: error.code,
        path: request.url,
        method: request.method,
      };

      if (error instanceof RepositoryError && error.cause) {
        logContext.cause = error.cause;
        logContext.entity = error.entity;
        logContext.operation = error.operation;
        logContext.entityId = error.entityId;
      }

      fastify.log.warn(logContext, "Handled application error");

      // Retryable-contention hint: a 503 carrying retryAfterMs gets the
      // matching Retry-After header (same contract the triage lifecycle busy
      // outcomes emit at the route seam). Gated on the status — a non-503
      // error carrying the field is not retryable under the contract and
      // must not advertise a retry hint.
      if (error.statusCode === 503 && error.retryAfterMs !== undefined) {
        reply.header(
          "Retry-After",
          String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))),
        );
      }
      reply.status(error.statusCode).send({
        error: error.message,
        code: error.code,
        details: error.details,
      });
      return;
    }

    // Precondition failure from the file-serving layer (a failed If-Match or
    // If-Unmodified-Since on a UI asset): the client's condition was not met,
    // not a server fault. Deliberately 412-only — other framework-origin 4xx
    // errors keep reaching the unhandled branch below.
    if (error.statusCode === 412) {
      fastify.log.warn(
        {
          requestId,
          code: ErrorCodes.PRECONDITION_FAILED,
          path: request.url,
          method: request.method,
        },
        "Precondition failed",
      );

      reply.status(412).send({
        error: "Precondition Failed",
        code: ErrorCodes.PRECONDITION_FAILED,
      });
      return;
    }

    // Unsatisfiable byte range from the file-serving layer (a `Range` that
    // starts beyond a UI asset's size or ends before it starts): the client's
    // range, not a server fault. 416-only, like the 412 branch above. The
    // answer must carry the file's size as `Content-Range: bytes */<size>`,
    // which only the file-serving layer knows and nothing forwards for us.
    if (error.statusCode === 416) {
      fastify.log.warn(
        {
          requestId,
          code: ErrorCodes.RANGE_NOT_SATISFIABLE,
          path: request.url,
          method: request.method,
        },
        "Range not satisfiable",
      );

      // Copied as written, never built here. A 416 that lacks it still gets
      // the JSON envelope, and so does one whose value is not a legal header
      // value (anything but tab, printable ASCII and U+0080 to U+00FF): the
      // copy would throw and lose the envelope.
      const contentRange = (error as { headers?: Record<string, unknown> }).headers?.["Content-Range"];
      if (typeof contentRange === "string" && !/[^\t\x20-\x7e\x80-\xff]/.test(contentRange)) {
        reply.header("Content-Range", contentRange);
      }
      reply.status(416).send({
        error: "Range Not Satisfiable",
        code: ErrorCodes.RANGE_NOT_SATISFIABLE,
      });
      return;
    }

    // Raw SQLite errors from better-sqlite3 — map to appropriate HTTP status
    if (isSqliteError(error)) {
      const mapped = mapSqliteErrorToHttp(error);
      fastify.log.warn(
        {
          requestId,
          err: error,
          code: mapped.code,
          sqliteCode: error.code,
          path: request.url,
          method: request.method,
        },
        "Mapped database error",
      );

      reply.status(mapped.statusCode).send({
        error: mapped.message,
        code: mapped.code,
        details: { sqliteCode: error.code },
      });
      return;
    }

    // Fastify schema validation errors
    if (error.validation) {
      fastify.log.warn(
        {
          requestId,
          err: error,
          code: ErrorCodes.VALIDATION_ERROR,
          path: request.url,
          method: request.method,
        },
        "Validation error",
      );

      reply.status(400).send({
        error: "Validation failed",
        code: ErrorCodes.VALIDATION_ERROR,
        details: error.validation,
      });
      return;
    }

    // Rate limit responses (HTTP 429 from rate-limit middleware)
    if (error.statusCode === 429) {
      fastify.log.warn(
        {
          requestId,
          code: ErrorCodes.RATE_LIMITED,
          path: request.url,
          method: request.method,
        },
        "Rate limit exceeded",
      );

      reply.status(429).send({
        error: "Too many requests",
        code: ErrorCodes.RATE_LIMITED,
      });
      return;
    }

    // Unhandled errors — log as error and return generic 500
    fastify.log.error(
      {
        requestId,
        err: error,
        code: ErrorCodes.INTERNAL_ERROR,
        path: request.url,
        method: request.method,
      },
      "Unhandled error",
    );

    reply.status(500).send({
      error: "Internal server error",
      code: ErrorCodes.INTERNAL_ERROR,
    });
  });

  // 404 for unmatched routes — log as info and return NOT_FOUND
  fastify.setNotFoundHandler((request, reply) => {
    fastify.log.info(
      {
        requestId: request.id as string,
        path: request.url,
        method: request.method,
      },
      "Route not found",
    );

    reply.status(404).send({
      error: "Not found",
      code: ErrorCodes.NOT_FOUND,
    });
  });
}
