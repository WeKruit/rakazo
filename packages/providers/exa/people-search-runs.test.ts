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

describe("native search progress", () => {
  const replay = (ids: string[]) => ({
    apiKey: "test",
    fetch: async () =>
      new Response(
        ids.map((id) => `id: ${id}\nevent: agent_run.source.added\ndata: {}\n\n`).join(""),
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
  });
  it("resumes the same SSE stream and counts source events without treating them as people", async () => {
    const { readPeopleSearchEvents } = await import("./people-search-runs.js");
    const fetch = vi.fn(
      async () =>
        new Response(
          "id: 2\nevent: agent_run.started\ndata: {}\n\n" +
            "id: 3\nevent: agent_run.source.added\ndata: {}\n\n" +
            "id: 3\nevent: agent_run.source.added\ndata: {}\n\n" +
            "id: 5\nevent: agent_run.search_trace\ndata: {}\n\n" +
            "id: 4\nevent: agent_run.completed\ndata: {}\n\n",
          { headers: { "content-type": "text/event-stream; charset=utf-8" } },
        ),
    );
    const previous = { cursor: "2", eventIds: ["2"], sources: 0, started: false };
    const page = await readPeopleSearchEvents("agent_run_a", previous, { apiKey: "test", fetch });
    expect(page).toEqual({
      cursor: "4",
      eventIds: ["2", "3", "5", "4"],
      sources: 1,
      steps: 1,
      started: false,
    });
    expect(fetch).toHaveBeenCalledWith(
      "https://api.exa.ai/agent/runs/agent_run_a/events",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: expect.objectContaining({ Accept: "text/event-stream", "Last-Event-ID": "2" }),
      }),
    );
  });

  it("counts an overlapping native replay once and keeps the cursor on its newest unseen event", async () => {
    const { readPeopleSearchEvents } = await import("./people-search-runs.js");
    const previous = {
      cursor: "event-b",
      eventIds: ["event-a", "event-b"],
      sources: 2,
      started: true,
    };
    const next = await readPeopleSearchEvents(
      "agent_run_a",
      previous,
      replay(["event-a", "event-c", "event-a"]),
    );
    expect(next).toEqual({
      cursor: "event-c",
      eventIds: ["event-a", "event-b", "event-c"],
      sources: 3,
      steps: 0,
      started: true,
    });
    expect(
      await readPeopleSearchEvents("agent_run_a", next, replay(["event-b", "event-a"])),
    ).toBeNull();
  });

  it("moves past a replayed full page to reach later sources on the same run", async () => {
    const { readPeopleSearchEvents } = await import("./people-search-runs.js");
    const ids = Array.from({ length: 103 }, (_, i) => `source-${i}`);
    const stream = replay(ids);
    const first = await readPeopleSearchEvents("agent_run_a", null, stream);
    expect(first).toMatchObject({ cursor: ids[99], sources: 100 });
    const second = await readPeopleSearchEvents("agent_run_a", first, stream);
    expect(second).toEqual({
      cursor: ids[102],
      sources: 103,
      steps: 0,
      started: false,
      eventIds: ids,
    });
    expect(await readPeopleSearchEvents("agent_run_a", second, stream)).toBeNull();
  });
});
