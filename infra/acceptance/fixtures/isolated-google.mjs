import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { GoogleCalendarEmulator } from "../../../packages/providers/google/google-calendar-emulator.ts";

import { checkMailConsent, isIsolatedAddress } from "./loopback-mail.mjs";

export const gmailHost = "gmailmcp.googleapis.com";
const gmailSend = "https://www.googleapis.com/auth/gmail.send";
const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
const gmailReadIds = new Map([["get_message", "messageId"], ["get_thread", "threadId"]]);
const calendarHost = "calendarmcp.googleapis.com";
const googleAuth = ["accounts.google.com", "oauth2.googleapis.com"];
const mailboxLabels = (message, owner) => message.draft ? ["DRAFT"] : [message.from === owner ? "SENT" : "INBOX"];
const messageIdHeader = id => `<${id}@branch-mail.example.test>`;
// Independent recipients retain the bytes actually accepted by Gmail's REST send endpoint.
export function decodeSubmission(raw) {
  const mime = Buffer.from(raw, "base64url").toString("utf8");
  function part(value) {
    const split = value.indexOf("\r\n\r\n");
    assert.ok(split >= 0, "Missing MIME header separator");
    const headers = value.slice(0, split).replace(/\r\n[ \t]+/g, " ");
    const field = (name) => headers.match(new RegExp(`^${name}: (.+)$`, "mi"))?.[1].trim();
    return { field, body: value.slice(split + 4) };
  }
  const main = part(mime);
  assert.equal(main.field("Cc"), undefined);
  assert.equal(main.field("Bcc"), undefined);
  const decoded = (item) => {
    assert.equal(item.field("Content-Transfer-Encoding")?.toLowerCase(), "base64");
    return Buffer.from(item.body, "base64");
  };
  const contentType = main.field("Content-Type") ?? "";
  const boundary = /^multipart\/mixed;\s*boundary="([^"]+)"$/i.exec(contentType)?.[1];
  let body;
  const attachments = [];
  if (boundary) {
    const chunks = ("\r\n" + main.body).split("\r\n--" + boundary);
    assert.equal(chunks.shift(), "");
    assert.equal(chunks.pop()?.trim(), "--");
    for (const chunk of chunks) {
      assert.ok(chunk.startsWith("\r\n"));
      const item = part(chunk.slice(2));
      const type = item.field("Content-Type")?.split(";")[0].toLowerCase();
      if (type === "text/plain" && !item.field("Content-Disposition")) {
        assert.equal(body, undefined);
        body = decoded(item).toString("utf8");
      } else {
        assert.equal(type, "application/pdf");
        const filename = /^attachment;\s*filename\*=UTF-8''(.+)$/i.exec(item.field("Content-Disposition"))?.[1];
        assert.ok(filename);
        const bytes = decoded(item);
        attachments.push({ name: decodeURIComponent(filename), mimeType: type, byteLength: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"), bytes });
      }
    }
  } else {
    assert.match(contentType, /^text\/plain\b/i);
    body = decoded(main).toString("utf8");
  }
  assert.equal(typeof body, "string");
  return {
    from: main.field("From"),
    to: main.field("To"),
    subject: main.field("Subject").replace(/^=\?UTF-8\?B\?(.+)\?=$/i, (_, value) =>
      Buffer.from(value, "base64").toString(),
    ),
    body, attachments,
    ...(main.field("In-Reply-To") ? { inReplyTo: main.field("In-Reply-To"), references: main.field("References") } : {}),
  };
}

/** OAuth and mailbox boundaries shared by isolated browser journeys. */
export function isolatedGoogle({ inbox = new Map(), clientReplies = [], mailboxDrafts = [], gmailReads = [], loopbackOrigin = undefined, panelEvidence = process.env.RAKAZO_SIM_PRIVATE_PANEL === "1" } = {}) {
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
          tools: ["send_message", "get_message", "get_thread", "search_threads"].map((name) => {
            const idField = gmailReadIds.get(name);
            return {
              name,
              description: idField ? `Read the selected Gmail ${idField === "messageId" ? "message" : "thread"}.` : name,
              inputSchema: idField ? {
                type: "object",
                properties: { [idField]: { type: "string", minLength: 1 }, messageFormat: { type: "string" } },
                required: [idField],
                additionalProperties: false,
              } : { type: "object", additionalProperties: true },
            };
          }),
        });
      if (req.method === "tools/call") {
        if (!grant.scopes.includes(gmailRead)) return new Response(null, { status: 403 });
        const { name, arguments: args } = req.params;
        const received = clientReplies.filter(m => m.to === owner);
        const sent = [...inbox.values()].flat().filter(m => m.from === owner);
        const drafts = mailboxDrafts.filter(m => m.from === owner).map(m => ({ ...m, draft: true }));
        const all = [...sent, ...received, ...drafts].sort((a,b) => a.receivedAt.localeCompare(b.receivedAt));
        const result = data => reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
        if (name === "search_threads") {
          const tokens = (args.query ?? "").trim().split(/\s+/).filter(Boolean);
          const filters = [];
          for (const token of tokens) {
            const [key, ...rest] = token.split(":");
            const value = rest.join(":");
            if (key === "in" && value === "inbox") filters.push(m => mailboxLabels(m, owner).includes("INBOX"));
            else if (key === "in" && value === "sent") filters.push(m => mailboxLabels(m, owner).includes("SENT"));
            else if (key === "in" && (value === "draft" || value === "drafts")) filters.push(m => mailboxLabels(m, owner).includes("DRAFT"));
            else if (key === "from" || key === "to") filters.push(m => m[key].toLowerCase() === value.toLowerCase());
            else if ((key === "after" || key === "before") && /^\d+$/.test(value))
              filters.push(m => key === "after" ? Date.parse(m.receivedAt) > Number(value)*1000 : Date.parse(m.receivedAt) < Number(value)*1000);
            else if (!value) filters.push(m => (m.subject+" "+m.body).toLowerCase().includes(token.toLowerCase()));
            else return new Response("Unsupported mailbox test query", {status:422});
          }
          const matching = all.filter(m => filters.every(filter => filter(m)));
          const ids = [...new Set(matching.map(m => m.threadId))];
          const offset = Number(args.pageToken ?? 0);
          const limit = Number(args.pageSize ?? args.maxResults ?? 100);
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit) || offset<0 || limit<1)
            return new Response(null,{status:400});
          return result({ threads: ids.slice(offset,offset+limit).map(id => ({id})),
            ...(offset+limit<ids.length && {nextPageToken:String(offset+limit)}) });
        }
        const idField = gmailReadIds.get(name);
        if (idField) {
          const id = args?.[idField];
          if (typeof id !== "string" || !id.length ||
              (args.messageFormat !== undefined && typeof args.messageFormat !== "string") ||
              Object.keys(args).some(key => key !== idField && key !== "messageFormat")) {
            return new Response(`Expected ${idField} and optional messageFormat`, { status: 400 });
          }
          const thread = name === "get_thread";
          const matched = all.filter(m => (thread ? m.threadId : m.id) === id);
          if (!matched.length) return new Response(null,{status:404});
          const fullContent = !["MINIMAL","METADATA_ONLY"].includes(args.messageFormat);
          const messages = matched.map(m => ({ id:m.id, threadId:m.threadId, sender:m.from,
            toRecipients:[m.to],subject:m.subject,date:m.receivedAt,labelIds:mailboxLabels(m,owner),...(fullContent && {plaintextBody:m.body}) }));
          const threadId=matched[0].threadId;
          gmailReads.push({ threadId, owner, fullContent, at:new Date().toISOString(), messageIds:messages.map(m=>m.id) });
          return result(thread ? {id:threadId,messages} : messages[0]);
        }
      }
      return new Response(null, { status: 404 });
    }
    if (url.hostname !== "gmail.googleapis.com") return new Response(null, { status: 404 });
    if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: owner });
    const threadMessages = (threadId) => [
      ...[...inbox.values()].flat().filter(m => m.threadId === threadId && m.from === owner),
      ...clientReplies.filter(m => m.threadId === threadId && m.to === owner),
      ...mailboxDrafts.filter(m => m.threadId === threadId && m.from === owner).map(m => ({ ...m, draft: true })),
    ].sort((a,b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
    const threadPath = /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/.exec(url.pathname);
    if (threadPath && (!init.method || init.method === "GET")) {
      if (!grant.scopes.includes(gmailRead)) return new Response(null, { status: 403 });
      const threadId = decodeURIComponent(threadPath[1]);
      const originals = threadMessages(threadId);
      if (!originals.length) return new Response(null, { status: 404 });
      const messages = originals.map(m => ({ id:m.id,threadId,labelIds:mailboxLabels(m,owner),
        payload:{headers:[{name:"Message-ID",value:messageIdHeader(m.id)},{name:"Subject",value:m.subject},
          {name:"From",value:m.from},{name:"To",value:m.to}, ...(m.inReplyTo?[{name:"In-Reply-To",value:m.inReplyTo.startsWith("<")?m.inReplyTo:messageIdHeader(m.inReplyTo)}]:[])]} }));
      return Response.json({id:threadId,messages});
    }
    if (url.pathname === "/gmail/v1/users/me/messages/send" && init.method === "POST") {
      if (!grant.scopes.includes(gmailSend)) return new Response(null, { status: 403 });
      const submission = JSON.parse(init.body);
      const message = decodeSubmission(submission.raw);
      if (message.from !== owner || !inbox.has(message.to) ||
          (loopbackOrigin && (!isIsolatedAddress(message.from) || !isIsolatedAddress(message.to))))
        return new Response(null, { status: 403 });
      if (submission.threadId) {
        const chain = threadMessages(submission.threadId);
        const last = chain.at(-1);
        if (!last || (last.from === owner ? last.to : last.from) !== message.to ||
            message.inReplyTo !== messageIdHeader(last.id)) return new Response(null, {status:409});
      }
      const delivery = {
        id: randomBytes(8).toString("hex"),
        threadId: submission.threadId ?? randomBytes(8).toString("hex"),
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
    mailReceipts({ deliveryEvidence = false } = {}) {
      const includeOriginals = panelEvidence || (deliveryEvidence && Boolean(loopbackOrigin));
      return {
        ...(loopbackOrigin ? {
          transport: "in-process mail emulator", browserOrigin: loopbackOrigin,
          ...(includeOriginals ? { received: clientReplies.map(({id,threadId,inReplyTo,from,to,subject,body,receivedAt}) => ({id,rfcMessageId:messageIdHeader(id),threadId,inReplyTo,from,to,subject,body,receivedAt})),
          reads: gmailReads.map(read => ({...read})), } : {}),
        } : {}),
        accounts: [...new Set([...grants.values()].map(grant => grant.owner))],
        sent: [...inbox.values()].flat().map(({id, threadId, from, to, receivedAt, subject, body, inReplyTo, references, attachments = []}) => ({
          id, threadId, from, to, receivedAt, subject, body,
          ...(includeOriginals ? { rfcMessageId:messageIdHeader(id), inReplyTo:inReplyTo ?? null, references:references ?? null } : {}),
          attachments: attachments.map(({bytes, ...metadata}) => metadata),
        })),
      };
    },
    handles: (host) =>
      [gmailHost, calendarHost, "gmail.googleapis.com", ...googleAuth].includes(host),
    async fetch(url, init = {}) {
      const body = init.body == null ? undefined : await new Response(init.body).text();
      return google(url, { ...init, body });
    },
    consent(url, owner, service) {
      if (loopbackOrigin) checkMailConsent(url, loopbackOrigin, owner);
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
