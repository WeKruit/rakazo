import { describe, expect, it, vi } from "vitest";
import { cancelPeopleSearchRuns } from "./people-search-cancel.js";

describe("cancelPeopleSearchRuns", () => {
  it("cancels each stopped run once at the provider with the server's key", async () => {
    const fetch = vi.fn(async (url: string) => {
      const id = url.split("/").at(-2);
      return Response.json({ id, status: id === "agent_run_a" ? "cancelled" : "completed" });
    });
    const outcome = await cancelPeopleSearchRuns(["agent_run_a", "agent_run_a", "agent_run_b"], {
      fetch: fetch as unknown as typeof globalThis.fetch,
      apiKey: "key",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.exa.ai/agent/runs/agent_run_a/cancel",
      expect.objectContaining({ method: "POST", headers: { "x-api-key": "key" } }),
    );
    expect(outcome).toEqual({
      ended: [
        { id: "agent_run_a", status: "cancelled" },
        { id: "agent_run_b", status: "completed" },
      ],
      failed: [],
    });
  });

  it.each([{}, { id: "agent_run_a", status: "running" }, { id: "another", status: "cancelled" }])(
    "requires a matching terminal observation for a successful HTTP response",
    async (receipt) => {
      const result = await cancelPeopleSearchRuns(["agent_run_a"], {
        fetch: async () => Response.json(receipt),
        apiKey: "synthetic",
      });
      expect(result.ended).toEqual([]);
      expect(result.failed).toEqual([{ id: "agent_run_a", reason: expect.any(String) }]);
    },
  );

  it("records a run it could not end instead of dropping it", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 500 }));
    const failed = await cancelPeopleSearchRuns(["agent_run_a"], {
      fetch: fetch as unknown as typeof globalThis.fetch,
      apiKey: "key",
    });
    expect(failed.failed).toEqual([{ id: "agent_run_a", reason: "HTTP 500" }]);
    vi.stubEnv("EXA_API_KEY", "");
    const keyless = await cancelPeopleSearchRuns(["agent_run_b"], {
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    vi.unstubAllEnvs();
    expect(keyless.failed).toEqual([
      { id: "agent_run_b", reason: "no people-search key on this server" },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
