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
export interface GmailReplyHeaders {
  subject: string;
  inReplyTo?: string;
  references: string[];
}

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
export function gmailReplyHeaders(thread: Record<string, unknown>): GmailReplyHeaders {
  const messages = (Array.isArray(thread.messages) ? thread.messages : []) as {
    labelIds?: unknown;
    payload?: { headers?: unknown };
  }[];
  const parent = messages.findLast(
    (message) => !(Array.isArray(message.labelIds) && message.labelIds.includes("DRAFT")),
  );
  const headers = Array.isArray(parent?.payload?.headers) ? parent.payload.headers : [];
  const header = (name: string) =>
    (headers as { name?: unknown; value?: unknown }[]).find(
      (entry) => typeof entry.name === "string" && entry.name.toLowerCase() === name,
    )?.value as string | undefined;
  const [id] = messageIds(header("message-id"));
  const earlier = messageIds(header("references"));
  const repliedTo = messageIds(header("in-reply-to"));
  const subject = (header("subject") ?? "").trim();
  return {
    // RFC 2822 3.6.5: one "Re: " before the parent's subject, never a second one.
    subject: subject.slice(0, 3).toLowerCase() === "re:" ? subject : `Re: ${subject}`.trim(),
    ...(id ? { inReplyTo: id } : {}),
    references: [
      ...(earlier.length ? earlier : repliedTo.length === 1 ? repliedTo : []),
      ...(id ? [id] : []),
    ],
  };
}

export function gmailRawMessage(input: {
  to: string;
  subject: string;
  body: string;
  reply?: Omit<GmailReplyHeaders, "subject">;
}): string {
  const headers = [
    `To: ${input.to}`,
    `Subject: ${mimeHeader(input.subject)}`,
    ...(input.reply?.inReplyTo ? [`In-Reply-To: ${input.reply.inReplyTo}`] : []),
    // Folded one id per line, so a long chain stays within the 998-character line limit.
    ...(input.reply?.references.length
      ? [`References: ${input.reply.references.join("\r\n ")}`]
      : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  const body = Buffer.from(input.body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return Buffer.from(`${headers.join("\r\n")}\r\n\r\n${body}`, "utf8").toString("base64url");
}
