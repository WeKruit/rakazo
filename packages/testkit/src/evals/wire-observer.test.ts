import { expect, it, vi } from "vitest";
import type { DiagnosticWireObservation } from "./wire-observer.js";
import { diagnosticWireFetch, installDiagnosticWireObserver } from "./wire-observer.js";

function body(nextCursor: unknown = "segment-3572054") {
  return JSON.stringify({
    model: "fixture",
    messages: [
      { role: "user", content: "private-prompt" },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "private-call",
            function: {
              name: "CRM_READ_DIAGNOSTIC",
              arguments: JSON.stringify({ cursor: "start", private: "private-args" }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "private-call",
        content: JSON.stringify({
          segment: 1,
          nextCursor,
          diagnostic: "private-result",
          contextTruncated: true,
        }),
      },
    ],
  });
}

it("forwards exact transport arguments and response while retaining only fixture controls", async () => {
  const records: DiagnosticWireObservation[] = [];
  const response = new Response("private-response");
  const upstream = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(response));
  const fetch = diagnosticWireFetch(upstream, "fixture", records);
  const input = new Request("https://private.example.test");
  const init = {
    method: "POST",
    body: body(),
    headers: { authorization: "private-credential" },
    signal: new AbortController().signal,
  };
  expect(await fetch(input, init)).toBe(response);
  expect(upstream.mock.calls[0]?.[0]).toBe(input);
  expect(upstream.mock.calls[0]?.[1]).toBe(init);
  expect(records[0]?.results?.[0]).toMatchObject({
    cursor: "start",
    segment: 1,
    nextCursor: "segment-3572054",
    controlsValidated: true,
    contextTruncated: true,
  });
  expect(JSON.stringify(records)).not.toMatch(/private|https|authorization/);
  await fetch(input, { body: body("private-secret-cursor") });
  expect(records[1]?.results?.[0]).toMatchObject({
    nextCursorPresent: true,
    controlsValidated: false,
  });
  expect(records[1]?.results?.[0]).not.toHaveProperty("nextCursor");
  expect(JSON.stringify(records)).not.toContain("private");
});

it("bounds records, declares unsupported evidence, propagates aborts and restores trial scope", async () => {
  const records: DiagnosticWireObservation[] = [];
  const abort = new DOMException("synthetic abort", "AbortError");
  const upstream = vi.fn<typeof globalThis.fetch>().mockRejectedValue(abort);
  const observed = diagnosticWireFetch(upstream, "fixture", records);
  await expect(observed("synthetic", { body: new Uint8Array([1]) })).rejects.toBe(abort);
  expect(records[0]).toMatchObject({ availability: "unavailable", reason: "unsupported-body" });
  await expect(
    observed("synthetic", { body: JSON.stringify({ model: "fixture", input: [] }) }),
  ).rejects.toBe(abort);
  expect(records[1]).toMatchObject({ availability: "unavailable", reason: "unsupported-protocol" });
  await expect(observed("synthetic", { body: "invalid private payload" })).rejects.toBe(abort);
  expect(records[2]).toMatchObject({ availability: "unavailable", reason: "invalid-json" });
  await expect(observed("synthetic", { body: "private".repeat(400000) })).rejects.toBe(abort);
  expect(records[3]).toMatchObject({ availability: "unavailable", reason: "oversized-body" });
  const ignoredLength = records.length;
  await expect(
    observed("synthetic", { body: JSON.stringify({ model: "different", messages: [] }) }),
  ).rejects.toBe(abort);
  expect(records).toHaveLength(ignoredLength);
  for (let i = 0; i < 65; i++) await observed("synthetic", { body: body() }).catch(() => {});
  expect(records).toHaveLength(60);
  expect(upstream).toHaveBeenCalledTimes(70);
  const original = globalThis.fetch;
  const first: DiagnosticWireObservation[] = [];
  const restore = installDiagnosticWireObserver("fixture", first);
  expect(globalThis.fetch).not.toBe(original);
  try {
    throw new Error("synthetic fixture startup failure");
  } catch {
    // CLI cleanup restores the fetch even after workflow startup fails.
  } finally {
    restore();
  }
  restore();
  expect(globalThis.fetch).toBe(original);
  const second: DiagnosticWireObservation[] = [];
  const restoreSecond = installDiagnosticWireObserver("fixture", second);
  restoreSecond();
  expect(first).toEqual([]);
  expect(second).toEqual([]);
});
