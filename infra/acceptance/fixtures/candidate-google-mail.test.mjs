import { strict as assert } from "node:assert";
import { test } from "node:test";
import { candidateGoogleMail, observeRecipientInboxes } from "./candidate-google-mail.mjs";
test("candidate sees the delivered PDF metadata and replies from their own Gmail thread", () => {
  const m=candidateGoogleMail(), a="a@branch-mail.example.test", b="b@branch-mail.example.test", owner="recruiter@branch-mail.example.test";
  assert.throws(()=>m.register(["outside@example.com"]));
  m.register([a,b]);
  m.inbox.get(a).push({id:"original",threadId:"thread",from:owner,to:a,subject:"Role",body:"Interested?",receivedAt:new Date(0).toISOString(),attachments:[{name:"JD.pdf",mimeType:"application/pdf",byteLength:4,bytes:Buffer.from("1234")}]});
  assert.equal(m.read(a)[0].attachments[0].name,"JD.pdf");
  assert.equal(m.read(a)[0].attachments[0].sha256,"03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4");
  assert.equal(m.read(a)[0].attachments[0].bytes,undefined);
  assert.throws(()=>m.reply(b,{replyTo:"original",text:"Yes"}));
  assert.equal(m.reply(a,{replyTo:"original",text:"Yes"}).thread_id,"thread");
  const separate = m.reply(a,{replyTo:"original",text:"Separate",newSubject:"Another topic"});
  assert.match(separate.id, /^[a-f0-9]{16}$/);
  assert.match(separate.thread_id, /^[a-f0-9]{16}$/);
  assert.equal(m.read(a).length,3);
  assert.equal(m.read(b).length,0);
});

test("the independent observer reads empty bystanders and detects an unauthorized delivery", async () => {
  const google = candidateGoogleMail();
  const admin = "admin@branch-mail.example.test", lead = "lead@branch-mail.example.test";
  const start = Date.now(), at = new Date(start).toISOString();
  google.register([admin, lead]);
  google.inbox.get(lead).push({id:"before",threadId:"old",to:lead,receivedAt:new Date(start-1).toISOString()});
  google.inbox.get(lead).push({id:"mistaken-forward",threadId:"current",to:lead,receivedAt:at});
  const receipts = await observeRecipientInboxes([admin,lead], a => google.read(a),start);
  assert.deepEqual(receipts.map(r => [r.address,r.receivedCount,r.deliveries.map(d=>d.id)]),
    [[admin,0,[]],[lead,1,["mistaken-forward"]]]);
  await assert.rejects(observeRecipientInboxes(["unknown@branch-mail.example.test"],a=>google.read(a),start));
});
