import { readBoundedText } from "./connector-http.js";

/**
 * The mail service's hosted MCP `list_emails` and `get_email` are its REST email reads
 * (`GET /api/v2/emails`, `GET /api/v2/emails/{id}`) with the same arguments and the same JSON.
 * Reading REST directly takes the hosted server's connect step and its free MCP rate limit out
 * of every role mailbox read: on 12-16 that connect timed out for hours on stage and production
 * while REST answered. The answer keeps the MCP result shape the callers already verify.
 * https://developer.instantly.ai/api/v2/email/listemail
 */
export async function readInstantlyEmailsRest(
  fetch: (url: URL, init: RequestInit) => Promise<Response>,
  key: string,
  tool: "list_emails" | "get_email",
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{
  isError?: boolean;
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
      content: [{ type: "text", text: `HTTP ${response.status}: ${text.slice(0, 300)}` }],
    };
  const body = JSON.parse(text) as Record<string, unknown>;
  return { structuredContent: body, content: [{ type: "text", text }] };
}
