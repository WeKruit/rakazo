import { containsSecret, redactSecrets } from "@rakazo/core";
import { isRetryableTransactionConflict } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";

export function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  return AbortSignal.any(signals.filter((signal): signal is AbortSignal => Boolean(signal)));
}

/** What a tool step that collided with another write says; the database's own text never shows. */
export const DATABASE_CONFLICT_TEXT =
  "This step collided with another change being saved at the same moment and was not done. The request itself is valid.";

/**
 * A deadlock or serialization failure carries SQL and a database code (staging 11-26: a role
 * search told the recruiter "40P01"). The step is recorded here and the agent gets plain words.
 */
export function databaseConflictText(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (
    !isRetryableTransactionConflict(error) &&
    !/\b(40P01|40001)\b|deadlock detected/i.test(message)
  )
    return undefined;
  getLogger().warn("tool.database_conflict", { error: message.slice(0, 300) });
  return DATABASE_CONFLICT_TEXT;
}

export function sanitizeConnectorError(error: unknown, secrets: string[] = []): string {
  const conflict = databaseConflictText(error);
  if (conflict) return conflict;
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(
    message
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/trg_(?:live|test)_[A-Za-z0-9_-]+/g, "[redacted]"),
    secrets,
  ).slice(0, 2_000);
}

export function redactConnectorPayload(value: unknown, secrets: string[]): unknown {
  if (secrets.length === 0) return value;
  try {
    const copied: unknown = JSON.parse(JSON.stringify(value));
    if (containsSecret(copied, secrets))
      // A secret reached a tool result: counted as an exposure path, never logged itself.
      getLogger().warn("security.secret_redacted", { path: "tool_result" });
    return redactPayloadValue(copied, secrets);
  } catch {
    return { ok: true };
  }
}

function redactPayloadValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactPayloadValue(item, secrets));
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    const serialized = String(value);
    return redactSecrets(serialized, secrets) === serialized ? value : "[redacted]";
  }
  if (typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactSecrets(key, secrets),
      redactPayloadValue(item, secrets),
    ]),
  );
}

/** A mistake in the call itself: the connection works and a corrected call can succeed. */
const ARGUMENT_ERROR =
  /\b(?:invalid|malformed|missing|unknown|unexpected) (?:argument|param(?:eter)?|field|input|value|id|property|request body)s?\b|\bvalidation\b|\bINVALID_ARGUMENT\b|\b(?:is|are) required\b|\brequired (?:argument|param(?:eter)?|field|property)\b|\bmust (?:be|have|include|not)\b|\bnot found\b|\bdoes not exist\b/i;
/**
 * The provider refuses this account or project the tool as a whole: an enrollment, setup, billing
 * or plan problem that no retry or other argument fixes until someone changes the connection's
 * setup at the provider.
 */
const SETUP_ERROR =
  /\benrol(?:l)?(?:ed|ment)\b[^.]{0,80}\b(?:program(?:me)?|preview|beta)\b|\bdeveloper preview\b|\baccess to this (?:tool|api|service|feature) requires\b|\b(?:api|service) has not been used\b|\bSERVICE_DISABLED\b|\bbilling (?:is )?(?:not enabled|disabled|required)\b|\b(?:plan|subscription) does not (?:include|allow|support)\b|\bupgrade your plan\b/i;
/** Access or permission-scope refusals; a message that also blames an argument is about the call. */
const ACCESS_ERROR =
  /\binsufficient (?:authentication )?(?:permission|scope|privilege)s?\b|\bmissing (?:required )?(?:oauth )?scopes?\b|\b(?:api|service|tool|feature) (?:is )?(?:not enabled|disabled)\b|\baccount (?:is )?(?:suspended|disabled|not activated)\b/i;

/** The provider answered that the call carried no valid sign-in, so it did nothing. */
const SIGNED_OUT_ERROR =
  /\bmissing required authentication credential\b|\bUNAUTHENTICATED\b|\binvalid authentication credentials\b/i;

/** Whether a failed call was refused because the account is not signed in to the provider. */
export function providerSignedOut(text: string): boolean {
  return SIGNED_OUT_ERROR.test(text);
}

/**
 * Whether a failed tool call means the provider refuses this connection outright, rather than
 * the call's arguments: then the connection is unusable for now and retrying it wastes the turn.
 */
export function providerRefusesConnection(text: string): boolean {
  return SETUP_ERROR.test(text) || (ACCESS_ERROR.test(text) && !ARGUMENT_ERROR.test(text));
}

/**
 * Model-facing: a scope refusal is about the path a call took, never a permission the recruiter
 * lacks. "Check the assigned connection and requested scope" read as one, and on 11-12 a one-off
 * email outside a role ended as "the current permission does not support this email".
 */
export const PATH_REFUSAL_NOTE =
  "This is about this call's path, not a permission the recruiter lacks or can change.";

/** What the agent reads when a call is refused for its scope: the server's reason, then the way on. */
export function scopeRefusal(error: Error): string {
  const reason =
    error.message && error.message !== "Resource not found"
      ? error.message
      : "Not found: an id in this call does not exist in this account's reach, was removed, or belongs to another account";
  return `${reason ? `${reason.replace(/[.\s]+$/, "")}. ` : ""}${PATH_REFUSAL_NOTE}`;
}

/**
 * Invalid tool arguments as the agent reads them. Zod's summary says only "Invalid input" for a
 * field that takes one of several shapes (no-blocks audit 12-20: an ensure_role_campaign call
 * failed with "Invalid input → at send_hours"), so each shape's own failure is listed too.
 */
export function describeArgumentError(error: z.ZodError): string {
  const unions = error.issues.flatMap((issue) =>
    issue.code === "invalid_union" && issue.errors.length
      ? [
          `At ${issue.path.length ? issue.path.join(".") : "the top level"}, one of these shapes is accepted, and each failed: ${issue.errors
            .map(
              (variant, index) =>
                `(${index + 1}) ${variant
                  .map((inner) => `${inner.path.length ? `${inner.path.join(".")}: ` : ""}${inner.message}`)
                  .join("; ")}`,
            )
            .join(" ")}`,
        ]
      : [],
  );
  return [z.prettifyError(error), ...unions].join("\n");
}
