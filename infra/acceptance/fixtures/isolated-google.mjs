import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { GoogleCalendarEmulator } from "../../../packages/adapters/src/google-calendar-emulator.ts";

export const gmailHost = "gmailmcp.googleapis.com";
const gmailSend = "https://www.googleapis.com/auth/gmail.send";
const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
const calendarHost = "calendarmcp.googleapis.com";
const googleAuth = ["accounts.google.com", "oauth2.googleapis.com"];
// Independent recipients retain the bytes actually accepted by Gmail's REST send endpoint.
export function decodeSubmission(raw) {
  const mime = Buffer.from(raw, "base64url").toString("utf8");
  const split = mime.indexOf("\r\n\r\n");
  assert.ok(split >= 0);
  const header = mime.slice(0, split);
  const field = (name) => header.match(new RegExp(`^${name}: (.+)$`, "mi"))?.[1].trim();
  assert.equal(field("Content-Transfer-Encoding"), "base64");
  assert.equal(field("Cc"), undefined);
  assert.equal(field("Bcc"), undefined);
  return {
    from: field("From"),
    to: field("To"),
    subject: field("Subject").replace(/^=\?UTF-8\?B\?(.+)\?=$/i, (_, value) =>
      Buffer.from(value, "base64").toString(),
    ),
    body: Buffer.from(mime.slice(split + 4), "base64").toString("utf8"),
  };
}

/** OAuth and mailbox boundaries shared by isolated browser journeys. */
export function isolatedGoogle({ inbox = new Map(), clientReplies = [], gmailReads = [] } = {}) {
  const calendar = new GoogleCalendarEmulator();
  const gmail = `https://${gmailHost}/mcp/v1`;
  const refreshGrants = new Map();
  const codes = new Map(),
    grants = new Map();
  // The isolated identity provider issues normal PKCE grants for both Google services.
  const google = async (url, init) => {
    if (googleAuth.includes(url.hostname)) {
      const response = await calendar.fetch(url, init);
      if (url.hostname === "oauth2.googleapis.com" && response.ok) {
        const token = await response.clone().json();
        const form = new URLSearchParams(init.body);
        const code = form.get("code");
        const refreshToken = form.get("refresh_token");
        const grant = codes.get(code) ?? refreshGrants.get(refreshToken);
        if (grant) {
          grants.set(token.access_token, grant);
          if (code) codes.delete(code);
          if (token.refresh_token) refreshGrants.set(token.refresh_token, grant);
          return Response.json({ ...token, scope: grant.scopes.join(" ") });
        }
      }
      return response;
    }
    if (url.hostname === calendarHost) return calendar.fetch(url, init);
    if (url.hostname === gmailHost && url.pathname.startsWith("/.well-known/"))
      return Response.json({
        resource: gmail,
        authorization_servers: ["https://accounts.google.com"],
        scopes_supported: [gmailSend, gmailRead],
      });
    const grant = grants.get(
      new Headers(init.headers).get("authorization")?.replace(/^Bearer /i, ""),
    );
    if (!grant)
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="https://${gmailHost}/.well-known/oauth-protected-resource/mcp/v1", scope="${gmailSend} ${gmailRead}"`,
        },
      });
    const owner = grant.owner;
    if (url.hostname === gmailHost) {
      const req = JSON.parse(init.body);
      const reply = (result) => Response.json({ jsonrpc: "2.0", id: req.id, result });
      if (req.method === "initialize")
        return reply({
          protocolVersion: req.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "Internal Gmail", version: "1" },
        });
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return reply({
          tools: ["send_message", "get_message", "get_thread", "search_threads"].map((name) => ({
            name,
            description:
              name === "get_thread" ? "Read the messages in a selected Gmail thread." : name,
            inputSchema:
              name === "get_thread"
                ? {
                    type: "object",
                    properties: {
                      threadId: { type: "string" },
                      messageFormat: { type: "string" },
                    },
                    required: ["threadId"],
                  }
                : { type: "object", additionalProperties: true },
          })),
        });
      if (req.method === "tools/call" && req.params.name === "search_threads")
        return reply({
          content: [{ type: "text", text: JSON.stringify({ threads: [] }) }],
        });
      if (req.method === "tools/call" && req.params.name === "get_thread") {
        if (!grant.scopes.includes(gmailRead)) return new Response(null, { status: 403 });
        const { threadId, messageFormat } = req.params.arguments;
        const fullContent = !["MINIMAL", "METADATA_ONLY"].includes(messageFormat);
        const originals = [...inbox.values()]
          .flat()
          .filter((message) => message.from === owner && message.threadId === threadId);
        if (!originals.length) return new Response(null, { status: 404 });
        const messages = [
          ...originals,
          ...clientReplies.filter(
            (message) => message.to === owner && message.threadId === threadId,
          ),
        ].map((message) => ({
          id: message.id,
          threadId,
          sender: message.from,
          toRecipients: [message.to],
          subject: message.subject,
          date: message.receivedAt,
          ...(fullContent && { plaintextBody: message.body }),
        }));
        const thread = { id: threadId, messages };
        gmailReads.push({
          threadId,
          owner,
          fullContent,
          at: new Date().toISOString(),
          messageIds: messages.map((m) => m.id),
        });
        return reply({
          content: [{ type: "text", text: JSON.stringify(thread) }],
          structuredContent: thread,
        });
      }
      return new Response(null, { status: 404 });
    }
    if (url.hostname !== "gmail.googleapis.com") return new Response(null, { status: 404 });
    if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: owner });
    if (url.pathname.endsWith("/messages/send") && init.method === "POST") {
      if (!grant.scopes.includes(gmailSend)) return new Response(null, { status: 403 });
      const message = decodeSubmission(JSON.parse(init.body).raw);
      if (message.from !== owner || !inbox.has(message.to))
        return new Response(null, { status: 403 });
      const delivery = {
        id: randomBytes(8).toString("hex"),
        threadId: randomBytes(8).toString("hex"),
        receivedAt: new Date().toISOString(),
        ...message,
      };
      inbox.get(message.to).push(delivery);
      return Response.json({
        id: delivery.id,
        threadId: delivery.threadId,
        labelIds: ["SENT"],
      });
    }
    if (url.pathname.endsWith("/messages")) return Response.json({ messages: [] });
    return new Response(null, { status: 404 });
  };
  return {
    calendar,
    mailReceipts() {
      return {
        accounts: [...new Set([...grants.values()].map(grant => grant.owner))],
        sent: [...inbox.values()].flat().map(({id, threadId, from, to, receivedAt}) => ({id, threadId, from, to, receivedAt})),
      };
    },
    handles: (host) =>
      [gmailHost, calendarHost, "gmail.googleapis.com", ...googleAuth].includes(host),
    async fetch(url, init = {}) {
      const body = init.body == null ? undefined : await new Response(init.body).text();
      return google(url, { ...init, body });
    },
    consent(url, owner, service) {
      const requested = new URL(url).searchParams.get("scope")?.split(" ") ?? [];
      const isMail =
        service === gmailHost ||
        new URL(url).searchParams.get("resource") === gmail ||
        requested.some((scope) => [gmailRead, gmailSend].includes(scope));
      const identity = owner ?? (isMail ? "recruiter@branch-mail.example.test" : undefined);
      const callback = new URL(
        calendar.consent(url, isMail ? "mail-oauth@calendar.example.test" : identity),
      );
      if (isMail)
        codes.set(callback.searchParams.get("code"), {
          owner: identity,
          scopes: (new URL(url).searchParams.get("scope") ?? gmailSend).split(" "),
        });
      return callback;
    },
  };
}
