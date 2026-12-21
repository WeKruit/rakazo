import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { reconcileRecruitingQuestions } from "./recruiting-question-nudge.js";

const appended = vi.hoisted(() => [] as { payload: Record<string, unknown> }[]);
vi.mock("@rakazo/domain/conversations", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/conversations")>()),
  appendEventInTransaction: vi.fn(
    async (_tx: unknown, event: { payload: Record<string, unknown> }) => {
      appended.push(event);
      return { seq: 8 + appended.length };
    },
  ),
}));
vi.mock("./recruiter-language.js", () => ({
  recruiterScreenLanguage: vi.fn(async () => language.current),
}));
const language = vi.hoisted(() => ({ current: undefined as "zh" | "en" | undefined }));

type CardOptions = { approval?: boolean; id?: string };

function fixture(
  options: {
    approval?: boolean;
    answered?: boolean;
    previous?: boolean;
    cards?: CardOptions[];
    role?: { id: string; title: string } | null;
  } = {},
) {
  appended.length = 0;
  language.current = undefined;
  const role =
    options.role === undefined ? { id: "role-1", title: "Staff Engineer" } : options.role;
  const cards = options.cards ?? [{ approval: options.approval }];
  const run = {
    id: "run",
    threadId: "thread",
    spaceId: "space",
    botId: "bot",
    updatedAt: new Date("2026-10-23T00:00:00Z"),
  };
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "thread" }]),
    run: { findFirst: vi.fn(async () => (options.answered ? null : { id: run.id })) },
    message: {
      findMany: vi.fn(async () =>
        cards.map((card, index) => ({
          id: card.id ?? (index ? `card-${index}` : "card"),
          blocks: [
            {
              kind: "ask",
              status: "pending",
              ...(card.approval ? { approvalEffectId: `effect-${index}` } : {}),
            },
          ],
        })),
      ),
    },
    event: { findFirst: vi.fn(async () => (options.previous ? { id: "notice" } : null)) },
    thread: {
      update: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => ({ activeRecruitingRoleId: role?.id ?? null })),
    },
  };
  const prisma = {
    run: { findMany: vi.fn(async () => [run]) },
    thread: {
      findUnique: vi.fn(async () => ({
        userId: "user",
        group: { id: "group" },
        activeRecruitingRole: role ? { title: role.title } : null,
      })),
    },
    user: {
      findUnique: vi.fn(async () => ({ email: "recruiter@example.test", emailVerified: true })),
    },
    $transaction: vi.fn(async (callback: (value: typeof tx) => unknown) => callback(tx)),
  };
  const notify = vi.fn(async () => undefined);
  return {
    tx,
    prisma,
    notify,
    deps: {
      prisma: prisma as unknown as PrismaClient,
      events: { notify } as never,
      now: new Date("2026-10-23T00:10:00Z"),
      batchSize: 100,
    },
  };
}

describe("recruiting question nudge", () => {
  it("marks the existing conversation unread once without starting work or answering", async () => {
    const f = fixture();
    await reconcileRecruitingQuestions(f.deps);
    expect(f.prisma.run.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "waiting_input",
          updatedAt: { lte: new Date("2026-10-23T00:00:00Z") },
        }),
      }),
    );
    expect(f.tx.thread.update).toHaveBeenCalledWith({
      where: { id: "thread" },
      data: { unread: true },
    });
    expect(f.notify).toHaveBeenCalledWith("thread", 9);
  });
  // E7: confirmation cards and main-chat cards got no reminder; only role questions did.
  it("records one reminder per waiting card, confirmations and main chat included, approving none", async () => {
    const f = fixture({ cards: [{ approval: true }, { id: "question" }], role: null });
    await reconcileRecruitingQuestions(f.deps);
    expect(f.prisma.run.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ thread: expect.anything() }),
      }),
    );
    expect(appended.map((event) => event.payload)).toEqual([
      { questionNudgeCardId: "card", attention: "approval", roleId: null, unread: true },
      { questionNudgeCardId: "question", attention: "question", roleId: null, unread: true },
    ]);
    expect(f.tx.thread.update).toHaveBeenCalledTimes(1);
    expect(f.notify).toHaveBeenCalledWith("thread", 10);
  });
  it("names the role on the reminder record", async () => {
    const f = fixture({ approval: true });
    await reconcileRecruitingQuestions(f.deps);
    expect(appended.map((event) => event.payload.roleId)).toEqual(["role-1"]);
  });
  it("emails a waiting confirmation in the recruiter's language under the role name", async () => {
    const f = fixture({ approval: true });
    language.current = "zh";
    const send = vi.fn(async () => undefined);
    await reconcileRecruitingQuestions({ ...f.deps, email: mailer(send) });
    expect(send).toHaveBeenCalledWith({
      to: "recruiter@example.test",
      subject: "Staff Engineer：需要你的回复",
      text: "Kruit 在等你确认。你确认之前不会发出任何内容。",
    });
  });
  it("skips a thread another transaction holds instead of waiting on it", async () => {
    const f = fixture();
    f.tx.$queryRaw.mockResolvedValueOnce([]);
    await reconcileRecruitingQuestions(f.deps);
    expect(f.tx.run.findFirst).not.toHaveBeenCalled();
    expect(f.tx.thread.update).not.toHaveBeenCalled();
  });
  it.each([{ answered: true }, { previous: true }])(
    "does not nudge an answered card or a duplicate: %j",
    async (options) => {
      const f = fixture(options);
      const send = vi.fn(async () => undefined);
      await reconcileRecruitingQuestions({ ...f.deps, email: mailer(send) });
      expect(f.tx.thread.update).not.toHaveBeenCalled();
      expect(f.notify).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("emails the verified owner once with a link to the conversation", async () => {
    const f = fixture();
    const send = vi.fn(async () => undefined);
    await reconcileRecruitingQuestions({
      ...f.deps,
      email: mailer(send),
      webOrigin: "https://app.example.test",
    });
    expect(send).toHaveBeenCalledWith({
      to: "recruiter@example.test",
      subject: "Staff Engineer: your answer is needed",
      text: "Kruit has a question before it can continue.\n\nOpen it: https://app.example.test/app/g/group",
    });
  });
  it("does not email an unverified address", async () => {
    const f = fixture();
    f.prisma.user.findUnique.mockResolvedValueOnce({
      email: "recruiter@example.test",
      emailVerified: false,
    });
    const send = vi.fn(async () => undefined);
    await reconcileRecruitingQuestions({ ...f.deps, email: mailer(send) });
    expect(send).not.toHaveBeenCalled();
  });
});

function mailer(send: TransactionalEmailProvider["send"]): TransactionalEmailProvider {
  return {
    describe: () => ({
      id: "test",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { transactional: true },
    }),
    send,
  };
}
