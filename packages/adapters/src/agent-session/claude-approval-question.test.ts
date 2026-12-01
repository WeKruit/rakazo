import { describe, expect, it, vi } from "vitest";
import { questionBesideClaudeApproval } from "./claude-approval-question.js";
import { readOnlyClaudeTurn } from "./claude-read-only.js";

vi.mock("./claude-read-only.js", () => ({ readOnlyClaudeTurn: vi.fn() }));
vi.mock("./room-catchup.js", () => ({
  prismaCatchupSource: vi.fn(),
  roomCatchup: vi.fn(async () => ({ messages: [] })),
}));

describe("the product's authority after the read-only card turn", () => {
  it.each([
    ["ANSWER\nAbout eight weeks.", { kind: "reply", text: "About eight weeks.", uuid: "result" }],
    ["CONTINUE", { kind: "action", approveUnchanged: false }],
    ["APPROVE", { kind: "action", approveUnchanged: true }],
  ] as const)(
    "only an explicit unchanged approval can enter typed send confirmation",
    async (text, expected) => {
      vi.mocked(readOnlyClaudeTurn).mockResolvedValue({ uuid: "result", text });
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
  it("keeps an ambiguous model result from issuing a decision", async () => {
    vi.mocked(readOnlyClaudeTurn).mockResolvedValue({
      uuid: "result",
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
