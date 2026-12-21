import { expect, it, vi } from "vitest";
import { readProfileRows } from "./profile-contents.js";
import { gradeSuppliedPeople } from "./supplied-people.js";

it.each(["save_contact", "import_csv"])("ignores a queued job for a save-only %s effect", async (operation) => {
  const payload = { threadId: "thread", botId: "bot", effectId: "save" };
  const findFirst = vi.fn(async () => ({
    spaceId: "space", run: { ...payload, spaceId: "space" },
    request: { operation, enrichProfiles: false },
    result: {
      roleId: "role", linkedinUrl: "https://www.linkedin.com/in/test",
      candidateRows: [{ candidateKey: "linkedin:/in/test" }],
    },
  }));
  const fetch = vi.fn();
  const resolve = vi.fn();
  await gradeSuppliedPeople({
    prisma: { externalEffect: { findFirst } } as never,
    artifacts: {} as never, events: { wakeSessions: vi.fn() }, fetch, judge: { resolve },
  }, payload);
  expect(findFirst).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

const notice = vi.hoisted(() => vi.fn());
const save = vi.hoisted(() => vi.fn());
const cost = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/domain/search", () => ({
  roleSearchRequirementsSnapshot: async () => ({ hardCriteria: [], revision: 1 }),
  readOriginalExaGrades: async () => new Map(),
}));
vi.mock("@rakazo/domain/conversations", () => ({ submitConversationWakeOnce: notice }));
vi.mock("../search/quick-search.js", () => ({
  QUICK_SEARCH_TOOL: "search", recordSearchCost: cost, saveJudgedPeople: save,
  quickFindings: () => [], quickGrade: () => ({ tier: "Promising" }),
}));

const link = (id: number) => `https://www.linkedin.com/in/synthetic-${id}`;
async function grade(fetch: typeof globalThis.fetch, count = 1, connected = true, apiKey = "offline") {
  vi.clearAllMocks();
  const payload = { threadId: "thread", botId: "bot", effectId: "save" };
  const run = { ...payload, spaceId: "space", userId: "owner", id: "run" };
  const candidateRows = Array.from({ length: count }, (_, i) => ({ candidateKey: `linkedin:/in/synthetic-${i}` }));
  const effect = {
    id: "save", spaceId: "space", run,
    request: { operation: count === 1 ? "save_contact" : "import_csv" },
    result: { roleId: "role", linkedinUrl: link(0), candidateRows },
  };
  const prisma = {
    externalEffect: { findFirst: async () => effect },
    mcpServer: { findFirst: async () => connected ? { id: "source", slug: "search" } : null },
    $transaction: (fn: (tx: object) => unknown) => fn({}),
  };
  const resolve = vi.fn(async () => undefined);
  const wakeSessions = vi.fn();
  notice.mockResolvedValue({ sessionId: "role-session" });
  save.mockResolvedValue({ judged: 0 });
  await gradeSuppliedPeople({
    prisma: prisma as never, artifacts: {} as never, events: { wakeSessions }, fetch, apiKey,
    judge: { resolve },
  }, payload);
  expect(notice).toHaveBeenCalledOnce();
  expect(notice.mock.calls[0]![1]).toMatchObject({ threadId: "thread", userId: "owner", spaceId: "space" });
  expect(wakeSessions).toHaveBeenCalledWith(["role-session"]);
  if (!save.mock.calls.length) expect(resolve).not.toHaveBeenCalled();
  return notice.mock.calls[0]![2].payload.text as string;
}

it("reports an explicit zero-result index miss without retrying, inferring or grading", async () => {
  const fetch = vi.fn(async () => Response.json({
    results: [],
    statuses: [{ id: link(0), status: "error", error: { tag: "ENTITY_NOT_FOUND", httpStatusCode: 404 } }],
    costDollars: { total: 0 },
  }));
  const text = await grade(fetch);
  expect(fetch).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  expect(cost.mock.calls[0]![3]).toBe(0);
  expect(text).toContain(`${link(0)}: not indexed (ENTITY_NOT_FOUND, HTTP 404)`);
  expect(text).toContain("URL slug");
  expect(text).toContain("paid");
});

