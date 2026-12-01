import { strict as assert } from "node:assert";
import { test } from "node:test";
import { candidateGoogleMail } from "./candidate-google-mail.mjs";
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
