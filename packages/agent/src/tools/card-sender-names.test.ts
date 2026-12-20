import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { senderNames, showSenderNames } from "./card-sender-names.js";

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

it("gives the agent sender names in place of the account's addresses and maps a name back for the tool", async () => {
  const prisma = {
    recruitingSendingMailbox: {
      findMany: vi.fn(async () => [
        { email: "liu@scale.test", displayName: "Alex Morgan" },
        { email: "liu@scale2.test", displayName: "Sam Lee" },
        { email: "sam@scale2.test", displayName: "Sam Lee" },
      ]),
    },
  } as unknown as PrismaClient;
  const names = (await senderNames(prisma, { userId: "u", spaceId: "s" }))!;
  expect(names.shown('{"eaccount":"LIU@scale.test","to":"ada@x.test"}')).toBe(
    '{"eaccount":"Alex Morgan","to":"ada@x.test"}',
  );
  // One mailbox with that name: its address; several: left out, so the tool picks the role's own.
  expect(names.addresses({ eaccount: "Alex Morgan", to: "Alex Morgan" })).toEqual({
    eaccount: "liu@scale.test",
    to: "Alex Morgan",
  });
  expect(names.addresses({ eaccount: "Sam Lee", body: "x" })).toEqual({ body: "x" });
});
