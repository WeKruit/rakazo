import { afterEach, describe, expect, it, vi } from "vitest";
import { limiter, runGrader } from "./managed-tools.js";

const reply = (results: unknown) =>
  new Response(
    JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ results }) }], usage: {} }),
    { status: 200 },
  );
const input = { profile: "Senior engineer in Berlin. Languages: German, English.", requirements: [{ id: "r1", statement: "Lives in Berlin", place: true }] };

afterEach(() => vi.unstubAllGlobals());

describe("managed Kruit custom tools", () => {
  it("runs 16 grading calls with at most 4 at once, and every call gets a result", async () => {
    let running = 0;
    let most = 0;
    vi.stubGlobal("fetch", async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return reply([{ id: "r1", level: "strong", confidence: 0.9, passage: "in Berlin" }]);
    });
    const grade = limiter(4);
    const out = await Promise.all(
      Array.from({ length: 16 }, () => grade(() => runGrader("judge_requirements", "k", input, new AbortController().signal))),
    );
    expect(most).toBe(4);
    expect(out.every((o) => !o.isError)).toBe(true);
    expect(JSON.parse(out[0]!.text).results[0]).toMatchObject({ id: "r1", level: "strong", passage: "in Berlin" });
  });

  it("answers a judge that never returns with an error result at the timeout", async () => {
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    const started = Date.now();
    const out = await runGrader("judge_requirements", "k", input, new AbortController().signal);
    expect(out).toMatchObject({ isError: true, text: "grading unavailable: timeout" });
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 70_000);

  it("turns a malformed judge answer into an error result, drops unasked ids and non-verbatim passages", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ content: [{ type: "text", text: "not json" }] })));
    expect(await runGrader("judge_requirements", "k", input, new AbortController().signal)).toMatchObject({ isError: true });
    vi.stubGlobal("fetch", async () =>
      reply([
        { id: "r1", level: "partial", confidence: 3, passage: "lives near Berlin" },
        { id: "invented", level: "strong", confidence: 1, passage: "" },
      ]),
    );
    const out = await runGrader("judge_requirements", "k", input, new AbortController().signal);
    expect(JSON.parse(out.text)).toEqual({ results: [{ id: "r1", level: "partial", confidence: 1, passage: "" }] });
  });

  it("does not retry an authentication failure, and retries a 5xx once", async () => {
    const auth = vi.fn(async () => new Response("no", { status: 401 }));
    vi.stubGlobal("fetch", auth);
    expect(await runGrader("language_check", "k", { requirement: "Fluent German", rows: [{ id: "p", profile: "x" }] }, new AbortController().signal)).toEqual({
      text: "grading unavailable: authentication failed",
      isError: true,
    });
    expect(auth).toHaveBeenCalledTimes(1);
    const flaky = vi.fn().mockResolvedValueOnce(new Response("busy", { status: 529 })).mockResolvedValueOnce(reply([]));
    vi.stubGlobal("fetch", flaky);
    expect((await runGrader("judge_requirements", "k", input, new AbortController().signal)).isError).toBe(false);
    expect(flaky).toHaveBeenCalledTimes(2);
  });
});
