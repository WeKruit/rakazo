const MAX_TRANSACTION_ATTEMPTS = 3;
const RETRYABLE_DATABASE_CODES = new Set(["40001", "40P01"]);

/** A deadlock or serialization failure: the transaction rolled back and may simply run again. */
export function isRetryableTransactionConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const prismaError = error as {
    code?: unknown;
    name?: unknown;
    cause?: { kind?: unknown; originalCode?: unknown };
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
  };
  if (prismaError.code === "P2034") return true;
  const databaseCode =
    prismaError.meta?.driverAdapterError?.cause?.originalCode ??
    (prismaError.name === "DriverAdapterError" &&
    prismaError.cause?.kind === "TransactionWriteConflict"
      ? prismaError.cause.originalCode
      : undefined);
  return typeof databaseCode === "string" && RETRYABLE_DATABASE_CODES.has(databaseCode);
}

export async function withTransactionRetry<T>(
  operation: () => Promise<T>,
  /** Another error that also means a concurrent transaction won, for this operation only. */
  alsoRetry?: (error: unknown) => boolean,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const retryable = isRetryableTransactionConflict(error) || alsoRetry?.(error) === true;
      if (!retryable || attempt >= MAX_TRANSACTION_ATTEMPTS) {
        throw error;
      }
      // Jittered backoff so the transactions that collided do not collide again at once.
      await new Promise((resolve) =>
        setTimeout(resolve, 25 * 2 ** attempt * (0.5 + Math.random())),
      );
    }
  }
}
