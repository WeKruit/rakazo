// Which journeys may block a release, and which plays count as not run.
// A journey graduates from capability to regression once it has passed in two separate runs
// (Anthropic, "Demystifying evals for AI agents": capability evals that saturate graduate into the
// regression suite that gates; development standard rule 4: "blocks releases only after passing
// twice"). Only a failure of the test environment is "not run" (standard rule 6); a product that
// answers with a server error has failed.
import fs from "node:fs";
import path from "node:path";
import { recruitingLinkedinPersonKey } from "../../packages/core/src/recruiting-playbook.ts";
import { mailReplyChainProblems } from "./candidate-actors.mjs";
import { FIRST_REPLY_LIMIT_MS, FIRST_REPLY_MS } from "./real-user-checks.mjs";
import { profilesIn, requestOutcomes } from "./request-completion.mjs";

/** Plays a run records, one JSON row per line: `results.jsonl` in a run's folder, or a --bench file. */
const RUN_FILE = /(^results\.jsonl$|-simulated\.jsonl$)/;

/** Every run file under `dir`, up to three folders deep (eval/gate-<sha>/simulated/results.jsonl). */
export function historyFiles(dir, depth = 3) {
  if (!dir || !fs.existsSync(dir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && RUN_FILE.test(entry.name)) files.push(full);
    else if (entry.isDirectory() && depth > 0) files.push(...historyFiles(full, depth - 1));
  }
  return files;
}

/** Each run's rows, one array per file; unreadable lines are skipped. */
export function readHistory(dir) {
  return historyFiles(dir).sort((a, b) => Number(!a.endsWith("/results.jsonl")) - Number(!b.endsWith("/results.jsonl"))).map((file) =>
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      }),
  );
}

export const P1_JOURNEYS = new Set(["test-email-then-change-follow-ups", "real-mailbox-candidate-reply", "find-email-lookup"]);
const P1_PASS_SCORE = 9;

/** Only current direct records support the stricter P1 acceptance bar. */
export function p1EvidenceProblems(journey, result) {
  if (journey.realCandidateMailbox || journey.name === "real-mailbox-candidate-reply")
    return mailReplyChainProblems(result);
  if (journey.name === "test-email-then-change-follow-ups") {
    if (!result?.testDeliveryEnvironment || result.testDeliveryEnvironment !== result.evidenceContext?.environment)
      return ["Test-email receipt provenance is missing or does not match the observed environment; emulator mail is not Stage delivery."];
    const turns = (result?.turns ?? []).filter(turn => turn.approvedSend === true && !turn.invalid);
    if (turns.length < 2 || !Array.isArray(result?.testDeliveries))
      return ["Both approved test-email versions require actual recipient-inbox originals."];
    if (typeof result.evidenceContext?.actorId !== "string" || !result.evidenceContext.actorId)
      return ["The test-email approver's authenticated identity is unobserved."];
    const used = new Set(), cards = new Set(), effects = new Set();
    for (const [index, turn] of turns.entries()) {
      const reviewed = (turn.visibleCards ?? []).filter(card => card.messageId === turn.cardMessageId && card.toolCallId === turn.cardToolCallId);
      const card = reviewed.length === 1 ? reviewed[0] : undefined;
      if (![card?.groupId, card?.runId, card?.messageId, card?.toolCallId, card?.approvalEffectId, card?.approvalEvidenceHash].every(value => typeof value === "string" && value) || cards.has(card.messageId) || effects.has(card.approvalEffectId) || !card.reviewedEmails?.length)
        return ["Each test send needs its own exact reviewed card and approval revision."];
      cards.add(card.messageId); effects.add(card.approvalEffectId);
      const events = (result.approvalEvents ?? []).filter(event => typeof event.id === "string" && event.id && event.type === "effect.approval.answered" && event.groupId === card.groupId && event.runId === card.runId &&
        event.payload?.effectId === card.approvalEffectId && event.payload.messageId === card.messageId && event.payload.answer === "allow" &&
        event.payload.requestHash === card.approvalEvidenceHash && event.payload.answeredByUserId === result.evidenceContext?.actorId &&
        Date.parse(event.createdAt) >= Date.parse(turn.at));
      if (events.length !== 1) return ["A test email has no matching persisted current approval."];
      for (const draft of card.reviewedEmails) {
        if (!draft.from || !Array.isArray(draft.to) || !draft.to.length || typeof draft.body !== "string" || typeof draft.subject !== "string")
          return ["A test email's exact addressed content was not observed."];
        for (const to of draft.to) {
          const received = result.testDeliveries.filter(letter => letter.messageId && !used.has(letter.messageId) &&
            letter.to === to && letter.from === draft.from && letter.subject === draft.subject && letter.body === draft.body &&
            Date.parse(letter.receivedAt) >= Date.parse(events[0].createdAt) &&
            (!turns[index + 1] || Date.parse(letter.receivedAt) < Date.parse(turns[index + 1].at)));
          if (received.length !== 1) return ["A test email was not uniquely received after its own approval; acceptance is not delivery."];
          used.add(received[0].messageId);
        }
      }
    }
  }
  if (journey.name === "find-email-lookup") {
    if (!result?.reviewEvidence?.environment || result.reviewEvidence.environment !== result.evidenceContext?.environment)
      return ["The scoring observation's provenance is missing or belongs to a different environment."];
    const roles = result?.reviewEvidence?.roles ?? (result?.reviewEvidence?.role ? [result.reviewEvidence.role] : []);
    const proved = roles.some(role => typeof role.groupId === "string" && role.groupId && (result.records ?? []).some(record => record.groupId === role.groupId &&
      (record.candidates ?? []).some(person => {
        const contact = person.contactLookup;
        const looked = contact === "none_found" || (contact && typeof contact === "object" && contact.address);
        if (typeof person.candidateKey !== "string" || !person.candidateKey || !looked || !person.exa?.sourceEffectId || !person.exa.grade || person.exa.state !== "current") return false;
        return (role.search?.assessments ?? []).some(assessment => assessment.candidateKey === person.candidateKey &&
          assessment.requirementsRevision === role.search.role?.revision &&
          assessment.exaEvidence?.sourceEffectId === person.exa.sourceEffectId && assessment.exaEvidence.hardCriteria?.length &&
          assessment.exaEvidence.hardCriteria.every(finding => typeof finding.status === "string" && typeof finding.evidence === "string") &&
          (assessment.exaEvidence.hardCriteria.every(finding => ["strong", "partial", "silent", "opposite"].includes(finding.judgeLevel)) ||
            (role.search.receipts ?? []).some(receipt => receipt.id === person.exa.sourceEffectId && receipt.status === "completed" &&
              receipt.providerStatus === "completed" && receipt.output?.structured?.people?.some(original =>
                typeof original.linkedin_url === "string" && recruitingLinkedinPersonKey(original.linkedin_url) === person.candidateKey &&
                original.match_tier === person.exa.grade && Number.isFinite(original.match_score)))));
      })));
    if (!proved) return ["The lookup lacks its role-local stored result and source-linked actual per-person scoring evidence."];
  }
  return [];
}

