import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gmailRawMessage } from "../../../packages/adapters/src/gmail-message.ts";
import { decodeSubmission, isolatedGoogle, gmailHost } from "./isolated-google.mjs";

test("a Gmail recipient can read the original text and inspect the exact named PDF bytes", () => {
  const bytes = Buffer.from([37,80,68,70,45,49,46,55,13,10,0,128,255,10,37,37,69,79,70]);
  const message = { from:"owner@example.test", to:"nash@example.test", subject:"岗位 JD", body:"Hi Nash,\nInterested?" };
  const letter = decodeSubmission(gmailRawMessage({...message,attachment:{name:"工程师 JD.pdf",bytes}}));
  assert.equal(letter.subject,message.subject); assert.equal(letter.body,message.body);
  assert.deepEqual(letter.attachments,[{name:"工程师 JD.pdf",mimeType:"application/pdf",bytes,byteLength:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")}]);
  assert.deepEqual(decodeSubmission(gmailRawMessage(message)).attachments,[]);
});

test("the pinned HTTP transport can exchange and refresh Gmail consent and discover tools", async () => {
  const owner = "recruiter@branch-mail.example.test";
  const sender = "alder@branch-mail.example.test";
  const letter = (id, to = owner) => ({
    id, threadId: id + "-thread", from: sender, to,
    subject: "Availability", body: "Thursday at noon", receivedAt: "2026-12-01T11:00:00Z",
  });
  const inbox = new Map([[sender, []], ["outside@example.org", []]]);
  const origin = "http://127.0.0.1:5180";
  const gmailReads = [];
  const mailboxDrafts = [{ ...letter("draft", sender), from: owner }, { ...letter("foreign-draft", sender), from: "other@example.test" }];
  const google = isolatedGoogle({ inbox, gmailReads, mailboxDrafts, loopbackOrigin: origin, clientReplies: [letter("one"), letter("two"), letter("private", "other@example.test")] });
  const redirect = `${origin}/mcp/oauth/callback`;
  const request = (url, body, headers = {}) =>
    google.fetch(new URL(url), {
      method: "POST",
      headers,
      body: new TextEncoder().encode(body),
    });
  const registration = await request(
    "https://accounts.google.com/register",
    JSON.stringify({ redirect_uris: [redirect] }),
  );
  const { client_id } = await registration.json();
  const verifier = "isolated-google-sign-in-verifier-abcdefghijklmnopqrstuvwxyz";
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  const scope =
    "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly";
  auth.search = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    scope,
  });
  const code = google.consent(auth.href).searchParams.get("code");
  const exchange = async (args) =>
    (
      await request(
        "https://oauth2.googleapis.com/token",
        new URLSearchParams({ client_id, ...args }).toString(),
      )
    ).json();
  const first = await exchange({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirect,
  });
  const second = await exchange({
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
  });
  const headers = { authorization: `Bearer ${second.access_token}` };
  const send = (to) => request("https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    JSON.stringify({ raw: gmailRawMessage({ from: owner, to, subject: "Test", body: "Hello" }) }), headers);
  assert.equal((await send("outside@example.org")).status, 403);
  assert.equal((await send("unregistered@branch-mail.example.test")).status, 403);
  assert.deepEqual(google.mailReceipts().sent, []);
  assert.equal((await send(sender)).status, 200);
  assert.equal(google.mailReceipts().sent.length, 1);
  assert.equal(inbox.get(sender)[0].body, "Hello");
  for (const token of [first, second]) {
    assert.equal(token.scope, scope);
    const tools = await request(
      `https://${gmailHost}/mcp/v1`,
      JSON.stringify({ id: 1, method: "tools/list" }),
      { authorization: `Bearer ${token.access_token}` },
    );
    const listed = (await tools.json()).result.tools;
    assert.ok(listed.some((tool) => tool.name === "send_message"));
    const callMailbox = (name, args) => request(
      `https://${gmailHost}/mcp/v1`,
      JSON.stringify({ id: 2, method: "tools/call", params: { name, arguments: args } }),
      { authorization: `Bearer ${token.access_token}` },
    );
    for (const [name, field, id] of [
      ["get_message", "messageId", "two"],
      ["get_thread", "threadId", "one-thread"],
    ]) {
      const schema = listed.find(tool => tool.name === name).inputSchema;
      assert.deepEqual(schema.required, [field]);
      assert.equal(schema.properties[field].type, "string");
      assert.equal(schema.properties.messageFormat.type, "string");
      assert.equal(schema.additionalProperties, false);
      const readCount = gmailReads.length;
      for (const malformed of [{}, { id }, { [field]: id, id }]) {
        assert.equal((await callMailbox(name, malformed)).status, 400);
      }
      assert.equal(gmailReads.length, readCount);
    }
    for (const folder of ["draft", "drafts"]) {
      const page = await (await callMailbox("search_threads", {query: `in:${folder} to:${sender}`})).json();
      assert.deepEqual(page.result.structuredContent.threads, [{id: "draft-thread"}]);
    }
    const sentFolder = await (await callMailbox("search_threads", {query: `in:sent to:${sender}`})).json();
    assert.ok(!sentFolder.result.structuredContent.threads.some(row => row.id === "draft-thread"));
    const query = { query: `in:inbox from:${sender} after:1700000000`, pageSize: 1 };
    const firstPage = (await (await callMailbox("search_threads", query)).json()).result.structuredContent;
    assert.deepEqual(firstPage, { threads: [{ id: "one-thread" }], nextPageToken: "1" });
    const next = (await (await callMailbox("search_threads", { ...query, pageToken: firstPage.nextPageToken })).json()).result.structuredContent;
    assert.deepEqual(next, { threads: [{ id: "two-thread" }] });
    const original = (await (await callMailbox("get_message", { messageId: "two" })).json()).result.structuredContent;
    assert.deepEqual(gmailReads.at(-1).messageIds, ["two"]);
    assert.equal(original.id, "two");
    assert.equal(original.plaintextBody, "Thursday at noon");
    assert.equal(original.threadId, "two-thread");
    assert.deepEqual(original.labelIds, ["INBOX"]);
    const sentThread = inbox.get(sender)[0].threadId;
    const sent = (await (await callMailbox("get_thread", { threadId: sentThread, messageFormat: "FULL_CONTENT" })).json()).result.structuredContent;
    assert.deepEqual(sent.messages[0].labelIds, ["SENT"]);

    const metadata = (await (await callMailbox("get_thread", { threadId: "one-thread", messageFormat: "METADATA_ONLY" })).json()).result.structuredContent;
    assert.deepEqual(metadata.messages.map(m => [m.id, m.plaintextBody, m.labelIds]), [["one", undefined, ["INBOX"]]]);
    assert.equal((await callMailbox("get_message", { messageId: "private" })).status, 404);
  }
});
