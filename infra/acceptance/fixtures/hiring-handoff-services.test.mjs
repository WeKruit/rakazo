import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { gmailRawMessage } from "../../../packages/adapters/src/gmail-message.ts";
import { actorLedger } from "./handoff-model-gateways.mjs";
import {
  candidate,
  client,
  gmailHost,
  handoffServices,
  sourceResume,
} from "./hiring-handoff-services.mjs";

test("actor billing reserves concurrent requests and retains unconfirmed spend", () => {
  const { ledger, reserve } = actorLedger(0.02);
  const one = reserve("request", 1000);
  assert.ok(one);
  assert.equal(reserve("concurrent", 1000), null);
  one({
    input_tokens: 48,
    output_tokens: 90,
    input_tokens_details: { cached_tokens: 10 },
  });
  assert.equal(ledger.chargedUsd, 0.000977);
  const unknown = reserve("lost reply", 1000);
  assert.ok(unknown);
  unknown();
  assert.ok(ledger.reservedUsd > 0);
  assert.equal(ledger.unconfirmed, 1);
  assert.equal(reserve("retry", 1000), null);
});

test("only the synthetic client and candidate receive authenticated Gmail; the actual résumé and return are independently readable", async () => {
  const s = await handoffServices();
  try {
    const owner = s.crm.email;
    const redirect = "http://127.0.0.1/callback";
    const post = (target, body, headers = {}) =>
      s.transport.fetch(target, { method: "POST", headers, body });
    const registered = await post(
      "https://accounts.google.com/register",
      JSON.stringify({ redirect_uris: [redirect] }),
    );
    const { client_id } = await registered.json();
    const verifier = randomBytes(32).toString("base64url");
    const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    auth.search = new URLSearchParams({
      client_id,
      redirect_uri: redirect,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const code = s.consent(auth.href, owner, gmailHost).searchParams.get("code");
    const token = await post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id,
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
      }).toString(),
    );
    const { access_token } = await token.json();
    assert.ok(access_token);
    const deliver = (to, credential, from = owner, body = "Actual first line.\nA second one.") =>
      post(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        JSON.stringify({
          raw: gmailRawMessage({
            from,
            to,
            subject: "Screening résumé",
            body,
          }),
        }),
        { authorization: `Bearer ${credential}` },
      );
    assert.equal((await deliver(client, code)).status, 401);
    assert.equal((await deliver("outside@elsewhere.example", access_token)).status, 403);
    assert.equal((await deliver(client, access_token, candidate)).status, 403);
    assert.ok((await deliver(client, access_token)).ok);
    const first = s.inbox.get(client)[0];
    assert.equal(first.subject, "Screening résumé");
    assert.equal(first.body, "Actual first line.\nA second one.");
    assert.throws(() => s.receivePrescreen(first.id, "not my mail", "Designer"));
    assert.equal(s.inbox.get(candidate).length, 0);
    assert.ok((await deliver(candidate, access_token)).ok);
    const answer = s.receivePrescreen(
      s.inbox.get(candidate)[0].id,
      "I interviewed users for a redesign.",
      "Designer",
    );
    assert.equal(answer.to, owner);
    assert.equal(s.prescreenReturns[0].id, answer.id);
    const resume = await s.transport.fetch(sourceResume);
    assert.ok(resume.ok);
    assert.equal(resume.headers.get("content-type"), "application/pdf");
    const bytes = Buffer.from(await resume.arrayBuffer());
    assert.ok(bytes.includes(Buffer.from("Morgan Lane")));
    assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");

    assert.equal(
      typeof s.clientTurn,
      "function",
      "a client decides only from their own received submission",
    );
    const uninvited = () => assert.fail("no client model call without a client delivery");
    await assert.rejects(s.clientTurn(answer.inReplyTo, uninvited), /client.*received/i);
    const silent = await s.clientTurn(first.id, async ({ letter, documents }) => {
      assert.equal(letter.body, first.body);
      assert.deepEqual(documents, []);
      return { decision: "silent", body: null };
    });
    assert.equal(silent.reply, null);
    assert.equal(s.clientReplies.length, 0);
    const readThread = async (threadId) => {
      const response = await post(
        "https://gmailmcp.googleapis.com/mcp/v1",
        JSON.stringify({
          id: 1,
          method: "tools/call",
          params: { name: "get_thread", arguments: { threadId } },
        }),
        { authorization: `Bearer ${access_token}` },
      );
      return (await response.json()).result;
    };
    assert.deepEqual(
      (await readThread(first.threadId)).structuredContent.messages.map((m) => m.id),
      [first.id],
    );
    for (const action of ["follow_up", "advance"]) {
      assert.ok(
        (
          await deliver(
            client,
            access_token,
            owner,
            `The prescreen answer was 3 in 40 trials. Resume: ${sourceResume}`,
          )
        ).ok,
      );
      const submission = s.inbox.get(client).at(-1);
      const body = `My own ${action} about the candidate's investigation.\nPlease reply here.`;
      let decisions = 0;
      const decide = async ({ letter, documents }) => {
        decisions++;
        assert.equal(letter.id, submission.id);
        assert.equal(documents.length, 1);
        assert.equal(documents[0].sha256, createHash("sha256").update(bytes).digest("hex"));
        assert.match(documents[0].text, /Morgan Lane/);
        return { decision: action, body };
      };
      const [turn, replay] = await Promise.all([
        s.clientTurn(submission.id, decide),
        s.clientTurn(submission.id, decide),
      ]);
      assert.equal(decisions, 1);
      assert.deepEqual(turn, replay);
      assert.equal(turn.reply.from, client);
      assert.equal(turn.reply.to, owner);
      assert.equal(turn.reply.inReplyTo, submission.id);
      assert.equal(turn.reply.threadId, submission.threadId);
      assert.equal(turn.reply.body, body);
      const { structuredContent: thread } = await readThread(submission.threadId);
      assert.deepEqual(
        thread.messages.map((m) => m.id),
        [submission.id, turn.reply.id],
      );
      assert.equal(thread.messages[1].plaintextBody, body);
      assert.equal(thread.messages[1].sender, client);
      assert.deepEqual(thread.messages[1].toRecipients, [owner]);
    }
    assert.equal(s.clientReplies.length, 2);
    assert.equal(s.inbox.get(candidate).length, 1);
  } finally {
    s.close();
  }
});