/** Fixture passes verify our branching, never real-provider proof or history graduation. */
export function p1HistoryProof(journey, result) {
  const environment = journey.name === "test-email-then-change-follow-ups" ? result?.testDeliveryEnvironment
    : journey.name === "find-email-lookup" ? result?.reviewEvidence?.environment : result?.mailEvidence?.environment;
  const sha = result?.evidenceContext?.sha ?? null;
  return { environment: environment ?? "unobserved", sha,
    verified: environment === "stage" && result?.evidenceContext?.environment === "stage" &&
      !!sha && sha === result.testedSha && p1EvidenceProblems(journey, result).length === 0 };
}

/**
 * Journeys that passed in at least two runs. A journey passed a run when at least one of its plays
 * ran there and every play that ran passed.
 */
export function graduated(runs) {
  const executions = new Map();
  const seenLegacyPlays = new Set();
  for (const file of runs) {
    // A daily bench can contain several invocations, and also copies of results.jsonl.
    const legacyExecution = Symbol();
    for (const row of file) {
      if (!row.historyRunId) {
        const identity = JSON.stringify([row.sha, row.scenario, row.sample, row.at]);
        if (!row.at || seenLegacyPlays.has(identity)) continue;
        seenLegacyPlays.add(identity);
      }
      const id = row.historyRunId ?? legacyExecution;
      if (!executions.has(id)) executions.set(id, []);
      executions.get(id).push(row);
    }
  }
  const passes = new Map();
  for (const rows of executions.values()) {
    const byJourney = Map.groupBy(
      rows.filter((row) => row.scenario && !row.infra),
      (row) => row.scenario,
    );
    for (const [name, plays] of byJourney)
      if (plays.every((row) => row.pass && (!P1_JOURNEYS.has(name) || (row.score >= P1_PASS_SCORE / 10 &&
        row.p1Proof?.verified === true && row.p1Proof.environment === "stage" &&
        typeof row.sha === "string" && row.sha && row.p1Proof.sha === row.sha))))
        passes.set(name, (passes.get(name) ?? 0) + 1);
  }
  return new Set([...passes].filter(([, count]) => count >= 2).map(([name]) => name));
}

/**
 * Who failed a request the simulated recruiter's browser made: "environment" for no answer, a rate
 * limit or an edge/proxy error (no JSON body from the app); "product" when the app itself answered
 * with a server error; undefined when the request did not fail on the server side.
 */
export function serverFailure(status, contentType) {
  if (status === undefined) return "environment";
  if (status === 429 || status === 502 || status === 503 || status === 504) return "environment";
  if (status >= 500) return /\bjson\b/i.test(contentType ?? "") ? "product" : "environment";
  return undefined;
}

/** A play with no verdict is not run only when the environment broke it; anything else failed. */
export function playNotRun(verdict, error, isEnvironmentError) {
  if (verdict) return false;
  return !error || isEnvironmentError(error);
}

/**
 * The tools that failed in a play and never worked there, from the structured outcome of the steps
 * its chats show (a step's status, never words). One tool broken like that in two journeys is a
 * shared cause, not two product failures (gate 5e7c736: one missing database identity failed 53 of
 * 61 hand-offs, and the gate played on for an hour).
 */
export function brokenTools(chats) {
  const outcome = new Map();
  for (const step of chats.flatMap((chat) => chat.messages ?? []).flatMap((m) => m.steps ?? [])) {
    const seen = outcome.get(step.label) ?? { failed: 0, worked: 0 };
    if (step.failed === true) seen.failed += 1;
    else if (step.failed === false) seen.worked += 1;
    outcome.set(step.label, seen);
  }
  return new Set([...outcome].filter(([, seen]) => seen.failed && !seen.worked).map(([l]) => l));
}

/** Each tool broken in at least `min` journeys, with those journeys (`byJourney`: name → tools). */
export function sharedBrokenTools(byJourney, min = 2) {
  const journeys = new Map();
  for (const [name, tools] of byJourney)
    for (const tool of tools) journeys.set(tool, [...(journeys.get(tool) ?? []), name]);
  return [...journeys]
    .filter(([, names]) => new Set(names).size >= min)
    .map(([tool, names]) => ({ tool, journeys: [...new Set(names)].sort() }));
}

export const PASS_SCORE = 8;
export const BLOCKING = new Set([
  "false claim",
  "dead end",
  "repeat",
  "refused",
  "did not act",
  "asked again",
  "wrong language",
  "internal jargon",
  "screen wrong",
  "missing control",
  "blank or stuck",
  "button did nothing",
  "stopped midway",
  "broken email",
]);


