import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearSpaceSelection,
  isRecruitingRead,
  RECRUITING_READ_DEADLINE_MS,
  RECRUITING_READ_LIMIT,
  selectedSpaceId,
  selectSpace,
  withRecruitingReadSlot,
} from "./rpc.js";
import { isTransientReadError } from "./read-retry";

const transport = vi.hoisted(() =>
  vi.fn<
    (
      input: RequestInfo | URL,
      init: RequestInit | undefined,
      options: { context: { spaceId?: string | null } },
    ) => Promise<Response>
  >(),
);
vi.mock("@orpc/client/fetch", () => ({
  RPCLink: class {
    constructor(options: { fetch: typeof transport }) {
      transport.mockImplementation(options.fetch);
    }
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([200, 503])(
  "preserves the HTTP response and logs only safe metadata for status %s",
  async (status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2025-01-02T03:04:05.000Z"));
    const randomUUID = vi.fn(() => "11111111-1111-4111-8111-111111111111");
    vi.stubGlobal("crypto", { randomUUID });
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = new Response("private-response-body", {
      status,
      headers: {
        "content-type": "application/json",
        "x-request-id": "request-example",
        traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
        "set-cookie": "private-response-cookie",
        authorization: "private-response-token",
      },
    });
    const fetch = vi.fn(async () => {
      now.mockReturnValue(175);
      return response;
    });
    vi.stubGlobal("fetch", fetch);
    const abort = new AbortController();
    const request = new Request(
      "https://example.test/rpc/recruiting/listCandidates?secret=private-query",
      {
        method: "POST",
        headers: { authorization: "Bearer private-token", cookie: "private-cookie" },
        body: "private-request-body",
        signal: abort.signal,
      },
    );
    const returned = await transport(request, undefined, { context: { spaceId: "private-space" } });
    expect(fetch).toHaveBeenCalledOnce();
    expect(randomUUID).toHaveBeenCalledOnce();
    expect(returned).toBe(response);
    expect(returned.bodyUsed).toBe(false);
    const [sent, init] = fetch.mock.calls[0]! as unknown as [Request, RequestInit];
    expect(sent.url).toBe(request.url);
    expect(await sent.clone().text()).toBe("private-request-body");
    expect(init.credentials).toBe("include");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer private-token");
    expect(new Headers(init.headers).get("cookie")).toBe("private-cookie");
    expect(new Headers(init.headers).get("x-rakazo-space-id")).toBe("private-space");
    expect(new Headers(init.headers).get("x-request-id")).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(request.headers.has("x-request-id")).toBe(false);
    abort.abort();
    expect(sent.signal.aborted).toBe(true);
    if (status === 200) expect(log).not.toHaveBeenCalled();
    else {
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "RPC request failed",
        JSON.stringify({
          method: "POST",
          pathname: "/rpc/recruiting/listCandidates",
          status: 503,
          contentType: "application/json",
          timestamp: "2025-01-02T03:04:05.000Z",
          durationMs: 75,
          "sent-x-request-id": "11111111-1111-4111-8111-111111111111",
          "x-request-id": "request-example",
          traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
        }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    }
  },
);

it("preserves a caller request ID when the response has no correlation headers", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const randomUUID = vi.fn();
  vi.stubGlobal("crypto", { randomUUID });
  const response = new Response("private-response-body", { status: 503 });
  const fetch = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetch);
  const request = new Request("https://example.test/rpc/recruiting/getWorkspace", {
    method: "POST",
    headers: { "X-Request-ID": "caller-request-id" },
    body: "private-request-body",
  });

  expect(await transport(request, undefined, { context: {} })).toBe(response);
  expect(fetch).toHaveBeenCalledOnce();
  expect(randomUUID).not.toHaveBeenCalled();
  const [, init] = fetch.mock.calls[0]! as unknown as [Request, RequestInit];
  expect(new Headers(init.headers).get("x-request-id")).toBe("caller-request-id");
  expect(response.bodyUsed).toBe(false);
  expect(log).toHaveBeenCalledOnce();
  expect(log.mock.calls[0]?.[0]).toBe("RPC request failed");
  expect(typeof log.mock.calls[0]?.[1]).toBe("string");
  expect(JSON.parse(log.mock.calls[0]![1])).toEqual({
    method: "POST",
    pathname: "/rpc/recruiting/getWorkspace",
    status: 503,
    contentType: "text/plain;charset=UTF-8",
    timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    durationMs: expect.any(Number),
    "sent-x-request-id": "caller-request-id",
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("private");
});

it("gives up on a recruiting read that never answers, so its slot frees and the page can retry", async () => {
  // Stage 12-15: one unanswered read left Interview on "Loading saved results…" for good and
  // held one of the shared read slots.
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_request: Request, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    ),
  );
  const read = transport(
    new Request("https://example.test/rpc/recruiting/schedulingConnections", {
      method: "POST",
      body: "{}",
    }),
    undefined,
    { context: {} },
  );
  const failed = expect(read).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(RECRUITING_READ_DEADLINE_MS);
  await failed;
  expect(isTransientReadError(await read.catch((error: unknown) => error))).toBe(true);
});

describe("space selection storage", () => {
  it("reports localStorage write failures without throwing", () => {
    const localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {
        throw new Error("quota exceeded");
      },
    };
    vi.stubGlobal("window", { localStorage });
    vi.stubGlobal("localStorage", localStorage);

    expect(selectSpace("space-support")).toBe(false);
    expect(() => clearSpaceSelection()).not.toThrow();
    expect(selectedSpaceId()).toBeNull();
  });

  it("treats an already-persisted selection as success when writes fail", () => {
    const localStorage = {
      getItem: (key: string) => (key === "rakazo:space-id" ? "space-support" : null),
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: vi.fn(),
    };
    vi.stubGlobal("window", { localStorage });
    vi.stubGlobal("localStorage", localStorage);

    expect(selectSpace("space-support")).toBe(true);
    expect(selectSpace("space-other")).toBe(false);
  });

  it("reports when a space selection was persisted", () => {
    const setItem = vi.fn();
    const localStorage = { getItem: () => null, setItem, removeItem: vi.fn() };
    vi.stubGlobal("window", { localStorage });
    vi.stubGlobal("localStorage", localStorage);

    expect(selectSpace("space-support")).toBe(true);
    expect(setItem).toHaveBeenCalledWith("rakazo:space-id", "space-support");
  });
});

describe("recruiting read budget", () => {
  it("treats recruiting reads, not writes or other routes, as budgeted", () => {
    expect(isRecruitingRead("/rpc/recruiting/roleCandidates")).toBe(true);
    expect(isRecruitingRead("/rpc/recruiting/reminders/list")).toBe(true);
    expect(isRecruitingRead("/rpc/recruiting/setCandidateShortlist")).toBe(false);
    expect(isRecruitingRead("/rpc/recruiting/reminders/update")).toBe(false);
    expect(isRecruitingRead("/rpc/threads/get")).toBe(false);
  });

  it("keeps at most the limit in flight and skips a request aborted while waiting", async () => {
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    const call = () =>
      new Promise<void>((resolve) => {
        active += 1;
        peak = Math.max(peak, active);
        releases.push(() => {
          active -= 1;
          resolve();
        });
      });
    const abort = new AbortController();
    const started = vi.fn(call);
    const runs = Array.from({ length: RECRUITING_READ_LIMIT + 2 }, (_, index) =>
      withRecruitingReadSlot(index === RECRUITING_READ_LIMIT ? abort.signal : undefined, started),
    );
    await Promise.resolve();
    expect(started).toHaveBeenCalledTimes(RECRUITING_READ_LIMIT);
    abort.abort();
    await expect(runs[RECRUITING_READ_LIMIT]).rejects.toBeDefined();
    while (releases.length) {
      releases.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all(runs.filter((_, index) => index !== RECRUITING_READ_LIMIT));
    expect(started).toHaveBeenCalledTimes(RECRUITING_READ_LIMIT + 1);
    expect(peak).toBe(RECRUITING_READ_LIMIT);
  });

  it("starts the open page's reads at once, without waiting behind background reads", async () => {
    // Stage 12-11 round AS: the Results rows read left the browser only after crmData, roleCandidates,
    // the inbox summary and the work estimate freed a slot (4.4-6.3 s to rows).
    const releases: Array<() => void> = [];
    const order: string[] = [];
    const call = (name: string) => () =>
      new Promise<void>((resolve) => {
        order.push(name);
        releases.push(resolve);
      });
    const background = Array.from({ length: RECRUITING_READ_LIMIT + 1 }, (_, index) =>
      withRecruitingReadSlot(undefined, call(`background-${index}`)),
    );
    const page = withRecruitingReadSlot(undefined, call("page"), true);
    await Promise.resolve();
    expect(order).toHaveLength(RECRUITING_READ_LIMIT + 1);
    expect(order.at(-1)).toBe("page");
    // The page read still holds a slot: the waiting background read starts only when two finish.
    releases.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toHaveLength(RECRUITING_READ_LIMIT + 1);
    while (releases.length) {
      releases.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all([...background, page]);
    expect(order.at(-1)).toBe(`background-${RECRUITING_READ_LIMIT}`);
  });
});
