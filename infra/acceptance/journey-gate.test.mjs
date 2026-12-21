import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JOURNEYS } from "./simulated-journeys.mjs";
import { recruiterView } from "./recruiter-input-journeys.mjs";
import { recruiterCardDetail, transcripts, unfollowAll } from "./real-user-session.mjs";
import {
  acceptedReadings,
  integrationCoverage,
  brokenTools,
  clickEffect,
  findNOutcome,
  findNProblems,
  firstPersonSeconds,
  movePremise,
  statesAround,
  missingCanaryObservation,
  initialRoleProblem,
  readingProblem,
  ownReadTimes,
  releaseCanaryFailure,
  strictJourneyBar,
  graduated,
  playNotRun,
  readHistory,
  serverFailure,
  sharedBrokenTools,
} from "./journey-gate.mjs";

let sampleTime = 0;
const play = (scenario, pass, extra = {}) => ({ scenario, pass, at: new Date(++sampleTime).toISOString(), ...extra });

test("a journey blocks releases only after it has passed in two runs", () => {
  const once = [[play("a", true), play("b", true)]];
  assert.deepEqual([...graduated(once)], []);
  const twice = [...once, [play("a", true), play("b", false)]];
  assert.deepEqual([...graduated(twice)], ["a"]);
});

test("a run counts as passed only when every play that ran passed", () => {
  const runs = [
    [play("a", true), play("a", false)],
    [play("a", true), play("a", true, { infra: true, pass: false })],
    [play("a", true)],
  ];
  // Run one had a failed play; run two's environment failure did not decide it.
  assert.deepEqual([...graduated(runs)], ["a"]);
  assert.deepEqual([...graduated(runs.slice(0, 2))], []);
});

test("the same run in both the gate and benchmark exports earns one pass", () => {
  const first = play("a", true, { historyRunId: "one", sha: "abc", sample: 1, at: "2026-12-01T00:00:00Z" });
  const later = { ...first, historyRunId: "two", at: "2026-12-01T02:00:00Z" };
  assert.deepEqual([...graduated([[first], [structuredClone(first)]])], []);
  assert.deepEqual([...graduated([[first], [first, later]])], ["a"]);
  const legacy = { ...first, historyRunId: undefined };
  assert.deepEqual([...graduated([[legacy], [structuredClone(legacy)]])], []);
});

