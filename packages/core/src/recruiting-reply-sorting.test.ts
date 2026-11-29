import { describe, expect, it } from "vitest";
import type { AutomaticReplyKind, MailHeaders } from "./recruiting-reply-sorting.js";
import { automaticReplyKind } from "./recruiting-reply-sorting.js";

/** Header sets a mail system sets (RFC 3834, RFC 3464 / 6522) and what they mean. */
const LABELLED: Array<{ label: string; headers: MailHeaders; kind: AutomaticReplyKind | null }> = [
  {
    label: "a delivery status notification",
    headers: {
      "content-type": 'multipart/report; report-type="delivery-status"; boundary="b1"',
      "auto-submitted": "auto-replied",
    },
    kind: "delivery_report",
  },
  {
    label: "a report that is not about delivery",
    headers: { "content-type": "multipart/report; report-type=disposition-notification" },
    kind: null,
  },
  {
    label: "an RFC 3834 auto-reply",
    headers: { "auto-submitted": "auto-replied" },
    kind: "automatic_reply",
  },
  {
    label: "auto-generated with a comment",
    headers: { "auto-submitted": "Auto-Generated (vacation)" },
    kind: "automatic_reply",
  },
  { label: "Auto-Submitted: no", headers: { "auto-submitted": "no" }, kind: null },
  { label: "X-Autoreply", headers: { "x-autoreply": "yes" }, kind: "automatic_reply" },
  { label: "X-Autorespond", headers: { "x-autorespond": "1" }, kind: "automatic_reply" },
  {
    label: "Precedence: auto_reply",
    headers: { precedence: "auto_reply" },
    kind: "automatic_reply",
  },
  { label: "Precedence: bulk", headers: { precedence: "bulk" }, kind: null },
  {
    label: "a person's reply",
    headers: { "content-type": "text/plain; charset=utf-8" },
    kind: null,
  },
  { label: "no headers read", headers: {}, kind: null },
];

describe("automaticReplyKind", () => {
  it.each(LABELLED)("$label", ({ headers, kind }) => {
    expect(automaticReplyKind(headers)).toBe(kind);
  });
});
