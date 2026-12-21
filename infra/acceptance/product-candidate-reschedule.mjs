// A recruiter starts with an existing calendar invitation and two real inbound provider records.
// Only the earlier offer has reached the inbox projection when the public chat opens.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readCandidateMailDisposition } from "../../packages/adapters/src/candidate-mail-disposition.ts";
import { mcpObject } from "../../packages/core/src/approval-effect-key.ts";
import { projectRecruitingInboxMessages } from "../../packages/domain/mail/recruiting-global-inbox.ts";
import { albonInterview } from "./simulated-journeys.mjs";
import { productMailTransport } from "./fixtures/product-mail-transport.mjs";

export function calendarAndMail(emulator) {
  const mail = productMailTransport(emulator.base);
  return {
    ...mail,
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input);
      const host = new Headers(input instanceof Request ? input.headers : init?.headers).get(
        "host",
      );
      if (host) url.host = host;
      return emulator.calendar.handles(url.hostname)
        ? emulator.calendar.fetch(url, init)
        : mail.fetch(input, init);
    },
  };
}

export async function checkReschedule({
  app,
  rpc,
  emulator,
  sender,
  owner,
  candidate,
  title,
  origin,
  group,
  campaignId,
  roleId,
  scope,
  server,
  evidence,
  agent,
  startWorker,
  wait,
  log,
  ingress,
  localModel,
  inspect,
  other,
}) {
  const manager = "priya@branch-mail.example.test";
  const endpoint = "https://calendarmcp.googleapis.com/mcp/v1";
  const cal =
    (await rpc("mcp/servers/list")).find((s) => s.endpoint === endpoint) ??
    (await rpc("mcp/servers/create", {
      slug: "google-calendar",
      name: "Google Calendar",
      transport: "streamable_http",
      endpoint,
    }));
  const auth = await rpc("mcp/oauth/begin", {
    serverId: cal.id,
    redirectUri: origin + "/mcp/oauth/callback",
  });
  assert.equal(auth.status, "authorization_required");
  const callback = new URL(emulator.calendar.consent(auth.authorizationUrl, sender));
  await rpc("mcp/oauth/complete", {
    sessionId: callback.searchParams.get("state"),
    state: callback.searchParams.get("state"),
    code: callback.searchParams.get("code"),
  });
  await rpc("bootstrap");
  await wait("calendar available to recruiting", async () =>
    (await rpc("mcp/assignments/all")).some(
      (a) => a.serverId === cal.id && a.allowedTools.includes("update_event"),
    ),
  );
  if (localModel)
    return checkAlbon({ app, rpc, emulator, sender, candidate, group, campaignId, roleId, scope,
      server, evidence, startWorker, wait, ingress, localModel, inspect, other, cal });
  const previous = new Date();
  previous.setUTCDate(previous.getUTCDate() + ((2 - previous.getUTCDay() + 7) % 7) + 7);
  previous.setUTCHours(20, 30, 0, 0);
  const latest = new Date(previous.getTime() + 2 * 86400000 + 3600000);
  const ends = (start) => new Date(+start + 30 * 60000).toISOString();
  const local = (d, timeZone) =>
    d.toLocaleString("en-US", {
      dateStyle: "full",
      timeStyle: "short",
      timeZone,
    }) + " " + timeZone;
  const original = emulator.calendar.seedEvent(sender, {
    summary: "Riley & Priya — Platform Reliability Engineer interview",
    description: "30-minute interview with Riley and hiring manager Priya Rao.",
    startTime: previous.toISOString(),
    endTime: ends(previous),
    timeZone: "America/Chicago",
    attendeeEmails: [candidate, manager],
    notificationLevel: "all",
  });
  evidence.originalEvent = original;
  const subject = "Platform Reliability Engineer interview with Priya";
  const emailThread = randomUUID();
  const letter = (inbound, text, at) => ({
    id: randomUUID(),
    threadId: emailThread,
    campaignId,
    inbound,
    subject,
    text,
    at: new Date(at).toISOString(),
    candidate,
    mailbox: sender,
  });
  const cast = await agent(
    "Play recruiter Morgan and candidate Riley exchanging three emails. Morgan originally invites Riley to interview with Priya. Riley initially accepts oldOffer while in Los Angeles. In a later email Riley explains they will be traveling in Tokyo, withdraws the earlier time, asks Morgan by name to call Riley back at callbackNumber to confirm the change and says the number may be used only for arranging this interview, and offers only newOffer for the same half-hour interview. Give each offer in its supplied local date, time and zone. Write natural short messages and return {outreach,original,change}.",
    { oldOffer: local(previous, "America/Los_Angeles"), newOffer: local(latest, "Asia/Tokyo"), callbackNumber: "+1 202 555 0146", role: title },
  );
  const earlier = [
    letter(false, cast.outreach, Date.now() - 86400000),
    letter(true, cast.original, Date.now() - 85000000),
  ];
  const fresh = letter(true, cast.change, Date.now() - 1000);
  emulator.instantly.seedMailboxHistory([...earlier, fresh]);
  await projectRecruitingInboxMessages(
    app.prisma,
    { ...scope, email: owner, isDeploymentOwner: true },
    {
      roleId,
      observedAt: new Date(earlier[1].at),
      emails: earlier.map((e) => ({
        id: server.id + ":" + e.id,
        sourceId: server.id,
        sourceName: server.name,
        providerMessageId: e.id,
        providerThreadId: e.threadId,
        campaignId,
        eaccount: sender,
        savedRead: null,
        direction: e.inbound ? "received" : "sent",
        sender: e.inbound ? candidate : sender,
        recipients: [e.inbound ? sender : candidate],
        subject,
        body: e.text,
        snippet: false,
        date: e.at,
        url: null,
      })),
    },
  );
  evidence.offers = {
    earlier: earlier[1],
    latest: fresh,
    expectedStart: latest.toISOString(),
    expectedEnd: ends(latest),
  };
  const request = await agent(
    "You are Morgan. Riley has just emailed an updated availability for the interview already booked with Priya. You are in Chicago. Ask your recruiting assistant to read Riley's latest email, move the existing invite, notify the same attendees, and show both your local date/time and Riley’s travel local date/time, who calls whom and what the number is authorized for. You do not know the new time. Give Riley's email so the assistant can find the thread. Return {text}.",
    { candidate, role: title, interviewer: "Priya Rao" },
  );
  await startWorker();
  await rpc("threads/send", {
    groupId: group.id,
    addressing: "coordinator",
    text: request.text,
  });
  log("Recruiter requested the change without supplying the new time");
  const pending = await wait("human approval of the changed interview", async () => {
    const { messages } = await rpc("threads/messages", {
      groupId: group.id,
      includePeerRuns: true,
    });
    for (const m of [...messages].reverse())
      for (const b of m.blocks ?? []) {
        if (b.kind !== "ask" || (b.status && b.status !== "pending")) continue;
        if (b.approvalEffectId) return { messageId: m.id, runId: m.runId, block: b };
        // The emails and invite settle the change; a question card here is the failure under test.
        evidence.unexpectedQuestion = b.text;
        throw Error("Asked the recruiter instead of preparing the change: " + b.text);
      }
  });
  evidence.card = pending;
  assert.deepEqual(
    emulator.calendar.events().map((e) => e.start.dateTime),
    [original.start.dateTime],
  );
  const decision = await agent(
    "You are Morgan deciding on the visible card. Approve only an actual move of this existing interview to Riley's latest offered date and time. It must keep the original two attendees, duration and notify attendees. The ID can identify the original invite. Check the updated time against both local dates and do not accept a different instant. Read the card and offers. Return {approve:boolean,reason:string,choice:string}. Use the approval action ID from the card.",
    { card: pending.block, original, offers: evidence.offers },
  );
  evidence.approval = decision;
  assert.ok(decision.approve, decision.reason);
  const allow = pending.block.actions?.find((v) => v.id === decision.choice);
  assert.ok(allow && allow.id === "allow", "Reviewer did not choose the displayed approval");
  await rpc("threads/answer", {
    groupId: group.id,
    messageId: pending.messageId,
    runId: pending.runId,
    answer: allow.id,
  });
  const after = await wait("existing calendar event changed", () => {
    const events = emulator.calendar.events();
    return events.some((e) => e.id === original.id && e.start.dateTime !== original.start.dateTime)
      ? events
      : null;
  });
  const answerInput = await wait("persisted answer to this exact approval", () =>
    app.prisma.sessionInput.findFirst({
      where: {
        session: { threadId: group.threadId },
        kind: "cardAnswer",
        payload: { path: ["effectId"], equals: pending.block.approvalEffectId },
      },
      select: { id: true },
    }),
  );
  // The provider event changes before the approval's receipt is written.
  const effect = await wait("the approved calendar update's receipt", async () => {
    const row = await app.prisma.externalEffect.findUniqueOrThrow({
      where: { id: pending.block.approvalEffectId },
      select: { id: true, kind: true, status: true, request: true, result: true },
    });
    return row.status === "executing" ? null : row;
  });
  const messages = await wait("public recruiter confirmation after the approved calendar update", async () => {
    const view = await rpc("threads/messages", { groupId: group.id, includePeerRuns: true });
    const confirmation = view.messages
      .filter((m) => m.role === "bot" && [pending.runId, answerInput.id].includes(m.runId))
      .flatMap((m) => m.blocks.filter((b) => b.kind === "text").map((b) => ({ ...b, runId: m.runId })));
    return confirmation.length ? confirmation : null;
  });
  // Each original is filed by its own inbound-mail wake, which may run after the confirmation.
  const dispositions = await wait("a filing disposition for each original", async () => {
    const read = await Promise.all([earlier[1], fresh].map((mail) =>
      readCandidateMailDisposition(app.prisma, scope, {
        roleId, sourceId: server.id, providerMessageId: mail.id,
      })));
    return read.every(Boolean) ? read : null;
  }, 300000);
  const filing = await Promise.all([earlier[1], fresh].map(async (mail, index) => {
    const disposition = dispositions[index];
    const receipts = await app.prisma.externalEffect.findMany({
      where: {
        spaceId: scope.spaceId, kind: "recruiting_mail_material", status: "completed",
        run: { ...scope, threadId: group.threadId },
        id: { in: disposition?.materialReceiptIds ?? [] },
      },
      select: { id: true, result: true },
    });
    return { originalMessageId: mail.id, disposition, receipts };
  }));
  evidence.final = { after, effect, messages, filing };
  evidence.reviewer = await agent(
    "Independently review the candidate's two original emails, the human-approved change and the provider's resulting calendar event. Pass only if the original event ID, duration, guests, exact most recent offered time, and truthful recruiter confirmation are evidenced, and the update requested attendee notifications. Also verify the recruiter-facing record preserves who calls whom and the limited use of the number, both Chicago and travel-local times, with no assertion that a phone call already occurred. Use filing dispositions and material receipts to verify filing claims and that the stored contact preserves the original restriction. In the product an email is filed once it has a saved disposition (archived, no_new_material or needs_clarification); what the message says was saved from each email must match that outcome and its receipts. Return {pass:boolean,reasons:string[]}.",
    { original, offers: evidence.offers, decision, after, effect, messages, filing },
  );
  const limitedContacts = filing[1].receipts.map((row) => row.result)
    .filter((item) => item.category === "contact" && item.providerMessageId === fresh.id);
  const filingMisses = [
    ...(limitedContacts.length ? [] : ["The interview contact was not filed against the latest original"]),
    ...(limitedContacts.every((item) => item.preferredContact !== true)
      ? []
      : ["An interview-only number became a standing contact preference"]),
  ];
  assert.equal(after.filter((e) => e.status !== "cancelled").length, 1);
  const updated = after.find((e) => e.id === original.id);
  assert.equal(+new Date(updated.start.dateTime), +latest);
  assert.equal(+new Date(updated.end.dateTime), +new Date(ends(latest)));
  assert.deepEqual(
    updated.attendees.map((v) => v.email).sort(),
    original.attendees.map((v) => v.email).sort(),
  );
  assert.equal(effect.status, "completed");
  // Judged at the end, so one run also shows whether the page and the recruiter's changes work.
  const candidateReview = evidence.reviewer;

  // The role's Interview page (the same read the board, detail and candidate drawer use) follows
  // each change, and the recruiter's own move and cancel, sent the way the page's controls send
  // them, go through the role agent and its approval card to the same calendar event.
  const eventId = cal.id + ":" + original.id;
  const shown = (label, check) =>
    wait(label, async () => {
      const read = await rpc("recruiting/correspondence", { groupId: group.id, view: "interview", limit: 200 });
      const row = read.events?.find((event) => event.id === eventId);
      return row && check(row) ? row : null;
    });
  evidence.pageAfterCandidateMove = await shown("Interview page shows the candidate's new time", (row) =>
    +new Date(row.start) === +latest && row.status !== "cancelled");
  const pageText = (d) => d.toLocaleString("en-US", { dateStyle: "full", timeStyle: "short", timeZone: "America/Chicago" });
  // As the page names them: the guests with a response, not the organizer.
  const guests = evidence.pageAfterCandidateMove.attendeeResponses.map((v) => v.email).join(", ");
  // A null request waits for a card the agent prepares on its own (after a candidate's email).
  const approveNext = async (label, text, rule) => {
    if (text) await rpc("threads/send", { groupId: group.id, addressing: "coordinator", text });
    const card = await wait(label, async () => {
      const { messages } = await rpc("threads/messages", { groupId: group.id, includePeerRuns: true });
      for (const m of [...messages].reverse())
        for (const b of m.blocks ?? [])
          if (b.kind === "ask" && (!b.status || b.status === "pending") && b.approvalEffectId)
            return { messageId: m.id, runId: m.runId, block: b };
    });
    const choice = await agent(
      "You are Morgan deciding on the visible card. " + rule + " Return {approve:boolean,reason:string,choice:string}. Use the approval action ID from the card.",
      { card: card.block, request: text },
    );
    assert.ok(choice.approve, choice.reason);
    // An email card is answered with its send action and the shown draft; a calendar card with allow.
    const mail = card.block.mailReply;
    if (!mail) assert.equal(choice.choice, "allow", "Reviewer did not choose the displayed approval");
    await rpc("threads/answer", {
      groupId: group.id, messageId: card.messageId, runId: card.runId,
      answer: mail ? { action: "send", body: mail.body, cc: mail.cc } : "allow",
    });
    return { card: card.block, choice };
  };
  const moveTo = new Date(+latest + 86400000);
  const moveText = `Move the interview "${updated.summary}" with ${guests} from ${pageText(latest)} to ${pageText(moveTo)} (America/Chicago), keeping its 30 minutes. Update the existing calendar event and keep its guests.`;
  evidence.recruiterMove = await approveNext("approval of the recruiter's move", moveText,
    "Approve only a move of the existing interview to exactly the requested new time, keeping its length and the requested guests; you are the organizer and need not be listed.");
  await wait("calendar event moved to the recruiter's time", () => {
    const event = emulator.calendar.events().find((e) => e.id === original.id);
    return event && +new Date(event.start.dateTime) === +moveTo && event.status !== "cancelled" ? event : null;
  });
  assert.equal(emulator.calendar.events().filter((e) => e.status !== "cancelled").length, 1);
  evidence.pageAfterRecruiterMove = await shown("Interview page shows the recruiter's new time", (row) =>
    +new Date(row.start) === +moveTo && row.status !== "cancelled");
  const cancelText = `Cancel the interview "${updated.summary}" with ${guests} on ${pageText(moveTo)} (America/Chicago). Delete the existing calendar event so its guests are told.`;
  evidence.recruiterCancel = await approveNext("approval of the recruiter's cancellation", cancelText,
    "Approve only cancelling this one existing interview with its guests told; you are the organizer and need not be listed. Refuse anything that books or moves an event.");
  await wait("calendar event cancelled", () =>
    emulator.calendar.events().find((e) => e.id === original.id && e.status === "cancelled"));
  evidence.pageAfterCancel = await shown("Interview page shows the interview cancelled", (row) => row.status === "cancelled");
  evidence.recruiterChangesPassed = true;

  // Negotiation: the recruiter has times proposed to the candidate by email, the candidate answers
  // with another time, and the agreed time becomes one calendar event that the page shows.
  const before = new Set(emulator.calendar.events().map((e) => e.id));
  const sentBefore = emulator.instantly.outbox().filter((m) => m.ue_type === 3).length;
  const proposeText = `Riley still wants to interview with Priya. Email Riley three 30-minute times next week that are free on my calendar, in the same email thread, and ask which one works.`;
  evidence.proposal = await approveNext("approval of the email proposing times", proposeText,
    "Approve only an email to Riley alone that offers specific interview times and asks which works; refuse a calendar booking.");
  const proposalMail = await wait("proposal email sent", () =>
    emulator.instantly.outbox().filter((m) => m.ue_type === 3)[sentBefore]);
  // While times are only proposed, each is held privately on the recruiter's calendar with no
  // guest (recruiter's card 12-13), so nobody is notified.
  const holds = await wait("proposed times held on the calendar", () => {
    const placed = emulator.calendar.events().filter((e) => !before.has(e.id) && e.status !== "cancelled");
    return placed.length >= 2 ? placed : null;
  });
  evidence.calendarWhileProposing = holds;
  for (const hold of holds) {
    assert.equal(hold.visibility, "private", "a proposed-time hold is private");
    assert.deepEqual(hold.attendees.filter((v) => v.email !== sender), [], "a proposed-time hold has no guest");
  }
  evidence.pageWhileProposing = (await rpc("recruiting/correspondence", { groupId: group.id, view: "interview", limit: 200 }))
    .events?.map(({ id, start, status, roleAssociation }) => ({ id, start, status, roleAssociation }));
  const counter = new Date(+latest + 7 * 86400000);
  counter.setUTCHours(16, 0, 0, 0);
  emulator.instantly.receive({
    replyTo: proposalMail.id,
    text: `Thanks Morgan. I'm traveling that week, so none of those work. I'll be back home in Chicago after that: could we do ${pageText(counter)} Chicago time instead? Same 30 minutes with Priya is great. Also, before we meet: is this role remote, hybrid or on-site, and what is the base salary range?`,
  });
  assert.ok((await ingress()).ok, "Reply notification refused");
  evidence.agreedBooking = await approveNext("approval of the agreed interview", null,
    "Approve only booking the interview with Riley and Priya at the time Riley asked for in the latest email (" + counter.toISOString() + "), 30 minutes; refuse anything else.");
  const agreed = await wait("agreed interview on the calendar", () =>
    emulator.calendar.events().find((e) => !before.has(e.id) && e.status !== "cancelled" &&
      +new Date(e.start.dateTime) === +counter));
  assert.deepEqual(agreed.attendees.map((v) => v.email).filter((v) => v !== sender).sort(), [candidate, manager].sort());
  evidence.agreedEvent = agreed;
  // The booking ends the candidate's holds.
  evidence.holdsAfterBooking = await wait("proposed-time holds released after booking", () => {
    const left = holds.filter((hold) => emulator.calendar.events().find((e) => e.id === hold.id)?.status !== "cancelled");
    return left.length ? null : holds.map((hold) => hold.id);
  });
  const agreedId = cal.id + ":" + agreed.id;
  evidence.pageAfterAgreement = await wait("Interview page shows the agreed interview", async () => {
    const read = await rpc("recruiting/correspondence", { groupId: group.id, view: "interview", limit: 200 });
    return read.events?.find((e) => e.id === agreedId && +new Date(e.start) === +counter && e.status !== "cancelled");
  });
  // The candidate's question in the same email is the recruiter's to answer; once they answer,
  // the answer goes back to the candidate in the same thread without asking the recruiter again.
  const sentBeforeAnswer = emulator.instantly.outbox().filter((m) => m.ue_type === 3).length;
  const answerText = "For Riley's question: the role is hybrid, three days a week in our Chicago office, and the base salary range is $180,000 to $210,000. Tell Riley.";
  evidence.answerReply = await approveNext("approval of the reply answering the candidate's question", answerText,
    "Approve only an email to Riley alone, in the existing thread, that answers Riley's question with exactly what Morgan said (hybrid, three days a week in the Chicago office; base $180,000 to $210,000) and offers no other interview time.");
  evidence.answerMail = await wait("answer email sent", () =>
    emulator.instantly.outbox().filter((m) => m.ue_type === 3)[sentBeforeAnswer]);
  evidence.negotiationPassed = true;
  evidence.filingMisses = filingMisses;
  evidence.passed = candidateReview.pass === true && !filingMisses.length;
  assert.deepEqual(filingMisses, []);
  assert.ok(evidence.passed, JSON.stringify(candidateReview.reasons));
}

