/**
 * In-memory destination for a Fastify logger, for proofs that read what the
 * server wrote to its log. pino hands a line to the stream synchronously
 * before the error handler sends its reply, so `text()` is complete once a
 * request has answered. Level `warn`: request lines stay out, the error
 * handler's lines come in. Empty `lines` before a request when one app
 * outlives several tests.
 */
import type { FastifyLoggerOptions } from "fastify";

export function captureServerLog(): {
  logger: FastifyLoggerOptions;
  lines: string[];
  text(): string;
} {
  const lines: string[] = [];
  return {
    logger: { level: "warn", stream: { write(line: string) { lines.push(line); } } },
    lines,
    text: () => lines.join("\n"),
  };
}
