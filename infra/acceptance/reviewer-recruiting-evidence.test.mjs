import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { roleChats } from "./real-user-session.mjs";
import {
  savedCandidateEvidence,
  observedGmail,
  productPrinciples,
  reviewedRole,
  reviewerEvidence,
  reviewerContext,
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
  assert.deepEqual(JSON.parse(savedRoleEvidenceText({ ...saved, visibleMessageCount: 0 })), {
    name: "Opened role",
    roleId: "role-1",
    visibleMessageCount: 0,
    revision: 2,
    requirements: [],
    preferences: workspace.revision.preferences,
    brief: [],
    sourceFiles: [{ artifactId: "file-1", quote: "Built test benches." }],
  });
});

const alpha = { group: { id: "c3636bfd-636d-4cb0-bb74-e38675996f25", threadId: "thread-a", roleId: "authorized-role", name: "Alpha" }, messages: [] };
const beta = { group: { id: "role-beta", threadId: "thread-b", roleId: "second-role", name: "Beta" }, messages: [] };
const scope = ({ group }) => ({ groupId: group.id, threadId: group.threadId, roleId: group.roleId });
test("a newly opened role has its own identity even before a message is delivered", async () => {
  const plain = { id: "role-plain", name: "Other", threadId: "plain" };
  const chats = await roleChats(async (name) => {
    if (name === "groups/page") return { items: [plain, alpha.group, beta.group] };
    assert.fail("opening evidence must not depend on reading message history");
  });
  assert.deepEqual(chats, [alpha.group, beta.group]);
});
const actions = (...ids) => [{ replyTo: ids.map((groupId) => ({ groupId, messageId: "action" })) }];

test("only the last action's newly opened role, including a request-linked main-chat card", () => {
  const main = {
    group: { id: "main" },
    messages: [{ roleCardGroupId: beta.group.id, requestMessageIds: ["action"] }],
  };
  const chats = [alpha, beta, main, { group: { id: "role-plain", threadId: "thread-other" }, messages: [] }];
  assert.equal(selectedReviewChat(chats, actions("role-plain"), new Set()), null);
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
test("a fresh branch play supplies sender receipts without enabling Stage review", async (t) => {
  const env = {};
  t.mock.property(process, "env", env);
  const senderReads = [{ effectId: "receipt", completedAt: 1, displayName: "Outreach" }];
  const input = {
    email: "unused", initialRole: undefined,
    fresh: true, chats: [alpha, beta], turns: actions(alpha.group.id), previousGroupIds: new Set(),
    startedAt: 0, cookie: "better-auth.session_token=test", rpc: async () => [],
    snapshot: async ({ groupId, threadId, roleId }) => ({ groupId, threadId, roleId, senderReads, memory: [], referencedArtifacts: [] }),
  };
  env.RAKAZO_SIM_BRANCH_REVISION = "a".repeat(40);
  assert.equal(await reviewerEvidence(input), undefined);
  env.RAKAZO_SIM_REVIEW_SANDBOX = "branch";
  assert.equal(await reviewerEvidence({ ...input, fresh: false }), undefined);
  const evidence = await reviewerEvidence(input);
  assert.equal(evidence?.role?.groupId, alpha.group.id);
  assert.ok(reviewerContext(evidence).includes(JSON.stringify(senderReads)));
  delete env.RAKAZO_SIM_BRANCH_REVISION;
  assert.equal(await reviewerEvidence(input), undefined);
});

test("disabled or reused accounts do no reads; an unavailable observation stays unknown", async () => {
  const input = {
    enabled: true,
    fresh: true,
    email: "unused",
    initialRole: undefined,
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
    ...scope(alpha), memory: [], candidateNotes, referencedArtifacts: [], effects: [],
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
    ...scope(alpha),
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
  for (const field of ["groupId", "threadId", "roleId"])
    await assert.rejects(() => reviewedRole(assert.fail, chat, { ...observation, [field]: "other" }), /Role scope mismatch/);
});

test("reads each confirmed candidate's actual profile once in the authenticated role alongside the original disposition", async () => {
  const original = {candidateKey:"linkedin:/in/role-person",sourceId:"gmail-1",messageId:"original",disposition:{outcome:"archived"}};
  const calls=[];
  const result=await reviewedRole(async (path,args)=>{
    calls.push([path,args]);
    return {status:"available",items:[{materialReceiptId:"filed"}]};
  },alpha,{...scope(alpha),memory:[],referencedArtifacts:[],candidateNotes:[],effects:[],confirmedOriginals:[original,{...original,messageId:"other"}]});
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

test("each role this play opened reaches the reviewer with its own memory, apart from its brief", async () => {
  const main = {
    group: { id: "main" },
    messages: [alpha, beta].map(({ group }) => ({ roleCardGroupId: group.id, requestMessageIds: ["action"] })),
  };
  const reads = [];
  const evidence = await reviewerEvidence({
    enabled: true, fresh: true, email: "unused", initialRole: undefined, startedAt: 0,
    chats: [alpha, beta, main], turns: actions("main"), previousGroupIds: new Set(),
    cookie: "better-auth.session_token=test", rpc: async () => [],
    snapshot: async ({ groupId, threadId, roleId }) => {
      reads.push({ groupId, threadId, roleId });
      return { groupId, threadId, roleId, memory: [{ path: "/memories/conversation/notes.md", content: `note for ${groupId}` }], referencedArtifacts: [] };
    },
  });
  assert.deepEqual(reads, [alpha, beta].map(scope));
  assert.deepEqual(
    evidence.roles.map(({ groupId, memory }) => ({ groupId, notes: memory.map(({ content }) => content) })),
    [alpha, beta].map(({ group }) => ({ groupId: group.id, notes: [`note for ${group.id}`] })),
  );
  assert.equal(evidence.role, null);
});

test("the judge reads every product principle from the file that keeps them", () => {
  const kept = readFileSync(new URL("../../docs/product/principles.md", import.meta.url), "utf8").trim();
  const rubric = productPrinciples();
  assert.ok(rubric.endsWith(kept));
  for (const n of [5, 17, 22]) assert.match(rubric, new RegExp(`\\*\\*P${n}\\.`));
});

test("role chat reload readings reach the reviewer beside the main chat reload", () => {
  const runner = readFileSync(new URL("./simulated-customer.mjs", import.meta.url), "utf8");
  const evidence = runner.slice(runner.indexOf("const cardEvidence = {"), runner.indexOf("const files = {"));
  assert.match(evidence, /result\.mainChatReload \? \{ mainChatBeforeAndAfterBrowserReload: result\.mainChatReload \}/);
  assert.match(evidence, /result\.roleChatReloads \? \{ roleChatsBeforeAndAfterBrowserReload: result\.roleChatReloads \}/);
});