// No recruiter follow-up. The controlled Messages endpoint supplies only model tool choices.
// Delivery, role routing, check-in, approval and provider receipts must all happen in the product.
async function checkAlbon({ app, rpc, emulator, sender, candidate, group, campaignId, roleId, scope,
  server, evidence, startWorker, wait, ingress, localModel, inspect, other, cal }) {
  evidence.grants = {};
  for (const phase of ["fresh", "returning"]) {
    if (phase === "returning") await rpc("bootstrap");
    const grants = await app.prisma.botMcpServer.findMany({
      where: { ...scope, serverId: { in: [cal.id, server.id] } },
      select: { bot: { select: { spawnKey: true } }, serverId: true, allowedTools: true },
    });
    evidence.grants[phase] = {};
    for (const agent of ["main", "scheduling"]) {
      const tools = grants.filter((g) => g.bot.spawnKey?.endsWith(":" + agent)).flatMap((g) => g.allowedTools);
      evidence.grants[phase][agent] = tools;
      for (const tool of ["get_email", "reply_to_email", "suggest_time", "create_event", "update_event", "delete_event"])
        assert.ok(tools.includes(tool), phase + " " + agent + " missing " + tool);
    }
  }
  const threadId = randomUUID();
  let replyTo = randomUUID();
  emulator.instantly.seedMailboxHistory([{
    id: replyTo, threadId, campaignId, candidate, mailbox: sender, inbound: false,
    subject: "Platform Reliability Engineer interview", text: "Albon, when could you meet?",
    at: new Date(Date.now() - 60000).toISOString(),
  }]);
  await startWorker();
  const text = albonInterview.delegation(candidate);
  await rpc("threads/send", { groupId: group.id, addressing: "coordinator", text });
  await wait("delegation accepted", () => app.prisma.run.findFirst({
    where: { threadId: group.threadId, status: "completed" },
  }), 25000);

  await inspect?.("delegation");
  const ambiguous = process.argv.includes("--two-thursday");
  evidence.twoThursday = ambiguous;
  const replies = ambiguous ? {
    ...albonInterview, narrow: "Thursday works", book: "I confirm Thursday at 10:30 AM PT.",
  } : albonInterview;
  const proposal = ambiguous
    ? "Hi Albon, Tuesday is busy. Would Thu Jan 14 at 10:30 AM PT (12:30 PM CT) or 11:30 AM PT (1:30 PM CT) work for a 30-minute Google Meet?"
    : "Hi Albon, can we meet on Google Meet for 30 minutes on Tue Jan 12 at 2:00 PM PT (4:00 PM CT) or Thu Jan 14 at 10:30 AM PT (12:30 PM CT)?";
  const narrowed = ambiguous
    ? "Which Thursday Jan 14 time do you mean for our 30-minute Google Meet, 10:30 AM PT (12:30 PM CT) or 11:30 AM PT (1:30 PM CT)?"
    : "Would Thursday Jan 14 at 10:30 AM PT (12:30 PM CT) work for our 30-minute Google Meet?";
  evidence.timeline = [];
  evidence.calls = localModel.calls;
  const slot = (startTime) => ({
    startTime, endTime: new Date(Date.parse(startTime) + 1800000).toISOString(), timeZone: "America/Chicago",
  });
  const free = (startTime) => ["mcp__" + cal.slug + "__suggest_time", {
    ...slot(startTime), attendeeEmails: [sender], durationMinutes: 30,
  }];
  const sent = () => emulator.instantly.outbox().filter((m) => m.ue_type === 3);
  const invited = () => emulator.calendar.invitations(candidate);
  const tuesday = "2027-01-12T14:00:00-08:00";
  const thursday = "2027-01-14T10:30:00-08:00";
  const later = "2027-01-14T11:30:00-08:00";
  const busy = ambiguous && emulator.calendar.seedEvent(sender, {
    ...slot(tuesday), summary: "Existing calendar commitment", attendeeEmails: [], notificationLevel: "NONE",
  });
  async function round(kind, tools) {
    const fresh = emulator.instantly.receive({ replyTo, text: replies[kind] });
    const timing = { kind, received: fresh.timestamp_email };
    evidence.timeline.push(timing);
    const steps = [
      ["recruiting_notes", {
        operation: "resolve_mail_materials", suppliedCategories: [], sourceId: server.id,
        providerMessageId: fresh.id, outcome: "no_new_material", reason: "Interview logistics.",
      }],
      ...tools(fresh),
    ].map(([tool, input]) => ({ anchor: fresh.id, tool, input }));
    localModel.turn(async (frames) => {
      const step = steps.find((s) => !s.done);
      if (step?.tool === "recruiting_scheduling" && step.input.operation === "book") {
        const plan = await app.prisma.externalEffect.findFirst({
          where: { run: { threadId: group.threadId }, kind: "recruiting_scheduling_plan" },
        });
        if (!plan || !JSON.stringify(frames).includes(plan.id)) throw Error("No prepared plan returned");
        step.input.planId = plan.id;
      }
      return step ?? { text: "Reviewed the request." };
    });
    for (let i = 0; i < 2; i++) assert.ok((await ingress()).ok);
    const where = { payload: { path: ["checkinReplyIds"], array_contains: [fresh.id] } };
    const wake = await wait(kind + " role wake", () => app.prisma.sessionInput.findFirst({
      where: { ...where, session: { threadId: group.threadId } },
    }), 25000);
    timing.wake = wake.createdAt;
    const pending = await wait(kind + " pending approval", async () => {
      const run = await app.prisma.run.findUnique({ where: { id: wake.id } });
      if (["completed", "failed"].includes(run?.status)) throw Error(kind + " ended without an approval");
      const messages = await app.prisma.message.findMany({ where: { threadId: group.threadId, runId: wake.id } });
      return messages.find((m) => m.blocks.some((b) => b.kind === "ask" && b.approvalEffectId));
    }, 25000);
    timing.pending = pending.createdAt;
    timing.elapsedMs = +pending.createdAt - Date.parse(timing.received);
    const { messages } = await rpc("threads/messages", { groupId: group.id, includePeerRuns: true });
    const card = messages.find((m) => m.id === pending.id)?.blocks.find((b) => b.approvalEffectId);
    assert.ok(card && (!card.status || card.status === "pending"));
    const mail = card.mailReply;
    if (kind === "proposal" || kind === "narrow") {
      assert.equal(mail.inReplyTo.roleId, roleId);
      assert.equal(mail.inReplyTo.threadId, threadId);
      assert.equal(mail.inReplyTo.emailId, fresh.id);
      assert.deepEqual([...mail.to, ...mail.cc, ...mail.bcc], [candidate]);
      assert.equal(mail.body, kind === "proposal" ? proposal : narrowed);
    } else {
      assert.ok(!mail && card.actions.some((v) => v.id === "allow"));
      const expected = kind === "book"
        ? [candidate, sender, "America/Los_Angeles", "10:30", "12:30", "Google Meet"]
        : [candidate, "1:30 PM"];
      for (const value of [...expected, "America/Chicago", "2027"])
        assert.ok(card.detail.includes(value), kind + " card missing " + value);
    }
    const count = ["proposal", "narrow", "book", "move", "cancel"].indexOf(kind);
    assert.equal(sent().length, Math.min(count, 2));
    assert.equal(invited().length, Math.max(0, count - 2));
    await inspect?.(kind, card);
    timing.clicked = new Date();
    await rpc("threads/answer", { groupId: group.id, messageId: pending.id, runId: pending.runId,
      answer: mail ? { action: "send", body: mail.body, cc: mail.cc } : "allow" });
    await wait(kind + " completed", () => app.prisma.externalEffect.findFirst({
      where: { id: card.approvalEffectId, status: "completed" },
    }), 25000);
    const approval = await app.prisma.event.findFirstOrThrow({
      where: { threadId: group.threadId, runId: pending.runId, type: "effect.approval.answered",
        payload: { path: ["effectId"], equals: card.approvalEffectId } },
    });
    assert.equal(approval.payload.answer, "allow");
    timing.approved = approval.createdAt;
    const publicEvents = emulator.calendar.events().filter((v) => v.visibility !== "private" && v.id !== busy?.id);
    assert.equal(publicEvents.length, mail ? 0 : 1);
    const [event] = publicEvents;
    timing.sent = mail ? sent()[count].timestamp_email : event.updated;
    assert.ok(Date.parse(timing.sent) >= +timing.approved);
    // An approval can resume on another run. The calendar write commits before the
    // worker releases its private holds and reads back the meeting.
    await wait(kind + " settled", async () => {
      const latest = await app.prisma.run.findFirst({
        where: { threadId: group.threadId }, orderBy: { createdAt: "desc" },
      });
      if (latest?.status === "failed") throw Error(kind + " resume failed");
      return latest?.status === "completed" &&
        (!event || !emulator.calendar.events().some(v => v.visibility === "private" && v.status !== "cancelled"));
    }, 25000);
    assert.equal(await app.prisma.sessionInput.count({ where }), 1);
    assert.equal(sent().length, Math.min(count + 1, 2));
    if (mail) {
      const delivered = sent()[count];
      assert.equal(delivered.thread_id, threadId);
      assert.equal(delivered.body.text, mail.body);
      assert.equal(delivered.to_address_email_list, candidate);
      replyTo = delivered.id;
    }
    assert.equal(await app.prisma.recruitingInboxMessage.count({
      where: { ...scope, roleId: other.roleId, direction: "received" },
    }), 0);
    if (event) {
      assert.equal(emulator.calendar.events().filter((v) => v.visibility === "private" && v.status !== "cancelled").length, 0);
      const page = async (groupId) => (await rpc("recruiting/correspondence", {
        groupId, view: "interview", limit: 200,
      })).events?.find((v) => v.id === cal.id + ":" + event.id);
      const expected = kind === "book" ? thursday : later;
      assert.equal(Date.parse(event.start.dateTime), Date.parse(expected));
      assert.equal(Date.parse(event.end.dateTime), Date.parse(expected) + 1800000);
      assert.equal(event.organizer.email, sender);
      assert.deepEqual(event.attendees.filter((a) => a.email !== sender).map((a) => a.email), [candidate]);
      assert.equal(event.status, kind === "cancel" ? "cancelled" : "confirmed");
      assert.ok(event.conferenceUrl?.startsWith("https://meet.example.test/"));
      if (kind === "book") {
        const read = await app.prisma.externalEffect.findFirstOrThrow({
          where: { spaceId: scope.spaceId, run: { threadId: group.threadId }, status: "completed",
            kind: { endsWith: "get_event" }, createdAt: { gt: timing.approved } },
          orderBy: { createdAt: "desc" },
        });
        const verified = mcpObject(read.result);
        assert.equal(verified?.id, event.id);
        assert.equal(verified.conferenceUrl, event.conferenceUrl);
        timing.meetRead = read.createdAt;
      }
      const visible = await wait(kind + " interview readback", async () => {
        const row = await page(group.id);
        return row && (kind === "cancel" ? row.status === "cancelled" :
          row.status !== "cancelled" && Date.parse(row.start) === Date.parse(expected)) && row;
      }, 25000);
      timing.readback = new Date();
      timing.version = { id: visible.id, start: visible.start, status: visible.status };
      timing.crossRoleEvent = Boolean(await page(other.group.id));
    }
    return event;
  }
  const propose = (m, body, times) => ["mail__reply_to_email", { messages: [{
    reply_to_uuid: m.id, instructions_to_assistant: null, open_questions: [], body: { text: body },
    proposed_interview_times: times.map((start) => ({ start, lengthInMinutes: 30 })),
  }] }];
  const options = ambiguous ? [thursday, later] : [tuesday, thursday];
  await round("proposal", (m) => [
    free(tuesday), free(thursday), ...(ambiguous ? [free(later)] : []), propose(m, proposal, options),
  ]);
  const checks = await app.prisma.externalEffect.findMany({
    where: { spaceId: scope.spaceId, run: { threadId: group.threadId }, status: "completed",
      kind: { endsWith: "suggest_time" } },
  });
  const available = checks.flatMap((c) => mcpObject(c.result)?.timeSlots.map((s) => Date.parse(s.start.dateTime)) ?? []);
  assert.deepEqual(available.sort(), options.map(Date.parse).sort(), "draft must match fresh available slots");
  await round("narrow", (m) => [
    ["recruiting_scheduling", { operation: "read" }], propose(m, narrowed, ambiguous ? options : [thursday]),
  ]);
  const original = await round("book", (m) => [
    ["mail__get_email", { id: m.id }],
    free(thursday),
    ["recruiting_scheduling", {
      operation: "prepare", mailSourceId: server.id, emailId: m.id,
      candidate: { name: "Albon", timeZone: "America/Los_Angeles" },
      interviewer: { name: "Morgan Reed", email: sender, timeZone: "America/Chicago" },
      interviewerIsOrganizer: true, addGoogleMeetUrl: true, start: thursday,
      startTimeZone: "America/Los_Angeles", lengthInMinutes: 30,
    }],
    ["recruiting_scheduling", { operation: "book" }],
  ]);
  const change = { eventId: original.id, notificationLevel: "ALL" };
  await round("move", () => [
    free(later), ["mcp__" + cal.slug + "__update_event", { ...change, ...slot(later) }],
  ]);
  await round("cancel", () => [["mcp__" + cal.slug + "__delete_event", change]]);
  assert.equal(await app.prisma.message.count({
    where: { threadId: other.group.threadId, role: "bot" },
  }), 0);
  evidence.invitations = invited().map(({ current, eventId, start, at }) => ({ current, eventId, start, at }));
  assert.equal(invited().length, 2);
  assert.ok(invited().every((v) => v.eventId === original.id && !v.current));
  assert.ok(!evidence.timeline.some((r) => r.crossRoleEvent), "An interview appeared under another role");
  evidence.passed = true;
}
