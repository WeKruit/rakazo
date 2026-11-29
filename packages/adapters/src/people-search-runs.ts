import type { CallToolResult } from "@modelcontextprotocol/client";

const AGENT_RUNS = "https://api.exa.ai/agent/runs";
const REQUEST_TIMEOUT_MS = 30_000;
const ENDED = new Set(["completed", "failed", "cancelled"]);

export interface PeopleSearchRunOptions {
  fetch?: typeof globalThis.fetch;
  apiKey?: string;
  signal?: AbortSignal;
}

/** The provider's terminal run statuses; any other status is still working. */
export function peopleSearchRunEnded(status: unknown): boolean {
  return typeof status === "string" && ENDED.has(status);
}

/**
 * A people-search agent run over the provider's REST API, as the agent's agent_run call: a new
 * run is created and answered at once with its id and status, and a call naming `runId` reads that
 * run once. Nobody waits inside the call; the background job polls the run and tells the session
 * when it ends (Exa Agent API: create returns the run object immediately, then `GET /runs/{id}`
 * until completed, failed or cancelled; Claude Code background task plus completion notice).
 * https://exa.ai/docs/reference/agent-api-guide
 * The answer keeps the shape of the provider's MCP tool result, so receipts, cost and the save
 * read it unchanged.
 */
export async function callPeopleSearchRun(
  args: Record<string, unknown>,
  options: PeopleSearchRunOptions = {},
): Promise<CallToolResult> {
  const apiKey = options.apiKey ?? process.env.EXA_API_KEY?.trim();
  if (!apiKey) return errorResult({ error: "no people-search key on this server" });
  const fetch = options.fetch ?? globalThis.fetch;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const { runId, ...create } = args;
  const response =
    runId === undefined
      ? await fetch(AGENT_RUNS, {
          method: "POST",
          headers: { "x-api-key": apiKey, "content-type": "application/json" },
          body: JSON.stringify(create),
          signal,
        })
      : await fetch(`${AGENT_RUNS}/${encodeURIComponent(String(runId))}`, {
          method: "GET",
          headers: { "x-api-key": apiKey },
          signal,
        });
  const raw = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  if (!response.ok) return errorResult({ status: response.status, error: body });
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: false };
}

function errorResult(body: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
}
