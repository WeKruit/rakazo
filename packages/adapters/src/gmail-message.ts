import { createHash, randomUUID } from "node:crypto";

/**
 * The raw RFC 2822 message a Gmail send posts, and the reply headers it takes from its thread.
 *
 * Gmail threads guide (developers.google.com/workspace/gmail/api/guides/threads): a reply joins
 * its thread when it names the threadId, its References and In-Reply-To follow RFC 2822, and its
 * Subject matches. RFC 2822 3.6.4: In-Reply-To is the parent's Message-ID; References is the
 * parent's References (or its single In-Reply-To id when it has none) followed by that Message-ID.
 */

/** Gmail's own HTTP answer to a request it refused or failed. */
export class GmailAnswerError extends Error {
  constructor(
    readonly status: number,
    text: string,
  ) {
    super(`Gmail answered ${status}: ${text.slice(0, 300)}`);
  }
}

/** What a reply in a thread carries from its parent message. */
export type GmailReplyHeaders = {
  mailbox?: string;
  parentMessageId?: string;
  subject: string;
  inReplyTo?: string;
  references: string[];
  threadFingerprint?: string;
};

/** RFC 2047 header text, so a non-ASCII subject arrives intact. */
function mimeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(clean)
    ? clean
    : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

/** The msg-id tokens of a Message-ID, In-Reply-To or References header value. */
const messageIds = (value: string | undefined) => value?.match(/<[^<>\s]+>/g) ?? [];

/**
 * The reply headers from a thread read with format=metadata: the parent is the thread's last
 * message that is not a draft.
 */
export function gmailReplyHeaders(
  thread: Record<string, unknown>,
  expectedThreadId: string,
): GmailReplyHeaders {
  if (thread.id !== expectedThreadId) throw new Error("Gmail did not return the reviewed thread.");
  const messages = (Array.isArray(thread.messages) ? thread.messages : []) as {
    threadId?: unknown;
    id?: unknown;
    labelIds?: unknown;
    payload?: { headers?: unknown };
  }[];
  const visible = messages.filter(
    (message) => !(Array.isArray(message.labelIds) && message.labelIds.includes("DRAFT")),
  );
  const parent = visible.at(-1);
  if (
    !parent ||
    visible.some(
      (message) =>
        typeof message.id !== "string" ||
        !message.id ||
        (message.threadId !== undefined && message.threadId !== expectedThreadId),
    )
  )
    throw new Error(
      "Gmail did not return the messages in the reply thread. Read the conversation before preparing a reply.",
    );
  const headers = Array.isArray(parent?.payload?.headers) ? parent.payload.headers : [];
  const header = (name: string) =>
    (headers as { name?: unknown; value?: unknown }[]).find(
      (entry) => typeof entry.name === "string" && entry.name.toLowerCase() === name,
    )?.value as string | undefined;
  const [id] = messageIds(header("message-id"));
  if (!id?.includes("@"))
    throw new Error(
      "The parent Gmail message has no RFC Message-ID. Read the conversation before preparing a reply.",
    );
  const earlier = messageIds(header("references"));
  const repliedTo = messageIds(header("in-reply-to"));
  const subject = (header("subject") ?? "").trim();
  return {
    // RFC 2822 3.6.5: one "Re: " before the parent's subject, never a second one.
    subject: subject.slice(0, 3).toLowerCase() === "re:" ? subject : `Re: ${subject}`.trim(),
    inReplyTo: id,
    parentMessageId: String(parent.id),
    threadFingerprint: createHash("sha256")
      .update(JSON.stringify(visible.map((message) => message.id)))
      .digest("hex"),
    references: [...(earlier.length ? earlier : repliedTo.length === 1 ? repliedTo : []), id],
  };
}

export function gmailDispatchMessageId(sourceId: string, mailbox: string, executionId: string) {
  const digest = createHash("sha256").update(JSON.stringify([sourceId, mailbox.toLowerCase(), executionId])).digest("hex");
  return `<${digest}@mail.wekruit.com>`;
}

export function gmailRawMessage(input: {
  from: string;
  to: string;
  subject: string;
  body: string;
  messageId?: string;
  reply?: Omit<GmailReplyHeaders, "subject">;
  attachment?: { name: string; bytes: Uint8Array };
}): string {
  const headers = [
    ...(input.messageId ? [`Message-ID: ${input.messageId}`] : []),
    `From: ${input.from}`,
    `To: ${input.to}`,
    `Subject: ${mimeHeader(input.subject)}`,
    ...(input.reply?.inReplyTo ? [`In-Reply-To: ${input.reply.inReplyTo}`] : []),
    // Folded one id per line, so a long chain stays within the 998-character line limit.
    ...(input.reply?.references.length
      ? [`References: ${input.reply.references.join("\r\n ")}`]
      : []),
    "MIME-Version: 1.0",
  ];
  const textHeaders = [
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  const body = Buffer.from(input.body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  if (!input.attachment)
    return Buffer.from(
      `${[...headers, ...textHeaders].join("\r\n")}\r\n\r\n${body}`,
      "utf8",
    ).toString("base64url");
  const boundary = `rakazo-${randomUUID()}`;
  const name = encodeURIComponent(input.attachment.name).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const encoded = Buffer.from(input.attachment.bytes)
    .toString("base64")
    .replace(/.{76}/g, "$&\r\n");
  return Buffer.from(
    [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      ...textHeaders,
      "",
      body,
      `--${boundary}`,
      "Content-Type: application/pdf",
      `Content-Disposition: attachment; filename*=UTF-8''${name}`,
      "Content-Transfer-Encoding: base64",
      "",
      encoded,
      `--${boundary}--`,
      "",
    ].join("\r\n"),
    "utf8",
  ).toString("base64url");
}

/**
 * The Gmail connector's internal read of a thread's automatic-mail headers (RFC 3834, RFC 3464),
 * for the reply check-in; never offered as a tool. Gmail's threads.get with format=metadata
 * returns only the named headers of each message.
 */
export const GMAIL_MAILBOX_PROFILE = "native_gmail_mailbox_profile";
export const GMAIL_THREAD_SIGNALS = "native_gmail_thread_signals";

/** A Gmail API thread read with format=metadata, as each message's headers by lower-case name. */
export function gmailSignalHeaders(thread: Record<string, unknown>) {
  const messages = (Array.isArray(thread.messages) ? thread.messages : []) as {
    id?: unknown;
    payload?: { headers?: unknown };
  }[];
  return {
    threadId: thread.id,
    messages: messages.flatMap((message) => {
      if (typeof message.id !== "string") return [];
      const headers: Record<string, string> = {};
      for (const entry of (Array.isArray(message.payload?.headers)
        ? message.payload.headers
        : []) as { name?: unknown; value?: unknown }[])
        if (typeof entry.name === "string" && typeof entry.value === "string")
          headers[entry.name.toLowerCase()] = entry.value;
      return [{ id: message.id, headers }];
    }),
  };
}

/** What `GMAIL_THREAD_SIGNALS` answered for `threadId`: each message's headers, by message id. */
export function gmailThreadSignals(
  result: unknown,
  threadId: string,
): Map<string, Record<string, string>> {
  const read = result as ReturnType<typeof gmailSignalHeaders> | undefined;
  if (read?.threadId !== threadId || !Array.isArray(read.messages))
    throw new Error("unreadable thread headers");
  return new Map(read.messages.map((message) => [message.id, message.headers]));
}
