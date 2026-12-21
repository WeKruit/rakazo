import { t } from "@lingui/core/macro";
import type { CredentialField } from "@rakazo/core";
import { authErrorMessage, userErrorMessage } from "@rakazo/core";

/** Text for a failure: human messages pass through; network and implementation detail become copy. */
export function errorText(error: unknown, fallback = t`Something went wrong. Try again.`): string {
  return userErrorMessage(error, { fallback, offline: t`Could not reach the server` });
}

export function credentialIssueText(field: CredentialField): string {
  return field === "email" ? t`Enter a valid email` : t`Enter a password`;
}

/** Text for a failed Better Auth client result (`{ code, message }`). */
export function authErrorText(error: unknown, fallback: string): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "SSO_UNAVAILABLE") return t`SSO is temporarily unavailable. Try again.`;
  if (code === "account_not_linked") return t`Sign in to your existing account to link SSO`;
  if (code === "REGISTRATION_CLOSED") return t`Registration is closed`;
  if (code === "EMAIL_NOT_ALLOWED") return t`Email is not allowed to register`;
  if (code === "WAITLISTED")
    return t`You’re on the waitlist. We’ll email you when your account is approved.`;
  if (code === "EMAIL_VERIFICATION_REQUIRED" || code === "unable_to_link_account")
    return t`Email verification required`;
  // Signing in unverified sends a fresh link (emailVerification.sendOnSignIn).
  if (code === "EMAIL_NOT_VERIFIED") return t`Verify your email first. We sent you a new link.`;
  if (code === "REAUTHENTICATION_REQUIRED") return t`Sign in again`;
  if (code === "PASSWORD_AUTH_DISABLED") return t`Password sign-in is turned off here`;
  if (code === "EMAIL_DELETION_UNAVAILABLE") return t`Email confirmation is not available here`;
  if (code === "EMAIL_NOT_AVAILABLE") return t`This email can’t be used to sign in`;
  // Provider sign-in callback codes (Better Auth and OAuth 2.0 `error`), returned as `?error=`.
  if (
    code === "state_mismatch" ||
    code === "state_not_found" ||
    code === "state_invalid" ||
    code === "please_restart_the_process" ||
    code === "invalid_callback_request"
  )
    return t`That sign-in attempt expired or was started twice. Start it again.`;
  if (code === "access_denied") return t`Sign-in was cancelled`;
  if (
    code === "invalid_code" ||
    code === "no_code" ||
    code === "unable_to_get_user_info" ||
    code === "email_not_found" ||
    code === "unable_to_create_user" ||
    code === "unable_to_create_session"
  )
    return t`The sign-in provider didn’t confirm your account. Try again.`;
  if (code === "account_already_linked_to_different_user")
    return t`This sign-in is linked to another account`;
  return authErrorMessage(error, {
    fallback,
    email: credentialIssueText("email"),
    password: credentialIssueText("password"),
  });
}