it("ties the index miss and timeout to their exact URLs and saves only returned evidence", async () => {
  const fetch = vi.fn(async () => Response.json({
    results: [{ url: link(1), text: "Synthetic profile" }, { url: link(2), text: "failed row" }],
    statuses: [
      { id: link(2), status: "error", error: { tag: "CRAWL_TIMEOUT" } },
      { id: link(0) + "/", status: "error", error: { tag: "ENTITY_NOT_FOUND", httpStatusCode: 404 } },
    ],
    costDollars: { total: 0.001 },
  }));
  const text = await grade(fetch, 4);
  expect(fetch).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]![2].map((row: { url: string }) => row.url)).toEqual([link(1)]);
  expect(cost.mock.calls[0]![3]).toBe(0.001);
  expect(text).toMatch(/synthetic-0.*not indexed.*ENTITY_NOT_FOUND/);
  expect(text).toMatch(/synthetic-2.*retryable.*CRAWL_TIMEOUT/);
  expect(text).toMatch(/synthetic-3.*no usable/);
  expect(text).toContain("recruiting_candidates");
  expect(text).toContain("artifact_read");
  expect(text).toContain("web_fetch");
});

it.each(["connection", "key", "auth", "network", "busy"])("reports %s without an extra attempt or grade", async mode => {
  const fetch = vi.fn(async () => {
    if (mode === "network") throw new Error("private diagnostic");
    return new Response("private diagnostic", { status: mode === "busy" ? 503 : 403 });
  });
  const text = await grade(fetch, 1, mode !== "connection", mode === "key" ? "" : "offline");
  expect(fetch).toHaveBeenCalledTimes(["connection", "key"].includes(mode) ? 0 : 1);
  expect(save).not.toHaveBeenCalled();
  expect(text).toContain(link(0));
  expect(text).toContain(["busy", "network"].includes(mode) ? "retryable" : "unavailable");
  expect(text).not.toMatch(/not indexed|ENTITY_NOT_FOUND|private diagnostic/);
});

it("does not apply an unrelated error or profile to the supplied link", async () => {
  const text = await grade(async () => Response.json({
    results: [{ url: link(1), text: "Unrelated information" }],
    statuses: [{ id: link(2), status: "error", error: { tag: "ENTITY_NOT_FOUND" } }],
  }));
  expect(save).not.toHaveBeenCalled();
  expect(text).toContain(link(0));
  expect(text).not.toMatch(/synthetic-[12]|ENTITY_NOT_FOUND|Unrelated information/);
});

it("keeps earlier profile evidence and its cost when a later batch fails", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    results: [{ url: link(0), text: "Synthetic evidence" }], costDollars: { total: 0.002 },
  })).mockResolvedValueOnce(new Response(null, { status: 429 }));
  const text = await grade(fetch, 26);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(cost.mock.calls[0]![3]).toBe(0.002);
  expect(save.mock.calls[0]![2]).toHaveLength(1);
  expect(text).toMatch(/synthetic-25.*retryable.*429/);
});

it("stops at a service failure and separates untouched links from failed attempts", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  const text = await grade(fetch, 26);
  expect(fetch).toHaveBeenCalledOnce();
  expect(text).toContain(`${link(0)}: service unavailable (HTTP 404)`);
  expect(text).toContain(`${link(25)}: not attempted`);
  expect(text).not.toContain("not indexed");
});

it("keeps the first contents receipt and stops before the next batch on cancellation", async () => {
  const stop = new AbortController();
  const fetch = vi.fn(async () => {
    stop.abort();
    return Response.json({ results: [{ url: link(0) }], costDollars: { total: 0.002 } });
  });
  const result = await readProfileRows(Array.from({ length: 26 }, (_, i) => link(i)), {
    apiKey: "offline", fetch, signal: stop.signal,
  }, vi.fn());
  expect(result).toMatchObject({ results: [{ url: link(0) }], costUsd: 0.002 });
  expect(fetch).toHaveBeenCalledOnce();
});

it("keeps the original failure contract for searches without a supplied-person notice", async () => {
  await expect(readProfileRows([link(0)], {
    apiKey: "offline", fetch: async () => new Response(null, { status: 503 }),
  })).rejects.toThrow("HTTP 503");
});

it("reports a successful read without fallback instructions", async () => {
  const text = await grade(async () => Response.json({ results: [{ url: link(0), text: "Synthetic profile" }] }));
  expect(text).toContain("read and saved");
  expect(text).not.toMatch(/web_fetch|unavailable|retryable/);
});
