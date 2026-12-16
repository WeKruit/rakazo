import { getLogger } from "@rakazo/logging";
import { readBoundedText } from "./connector-http.js";
import { providerAnswer } from "./platform-tool-text.js";

/**
 * The mail service's hosted MCP `list_emails` and `get_email` are its REST email reads
 * (`GET /api/v2/emails`, `GET /api/v2/emails/{id}`) with the same arguments and the same JSON.
 * Reading REST directly takes the hosted server's connect step out of every role mailbox read:
 * on 12-16 that connect timed out for hours on stage and production while REST answered. Both
 * paths share the list endpoint's workspace limit of 20 requests a minute. The answer keeps the
 * MCP result shape the callers already verify.
 * https://developer.instantly.ai/api-reference/email/list-email
 */
export async function readInstantlyEmailsRest(
  fetch: (url: URL, init: RequestInit) => Promise<Response>,
  key: string,
  tool: "list_emails" | "get_email",
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{
  isError?: boolean;
  status?: number;
  structuredContent?: Record<string, unknown>;
  content: { type: "text"; text: string }[];
}> {
  const url = new URL(
    tool === "get_email"
      ? `https://api.instantly.ai/api/v2/emails/${encodeURIComponent(String(args.id ?? ""))}`
      : "https://api.instantly.ai/api/v2/emails",
  );
  if (tool === "list_emails")
    for (const [name, value] of Object.entries(args))
      if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
  const response = await fetch(url, {
    method: "GET",
    headers: { authorization: `Bearer ${key}` },
    signal,
  });
  const { text } = await readBoundedText(response, 5_000_000);
  if (!response.ok)
    return {
      isError: true,
      status: response.status,
      content: [{ type: "text", text: `HTTP ${response.status}: ${providerAnswer(text)}` }],
    };
  // Whatever the service answered is the result; a body that is not a JSON object is passed on as text.
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  return body && typeof body === "object" && !Array.isArray(body)
    ? { structuredContent: body as Record<string, unknown>, content: [{ type: "text", text }] }
    : { content: [{ type: "text", text }] };
}

/**
 * REST first; the hosted MCP stays ready behind it for when REST does not answer (network
 * failure or a 5xx), since both read the same mail. A refusal (4xx, such as a rate limit or a
 * missing email) is the answer and is not retried elsewhere.
 */
export async function readInstantlyEmailsWithFallback<T>(
  rest: () => ReturnType<typeof readInstantlyEmailsRest>,
  hosted: () => Promise<T>,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof readInstantlyEmailsRest>> | T> {
  let reason: string;
  try {
    const answer = await rest();
    if (!answer.isError || (answer.status ?? 0) < 500) return answer;
    reason = `HTTP ${answer.status}`;
  } catch (error) {
    if (signal.aborted) throw error;
    reason = error instanceof Error ? error.name : "Unknown error";
  }
  getLogger().warn("instantly.email_read.fallback", { reason });
  return hosted();
}
