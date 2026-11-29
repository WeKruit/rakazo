import { describe, expect, it } from "vitest";
import { addressTypedInConversation } from "./named-address.js";

const said = (text: string) => ({
  message: {
    findMany: async () => [
      {
        blocks: [{ kind: "text", text }],
        threadId: "thread-1",
        thread: { spaceId: "space-1", userId: "user-1" },
      },
    ],
  },
});

describe("addressTypedInConversation", () => {
  // Branch play 11-28, candidate-conversation: "ethan@…、ada@…" read Ada's address as "、ada@…",
  // so her first email was refused as an address nobody wrote.
  it("reads addresses separated by CJK punctuation", async () => {
    const prisma = said("给两人发首封邮件：ethan@example.test、ada@example.test。");
    for (const email of ["ethan@example.test", "ada@example.test"])
      await expect(addressTypedInConversation(prisma as never, "run-1", email)).resolves.toBe(true);
  });
});
