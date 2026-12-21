export function isFailedToolResult(value: unknown): value is { error: unknown } {
  if (!value || typeof value !== "object" || !("error" in value)) return false;
  const error = (value as { error?: unknown }).error;
  return error !== undefined && error !== null;
}

/**
 * Tools can return an `error` or MCP `isError: true` instead of throwing. Pi keeps that result
 * in `details`; the guardrails' `after_tool` hook reads it here to mark the result an error, and
 * the audit reads the failure's own message.
 */
export function toolResultError(result: unknown): unknown {
  return reportedError(result) ?? reportedError((result as { details?: unknown } | null)?.details);
}

function reportedError(payload: unknown): unknown {
  if (isFailedToolResult(payload)) {
    const message = (payload.error as { message?: unknown })?.message;
    return typeof message === "string" ? message : payload.error;
  }
  if (!payload || typeof payload !== "object") return undefined;
  if ((payload as { isError?: unknown }).isError !== true) return undefined;
  const content = (payload as { content?: unknown }).content;
  const text = Array.isArray(content)
    ? content
        .map((part) => (part as { text?: unknown } | null)?.text)
        .filter((value): value is string => typeof value === "string")
        .join("\n")
        .trim()
    : "";
  return text || "tool reported an error result";
}
