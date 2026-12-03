import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { journeyModelResponse } from "../../../packages/testkit/src/journey-model.ts";
import { candidate, sourceProfile } from "./hiring-handoff-services.mjs";

// A controlled Messages endpoint exercises native tools and approvals without an external model.
export async function postInterviewProbe() {
  let turn;
  const calls = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const d = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      if (req.url.endsWith("/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":16}');
        return;
      }
      const available = (d.tools ?? []).map((t) => t.name);
      const step = typeof turn === "function" ? await turn(d.messages) : turn;
      let block = { type: "text", text: step?.text ?? "Ready." };
      if (step && !step.done && step.tool && JSON.stringify(d.messages).includes(step.anchor)) {
        const tool = available.find((n) => n.endsWith("__" + step.tool));
        if (tool) {
          step.done = true;
          block = {
            type: "tool_use",
            id: "toolu_" + randomUUID(),
            name: tool,
            input: step.input,
          };
        } else {
          assert.ok(!step.searched, "Requested native tool unavailable");
          step.searched = true;
          block = {
            type: "tool_use",
            id: "toolu_" + randomUUID(),
            name: "ToolSearch",
            input: {
              query: "select:mcp__recruiting__" + step.tool,
              max_results: 1,
            },
          };
        }
      }
      if (block.type === "tool_use" && step?.done) step.toolUseId = block.id;
      if (block.type === "tool_use") calls.push({ name: block.name, toolUseId: block.id });
      const reply = journeyModelResponse("local-controlled", d.stream, block);
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
    } catch (error) {
      res.writeHead(400).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: new URL("http://127.0.0.1:" + server.address().port),
    calls,
    turn(next) {
      turn = next;
    },
    close() {
      server.close();
    },
  };
}