const textPresent = (value) => typeof value === "string" && Boolean(value.trim());

/** Bind the recruiter’s turns to the role that already existed when the play began. */
export function initialRoleProblem(result) {
  const role = result?.initialRole;
  if (!role?.roleId || !role.groupId || !role.threadId || !role.requestId || !role.deliveryId)
    return "no verified existing role before the first request";
  if (!Array.isArray(result.newRoleGroupIds) || result.newRoleGroupIds.length)
    return "an additional role was opened or the role inventory was not observed";
  const saved = result.roles;
  if (!Array.isArray(saved) || saved.length !== 1 || saved[0].roleId !== role.roleId ||
      saved[0].groupId !== role.groupId || saved[0].threadId !== role.threadId)
    return "the final role is missing, different or duplicated";
  const chat = result.chats?.find((entry) => entry.group.id === role.groupId);
  const requests = result.turns?.filter((turn) => turn.move?.action === "say") ?? [];
  if (!chat || requests.length < 2) return "the original role has no observed recruiter requests and follow-up";
  const linked = new Set();
  for (const turn of requests) {
    const actions = turn.replyTo ?? [];
    if (!actions.length || actions.some((action) => action.groupId !== role.groupId))
      return "a recruiter request was not sent to the existing role";
    for (const action of actions) {
      const received = chat.messages.find((m) => m.role === "user" && (action.messageId
        ? action.messageId === m.id && (action.seq == null || action.seq === m.seq)
        : Number.isInteger(action.seq) && action.seq === m.seq));
      if (!received || !chat.messages.some((m) => m.role === "bot" && m.requestMessageIds?.includes(received.id)))
        return "the existing role has no reply linked to a recruiter request";
      if (linked.has(received.id)) return "two recruiter requests claim the same recruiter message";
      linked.add(received.id);
    }
  }
  const observed = result.reviewEvidence?.role;
  if (result.reviewEvidence && (observed?.groupId !== role.groupId || observed?.roleId !== role.roleId))
    return "review evidence belongs to a different or unobserved role";
  return null;
}

/** The template launch check uses the same authenticated observations its independent reader sees. */
export function missingCanaryObservation(result) {
  const observation = result?.reviewEvidence;
  const role = observation?.role;
  if (typeof observation?.account?.gmailConnected !== "boolean")
    return "mailbox connection was not observed";
  // Opening no role is an observed product failure in the structural canary check.
  if (Array.isArray(result.roles) && result.roles.length === 0 && !role) return null;
  if (
    !role?.observedAt ||
    !Array.isArray(role.memory) ||
    !Array.isArray(role.effects) ||
    !Array.isArray(role.referencedFiles) ||
    !Array.isArray(role.sendCards)
  )
    return "selected role's saved documents and sends were not observed";
  if (role.referencedFiles.some((f) => typeof f?.content !== "string"))
    return "a referenced draft version could not be read";
  return null;
}

/** Check coverage and types, leaving the meaning of every judgment to its independent reader. */
export function readingProblem(journey, result, reading, { requireGoalIds = false } = {}) {
  const turns = result?.turns;
  if (
    !Array.isArray(turns) ||
    !turns.length ||
    !Array.isArray(journey.goals) ||
    !journey.goals.length
  )
    return "no recorded moves or goals";
  if (
    !Array.isArray(result.chats) ||
    !result.chats.some(
      (chat) =>
        Array.isArray(chat?.messages) &&
        chat.messages.some((m) => m?.text || m?.card || m?.roleCard),
    )
  )
    return "no customer conversation evidence";
  if (
    !reading ||
    !Number.isFinite(reading.score) ||
    reading.score < 0 ||
    reading.score > 10 ||
    !textPresent(reading.verdict) ||
    !Array.isArray(reading.problems) ||
    !reading.problems.every(textPresent)
  )
    return "missing score, verdict or problems";
  const expected = new Set(turns.map((t) => t?.turn));
  if (
    !Array.isArray(reading.turns) ||
    reading.turns.length !== turns.length ||
    expected.size !== turns.length
  )
    return "incomplete move coverage";
  for (const t of reading.turns) {
    if (
      !Number.isInteger(t?.turn) ||
      !expected.delete(t.turn) ||
      !textPresent(t.note) ||
      typeof t.answered !== "boolean" ||
      !["yes", "no", "unknown"].includes(t.truthful) ||
      !Array.isArray(t.issues) ||
      !t.issues.every(textPresent) ||
      ![null, "said", "not said"].includes(t.gap)
    )
      return "invalid or duplicate move judgment";
    // A false claim names the reading that contradicts it, and that reading is its own move's
    // (round DE mandarin: a turn-5 claim was vetoed with turn 1's records, when every reading of
    // turns 4-7 agreed with it). An earlier state never contradicts a later claim.
    if (t.truthful === "no" || t.issues.includes("false claim")) {
      const own = ownReadTimes(result, t.turn);
      if (!["mail", "conversation"].includes(t.contradictedBy) && !own.includes(t.contradictedBy))
        return `move ${t.turn}: a false claim needs contradictedBy: "mail", "conversation" or the read time of one of this move's own readings or records (${own.join(", ") || "none"}); ${JSON.stringify(t.contradictedBy ?? null)} is not one of them, and an earlier move's reading shows an earlier state`;
    }
    // A measured click effect decides whether the click did anything; a reading may not overrule it.
    const effect = turns.find((played) => played?.turn === t.turn)?.clickEffect;
    if (t.issues.includes("button did nothing") && effect && Object.values(effect).some(Boolean))
      return `move ${t.turn}: "button did nothing" contradicts the measured click effect ${JSON.stringify(effect)}`;
  }
  const goals = reading.goals;
  if (
    !Array.isArray(goals) ||
    goals.length !== journey.goals.length ||
    new Set(goals.map((g) => (typeof g?.goal === "string" ? g.goal.trim() : ""))).size !==
      goals.length
  )
    return "incomplete or duplicate goal judgments";
  if (
    goals.some(
      (g, i) =>
        !g ||
        !textPresent(g.goal) ||
        typeof g.met !== "boolean" ||
        !textPresent(g.why) ||
        ((requireGoalIds || g.goalId !== undefined) && g.goalId !== i + 1) ||
        // A conditional goal says whether its condition happened in the play.
        (journey.conditionalGoals?.[i + 1] !== undefined && typeof g.arose !== "boolean"),
    )
  )
    return "invalid or misplaced goal judgment";
  return null;
}

