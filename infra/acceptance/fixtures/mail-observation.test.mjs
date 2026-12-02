import assert from "node:assert/strict";
import test from "node:test";
import {
  observedMailMaterial,
  observeSweepBeforePush,
  recruiterObservation,
} from "./mail-observation.mjs";

const supplier = {
  id: "m",
  thread_id: "t",
  ue_type: 2,
  campaign_id: "c",
  lead: "person@example.test",
  eaccount: "box@example.test",
  timestamp_created: "2026-12-01T00:00:01Z",
  subject: "Subject",
};
const notice = () =>
  new Request("http://127.0.0.1/hook", {
    method: "POST",
    body: JSON.stringify({
      event_type: "reply_received",
      campaign_id: "c",
      lead_email: supplier.lead,
      email_account: supplier.eaccount,
      timestamp: supplier.timestamp_created,
      reply_subject: supplier.subject,
    }),
  });
test("scheduler receives exact original before the provider is allowed to notify the product", async () => {
  const events = [];
  const result = await observeSweepBeforePush({
    request: notice(),
    mailbox: [supplier],
    pollMs: 1,
    readSweep: async (m) => {
      assert.equal(m.id, "m");
      events.push("poll");
      return events.length > 1 ? { createdAt: new Date() } : null;
    },
    deliver: async () => {
      events.push("native signed push");
      return new Response(null, { status: 202 });
    },
  });
  assert.deepEqual(events, ["poll", "poll", "native signed push"]);
  assert.equal(result.proof.pushStatus, 202);
});
test("wrong source, ambiguity or no worker event never earns a delivered callback", async () => {
  for (const mailbox of [[], [supplier, supplier], [supplier]])
    await assert.rejects(
      observeSweepBeforePush({
        request: notice(),
        mailbox,
        readSweep: async () => null,
        timeoutMs: 0,
        deliver: () => assert.fail(),
      }),
    );
});
test("participant projection includes only the recruiter's facts and public controls", () => {
  const hidden = "PRIVATE_WITNESS",
    o = recruiterObservation({
      persona: "recruiter A",
      goals: ["make contact"],
      facts: "owns a role",
      chats: [
        {
          group: { id: hidden, name: "role" },
          messages: [
            { role: "tool", text: hidden },
            { role: "bot", text: "public", source: hidden },
          ],
        },
      ],
      cards: [
        {
          chat: "role",
          text: "email draft",
          options: [],
          actions: [{ label: "Approve", secret: hidden }],
          id: hidden,
        },
      ],
      screen: { text: "hello", buttons: ["send"], fields: [], url: hidden },
      moves: [
        { move: { action: "look", secret: hidden }, candidateMail: hidden },
        { move: { action: "click", text: "Shared subject" }, invalid: "Matches 2 visible controls.", sourceId: hidden },
      ],
      privateCandidate: hidden,
      sql: hidden,
      reviewer: hidden,
    });
  assert.deepEqual(o.conversations[0].messages, [{ role: "bot", text: "public" }]);
  assert.equal(o.previousMoves[1].clickProblem, "Matches 2 visible controls.");
  assert.ok(!JSON.stringify(o).includes(hidden));
});

test("material processing requires the exact original's disposition, archive and candidate profile readback", () => {
  const original = { providerMessageId: "third", sourceId: "server", inboxId: "inbox" };
  const candidateKey = "sourced:email:riley@example.test";
  const phone = "+1 202-555-0142";
  const material = {
    ...original,
    materialReceiptId: "receipt",
    candidateKey,
    category: "contact",
    channel: "phone",
    preferredContact: true,
    source: { kind: "text", text: `Call me at ${phone}` },
  };
  const read = {
    original,
    candidateKey,
    expected: { category: "contact", value: phone },
    disposition: { ...original, outcome: "archived", materialReceiptIds: ["receipt"] },
    receipts: [{ id: "receipt", result: material }],
    profile: { status: "available", items: [material] },
  };
  assert.equal(observedMailMaterial(read), material);
  for (const change of [
    { disposition: null },
    { disposition: { ...read.disposition, outcome: "no_new_material" } },
    { receipts: [{ id: "other", result: material }] },
    { profile: { status: "available", items: [] } },
    { candidateKey: "sourced:someone-else" },
    { profile: { status: "available", items: [{ ...material, materialReceiptId: "old" }] } },
    { original: { ...original, providerMessageId: "earlier" } },
    { original: { ...original, sourceId: "other" } },
    { original: { ...original, inboxId: "other" } },
    { expected: { category: "contact", value: "+1 202-555-0111" } },
    { profile: { status: "available", items: [{ ...material, preferredContact: false }] } },
  ])
    assert.throws(() => observedMailMaterial({ ...read, ...change }));
});
