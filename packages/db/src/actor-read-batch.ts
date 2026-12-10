import type { PrismaPg } from "@prisma/adapter-pg";

type Adapter = Awaited<ReturnType<PrismaPg["connect"]>>;
type Query = Parameters<Adapter["queryRaw"]>[0];
type Transaction = Awaited<ReturnType<Adapter["startTransaction"]>>;
type Rows = Awaited<ReturnType<Adapter["queryRaw"]>>;

/**
 * A request's next read joins its open transaction while it arrives this soon after the one
 * before finished: long enough for a read issued after awaiting the previous one, short enough
 * that no transaction waits behind a provider call.
 */
export const READ_BATCH_IDLE_MS = 15;
/** A transaction takes no new reads past this many. */
export const READ_BATCH_MAX_READS = 32;
/** A batch takes no new reads after this long, so no transaction stays open behind a stream. */
export const READ_BATCH_MAX_AGE_MS = 1_000;

interface Batch {
  readonly opened: number;
  readonly tx: Promise<Transaction>;
  reads: number;
  pending: number;
  /** A statement failed, so the transaction is aborted and takes no new reads. */
  failed: boolean;
  closing: boolean;
  idle?: ReturnType<typeof setTimeout>;
}

/**
 * Plain SELECTs and WITH queries without a data-modifying statement; writes, locks and everything
 * else keep their own transaction. A read-only transaction refuses any write this lets through.
 */
export function batchableRead(statement: string) {
  if (/^\s*select\b/i.test(statement)) return true;
  return /^\s*with\b/i.test(statement) && !/\b(insert|update|delete|merge)\b/i.test(statement);
}

/**
 * Runs the reads one request issues one after another in one read-only transaction on one
 * session: one BEGIN and one identity bind, pipelined with the first read, the way PostgREST runs a
 * request in one transaction with its claims set locally. Reads issued together take separate
 * sessions, because a session runs its statements one at a time: pipelining a fan-out into one
 * session would queue each read behind the others. A read the transaction refuses (a function that
 * writes, a statement after a failed one) runs again on its own, so a transaction never changes a
 * result, only how many round trips it took.
 */
export function createReadBatcher<Scope extends object>(options: {
  open: (scope: Scope) => Promise<Transaction>;
  alone: (query: Query) => Promise<Rows>;
}) {
  const batches = new WeakMap<Scope, Batch[]>();

  function close(scope: Scope, batch: Batch) {
    batch.closing = true;
    const list = batches.get(scope);
    const at = list?.indexOf(batch) ?? -1;
    if (at >= 0) list!.splice(at, 1);
    void batch.tx.then(
      async (tx) => {
        try {
          // Read-only: COMMIT and ROLLBACK end it the same way; an aborted one only rolls back.
          await tx.executeRaw({
            sql: batch.failed ? "ROLLBACK" : "COMMIT",
            args: [],
            argTypes: [],
          });
          await tx.commit();
        } catch {
          await tx.rollback();
        }
      },
      () => undefined,
    );
  }

  function batchFor(scope: Scope) {
    const now = Date.now();
    let list = batches.get(scope);
    if (!list) batches.set(scope, (list = []));
    const open = list.find(
      (batch) =>
        batch.pending === 0 &&
        !batch.closing &&
        !batch.failed &&
        batch.reads < READ_BATCH_MAX_READS &&
        now - batch.opened < READ_BATCH_MAX_AGE_MS,
    );
    if (open) return open;
    const batch: Batch = {
      opened: now,
      tx: options.open(scope),
      reads: 0,
      pending: 0,
      failed: false,
      closing: false,
    };
    batch.tx.catch(() => {
      batch.failed = true;
      if (batch.pending === 0 && !batch.closing) close(scope, batch);
    });
    list.push(batch);
    return batch;
  }

  return async function read(scope: Scope, query: Query): Promise<Rows> {
    const batch = batchFor(scope);
    batch.reads++;
    batch.pending++;
    clearTimeout(batch.idle);
    let rows: Rows | undefined;
    try {
      rows = await (await batch.tx).queryRaw(query);
    } catch {
      batch.failed = true;
    } finally {
      batch.pending--;
      if (batch.pending === 0 && !batch.closing)
        batch.idle = setTimeout(() => close(scope, batch), READ_BATCH_IDLE_MS);
    }
    return rows ?? options.alone(query);
  };
}