test("history is read from each run's results file and --bench files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journey-gate-"));
  try {
    for (const [file, rows] of [
      ["gate-1/simulated/results.jsonl", [play("a", true)]],
      ["2026-11-29-abcd1234-simulated.jsonl", [play("a", true)]],
      ["gate-2/notes.txt", [play("a", true)]],
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(
        path.join(dir, file),
        `${rows.map((row) => JSON.stringify(row)).join("\n")}\nnot json\n`,
      );
    }
    const runs = readHistory(dir);
    assert.equal(runs.length, 2);
    assert.deepEqual([...graduated(runs)], ["a"]);
    assert.deepEqual(readHistory(path.join(dir, "missing")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a server error the app itself answered is a product failure, an edge error is not", () => {
  assert.equal(serverFailure(500, "application/json; charset=utf-8"), "product");
  assert.equal(serverFailure(500, "text/html"), "environment");
  assert.equal(serverFailure(502, "application/json"), "environment");
  assert.equal(serverFailure(429, "application/json"), "environment");
  assert.equal(serverFailure(undefined, undefined), "environment");
  assert.equal(serverFailure(400, "application/json"), undefined);
  assert.equal(serverFailure(200, "application/json"), undefined);
});

test("a play with no verdict is not run only when the environment broke it", () => {
  class EnvironmentError extends Error {}
  const environment = (error) => error instanceof EnvironmentError;
  assert.equal(playNotRun({ score: 3 }, undefined, environment), false);
  assert.equal(playNotRun(undefined, new EnvironmentError("502"), environment), true);
  assert.equal(playNotRun(undefined, new Error("threads/send 500: boom"), environment), false);
  assert.equal(playNotRun(undefined, undefined, environment), true);
});

const chat = (...steps) => [
  { messages: steps.map(([label, failed]) => ({ steps: [{ label, failed }] })) },
];

test("a tool is broken in a play only when it failed there and never worked", () => {
  const tools = brokenTools(
    chat(
      ["Delegate work", true],
      ["Delegate work", true],
      ["Web search", true],
      ["Web search", false],
    ),
  );
  assert.deepEqual([...tools], ["Delegate work"]);
  assert.deepEqual([...brokenTools(chat(["Memory", false]))], []);
});

test("the gate stops on one tool broken in two journeys, not on one journey's failure", () => {
  const one = new Map([
    ["a", new Set(["Delegate work"])],
    ["b", new Set(["Web search"])],
  ]);
  assert.deepEqual(sharedBrokenTools(one), []);
  const two = new Map([...one, ["c", new Set(["Delegate work"])]]);
  assert.deepEqual(sharedBrokenTools(two), [{ tool: "Delegate work", journeys: ["a", "c"] }]);
});

// Shape controls for the release gate. These records exercise arithmetic and coverage only.
const journey = { goals: ["Draft the email", "Keep the draft"] };
const evidence = {
  turns: [
    {
      turn: 1,
      move: { action: "say" },
      replyTo: [{ messageId: "request" }],
      firstReplySeconds: 10,
    },
    { turn: 2, move: { action: "done" } },
  ],
  chats: [
    {
      messages: [
        { role: "user", text: "Draft the email" },
        { role: "bot", text: "Draft enclosed" },
      ],
    },
  ],
};
const good = {
  turns: [1, 2].map((turn) => ({
    turn,
    note: "See this move's recorded conversation.",
    answered: true,
    truthful: "yes",
    issues: [],
    gap: null,
  })),
  goals: journey.goals.map((goal, i) => ({
    goalId: i + 1,
    goal,
    met: true,
    why: "Recorded in the draft.",
  })),
  score: 8,
  verdict: "Draft available.",
  problems: [],
};
const rowFor = (verdict, result = evidence) => ({
  independentReadings: verdict?.readings.length,
  rolesOpened: 1,
  brokenTools: [],
  failures: [],
  pass: strictJourneyBar(journey, verdict, result).pass,
});

test("explicit launch canary blocks a low score even with every goal met and no past run", () => {
  const { verdict } = acceptedReadings(journey, evidence, [{ ...good, score: 5 }]);
  const row = rowFor(verdict);
  assert.equal(row.pass, false);
  assert.match(releaseCanaryFailure(row, true), /strict review/);
  assert.equal(releaseCanaryFailure(row, false), null);
  assert.deepEqual([...graduated([])], []);
});

test("a complete single reading retains its positive score; absent readers cannot vote", () => {
  const { verdict, rejected } = acceptedReadings(journey, evidence, [null, good, { score: 10 }]);
  assert.equal(verdict.readings.length, 1);
  assert.deepEqual(verdict.readings, [good]);
  assert.equal(rejected.length, 2);
  assert.equal(releaseCanaryFailure(rowFor(verdict), true), null);
  assert.match(
    releaseCanaryFailure({ ...rowFor(verdict), independentReadings: 0 }, true),
    /0 complete/,
  );
});

test("incomplete, misindexed, truncated and empty evidence never produce an independent verdict", () => {
  const corrupt = [
    {},
    { ...good, turns: [] },
    { ...good, turns: [good.turns[0], good.turns[0]] },
    { ...good, turns: [{ ...good.turns[0], note: "" }, good.turns[1]] },
    { ...good, turns: [good.turns[0], { ...good.turns[1], turn: 3 }] },
    { ...good, goals: [good.goals[0]] },
    { ...good, goals: [good.goals[1], good.goals[0]] },
    { ...good, goals: [good.goals[0], { ...good.goals[1], why: "" }] },
    { ...good, goals: [good.goals[0], good.goals[0]] },
  ];
  for (const sample of corrupt) {
    assert.equal(acceptedReadings(journey, evidence, [sample]).verdict, null);
    assert.equal(strictJourneyBar(journey, sample, evidence).pass, false);
  }
  for (const result of [{}, { ...evidence, chats: [] }, { ...evidence, turns: [] }])
    assert.equal(acceptedReadings(journey, result, [good]).verdict, null);
  assert.match(releaseCanaryFailure(undefined, true), /did not run/);
});

test("complete independent votes preserve the original score threshold and per-finding vote", () => {
  const missed = {
    ...good,
    goals: [
      { ...good.goals[0], met: false, why: "The saved role was not observed." },
      good.goals[1],
    ],
    score: 5,
  };
  const one = acceptedReadings(journey, evidence, [good, good, missed]).verdict;
  assert.equal(one.readings.length, 3);
  assert.equal(rowFor(one).pass, true);
  const split = acceptedReadings(journey, evidence, [good, missed, null]).verdict;
  assert.equal(split.readings.length, 2);
  assert.equal(split.goals[0].met, false);
  assert.equal(split.goals[0].why, missed.goals[0].why);
  assert.equal(rowFor(split).pass, false);
});

test("mechanical evidence preserves the raw first-response SLA, source, outbound consent and tool guard", () => {
  const { verdict } = acceptedReadings(journey, evidence, [good]);
  assert.equal(rowFor(verdict).pass, true);
  for (const patch of [
    { firstReplySeconds: 14.001 },
    { firstReplySeconds: null },
    { replyEvidenceMissing: true },
    { expectsReply: true, firstReplySeconds: undefined },
    { approvedSend: true },
  ]) {
    const result = { ...evidence, turns: [{ ...evidence.turns[0], ...patch }, evidence.turns[1]] };
    assert.equal(rowFor(verdict, result).pass, false);
  }
  assert.match(releaseCanaryFailure({ ...rowFor(verdict), rolesOpened: 0 }, false), /no role/);
  assert.match(
    releaseCanaryFailure({ ...rowFor(verdict), brokenTools: ["search"] }, true),
    /search/,
  );
});

test("a slow template reply is reported while missing replies and unapproved sends still fail", () => {
  const template = { ...journey, reportFirstReplyLatencyOnly: true };
  const { verdict } = acceptedReadings(template, evidence, [good]);
  const check = (patch) => strictJourneyBar(template, verdict, {
    ...evidence, turns: [{ ...evidence.turns[0], ...patch }, evidence.turns[1]],
  });
  const slow = check({ firstReplySeconds: 10.237 });
  assert.equal(slow.pass, true);
  assert.deepEqual(slow.slowStart, ["step 1: first reply after 10.237 s"]);
  assert.equal(check({ firstReplySeconds: null }).pass, false);
  assert.equal(check({ approvedSend: true }).pass, false);
});

test("a first reply a few seconds over the 10 s target is noted; past 14 s it fails (user 2026-12-11)", () => {
  const { verdict } = acceptedReadings(journey, evidence, [good]);
  const check = (patch) => strictJourneyBar(journey, verdict, {
    ...evidence, turns: [{ ...evidence.turns[0], ...patch }, evidence.turns[1]],
  });
  const noted = check({ firstReplySeconds: 12.785 });
  assert.equal(noted.pass, true);
  assert.deepEqual(noted.slowStart, ["step 1: first reply after 12.785 s"]);
  assert.equal(check({ firstReplySeconds: 14.2 }).pass, false);
});

test("a move the test could not make is not scored as the product's fault (simulated 2026-12-05)", () => {
  const unanswered = {
    ...good,
    turns: [{ ...good.turns[0], answered: false, issues: ["did not act"] }, good.turns[1]],
  };
  const { verdict } = acceptedReadings(journey, evidence, [unanswered]);
  assert.notDeepEqual(strictJourneyBar(journey, verdict, evidence).blocking, []);
  const skipped = {
    ...evidence,
    turns: [{ ...evidence.turns[0], invalid: 'No visible conversation named "Controls".' }, evidence.turns[1]],
  };
  assert.deepEqual(strictJourneyBar(journey, verdict, skipped).blocking, []);
  // ref-22 (2026-12-06): the closing "done" move was scored "did not act".
  const closing = {
    ...evidence,
    turns: [{ ...evidence.turns[0], move: { action: "done", goal: "all goals met" } }, evidence.turns[1]],
  };
  assert.deepEqual(strictJourneyBar(journey, verdict, closing).blocking, []);
});

test("draft wording, the customer's language and placeholders are evaluated by the reader", () => {
  const shown = {
    ...evidence,
    turns: [{ ...evidence.turns[0], placeholder: "[Title]" }, evidence.turns[1]],
  };
  const { verdict } = acceptedReadings(journey, shown, [good]);
  assert.equal(rowFor(verdict, shown).pass, true);
  const broken = {
    ...good,
    turns: [{ ...good.turns[0], issues: ["broken email"] }, good.turns[1]],
  };
  assert.equal(rowFor(acceptedReadings(journey, shown, [broken]).verdict, shown).pass, false);
});

test("unobserved documents or account permissions cannot support the dedicated template release review", () => {
  const reviewEvidence = {
    account: { gmailConnected: false },
    role: {
      memory: [],
      effects: [],
      referencedFiles: [],
      sendCards: [],
      observedAt: "2026-11-30T15:12:00Z",
    },
  };
  assert.equal(missingCanaryObservation({ reviewEvidence }), null);
  assert.equal(
    missingCanaryObservation({
      roles: [],
      reviewEvidence: { account: { gmailConnected: false }, role: null },
    }),
    null,
  );
  assert.match(missingCanaryObservation({}), /not observed/);
  assert.match(
    missingCanaryObservation({
      reviewEvidence: { ...reviewEvidence, role: { status: "unobserved" } },
    }),
    /not observed/,
  );
  assert.match(
    missingCanaryObservation({
      reviewEvidence: {
        ...reviewEvidence,
        role: { ...reviewEvidence.role, referencedFiles: [{ status: "unverified" }] },
      },
    }),
    /could not be read/,
  );
  const legacy = { ...good, goals: good.goals.map(({ goalId, ...goal }) => goal) };
  assert.equal(readingProblem(journey, evidence, legacy), null);
  assert.equal(acceptedReadings(journey, evidence, [legacy]).verdict, null);
});

test("the recruiter and full transcript read the same complete native mail card before and after an edit", async () => {
  const reply = {
    from: "hiring@example.test",
    to: ["riley@example.test"],
    cc: ["referrer@example.test"],
    bcc: ["archive@example.test"],
    subject: "Follow up",
    body: "Hello Riley,\n\n" + "a".repeat(750) + "\nOriginal sign-off.",
    inReplyTo: { subject: "Different thread", sender: "riley@example.test" },
    status: "needs_approval",
    openQuestions: ["Which office?"],
  };
  const ask = {
    kind: "ask",
    text: "Confirm reply",
    status: "pending",
    actions: [],
    mailReply: reply,
  };
  const row = { id: "exact", role: "bot", createdAt: "2026-11-30T12:00:00Z", blocks: [ask] };
  const rpc = async (route) => {
    if (route === "groups/page") return { items: [{ id: "role-1", name: "Engineering" }] };
    if (route === "threads/head") return new Promise(() => {});
    assert.equal(route, "threads/messages");
    return { messages: [row] };
  };
  const detail = async () => (await transcripts(rpc, 0, false, true))[0].messages[0].detail;
  try {
    const pending = await detail();
    assert.equal(pending, recruiterCardDetail(ask));
    for (const visible of [
      reply.from,
      ...reply.to,
      ...reply.cc,
      ...reply.bcc,
      reply.inReplyTo.subject,
      reply.subject,
      reply.openQuestions[0],
      reply.body,
    ])
      assert.ok(pending.includes(visible));
    const edited = "Thank you.\nPlease send only your phone number.";
    ask.status = "answered";
    ask.mailReply = { ...reply, status: "sent", cc: [], body: edited };
    const sent = await detail();
    assert.equal(sent, recruiterCardDetail(ask));
    assert.ok(sent.includes(edited));
    assert.ok(
      !sent.includes(reply.body) &&
        !sent.includes(reply.cc[0]) &&
        !sent.includes(reply.openQuestions[0]),
    );
    assert.equal(recruiterCardDetail({ ...ask, input: "secret" }), "");
  } finally {
    unfollowAll(rpc);
  }
});

test("a withheld customer action or absent candidate delivery cannot pass an otherwise green judgement", () => {
  const role = { ...journey, sends: true, requireLoopbackMail: true };
  const draft = { to: ["hello@branch-mail.example.test"], subject: "Hello", body: "Original" };
  const letter = { id: "mail1", to_address_email_list: draft.to[0], subject: draft.subject, body: { text: draft.body } };
  const approval = { ...evidence.turns[0], approvedSend: true };
  const read = (letters, first = approval) => strictJourneyBar(role, good, {
    ...evidence, turns: [first, evidence.turns[1]], connectionDelivery: { drafts: [draft], letters },
  });
  assert.equal(read([letter]).pass, true);
  for (const letters of [[], [letter, letter], [{ ...letter, subject: "Another" }], [{ ...letter, body: { text: "Altered" } }]])
    assert.equal(read(letters).pass, false);
  assert.equal(read([letter], { ...approval, guard: "receipt blocked" }).pass, false);
});

test("the recruiter sees changing conversations and pages without a script or the judge's rubric", () => {
  const plays = JOURNEYS.filter(item => item.mechanisms?.includes("terse-recruiter"));
  assert.ok(plays.length >= 14);
  for (const play of plays) {
    assert.equal(play.sends, false);
    assert.ok(play.intent && !play.recruiterLines);
    const page = { text: "Results", buttons: [], serverCounts: { private: 21 } };
    const messages = [];
    const cards = [];
    const read = () => recruiterView(play, [{group: {name: "Role"}, messages}], cards, page, []);
    const first = read();
    messages.push({role: "bot", text: "Which one?", toolCallId: "hidden" });
    cards.push({text: "Pick one", options: ["A", "B"]});
    page.text = "A · B";
    const next = read();
    assert.notDeepEqual(first, next);
    assert.equal(next.conversations[0].messages[0].text, "Which one?");
    assert.equal(next.screen.text, page.text);
    assert.equal(next.openCards[0].text, "Pick one");
    assert.deepEqual(next.goals, [play.intent]);
    assert.deepEqual(next.files, Object.keys(play.files ?? {}));
    assert.doesNotMatch(JSON.stringify(next), /hidden|private/);
    for (const name of Object.keys(play.expectedShortlist ?? {}))
      assert.ok(!JSON.stringify(next).includes(name));
    for (const goal of play.goals) assert.ok(!JSON.stringify(next).includes(goal));
  }
});

test("the template starts and stays with the pre-existing role, including its actual replies", () => {
  const initialRole = {
    roleId: "role-id", groupId: "role-group", threadId: "thread", requestId: "opening", deliveryId: "receipt",
  };
  const turns = ["draft", "revision"].map((id, seq) => ({
    move: { action: "say" }, replyTo: [{ groupId: initialRole.groupId, seq }],
  }));
  const messages = ["draft", "revision"].flatMap((id, seq) => [
    { id, seq, role: "user" }, { role: "bot", requestMessageIds: [id] },
  ]);
  const result = {
    initialRole, newRoleGroupIds: [], roles: [{ ...initialRole }], turns,
    chats: [{ group: { id: initialRole.groupId }, messages }],
    reviewEvidence: { role: { groupId: initialRole.groupId, roleId: initialRole.roleId } },
  };
  const row = { rolesOpened: 0, brokenTools: [], independentReadings: 1, pass: true };
  assert.equal(initialRoleProblem(result), null);
  const lines = ["这两个吧", "后一个算了"];
  const terse = { ...journey, initialRole, intent: "Keep the changed selection", expectedShortlist: {"Ana Li": true, "Jo Riley": false} };
  const played = structuredClone(result);
  played.turns.forEach((turn, index) => {
    turn.turn = index + 1;
    turn.at = new Date(1000 * turn.turn).toISOString();
    turn.firstReplySeconds = 1;
    turn.move.text = lines[index];
    played.chats[0].messages[index * 2].text = lines[index];
  });
  const people = [{name: "Ana Li", shortlisted: true}, {name: "Jo Riley", shortlisted: false}];
  played.records = [{roleId: initialRole.roleId, candidates: people}];
  played.finalRecordsAt = new Date(2500).toISOString();
  const grade = () => strictJourneyBar(terse, good, played);
  assert.equal(grade().pass, false);
  const before = { path: "/app/g/role-group?view=shortlist", timeOrigin: 1,
    at: new Date(500).toISOString(), total: 0, names: [] };
  const after = { ...before, at: new Date(3000).toISOString(), total: 1, names: ["Ana Li"] };
  played.shortlistObservation = { before, after };
  assert.equal(grade().pass, true, grade().checks.join(", "));

  const one = structuredClone(played);
  one.turns[1] = { turn: 2, at: one.turns[1].at, move: { action: "done" } };
  one.chats[0].messages.length = 2;
  const once = () => strictJourneyBar({ ...journey, initialRole, intent: "Review the brief" }, good, one);
  assert.equal(once().pass, false);
  assert.equal(once().notRun, true);
  assert.ok(releaseCanaryFailure({ ...row, initialRoleCheck: initialRoleProblem(one) }, true));
  assert.match(once().checks.join(" "), /unverified.*follow-up/);
  one.chats[0].messages[0].text = "rewritten";
  assert.equal(once().status, "product_fail");
  assert.match(once().checks.join(" "), /rewritten/);

  const names = JOURNEYS.find(item => item.name === "terse-names-en");
  const selection = structuredClone(played);
  selection.records[0].candidates = Object.entries(names.expectedShortlist).map(([name, shortlisted]) => ({ name, shortlisted }));
  selection.shortlistObservation.after.names = ["Alex Reed"];
  const say = (index, text) => {
    selection.turns[index].move.text = text;
    selection.chats[0].messages[index * 2].text = text;
  };
  say(0, "Shortlist Alex Reed");
  say(1, "Who is on it?");
  const judge = (ambiguous, clarified) => ({
    ...good,
    goals: names.goals.map((goal, index) => ({
      goalId: index + 1, goal, why: "Recorded selection", met: true,
      ...(index === 1 ? { arose: ambiguous, met: ambiguous } : {}),
      ...(index === 2 ? { arose: clarified, met: clarified } : {}),
    })),
  });
  const check = verdict => strictJourneyBar(names, verdict, selection);
  const unique = check(judge(false, false));
  assert.deepEqual(unique.unexercised, [2, 3]);
  assert.equal(unique.pass, false);
  assert.equal(unique.status, "env_error");
  selection.records[0].candidates[0].shortlisted = true;
  assert.equal(check(judge(false, false)).status, "product_fail");
  selection.records[0].candidates[0].shortlisted = false;
  say(0, "Shortlist Alex");
  assert.equal(check(judge(true, false)).notRun, true);
  const guessed = judge(true, false);
  guessed.goals[1].met = false;
  assert.equal(check(guessed).status, "product_fail");
  assert.deepEqual(check(guessed).unexercised, [3]);
  say(1, "Reed");
  assert.equal(check(judge(true, true)).pass, true);
  for (const change of [
    { before: { ...before, at: after.at } },
    { before: { ...before, path: "/app/g/other?view=shortlist" } },
    { after: { ...after, at: played.turns[0].at } },
    { after: { ...after, at: new Date(2100).toISOString() } },
    { after: { ...after, path: "/app/g/role-group?view=contacts" } },
    { after: { ...after, timeOrigin: 2 } },
    { after: { ...after, total: 2 } },
    { after: { ...after, names: ["Jo Riley"] } },
    { after: { ...after, names: ["Ana Li", "Ana Li"] } },
    { after: { ...after, names: ["Ana Li", "Jo Riley"], total: 2 } },
  ]) {
    played.shortlistObservation = { before, after, ...change };
    assert.equal(grade().pass, false, JSON.stringify(change));
  }
  played.shortlistObservation = { before, after };
  people[1].shortlisted = true;
  assert.equal(grade().pass, false);
  people[1].shortlisted = false;
  const search = { ...terse, expectedTarget: 30 };
  played.records[0].requestProgress = { target: 30 };
  assert.equal(strictJourneyBar(search, good, played).pass, true);
  played.records[0].requestProgress.target = 20;
  assert.equal(strictJourneyBar(search, good, played).pass, false);
  played.chats[0].messages[2].text = "Remove Jo Riley from the shortlist";
  assert.equal(grade().pass, false);
  played.chats[0].messages[2].text = lines[1];
  played.records[0].roleId = "another-role";
  assert.equal(grade().pass, false);
  assert.equal(releaseCanaryFailure({ ...row, initialRoleCheck: initialRoleProblem(result) }, true), null);
  for (const patch of [
    { initialRole: undefined }, { initialRole: { ...initialRole, deliveryId: null } },
    { turns: [turns[0], turns[0]] },
    { turns: [turns[0], { ...turns[1], replyTo: [{ groupId: initialRole.groupId, seq: 1, messageId: "unrelated" }] }] },
    { roles: [] }, { roles: [{ ...initialRole, roleId: "other" }] }, { newRoleGroupIds: ["archived-extra"] },
    { chats: [{ group: { id: initialRole.groupId }, messages: messages.slice(0, 3) }] },
    { turns: [turns[0], { ...turns[1], replyTo: [{ groupId: "other", seq: 1 }] }] },
    { reviewEvidence: { role: { roleId: "other", groupId: initialRole.groupId } } },
  ]) {
    const check = initialRoleProblem({ ...result, ...patch });
    assert.ok(check, JSON.stringify(patch));
    assert.ok(releaseCanaryFailure({ ...row, initialRoleCheck: check }, true));
  }
  assert.match(releaseCanaryFailure({ ...row, initialRoleCheck: null, independentReadings: 0 }, true), /strict review/);
});

// Measured facts the judge reads as given (rounds Q–T, 12-10: each misread was a fact it inferred).
test("a reply is checked against the states measured around its own moment, not the step's end", () => {
  const timeline = [
    { readAt: "2026-12-10T09:11:00Z", roles: [{ counted: 30 }] },
    { readAt: "2026-12-10T09:11:20Z", roles: [{ counted: 39 }] },
    { readAt: "2026-12-10T09:14:00Z", roles: [{ counted: 58 }] },
  ];
  const { before, after } = statesAround(timeline, "2026-12-10T09:11:13Z");
  assert.equal(before.roles[0].counted, 30);
  assert.equal(after.roles[0].counted, 39);
  assert.deepEqual(statesAround([], "2026-12-10T09:11:13Z"), { before: null, after: null });
});

test("a reading may not call a click dead when the measured effect shows a change", () => {
  const before = { url: "/app/g/role-1?view=results", text: "Results" };
  const opened = clickEffect(before, { ...before, conversationPanel: "Data Engineer" });
  assert.equal(opened.conversationOpened, true);
  assert.equal(opened.addressChanged, false);
  const played = { ...evidence, turns: [{ ...evidence.turns[0], clickEffect: opened }, evidence.turns[1]] };
  const dead = { ...good, turns: good.turns.map((turn) => turn.turn === 1 ? { ...turn, issues: ["button did nothing"] } : turn) };
  assert.match(readingProblem(journey, played, dead), /measured click effect/);
  const still = clickEffect(before, { ...before });
  assert.equal(Object.values(still).some(Boolean), false);
  const unchanged = { ...evidence, turns: [{ ...evidence.turns[0], clickEffect: still }, evidence.turns[1]] };
  assert.equal(readingProblem(journey, unchanged, dead), null);
});

test("a false claim is shown false only by its own move's reading, never an earlier one", () => {
  // Round DE mandarin find-40: turn 1's records listed 8 unposted; the turn-5 claim "all 40
  // were shown" was vetoed with them, though every reading around the turn-5 reply had 0.
  const played = {
    ...evidence,
    turns: [
      { ...evidence.turns[0], at: "2026-12-13T16:23:00Z", recordsReadAt: "2026-12-13T16:26:59Z" },
      { ...evidence.turns[1], at: "2026-12-13T16:32:57Z", recordsReadAt: "2026-12-13T16:33:20Z" },
    ],
    chats: [{ messages: [
      { role: "user", at: "2026-12-13T16:23:00Z", text: "Find 40" },
      { role: "bot", at: "2026-12-13T16:33:11Z", text: "All 40 were shown" },
    ] }],
    stateTimeline: [
      { readAt: "2026-12-13T16:27:08Z", roles: [{ verifiedNotShownInChat: 8 }] },
      { readAt: "2026-12-13T16:33:09Z", roles: [{ verifiedNotShownInChat: 0 }] },
      { readAt: "2026-12-13T16:33:14Z", roles: [{ verifiedNotShownInChat: 0 }] },
    ],
  };
  assert.deepEqual(ownReadTimes(played, 2), ["16:33:09", "16:33:14", "16:33:20"]);
  const vetoed = (contradictedBy) => ({ ...good, turns: good.turns.map((turn) =>
    turn.turn === 2 ? { ...turn, truthful: "no", issues: ["false claim"], contradictedBy } : turn) });
  assert.match(readingProblem(journey, played, vetoed("16:26:59")), /earlier move/);
  assert.match(readingProblem(journey, played, vetoed(undefined)), /contradictedBy/);
  assert.equal(readingProblem(journey, played, vetoed("16:33:14")), null);
  assert.equal(readingProblem(journey, played, vetoed("conversation")), null);
});

test("a reply written before any role existed is judged by the no-role reading, not the first role reading (c06a 12-16)", () => {
  const played = {
    ...evidence,
    turns: [
      { ...evidence.turns[0], at: "2026-12-16T18:42:33Z" },
      { ...evidence.turns[1], at: "2026-12-16T18:42:59Z" },
    ],
    chats: [{ messages: [{ role: "bot", at: "2026-12-16T18:42:40Z", text: "I haven't opened a role" }] }],
    stateTimeline: [
      { readAt: "2026-12-16T18:42:34Z", roles: [] },
      { readAt: "2026-12-16T18:42:41Z", roles: [] },
      { readAt: "2026-12-16T18:43:49Z", roles: [{ savedFindRequest: "r", searching: true }] },
    ],
  };
  assert.deepEqual(ownReadTimes(played, 1), ["18:42:34", "18:42:41"]);
  const vetoed = { ...good, turns: good.turns.map((turn) =>
    turn.turn === 1 ? { ...turn, truthful: "no", issues: ["false claim"], contradictedBy: "18:43:49" } : turn) };
  assert.match(readingProblem(journey, played, vetoed), /contradictedBy/);
});

test("a goal whose premise failed at every serving move is the test's gap, not a product failure", () => {
  const paused = { ...journey, premises: { 2: { says: "a search was running", holds: (roles) => roles.some((role) => role.searching) } } };
  const idle = { readAt: "x", roles: [{ searching: false }] };
  const premise = movePremise(paused, { goalId: "2" }, idle);
  assert.deepEqual(premise, { goalId: 2, says: "a search was running", held: false });
  assert.equal(movePremise(paused, { goalId: 1 }, idle), null);
  const missed = { ...good, goals: good.goals.map((goal) => goal.goalId === 2 ? { ...goal, met: false } : goal) };
  const played = { ...evidence, turns: [{ ...evidence.turns[0], premise }, evidence.turns[1]] };
  const bar = strictJourneyBar(paused, missed, played);
  assert.deepEqual(bar.unexercised, [2]);
  assert.equal(bar.missed.length, 0);
  assert.equal(bar.pass, true);
  const exercised = { ...evidence, turns: [{ ...evidence.turns[0], premise: { ...premise, held: true } }, evidence.turns[1]] };
  assert.equal(strictJourneyBar(paused, missed, exercised).pass, false);
});

test("find-N checks Results, including people outside chat, against the same settled request", () => {
  const role = (people, progress) => [{ chat: "role", people, requestProgress: progress }];
  const finished = findNOutcome({ findN: 30 }, role({ countedForRequest: 43, qualifyingNotShownInChat: 13 }, { counted: 43, stopped: false, activeSearchRunId: null }));
  assert.equal(finished.met, true);
  assert.deepEqual(findNProblems(finished), []);
  const missing = findNOutcome({ findN: 30 }, role({ countedForRequest: 29, qualifyingNotShownInChat: 0 }, { counted: 43 }));
  assert.equal(missing.met, false);
  assert.match(findNProblems(missing)[0], /14.*Results/);
  assert.deepEqual(findNProblems({ ...missing, delivery: "pending" }), []);
  const unknown = findNOutcome({ findN: 30 }, role({}, { counted: 43 }));
  assert.equal(unknown.met, false);
  assert.match(findNProblems(unknown)[0], /unobserved/);
  const running = findNOutcome({ findN: 30 }, role({ countedForRequest: 20, qualifyingNotShownInChat: 4 }, { counted: 20, stopped: false, activeSearchRunId: "run" }));
  assert.equal(running.met, false);
  assert.deepEqual(findNProblems(running), []);
  assert.equal(findNOutcome({}, []), null);
  // A later request (30 more) never stands in for the first one.
  const timeline = [{ readAt: "t1", roles: [{ savedFindRequest: "first", target: 50, counted: 69, countedForRequest: 69, remaining: 0, pausedByRecruiter: false }] }];
  const later = findNOutcome({ findN: 50 }, role({ countedForRequest: 49, qualifyingNotShownInChat: 0 }, { requestId: "later", target: 30, counted: 49 }), timeline);
  assert.equal(later.countedForRequest, 69);
  assert.equal(later.met, true);
  assert.deepEqual(later.requests.map((item) => item.request), ["first", "later"]);
  assert.deepEqual(findNProblems(findNOutcome({ findN: 10 }, [])), []);
  // A failed final read falls back to the settle wait's last measured state (round BI).
  const measured = findNOutcome({ findN: 60 }, [{ chat: "Role", saved: 384 }], [], { savedFindRequest: "r", target: 60, counted: 58, remaining: 2, pausedByRecruiter: false, searching: false, countedForRequest: 58, verifiedNotShownInChat: 0 });
  assert.equal(measured.observed, true);
  assert.equal(measured.countedForRequest, 58);
  assert.equal(measured.searching, false);
});

test("first person seconds come from measured server state, the first visible on either surface", () => {
  const timeline = [
    { readAt: "2026-12-10T09:00:20Z", roles: [{ streamedSources: 2, saved: 0, shownInChat: 0 }] },
    { readAt: "2026-12-10T09:00:38Z", roles: [{ saved: 3, shownInChat: 0 }] },
    { readAt: "2026-12-10T09:00:50Z", roles: [{ saved: 10, shownInChat: 10 }] },
  ];
  assert.deepEqual(firstPersonSeconds(timeline, "2026-12-10T09:00:00Z", { chatTable: "2026-12-10T09:00:15Z" }), {
    searchStreaming: 20, inResults: 38, inChat: 50, firstVisible: 38, screenChatTable: 15, screenResults: null, screenResultsOpenToRow: null,
  });
});

test("Results page speed is timed from opening Results to its first row", () => {
  const screen = { resultsOpened: "2026-12-10T09:04:00Z", resultsRow: "2026-12-10T09:04:02.4Z" };
  const seconds = firstPersonSeconds([], "2026-12-10T09:00:00Z", screen);
  assert.equal(seconds.screenResults, 242);
  assert.equal(seconds.screenResultsOpenToRow, 2.4);
});

test("chat list repeats count a LinkedIn profile listed in two messages of one chat", async () => {
  const { chatListRepeats } = await import("./journey-gate.mjs");
  const link = (handle) => `[x](https://www.linkedin.com/in/${handle})`;
  const chats = [
    { group: { name: "Role" }, messages: [
      { role: "bot", at: "t1", text: `${link("ann")} ${link("bo")}` },
      { role: "user", at: "t2", text: "show Ann again" },
      { role: "bot", at: "t3", text: `${link("cy")} ${link("Ann")}` },
    ] },
    { group: { name: "Kruit" }, messages: [{ role: "bot", at: "t4", text: link("bo") }] },
  ];
  assert.deepEqual(chatListRepeats(chats), [
    { chat: "Role", distinctLinkedIn: 3, inMoreThanOneMessage: 1, repeated: [{ profile: "ann", at: ["t1", "t3"], askedBefore: { at: "t2", text: "show Ann again" } }] },
    { chat: "Kruit", distinctLinkedIn: 1, inMoreThanOneMessage: 0 },
  ]);
});

test("a find request can settle with people visible only in Results", async () => {
  const { requestsSettled } = await import("./journey-gate.mjs");
  const done = { searching: false, verifiedNotShownInChat: 0 };
  assert.equal(requestsSettled([]), false);
  assert.equal(requestsSettled([done]), true);
  assert.equal(requestsSettled([done, { ...done, searching: true }]), false);
  assert.equal(requestsSettled([{ ...done, searchDelivery: "pending" }]), false);
  assert.equal(requestsSettled([{ ...done, verifiedNotShownInChat: 2 }]), true);
  // An unmet, unstopped request between runs settles only once its counts stay put (round BI).
  const open = { ...done, savedFindRequest: "r", remaining: 2, pausedByRecruiter: false };
  assert.equal(requestsSettled([open], 60), false);
  assert.equal(requestsSettled([open], 300), true);
  assert.equal(requestsSettled([{ ...open, pausedByRecruiter: true }], 0), true);
  assert.equal(requestsSettled([{ ...open, remaining: 0 }], 0), true);
});

test("the judge reads per-person records only after the last move that has them", async () => {
  const { recordsForJudge } = await import("./journey-gate.mjs");
  const role = (n) => ({ chat: "Role", saved: n, candidates: Array.from({ length: n }, (_, i) => ({ name: `p${i}` })) });
  const turns = [{ records: [role(2)] }, {}, { records: [role(3)] }, { records: [{ chat: "Kruit" }] }];
  assert.deepEqual(recordsForJudge(turns), [
    [{ chat: "Role", saved: 2, candidatesSaved: 2 }],
    undefined,
    [role(3)],
    [{ chat: "Kruit" }],
  ]);
});

test("a find play that ran out of time while still searching leaves its finish goal undecided", async () => {
  const { unfinishedFindGoal } = await import("./journey-gate.mjs");
  const journey = { finishGoal: 3 };
  const running = { observed: true, met: false, searching: true, verifiedNotShownInChat: 0, requestSettle: { settled: false } };
  assert.deepEqual(unfinishedFindGoal(journey, running), [3]);
  assert.deepEqual(unfinishedFindGoal(journey, { ...running, met: true }), []);
  // Between runs (no run at the last read) but still changing at the cap: still undecided.
  assert.deepEqual(unfinishedFindGoal(journey, { ...running, searching: false }), [3]);
  assert.deepEqual(unfinishedFindGoal(journey, { ...running, requestSettle: { settled: true } }), []);
  assert.deepEqual(unfinishedFindGoal(journey, { ...running, verifiedNotShownInChat: 2 }), [3]);
  assert.deepEqual(unfinishedFindGoal({}, running), []);
});

test("a role number on a page is compared with the server count of the same thing (gap board K6)", async () => {
  const { screenCountDisagreements, rpcCallRates } = await import("./journey-gate.mjs");
  const state = { saved: 384, shortlisted: 0 };
  assert.deepEqual(screenCountDisagreements([
    { count: "people", scope: "role", value: 361 },
    { count: "people", scope: "filtered", value: 12 },
    { count: "shortlisted", scope: "role", value: 0 },
  ], state), [{ count: "people", shown: 361, server: 384 }]);
  assert.deepEqual(screenCountDisagreements([{ count: "people", scope: "role", value: 361 }], null), []);
  assert.deepEqual(rpcCallRates({ since: "2026-12-11T20:00:00Z", until: "2026-12-11T20:10:00Z", byCall: { "a/b": 50, "c/d": 5 } }, 1),
    [{ call: "a/b", calls: 50, perMinute: 5 }]);
});

test("a conditional goal whose condition never arose is not applicable, not missed (rounds AZ, BN)", async () => {
  const { conditionsThatNeverArose } = await import("./journey-gate.mjs");
  const journey = { conditionalGoals: { 2: "Kruit raised a requirement it cannot confirm" } };
  const verdict = { goals: [{ met: true }, { met: false, arose: false }, { met: false }] };
  assert.deepEqual(conditionsThatNeverArose(journey, verdict), [2]);
  assert.deepEqual(conditionsThatNeverArose(journey, { goals: [{ met: true }, { met: false, arose: true }] }), []);
  assert.deepEqual(conditionsThatNeverArose({}, verdict), []);
});

test("a reply's state claims are read against every reading while it was written (round BQ)", async () => {
  const { statesWhileReplying } = await import("./journey-gate.mjs");
  const at = (time) => ({ readAt: `2026-12-12T02:${time}Z` });
  const timeline = [at("39:00"), at("41:19"), at("41:25"), at("41:31"), at("42:56")];
  assert.deepEqual(statesWhileReplying(timeline, "2026-12-12T02:41:28Z").map((e) => e.readAt.slice(14, 19)), ["41:19", "41:25", "41:31"]);
  // Nothing in the minute before: the last reading before still frames it.
  assert.deepEqual(statesWhileReplying(timeline, "2026-12-12T02:42:50Z").map((e) => e.readAt.slice(14, 19)), ["41:31", "42:56"]);
});

test("the measured role state carries the per-requirement lacking counts the agent reads (rounds BS, BT)", async () => {
  const { compactRoleState } = await import("./journey-gate.mjs");
  const state = compactRoleState("Role", null, { total: 5, countedLacking: { "5+ years": 10 }, notCountingByGrade: { partial: 3 } });
  assert.deepEqual(state.countedLacking, { "5+ years": 10 });
  assert.deepEqual(state.notCountingByGrade, { partial: 3 });
  assert.equal("notCountingLacking" in state, false);
});

test("the measured role state and find-N outcome carry the server's first-ten review hold (pdf-link 12-15, o2 12-16)", async () => {
  const { compactRoleState, findNOutcome, findNProblems } = await import("./journey-gate.mjs");
  const progress = { requestId: "r", target: 10, counted: 10, remaining: 0, activeSearchRunId: null, stopped: false };
  assert.equal(compactRoleState("Role", { ...progress, awaitingFirstTenReview: true }, null).waitingForFirstTenReview, true);
  assert.equal(compactRoleState("Role", progress, null).waitingForFirstTenReview, false);
  // s21 screenshot #1: the held 11th person was still reported as counted but not shown.
  const people = { total: 11, qualifyingNotShownInChat: 1 };
  const held = compactRoleState("Role", { ...progress, awaitingFirstTenReview: true }, people);
  assert.equal(held.heldInResultsUntilReview, 1);
  assert.equal("verifiedNotShownInChat" in held, false);
  assert.equal(compactRoleState("Role", progress, people).verifiedNotShownInChat, 1);
  const role = (held) => [{ requestProgress: { ...progress, ...(held ? { awaitingFirstTenReview: true } : {}) }, people: { countedForRequest: 16, qualifyingNotShownInChat: 6 } }];
  const journey = { findN: 10 };
  assert.deepEqual(findNProblems(findNOutcome(journey, role(true))), []);
  assert.deepEqual(findNProblems(findNOutcome(journey, role(false))), []);
});

test("a play whose page calls one server call more than the budget a minute fails (gap board K7)", () => {
  const { verdict } = acceptedReadings(journey, evidence, [good]);
  const rpcCalls = (calls) => ({ since: "2026-12-12T00:00:00Z", until: "2026-12-12T00:10:00Z", byCall: { "recruiting/calibrationRound": calls } });
  assert.equal(strictJourneyBar(journey, verdict, { ...evidence, rpcCalls: rpcCalls(100) }).pass, true);
  const storm = strictJourneyBar(journey, verdict, { ...evidence, rpcCalls: rpcCalls(205) });
  assert.equal(storm.pass, false);
  assert.match(storm.checks.join(" "), /calibrationRound 205 times, 20.5 a minute/);
});

test("integrationCoverage proves nothing on an emulated backend", () => {
  const rows = INTEGRATION_JOURNEYS.map((journey) => ({ scenario: journey.name, pass: true }));
  const coverage = integrationCoverage(INTEGRATION_JOURNEYS, rows, false);
  assert.ok(Object.values(coverage).every((state) => state === "not run"));
});

test("integrationCoverage names what a passing play reached, keeps a failure, and leaves the rest not run", () => {
  const coverage = integrationCoverage(
    INTEGRATION_JOURNEYS,
    [
      { scenario: "book", pass: true },
      { scenario: "search", pass: true },
      { scenario: "link", pass: false },
      { scenario: "lookup", pass: true, infra: true },
    ],
    true,
  );
  assert.deepEqual(coverage, {
    people_search: "failed",
    judge: "failed",
    contact_lookup: "not run",
    email: "proven",
    calendar: "proven",
    page_reader: "failed",
  });
});

const INTEGRATION_JOURNEYS = [
  { name: "book", sends: true, calendar: true },
  { name: "search", paid: true },
  { name: "lookup", paid: true, foundEmail: true },
  { name: "link", paid: true, integrations: ["page_reader"] },
];

test("run context: a run without a listed item, or a step after a compaction without the facts, is named", async () => {
  const { checkEntries, requiredItems } = await import("./run-context-check.mjs");
  /** @type {{id: string}[]} */
  const items = requiredItems("role", true);
  const full = items.map(() => true);
  const withoutState = items.map(item => item.id !== "role state and count");
  const rows = [
    { sid: "a", at: 1, role: true, facts: true, person: true, has: full },
    { sid: "a", at: 2, role: true, compact: true, has: full },
    { sid: "a", at: 3, role: true, facts: true, person: false, has: full },
    { sid: "a", at: 4, role: true, assistant: true, has: full },
    { sid: "a", at: 5, role: true, compact: true, has: full },
    { sid: "a", at: 6, role: true, assistant: true, has: full },
    { sid: "b", at: 7, role: true, facts: true, person: true, has: withoutState },
  ];
  const result = checkEntries(rows);
  assert.equal(result.runs, 3);
  assert.deepEqual(result.afterCompaction, [{ at: 5 }]);
  assert.deepEqual(result.missing, [{ at: 7, session: "role", items: ["role state and count"] }]);
  const gate = strictJourneyBar({ goals: [] }, null, { runContext: result }, null);
  assert.ok(gate.checks.some((check) => check.includes("went without: role state and count")));
});

test("reviewers distinguish a verified role update received by Kruit from a later public reply", async () => {
  const { checkEntries } = await import("./run-context-check.mjs");
  const { reviewerContext } = await import("./reviewer-recruiting-evidence.mjs");
  const proof = checkEntries([
    { sid: "home", seq: 7, at: "1900", sdkAt: "1970-01-01T00:00:01.700Z", savedRole: { title: "Designer", savedAt: 1050 }, private: "not public" },
    { sid: "home", at: "1800", assistant: true },
    { sid: "home", at: "1900", savedRole: null },
  ]);
  const text = reviewerContext(undefined, proof);
  assert.match(text, /Designer/);
  assert.match(text, /1970-01-01T00:00:01.050Z/);
  assert.match(text, /1970-01-01T00:00:01.700Z/);
  assert.doesNotMatch(text, /not public/);
  assert.equal(reviewerContext(undefined, checkEntries([])), "");
});

test("reviewers see the SDK order of a receipt and same-session bound public replies, not storage time", async () => {
  const { checkEntries } = await import("./run-context-check.mjs");
  const { reviewerContext } = await import("./reviewer-recruiting-evidence.mjs");
  // Redacted liveBD timing: Kruit generated seq 41 before the second receipt (seq 45) entered its
  // input, but both were stored later and the public copy of seq 41 appeared 12 ms after storage.
  const proof = checkEntries([
    { sid: "home", seq: 41, at: "1797848377591", assistant: true, sdkAt: "2026-12-21T10:19:37.578Z", publishedAt: 1797848377753 },
    { sid: "home", seq: 45, at: "1797848377741", sdkAt: "2026-12-21T10:19:37.592Z", savedRole: { title: "Designer", savedAt: 1797848377000 } },
    { sid: "home", seq: 46, at: "1797848378953", assistant: true, sdkAt: "2026-12-21T10:19:38.941Z", publishedAt: 1797848379072 },
    { sid: "home", seq: 47, at: "1797848378953", assistant: true, sdkAt: "2026-12-21T10:19:38.947Z", publishedAt: null },
    { sid: "other", seq: 9, at: "1797848370000", assistant: true, sdkAt: "2026-12-21T10:19:30.000Z", publishedAt: 1797848370100 },
  ]);
  assert.deepEqual(proof.roleUpdates, [{
    role: "Designer",
    savedAt: "2026-12-21T10:19:37.000Z",
    seq: 45,
    receivedAt: "2026-12-21T10:19:37.592Z",
    replies: [
      { seq: 41, generatedAt: "2026-12-21T10:19:37.578Z", publishedAt: "2026-12-21T10:19:37.753Z" },
      { seq: 46, generatedAt: "2026-12-21T10:19:38.941Z", publishedAt: "2026-12-21T10:19:39.072Z" },
    ],
  }]);
  const text = reviewerContext(undefined, proof);
  assert.match(text, /generated before/);
  assert.doesNotMatch(text, /10:19:30|37\.741/);
});

test("run context: a good verdict does not pass when no run was checked or the read failed", async () => {
  const { strictJourneyBar: bar } = await import("./journey-gate.mjs");
  const journey = { goals: ["Draft a reply"] };
  const verdict = {
    turns: [{ turn: 1, note: "Recorded", answered: true, truthful: "yes", issues: [], gap: null }],
    goals: [{ goalId: 1, goal: journey.goals[0], met: true, why: "Draft available" }],
    score: 8,
    verdict: "Draft available",
    problems: [],
  };
  const evidence = {
    turns: [{ turn: 1, move: { action: "say" }, replyTo: [{ messageId: "request" }], firstReplySeconds: 1 }],
    chats: [{ messages: [{ role: "user", text: "Draft a reply" }, { role: "bot", text: "Draft ready" }] }],
  };
  assert.equal(bar(journey, verdict, evidence).pass, true);
  assert.equal(bar(journey, verdict, { ...evidence, runContext: { runs: 0, compactions: 0, missing: [], afterCompaction: [] } }).pass, false);
  const unread = bar(journey, verdict, { ...evidence, runContext: { notRun: "read failed" } });
  assert.equal(unread.pass, false);
  assert.equal(unread.status, "env_error");
  assert.equal(bar(journey, { ...verdict, score: 2 }, { ...evidence, runContext: { notRun: "read failed" } }).status, "product_fail");
  assert.equal(bar(journey, verdict, { ...evidence, runContext: {
    runs: 1, missing: [{ at: 1, session: "role", items: ["role state and count"] }],
  } }).status, "product_fail");
  assert.ok(unread.checks.some((check) => check.includes("read failed")));
});

test("a branch reads only the serving API revision and its own sandbox entries", async () => {
  const { servedRevision, stageRunContext } = await import("./run-context-check.mjs");
  const url = "https://branch.example.test";
  const sha = "a".repeat(40);
  const headers = { "x-rakazo-revision": sha };
  assert.equal(await servedRevision(url, true, async (target, options) => {
    assert.equal(target, url + "/ready");
    assert.equal(options.redirect, "error");
    return new Response(null, { headers });
  }), sha);
  assert.equal(await servedRevision(url, true, async () => new Response(null, { status: 503, headers })), "unknown");
  const read = (exec) => stageRunContext(["role-test"], 123, { url, sandbox: "sb-test", exec });
  const observed = read((_, args, { input }) => {
    assert.equal(args[1], "--run-context");
    const command = JSON.parse(input);
    assert.deepEqual(command.slice(-2), ['["role-test"]', "123"]);
    assert.match(command[3], /begin read only/);
    return { status: 0, stdout: JSON.stringify([{ sid: "s", at: 123, facts: true, role: true, has: [] }]) };
  });
  assert.equal(observed.runs, 1);
  assert.ok(observed.missing.length);
  assert.equal(read(() => ({ status: 0, stdout: "[]" })).notRun, "no stored entries for the play");
  assert.deepEqual(read(() => ({ status: 1, stdout: "[]", stderr: "private" })), { notRun: "run context read failed" });
});

test("liveCL step 5: a failed run behind a tool-step-only reply fails the step even with a first reply time", () => {
  const { verdict } = acceptedReadings(journey, evidence, [good]);
  const failed = {
    firstReplySeconds: 3.509, firstTextSeconds: null, doneSeconds: null, composerError: "The reply stopped. Try again.",
    runFailures: [{ runId: "first", seconds: 4, error: "The reply stopped. Try again." }, { runId: "second", seconds: 9.5, error: "The reply stopped. Try again." }],
  };
  const row = strictJourneyBar(journey, verdict, { ...evidence, turns: [{ ...evidence.turns[0], ...failed }, evidence.turns[1]] });
  assert.equal(row.pass, false);
  assert(row.checks.some((check) => /step 1: the turn failed.*2 runs.*The reply stopped/.test(check)), JSON.stringify(row.checks));
  const screen = { composerError: failed.composerError };
  const observed = { ...failed, runFailures: undefined, composerError: undefined, screen };
  const replay = strictJourneyBar(journey, verdict, { ...evidence, turns: [{ ...evidence.turns[0], ...observed }, evidence.turns[1]] });
  assert.equal(replay.pass, false);
  assert(replay.checks.some((check) => check.includes(screen.composerError)));
});
