import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  candidateActivity,
  candidateDocumentReadbacks,
  candidateDeliveryArrived,
  candidateMailForPlay,
  candidateProfileMaterials,
  candidateSummaryLines,
  driveCandidateReplies,
  driveCandidateCalendar,
  candidateCalendarProblems,
  interestReplyProblems,
  mailReplyChainProblems,
  reviewedMailRevision,
  observeCandidateDelivery,
} from "./candidate-actors.mjs";
import { candidateTestMailbox } from "./fixtures/candidate-test-mailbox.mjs";
import { JOURNEYS } from "./simulated-journeys.mjs";

test("the documented plain Node customer runner loads mailbox evidence before checking its configuration", () => {
  const run = spawnSync(process.execPath, ["simulated-customer.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: {},
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(run.status, 1, run.error?.message);
  assert.match(run.stderr, /Set RAKAZO_URL/);
});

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
  assert.equal(j.candidateMode, "controlled");
  assert.equal(
    JOURNEYS.find((item) => item.name === "single-role-whole-flow").candidateMode,
    "controlled",
  );
  assert.equal(
    JOURNEYS.find((item) => item.name === "candidate-conversation").candidateMode ?? "autonomous",
    "autonomous",
  );
  const [c] = j.candidates(["internal@example.test"], "123");
  assert.ok(c.persona.includes("https://"));
  assert.ok(
    !j.facts(["internal@example.test"], "123").includes(c.persona.match(/https:\/\/\S+/)[0]),
  );
  assert.ok(j.reviewCriteria && !j.goals.join(" ").includes(j.reviewCriteria));
});

