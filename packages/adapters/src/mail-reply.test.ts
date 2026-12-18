import type { AdapterContext, ConnectorEvent, ConnectorProvider } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  gmailReplyRoute,
  mailReplyFromAnchor,
  mailReplyFromKnownAnchor,
  mailReplyOutcome,
  readGmailReplyCard,
} from "./mail-reply.js";
import {
  openQuestionsForEmail,
  takeOpenQuestions,
  withOpenQuestions,
  withoutOpenQuestions,
} from "./reply-open-questions.js";

const context = {
  userId: "owner",
  spaceId: "space",
  operationId: "operation",
  traceId: "trace",
  signal: new AbortController().signal,
  connectedConnections: [
    {
      id: "connection",
      connectorId: "composio",
      externalId: "gmail",
      displayName: "Gmail",
      providerRef: "account-1",
    },
  ],
} satisfies AdapterContext;
const route = {
  connectorId: "composio",
  resourceId: "connection",
  resourceRevision: "account-1",
  toolName: "GMAIL_REPLY_TO_THREAD",
};
const args = {
  thread_id: "gmail-thread",
  recipient_email: "candidate@example.test",
  message_body: "The supplied draft",
  user_id: "me",
  cc: [],
};
const connector = (email = "mailbox@example.test") =>
  ({
    execute: vi.fn(async function* (call: { tool: string }): AsyncGenerator<ConnectorEvent> {
      yield {
        type: "result",
        data: {
          data:
            call.tool === "GMAIL_GET_PROFILE"
              ? { emailAddress: email }
              : {
                  messages: [
                    {
                      messageId: "original",
                      sender: "Candidate <candidate@example.test>",
                      to: ["mailbox@example.test"],
                      subject: "Original subject",
                      messageText: "I already sent my résumé. Thursday works for me.",
                    },
                  ],
                },
        },
      };
    }),
  }) as unknown as ConnectorProvider;
