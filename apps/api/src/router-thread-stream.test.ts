import { createRouterClient } from "@orpc/server";
import type { Actor, ProductEvent } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter, HEARTBEAT_MS, SESSION_RECHECK_MS } from "./router.js";

describe("thread stream authorization", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function threadStream() {
    vi.useFakeTimers();
    const queued: ProductEvent[] = [];
    let waiting: ((result: IteratorResult<ProductEvent>) => void) | undefined;
    const follow = {
      next: () =>
        queued.length > 0
          ? Promise.resolve({ done: false as const, value: queued.shift()! })
          : new Promise<IteratorResult<ProductEvent>>((resolve) => {
              waiting = resolve;
            }),
      return: vi.fn(async () => ({ done: true as const, value: undefined })),
    };
    const emit = (seq: number, text: string, extra?: Partial<ProductEvent>) => {
      const event: ProductEvent = {
        id: `event-${seq}`,
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        seq,
        type: "thread.message.created",
        createdAt: new Date().toISOString(),
        payload: { text },
        ...extra,
      };
      if (waiting) {
        waiting({ done: false, value: event });
        waiting = undefined;
      } else {
        queued.push(event);
      }
    };
    const grant = vi.fn();
    const prisma = {
      aiDataConsent: { findUnique: grant },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          thread: { id: "thread-1" },
          computer: null,
        }),
      },
      run: {
        findUnique: vi.fn().mockResolvedValue({ trigger: "bot_message" }),
      },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      events: { follow: vi.fn(() => follow) },
      env: { webOrigin: "http://127.0.0.1:5173", screenProxySecret: "fake-test-secret" },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const stillAuthorized = vi.fn().mockResolvedValue(true);
    const client = createRouterClient(createRouter(deps), {
      context: { actor, stillAuthorized },
    });
    return { client, emit, follow, stillAuthorized, grant };
  }

  it("rechecks Tab consent on replay without dropping cards or the next authorized hint", async () => {
    const { client, emit, grant } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });
    grant
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("consent unavailable"))
      .mockResolvedValueOnce({ version: AI_DISCLOSURE_VERSION, grantedAt: new Date(3000) })
      .mockResolvedValueOnce({ version: AI_DISCLOSURE_VERSION, grantedAt: new Date(1000) });
    const hint = { type: "thread.suggestion", createdAt: new Date(2000).toISOString() } as const;
    for (const seq of [1, 2, 3]) emit(seq, "Old hint", hint);
    emit(4, "", { type: "thread.suggestion", payload: { card: true, text: "Remote" } });
    emit(5, "Current hint", hint);
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 4 } });
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 5 } });
    expect(grant).toHaveBeenCalledTimes(4);
    await stream.return?.();
  });

  it("stops delivering a busy thread once the session is revoked", async () => {
    const { client, emit, follow, stillAuthorized } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });

    emit(1, "before");
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 1 } });
    expect(stillAuthorized).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + SESSION_RECHECK_MS);
    emit(2, "still signed in");
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 2 } });
    expect(stillAuthorized).toHaveBeenCalledTimes(1);

    stillAuthorized.mockResolvedValue(false);
    vi.setSystemTime(Date.now() + SESSION_RECHECK_MS);
    emit(3, "after revocation");
    await expect(stream.next()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(follow.return).toHaveBeenCalled();
  });

  it("ends an idle stream at its next heartbeat once the session is revoked", async () => {
    const { client, follow, stillAuthorized } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });

    stillAuthorized.mockResolvedValue(false);
    const ended = expect(stream.next()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    await ended;
    expect(follow.return).toHaveBeenCalled();
  });

  it("re-checks authorization before skipping filtered peer events", async () => {
    const { client, emit, follow, stillAuthorized } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });

    emit(1, "before");
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 1 } });
    expect(stillAuthorized).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + SESSION_RECHECK_MS);
    stillAuthorized.mockResolvedValue(false);
    emit(2, "hidden", { type: "thread.progress", runId: "run-peer", payload: {} });
    const pending = stream.next();
    const outcome = await Promise.race([
      pending.then(
        () => "yielded" as const,
        () => "rejected" as const,
      ),
      (async () => {
        for (let step = 0; step < 30; step++) {
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(0);
        }
        return "still-open" as const;
      })(),
    ]);
    expect(outcome).toBe("rejected");
    await expect(pending).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(stillAuthorized).toHaveBeenCalledTimes(1);
    expect(follow.return).toHaveBeenCalled();
  });
});
