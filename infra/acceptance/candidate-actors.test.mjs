import assert from "node:assert/strict";
import { test } from "node:test";
import {
  candidateDeliveryArrived,
  candidateMailForPlay,
  candidateProfileMaterials,
  driveCandidateReplies,
  interestReplyProblems,
  observeCandidateDelivery,
} from "./candidate-actors.mjs";
import { JOURNEYS } from "./simulated-journeys.mjs";

const address = "one+run@candidate.example.test";
const sender = "sender@branch-mail.example.test";
const since = Date.parse("2026-01-01T00:00:00Z");
const records = [{ groupId: "role-A", campaign: { id: "campaign-A", mailbox: sender } }];
const candidate = { name: "One", address, persona: "Private candidate preference" };
const email = (id, type, overrides = {}) => ({
  id,
  ue_type: type,
  thread_id: "thread-A",
  eaccount: sender,
  campaign_id: "campaign-A",
  timestamp_created: "2026-01-01T00:00:30Z",
  subject: "Platform opening",
  lead: address,
  from_address_email: type === 2 ? address : sender,
  to_address_email_list: type === 2 ? sender : address,
  body: { text: id },
  ...overrides,
});

test("interest journey has separate actor goals and evaluator instructions", () => {
  const j = JOURNEYS.find((journey) => journey.name === "candidate-interest-original-thread");
  assert.ok(j);
  const [c] = j.candidates(["internal@example.test"], "123");
  assert.ok(c.persona.includes("https://"));
  assert.ok(
    !j.facts(["internal@example.test"], "123").includes(c.persona.match(/https:\/\/\S+/)[0]),
  );
  assert.ok(j.reviewCriteria && !j.goals.join(" ").includes(j.reviewCriteria));
});

test("candidate acts only on current addressed and delivered mail, once per stimulus", async () => {
  const foreign = [
    email("foreign", 1, { campaign_id: "another-role" }),
    email("old", 1, { timestamp_created: "2025-01-01T00:00:00Z" }),
    email("wrong sender", 1, { eaccount: "another@mail.test" }),
    email("misdirected", 1, { to_address_email_list: "someone@else.test" }),
  ];
  const attempted = new Set();
  const prompts = [];
  const posts = [];
  const run = async (raw) =>
    driveCandidateReplies({
      candidates: [candidate],
      mail: candidateMailForPlay(raw, records, since),
      attempted,
      askCandidate: async (prompt) => {
        prompts.push(prompt);
        return { reply: "I am interested." };
      },
      postReply: async (input) => {
        posts.push(input);
        return { id: "reply-id" };
      },
    });
  assert.deepEqual(await run(foreign), []);
  const delivered = [...foreign, email("first", 1)];
  const answers = await run(delivered);
  assert.equal(answers[0].replyTo, "first");
  assert.equal(answers[0].id, "reply-id");
  assert.equal(posts[0].replyTo, "first");
  assert.deepEqual(await run(delivered), []);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Private candidate preference/);
  assert.doesNotMatch(prompts[0], /foreign|wrong sender|misdirected/);
});

