import { describe, expect, it, vi } from "vitest";
import { questionBesideClaudeApproval } from "./claude-approval-question.js";
import { readRoleMailEvidence } from "./role-mail-evidence.js";
import { readOnlyClaudeTurn } from "./claude-read-only.js";

vi.mock("./role-mail-evidence.js", () => ({
  readRoleMailEvidence: vi.fn(async () => null),
}));
vi.mock("./claude-read-only.js", () => ({ readOnlyClaudeTurn: vi.fn() }));
vi.mock("./room-catchup.js", () => ({
  prismaCatchupSource: vi.fn(),
  roomCatchup: vi.fn(async () => ({ messages: [] })),
}));

describe("the product's authority after the read-only card turn", () => {
  it.each([
    [
      "ANSWER\nAbout eight weeks.",
      {
        kind: "reply",
        text: "About eight weeks.",
        uuid: "00000000-0000-4000-8000-000000000001",
      },
    ],
    ["REPLACE_BODY", { kind: "action", approveUnchanged: false, replacementBody: true }],
    [
      "CONTINUE",
      { kind: "action", approveUnchanged: false, uuid: "00000000-0000-4000-8000-000000000001" },
    ],
    [
      "ANSWER\nCONTINUE",
      { kind: "action", approveUnchanged: false, uuid: "00000000-0000-4000-8000-000000000001" },
    ],
    [
      "APPROVE",
      { kind: "action", approveUnchanged: true, uuid: "00000000-0000-4000-8000-000000000001" },
    ],
  ] as const)(
    "only an explicit unchanged approval can enter typed send confirmation",
    async (text, expected) => {
      vi.mocked(readOnlyClaudeTurn).mockResolvedValue({
        uuid: "00000000-0000-4000-8000-000000000001",
        text,
      });
      expect(
        await questionBesideClaudeApproval(
          {} as never,
          {} as never,
          { messageId: "human", text: "message" },
          {} as never,
        ),
      ).toEqual(expected);
    },
  );
  it("gives the isolated answer all three verified senders and original texts", async () => {
    const messages = ["Riley", "Alex", "Kira"].map((name) => ({
      at: "2026-12-01T17:45:00Z",
      direction: "received" as const,
      from: name + "@example.test",
      to: ["recruiter@example.test"],
      subject: "Re: Role",
      text: "My answer, " + name,
      textIsExcerpt: false,
    }));
    const inbox = {
      scope: "stored role inbox" as const,
      asOf: "2026-12-01T17:46:00Z",
      messages,
      hasEarlierMessages: false,
    };
    vi.mocked(readRoleMailEvidence).mockResolvedValueOnce(inbox as never);
    vi.mocked(readOnlyClaudeTurn).mockResolvedValue({
      uuid: "00000000-0000-4000-8000-000000000002",
      text: "ANSWER\nThree people replied.",
    });
    await questionBesideClaudeApproval(
      {} as never,
      {} as never,
      { messageId: "id", text: "Who replied?" },
      {} as never,
    );
    expect(readOnlyClaudeTurn).toHaveBeenLastCalledWith(
      {},
      expect.stringContaining("quote each available original verbatim"),
      expect.objectContaining({ roleInbox: inbox }),
    );
  });
  it("marks unavailable role mail as unverified in an informational answer", async () => {
    vi.mocked(readRoleMailEvidence).mockRejectedValueOnce(new Error("mail read unavailable"));
    vi.mocked(readOnlyClaudeTurn).mockResolvedValue({
      uuid: "00000000-0000-4000-8000-000000000002",
      text: "ANSWER\nI can't verify who replied.",
    });
    const key = { threadId: "role" } as never;
    await questionBesideClaudeApproval(
      {} as never,
      key,
      { messageId: "id", text: "Who replied?" },
      {} as never,
    );
    expect(readRoleMailEvidence).toHaveBeenCalledWith({}, key);
    expect(readOnlyClaudeTurn).toHaveBeenLastCalledWith(
      {},
      expect.stringContaining("never infer"),
      expect.objectContaining({ roleInbox: { unavailable: true } }),
    );
  });
  it("keeps an ambiguous model result from issuing a decision", async () => {
    vi.mocked(readOnlyClaudeTurn).mockResolvedValue({
      uuid: "00000000-0000-4000-8000-000000000001",
      text: "Maybe they approved",
    });
    await expect(
      questionBesideClaudeApproval(
        {} as never,
        {} as never,
        { messageId: "human", text: "message" },
        {} as never,
      ),
    ).rejects.toThrow("identify how to handle");
  });
});
