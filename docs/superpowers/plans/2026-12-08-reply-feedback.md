# Reply feedback: why a reply was bad, and where feedback is read

Goal: a 👎 on a Kruit reply asks what went wrong (reasons + own words), the role agent sees it with
the reaction, and operators can read all feedback in one place.

How mature products do it: ChatGPT and Claude save the thumbs rating at once, then offer a short
form with reason chips and free text; the team reads feedback in an internal dashboard. We do the
same with existing pieces:

1. Storage: `message_feedback` (one row per rating reaction message; rating, reasons, note), owner
   RLS like other user tables. The reaction message stays the conversation record.
2. Write path: `threads.react` gains optional `feedback`; resending the same client nonce adds the
   reasons to the rating already given (idempotent, no second message, no AI turn).
3. Agent: the run-history read selects the feedback, and the existing `reaction_target` text adds
   the chosen reasons and the person's note verbatim. Facts only, no instruction.
4. Operators: `usage.feedback` (same operator check as Work Metrics), keyset-paged by
   (createdAt, id) with an opaque page token; Settings → Feedback shows counts, reasons and entries.
5. Surfaces: web popover form; iOS uses the native `Alert.prompt` for a note; Android keeps the
   emoji only (no native text prompt).
