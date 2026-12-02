import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gmailRawMessage } from "../../../packages/adapters/src/gmail-message.ts";
import { driveCandidateReplies } from "../candidate-actors.mjs";
import { JOURNEYS } from "../simulated-journeys.mjs";
import { candidateGoogleMail } from "./candidate-google-mail.mjs";
import { gmailHost, isolatedGoogle } from "./isolated-google.mjs";
import { panelMailboxProblems } from "./panel-mailbox.mjs";

test("ten isolated personal inboxes preserve independent replies, silence, original-thread follow-ups and full Gmail reads", async () => {
  const panel = JOURNEYS.find(j => j.isolatedPanelGmail);
  const candidates = panel.candidates(["recipient@branch-mail.example.test"], "paneltest");
  const addresses = candidates.map(c => c.address);
  const boxes = candidateGoogleMail();
  boxes.register(addresses);
  const origin = "http://127.0.0.1:5180", owner = "recruiter@branch-mail.example.test";
  const google = isolatedGoogle({...boxes, loopbackOrigin: origin, panelEvidence:true});
  const request = (url, body, token) => google.fetch(new URL(url), {
    method:"POST", body, headers: token ? {authorization:"Bearer "+token} : {},
  });
  const redirect = origin + "/mcp/oauth/callback";
  const {client_id} = await (await request("https://accounts.google.com/register",
    JSON.stringify({redirect_uris:[redirect]}))).json();
  const verifier = "isolated-panel-registration-and-authorization-code-verifier";
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.search = new URLSearchParams({client_id,redirect_uri:redirect,code_challenge_method:"S256",
    code_challenge:createHash("sha256").update(verifier).digest("base64url"),
    scope:"https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly"});
  const code = google.consent(auth.href).searchParams.get("code");
  const {access_token: token} = await (await request("https://oauth2.googleapis.com/token",
    new URLSearchParams({client_id,grant_type:"authorization_code",code,code_verifier:verifier,redirect_uri:redirect}).toString())).json();
  const send = (to, body, original) => {
    const id = original && "<" + original.id + "@branch-mail.example.test>";
    return request("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", JSON.stringify({
      raw:gmailRawMessage({from:owner,to,subject:"Introduction",body,...(id ? {reply:{inReplyTo:id,references:[id]}} : {})}),
      ...(original ? {threadId:original.thread_id} : {}),
    }),token);
  };
  assert.equal((await send("outside@branch-mail.example.test","Unregistered")).status,403);
  for (const c of candidates) assert.equal((await send(c.address,"Message to " + c.name)).status,200);
  const readAll = () => addresses.flatMap(address => boxes.read(address));
  const decisions = [];
  await driveCandidateReplies({
    candidates,mail:readAll(),attempted:new Set(),decisions,mode:"autonomous",
    askCandidate: async prompt => {
      const input = JSON.parse(prompt), index = candidates.findIndex(c => c.name === input.name);
      assert.equal(input.mail.length,1);
      assert.equal(input.mail[0].to, candidates[index].address);
      if (index > 1) return {action:"silence"};
      return {action:"reply",messageId:input.mail[0].id,body:"Private question from "+input.name};
    },
    postReply: async reply => {
      const original = readAll().find(m => m.id === reply.replyTo);
      return boxes.reply(original.lead,reply);
    },
  });
  for (const actor of decisions.filter(d=>d.action==="reply")) {
    const incoming = boxes.read(actor.address).find(m=>m.id===actor.deliveredId);
    const read = await (await request("https://"+gmailHost+"/mcp/v1",JSON.stringify({
      id:2,method:"tools/call",params:{name:"get_thread",arguments:{threadId:incoming.thread_id}},
    }),token)).json();
    assert.ok(read.result.structuredContent.messages.some(m=>m.id===incoming.id && m.plaintextBody===actor.body));
    assert.equal((await send(actor.address,"Your authorized reply",incoming)).status,200);
  }
  const result = {mail:readAll(),candidateDecisions:decisions,panelMailbox:{
    recipients:addresses,provider:google.mailReceipts(),otherTransport:[],
  }};
  assert.deepEqual(panelMailboxProblems(result),[]);
  result.candidateDecisions[0].messageIds.push(boxes.read(addresses[1])[0].id);
  result.panelMailbox.provider.reads = [];
  assert.ok(panelMailboxProblems(result).some(x => x.includes("cross-recipient")));
  assert.ok(panelMailboxProblems(result).some(x => x.includes("did not read")));
});
