import { describe, expect, it, vi } from "vitest";
import {
  callPeopleSearchRun,
  lookupPeopleSearchCreations,
  peopleSearchRunEnded,
} from "./people-search-runs.js";

const fetchOf = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));
const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  JSON.parse(result.content[0]!.text!);

describe("callPeopleSearchRun", () => {
  it("starts a run and answers at once with its id, without waiting for it", async () => {
    const fetch = fetchOf(200, { id: "agent_run_1", status: "queued" });
    const result = await callPeopleSearchRun(
      { query: "Rust engineers in Berlin", effort: "low" },
      { fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "key" },
    );
    expect(fetch).toHaveBeenCalledWith(
      "https://api.exa.ai/agent/runs",
      expect.objectContaining({
        method: "POST",
        headers: { "x-api-key": "key", "content-type": "application/json" },
        body: JSON.stringify({ query: "Rust engineers in Berlin", effort: "low" }),
      }),
    );
    expect(result.isError).toBe(false);
    expect(text(result)).toEqual({ id: "agent_run_1", status: "queued" });
  });

  it("reads a run named by runId once", async () => {
    const body = { id: "agent_run_1", status: "completed", output: { structured: { people: [] } } };
    const fetch = fetchOf(200, body);
    const result = await callPeopleSearchRun(
      { runId: "agent_run_1" },
      { fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "key" },
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.exa.ai/agent/runs/agent_run_1",
      expect.objectContaining({ method: "GET", headers: { "x-api-key": "key" } }),
    );
    expect(text(result)).toEqual(body);
  });

  it("returns a provider refusal as an error result with its HTTP status", async () => {
    const fetch = fetchOf(429, { error: "Too many requests" });
    const result = await callPeopleSearchRun(
      { query: "anyone" },
      { fetch: fetch as unknown as typeof globalThis.fetch, apiKey: "key" },
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toMatchObject({ status: 429 });
  });
});

describe("peopleSearchRunEnded", () => {
  it("is true only for the provider's terminal statuses", () => {
    expect(["completed", "failed", "cancelled"].every(peopleSearchRunEnded)).toBe(true);
    expect(["queued", "running", undefined].some(peopleSearchRunEnded)).toBe(false);
  });
});

describe("reconciling an uncertain paid create by its server-issued metadata", () => {
  it("only uses GET and returns the unique matching receipt across cursors", async () => {
    const run = (id: string, token: string) => ({
      id,
      status: "completed",
      object: "agent_run",
      createdAt: "2026-11-16T18:30:00.000Z",
      request: { metadata: { recruitingDispatch: token } },
    });
    const wanted = run("agent_run_owned", "owned-token");
    const pages = [
      {
        data: [run("agent_run_other", "foreign"), run("agent_run_a", "ambiguous")],
        hasMore: true,
        nextCursor: "cursor",
      },
      { data: [wanted, run("agent_run_b", "ambiguous")], hasMore: false },
    ];
    const fetch = vi.fn(async () => new Response(JSON.stringify(pages.shift())));
    const found = await lookupPeopleSearchCreations(
      ["owned-token", "ambiguous", "missing"],
      new Date("2026-11-16T18:00:00Z"),
      { apiKey: "test", fetch },
    );
    expect([...found]).toEqual([["owned-token", wanted]]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining("cursor=cursor"),
      expect.objectContaining({ method: "GET" }),
    );
  });
});
