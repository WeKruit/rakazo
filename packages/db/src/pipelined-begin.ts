import type { PoolClient } from "pg";

type Query = (...args: unknown[]) => unknown;

const textOf = (arg: unknown) =>
  typeof arg === "string" ? arg : (arg as { text?: unknown } | undefined)?.text;
const ENDS = new Set(["COMMIT", "ROLLBACK"]);

/**
 * Sends a transaction's BEGIN in the same round trip as its first statements, on a client that
 * pipelines (pg `pipeline: true`). The driver adapter awaits BEGIN before it hands out the
 * transaction, which costs every transaction one round trip of its own (~21 ms app↔database on
 * stage) before its first statement is even sent. Here BEGIN is written to the connection at once
 * and answered locally; every statement of that transaction, through its COMMIT or ROLLBACK,
 * settles only after BEGIN's real reply and fails with BEGIN's error if it failed, so no statement
 * result is returned from a transaction that did not begin. Pipelined statements still run in
 * order on the one session, as PostgreSQL's extended protocol pipelining defines.
 * Returns the reset for a client handed back to the pool mid-transaction (its session is ended by
 * the error that caused it).
 */
export function pipelineBegin(client: PoolClient): () => void {
  const query = client.query.bind(client) as Query;
  let begun: Promise<unknown> | undefined;
  client.query = ((...args: unknown[]) => {
    // The callback form is the driver's internal path; the adapter uses promises.
    if (typeof args.at(-1) === "function") return query(...args);
    const text = textOf(args[0]);
    if (text === "BEGIN" && !begun) {
      const sent = Promise.resolve(query(...args));
      sent.catch(() => undefined);
      begun = sent;
      return Promise.resolve({ command: "BEGIN", rowCount: null, rows: [], fields: [] });
    }
    const result = query(...args);
    const before = begun;
    if (!before) return result;
    if (typeof text === "string" && ENDS.has(text.trim().toUpperCase())) begun = undefined;
    return Promise.resolve(result).then((value) => before.then(() => value));
  }) as PoolClient["query"];
  return () => {
    begun = undefined;
  };
}
