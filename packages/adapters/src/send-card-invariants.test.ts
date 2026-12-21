import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@rakazo/domain/conversations", () => ({
  appendEventInTransaction: vi.fn(async () => undefined),
}));

import { adoptCardConfirmation, sendRequestHash } from "./send-confirmation.js";

const REQUEST = { to: "ada@example.test", subject: "Backend role", body: "Hello Ada" };
const LANE = { spaceId: "space-1", threadId: "thread-1", botId: "bot-1", userId: "user-1" };

describe("send card invariants", () => {
  it("an old card cannot authorize an edited draft, and a replay does not send twice", async () => {
    const updates: unknown[] = [];
    const hash = sendRequestHash(REQUEST);
    const effect = {
      id: "effect-1",
      idempotencyKey: "effect-1",
      kind: "send_email",
      status: "intended",
      request: REQUEST,
      result: { cardConfirmation: { runId: "run-1", messageId: "msg-1" } },
    };
    const card = {
      id: "card-1",
      seq: 1,
      runId: "run-0",
      threadId: LANE.threadId,
      role: "bot",
      blocks: [
        {
          kind: "ask",
          text: "Send this email?",
          approvalEffectId: effect.id,
          approvalEvidenceHash: hash,
          status: "pending",
          actions: [
            { id: "allow", label: "Send" },
            { id: "deny", label: "Not now" },
          ],
        },
      ],
    };
    const yes = {
      id: "msg-1",
      seq: 2,
      threadId: LANE.threadId,
      role: "user",
      botId: null,
      externalTranscriptFor: null,
    };
    const tx = {
      $queryRaw: async () => [],
      externalEffect: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === effect.id ? effect : null,
        update: async ({ data }: { data: { status: string; result: unknown } }) => {
          updates.push(data);
          effect.status = data.status;
          effect.result = data.result as typeof effect.result;
          return effect;
        },
      },
      message: {
        findFirst: async ({ where }: { where: { id?: string; role?: string } }) => {
          if (where.id) return where.id === yes.id ? yes : null;
          return where.role === "bot" ? card : null;
        },
        update: async () => card,
      },
    };
    const prisma = {
      $transaction: async (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    };
    const adopt = (request: unknown) =>
      adoptCardConfirmation(prisma as never, {
        ...LANE,
        runId: "run-1",
        confirmation: { card: effect.id, message: yes.id },
        toolName: "send_email",
        request,
      });

    expect(await adopt({ ...REQUEST, subject: "Edited subject" })).toEqual({
      refused: "arguments_differ",
    });
    expect(updates).toEqual([]);

    expect(await adopt(REQUEST)).toMatchObject({ effect: { id: effect.id, status: "approved" } });
    expect(updates).toHaveLength(1);
    expect(await adopt(REQUEST)).toEqual({ refused: "used" });
    expect(updates).toHaveLength(1);
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});