describe("mail reply provenance", () => {
  it("pins Gmail to the existing concrete account and rejects changed or ambiguous accounts", () => {
    expect(gmailReplyRoute(route, context)).toEqual(route);
    expect(() => gmailReplyRoute({ ...route, resourceRevision: "old-account" }, context)).toThrow();
    expect(() =>
      gmailReplyRoute(
        { connectorId: "composio", toolName: "GMAIL_REPLY_TO_THREAD" },
        {
          ...context,
          connectedConnections: [
            ...context.connectedConnections,
            { ...context.connectedConnections[0]!, id: "second", providerRef: "account-2" },
          ],
        },
      ),
    ).toThrow();
  });
  it("reads the actual Gmail profile and exact anchor again before dispatch", async () => {
    const draft = await readGmailReplyCard(
      connector(" MAILBOX@EXAMPLE.TEST "),
      route,
      args,
      context,
    );
    expect(draft).toMatchObject({
      from: "mailbox@example.test",
      to: ["candidate@example.test"],
      body: args.message_body,
      inReplyTo: {
        emailId: "original",
        sourceId: "connection",
        threadId: "gmail-thread",
        receivedContent: {
          text: "I already sent my résumé. Thursday works for me.",
          isSnippet: false,
        },
      },
      status: "needs_approval",
    });
    await expect(
      readGmailReplyCard(connector("changed@example.test"), route, args, context, draft),
    ).rejects.toThrow();
    await expect(
      readGmailReplyCard(connector(), route, args, context, {
        ...draft,
        inReplyTo: { ...draft.inReplyTo, emailId: "another-anchor" },
      }),
    ).rejects.toThrow();
  });
  it("finds the candidate's email when their address differs only in letter case", async () => {
    const draft = await readGmailReplyCard(
      connector(),
      route,
      { ...args, recipient_email: "Candidate@Example.test" },
      context,
    );
    expect(draft.inReplyTo.emailId).toBe("original");
    await expect(
      readGmailReplyCard(
        connector(),
        route,
        { ...args, recipient_email: "CANDIDATE@example.test" },
        context,
        draft,
      ),
    ).resolves.toMatchObject({ inReplyTo: { emailId: "original" } });
  });
  it("indexes the exact incoming Gmail message from the account that read it before providing the Inbox link", async () => {
    const observed = vi.fn(async () => {});
    const draft = await readGmailReplyCard(connector(), route, args, context, undefined, observed);
    expect(observed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sourceId: "connection",
        providerMessageId: "original",
        providerThreadId: "gmail-thread",
        eaccount: "mailbox@example.test",
        direction: "received",
        snippet: false,
        body: "I already sent my résumé. Thursday works for me.",
      }),
    );
    expect(draft.inReplyTo.inboxKey).toBe(
      JSON.stringify(["connection", null, "mailbox@example.test", "gmail-thread"]),
    );
    await expect(
      readGmailReplyCard(
        connector(),
        { ...route, resourceId: "other-account" },
        args,
        context,
        draft,
      ),
    ).rejects.toThrow(/changed/);
    await expect(
      readGmailReplyCard(connector(), route, args, context, undefined, async () => {
        throw new Error("The message belongs to another role");
      }),
    ).rejects.toThrow(/another role/);
  });
  // Branch play 11-29, candidate-long-conversation: an id copied with one character dropped was
  // told only "The original email is unavailable." and retried three times unchanged.
  it("names an id that matched no email and the emails the role received in that mailbox", async () => {
    const findMany = vi.fn(async () => [
      {
        email: {
          id: "source:76af4844-4928-4782-ab12-549d3b056c90",
          sender: "mia@example.test",
          date: "2026-11-29T12:54:15.350Z",
        },
      },
    ]);
    await expect(
      mailReplyFromKnownAnchor(
        { recruitingInboxMessage: { findMany } } as never,
        { connectorId: "mcp", resourceId: "source", toolName: "native_instantly_reply_to_email" },
        { reply_to_uuid: "76af4844-4928-4782-ab12-5493d056c90", body: { text: "Hi" } },
        {},
        "role",
      ),
    ).rejects.toThrow(
      'No email in this mailbox has the id "76af4844-4928-4782-ab12-5493d056c90". Emails this role received there, newest first: 76af4844-4928-4782-ab12-549d3b056c90 (from mia@example.test, 2026-11-29T12:54:15.350Z).',
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { roleId: "role", sourceId: "source", direction: "received" },
      }),
    );
  });
  it("rejects an email with no single correspondent before opening a card and identifies received messages in the same role and thread", async () => {
    const native = {
      connectorId: "mcp",
      resourceId: "source",
      toolName: "native_instantly_reply_to_email",
    };
    const outgoing = {
      id: "outgoing",
      eaccount: "team@example.test",
      from_address_email: "TEAM@example.test",
      to_address_email_list: "candidate@example.test, other@example.test",
      thread_id: "conversation",
      ue_type: 3,
    };
    const findMany = vi.fn(async () => [
      { email: { id: "source:incoming", sender: "candidate@example.test", date: "2026-11-30" } },
    ]);
    await expect(
      mailReplyFromKnownAnchor(
        { recruitingInboxMessage: { findMany } } as never,
        native,
        { reply_to_uuid: outgoing.id },
        outgoing,
        "role",
      ),
    ).rejects.toThrow(/outgoing.*one person's thread.*incoming/is);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          roleId: "role",
          sourceId: "source",
          direction: "received",
          threadKey: JSON.stringify(["source", null, outgoing.eaccount, "conversation"]),
        },
      }),
    );
  });

  it("addresses a follow-up on the mailbox's own email to the one person it went to", () => {
    const draft = mailReplyFromAnchor(
      { connectorId: "mcp", resourceId: "source", toolName: "native_instantly_reply_to_email" },
      { reply_to_uuid: "outgoing", body: { text: "Add me on WeChat" } },
      {
        id: "outgoing",
        eaccount: "team@example.test",
        from_address_email: "team@example.test",
        to_address_email_list: "Candidate@example.test",
        thread_id: "conversation",
        ue_type: 1,
      },
    );
    expect(draft.to).toEqual(["candidate@example.test"]);
    expect(draft.from).toBe("team@example.test");
    expect(draft.inReplyTo.direction).toBe("sent");
  });

  it("retains actual native mailbox/recipient/body/Cc and derives only the exact Inbox identity", () => {
    const draft = mailReplyFromAnchor(
      { connectorId: "mcp", resourceId: "source", toolName: "native_instantly_reply_to_email" },
      {
        reply_to_uuid: "email",
        eaccount: " sender@EXAMPLE.TEST ",
        body: { text: "Full draft" },
        cc_address_email_list: "copy@example.test",
      },
      {
        id: "email",
        eaccount: "sender@example.test",
        from_address_email: "candidate@example.test",
        subject: "Original",
        content_preview: "Only the provider preview is available",
        organization_id: "20000000-0000-4000-8000-000000000001",
        thread_id: "provider-thread",
      },
    );
    expect(draft).toMatchObject({
      from: "sender@example.test",
      to: ["candidate@example.test"],
      cc: ["copy@example.test"],
      body: "Full draft",
      inReplyTo: {
        emailId: "email",
        direction: "received",
        receivedContent: { text: "Only the provider preview is available", isSnippet: true },
        inboxKey: JSON.stringify(["source", null, "sender@example.test", "provider-thread"]),
      },
    });
  });
});

