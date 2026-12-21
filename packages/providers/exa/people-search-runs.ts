import type { CallToolResult } from "@modelcontextprotocol/client";

export const PLATFORM_PEOPLE_SEARCH_ENDPOINT =
  "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa";

import { EventSourceParserStream } from "eventsource-parser/stream";

const AGENT_RUNS = "https://api.exa.ai/agent/runs";
const REQUEST_TIMEOUT_MS = 30_000;
const ENDED = new Set(["completed", "failed", "cancelled"]);

export interface PeopleSearchRunOptions {
  fetch?: typeof globalThis.fetch;
  apiKey?: string;
  signal?: AbortSignal;
}

function runKey(options: PeopleSearchRunOptions = {}) {
  return options.apiKey ?? process.env.EXA_API_KEY?.trim();
}

/** A saved MCP connection can serve web reads but cannot authorize native REST runs. */
export function hasPeopleSearchRunKey(): boolean {
  return Boolean(runKey());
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
  const apiKey = runKey(options);
  if (!apiKey)
    return errorResult({
      error: "no people-search key on this server",
      requestSent: false,
      credentialMissing: true,
    });
  const fetch = options.fetch ?? globalThis.fetch;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const { runId, ...create } = args;
  const response =
    runId === undefined
      ? await fetch(AGENT_RUNS, {
          method: "POST",
          redirect: "error",
          headers: { "x-api-key": apiKey, "content-type": "application/json" },
          body: JSON.stringify(create),
          signal,
        }).catch((error: unknown) => {
          // These failures precede the HTTP request. A reset, read timeout or HTTP 5xx
          // can follow acceptance and must keep the original dispatch for reconciliation.
          const cause = error instanceof Error ? error.cause : undefined;
          const code =
            cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
          if (
            !signal.aborted &&
            (code === "EAI_AGAIN" || code === "ECONNREFUSED" || code === "UND_ERR_CONNECT_TIMEOUT")
          )
            throw new PeopleSearchConnectError(code);
          throw error;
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
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    return errorResult({
      status: response.status,
      error: body,
      ...(retryAfter ? { retryAfter } : {}),
    });
  }
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: false };
}

export class PeopleSearchReadDeferred extends Error {}

export class PeopleSearchConnectError extends Error {
  constructor(code: string) {
    super(`People search could not connect (${code}). The request was not sent.`);
  }
}

function errorResult(body: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
}

/** Read a lost create response from Exa's newest-first run list. Only unique, server-issued
 * dispatch tokens are returned to the caller; none of the other account runs leave this lookup. */
export async function lookupPeopleSearchCreations(
  tokens: readonly string[],
  since: Date,
  options: PeopleSearchRunOptions = {},
): Promise<Map<string, Record<string, unknown> & { id: string }>> {
  const apiKey = runKey(options);
  if (!apiKey) throw new Error("People search credentials are unavailable for reconciliation.");
  const wanted = new Set(tokens);
  const matches = new Map<string, Record<string, unknown> & { id: string }>();
  const ambiguous = new Set<string>();
  const cursors = new Set<string>();
  const url = new URL(AGENT_RUNS);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  url.searchParams.set("limit", "100");
  for (;;) {
    const response = await (options.fetch ?? globalThis.fetch)(url.href, {
      method: "GET",
      headers: { "x-api-key": apiKey },
      signal,
    });
    if (!response.ok) throw new Error(`The provider's run list returned HTTP ${response.status}.`);
    const page = (await response.json()) as {
      data?: any[];
      hasMore?: boolean;
      nextCursor?: string;
    };
    if (!Array.isArray(page.data)) throw new Error("The provider's run list was unreadable.");
    let older = false;
    for (const run of page.data) {
      if (Date.parse(run?.createdAt) < since.getTime()) {
        older = true;
        continue;
      }
      const token = run?.request?.metadata?.recruitingDispatch;
      if (
        !wanted.has(token) ||
        run.object !== "agent_run" ||
        typeof run.id !== "string" ||
        !run.id.startsWith("agent_run_") ||
        typeof run.status !== "string" ||
        ambiguous.has(token)
      )
        continue;
      const earlier = matches.get(token);
      if (earlier && earlier.id !== run.id) {
        ambiguous.add(token);
        matches.delete(token);
      } else matches.set(token, run);
    }
    if (older || page.hasMore === false) return matches;
    if (typeof page.nextCursor !== "string" || !page.nextCursor || cursors.has(page.nextCursor))
      throw new Error("The provider's run list could not be paginated.");
    cursors.add(page.nextCursor);
    url.searchParams.set("cursor", page.nextCursor);
  }
}

export interface PeopleSearchPreview {
  cursor: string;
  eventIds: string[];
  sources: number;
  /** The search's own working steps (search_trace events); some runs send no sources at all. */
  steps?: number;
  started: boolean;
}

/** Replay up to 100 unseen native events on one run. Only the terminal GET supplies people and spend. */
export async function readPeopleSearchEvents(
  runId: string,
  previous: PeopleSearchPreview | null,
  options: PeopleSearchRunOptions = {},
): Promise<PeopleSearchPreview | null> {
  const apiKey = runKey(options);
  if (!apiKey) throw new Error("Search progress credentials are unavailable.");
  const timeout = AbortSignal.timeout(4000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await (options.fetch ?? globalThis.fetch)(
    `${AGENT_RUNS}/${encodeURIComponent(runId)}/events`,
    {
      method: "GET",
      redirect: "error",
      headers: {
        "x-api-key": apiKey,
        Accept: "text/event-stream",
        ...(previous ? { "Last-Event-ID": previous.cursor } : {}),
      },
      signal,
    },
  );
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.startsWith("text/event-stream")
  ) {
    await response.body?.cancel();
    throw new Error(`Search event replay unavailable (HTTP ${response.status}).`);
  }
  const reader = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream())
    .getReader();
  const seen = new Set(previous?.eventIds);
  const previousSize = seen.size;
  let cursor: string | null = null;
  let sources = previous?.sources ?? 0;
  let steps = previous?.steps ?? 0;
  let started = previous?.started ?? false;
  try {
    while (seen.size - previousSize < 100) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.id || seen.has(value.id)) continue;
      seen.add(value.id);
      cursor = value.id;
      if (value.event === "agent_run.source.added") sources++;
      if (value.event === "agent_run.search_trace") steps++;
      if (value.event === "agent_run.started") started = true;
    }
  } catch (error) {
    if (!timeout.aborted || options.signal?.aborted) throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return cursor ? { cursor, eventIds: [...seen], sources, steps, started } : null;
}
