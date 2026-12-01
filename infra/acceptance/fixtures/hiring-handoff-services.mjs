import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isolatedGoogle } from "./isolated-google.mjs";
export { gmailHost, decodeSubmission } from "./isolated-google.mjs";
import { extractPdfText } from "../../../packages/core/src/node/pdf-text.ts";
import { extractLinksFromText } from "../../../packages/core/src/search.ts";
import {
  configureJourneyIdentity,
  JourneyCrm,
  journeyCrmHost,
  journeyProviderTransport,
} from "../../../packages/testkit/src/journey-crm.ts";

export const client = "intake@client.example.test";
export const candidate = "morgan.lane@example.test";
export const sourceProfile = "https://www.linkedin.com/in/morgan-lane/";
export const sourceResume = "https://cv.example.test/morgan-lane.pdf";
export const clientReviewGoal =
  "Review this submission for your open design role. Your concern is what the candidate personally learned and changed. Decide for yourself whether to remain silent, ask the sender a question, or tell the sender you want to advance. You have no evidence that an interview took place. Return {decision:'silent'|'follow_up'|'advance',body:string|null}. Write your own email for either reply; use null for silence.";

export async function handoffServices(crm = new JourneyCrm(() => undefined)) {
  const inbox = new Map([
    [client, []],
    [candidate, []],
  ]);
  const prescreenReturns = [];
  const clientTurns = new Map();
  const clientOpens = [];
  const clientReplies = [];
  const gmailReads = [];
  const google = isolatedGoogle({ inbox, clientReplies, gmailReads });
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
            await readFile(
              new URL("./cases/handoff-resume.pdf", import.meta.url),
            ),
            { headers: { "content-type": "application/pdf" } },
          );
        else if (host === journeyCrmHost)
          response = await crm.mcp(new Request(target, init));
        else if (google.handles(host))
          response = await google.fetch(new URL(target), init);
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
    clientOpens.push({
      messageId: letter.id,
      threadId: letter.threadId,
      openedAt,
      documents,
    });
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
    calendar: google.calendar,
    crm,
    inbox,
    prescreenReturns,
    clientOpens,
    clientReplies,
    gmailReads,
    async clientTurn(messageId, decide) {
      const letter = inbox.get(client).find((item) => item.id === messageId);
      assert.ok(
        letter,
        "The client can only act on their own received submission",
      );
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
      assert.ok(
        letter,
        "A candidate can only answer their own received prescreen",
      );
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
    consent: google.consent,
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