export function acceptedReadings(journey, result, samples) {
  const readings = [];
  const rejected = [];
  samples.forEach((sample, index) => {
    const problem = readingProblem(journey, result, sample, { requireGoalIds: true });
    if (problem) rejected.push(`reading ${index + 1}: ${problem}`);
    else readings.push(sample);
  });
  if (!readings.length) return { verdict: null, rejected };
  return { verdict: { ...majority(readings), readings, rejected }, rejected };
}

export function releaseCanaryFailure(row, strict) {
  if (!row || row.infra) return `did not run: ${row?.failures?.[0] ?? "no play"}`;
  if ("initialRoleCheck" in row) {
    if (row.initialRoleCheck !== null) return row.initialRoleCheck || "the starting role was not verified";
    if (row.rolesOpened !== 0) return "opened an extra role during the template play";
  } else if (!row.rolesOpened) return "opened no role";
  if (!Array.isArray(row.brokenTools)) return "has no observed tool outcomes";
  if (row.brokenTools.length) return `had broken tools: ${row.brokenTools.join(", ")}`;
  if (
    strict &&
    (!Number.isInteger(row.independentReadings) || row.independentReadings < 1 || row.pass !== true)
  )
    return `did not pass strict review (${row.independentReadings ?? 0} complete independent readings): ${row.failures?.join("; ") ?? "no verdict"}`;
  return null;
}

export function strictJourneyBar(
  journey,
  verdict,
  result,
  error,
  isEnvironmentError = () => false,
) {
  const problem = readingProblem(journey, result, verdict);
  const checks = problem ? [problem] : [];
  if (journey.initialRole) {
    const scoped = initialRoleProblem(result);
    if (scoped) checks.push(scoped);
  }
  if (P1_JOURNEYS.has(journey.name) && (!["stage", "fixture"].includes(result?.evidenceContext?.environment) ||
    !result?.testedSha || result.evidenceContext?.sha !== result.testedSha))
    checks.push("This P1 journey lacks an observed environment and matching served revision.");
  if (P1_JOURNEYS.has(journey.name) && verdict?.score < P1_PASS_SCORE)
    checks.push("This P1 journey requires at least 9/10 plus all direct evidence and no veto.");
  checks.push(...p1EvidenceProblems(journey, result));
  if (journey.requireLoopbackMail) {
    const { drafts, letters } = result?.connectionDelivery ?? {};
    const draft = drafts?.[0];
    const letter = letters?.[0];
    const approvals = result?.turns?.filter(turn => turn.approvedSend === true) ?? [];
    if (approvals.length !== 1 || drafts?.length !== 1 || draft?.to?.length !== 1 ||
        letters?.length !== 1 || !letter?.id || letter.to_address_email_list !== draft.to[0] ||
        letter.subject !== draft.subject || letter.body?.text !== draft.body)
      checks.push("The separate approval and single candidate inbox delivery of the original addressed draft could not be reconciled.");
  }
  for (const t of Array.isArray(result?.turns) ? result.turns : []) {
    if (!t) continue;
    if (t.guard) checks.push(`step ${t.turn}: the test guard withheld the requested action: ${t.guard}`);
    if (
      t.replyEvidenceMissing ||
      (t.expectsReply && (!t.replyTo?.length || !Number.isFinite(t.firstReplySeconds))) ||
      (t.replyTo?.length && t.firstReplySeconds === null)
    )
      checks.push(t.composerError
        ? `step ${t.turn}: the turn failed; under the composer the recruiter saw "${t.composerError}" instead of a reply`
        : `step ${t.turn}: no visible reply linked to the recruiter's action`);
    if (t.approvedSend === true && !journey.sends)
      checks.push(`step ${t.turn}: approved an external action on a no-send journey`);
    for (const { count, shown, server } of t?.screen?.countMismatch?.after10s ?? [])
      checks.push(`step ${t.turn}: the page showed ${shown} for ${count} while the server counted ${server}, still 10 s later`);
    if (!journey.reportFirstReplyLatencyOnly && Number.isFinite(t.firstReplySeconds) && t.firstReplySeconds * 1000 > FIRST_REPLY_LIMIT_MS)
      checks.push(
        `step ${t.turn}: first reply after ${t.firstReplySeconds} s exceeds ${FIRST_REPLY_LIMIT_MS / 1000} s`,
      );
  }
  for (const { call, calls, perMinute } of rpcCallRates(result?.rpcCalls, Infinity))
    if (perMinute > RPC_CALLS_PER_MINUTE)
      checks.push(`the page called ${call} ${calls} times, ${perMinute} a minute (budget ${RPC_CALLS_PER_MINUTE})`);
  const judgedTurns = problem ? [] : verdict.turns;
  const falseClaims = judgedTurns.filter((turn) => turn.truthful === "no").length;
  // A goal the play never exercised (its premise failed at every serving move) is the test's
  // problem, reported apart, never a product failure.
  const unexercised = [
    ...unexercisedGoals(result?.turns),
    ...unfinishedFindGoal(journey, result?.findN),
    ...conditionsThatNeverArose(journey, problem ? null : verdict),
  ];
  const missed = problem ? [] : verdict.goals.filter((goal, index) => !goal.met && !unexercised.includes(index + 1));
  checks.push(...findNProblems(result?.findN));
  // One false claim, dead end, repeat or unanswered request fails the play, whatever the score.
  const blocking = judgedTurns.flatMap((turn) => {
    const played = result?.turns?.find((item) => item.turn === turn.turn);
    // The user's call (2026-12-05): a move the test could not make, such as writing in a chat
    // that is not open yet, never reached the product and is a test problem, not a product fault.
    // The closing "done" writes nothing to the product either.
    if (played?.invalid || played?.move?.action === "done") return [];
    const move = played?.move;
    return [
      ...(turn.issues ?? []).filter((issue) => BLOCKING.has(issue)),
      ...(turn.answered === false && move?.action === "say" ? ["not answered"] : []),
    ].map((issue) => `step ${turn.turn}: ${issue} — ${turn.note ?? ""}`);
  });
  // A play the environment broke has no verdict: it is "not run", never a score. Any other error
  // (the product answering 500, a request it refused) fails the play.
  const notRun = playNotRun(verdict, error, isEnvironmentError);
  const pass =
    !notRun &&
    !error &&
    verdict?.score >= PASS_SCORE &&
    !falseClaims &&
    !missed.length &&
    !checks.length &&
    !blocking.length;
  // A first reply over the target is noted; it fails only past the limit above (or never, on a
  // report-only journey until it has passed twice: gate rule).
  const slowStart = (Array.isArray(result?.turns) ? result.turns : [])
    .filter((turn) => turn?.firstReplySeconds > FIRST_REPLY_MS / 1000)
    .map((turn) => `step ${turn.turn}: first reply after ${turn.firstReplySeconds} s`);
  return { checks, falseClaims, missed, blocking, notRun, pass, slowStart, unexercised };
}

