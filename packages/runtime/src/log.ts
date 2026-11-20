import { DrizzleQueryError } from "drizzle-orm";
import pino from "pino";

// Drizzle writes bound query parameters into its error message (and so the stack), which pino
// folds into `message` and `stack` along with every cause.
// shortcut: pino copies the raw message into `msg` when a call passes none, so always pass one.
function serializeError(error: Error) {
  const serialized = pino.stdSerializers.err(error);
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (!(cause instanceof DrizzleQueryError)) continue;
    const safe = `Failed query: ${cause.query}`;
    serialized.message = serialized.message.replaceAll(cause.message, safe);
    serialized.stack = serialized.stack.replaceAll(cause.message, safe);
  }
  return serialized;
}

// JSON lines on stdout; the cluster's log collector picks them up from the container runtime.
// Postgres `detail` echoes row values.
export const logger = pino({
  serializers: { err: serializeError },
  redact: ["err.params", "err.detail", "err.cause.params", "err.cause.detail"],
});
