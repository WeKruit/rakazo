import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { follows, observedApprovalEvents, unfollowAll } from "./real-user-session.mjs";
import { mailReplyChainProblems } from "./candidate-actors.mjs";
import {
  savedCandidateEvidence,
  readMailEvidence,
  observedGmail,
  reviewedRole,
  reviewerEvidence,
  savedRoleEvidence,
  savedRoleEvidenceText,
  selectedReviewChat,
} from "./reviewer-recruiting-evidence.mjs";

test("all saved fields of the opened revision reach each reviewer's evidence", () => {
  const workspace = {
    role: { id: "role-1" },
    revision: {
      revision: 2,
      criteria: [],
      preferences: ["Named owner and interview arrangement"],
      brief: null,
      sourceRefs: [
        { id: "message", anchor: { kind: "message", messageId: "m1" } },
        { id: "pdf", quote: "Built test benches.", anchor: { kind: "artifact", artifact: { artifactId: "file-1" } } },
      ],
    },
  };
  const saved = savedRoleEvidence("Opened role", workspace);
  assert.deepEqual(JSON.parse(savedRoleEvidenceText(saved)), {
    name: "Opened role",
    roleId: "role-1",
    revision: 2,
    requirements: [],
    preferences: workspace.revision.preferences,
    brief: [],
    sourceFiles: [{ artifactId: "file-1", quote: "Built test benches." }],
  });
});

const alpha = { group: { id: "role-alpha", name: "Alpha" }, messages: [] };
const beta = { group: { id: "role-beta", name: "Beta" }, messages: [] };
const actions = (...ids) => [{ replyTo: ids.map((groupId) => ({ groupId, messageId: "action" })) }];

test("only the last action's newly opened role, including a request-linked main-chat card", () => {
  const main = {
    group: { id: "main" },
    messages: [{ roleCardGroupId: beta.group.id, requestMessageIds: ["action"] }],
  };
  const chats = [alpha, beta, main];
  assert.equal(selectedReviewChat(chats, actions("main"), new Set()), beta);
  assert.equal(selectedReviewChat(chats, actions(alpha.group.id), new Set()), alpha);
  assert.equal(selectedReviewChat(chats, actions(alpha.group.id), new Set([alpha.group.id])), null);
  const initial = { groupId: alpha.group.id };
  assert.equal(selectedReviewChat(chats, actions(alpha.group.id), new Set([alpha.group.id]), initial), alpha);
  assert.equal(selectedReviewChat(chats, actions(beta.group.id), new Set([alpha.group.id]), initial), null);
  assert.equal(selectedReviewChat(chats, actions(alpha.group.id, beta.group.id), new Set()), null);
  assert.equal(
    selectedReviewChat(chats, [...actions(alpha.group.id), ...actions("unknown")], new Set()),
    null,
  );
});

test("Gmail evidence uses only the current actor's enabled configured connection across pages", async () => {
  const row = {
    enabled: true,
    hasSecret: true,
    endpoint: "https://gmailmcp.googleapis.com/mcp/v1/",
  };
  const seen = [];
  const yes = await observedGmail(async (name, { offset }) => {
    assert.equal(name, "mcp/servers/list");
    seen.push(offset);
    return offset ? [row] : Array.from({ length: 200 }, () => ({ ...row, enabled: false }));
  });
  assert.equal(yes, true);
  assert.deepEqual(seen, [0, 200]);
  assert.equal(
    await observedGmail(async () => [
      { ...row, hasSecret: false },
      { ...row, endpoint: "https://another.invalid" },
    ]),
    false,
  );
});
test("disabled or reused accounts do no reads; an unavailable observation stays unknown", async () => {
  const input = {
    enabled: true,
    fresh: true,
    email: "unused",
    chats: [alpha],
    turns: actions(alpha.group.id),
    previousGroupIds: new Set(),
    cookie: "",
    startedAt: 0,
    rpc: async () => {
      throw new Error("unavailable");
    },
    snapshot: async () => assert.fail("requires a live account session"),
  };
  assert.equal(await reviewerEvidence({ ...input, enabled: false }), undefined);
  assert.equal(await reviewerEvidence({ ...input, fresh: false }), undefined);
  const result = await reviewerEvidence(input);
  assert.equal(result.account.gmailConnected, null);
  assert.equal(result.role.status, "unobserved");
});
test("preserves the selected person's role-scoped notes independently of shared memory", async () => {
  const candidateNotes = [{ candidateKey: "sourced:person", body: "Use the address in the client's message" }];
  const saved = await reviewedRole(async () => assert.fail(), alpha, {
    groupId: alpha.group.id, memory: [], candidateNotes, referencedArtifacts: [], effects: [],
  });
  assert.deepEqual(saved.candidateNotes, candidateNotes);
  assert.deepEqual(saved.memory, []);
});

