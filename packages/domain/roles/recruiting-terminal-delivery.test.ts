import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../db/src/client.js";
import { nextTerminalDeliveryKey } from "./recruiting-terminal-delivery.js";

const scope = { threadId: "t", userId: "u", spaceId: "s", botId: "b" };
const start = Date.parse("2026-12-10T00:00:00Z");

function tx(last: Record<string, unknown>) {
  return {
    $queryRaw: vi.fn(async () => [last]),
    run: { findFirst: vi.fn(async () => null) },
  } as unknown as Prisma.TransactionClient;
}

describe("nextTerminalDeliveryKey", () => {
  it("a notice the role received is not sent again, however long the request stays short", async () => {
    // Stage 12-07..12-10: a completed notice was re-sent every ~6 h while the request was short;
    // each wake rewrote a 200k-token context for the role to answer "nothing has changed".
    const delivered = tx({
      id: "input",
      attempts: 1,
      status: "completed",
      completedAt: new Date(start),
      modelId: "m",
      modelProvider: "anthropic",
      wakeKey: "k",
      blocked: false,
      stopKind: null,
    });
    const later = new Date(start + 24 * 60 * 60_000);
    expect(await nextTerminalDeliveryKey(delivered, scope, "k", later, new Date(start))).toBeNull();
  });

  it("a failed delivery is offered again after its backoff", async () => {
    const failed = tx({
      id: "input",
      attempts: 1,
      status: "failed",
      completedAt: new Date(start),
      modelId: "m",
      modelProvider: "anthropic",
      wakeKey: "k",
      blocked: false,
      stopKind: null,
    });
    expect(
      await nextTerminalDeliveryKey(failed, scope, "k", new Date(start + 60_000), new Date(start)),
    ).toBeUndefined();
    expect(
      await nextTerminalDeliveryKey(failed, scope, "k", new Date(start + 180_000), new Date(start)),
    ).toBe("k:retry:input");
  });
});
