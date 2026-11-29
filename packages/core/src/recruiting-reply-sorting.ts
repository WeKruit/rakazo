/**
 * Mail a program wrote, recognised only by the structured signals mail systems set on it, never
 * by its words (P9): a real reply whose subject says "Out of office" is still a real reply.
 *
 * - RFC 3834 section 5: `Auto-Submitted` with any value other than `no` (auto-replied,
 *   auto-generated, auto-notified) marks a message a program sent.
 * - RFC 3464 with RFC 6522: a delivery status notification (a bounce) is `multipart/report` with
 *   `report-type=delivery-status`.
 * - `X-Autoreply`, `X-Autorespond` and `Precedence: auto_reply` are the older markers that
 *   autoresponders still set (RFC 3834 section 3.1.8 names `Precedence` among them).
 *
 * Everything else, and all mail without these signals, reaches the agent, which reads it.
 */
export type AutomaticReplyKind = "automatic_reply" | "delivery_report";

/** Header values by lower-case header name. */
export type MailHeaders = Readonly<Record<string, string>>;

/** The first token of a structured header value, without parameters or comments. */
function headerToken(value: string | undefined): string {
  return (value ?? "").split(";")[0]!.split("(")[0]!.trim().toLowerCase();
}

/** A parameter of a structured header value (RFC 2045 section 5.1), unquoted, lower case. */
function headerParameter(value: string | undefined, name: string): string | undefined {
  for (const part of (value ?? "").split(";").slice(1)) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim().toLowerCase() !== name) continue;
    const raw = part.slice(at + 1).trim();
    return (raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw).toLowerCase();
  }
  return undefined;
}

const NEGATIVE = new Set(["", "no", "false", "0"]);

export function automaticReplyKind(headers: MailHeaders): AutomaticReplyKind | null {
  const contentType = headers["content-type"];
  if (
    headerToken(contentType) === "multipart/report" &&
    headerParameter(contentType, "report-type") === "delivery-status"
  )
    return "delivery_report";
  const autoSubmitted = headers["auto-submitted"];
  if (autoSubmitted !== undefined && headerToken(autoSubmitted) !== "no") return "automatic_reply";
  for (const name of ["x-autoreply", "x-autorespond"])
    if (headers[name] !== undefined && !NEGATIVE.has(headerToken(headers[name])))
      return "automatic_reply";
  if (headerToken(headers.precedence) === "auto_reply") return "automatic_reply";
  return null;
}

/** The header names `automaticReplyKind` reads, for a provider read that asks for named headers. */
export const AUTOMATIC_REPLY_HEADERS = [
  "Content-Type",
  "Auto-Submitted",
  "X-Autoreply",
  "X-Autorespond",
  "Precedence",
] as const;
