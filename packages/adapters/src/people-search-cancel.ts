import { getLogger } from "@rakazo/logging";
import { peopleSearchRunEnded } from "./people-search-runs.js";

const AGENT_RUNS = "https://api.exa.ai/agent/runs";
const CANCEL_TIMEOUT_MS = 10_000;

export interface PeopleSearchCancelOutcome {
  /** Runs the provider reports as ended (cancelled now, or already finished). */
  ended: Array<{ id: string; status: string }>;
  /** Runs the provider did not confirm ending, with why. */
  failed: Array<{ id: string; reason: string }>;
}

/**
 * Ends people-search agent runs at the provider, so a stopped search stops spending. The one
 * cancel for every stop (the stop button, the agent's own stop, and later the background search
 * job): Exa `POST /agent/runs/{id}/cancel` ends any queued or running run without returning
 * results and bills only what it used; a run already finished comes back unchanged. `/stop`, which
 * keeps partial output, exists only for high effort and up, and the people found so far are
 * already saved as each search returns, so cancel is used.
 * https://exa.ai/docs/reference/agent-api/cancel-a-run
 */
export async function cancelPeopleSearchRuns(
  ids: readonly string[],
  options: { fetch?: typeof globalThis.fetch; apiKey?: string } = {},
): Promise<PeopleSearchCancelOutcome> {
  const outcome: PeopleSearchCancelOutcome = { ended: [], failed: [] };
  const unique = [...new Set(ids)];
  if (!unique.length) return outcome;
  const apiKey = options.apiKey ?? process.env.EXA_API_KEY?.trim();
  const fetch = options.fetch ?? globalThis.fetch;
  await Promise.all(
    unique.map(async (id) => {
      if (!apiKey) {
        outcome.failed.push({ id, reason: "no people-search key on this server" });
        return;
      }
      try {
        const response = await fetch(`${AGENT_RUNS}/${encodeURIComponent(id)}/cancel`, {
          method: "POST",
          headers: { "x-api-key": apiKey },
          signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
        });
        if (!response.ok) {
          outcome.failed.push({ id, reason: `HTTP ${response.status}` });
          return;
        }
        const receipt: unknown = await response.json();
        if (
          receipt &&
          typeof receipt === "object" &&
          "id" in receipt &&
          receipt.id === id &&
          "status" in receipt &&
          typeof receipt.status === "string" &&
          peopleSearchRunEnded(receipt.status)
        )
          outcome.ended.push({ id, status: receipt.status });
        else
          outcome.failed.push({
            id,
            reason: "The provider did not confirm a terminal status for this run.",
          });
      } catch (error) {
        outcome.failed.push({ id, reason: error instanceof Error ? error.message : String(error) });
      }
    }),
  );
  // A search that could not be ended is recorded, never dropped silently (P11).
  if (outcome.failed.length)
    getLogger().warn("people_search.cancel_failed", { failed: outcome.failed });
  if (outcome.ended.length) getLogger().info("people_search.ended", { ended: outcome.ended });
  return outcome;
}
