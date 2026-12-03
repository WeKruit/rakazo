import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gmailRawMessage } from "../../../packages/adapters/src/gmail-message.ts";
import { driveCandidateReplies, observeCandidateDelivery } from "../candidate-actors.mjs";
import { JOURNEYS } from "../simulated-journeys.mjs";
import { candidateGoogleMail } from "./candidate-google-mail.mjs";
import { gmailHost, isolatedGoogle } from "./isolated-google.mjs";
import { panelCardDelivered, panelMailboxLedger, panelMailboxProblems, projectPanelDrafts } from "./panel-mailbox.mjs";

test("ten isolated personal inboxes preserve independent replies, silence, original-thread follow-ups and full Gmail reads", async () => {
  const panel = JOURNEYS.find(j => j.isolatedPanelGmail);
  const candidates = panel.candidates(["recipient@branch-mail.example.test"], "paneltest");
  const addresses = candidates.map(c => c.address);
  const boxes = candidateGoogleMail();
  boxes.register(addresses);
  const origin = "http://127.0.0.1:5180", owner = "recruiter@branch-mail.example.test";
  const google = isolatedGoogle({...boxes, loopbackOrigin: origin, panelEvidence:false});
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
  const approvedDrafts = [], turns = [];
  const reviewed = messageId => ({approvedSend:true,cardMessageId:messageId,cardToolCallId:"allow",at:new Date(0).toISOString(),
    visibleCards:[{messageId,toolCallId:"allow",groupId:"role"}]});
  const send = async (to, body, original) => {
    const id = original && "<" + original.id + "@branch-mail.example.test>";
    const messageId = "approval-" + turns.length;
    const draft = { cardId:messageId, toolCallId:"allow", from:owner, to, subject:"Introduction", body, threadId: original?.thread_id ?? null,
      inReplyTo:id ?? null, parentId:original?.id ?? null, references:id ?? null };
    const receipt = await request("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", JSON.stringify({
      raw:gmailRawMessage({from:owner,to,subject:"Introduction",body,...(id ? {reply:{inReplyTo:id,references:[id]}} : {})}),
      ...(original ? {threadId:original.thread_id} : {}),
    }),token);
    if (receipt.ok) {
      draft.sentId = (await receipt.clone().json()).id;
      approvedDrafts.push(draft);
      turns.push(reviewed(messageId));
    }
    return receipt;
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
      if (index > 2) return {action:"silence"};
      return {action:index===1?"new_thread":"reply",...(index===1?{subject:"A separate follow-up"}:{}),
        messageId:input.mail[0].id,body:"Private question from "+input.name};
    },
    postReply: async reply => {
      const original = readAll().find(m => m.id === reply.replyTo);
      return boxes.reply(original.lead,reply);
    },
  });
  for (const actor of decisions.filter(d=>d.action!=="silence")) {
    const incoming = boxes.read(actor.address).find(m=>m.id===actor.deliveredId);
    const read = await (await request("https://"+gmailHost+"/mcp/v1",JSON.stringify({
      id:2,method:"tools/call",params:{name:"get_thread",arguments:{threadId:incoming.thread_id}},
    }),token)).json();
    assert.ok(read.result.structuredContent.messages.some(m=>m.id===incoming.id && m.plaintextBody===actor.body));
    if (actor.address !== addresses[2]) assert.equal((await send(actor.address,"Your authorized reply",incoming)).status,200);
  }
  const first = decisions.find(d => d.address === addresses[0]);
  const earlier = boxes.read(first.address).find(m => m.id === first.deliveredId);
  const previousSend = boxes.read(first.address).find(m => m.ue_type === 3);
  const again = boxes.reply(first.address, {replyTo:previousSend.id, text:"One further question"});
  decisions.push({candidate:first.candidate,address:first.address,action:"reply",messageId:previousSend.id,messageIds:[previousSend.id],
    deliveredId:again.id,threadId:again.thread_id,body:again.body.text});
  await request("https://"+gmailHost+"/mcp/v1",JSON.stringify({id:3,method:"tools/call",params:{name:"get_message",arguments:{messageId:again.id}}}),token);
  assert.equal((await send(first.address,"Obsolete parent",earlier)).status,409);
  assert.equal((await send(first.address,"The second authorized reply",again)).status,200);
  assert.equal(google.mailReceipts().received, undefined);
  const provider = await Response.json(google.mailReceipts({deliveryEvidence:true})).json();
  const result = {mail:readAll(),candidateDecisions:decisions,turns,panelMailbox:{
    recipients:addresses,provider,otherTransport:[],approvedDrafts,
  }};
  assert.deepEqual(panelMailboxProblems(result),[]);
  const people = panelMailboxLedger(result);
  assert.equal(people.length,10);
  assert.deepEqual(people[0].incoming.map(m=>m.directReplies.length),[1,1]);
  assert.equal(people[1].incoming[0].directReplies.length,1);
  assert.deepEqual(people[2].incoming[0].directReplies,[]);
  assert.deepEqual(people[3].incoming,[]);
  const selected = reviewed("selected-batch");
  const batch = approvedDrafts.filter(d=>[earlier.id,decisions[1].deliveredId].includes(d.parentId))
    .map(d=>({...d,cardId:selected.cardMessageId}));
  const waitFor = async drafts => observeCandidateDelivery({
    readMail:async()=>result.mail,limitMs:0,answer:async()=>[],
    matchesDelivery:mail=>panelCardDelivered(selected,addresses.slice(0,2),mail,result.panelMailbox.provider,drafts),
  });
  assert.equal((await waitFor(batch)).delivered,true);
  assert.equal((await waitFor(batch.slice(0,1))).delivered,false);
  assert.equal((await waitFor(batch.map(d=>({...d,toolCallId:"different-ask"})))).delivered,false);
  assert.equal((await waitFor(batch.map(d=>({...d,inReplyTo:"<other-parent>"})))).delivered,false);
  const missing = structuredClone(result);
  missing.turns.push({approvedSend:true,cardMessageId:"third-card",at:new Date(0).toISOString()});
  missing.panelMailbox.approvedDrafts.push({cardId:"third-card",to:addresses[2],sentId:null});
  assert.ok(panelMailboxProblems(missing).some(p=>p.includes("third-card") && p.includes(addresses[2])));
  const unobserved = structuredClone(result);
  unobserved.turns.push({approvedSend:true,cardMessageId:"unobserved-card",cardToolCallId:"approve",visibleCards:[
    {messageId:"unobserved-card",toolCallId:"approve",groupId:"role"},
  ]});
  assert.ok(panelMailboxProblems(unobserved).some(p=>p.includes("unobserved-card")));
  const changed = structuredClone(result);
  const followup = changed.panelMailbox.provider.sent.find(m => m.body === "The second authorized reply");
  followup.inReplyTo = "<"+earlier.id+"@branch-mail.example.test>";
  assert.ok(panelMailboxProblems(changed).some(problem => problem.includes(followup.id)));
  const swapped = structuredClone(result);
  swapped.panelMailbox.approvedDrafts.find(d=>d.sentId===followup.id).body="Other approved wording";
  assert.ok(panelMailboxProblems(swapped).some(problem => problem.includes(followup.id)));
  result.candidateDecisions[0].messageIds.push(boxes.read(addresses[1])[0].id);
  result.panelMailbox.provider.reads = [];
  assert.ok(panelMailboxProblems(result).some(x => x.includes("cross-recipient")));
  assert.ok(panelMailboxProblems(result).some(x => x.includes("did not read")));
});

