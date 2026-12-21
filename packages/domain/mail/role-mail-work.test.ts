import { expect, it } from "vitest";
import { approvedOutreachWork } from "./role-mail-work.js";

const card = {
  id: "approval-1",
  kind: "mcp__gmail__send_message",
  request: {
    emails: [
      { to: ["first@example.test"], subject: "First" },
      { to: ["second@example.test"], subject: "Second" },
    ],
  },
  result: { gmailSend: true },
  effectStatus: "intended",
  cardStatus: "pending",
  answer: null,
  at: new Date(0),
};

it("reports requests for individual approval and keeps approved mail separate from confirmed sends", () => {
  expect(approvedOutreachWork(card).map((row) => [row.recipient, row.state])).toEqual([
    ["first@example.test", "approval"],
    ["second@example.test", "approval"],
  ]);
  expect(
    approvedOutreachWork({
      ...card,
      effectStatus: "approved",
      cardStatus: "answered",
      answer: "allow",
    }).map((row) => row.state),
  ).toEqual(["approved", "approved"]);
  expect(
    approvedOutreachWork({
      ...card,
      effectStatus: "completed",
      cardStatus: "answered",
      answer: "allow",
      result: {
        emails: [
          {
            to: "first@example.test",
            status: "sent",
            result: {
              structuredContent: {
                to: "first@example.test",
                sent: true,
                messageId: "actual-provider-id",
              },
            },
          },
          { to: "second@example.test", status: "unknown" },
        ],
      },
    }).map((row) => row.state),
  ).toEqual(["sent", "unconfirmed"]);
  expect(approvedOutreachWork({ ...card, cardStatus: "expired" }).map((row) => row.state)).toEqual([
    "closed",
    "closed",
  ]);
});

it("keeps a pending card off sent even when a receipt is already stored, and matches address case", () => {
  const pendingReceipt = approvedOutreachWork({
    ...card,
    request: { emails: [{ to: ["Admin1@wekruit.com"], subject: "Hello" }] },
    result: {
      emails: [
        {
          to: "Admin1@wekruit.com",
          status: "sent",
          result: {
            structuredContent: { to: "Admin1@wekruit.com", sent: true, messageId: "provider-1" },
          },
        },
      ],
    },
  });
  expect(pendingReceipt).toEqual([
    expect.objectContaining({ recipient: "admin1@wekruit.com", state: "approval" }),
  ]);
  expect(
    approvedOutreachWork({
      ...card,
      request: { emails: [{ to: ["Admin1@wekruit.com"], subject: "Hello" }] },
      effectStatus: "completed",
      cardStatus: "answered",
      answer: "allow",
      result: {
        emails: [
          {
            to: "Admin1@wekruit.com",
            status: "sent",
            result: {
              structuredContent: { to: "Admin1@wekruit.com", sent: true, messageId: "provider-1" },
            },
          },
        ],
      },
    }).map((row) => [row.recipient, row.state]),
  ).toEqual([["admin1@wekruit.com", "sent"]]);
});
