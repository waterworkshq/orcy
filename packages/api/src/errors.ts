/**
 * Base application error with HTTP status, error code, and optional details.
 */
export class AppError extends Error {
  /**
   * Retry hint (ms) for retryable statuses (503 busy). When set, the error
   * handler emits a `Retry-After` header so clients can honor backoff —
   * see `bootstrapReleaseWithEpoch` contention handling.
   */
  public retryAfterMs?: number;

  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

/**
 * Named error codes used throughout the application.
 */
export const ErrorCodes = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  RATE_LIMITED: "RATE_LIMITED",
  TOKEN_EXPIRED: "TOKEN_EXPIRED",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  INVALID_TOKEN: "INVALID_TOKEN",
  CAPABILITY_MISMATCH: "CAPABILITY_MISMATCH",
  DOMAIN_MISMATCH: "DOMAIN_MISMATCH",
  INSUFFICIENT_PERMISSIONS: "INSUFFICIENT_PERMISSIONS",
  HABITAT_ACCESS_DENIED: "BOARD_ACCESS_DENIED",
  INVALID_API_KEY: "INVALID_API_KEY",
  REGISTRATION_TOKEN_INVALID: "REGISTRATION_TOKEN_INVALID",
  SETUP_ALREADY_COMPLETED: "SETUP_ALREADY_COMPLETED",
  QUALITY_GATES_NOT_MET: "QUALITY_GATES_NOT_MET",
  TASK_BLOCKED: "TASK_BLOCKED",
  UNSAFE_URL: "UNSAFE_URL",
  BLOCKED_HEADERS: "BLOCKED_HEADERS",
  PRECONDITION_FAILED: "PRECONDITION_FAILED",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  RANGE_NOT_SATISFIABLE: "RANGE_NOT_SATISFIABLE",
  VERSION_CONFLICT: "VERSION_CONFLICT",
  SCHEDULE_IN_USE_BY_CADENCE: "SCHEDULE_IN_USE_BY_CADENCE",
  REPOSITORY_ERROR: "REPOSITORY_ERROR",
  CHECKLIST_ATTACHMENT_FAILED: "CHECKLIST_ATTACHMENT_FAILED",
} as const;

/**
 * Type guard to narrow an unknown error to an AppError.
 */
export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function badRequest(message: string, details?: unknown): AppError {
  return new AppError(400, ErrorCodes.VALIDATION_ERROR, message, details);
}

export function unauthorized(message: string, code?: string, details?: unknown): AppError {
  return new AppError(401, code ?? ErrorCodes.UNAUTHORIZED, message, details);
}

export function forbidden(message: string, code?: string, details?: unknown): AppError {
  return new AppError(403, code ?? ErrorCodes.FORBIDDEN, message, details);
}

export function notFound(message: string, details?: unknown): AppError {
  return new AppError(404, ErrorCodes.NOT_FOUND, message, details);
}

export function conflict(message: string, details?: unknown): AppError {
  return new AppError(409, ErrorCodes.CONFLICT, message, details);
}

/**
 * Conflict (409) with a specific error code. {@link conflict} hardcodes the
 * code to `"CONFLICT"` and accepts only `details`, so callers that want a
 * granular diagnostic code reachable by clients create an `AppError` here
 * instead. Used by the local and remote triage lifecycle outcome mappers so
 * both surfaces emit byte-identical typed codes. Optional `details` carries
 * structured diagnostics for typed policy refusals (e.g. the manual-retry
 * transition-budget refusal's category/count/ceiling).
 */
export function conflictWithCode(code: string, message: string, details?: unknown): AppError {
  return new AppError(409, code, message, details);
}

/** 400 with a specific error code (badRequest() hardcodes VALIDATION_ERROR). */
export function badRequestWithCode(code: string, message: string): AppError {
  return new AppError(400, code, message);
}

export function rateLimited(message = "Too many requests"): AppError {
  return new AppError(429, ErrorCodes.RATE_LIMITED, message);
}

export function payloadTooLarge(message: string): AppError {
  return new AppError(413, ErrorCodes.PAYLOAD_TOO_LARGE, message);
}

