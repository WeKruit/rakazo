import { describe, expect, it, vi } from "vitest";
import type { DelegateWorkContext } from "./delegate-work.js";
import { delegateWork } from "./delegate-work.js";

describe("delegateWork new_role", () => {
  // Branch play 11-28 14:43 (send-which-role): "发封邮件，聊聊机会" opened a role named 「机会洽谈」.
  it("opens no role without what the recruiter gave to open it", async () => {
    const ctx = {
      groupId: "recruiting-global-1",
      visible: (text: string) => text,
      redact: (text: string) => text,
    } as unknown as DelegateWorkContext;
    await expect(delegateWork(ctx, { new_role: "机会洽谈" })).resolves.toEqual({
      error:
        "Not opened: a role opens only when the recruiter confirmed opening it or asked to open one (opens_because).",
    });
    await expect(
      delegateWork(ctx, { new_role: "机会洽谈", opens_because: "a guess" }),
    ).resolves.toMatchObject({ error: expect.stringContaining("Not opened") });
  });

  // Free play 11-28 (one-off-email): after 「不建岗位，直接给 Wei Zhang 写邮件」 a role opened with
  // opens_because recruiter_asked_to_open; the reason must cite the recruiter's own words.
  it("opens no role whose reason cites words the recruiter never wrote", async () => {
    const ctx = {
      groupId: "recruiting-global-1",
      visible: (text: string) => text,
      redact: (text: string) => text,
      words: "不建岗位，直接给 Wei Zhang 写邮件",
      run: { threadId: "t-global" },
      deps: { prisma: {} },
    } as unknown as DelegateWorkContext;
    for (const recruiter_words of [undefined, "开一个纽约 fintech 岗位"])
      await expect(
        delegateWork(ctx, {
          new_role: "纽约 fintech 岗位",
          opens_because: "recruiter_asked_to_open",
          recruiter_words,
        }),
      ).resolves.toMatchObject({ error: expect.stringContaining("recruiter_words") });
  });
});

vi.mock("./bot-messages.js", () => ({ messageBot: vi.fn(async () => ({ ok: true, replayed: true })) }));
vi.mock("./role-start.js", async (actual) => ({
  ...(await actual<typeof import("./role-start.js")>()),
  roleOpenedFromLatestMessage: vi.fn(async () => false),
  latestRecruiterFiles: vi.fn(async () => []),
  earlierRecruiterWords: vi.fn(async () => []),
}));

describe("delegateWork to an open role", () => {
  // Free play 11-28 (stop-after-approve): woken by the role's answer, Kruit gave the same message
  // again and its turn ended, so the answer was never passed on.
  it("says a message the role already received was given, without ending the turn", async () => {
    const showRoleCard = vi.fn(async () => undefined);
    const ctx = {
      groupId: "recruiting-global-1",
      visible: (text: string) => text,
      redact: (text: string) => text,
      words: "发出了吗",
      deliveryKey: "recruiter-words:m1",
      given: new Set<string>(),
      overruled: new Set<string>(),
      bot: { id: "main", name: "Main" },
      run: { id: "r", spaceId: "s", threadId: "t-global", botId: "main", userId: "u" },
      showRoleCard,
      deps: {
        prisma: {
          recruitingRole: {
            findFirst: vi.fn(async () => ({
              title: "Senior Data Engineer",
              sourceThread: { id: "t-role", groupId: "role-1" },
            })),
          },
        },
      },
    } as unknown as DelegateWorkContext;
    await expect(delegateWork(ctx, { role_id: "role-id" })).resolves.toMatchObject({
      ok: true,
      roleId: "role-id",
      groupId: "role-1",
      alreadyGiven: true,
    });
    expect(showRoleCard).not.toHaveBeenCalled();
  });
});