test("an exact selected version can be read without providing a reference answer; wrong role, version or bytes cannot", async () => {
  const content = "Subject: rôle\r\n\r\nApproved text.  ";
  const bytes = Buffer.from(content);
  const ref = {
    id: "asset",
    version: 2,
    size: bytes.length,
    hash: createHash("sha256").update(bytes).digest("hex"),
  };
  const observation = {
    groupId: alpha.group.id,
    memory: [{ path: "MEMORY.md", content: "Use asset after approval" }],
    referencedArtifacts: [ref],
    effects: [],
    observedAt: "2026-11-30T14:00:00Z",
  };
  const chat = {
    ...alpha,
    messages: [
      { id: "earlier", role: "bot", text: content.toLowerCase() },
      { id: "newer", role: "bot", text: "Intro\n" + content + "\nSuffix" },
      { id: "pending", sendCard: true, controls: "[Send]" },
    ],
  };
  const dto = {
    id: ref.id,
    name: "mail.md",
    groupId: alpha.group.id,
    version: 2,
    size: bytes.length,
    contentBase64: bytes.toString("base64"),
  };
  async function get(overrides) {
    const record = await reviewedRole(
      async (route, params) => {
        assert.deepEqual(
          [route, params],
          ["artifacts/get", { groupId: alpha.group.id, artifactId: "asset" }],
        );
        return { ...dto, ...overrides };
      },
      chat,
      observation,
    );
    return record;
  }
  const record = await get({});
  assert.deepEqual(
    record.referencedFiles[0].containedVerbatimIn.map((m) => m.id),
    ["newer"],
  );
  assert.equal(record.referencedFiles[0].content, content);
  assert.equal(record.sendCards[0].visibleControls, "[Send]");
  for (const overrides of [
    { groupId: beta.group.id },
    { version: 1 },
    { contentBase64: Buffer.from(content.replace("text", "test")).toString("base64") },
  ]) {
    const file = (await get(overrides)).referencedFiles[0];
    assert.equal(file.status, "unverified");
    assert.equal(file.content, undefined);
  }
  await assert.rejects(() =>
    reviewedRole(() => assert.fail(), chat, { ...observation, groupId: beta.group.id }),
  );
});

test("reads each confirmed candidate's actual profile once in the authenticated role alongside the original disposition", async () => {
  const original = {candidateKey:"linkedin:/in/role-person",sourceId:"gmail-1",messageId:"original",disposition:{outcome:"archived"}};
  const calls=[];
  const result=await reviewedRole(async (path,args)=>{
    calls.push([path,args]);
    return {status:"available",items:[{materialReceiptId:"filed"}]};
  },alpha,{groupId:alpha.group.id,roleId:"authorized-role",memory:[],referencedArtifacts:[],candidateNotes:[],effects:[],confirmedOriginals:[original,{...original,messageId:"other"}]});
  assert.deepEqual(calls,[["recruiting/notes/materials",{roleId:"authorized-role",candidateKeys:["sourced:linkedin:/in/role-person"]}]]);
  assert.equal(result.candidateProfiles[0].items[0].materialReceiptId,"filed");
  assert.equal(result.candidateProfiles[0].originals[0].disposition.outcome,"archived");
  await assert.rejects(()=>reviewedRole(()=>{throw Error("unexpected read")},beta,{groupId:alpha.group.id}),/Role scope mismatch/);
});


test("a search review reads the product ranking and qualification with their original provenance", () => {
  const ranking = { source: "exa", state: "current", grade: "Strong", score: 0,
    reason: "The original finding.", sourceEffectId: "assessment-effect", providerEffectId: "exa-receipt", roleRevisionId: "rev-1" };
  const qualification = { state: "pending", reason: "One hard requirement awaits evidence." };
  const person = { name: "A", candidateKey: "person-a", decision: null, ranking, qualification };
  const stored = savedCandidateEvidence(person);
  assert.deepEqual(stored.exa, ranking);
  assert.deepEqual(stored.qualification, qualification);
  assert.equal(savedCandidateEvidence({ ...person, ranking: { ...ranking, source: "reviewer" } }).exa, null);
  assert.equal(savedCandidateEvidence({ candidateKey: "person-b" }).qualification, null);
});

test("a person's saved contact email reaches the reviewer's evidence", () => {
  const found = { address: "a@example.com", type: "work", status: "RISKY", notice: "risky" };
  const stored = savedCandidateEvidence({
    candidateKey: "person-c",
    email: "a@example.com",
    emailSource: "contact_lookup",
    contactLookup: found,
  });
  assert.deepEqual(stored.contactLookup, found);
  assert.equal(stored.email, "a@example.com");
  assert.equal(stored.emailSource, "contact_lookup");
  assert.equal(savedCandidateEvidence({ candidateKey: "person-d", contactLookup: "none_found" }).contactLookup, "none_found");
  assert.equal("email" in savedCandidateEvidence({ candidateKey: "person-e" }), false);
});