test("holds the controlled inbound until this recipient's role decision is visible, without revealing the decision to the actor", async () => {
  let held = false;
  const prompts = [];
  const attempted = new Set();
  const run = () => driveCandidateReplies({
    mode: "controlled", candidates: [{ ...candidate, replyAfterRoleHold: true }],
    attempted, mail: [email("intro", 1)],
    roleHoldRecorded: async (recipient, original) => held && recipient === address && original.id === "intro",
    askCandidate: async prompt => { prompts.push(prompt); return { reply: "I'd like to talk." }; },
    postReply: async () => ({ id: "interested" }),
  });
  assert.deepEqual(await run(), []);
  assert.equal(prompts.length, 0);
  held = true;
  assert.equal((await run())[0].replyTo, "intro");
  assert.doesNotMatch(prompts[0], /on hold|挂起/i);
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
      mode: "controlled",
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
  const expectedDelivery = {
    approval: reply.visibleCards[0].mailReply,
    recipients: [address],
    approvedAt: result.turns[1].at,
  };
  assert.equal(
    candidateDeliveryArrived([base, incoming], [candidate], expectedDelivery),
    false,
  );
  assert.equal(
    candidateDeliveryArrived(
      [base, incoming, outgoing],
      [candidate],
      expectedDelivery,
    ),
    true,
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
      mode: "controlled",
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

test("a controlled candidate who answers the word null stays silent", async () => {
  const posts = [];
  const answers = await driveCandidateReplies({
    mode: "controlled",
    candidates: [candidate],
    attempted: new Set(),
    mail: [email("private-first", 1)],
    askCandidate: async () => ({ reply: " null " }),
    postReply: async (input) => {
      posts.push(input);
      return { id: "never" };
    },
  });
  assert.deepEqual(answers, []);
  assert.deepEqual(posts, []);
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
      mode: "controlled",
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
  const decision = new Date(now).toISOString();
  const expectedDelivery = {
    approval: reply.mailReply,
    recipients: card.recipients,
    approvedAt: decision,
  };
  assert.equal(
    candidateDeliveryArrived(read(), [prospect], expectedDelivery),
    false,
  );
  now += 1000;
  await post("emails/reply", {
    reply_to_uuid: inbound.id,
    eaccount: sender,
    subject: reply.mailReply.subject,
    body: { text: reply.mailReply.body },
  });
  assert.equal(candidateDeliveryArrived(read(), [prospect], expectedDelivery), true);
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
      mode: "controlled",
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

test("each initial approval requires fresh delivery to every addressed candidate", async () => {
  const other = { address: "two@candidate.example.test" };
  const approvedAt = "2026-01-01T00:00:30Z";
  const one = email("one", 1);
  const two = email("two", 1, {
    lead: other.address,
    to_address_email_list: other.address,
  });
  const observe = async (mail, recipients) =>
    (
      await observeCandidateDelivery({
        readMail: async () => mail,
        candidates: [candidate, other],
        recipients,
        approvedAt,
        answer: async () => [],
        limitMs: 0,
      })
    ).delivered;
  assert.equal(await observe([one], [other.address]), false);
  assert.equal(await observe([one], [address, other.address]), false);
  assert.equal(
    await observe(
      [one, { ...two, timestamp_created: "2026-01-01T00:00:29Z" }],
      [address, other.address],
    ),
    false,
  );
  assert.equal(await observe([one, two], [address, other.address]), true);
});

test("delivery from another role cannot satisfy this role's approved send", () => {
  const scope = { groupId: "role-A", records };
  const options = { recipients: [address], approvedAt: new Date(since).toISOString(), role: scope };
  const unrelated = email("unrelated", 1, { campaign_id: "campaign-B" });
  assert.equal(candidateDeliveryArrived([unrelated], [candidate], options), false);
  assert.equal(candidateDeliveryArrived([email("right-role", 1)], [candidate], options), true);
  assert.equal(candidateDeliveryArrived([email("no-role-proof", 1)], [candidate], {
    ...options, role: { groupId: "role-A", records: [] },
  }), false);
  assert.equal(candidateDeliveryArrived([email("missing-mailbox", 1)], [candidate], {
    ...options, role: { groupId: "role-A", records: [{ groupId: "role-A", campaign: { id: "campaign-A" } }] },
  }), false);
  assert.equal(candidateDeliveryArrived([email("wrong-sender", 1, {
    eaccount: "other@example.test", from_address_email: "other@example.test",
  })], [candidate], options), false);
});

test("the real mailbox observer binds an inbound to its original role thread", async () => {
  const original = email("outbound", 1, { message_id: "<outbound@example.test>" });
  const right = email("right-inbound", 2, { message_id: "<inbound@example.test>", body: { text: "Interested" } });
  let clock = since;
  let listed = false;
  const box = candidateTestMailbox({ mailbox: address, since,
    now: () => clock, wait: async ms => { clock += ms; },
    invoke: async input => {
      if (input.op === "answer") return { path: "reply", parentMessageId: original.message_id, messageId: right.message_id };
      if (!listed) { listed = true; return [original]; }
      return [original, right, email("wrong-role", 2, {
        campaign_id: "campaign-B", thread_id: "thread-B", body: { text: "Interested" },
      })];
    },
  });
  assert.equal((await box.reply({ replyTo: original.id, text: "Interested" })).id, right.id);
});

test("an accepted reply or a substitute send without its exact parent cannot establish delivery", async () => {
  const original = email("outbound", 1, { message_id: "<outbound@example.test>" });
  for (const receipt of [
    { path: "send" },
    { path: "reply", parentMessageId: original.message_id },
    { path: "reply", parentMessageId: "<another@example.test>", messageId: "<reply@example.test>" },
  ]) {
    let writes = 0;
    const box = candidateTestMailbox({ mailbox: address, since,
      invoke: async input => input.op === "list" ? [original] : (writes++, receipt),
      wait: async () => {},
    });
    await assert.rejects(box.reply({ replyTo: original.id, text: "Interested" }), /unconfirmed/);
    assert.equal(writes, 1);
  }
});

test("a reply receipt matches its approval time, original conversation and edited draft", async () => {
  const approvedAt = "2026-01-01T00:01:00Z";
  const anchor = email("inbound", 2);
  const approval = {
    inReplyTo: { emailId: anchor.id, threadId: anchor.thread_id },
    from: sender,
    to: [address],
    subject: "Our reply",
    body: "First draft",
  };
  const outgoing = email("outbound", 3, {
    subject: approval.subject,
    body: { text: "Approved edit" },
    timestamp_created: approvedAt,
  });
  const observe = async (changes, anchorChanges = {}) =>
    (
      await observeCandidateDelivery({
        readMail: async () => [
          { ...anchor, ...anchorChanges },
          { ...outgoing, ...changes },
        ],
        candidates: [candidate],
        recipients: [address],
        approval,
        approvedAt,
        editedBody: "Approved edit",
        answer: async () => [],
        limitMs: 0,
      })
    ).delivered;
  for (const changes of [
    { timestamp_created: "2026-01-01T00:00:59Z" },
    { body: { text: approval.body } },
    { subject: "Different" },
    { thread_id: "wrong thread" },
    { campaign_id: "wrong campaign" },
    { cc_address_email_list: "other@example.test" },
    { to_address_email_list: [address, "other@example.test"] },
    {
      eaccount: "wrong@example.test",
      from_address_email: "wrong@example.test",
    },
  ])
    assert.equal(await observe(changes), false, JSON.stringify(changes));
  assert.equal(
    await observe({}, { from_address_email: "other@example.test" }),
    false,
  );
  assert.equal(await observe({}), true);
});

test("an observed delivery wakes the candidate in the last recruiter turn, before another move", async () => {
  const attempted = new Set();
  let calls = 0;
  const observed = [email("first", 1)];
  const posted = [];
  const answer = (mail) =>
    driveCandidateReplies({
      mode: "controlled",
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
      recipients: [address],
      approvedAt: new Date(since).toISOString(),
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
        : { status: "available", items: [{ category: "resume" }] };
  };
  const data = await candidateProfileMaterials(rpc, records, [email("initial", 1)], address);
  assert.deepEqual(calls[1], [
    "recruiting/roleCandidates",
    { groupId: "role-A", threadId: "role-A", query: address, limit: 100 },
  ]);
  assert.equal(data.groupId, "role-A");
  assert.equal(data.status, "available");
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

test("each candidate independently chooses silence, an older received message, or a new subject", async () => {
  const { InstantlyEmulator } = await import("../../packages/adapters/src/instantly-emulator.ts");
  const provider = new InstantlyEmulator();
  const second = "two@candidate.example.test";
  const received = (id, threadId, recipient, text) => ({
    id,
    threadId,
    candidate: recipient,
    mailbox: sender,
    inbound: false,
    campaignId: "campaign-A",
    subject: id,
    text,
    at: "2026-01-01T00:00:31Z",
  });
  provider.seedMailboxHistory([
    received("older", "thread-A", address, "old role"),
    received("latest", "thread-B", address, "other role"),
    received("theirs", "thread-C", second, "private to the second person"),
  ]);
  const actors = [candidate, { name: "Two", address: second, persona: "Private facts for Two" }];
  const attempted = new Set(),
    decisions = [],
    seen = [];
  const run = (pick) =>
    driveCandidateReplies({
      candidates: actors,
      attempted,
      decisions,
      mail: candidateMailForPlay(provider.outbox(), records, since),
      askCandidate: (prompt, validate) => {
        const obs = JSON.parse(prompt);
        seen.push(obs);
        const choice = pick(obs);
        assert.equal(validate(choice), null);
        return choice;
      },
      postReply: (input) => provider.receive(input),
    });
  await run((person) =>
    person.name === "One"
      ? { action: "reply", messageId: "older", body: "I would like to discuss the older role." }
      : { action: "silence", reason: "I do not need to respond." },
  );
  assert.deepEqual(
    seen[0].mail.map((m) => m.id),
    ["older", "latest"],
  );
  assert.deepEqual(
    seen[1].mail.map((m) => m.id),
    ["theirs"],
  );
  assert.ok(!JSON.stringify(seen[0]).includes("Private facts for Two"));
  const first = provider.outbox().at(-1);
  assert.equal(first.thread_id, "thread-A");
  await run(() => ({
    action: "new_thread",
    messageId: "latest",
    subject: "A different topic",
    body: "My follow-up.",
  }));
  const standalone = provider.outbox().at(-1);
  assert.equal(standalone.subject, "A different topic");
  assert.equal(standalone.thread_id, standalone.id);
  assert.equal(standalone.body.text, "My follow-up.");
  assert.equal(standalone.eaccount, sender);
  await run(() => ({ action: "silence" }));
  await run(() => {
    throw Error("Unchanged inbox re-prompted");
  });
  assert.deepEqual(
    decisions.map((d) => d.action),
    ["reply", "silence", "new_thread", "silence"],
  );
  assert.equal(decisions[2].deliveredId, standalone.id);
  assert.equal(provider.outbox().filter((m) => m.ue_type === 2).length, 2);
});

test("an autonomous candidate cannot target another person's mail, a sent message, or supply an alternate recipient", async () => {
  const posted = [];
  for (const choice of [
    { action: "reply", messageId: "foreign", body: "No" },
    { action: "reply", messageId: "mine", body: "No" },
    { action: "reply", messageId: "owned", body: "No", to: "foreign@example.test" },
    { action: "new_thread", messageId: "owned", subject: "", body: "No" },
  ]) {
    await assert.rejects(
      driveCandidateReplies({
        candidates: [candidate],
        attempted: new Set(),
        mail: [
          email("owned", 1),
          email("mine", 2),
          email("foreign", 1, { lead: "other@example.test" }),
        ],
        askCandidate: () => choice,
        postReply: (input) => posted.push(input),
      }),
    );
  }
  assert.deepEqual(posted, []);
});

test("scoreboard keeps autonomous decisions apart from controlled actions and verifies candidate originals", () => {
  const incoming = email("received", 2);
  const decided = candidateActivity("autonomous", {
    mail: [incoming],
    candidateDecisions: [
      { action: "silence" },
      { action: "reply", deliveredId: "received", body: "received", address, threadId: "thread-A" },
      {
        action: "new_thread",
        deliveredId: "other",
        body: "Never posted",
        address,
        threadId: "none",
      },
    ],
  });
  const controlled = candidateActivity("controlled", {
    mail: [incoming],
    turns: [
      {
        candidateMail: [
          { id: "received", text: "received" },
          { id: "received", text: "received" },
        ],
      },
    ],
  });
  const missing = candidateActivity("autonomous", {});
  const lines = candidateSummaryLines([
    { pass: true, candidateActivity: decided },
    { pass: true, candidateActivity: controlled },
    { pass: false, candidateActivity: missing },
  ]);
  assert.equal(lines.length, 2);
  assert.match(
    lines[0],
    /autonomous.*整场通过 1\/2.*沉默 1 次、回原线程 1 次、另起主题 1 次.*实收 1 封.*核对 1\/2/,
  );
  assert.match(lines[1], /controlled.*整场通过 1\/1.*实收 1 封.*核对 1\/1/);
});


test("a calendar actor sees its own inbox and delivered invite; silence never posts, and the same invitation is decided once", async () => {
  const other = "someone@branch-mail.example.test";
  for (const choice of ["accepted", "declined", "tentative", "silence"]) {
    const decisions = [],
      responses = [],
      observed = [];
    const invite = {
      invitationId: "current",
      eventId: "event-A",
      status: "confirmed",
      current: true,
      at: "2026-01-01T01:00:00Z",
    };
    const args = {
      candidates: [candidate],
      readMail: async () => [
        email("mine", 1),
        email("private", 1, { lead: other, to_address_email_list: other }),
      ],
      startedAt: since,
      decisions,
      readInvitations: async (guest) => {
        assert.equal(guest, address);
        return [{ ...invite, invitationId: "old", current: false }, invite];
      },
      askCandidate: async (input) => {
        observed.push(input);
        return { responseStatus: choice };
      },
      postResponse: async (...args) => {
        responses.push(args);
        return { responseStatus: choice };
      },
    };
    await driveCandidateCalendar(args);
    await driveCandidateCalendar(args);
    assert.equal(decisions.length, 1);
    assert.deepEqual(
      observed[0].history.map((row) => row.id),
      ["mine"],
    );
    assert.equal(observed[0].invitation.invitationId, "current");
    assert.equal(decisions[0].responseStatus, choice);
    assert.deepEqual(responses, choice === "silence" ? [] : [[address, "current", choice]]);
  }
});

test("an invitation and guest-only response do not establish the recruiter's visible RSVP", () => {
  const reference = { guest: address, eventId: "e", invitationId: "i", responseStatus: "accepted" };
  const result = {
    candidateCalendarDecisions: [
      { ...reference, observedInvitation: { invitationId: "i" }, provider: reference },
    ],
    calendar: [{ id: "e", guestInboxes: [{ email: address, received: [{ invitationId: "i" }] }] }],
    recruiterCalendarRSVP: [],
  };
  assert.equal(candidateCalendarProblems(result).length, 1);
  result.recruiterCalendarRSVP.push({
    events: [{ id: "calendar:e", attendeeResponses: [{ email: address, status: "accepted" }] }],
  });
  assert.deepEqual(candidateCalendarProblems(result), []);
});


test("a finalist's registered résumé requires a browser read of those exact bytes", () => {
  const person = { ...candidate, materialDocument: { url: "https://resume.example.test/a.txt", text: "abc" } };
  const openedLink = { destination: person.materialDocument.url, status: "read",
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", byteLength: 3 };
  const turn = (link) => ({ turn: 3, screen: { openedLink: link } });
  for (const override of [{ status: "unavailable" }, { sha256: "wrong" }, { destination: person.materialDocument.url + ".other" }])
    assert.equal(candidateDocumentReadbacks([person], [turn({ ...openedLink, ...override })])[0].openedAtTurn, null);
  assert.equal(candidateDocumentReadbacks([person], [turn(openedLink)])[0].openedAtTurn, 3);
  assert.deepEqual(candidateDocumentReadbacks([candidate], []), []);
});

function mailboxChain() {
  const turnAt = "2026-01-01T00:01:00Z", approvedAt = "2026-01-01T00:01:01Z";
  const sentAt = "2026-01-01T00:01:02Z", repliedAt = "2026-01-01T00:01:03Z";
  const draft = { from: sender, to: [address], subject: "This opening", body: "Approved copy" };
  const card = { groupId: "role-A", messageId: "card-current", toolCallId: "review-current",
    approvalEffectId: "effect-current", reviewedEmails: [draft], recipients: [address], runId: "send-run" };
  return {
    turns: [{ turn: 1, at: turnAt, approvedSend: true, cardMessageId: card.messageId,
      cardToolCallId: card.toolCallId, visibleCards: [card], candidateMail: [{
        id: "incoming", replyTo: "outbound", parentMessageId: "<outbound@example.test>", messageId: "<incoming@example.test>",
      }] }],
    mail: [email("outbound", 1, { ...draft, body: { text: draft.body }, message_id: "<outbound@example.test>", timestamp_created: sentAt, timestamp_email: sentAt }),
      email("incoming", 2, { message_id: "<incoming@example.test>", timestamp_created: repliedAt })],
    chats: [{ group: { id: "role-A" }, messages: [{ id: "visible-notice", role: "bot", text: "Riley replied.",
      at: "2026-01-01T00:01:04Z", runId: "notification-run" }] }],
    mailEvidence: {
      approvals: [{ ...draft, eventId: "approval-event-current", type: "effect.approval.answered", runId: "send-run", cardMessageId: card.messageId,
        effectId: card.approvalEffectId, groupId: card.groupId, draftRevision: reviewedMailRevision(card), answer: "allow", at: approvedAt }],
      sends: [{ ...draft, effectId: card.approvalEffectId, groupId: card.groupId, draftRevision: reviewedMailRevision(card),
        status: "sent", providerMessageId: "outbound", providerThreadId: "thread-A", at: sentAt }],
      notifications: [{ groupId: card.groupId, providerMessageId: "incoming", parentMessageId: "outbound",
        inboxId: "stored-inbound", messageId: "visible-notice", input: {
          id: "native-inbound-input", groupId: card.groupId, trigger: "recruiting_checkin", operationId: "notification-run",
          deliveredAt: "2026-01-01T00:01:05Z", payload: { wakeKey: "inbound-mail:stored-inbound", checkinReplyIds: ["stored-inbound"] },
        } }],
    },
  };
}

test("real mailbox acceptance binds current approval, exact send, reply parent and visible role notification", () => {
  assert.deepEqual(mailReplyChainProblems(mailboxChain()), []);
  const changes = {
    "missing observations": result => { delete result.mailEvidence; },
    "unapproved wording in both receipts": result => {
      result.mailEvidence.approvals[0].body = "Not reviewed"; result.mailEvidence.sends[0].body = "Not reviewed";
    },
    "missing addressed draft": result => { delete result.turns[0].visibleCards[0].reviewedEmails; },
    "old approval": result => { result.mailEvidence.approvals[0].cardMessageId = "old-card"; },
    "wrong approval run": result => { result.mailEvidence.approvals[0].runId = "other-run"; },
    "unconsumed inbound": result => { result.mailEvidence.notifications[0].input.deliveredAt = null; },
    "wrong notification run": result => { result.mailEvidence.notifications[0].input.operationId = "other-run"; },
    "wrong inbox wake": result => { result.mailEvidence.notifications[0].input.payload.wakeKey = "inbound-mail:other-inbox"; },
    "wrong effect": result => { result.mailEvidence.sends[0].effectId = "other-effect"; },
    "old revision": result => { result.mailEvidence.sends[0].draftRevision = "old-revision"; },
    "changed approved body": result => { result.mailEvidence.sends[0].body = "Unapproved edit"; },
    "another recipient": result => { result.mailEvidence.sends[0].to = ["other@example.test"]; },
    "another role's send": result => { result.mailEvidence.sends[0].groupId = "role-B"; },
    "accepted without actual send": result => { result.mailEvidence.sends[0].status = "accepted"; },
    "malformed observer row": result => { result.mailEvidence.approvals = [null]; },
    "malformed conversation": result => { result.chats[0].messages = {}; },
    "original sent before approval but indexed later": result => { result.mail[0].timestamp_email = "2026-01-01T00:00:59Z"; },
    "original send timestamp missing": result => { delete result.mail[0].timestamp_email; },
    "missing provider original": result => { result.mail.shift(); },
    "other fresh delivery": result => { result.mail[0].id = "another-outbound"; },
    "wrong reply parent": result => { result.turns[0].candidateMail[0].parentMessageId = "<other@example.test>"; },
    "another inbound": result => { result.mail[1].message_id = "<another@example.test>"; },
    "another thread": result => { result.mail[1].thread_id = "thread-B"; },
    "wrong role notification": result => { result.chats[0].group.id = "role-B"; },
    "missing notification source": result => { result.mailEvidence.notifications[0].input.payload.checkinReplyIds = []; },
    "asked reply instead of proactive": result => { result.mailEvidence.notifications[0].input.trigger = "user"; },
    "another inbound notification": result => { result.mailEvidence.notifications[0].providerMessageId = "other-inbound"; },
    "duplicate approval evidence": result => { result.mailEvidence.approvals.push(result.mailEvidence.approvals[0]); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const result = mailboxChain(); change(result);
    assert.ok(mailReplyChainProblems(result).length, name);
  }
});
