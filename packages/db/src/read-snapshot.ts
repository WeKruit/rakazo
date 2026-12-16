import { Prisma } from "./client.js";

/**
 * Runs a read of several statements on one database snapshot, so every fact it returns describes
 * the same moment (data-access standard D2, one transaction per request; the API's thread reads
 * use the same RepeatableRead transaction). A transaction client is already one snapshot and is
 * used as given.
 */
export async function readSnapshot<D extends object, T>(db: D, read: (db: D) => Promise<T>): Promise<T> {
  if (!("$transaction" in db) || typeof db.$transaction !== "function") return read(db);
  const client = db as unknown as {
    $transaction: <R>(fn: (tx: unknown) => Promise<R>, options: object) => Promise<R>;
  };
  return client.$transaction((tx) => read(tx as D), {
    timeout: 15_000,
    maxWait: 5_000,
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}
