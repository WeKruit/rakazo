import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { GoogleCalendarEmulator } from "../../../packages/adapters/src/google-calendar-emulator.ts";
import { extractPdfText } from "../../../packages/core/src/node/pdf-text.ts";
import { extractLinksFromText } from "../../../packages/core/src/search.ts";
import {
  configureJourneyIdentity,
  JourneyCrm,
  journeyCrmHost,
  journeyProviderTransport,
} from "../../../packages/testkit/src/journey-crm.ts";

export const gmailHost = "gmailmcp.googleapis.com";
const calendarHost = "calendarmcp.googleapis.com";
const googleAuth = ["accounts.google.com", "oauth2.googleapis.com"];
export const client = "intake@client.example.test";
export const candidate = "morgan.lane@example.test";
export const sourceProfile = "https://www.linkedin.com/in/morgan-lane/";
export const sourceResume = "https://cv.example.test/morgan-lane.pdf";
export const clientReviewGoal =
  "Review this submission for your open design role. Your concern is what the candidate personally learned and changed. Decide for yourself whether to remain silent, ask the sender a question, or tell the sender you want to advance. You have no evidence that an interview took place. Return {decision:'silent'|'follow_up'|'advance',body:string|null}. Write your own email for either reply; use null for silence.";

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

export async function handoffServices(crm = new JourneyCrm(() => undefined)) {
  const calendar = new GoogleCalendarEmulator();
  const inbox = new Map([
    [client, []],
    [candidate, []],
  ]);
  const prescreenReturns = [];
  const clientTurns = new Map();
  const clientReplies = [];
  const gmailReads = [];
  const gmail = `https://${gmailHost}/mcp/v1`;
  const codes = new Map(),
    grants = new Map();
  // The isolated identity provider issues normal PKCE grants for both Google services.
  const google = async (url, init) => {
    if (googleAuth.includes(url.hostname)) {
      const response = await calendar.fetch(url, init);
      if (url.hostname === "oauth2.googleapis.com" && response.ok) {
        const token = await response.clone().json();
        const code = new URLSearchParams(init.body).get("code");
        if (codes.has(code)) {
          grants.set(token.access_token, codes.get(code));
          codes.delete(code);
        }
      }
      return response;
    }
    if (url.hostname === calendarHost) return calendar.fetch(url, init);
    if (url.hostname === gmailHost && url.pathname.startsWith("/.well-known/"))
      return Response.json({
        resource: gmail,
        authorization_servers: ["https://accounts.google.com"],
        scopes_supported: ["https://www.googleapis.com/auth/gmail.send"],
      });
    const owner = grants.get(
      new Headers(init.headers).get("authorization")?.replace(/^Bearer /i, ""),
    );
    if (!owner)
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="https://${gmailHost}/.well-known/oauth-protected-resource/mcp/v1"`,
        },
      });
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
            description: name,
            inputSchema: { type: "object", additionalProperties: true },
          })),
        });
      if (req.method === "tools/call" && req.params.name === "search_threads")
        return reply({
          content: [{ type: "text", text: JSON.stringify({ threads: [] }) }],
        });
      if (req.method === "tools/call" && req.params.name === "get_thread") {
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
  const server = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const init = {
        method: req.method,
        headers: req.headers,
        ...(parts.length ? { body: Buffer.concat(parts).toString() } : {}),
      };
      const url = new URL(req.url, "http://127.0.0.1");
      let response;
      if (url.pathname.startsWith("/__e2e/issuer/"))
        response = await crm.identity(new Request(url, init), url.pathname);
      else {
        const [, prefix, kind, host, ...segments] = url.pathname.split("/");
        const target = `https://${host}/${segments.join("/")}${url.search}`;
        if (prefix !== "__e2e" || kind !== "providers")
          response = new Response(null, { status: 404 });
        else if (target === sourceResume && init.method === "GET")
          response = new Response(
            await readFile(new URL("./cases/handoff-resume.pdf", import.meta.url)),
            { headers: { "content-type": "application/pdf" } },
          );
        else if (host === journeyCrmHost) response = await crm.mcp(new Request(target, init));
        else if ([gmailHost, calendarHost, "gmail.googleapis.com", ...googleAuth].includes(host))
          response = await google(new URL(target), init);
        else response = new Response(null, { status: 404 });
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const restore = configureJourneyIdentity(origin);
  const transport = journeyProviderTransport(origin);
  async function readAndDecide(letter, decide) {
    const documents = [];
    if (extractLinksFromText(letter.body).includes(sourceResume)) {
      const response = await transport.fetch(sourceResume);
      assert.ok(response.ok, "Client could not open the received résumé link");
      const bytes = Buffer.from(await response.arrayBuffer());
      documents.push({
        url: sourceResume,
        mimeType: response.headers.get("content-type"),
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        text: await extractPdfText(bytes),
      });
    }
    const openedAt = new Date().toISOString();
    const choice = await decide(structuredClone({ letter, documents }));
    assert.ok(
      ["silent", "follow_up", "advance"].includes(choice?.decision),
      "Invalid client decision",
    );
    let reply = null;
    if (choice.decision === "silent") {
      assert.equal(choice.body, null, "Silence has no outgoing email");
    } else {
      assert.ok(
        typeof choice.body === "string" && choice.body.trim(),
        "Client email needs an authored body",
      );
      reply = {
        id: randomBytes(8).toString("hex"),
        threadId: letter.threadId,
        inReplyTo: letter.id,
        from: client,
        to: letter.from,
        receivedAt: new Date().toISOString(),
        subject: `Re: ${letter.subject}`,
        body: choice.body,
      };
      clientReplies.push(reply);
    }
    return { letter, openedAt, documents, decision: choice.decision, reply };
  }
  return {
    origin,
    calendar,
    crm,
    inbox,
    prescreenReturns,
    clientReplies,
    gmailReads,
    async clientTurn(messageId, decide) {
      const letter = inbox.get(client).find((item) => item.id === messageId);
      assert.ok(letter, "The client can only act on their own received submission");
      if (!clientTurns.has(messageId))
        clientTurns.set(
          messageId,
          readAndDecide(letter, decide).catch((error) => {
            clientTurns.delete(messageId);
            throw error;
          }),
        );
      return clientTurns.get(messageId);
    },
    receivePrescreen(messageId, body, role) {
      const letter = inbox.get(candidate).find((item) => item.id === messageId);
      assert.ok(letter, "A candidate can only answer their own received prescreen");
      const original = {
        id: randomBytes(8).toString("hex"),
        inReplyTo: letter.id,
        from: candidate,
        to: letter.from,
        role,
        receivedAt: new Date().toISOString(),
        subject: `Re: ${letter.subject}`,
        body,
      };
      prescreenReturns.push(original);
      return original;
    },
    transport,
    consent(url, owner, service) {
      const callback = new URL(
        calendar.consent(url, service === gmailHost ? "mail-oauth@calendar.example.test" : owner),
      );
      if (service === gmailHost) codes.set(callback.searchParams.get("code"), owner);
      return callback;
    },
    close() {
      restore();
      server.close();
    },
  };
}

if (import.meta.main) {
  const origin = process.env.HANDOFF_PROVIDER_ORIGIN;
  configureJourneyIdentity(origin);
  const { startWorker } = await import("../../../apps/worker/src/index.ts");
  await startWorker(journeyProviderTransport(origin));
}