async function mailboxReaderFixture({ campaign = false, changeEvent = () => {}, revision = "fixture-sha" } = {}) {
  const draft = { from: "sender@example.test", to: ["candidate@example.test"], cc: [], bcc: [], subject: "Role opening", body: "Approved copy" };
  const hash = "a".repeat(64), groupId = "role-reader";
  const shown = { groupId, messageId: "current-card", toolCallId: "current-tool", runId: "current-run",
    approvalEffectId: "current-effect", approvalEvidenceHash: hash, recipients: draft.to,
    reviewedEmails: [draft], ...(!campaign ? { mailReply: { ...draft, status: "needs_approval", sentAt: null } } : {}) };
  const event = { id: "actual-event", type: "effect.approval.answered", threadId: "thread-reader", spaceId: "space-reader",
    runId: shown.runId, seq: 1, createdAt: "2026-01-01T00:01:01Z", payload: {
      effectId: shown.approvalEffectId, messageId: shown.messageId, answer: "allow", requestHash: hash,
      answeredByUserId: "user-reader", extraPrivateValue: "must-not-leak",
    } };
  changeEvent(event);
  const calls = [];
  const rpc = async (name, input) => {
    calls.push({ name, input });
    if (name === "me") return { userId: "user-reader", spaceId: "space-reader", extraPrivateValue: "must-not-leak" };
    assert.equal(input.groupId, groupId);
    if (name === "threads/head") return { threadId: "thread-reader", cursor: 0 };
    assert.equal(name, "threads/messages");
    return { messages: [{ id: shown.messageId, runId: shown.runId, blocks: [{ kind: "ask", toolCallId: shown.toolCallId,
      approvalEffectId: shown.approvalEffectId, approvalEvidenceHash: hash, status: "answered", answer: "allow",
      reviewedEmails: [draft], ...(!campaign ? { mailReply: { ...draft, status: "sent", sentEmailId: "exact-sent", sentAt: "2026-01-01T00:01:02Z" } } : {}),
    }] }] };
  };
  rpc.revision = async () => { calls.push({ name: "ready-revision" }); return revision; };
  let opened;
  const ready = new Promise(resolve => { opened = resolve; });
  rpc.stream = async function* (name, input, signal) {
    assert.equal(name, "threads/subscribe"); assert.equal(input.groupId, groupId);
    yield event;
    opened();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  };
  follows(rpc, [{ id: groupId }]);
  await ready;
  const input = { rpc, startedAt: Date.parse("2026-01-01T00:00:00Z"), origin: "http://127.0.0.1:3000", sha: "fixture-sha",
    turns: [{ approvedSend: true, at: "2026-01-01T00:01:00Z", cardMessageId: shown.messageId, cardToolCallId: shown.toolCallId, visibleCards: [shown] }],
    mail: [{ id: "exact-sent", thread_id: "provider-thread" }, { id: "unrelated-fresh-send", thread_id: "other-thread" }],
  };
  return { input, calls, close: () => unfollowAll(rpc) };
}

test("the real runner reader consumes owned RPC approval records and exact stored sentEmailId without new permissions", async () => {
  const fixture = await mailboxReaderFixture();
  try {
    const result = await readMailEvidence(fixture.input);
    assert.equal(result.environment, "fixture"); assert.equal(result.sha, "fixture-sha");
    assert.equal(result.approvals.length, 1); assert.equal(result.approvals[0].eventId, "actual-event");
    assert.equal(result.approvals[0].effectId, "current-effect");
    assert.equal(result.sends.length, 1); assert.equal(result.sends[0].providerMessageId, "exact-sent");
    assert.deepEqual(result.missing, ["native_inbound_input_receipt"]);
    assert.deepEqual(result.notifications, []);
    assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
    assert.deepEqual(new Set(fixture.calls.map(call => call.name)), new Set(["threads/head", "threads/messages", "me", "ready-revision"]));
    assert.equal(observedApprovalEvents(fixture.input.rpc, ["other-role"], 0).length, 0);
    assert.ok(mailReplyChainProblems({ mailEvidence: result }).length);
  } finally { fixture.close(); }
});

test("campaign approval cannot borrow an unrelated fresh provider message, and unknown versions remain unobserved", async () => {
  for (const options of [{ campaign: true }, { revision: "other-sha" }]) {
    const fixture = await mailboxReaderFixture(options);
    try {
      const result = await readMailEvidence(fixture.input);
      assert.equal(result.sends.length, 0);
      if (options.campaign) {
        assert.equal(result.approvals.length, 1);
        assert.ok(result.missing.includes("exact_effect_to_provider_message_receipt"));
      } else {
        assert.equal(result.environment, "unobserved");
        assert.equal(result.approvals.length, 0);
      }
    } finally { fixture.close(); }
  }
});

test("the RPC reader rejects wrong actor, effect, card, run, thread, request hash and old approvals", async () => {
  for (const changeEvent of [
    event => { event.payload.answeredByUserId = "other-user"; },
    event => { event.payload.effectId = "other-effect"; },
    event => { event.payload.messageId = "old-card"; },
    event => { event.runId = "other-run"; },
    event => { event.threadId = "other-thread"; },
    event => { event.payload.requestHash = "b".repeat(64); },
    event => { event.createdAt = "2026-01-01T00:00:59Z"; },
  ]) {
    const fixture = await mailboxReaderFixture({ changeEvent });
    try {
      const result = await readMailEvidence(fixture.input);
      assert.equal(result.approvals.length, 0); assert.equal(result.sends.length, 0);
      assert.deepEqual(result.missing, ["persisted_current_card_approval"]);
    } finally { fixture.close(); }
  }
});
