import { boundDirectApprovalRequest } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { isRequestedMailReplyEdit } from "./mail-reply-edit.js";

describe("preparing the fresh card requested in chat", () => {
  const kind = "instantly__mail__reply_to_email";
  const body = "Hi Riley,\n\nCould you share your phone number?\n\nMorgan Reed";
  const args = { reply_to_uuid: "original", body: { text: "Old draft" } };
  const original = {
    kind,
    body,
    messageId: "input",
    request: boundDirectApprovalRequest(
      { connectorId: "mcp", resourceId: "mail", toolName: "native_instantly_reply_to_email" },
      args,
      "__rakazoCatalogTool",
    ),
    result: {
      cardConfirmation: { messageId: "input", runId: "edit", replacementBody: true, closed: true },
      mailReplyApproval: {
        from: "recruiter@example.test",
        to: ["riley@example.test"],
        cc: [],
        bcc: [],
        body: "Old draft",
        subject: "Re: Role",
        status: "needs_approval",
        sentAt: null,
        inReplyTo: {
          sourceId: "mail",
          emailId: "original",
          threadId: "thread",
          sender: "riley@example.test",
          subject: "Role",
        },
      },
    },
  };
  const updated = { ...args, body: { text: body }, open_questions: ["When can we talk?"] };
  it("admits only the exact replacement to a fresh review", () => {
    expect(isRequestedMailReplyEdit(original, kind, updated)).toBe(true);
    for (const candidate of [
      args,
      { ...updated, confirmed_by: { card: "existing" } },
      { ...updated, reply_to_uuid: "other" },
      { ...updated, eaccount: "other@example.test" },
      { ...updated, cc_address_email_list: "copied@example.test" },
      { ...updated, body: { text: body, html: "Other text" } },
      { ...updated, changedOption: true },
    ])
      expect(isRequestedMailReplyEdit(original, kind, candidate)).toBe(false);
    expect(isRequestedMailReplyEdit(original, "some_other_send", updated)).toBe(false);
    expect(isRequestedMailReplyEdit({ ...original, messageId: "other-human" }, kind, updated)).toBe(
      false,
    );
  });
});
