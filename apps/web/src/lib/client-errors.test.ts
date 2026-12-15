import { afterEach, beforeEach, expect, it, vi } from "vitest";

const report = vi.hoisted(() => vi.fn(async () => ({ ok: true as const })));
vi.mock("./rpc", () => ({ rpc: { reportClientError: report } }));

import { reportClientError, resetClientErrorReports } from "./client-errors";

beforeEach(() => {
  vi.stubGlobal("window", { location: { pathname: "/app/g/role-1", search: "?view=results&q=x" } });
});
afterEach(() => {
  resetClientErrorReports();
  report.mockClear();
  vi.unstubAllGlobals();
});

it("sends a crash once per page load, with the page path but not its query", () => {
  const error = new TypeError("Cannot read properties of undefined (reading 'title')");
  reportClientError("render", error, "\n    at CandidateRow");
  reportClientError("render", error, "\n    at CandidateRow");

  expect(report).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "render",
      message: "TypeError: Cannot read properties of undefined (reading 'title')",
      componentStack: "\n    at CandidateRow",
      path: "/app/g/role-1",
    }),
  );
});

it("skips aborted and timed-out requests, which pages already handle", () => {
  reportClientError("unhandledrejection", new DOMException("Aborted", "AbortError"));
  reportClientError(
    "unhandledrejection",
    new DOMException("The read took too long", "TimeoutError"),
  );
  expect(report).not.toHaveBeenCalled();
});

it("stops after a bounded number of distinct reports, so a crash loop cannot flood the log", () => {
  for (let index = 0; index < 50; index++)
    reportClientError("error", new Error(`failure ${index}`));
  expect(report).toHaveBeenCalledTimes(20);
});

it("never throws when the report itself fails", async () => {
  report.mockRejectedValueOnce(new Error("offline"));
  expect(() => reportClientError("error", new Error("boom"))).not.toThrow();
  await Promise.resolve();
});