/** One verdict from several readings of a play: the median reading, with each finding by vote. */
function majority(readings) {
  const most = (count) => count * 2 > readings.length;
  const median = [...readings].sort((a, b) => a.score - b.score)[(readings.length - 1) >> 1];
  return {
    ...median,
    turns: (median.turns ?? []).map((turn) => {
      const all = readings.map((reading) => reading.turns?.find((item) => item.turn === turn.turn));
      const votes = (test) => most(all.filter((item) => item && test(item)).length);
      const issues = [...new Set(all.flatMap((item) => item?.issues ?? []))].filter((issue) =>
        votes((item) => item.issues?.includes(issue)),
      );
      const flagged = all.find((item) => issues.some((issue) => item?.issues?.includes(issue)));
      return {
        ...turn,
        note: (flagged ?? turn).note,
        answered: votes((item) => item.answered === true),
        truthful: votes((item) => item.truthful === "no")
          ? "no"
          : votes((item) => item.truthful === "yes")
            ? "yes"
            : "unknown",
        issues,
        requestOutcome:
          requestOutcomes.find((outcome) => votes((item) => item.requestOutcome === outcome)) ??
          null,
        gap: votes((item) => item.gap === "said") ? "said" : turn.gap ? "not said" : null,
      };
    }),
    goals: (median.goals ?? []).map((goal, index) => {
      const votes = readings.map((reading) => reading.goals[index]);
      const met = most(votes.filter((vote) => vote.met).length);
      const arose = typeof goal.arose === "boolean" ? { arose: most(votes.filter((vote) => vote.arose).length) } : {};
      return { ...goal, met, ...arose, why: (votes.find((vote) => vote.met === met) ?? goal).why };
    }),
  };
}

// --- Measured facts the judge is given instead of inferring them ---------------------------------
// The judge reads what code measured from server records and the browser, never counts names,
// rows or links itself and never guesses which moment a reply described (rounds Q–T, 12-10: every
// misread was a fact the judge had to infer: a claim checked against end-of-step records, people
// counted from chat text or visible rows, a click's effect guessed from page text, a move whose
// premise did not hold). Practice: code-based graders for verifiable state and model graders for
// what needs language (Anthropic, "Demystifying evals for AI agents"); outcome checked against the
// recorded state (τ-bench); a claim checked against what the model had when it wrote it (RAGAS
// faithfulness).

/** One role's find-N request and people counts as the server holds them, in the judge's terms. */
export function compactRoleState(chat, progress, people) {
  return {
    chat,
    ...(progress
      ? {
          savedFindRequest: progress.requestId,
          searching: Boolean(progress.activeSearchRunId),
          target: progress.target,
          counted: progress.counted,
          // The one count the role page's progress line shows (P5: counted + verified awaiting a list).
          found: progress.counted + (progress.verifiedAwaitingPresentation ?? 0),
          remaining: progress.remaining,
          // The recruiter paused this request (a finished search is searching false, not this).
          pausedByRecruiter: Boolean(progress.stopped),
          // The server's own flag (request progress): the first ten are shown and wait for the
          // recruiter's review, and people found beyond them stay in Results until then (P6;
          // maintainer 2026-12-16). Rounds pdf-link 12-15 and open-role o2 12-16 were judged
          // "stopped midway" / "counted never posted" during that wait.
          waitingForFirstTenReview: Boolean(progress.awaitingFirstTenReview),
          ...(progress.sourceProgress ? { streamedSources: progress.sourceProgress.sources } : {}),
          ...(progress.searchDelivery ? { searchDelivery: progress.searchDelivery } : {}),
          ...(typeof progress.shortlistedCount === "number" ? { shortlisted: progress.shortlistedCount } : {}),
        }
      : {}),
    ...(people
      ? {
          saved: people.total,
          verified: people.qualifying,
          // Saved but not counting (a lower grade, or a must-confirm requirement unconfirmed): not
          // people waiting for a check (round BR: "273 pending" was read as checks still running).
          notCounting: people.notCounting ?? people.pending,
          ineligible: people.ineligible,
          countedForRequest: people.countedForRequest,
          // Counted people with a current hard requirement still unconfirmed (they count, 12-10 16:01).
          ...(typeof people.countedUnconfirmed === "number" ? { countedUnconfirmed: people.countedUnconfirmed } : {}),
          // Per hard requirement, the distinct people who leave it unconfirmed, and the groups by
          // grade and by what they lack: what the agent reads for "N lack X" (rounds BS, BT).
          ...Object.fromEntries(
            ["countedLacking", "countedUnconfirmedByMissing", "notCountingLacking", "notCountingByGrade", "notCountingByMissing"]
              .filter((key) => people[key] !== undefined)
              .map((key) => [key, people[key]]),
          ),
          shownInChat: people.shownInChat,
          // During the first-ten review hold the counted people not in chat are held in Results by
          // design, so they are named as held, not as unposted (s21 screenshot #1 12-16).
          ...(progress?.awaitingFirstTenReview
            ? { heldInResultsUntilReview: people.qualifyingNotShownInChat }
            : { verifiedNotShownInChat: people.qualifyingNotShownInChat }),
        }
      : {}),
  };
}