export function internalError(message: string, details?: unknown): AppError {
  return new AppError(500, ErrorCodes.INTERNAL_ERROR, message, details);
}

export function serviceUnavailable(message: string, details?: unknown): AppError {
  return new AppError(503, ErrorCodes.SERVICE_UNAVAILABLE, message, details);
}

export function unprocessableEntity(message: string, code: string, details?: unknown): AppError {
  return new AppError(422, code, message, details);
}

/**
 * Veto result returned by a pre-phase lifecycle interceptor that blocked a
 * task transition. Carried by {@link InterceptorVetoError} up to the route
 * layer, where it surfaces as a 403 with blocker details (ADR-0014).
 */
export interface InterceptorVeto {
  allow: false;
  reason: string;
  details?: string | Record<string, unknown>;
}

/**
 * Thrown by a transition function when a pre-phase lifecycle interceptor
 * vetoed the action before any DB write occurred. Route handlers catch this
 * and return 403 with the blocker reason. Per ADR-0014: no DB row is written,
 * no SSE event fires, no post-hook executes.
 */
export class InterceptorVetoError extends Error {
  constructor(public readonly veto: InterceptorVeto) {
    super(`Transition blocked by interceptor: ${veto.reason}`);
    this.name = "InterceptorVetoError";
  }
}

/**
 * Typed 409 blocker codes for agent deletion (REC-06 atomic teardown). The
 * installer's uninstall path keys on these exact codes to stop credential
 * purging — see `packages/installer/src/lifecycle.ts`.
 */
export type AgentDeletionBlockedCode =
  | "deletion_blocked_review_in_flight"
  | "deletion_blocked_budget";

/**
 * Typed refusal thrown INSIDE the atomic agent-deletion transaction. The
 * deletion was refused and NOTHING was mutated (the outer tx rolls back);
 * the error carries the truthful post-state plus a structured
 * `details.blockedTasks` list (ids/titles/statuses — never credentials).
 */
export class AgentDeletionBlockedError extends AppError {
  constructor(code: AgentDeletionBlockedCode, message: string, details?: unknown) {
    super(409, code, message, details);
    this.name = "AgentDeletionBlockedError";
  }
}

/**
 * Typed domain error thrown by the agent-teardown PRE-DELETE assertion
 * (`agentRepo.deleteAgentWithClient`) when task references to the agent
 * remain inside the caller's writer transaction — the composition's own
 * invariant guard, distinct from (and ahead of) the raw FK violation. The
 * caller's outer transaction rolls back with it: nothing is deleted.
 */
export class AgentTeardownReferencesRemainError extends AppError {
  constructor(details?: unknown) {
    super(
      409,
      "AGENT_TEARDOWN_REFERENCES_REMAIN",
      "Agent deletion aborted: task references remain after the teardown composition; nothing was deleted.",
      details,
    );
    this.name = "AgentTeardownReferencesRemainError";
  }
}

/**
 * Fixed message for the epoch-mutation 409 (one code, one shape, all four
 * agent lifecycle routes): names the field and its source exactly — the claim
 * response's `task.executionToken`.
 */
export const EPOCH_MISMATCH_MESSAGE =
  "task was claimed in a different execution epoch; present `executionToken` from your claim response (`task.executionToken`)";

/**
 * Typed refusal thrown INSIDE the authoritative write/transaction when the
 * agent-presented execution token does not match the stored claim epoch
 * (stored non-NULL ∧ missing/mismatch). Carries the 409 wire contract
 * directly — the shared error handler serializes it as
 * `{ error, code: "EPOCH_MISMATCH" }` via {@link conflictWithCode}.
 *
 * The guard is the legacy-allowing disjunction: a stored-NULL row NEVER
 * throws this (sole legacy boundary); only a tokened row with a wrong or
 * absent client token does. System-actor call sites never route through the
 * guarded predicate (they pass no expected token — structural bypass, never
 * a wire-controllable flag).
 */
export class ExecutionEpochMismatchError extends AppError {
  constructor() {
    super(409, "EPOCH_MISMATCH", EPOCH_MISMATCH_MESSAGE);
    this.name = "ExecutionEpochMismatchError";
  }
}
