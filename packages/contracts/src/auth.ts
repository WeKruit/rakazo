import { z } from "zod";

export const authCapabilitiesSchema = z.object({
  sso: z
    .object({
      name: z.string().min(1),
      availability: z.enum(["available", "unavailable", "checking"]),
      /** When set, sign-in offers this provider only for emails at these domains. */
      domains: z.array(z.string().min(1)).optional(),
    })
    .nullable(),
  passwordAuth: z.boolean(),
  // Older servers omit this field; clients treat omission as unavailable.
  google: z.boolean().optional(),
  signupWaitlist: z.boolean().optional(),
  passwordReset: z.boolean(),
  resetUrl: z.string().url().nullable(),
  billing: z.boolean().optional(),
  // Older servers omit this field.
  supportEmail: z.string().email().nullable().optional(),
});
export type AuthCapabilities = z.infer<typeof authCapabilitiesSchema>;

export const accountSecuritySchema = z.object({
  hasPassword: z.boolean(),
  // Older servers omit this field; clients treat omission as enabled.
  passwordChangeEnabled: z.boolean().optional(),
  freshOidcAuth: z.boolean(),
  ssoLinked: z.boolean(),
  emailDeletion: z.boolean(),
  sso: z.object({ name: z.string().min(1) }).nullable(),
});
export type AccountSecurity = z.infer<typeof accountSecuritySchema>;

/** Only a complete pre-SSO shape may opt into password-only compatibility. */
export const legacyAuthCapabilitiesSchema = authCapabilitiesSchema
  .omit({ sso: true, passwordAuth: true })
  .strict()
  .transform((value) => ({ ...value, passwordAuth: true, sso: null }));

/** Pre-SSO servers only had credential accounts and password-protected deletion. */
export const legacyAccountSecurity: AccountSecurity = {
  hasPassword: true,
  passwordChangeEnabled: true,
  freshOidcAuth: false,
  ssoLinked: false,
  emailDeletion: false,
  sso: null,
};

export const signupApplication = z
  .object({
    email: z.string().trim().max(254).email().toLowerCase(),
    name: z.string().trim().min(1).max(80),
    company: z.string().trim().min(1).max(120),
  })
  .strict();
export const signupQueueFilter = z.object({
  status: z.enum(["pending", "approved", "declined"]).default("pending"),
  cursor: z.string().uuid().optional(),
});
export const signupDecision = z
  .object({
    id: z.string().uuid(),
    action: z.enum(["approved", "declined", "notify"]),
  })
  .strict();
export const signupQueue = z.object({
  items: z.array(
    signupApplication.extend({
      id: z.string().uuid(),
      createdAt: z.string(),
      reviewedAt: z.string().nullable(),
      notifiedAt: z.string().nullable(),
    }),
  ),
  next: z.string().nullable(),
  canNotify: z.boolean(),
});
export type SignupQueue = z.infer<typeof signupQueue>;