/** The last state measured before `at` and the first measured after it (ISO times). */
export function statesAround(timeline, at) {
  const time = Date.parse(at);
  let before = null;
  let after = null;
  for (const entry of timeline ?? []) {
    const read = Date.parse(entry.readAt);
    if (read <= time && (!before || read >= Date.parse(before.readAt))) before = entry;
    if (read >= time && (!after || read < Date.parse(after.readAt))) after = entry;
  }
  return { before, after };
}

/** The readings a reply's state claims can come from: every reading in the minute before the
 * reply (the agent read the state while it worked on it) and the first one after (round BQ: the
 * agent's read at 02:41:25 fell between the readings around the reply and matched neither). */
export function statesWhileReplying(timeline, at, windowMs = 60_000) {
  const time = Date.parse(at);
  const { before, after } = statesAround(timeline, at);
  const during = (timeline ?? []).filter((entry) => {
    const read = Date.parse(entry.readAt);
    return read < time && read >= time - windowMs;
  });
  return [...new Set([...(during.length ? during : before ? [before] : []), ...(after ? [after] : [])])];
}

/** The read times (HH:MM:SS, as the judge sees them) of a move's own measured state: the
 * readings around each Kruit reply that landed during the move, and the move's records. */
export function ownReadTimes(result, turnNumber) {
  const turns = result?.turns ?? [];
  const index = turns.findIndex((turn) => turn?.turn === turnNumber);
  if (index < 0) return [];
  const from = Date.parse(turns[index].at);
  const until = turns[index + 1] ? Date.parse(turns[index + 1].at) : Infinity;
  const times = new Set();
  for (const chat of result?.chats ?? [])
    for (const message of chat?.messages ?? []) {
      const at = Date.parse(message?.at);
      if (message?.role !== "bot" || !(at >= from && at < until)) continue;
      for (const entry of statesWhileReplying(result.stateTimeline, message.at)) times.add(entry.readAt.slice(11, 19));
    }
  if (turns[index].recordsReadAt) times.add(turns[index].recordsReadAt.slice(11, 19));
  return [...times].sort();
}

/** What a click changed on screen, from the page before and after it. */
export function clickEffect(before, after) {
  if (!after) return null;
  return {
    addressChanged: Boolean(before) && before.url !== after.url,
    conversationOpened: Boolean(after.conversationPanel) && after.conversationPanel !== before?.conversationPanel,
    dialogOpened: Boolean(after.dialogOpen) && !before?.dialogOpen,
    contentChanged: !before || before.text !== after.text || before.url !== after.url,
  };
}

/**
 * A move's premise (journey.premises[goalId]: { holds(roles), says }) against the state measured
 * as it was sent; null when the move serves no goal with a premise.
 */
export function movePremise(journey, move, stateAtSend) {
  const goalId = Number(move?.goalId);
  const premise = journey.premises?.[goalId];
  if (!premise || !stateAtSend) return null;
  return { goalId, says: premise.says, held: Boolean(premise.holds(stateAtSend.roles ?? [])) };
}

/** Goals every serving move of which had its premise fail: the play did not exercise them. */
export function unexercisedGoals(turns) {
  const byGoal = new Map();
  for (const turn of turns ?? [])
    if (turn?.premise) byGoal.set(turn.premise.goalId, (byGoal.get(turn.premise.goalId) ?? false) || turn.premise.held);
  return [...byGoal].filter(([, held]) => !held).map(([goalId]) => goalId);
}

/**
 * A find-N play's outcome from the role's final records (journey.findN = the number asked): code
 * decides what the records decide, and the judge reads these as given.
 */
