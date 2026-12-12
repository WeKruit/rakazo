import { describe, expect, it, vi } from "vitest";
import {
  delegatedRequestMessage,
  newestRecruiterWords,
  otherRoleWriteRefusal,
} from "./global-role-writes.js";

function prisma(boundRoleId?: string) {
  return {
    recruitingRoleCampaign: {
      findFirst: vi.fn(async () => (boundRoleId ? { roleId: boundRoleId } : null)),
    },
    recruitingRole: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "role-1" ? { id: "role-1", title: "Senior Data Engineer — Seattle" } : null,
      ),
    },
  };
}
const actor = { spaceId: "s", userId: "u", threadId: "global" };

describe("otherRoleWriteRefusal", () => {
  it("keeps a role's conversation to its own role's campaigns (stop-after-approve, 11-20)", async () => {
    // "全停掉" in one role's conversation also paused two other roles' campaigns.
    const error = await otherRoleWriteRefusal(prisma("role-1") as never, actor, "role-2", {
      toolName: "native_instantly_pause_campaign",
      args: { campaign_id: "c-1" },
    });
    expect(error).toContain("Senior Data Engineer — Seattle");
    expect(
      await otherRoleWriteRefusal(prisma("role-1") as never, actor, "role-1", {
        toolName: "native_instantly_pause_campaign",
        args: { campaign_id: "c-1" },
      }),
    ).toBeUndefined();
    expect(
      await otherRoleWriteRefusal(prisma() as never, actor, "role-2", {
        toolName: "native_instantly_pause_campaign",
        args: { campaign_id: "one-off" },
      }),
    ).toBeUndefined();
  });
});

describe("delegatedRequestMessage", () => {
  it("carries a person saved in another role with how to reach them", () => {
    // 12-12 sample-candidate-other-role: moved to Sales Manager, the role asked the recruiter for her email.
    const message = delegatedRequestMessage("put her in Sales Manager", [], undefined, [], [], [
      { candidateKey: "contact:jing@example.test", name: "Jing Tao", email: "jing@example.test", linkedinUrl: null, roleTitle: "Product Manager" },
    ]);
    expect(message).toContain("Jing Tao, jing@example.test (saved in Product Manager)");
  });
  it("carries the recruiter's words and only the people and round they refer to", () => {
    // Staging 11-15: Kruit's brief turned "find more like the rest" into "find the next 20 people".
    const words = "3 and 10 aren't a fit, find more like the rest";
    expect(
      delegatedRequestMessage(
        words,
        [
          {
            candidateKey: "linkedin:ada",
            name: "Ada Chen",
            linkedinUrl: "https://linkedin.com/in/ada",
          },
        ],
        1,
      ),
    ).toBe(
      `The recruiter wrote, word for word:\n"${words}"\n\nPeople they refer to: Ada Chen, https://linkedin.com/in/ada.\n\nRound they refer to: round 1.`,
    );
    expect(delegatedRequestMessage("find 20 more", [])).toBe(
      'The recruiter wrote, word for word:\n"find 20 more"',
    );
  });
  it("puts the earlier messages of the request first, verbatim (branch play 11-28)", () => {
    expect(delegatedRequestMessage("改成英文", [], undefined, [], ["帮我写封邮件给 Wei"])).toBe(
      'Earlier, the recruiter wrote, word for word:\n"帮我写封邮件给 Wei"\n\nThen the recruiter wrote, word for word:\n"改成英文"',
    );
  });
});

describe("newestRecruiterWords", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 27, 10, minute));
  const thread = (rows: unknown[]) => ({ message: { findMany: vi.fn(async () => rows) } });
  it("takes a card's answer over the opening message it came after (play s165)", async () => {
    // The turn-down came as the answer to the first round's card, in the run that opened the
    // role, and the hand-off quoted the opening "找10人" as the request.
    const words = await newestRecruiterWords(
      thread([
        {
          role: "bot",
          blocks: [{ kind: "ask", status: "answered", answer: "张钰职级偏低，排除" }],
          createdAt: at(39),
          updatedAt: at(40),
        },
        {
          role: "user",
          blocks: [{ kind: "text", text: "新开岗位…找10人。" }],
          createdAt: at(38),
          updatedAt: at(38),
        },
      ]) as never,
      "t",
    );
    expect(words).toBe("张钰职级偏低，排除");
  });
  it("takes the words a request from Kruit's conversation carried, never its brief", async () => {
    const words = await newestRecruiterWords(
      thread([
        {
          role: "user",
          blocks: [
            {
              kind: "bot_message_received",
              text: "The recruiter wrote…\n\nKruit's note: next ten",
              recruiterWords: "新增里还有一堆不是Senior",
            },
          ],
          createdAt: at(55),
          updatedAt: at(55),
        },
        {
          role: "bot",
          blocks: [{ kind: "ask", status: "answered", answer: "older answer" }],
          createdAt: at(39),
          updatedAt: at(40),
        },
      ]) as never,
      "t",
    );
    expect(words).toBe("新增里还有一堆不是Senior");
  });
});
