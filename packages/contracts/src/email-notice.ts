import * as z from "zod";

/** Whose mailbox a found address is, as the judge reads it against the person's name. */
export const EMAIL_OWNERS = ["own", "unclear", "someone_else", "school", "company"] as const;
export const EmailOwnerSchema = z.enum(EMAIL_OWNERS);
export type EmailOwner = z.infer<typeof EmailOwnerSchema>;
/** Why a found address may be wrong to send to; shown to the recruiter, nothing is withheld. */
export const EmailNoticeSchema = z.enum(["someone_else", "unclear_name", "company", "risky"]);
export type EmailNotice = z.infer<typeof EmailNoticeSchema>;