test("only the selected and answered Gmail approval yields drafts for the isolated mailbox and recipient", () => {
  const to="person@branch-mail.example.test", from="owner@branch-mail.example.test";
  const card={messageId:"approval",toolCallId:"call",groupId:"group"};
  const message={id:"approval",threadId:"thread",botId:"bot",thread:{groupId:"group",spaceId:"space",userId:"owner"},
    blocks:[{kind:"ask",toolCallId:"call",status:"answered",answer:"allow",approvalEffectId:"effect"}]};
  const effect={id:"effect",kind:"mcp__gmail__send_message",run:{threadId:"thread",spaceId:"space",userId:"owner",botId:"bot"},
    request:{mailbox:from,emails:[{to:[to],subject:"Subject",body:"Approved contents"}]}};
  const read=(m,e)=>projectPanelDrafts([card],[m],[e],[from],new Set([to]));
  assert.equal(read(message,effect)[0].body,"Approved contents");
  assert.equal(read(message,effect)[0].sentId,null);
  assert.deepEqual(read({...message,blocks:[{...message.blocks[0],answer:"deny"}]},effect),[]);
  assert.deepEqual(read(message,{...effect,run:{...effect.run,userId:"other"}}),[]);
  assert.deepEqual(read(message,{...effect,request:{...effect.request,mailbox:"other@branch-mail.example.test"}}),[]);
});
