import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { showSenderNames } from "./card-sender-names.js";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

it("shows the account's sending address as its sender name everywhere on the card, keeping other addresses", async () => {
  const prisma = {
    recruitingSendingMailbox: {
      findMany: vi.fn(async () => [{ email: "liu@scale.test", displayName: "Alex Morgan" }]),
    },
  } as unknown as PrismaClient;
  const block = {
    kind: "ask",
    text: "Confirm sending the first email",
    detail: "Role: ML\nFrom: liu@scale.test\nTo: noah@wekruit.com",
    reviewedEmails: [{ to: ["noah@wekruit.com"], from: "LIU@scale.test", subject: "Hi" }],
    mailReply: { from: "liu@scale.test" },
  } as unknown as AskBlock;
  await showSenderNames(prisma, { userId: "u", spaceId: "s" }, block);
  expect(block.detail).toBe("Role: ML\nFrom: Alex Morgan\nTo: noah@wekruit.com");
  expect(block.reviewedEmails?.[0]).toMatchObject({
    from: "Alex Morgan",
    to: ["noah@wekruit.com"],
  });
  expect(block.mailReply).toMatchObject({ from: "liu@scale.test", fromName: "Alex Morgan" });
});