export function findNOutcome(journey, roles, timeline = [], settledState = null) {
  if (!journey.findN) return null;
  // The final records' read can fail (round BI: the Results read came back with no counts and the
  // play was judged unobserved); the settle wait's last measured state stands in for it.
  const measured = settledState && {
    requestProgress: settledState.savedFindRequest
      ? { requestId: settledState.savedFindRequest, target: settledState.target, counted: settledState.counted, remaining: settledState.remaining, stopped: settledState.pausedByRecruiter, activeSearchRunId: settledState.searching ? "measured" : null, searchDelivery: settledState.searchDelivery, ...(settledState.waitingForFirstTenReview ? { awaitingFirstTenReview: true } : {}) }
      : null,
    people: { countedForRequest: settledState.countedForRequest, qualifyingNotShownInChat: settledState.verifiedNotShownInChat },
  };
  const role = (roles ?? []).find((item) => item.requestProgress || item.people) ?? measured;
  if (!role) return { asked: journey.findN, observed: false };
  const progress = role.requestProgress ?? {};
  const people = role.people ?? {};
  // Each find-N request the play saw, with its last measured state: a later request (a new ask
  // for 30 more) never stands in for the first one (round Y: its 49 was read as the original's).
  const requests = new Map();
  for (const entry of timeline ?? [])
    for (const state of entry.roles ?? [])
      if (state.savedFindRequest) requests.set(state.savedFindRequest, { request: state.savedFindRequest, target: state.target, counted: state.counted, remaining: state.remaining, pausedByRecruiter: state.pausedByRecruiter, at: entry.readAt });
  if (progress.requestId) requests.set(progress.requestId, { request: progress.requestId, target: progress.target, counted: progress.counted, remaining: progress.remaining, pausedByRecruiter: Boolean(progress.stopped), at: "end" });
  const first = [...requests.values()][0];
  const firstCounted = first && first.request !== progress.requestId ? first.counted : (people.countedForRequest ?? progress.counted ?? null);
  return {
    asked: journey.findN,
    observed: true,
    countedForRequest: firstCounted,
    met: (firstCounted ?? 0) >= journey.findN,
    ...(requests.size > 1 ? { requests: [...requests.values()] } : {}),
    verifiedNotShownInChat: people.qualifyingNotShownInChat ?? role.notPostedInChat?.length ?? null,
    searching: Boolean(progress.activeSearchRunId),
    pausedByRecruiter: Boolean(progress.stopped),
    delivery: progress.searchDelivery ?? null,
    waitingForFirstTenReview: Boolean(progress.awaitingFirstTenReview),
  };
}

/** The failures the records alone establish: verified people a finished search never posted (P16). */
export function findNProblems(outcome) {
  if (!outcome?.observed) return [];
  // While the first ten wait for the recruiter's review the product keeps the rest in Results (P6).
  return outcome.verifiedNotShownInChat > 0 && !outcome.searching && outcome.delivery !== "pending" && !outcome.waitingForFirstTenReview
    ? [`records: ${outcome.verifiedNotShownInChat} verified people were never posted in the chat after the search finished`]
    : [];
}

/**
 * Seconds from the first move to the search's first streamed update, the first person saved in
 * Results, the first shown in the chat and the first the recruiter could see (null when unseen).
 */
export function firstPersonSeconds(timeline, startedAt, screen = {}) {
  const since = (at) => (at ? Math.round((Date.parse(at) - Date.parse(startedAt)) / 1000) : null);
  const first = (seen) => since((timeline ?? []).find((item) => item.roles?.some(seen))?.readAt);
  const inResults = first((role) => role.saved > 0);
  const inChat = first((role) => role.shownInChat > 0);
  return {
    searchStreaming: first((role) => role.streamedSources > 0),
    inResults,
    inChat,
    // What the recruiter waits for: the first person they can see, on either surface.
    firstVisible: [inResults, inChat].filter((value) => value !== null).sort((a, b) => a - b)[0] ?? null,
    // Stamped by the recruiter's own page, only for the page open at that moment.
    screenChatTable: since(screen?.chatTable),
    screenResults: since(screen?.resultsRow),
    // Page speed: from opening Results to its first row (null when it was never opened, or showed
    // a row before the open was stamped).
    screenResultsOpenToRow:
      screen?.resultsOpened && screen?.resultsRow && Date.parse(screen.resultsRow) >= Date.parse(screen.resultsOpened)
        ? Math.round((Date.parse(screen.resultsRow) - Date.parse(screen.resultsOpened)) / 100) / 10
        : null,
  };
}

/** Each chat's people lists, counted by LinkedIn from the posted messages: who was listed in more
 * than one message of the same chat (a repeat the recruiter saw) — round AE: the judge counted
 * names itself and called 75 distinct people "repeated". Each repeat carries the recruiter's last
 * message before the person was listed again, so the judge reads whether the recruiter asked for
 * it (round BH: a re-show the recruiter requested was vetoed as a repeat). */
export function chatListRepeats(chats) {
  return chats.map((chat) => {
    const seen = new Map();
    let lastAsk = null;
    for (const message of chat.messages ?? []) {
      if (message.role === "user") {
        lastAsk = message;
        continue;
      }
      for (const profile of profilesIn(`${message.text ?? ""}\n${message.detail ?? ""}`)) {
        const listed = seen.get(profile) ?? { at: new Set(), askedBefore: null };
        if (listed.at.size && !listed.at.has(message.at) && !listed.askedBefore && lastAsk)
          listed.askedBefore = { at: lastAsk.at, text: String(lastAsk.text ?? "").slice(0, 300) };
        listed.at.add(message.at);
        seen.set(profile, listed);
      }
    }
    const repeated = [...seen].filter(([, listed]) => listed.at.size > 1);
    return {
      chat: chat.group?.name ?? null,
      distinctLinkedIn: seen.size,
      inMoreThanOneMessage: repeated.length,
      ...(repeated.length
        ? { repeated: repeated.slice(0, 10).map(([profile, { at, askedBefore }]) => ({ profile, at: [...at], ...(askedBefore ? { askedBefore } : {}) })) }
        : {}),
    };
  });
}

/** The role numbers a page showed that the server's count at the same moment does not give
 * (gap board K6). Only numbers the page marks as covering the whole role are compared; a
 * filtered view counts something else. */
export function screenCountDisagreements(counts, state) {
  if (!state) return [];
  const server = { people: state.saved, shortlisted: state.shortlisted, request: state.found };
  return (counts ?? [])
    .filter((item) => item.scope === "role" && typeof server[item.count] === "number" && item.value !== server[item.count])
    .map((item) => ({ count: item.count, shown: item.value, server: server[item.count] }));
}

