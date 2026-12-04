import { redactSecrets } from "@rakazo/core";

const SENSITIVE_REVIEW_ARG_KEY =
  /password|secret|token|api[_-]?key|authorization|cookie|credential/i;

/** A tool call's arguments as the recruiter reviews them on its approval card, secrets hidden. */
export function redactToolArgsForReview(
  args: Record<string, unknown>,
  secrets: string[],
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const redactedKey = redactSecrets(key, secrets);
    if (SENSITIVE_REVIEW_ARG_KEY.test(key)) {
      redacted[redactedKey] = "[redacted]";
      continue;
    }
    if (typeof value === "string") {
      redacted[redactedKey] = redactSecrets(value, secrets);
      continue;
    }
    if (value == null || typeof value === "number" || typeof value === "boolean") {
      redacted[redactedKey] = value;
      continue;
    }
    try {
      const serialized = JSON.stringify(value);
      redacted[redactedKey] =
        serialized === undefined
          ? "[unserializable]"
          : redactNestedReviewValue(JSON.parse(serialized), secrets);
    } catch {
      redacted[redactedKey] = "[unserializable]";
    }
  }
  return redacted;
}

function redactNestedReviewValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => redactNestedReviewValue(item, secrets));
  }
  if (value == null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nestedValue]) => [
      redactSecrets(key, secrets),
      SENSITIVE_REVIEW_ARG_KEY.test(key)
        ? "[redacted]"
        : redactNestedReviewValue(nestedValue, secrets),
    ]),
  );
}
