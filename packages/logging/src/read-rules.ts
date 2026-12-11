import { getLogContext } from "./context.js";
import { getLogger } from "./logger.js";
import type { LogBindings } from "./types.js";

/**
 * The data-access standard's runtime checks (docs/superpowers/plans/2026-12-10-read-standard.md):
 * a statement budget per RPC and no outside-service call while an RPC is answering. The process
 * installs the rules once; a broken rule is logged on stage and production and fails the request
 * where `enforce` is on (tests). Architecture fitness functions, as Django's assertNumQueries and
 * Rails' strict_loading do for query counts.
 */
export interface ReadRules {
  /** Statements one request of this procedure may run. */
  statementBudget(procedure: string): number;
  /** Procedures that may still wait on an outside service while answering: the remaining debt. */
  providerReads: ReadonlySet<string>;
  /** Fail the request instead of only logging it. */
  enforce: boolean;
}

export class ReadRuleError extends Error {
  override name = "ReadRuleError";
}

/** Set while an RPC handler runs, so work it leaves running afterwards is not counted as answering. */
export const ANSWERING = "rpc.answering";

let rules: ReadRules | undefined;

export function installReadRules(next: ReadRules | undefined): void {
  rules = next;
}

function answeringProcedure(): string | undefined {
  const context = getLogContext();
  const procedure = context["rpc.procedure"];
  return context[ANSWERING] === true && typeof procedure === "string" ? procedure : undefined;
}

/** Called by a connector before it reaches an outside service. */
export function noteProviderCall(tool: string): void {
  const procedure = answeringProcedure();
  if (!rules || !procedure || rules.providerReads.has(procedure)) return;
  getLogger().warn("read.provider_call", { "rpc.procedure": procedure, tool });
  if (rules.enforce)
    throw new ReadRuleError(
      `${procedure} called ${tool} while answering; read provider data from its synced table`,
    );
}

/** Budget fields for a finished request's completion log. */
export function statementBudgetBindings(procedure: unknown, count: number): LogBindings {
  if (!rules || typeof procedure !== "string") return {};
  const budget = rules.statementBudget(procedure);
  return count > budget ? { "db.budget": budget, "db.budget.exceeded": true } : {};
}

/** Fails an answered request that ran more statements than its budget, where enforced. */
export function enforceStatementBudget(procedure: string, count: number): void {
  if (!rules?.enforce) return;
  const budget = rules.statementBudget(procedure);
  if (count > budget)
    throw new ReadRuleError(`${procedure} ran ${count} statements; its budget is ${budget}`);
}