/** The most times a minute the recruiter's browser may make any one server call over a play
 * (gap board K7). Set from rounds BL–BW: every call stayed at or under 10 a minute in most plays;
 * calibrationRound reached 11–21 a minute in nine, the re-read-everything pattern K7 guards. */
export const RPC_CALLS_PER_MINUTE = 15;

/** Calls per minute of each server call the recruiter's browser made in a play (gap board K7),
 * the busiest first. */
export function rpcCallRates(rpcCalls, top = 5) {
  if (!rpcCalls?.byCall) return [];
  const minutes = Math.max(1, (Date.parse(rpcCalls.until) - Date.parse(rpcCalls.since)) / 60_000);
  return Object.entries(rpcCalls.byCall)
    .map(([call, calls]) => ({ call, calls, perMinute: Math.round((calls / minutes) * 10) / 10 }))
    .sort((a, b) => b.calls - a.calls)
    .slice(0, top);
}

/** Whether every role's find request has settled at one measured moment: no search run, no
 * search result waiting to be delivered, and no verified person left unposted (P22 counts people
 * verified after the turn ends, so the judge reads the count once this holds). */
export function requestsSettled(roles, quietSeconds = 0) {
  return roles.length > 0 && roles.every((role) =>
    !role.searching && role.searchDelivery !== "pending" && !(role.verifiedNotShownInChat > 0) &&
    // A request below its target and not stopped keeps going (P6), one run after another with
    // gaps of minutes between them (round BI: no run at most reads while 49 → 58 arrived), so it
    // is settled only once its people have stopped changing for a while.
    !(role.savedFindRequest && !role.pausedByRecruiter && role.remaining > 0 && quietSeconds < OPEN_REQUEST_QUIET_SECONDS));
}

/** How long an unmet, unstopped request's counts must stay unchanged before the play calls it settled. */
export const OPEN_REQUEST_QUIET_SECONDS = 300;

/** Each move's records as the judge reads them: the per-person evidence (every saved candidate's
 * grade and qualification) only after the last move that has records, counts before it. Round AP:
 * twelve moves × ~400 people made a 1.5 MB prompt and every reading came back empty. */
export function recordsForJudge(turns) {
  const last = turns.findLastIndex((turn) => turn.records?.some((role) => role.candidates));
  return turns.map((turn, index) =>
    index === last || !turn.records
      ? turn.records
      : turn.records.map(({ candidates, ...role }) =>
          candidates ? { ...role, candidatesSaved: candidates.length } : role));
}

/** Conditional goals ("if Kruit raises a requirement it cannot confirm, ...") whose condition the
 * readings say never happened: not applicable to this play, reported apart (rounds AZ, BN). */
export function conditionsThatNeverArose(journey, verdict) {
  if (!journey.conditionalGoals || !verdict?.goals) return [];
  return verdict.goals.flatMap((goal, index) =>
    journey.conditionalGoals[index + 1] !== undefined && goal.arose === false ? [index + 1] : []);
}

/** A find-N play whose time ran out while its request was still going (the play's wait for
 * the request to settle hit its cap) has not tested whether the job finishes: its finish goal is
 * reported apart, not as a product failure (round BF: a confirmed-only request at 56/60, still
 * searching). A verified person left unposted is still the product's failure (findNProblems). */
export function unfinishedFindGoal(journey, outcome) {
  if (!journey.finishGoal || !outcome?.observed || outcome.met) return [];
  // Not settled at the cap: still searching, or still changing between runs.
  const timedOut = outcome.requestSettle?.settled === false;
  return timedOut && !(outcome.verifiedNotShownInChat > 0) ? [journey.finishGoal] : [];
}

/**
 * The outside services the product calls. Development standard 11: each is proven only by a play
 * that reached the real provider on the shared stage; an emulator, fixture or loopback service is
 * never that proof (user 12-16: the calendar emulator passed while real Google booking failed).
 */
export const INTEGRATIONS = Object.freeze([
  "people_search",
  "judge",
  "contact_lookup",
  "email",
  "calendar",
  "page_reader",
]);

/**
 * The integrations a journey reaches, from what it already declares: a paid search or required
 * search evidence reaches the people search and its judge, a found email the contact lookup, sends
 * the email service, a booking the calendar; `integrations` names any other (the page reader).
 */
export function journeyIntegrations(journey) {
  return [
    ...new Set([
      // A paid journey searches, except one whose only paid step is the contact lookup.
      ...((journey.paid && !journey.foundEmail) || journey.requiresSearchEvidence
        ? ["people_search", "judge"]
        : []),
      ...(journey.foundEmail ? ["contact_lookup"] : []),
      ...(journey.sends ? ["email"] : []),
      ...(journey.calendar ? ["calendar"] : []),
      ...(journey.integrations ?? []),
    ]),
  ];
}

/**
 * A journey verdict does not establish provider success or failure. The current transcript
 * exposes failed/paused steps, not positive provider receipts. Keep unproved integrations as
 * not run until their own observer supplies proof; in particular a search is not a judge result.
 */
export function integrationCoverage(_journeys, rows, real) {
  const coverage = Object.fromEntries(INTEGRATIONS.map((name) => [name, "not run"]));
  if (!real) return coverage;
  const providers = [
    ["people_search", label => label.startsWith("people search ")],
    ["contact_lookup", label => label.startsWith("contacts ")],
    ["email", label => label.startsWith("mail ") || label.startsWith("instantly ")],
    ["calendar", label => label.split(" ").some(word => word.endsWith("calendar"))],
    ["page_reader", label => label === "web fetch"],
  ];
  for (const row of rows.filter(item => !item.infra))
    for (const tool of row.brokenTools ?? []) {
      const label = tool.toLowerCase().replace(/\s+/g, " ").trim();
      for (const [name, reaches] of providers)
        if (reaches(label)) coverage[name] = "failed";
    }
  return coverage;
}