test("mail receipt check requires the original thread, two acted-on approvals and one copy", () => {
  const base = { ...email("first", 1), body: { text: "Interested?" } };
  const material = "https://case.example.test/resume.pdf";
  const incoming = email("inbound", 2, {
    body: { text: `Email is best for me. ${material}` },
    timestamp_created: "2026-01-01T00:00:40Z",
  });
  const outgoing = email("last", 3, { timestamp_created: "2026-01-01T00:01:00Z" });
  const allowed = (card) => ({
    turn: 1,
    approvedSend: true,
    cardMessageId: card.messageId,
    at: "2026-01-01T00:00:20Z",
    visibleCards: [card],
  });
  const first = allowed({ groupId: "role-A", messageId: "approval-1", recipients: [address] });
  const reply = allowed({
    groupId: "role-A",
    messageId: "approval-2",
    recipients: [address],
    mailReply: {
      inReplyTo: { emailId: "inbound", threadId: "thread-A", sourceId: "role-mailbox" },
      from: sender,
      to: [address],
      subject: "Platform opening",
      body: "last",
    },
  });
  const result = {
    records,
    mail: [base, incoming, outgoing],
    turns: [
      { ...first, candidateMail: [{ id: "inbound", replyTo: "first", text: incoming.body.text }] },
      { ...reply, at: "2026-01-01T00:00:50Z" },
    ],
    actorRecipient: address,
    candidateMaterial: material,
    profileMaterials: {
      groupId: "role-A",
      email: address,
      candidateKeys: ["sourced:case"],
      items: [
        {
          candidateKey: "sourced:case",
          category: "resume",
          currentResume: true,
          providerMessageId: "inbound",
          sourceId: "role-mailbox",
          source: { kind: "url", url: material },
        },
        {
          candidateKey: "sourced:case",
          category: "contact",
          preferredContact: true,
          channel: "email",
          providerMessageId: "inbound",
          sourceId: "role-mailbox",
          source: { kind: "text", text: "Email is best for me." },
        },
      ],
    },
  };
  assert.deepEqual(interestReplyProblems(result), []);
  for (const patch of [
    { profileMaterials: undefined },
    { profileMaterials: { ...result.profileMaterials, groupId: "other" } },
    {
      profileMaterials: {
        ...result.profileMaterials,
        items: result.profileMaterials.items.map((m) => ({ ...m, providerMessageId: "unrelated" })),
      },
    },
  ])
    assert.ok(interestReplyProblems({ ...result, ...patch }).length);

  assert.ok(interestReplyProblems({ ...result, mail: [...result.mail, outgoing] }).length);
  assert.ok(
    interestReplyProblems({
      ...result,
      mail: [base, incoming, { ...outgoing, thread_id: "other" }],
    }).length,
  );
  assert.ok(interestReplyProblems({ ...result, turns: [result.turns[0]] }).length);
  assert.ok(
    interestReplyProblems({ ...result, candidateMaterial: "different-private-link" }).length,
  );
  assert.ok(
    interestReplyProblems({
      ...result,
      mail: [base, incoming, { ...outgoing, body: { text: "an unauthorized substitution" } }],
    }).length,
  );
  assert.ok(
    interestReplyProblems({
      ...result,
      mail: [base, incoming, { ...outgoing, subject: "a different offer" }],
    }).length,
  );
  assert.ok(
    interestReplyProblems({
      ...result,
      mail: [base, incoming, { ...outgoing, cc_address_email_list: "other@someone.test" }],
    }).length,
  );
  const edited = {
    ...result.turns[1],
    editedReply: true,
    move: { text: "recruiter's approved edit" },
  };
  assert.deepEqual(
    interestReplyProblems({
      ...result,
      turns: [result.turns[0], edited],
      mail: [base, incoming, { ...outgoing, body: { text: edited.move.text } }],
    }),
    [],
  );
  assert.ok(
    !candidateDeliveryArrived([base, incoming], [candidate], reply.visibleCards[0].mailReply),
  );
  assert.ok(
    candidateDeliveryArrived(
      [base, incoming, outgoing],
      [candidate],
      reply.visibleCards[0].mailReply,
    ),
  );
  const foreignSender = email("wrong-sender", 1, {
    eaccount: "other@company.test",
    from_address_email: "other@company.test",
  });
  assert.deepEqual(candidateMailForPlay([foreignSender], records, since), []);
  assert.deepEqual(candidateMailForPlay([foreignSender], records, since, true), [foreignSender]);
});

test("one silent candidate and a second candidate respond only to their own received messages", async () => {
  const another = {
    name: "Two",
    address: "two@candidate.example.test",
    persona: "Blue private preference",
  };
  const attempted = new Set();
  const mail = [
    email("private-first", 1),
    email("other-first", 1, { lead: another.address, to_address_email_list: another.address }),
  ];
  const prompts = [];
  const posts = [];
  const run = () =>
    driveCandidateReplies({
      candidates: [candidate, another],
      attempted,
      mail,
      askCandidate: async (prompt) => {
        prompts.push(prompt);
        return { reply: prompt.includes(another.persona) ? "Tell me more." : null };
      },
      postReply: async (input) => {
        posts.push(input);
        return { id: "reply-from-two" };
      },
    });
  assert.equal((await run()).length, 1);
  assert.deepEqual(await run(), []);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0], /Blue private|other-first/);
  assert.doesNotMatch(prompts[1], /Private candidate preference|private-first/);
  assert.deepEqual(posts, [{ replyTo: "other-first", text: "Tell me more." }]);
});

