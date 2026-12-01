import { MailReplySchema } from "@rakazo/contracts";
import { boundDirectApprovalDetails, boundDirectApprovalRequest } from "@rakazo/core";
import { editMailReplyRequest } from "@rakazo/db";
import { takeOpenQuestions } from "./reply-open-questions.js";
import { confirmationOffer, sendRequestHash } from "./send-confirmation.js";

/** A recruiter who pasted a complete candidate reply has asked to see that exact fresh
 * card. The SDK can propose it before echoing the chat input. Never grant a send here. */
export function isRequestedMailReplyEdit(
  edit: { kind: string; request: unknown; result: unknown; messageId: string; body: string },
  name: string,
  input: unknown,
): boolean {
  const offer = confirmationOffer(edit.result);
  if (
    edit.kind !== name ||
    !offer?.closed ||
    !offer.replacementBody ||
    offer.messageId !== edit.messageId
  )
    return false;
  if (!input || typeof input !== "object" || Array.isArray(input) || "confirmed_by" in input)
    return false;
  const { args } = takeOpenQuestions(input as Record<string, unknown>);
  const direct = boundDirectApprovalDetails(edit.request, "__rakazoCatalogTool");
  const draft = MailReplySchema.safeParse(
    (edit.result as { mailReplyApproval?: unknown }).mailReplyApproval,
  ).data;
  if (!direct || !draft) return false;
  for (const key of ["cc", "cc_address_email_list"])
    if (
      args[key] !== undefined &&
      sendRequestHash(args[key]) !== sendRequestHash(direct.args[key] ?? [])
    )
      return false;
  const body = args.body as { text?: unknown; html?: unknown } | undefined;
  const plain = args.body_text ?? body?.text ?? args.message_body;
  if (plain !== edit.body || args.body_html || body?.html || args.is_html === true) return false;
  // Normalize the original and new calls with the same card editor. All immutable
  // arguments must match, including the source, original thread and mailbox.
  const changes = { action: "send" as const, body: edit.body, cc: draft.cc };
  try {
    const proposed = boundDirectApprovalRequest(direct.route, args, "__rakazoCatalogTool");
    const original = editMailReplyRequest(edit.request, draft, changes);
    const updated = editMailReplyRequest(proposed, draft, changes);
    return sendRequestHash(updated) === sendRequestHash(original);
  } catch {
    return false;
  }
}