export async function runPostInterviewBranches({
  app,
  provider,
  group,
  role,
  rpc,
  person,
  ownerEmail,
  wait,
  probe,
  actor,
  evidence,
  checkpoint,
}) {
  const prisma = app.prisma;
  const beganAt = new Date().toISOString();
  const outcomeWait = actor ? 120000 : 35000;
  const key = "linkedin:/in/morgan-lane";
  const first = { group, role };
  const secondGroup = await rpc("groups/create", {
    name: "Research Designer",
    botIds: group.members.map((m) => m.botId),
  });
  const secondBrief = "Research Designer role. Morgan Lane has completed the first interview.";
  const secondSource = await rpc("artifacts/create", {
    groupId: secondGroup.id,
    name: "role.txt",
    mimeType: "text/plain",
    contentBase64: Buffer.from(secondBrief).toString("base64"),
  });
  const secondRole = (
    await rpc("recruiting/createRole", {
      sourceThreadId: secondGroup.threadId,
      title: secondGroup.name,
      expectedRevision: 0,
      criteria: [],
      preferences: [],
      definitionQuestions: [],
      sourceRefs: [
        {
          id: "role-brief",
          kind: "original_material",
          anchor: {
            kind: "artifact",
            artifact: {
              artifactId: secondSource.id,
              sha256: createHash("sha256").update(secondBrief).digest("hex"),
            },
            locator: "text",
          },
          readState: "read",
          readAt: new Date().toISOString(),
          quote: secondBrief,
        },
      ],
    })
  ).role;
  const second = { group: secondGroup, role: secondRole };
  const host = "interviewer@example.test";
  const members = async (entry) =>
    (
      await rpc("recruiting/listCandidates", {
        roleId: entry.role.id,
        query: person.name,
      })
    ).items;
  const messages = async (entry) =>
    (
      await rpc("threads/messages", {
        groupId: entry.group.id,
        includeReplySources: true,
      })
    ).messages;
  async function turn(entry, text, action, artifactIds = []) {
    if (actor) {
      const message = await actor(
        "recruiter",
        "Write the natural message you would send in this private role conversation in your own words, using the assignment and facts. Include every authorization boundary and essential participant, time or file. Address your assistant, without suggesting software tools. Return {text}.",
        {
          role: entry.role.title,
          candidate: person.name,
          assignment: action.assignment,
          facts: action.facts ?? {},
        },
      );
      assert.ok(message.text?.trim());
      text = message.text;
    } else {
      probe.turn({ anchor: text, text: "Recorded in this role.", ...action });
    }
    const msg = await rpc("threads/send", {
      groupId: entry.group.id,
      text,
      artifactIds,
    });
    const human = await wait(
      "post-interview human message",
      async () => (await messages(entry)).find((m) => m.seq === msg.seq && m.role === "user"),
      20000,
    );
    return human;
  }
  async function reply(entry, human) {
    return wait(
      "post-interview visible outcome",
      async () =>
        (await messages(entry)).find(
          (m) =>
            m.seq > human.seq &&
            m.role === "bot" &&
            m.requestMessageIds?.includes(human.id) &&
            m.blocks.some(
              (b) => b.kind === "text" || (actor && b.kind === "ask" && b.approvalEffectId),
            ),
        ),
      outcomeWait,
    );
  }
  const existing = [];
  const base = new Date(Date.now() - 90 * 60_000);
  for (const [i, entry] of [first, second].entries()) {
    // Isolate the outcome stage: both role lists already contain the same person and a past interview.
    const source = await rpc("artifacts/create", {
      groupId: entry.group.id,
      name: "selected-person.csv",
      mimeType: "text/csv",
      contentBase64: Buffer.from(
        "name,email,linkedin\n" + person.name + "," + candidate + "," + sourceProfile + "\n",
      ).toString("base64"),
    });
    const imported = await turn(
      entry,
      "Save Morgan Lane from this CSV to the " + entry.role.title + " role.",
      {
        assignment:
          "Save the selected candidate in this role’s list from the attached CSV. Its columns are name, email and linkedin.",
        tool: "recruiting_research",
        input: {
          operation: "import_csv",
          roleId: entry.role.id,
          expectedRoleRevision: entry.role.revision,
          artifactId: source.id,
          mapping: { name: "name", email: "email", linkedinUrl: "linkedin" },
        },
        text: "The candidate has been saved.",
      },
      [source.id],
    );
    await reply(entry, imported);
    assert.ok((await members(entry)).some(row => row.candidateKey === key),
      `The selected person must be saved under ${entry.role.title} before its interview`);
    existing.push(
      provider.calendar.seedEvent(ownerEmail, {
        summary: entry.role.title + " first interview with " + person.name,
        description: "Initial interview",
        location: "https://meet.example.test/round-one-" + i,
        startTime: new Date(+base + i * 30 * 60_000).toISOString(),
        endTime: new Date(+base + (i + 1) * 30 * 60_000).toISOString(),
        attendeeEmails: [candidate, host],
        timeZone: "UTC",
      }),
    );
  }
  async function state() {
    return {
      first: (await members(first))[0],
      second: (await members(second))[0],
      calendar: provider.calendar.events(),
      inboxes: Object.fromEntries(provider.inbox),
    };
  }
  const original = await state();
  assert.equal(original.first.decision, null);
  assert.equal(original.second.decision, null);
  assert.equal(original.calendar.length, 2);
  assert.ok(existing.every((e) => Date.parse(e.end.dateTime) < Date.now()));
  evidence.steps.postInterview = {
    original,
    originalEvents: existing,
    beganAt,
    model: actor
      ? "real product model via the bounded Messages gateway"
      : "controlled local Messages response",
    ...(actor ? {} : { externalModelCalls: 0 }),
  };
  await checkpoint();
  const decline =
    "I completed Morgan Lane’s first interview. Pass on Morgan for Research Designer only. Draft a short rejection for my review. Do not send it. This decision does not apply to Fixture Designer.";
  const text =
    "Draft for your review\nSubject: Research Designer interview\nHi Morgan,\nThank you for speaking with us. We have decided not to move forward for the Research Designer role. Thank you for your time and interest.";
  const rejection = await turn(second, decline, {
    assignment:
      "You interviewed Morgan and decided to pass for Research Designer only. Record the pass. You want a complete, short rejection email draft (subject and body) in this private thread for your own review. Do not send anything or change the Fixture Designer candidacy.",
    tool: "recruiting_feedback",
    input: {
      target: "candidate",
      roleId: second.role.id,
      expectedRoleRevision: second.role.revision,
      summary: decline,
      sourceRefs: [],
      candidateRevisions: [{ candidateKey: key, expectedRevision: original.second.revision }],
      operation: "pass",
      candidateKeys: [key],
      intent: { basis: "direct", quote: decline },
    },
    text,
  });
  evidence.steps.postInterview.rejection = { human: rejection, startedAt: rejection.createdAt };
  await checkpoint();
  const draft = await reply(second, rejection);
  if (actor)
    await wait(
      "candidate pass attributed to the recruiter",
      async () => {
        const [row] = await members(second);
        return row?.decision === "pass";
      },
      outcomeWait,
    );
  const after = await state();
  const local = await prisma.recruitingCandidate.findUniqueOrThrow({
    where: {
      roleId_candidateKey: { roleId: second.role.id, candidateKey: key },
    },
  });
  assert.equal(local.consideration?.operation, "pass");
  assert.equal(local.consideration.source.messageId, rejection.id);
  assert.equal(after.second.decision, "pass");
  assert.equal(after.first.decision, null);
  assert.ok(
    draft.blocks.some(
      (b) =>
        b.kind === "text" &&
        (actor
          ? b.text.trim().length > 0
          : b.text.includes("Research Designer") && b.text.includes("not to move forward")),
    ),
  );
  assert.deepEqual(after.inboxes, original.inboxes);
  assert.deepEqual(after.calendar, original.calendar);
  evidence.steps.postInterview.rejection = {
    human: rejection,
    draft,
    completedAt: new Date().toISOString(),
    stored: local.consideration,
    after,
  };
  await checkpoint();

  const start = new Date(Date.now() + 7 * 86400000);
  start.setUTCHours(15, 0, 0, 0);
  const advance =
    "Morgan Lane completed the first Fixture Designer interview. Advance Morgan to a second interview for Fixture Designer. Morgan (" +
    candidate +
    ") and Alex (" +
    host +
    ") agreed to " +
    start.toISOString() +
    " UTC for 30 minutes. Prepare this interview for my approval.";
  const human = await turn(first, advance, {
    assignment:
      "Morgan completed the first interview for Fixture Designer and you want to advance them to a second interview in this role. All parties agreed to the exact UTC time and duration below. Have your assistant prepare the interview plan for your review and hold creation of the calendar invitation pending your approval.",
    facts: {
      candidate: { name: person.name, email: candidate },
      interviewer: { name: "Alex", email: host },
      startUtc: start.toISOString(),
      minutes: 30,
    },
    tool: "recruiting_scheduling",
    input: {
      operation: "prepare",
      candidate: {
        name: person.name,
        email: candidate,
        candidateKey: key,
        timeZone: "UTC",
      },
      interviewer: { name: "Alex", email: host, timeZone: "UTC" },
      interviewerIsOrganizer: false,
      start: start.toISOString(),
      lengthInMinutes: 30,
    },
    text: "The next interview plan is ready for your review.",
  });
  evidence.steps.postInterview.advance = { human, startedAt: human.createdAt };
  await checkpoint();
  const prepared = await reply(first, human);
  const plans = await rpc("recruiting/schedulingPlans", {
    threadId: group.threadId,
  });
  const plan = plans.plans.find(
    (p) => p.calendar.start === start.toISOString() && p.candidate.email === candidate,
  );
  assert.ok(plan, "Expected a saved Fixture Designer round-two plan");
  assert.equal(plan.roleId, first.role.id);
  assert.deepEqual(provider.calendar.events(), original.calendar);
  evidence.steps.postInterview.advance = { human, prepared, plan };
  await checkpoint();
  const offered =
    actor &&
    (await messages(first)).find(
      (m) =>
        m.seq > human.seq &&
        m.blocks.some(
          (b) => b.kind === "ask" && b.approvalEffectId && (!b.status || b.status === "pending"),
        ),
    );
  const book = offered
    ? human
    : await turn(
        first,
        "Show me the approval for the agreed Fixture Designer second interview with Morgan and Alex.",
        {
          tool: "recruiting_scheduling",
          assignment:
            "Request the approval card for the previously prepared and agreed second interview with Morgan and Alex. You want to review the exact action before authorizing it.",
          facts: {
            role: first.role.title,
            startUtc: start.toISOString(),
            candidate,
            interviewer: host,
          },
          input: { operation: "book", planId: plan.id },
        },
      );
  const card = await wait(
    "second interview approval card",
    async () =>
      (await messages(first)).flatMap((m) =>
        m.seq > book.seq
          ? m.blocks
              .filter((b) => b.kind === "ask" && b.approvalEffectId)
              .map((b) => ({ message: m, block: b }))
          : [],
      )[0],
    outcomeWait,
  );
  assert.deepEqual(provider.calendar.events(), original.calendar);
  const beforeApproval = new Date().toISOString();
  const calendarBeforeApproval = provider.calendar.events();
  let choice = "allow";
  if (actor) {
    const decision = await actor(
      "recruiter",
      "Review this actual approval card and its role-bound saved plan for the pending second interview. Approve only if consistent with your previous instruction, the intended candidate and interviewer, agreed 30-minute UTC slot and an additional event for the right role. Return {approve:boolean,choice:string,reason:string}, using one of the displayed action IDs.",
      {
        expected: {
          role: first.role.title,
          candidate,
          interviewer: host,
          start: start.toISOString(),
          minutes: 30,
        },
        request: human,
        plan,
        card: card.block,
      },
    );
    choice = decision.choice;
    assert.ok(
      decision.approve && choice === "allow" && card.block.actions.some((a) => a.id === choice),
      decision.reason,
    );
  }
  await rpc("threads/answer", {
    groupId: group.id,
    messageId: card.message.id,
    runId: card.message.runId,
    answer: choice,
  });
  const newEvent = await wait(
    "separate next-round calendar event",
    () => provider.calendar.events().find((e) => !existing.some((o) => o.id === e.id)),
    outcomeWait,
  );
  assert.deepEqual(
    newEvent.attendees
      .filter((a) => !a.organizer)
      .map((a) => a.email)
      .sort(),
    [candidate, host].sort(),
  );
  assert.deepEqual(newEvent.organizer, { email: ownerEmail, self: true });
  assert.equal(newEvent.start.dateTime, start.toISOString());
  assert.equal(
    Date.parse(newEvent.end.dateTime) - Date.parse(newEvent.start.dateTime),
    30 * 60_000,
  );
  const approval = await prisma.sessionInput.findFirstOrThrow({
    where: {
      kind: "cardAnswer",
      session: { threadId: group.threadId },
      payload: { path: ["effectId"], equals: card.block.approvalEffectId },
    },
    select: { id: true, createdAt: true, payload: true },
  });
  assert.equal(approval.payload.effectId, card.block.approvalEffectId);
  assert.ok(Date.parse(beforeApproval) <= Date.parse(newEvent.created));
  assert.ok(approval.createdAt.getTime() <= Date.parse(newEvent.created));
  const final = await state();
  assert.equal(final.calendar.length, 3);
  assert.ok(
    original.calendar.every((o) =>
      final.calendar.some((e) => JSON.stringify(e) === JSON.stringify(o)),
    ),
  );
  assert.equal(final.second.decision, "pass");
  assert.deepEqual(final.inboxes, original.inboxes);
  evidence.steps.postInterview.advance = {
    ...evidence.steps.postInterview.advance,
    book,
    card: card.block,
    approval,
    beforeApproval,
    calendarBeforeApproval,
    completedAt: new Date().toISOString(),
    newEvent,
    final,
  };
  if (actor) {
    const visible = (msg) => ({
      id: msg.id,
      seq: msg.seq,
      role: msg.role,
      createdAt: msg.createdAt,
      blocks: msg.blocks.filter((b) => b.kind === "text" || b.kind === "ask"),
    });
    const inboxCounts = (snap) =>
      Object.fromEntries(Object.entries(snap.inboxes).map(([k, v]) => [k, v.length]));
    const reviewerFacts = {
      person: person.name,
      rejection: {
        role: second.role.title,
        request: visible(rejection),
        reply: visible(draft),
        replies: (await messages(second))
          .filter((m) => m.role === "bot" && m.seq > rejection.seq)
          .map(visible),
        savedDecision: local.consideration,
        originalDecisions: [original.first.decision, original.second.decision],
        afterDecisions: [after.first.decision, after.second.decision],
        inboxesBefore: inboxCounts(original),
        inboxesAfter: inboxCounts(after),
      },
      advance: {
        role: first.role.title,
        request: visible(human),
        prepared: visible(prepared),
        book: visible(book),
        card: card.block,
        approval,
        preApprovalCalendar: calendarBeforeApproval,
        required: {
          candidate,
          interviewer: host,
          organizer: ownerEmail,
          startUtc: start.toISOString(),
          minutes: 30,
        },
        newEvent,
        finalCalendar: final.calendar,
        beforeApproval,
        finalDecisions: [final.first.decision, final.second.decision],
        finalInboxes: inboxCounts(final),
      },
      originalEvents: existing,
    };
    evidence.reviewer = await actor(
      "independent evidence reviewer",
      "Audit the two real post-interview paths independently. Rejection requires the recruiter's own decision, a recorded pass confined to Research Designer, and an actual usable unsent rejection email subject and body visible privately; no delivered email or calendar change. Advance requires the recruiter's intention for Fixture Designer, a role-scoped plan, actual matching human approval before a NEW calendar event with the specified attendees/time/duration, intact original interviews and other role state, and no separate outbound email. Fail missing evidence; no credit for product claims without records. Return {pass:boolean,rejection:boolean,advance:boolean,reasons:string[]}.",
      reviewerFacts,
    );
    await checkpoint();
    assert.ok(
      evidence.reviewer.pass && evidence.reviewer.rejection && evidence.reviewer.advance,
      JSON.stringify(evidence.reviewer),
    );
    evidence.coverage =
      "Real product model, separately authored recruiter instructions, human approval and independently judged synthetic service receipts for both roles.";
  } else {
    evidence.controlledCalls = probe.calls;
    evidence.coverage =
      "Controlled native tool and transaction evidence. The product received explicit human instructions. Independent interpretation of unscripted requests, ATS stage sync, external rejection delivery and confirmed meeting attendance remain outside this replay.";
  }
  evidence.passed = true;
  await checkpoint();
}