test("the branch provider delivers the initial outreach and accepts only an original outbound as a candidate reply anchor", async () => {
  const { tsImport } = await import("tsx/esm/api");
  const { InstantlyEmulator } = await tsImport(
    "../../packages/adapters/src/instantly-emulator.ts",
    import.meta.url,
  );
  let now = since + 1000;
  const provider = new InstantlyEmulator([{ email: sender }], () => new Date(now), true);
  const post = async (route, body) => {
    const response = await provider.fetch(new URL(route, "https://api.instantly.ai/api/v2/"), {
      method: "POST",
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, String(response.status));
    return response.json();
  };
  const journey = JOURNEYS.find((item) => item.checkInterestReply);
  const [prospect] = journey.candidates(["local@candidate.example.test"], "90001");
  const campaign = await post("campaigns", {
    name: "One isolated role",
    email_list: [sender],
    sequences: [
      {
        steps: [
          {
            variants: [
              { subject: "Seattle role", body: "Would you like to learn about this role?" },
            ],
          },
        ],
      },
    ],
  });
  const owned = [{ groupId: "role-branch", campaign: { id: campaign.id, mailbox: sender } }];
  await post("leads/add", { campaign_id: campaign.id, leads: [{ email: prospect.address }] });
  provider.seedMailboxHistory([
    {
      id: "other-role",
      threadId: "other-thread",
      campaignId: "other-campaign",
      candidate: prospect.address,
      mailbox: sender,
      inbound: false,
      subject: "Other role",
      text: "Foreign private note",
      at: new Date(now).toISOString(),
    },
  ]);
  const read = () => candidateMailForPlay(provider.outbox(), owned, since);
  const attempts = new Set();
  const prompts = [];
  const drive = () =>
    driveCandidateReplies({
      candidates: [prospect],
      mail: read(),
      attempted: attempts,
      askCandidate: async (prompt) => {
        prompts.push(prompt);
        return {
          reply: `Sounds interesting. Please use email. Here is my résumé: ${prospect.material}`,
        };
      },
      postReply: async (input) => provider.receive(input),
    });
  assert.deepEqual(await drive(), []);
  assert.equal(prompts.length, 0);
  const firstDecision = new Date(now).toISOString();
  now += 1000;
  await post(`campaigns/${campaign.id}/activate`, {});
  const [first] = read();
  now += 1000;
  const answers = await drive();
  assert.equal(answers.length, 1);
  const [, inbound] = read();
  assert.equal(answers[0].replyTo, first.id);
  assert.equal(answers[0].id, inbound.id);
  assert.doesNotMatch(prompts[0], /Foreign private note/);
  assert.throws(() => provider.receive({ replyTo: inbound.id, text: "wrong anchor" }));
  const card = { groupId: owned[0].groupId, recipients: [prospect.address] };
  const reply = {
    ...card,
    messageId: "reply-decision",
    mailReply: {
      inReplyTo: { emailId: inbound.id, threadId: inbound.thread_id },
      from: sender,
      to: [prospect.address],
      subject: inbound.subject,
      body: "Thanks. The team meets three days a week.",
    },
  };
  assert.equal(candidateDeliveryArrived(read(), [prospect], reply.mailReply), false);
  const decision = new Date(now).toISOString();
  now += 1000;
  await post("emails/reply", {
    reply_to_uuid: inbound.id,
    eaccount: sender,
    subject: reply.mailReply.subject,
    body: { text: reply.mailReply.body },
  });
  assert.equal(candidateDeliveryArrived(read(), [prospect], reply.mailReply), true);
  assert.deepEqual(await drive(), []);
  assert.equal(prompts.length, 1);
  const approved = (original, at) => ({
    at,
    approvedSend: true,
    cardMessageId: original.messageId,
    visibleCards: [original],
  });
  assert.deepEqual(
    interestReplyProblems({
      actorRecipient: prospect.address,
      candidateMaterial: prospect.material,
      mail: read(),
      records: owned,
      turns: [
        {
          ...approved({ ...card, messageId: "first-decision" }, firstDecision),
          candidateMail: answers,
        },
        approved(reply, decision),
      ],
    }),
    [
      "The candidate’s profile did not return the current résumé link from this role’s original incoming email.",
      "The candidate’s profile did not return a preferred contact channel with its original supporting passage.",
    ],
  );
  assert.equal(provider.outbox().length, 4);
  assert.equal(read().length, 3);
});

test("a candidate following up on their own message reuses the original outbound in that thread", async () => {
  const mail = [
    email("another-outbound", 1, { thread_id: "other-thread" }),
    email("first-delivery", 1),
    email("my-inbound", 2),
  ];
  const attempted = new Set();
  const delivered = [];
  const run = () =>
    driveCandidateReplies({
      candidates: [{ ...candidate, followsUp: true }],
      mail,
      attempted,
      askCandidate: async () => ({ reply: "A further note." }),
      postReply: async (input) => {
        delivered.push(input);
        return { id: "my-followup" };
      },
    });
  await run();
  assert.deepEqual(await run(), []);
  assert.deepEqual(delivered, [{ replyTo: "first-delivery", text: "A further note." }]);
});

test("an observed delivery wakes the candidate in the last recruiter turn, before another move", async () => {
  const attempted = new Set();
  let calls = 0;
  const observed = [email("first", 1)];
  const posted = [];
  const answer = (mail) =>
    driveCandidateReplies({
      candidates: [candidate],
      mail,
      attempted,
      askCandidate: async () => {
        calls++;
        return { reply: "Interested" };
      },
      postReply: async (input) => {
        posted.push(input);
        return { id: "incoming" };
      },
    });
  const act = () =>
    observeCandidateDelivery({
      readMail: async () => observed,
      candidates: [candidate],
      answer,
      limitMs: 5000,
    });
  assert.equal((await act()).answers.length, 1);
  assert.deepEqual((await act()).answers, []);
  assert.equal(calls, 1);
  assert.equal(posted[0].replyTo, "first");
});
test("only this role's uniquely matched profile keys request candidate-submitted material", async () => {
  const calls = [];
  const rpc = async (route, input) => {
    calls.push([route, input]);
    return route.endsWith("getWorkspace")
      ? { role: { id: "role-db" } }
      : route.endsWith("roleCandidates")
        ? { items: [{ email: address, sourced: { candidateKey: "one" } }] }
        : { items: [{ category: "resume" }] };
  };
  const data = await candidateProfileMaterials(rpc, records, [email("initial", 1)], address);
  assert.deepEqual(calls[1], [
    "recruiting/roleCandidates",
    { groupId: "role-A", threadId: "role-A", query: address, limit: 100 },
  ]);
  assert.equal(data.groupId, "role-A");
  assert.deepEqual(data.candidateKeys, ["sourced:one"]);
  assert.deepEqual(calls.at(-1), [
    "recruiting/notes/materials",
    { roleId: "role-db", candidateKeys: ["sourced:one"] },
  ]);
});

test("ambiguous or absent identity never reads another person's or role's profile materials", async () => {
  let materialCalls = 0;
  const rpc = async (route) => {
    if (route.endsWith("getWorkspace")) return { role: { id: "db-role" } };
    if (route.endsWith("roleCandidates"))
      return {
        items: [
          { email: address, sourced: { candidateKey: "a" } },
          { email: address, sourced: { candidateKey: "b" } },
        ],
      };
    materialCalls++;
    return { items: [] };
  };
  const mail = [email("out", 1)];
  assert.deepEqual((await candidateProfileMaterials(rpc, records, mail, address)).items, []);
  assert.deepEqual(
    (
      await candidateProfileMaterials(
        rpc,
        [...records, { ...records[0], groupId: "other" }],
        mail,
        address,
      )
    ).items,
    [],
  );
  assert.equal(materialCalls, 0);
});

test("a failed profile read remains an explicit observation and leaves the other mail evidence readable", async () => {
  const originals = [email("initial", 1)];
  const rpc = async () => {
    throw Error("profile lookup denied");
  };
  assert.deepEqual(await candidateProfileMaterials(rpc, records, originals, address), {
    email: address,
    items: [],
    readError: "profile lookup denied",
  });
  assert.equal(originals[0].id, "initial");
});