it("reports the recorded card outcome rather than inventing missing or unconfirmed cards", () => {
  expect(mailReplyOutcome({ status: "discarded" })).toContain("reply card was created");
  expect(mailReplyOutcome({ status: "failed" })).toContain("definite send failure");
  expect(mailReplyOutcome({ status: "unknown" })).toContain("whether it was sent is not known yet");
});

// A candidate's question nothing the recruiter said or saved answers goes to the recruiter on the
// reply card (E37): the model lists it, code only carries the list and never guesses an answer.
describe("a candidate question the agent cannot answer", () => {
  const draft = {
    from: "mailbox@example.test",
    to: ["candidate@example.test"],
    cc: [],
    bcc: [],
    subject: "Re: Role",
    body: "Thanks for asking.",
    inReplyTo: {
      emailId: "email-1",
      sourceId: "connection",
      threadId: "thread",
      subject: "Role",
      sender: "candidate@example.test",
    },
    status: "needs_approval" as const,
    sentAt: null,
  };

  it("is a required field of every reply tool and never reaches the mail service", () => {
    const schema = withOpenQuestions({
      type: "object",
      properties: { body: {} },
      required: ["body"],
    });
    expect(schema.required).toEqual([
      "body",
      "open_questions",
      "instructions_to_assistant",
      "reply_options",
    ]);
    expect(withoutOpenQuestions(schema).required).toEqual(["body"]);
    expect(
      takeOpenQuestions({ body: "Hi", open_questions: ["Is relocation paid?", " ", 3] }),
    ).toEqual({ args: { body: "Hi" }, open: ["Is relocation paid?"] });
    expect(
      takeOpenQuestions({ body: "Hi", open_questions: [], instructions_to_assistant: " Copy x " }),
    ).toEqual({ args: { body: "Hi" }, open: [], instructions: "Copy x" });
    expect(
      takeOpenQuestions({ body: "Hi", open_questions: [], instructions_to_assistant: null }),
    ).toEqual({ args: { body: "Hi" }, open: [] });
    const options = [
      { label: "Name the client", body: "The firm is Example." },
      { label: "Keep it unnamed", body: "I can share the firm on a call." },
    ];
    expect(withoutOpenQuestions(schema).properties).toEqual({ body: {} });
    expect(takeOpenQuestions({ body: "Hi", open_questions: [], reply_options: options })).toEqual({
      args: { body: "Hi" },
      open: [],
      options,
    });
    expect(() =>
      takeOpenQuestions({ body: "Hi", open_questions: [], reply_options: [options[0]] }),
    ).toThrow("Nothing was sent");
  });

  it("stays listed for the recruiter across every card for that email", async () => {
    const findMany = vi.fn().mockResolvedValue([
      { result: { mailReplyApproval: { ...draft, openQuestions: ["What is the client?"] } } },
      {
        result: {
          mailReplyApproval: {
            ...draft,
            inReplyTo: { ...draft.inReplyTo, emailId: "another-email" },
            openQuestions: ["Unrelated"],
          },
        },
      },
    ]);
    const open = await openQuestionsForEmail({ externalEffect: { findMany } } as never, {
      spaceId: "space",
      threadId: "thread",
      draft: { ...draft, openQuestions: ["Is relocation paid?"] },
    });
    expect(open).toEqual(["Is relocation paid?", "What is the client?"]);
  });
});
