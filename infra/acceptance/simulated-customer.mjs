#!/usr/bin/env node
import { stageRunContext } from "./run-context-check.mjs";
import { loopbackMailOrigin } from "./fixtures/loopback-mail.mjs";
// A simulated customer: a language model plays a recruiter from a persona and talks to Kruit on
// the test environment through a whole journey, choosing each next message from what Kruit
// actually said. A second model then judges the experience turn by turn, checking every claim
// Kruit made about sends against the role's campaign records, and writes a short report. The
// recruiter is always this model, never a script: where a complaint's exact wording matters, the
// journey gives the model those words to type, and the model answers every card itself. Journeys
// live in simulated-journeys.mjs.
//
// Usage (the deployment owner's sign-in creates the throwaway accounts):
//   RAKAZO_URL=<direct backend> RAKAZO_ORIGIN=<public origin> RAKAZO_EMAIL=… RAKAZO_PASSWORD=… \
//     node infra/acceptance/simulated-customer.mjs [--journeys a,b | --mechanism reference,language | --gate | --story "<test in plain words>" [--story-file <path>] | --calibrate <gold dir>] [--paid] [--keep-data] [--samples 1]
//       [--concurrency 6] [--out <dir>] [--bench <dir>] [--history <dir>] [--model sonnet] [--candidate-model haiku] [--judge-model sonnet]
// Without --journeys it plays every journey that needs no paid search (with --paid, all of them),
// side by side, each on its own brand-new account, and writes one scoreboard, <out>/summary.md,
// with a report per journey beside it. Run it before saying a change to Kruit is done. --gate plays
// only the release gate's journeys.
// RAKAZO_SIM_RECIPIENTS lists the internal test inboxes a journey may email (comma separated). A
// send card is approved only when every address on it is in that list; any other card is denied,
// so the simulation never emails a real person. Journeys that send need it and a sending mailbox:
// RAKAZO_MAILBOX_EMAIL/PASSWORD, else a new account per play holding an emulated mailbox where the
// backend serves emulated mail. RAKAZO_BATCH_* and RAKAZO_ONBOARDED_* name the copied and the
// hand-onboarded accounts.
// Recruiter, candidate and reviewer use separate model invocations. RAKAZO_SIM_CANDIDATE_MODEL_COMMAND
// optionally selects a separate candidate endpoint. RAKAZO_SIM_MODEL_COMMAND reads a prompt on
// stdin and prints the reply; by default the Claude Code CLI (`claude -p`).
// Exit code 0 when every journey passes, 1 when the product failed one, 2 when only the
// environment did. With --gate, 1 only when a journey that passed in two earlier runs (--history,
// journey-gate.mjs) failed, or when the gate stopped early: its canary failed its role check, or
// one tool failed and never worked in two or more journeys (journey-gate.mjs sharedBrokenTools);
// the others report without blocking. --release-canary selects one launch check that must pass
// its strict review on this run, including when no graduation history was supplied.

import { spawn } from "node:child_process";
import os from "node:os";
import { isolatedStage } from "./account-isolation-checks.mjs";
import { releaseAccountCleanup, releaseFixtureLabel, releaseModelAccount, restrictReleaseIntegrations } from "./fixtures/stage-model-enrollment.mjs";
import { observeReportingResults, recordSubsetCards, reportingObservationProblems, reportingSubsetProblems } from "./fixtures/reporting-observation.mjs";
import { reportingProfiles } from "./fixtures/reporting-search.mjs";
import { filesPostedSince, remindersMadeSince } from "./fixtures/play-records.mjs";
import { observeRecipientInboxes } from "./fixtures/candidate-google-mail.mjs";
import { candidateTestMailbox } from "./fixtures/candidate-test-mailbox.mjs";
import { approvedPanelCards, panelCardDelivered, panelMailboxLedger, panelMailboxProblems } from "./fixtures/panel-mailbox.mjs";
import { independentQuestions } from "./independent-questions.mjs";
import { reviewerContext, reviewerEvidence, savedCandidateEvidence, savedRoleEvidence, savedRoleEvidenceText } from "./reviewer-recruiting-evidence.mjs";
import { peopleQuality } from "./people-quality.mjs";
import { createHash, randomInt, randomUUID } from "node:crypto";
import fs from "node:fs";
import { recruiterActionRules, recruiterObservation, reopenSubmittedMailProfile } from "./fixtures/mail-observation.mjs";
import { readModelJson } from "./model-json.mjs";
import path from "node:path";
import { newRoleGroups, prepareTemplateRole, verifyPreparedRole } from "./fixtures/template-role.mjs";
import { cleanupOwned, createOwned, rememberCreated } from "./owned-cleanup.mjs";
import { resourceKey, samplePlan, schedulePlays } from "./play-scheduler.mjs";
import {
  initialRoleProblem,
  brokenTools,
  clickEffect,
  chatListRepeats,
  compactRoleState,
  recordsForJudge,
  findNOutcome,
  statesWhileReplying,
  screenCountDisagreements,
  rpcCallRates,
  requestsSettled,
  firstPersonSeconds,
  movePremise,
  graduated,
  acceptedReadings,
  readingProblem,
  strictJourneyBar,
  releaseCanaryFailure,
  missingCanaryObservation,
  PASS_SCORE,
  BLOCKING,
  readHistory,
  sharedBrokenTools,
  integrationCoverage,
} from "./journey-gate.mjs";
import {
  cardAnswer,
  recipientsOf,
} from "./real-user-checks.mjs";
import {
  actionReplyTimes,
  activeGroupsOf,
  changeOrTimeout,
  followAccount,
  client,
  groupsOf,
  InfraError,
  messagesOf,
  openCards,
  recruiterCardDetail,
  recruiterFile,
  recruiterImageType,
  requestCount,
  roleChats,
  send,
  settle,
  sleep,
  transcripts,
  unfollowAll,
  watchFrom,
  working,
} from "./real-user-session.mjs";
import {
  completionSummary,
  overlapOf,
  overlapSummary,
  profilesIn,
  requestCompletion,
} from "./request-completion.mjs";
import {
  observeCandidateDelivery,
  candidateProfileMaterials,
  candidateMailForPlay,
  candidateRules,
  candidateActivity,
  candidateSummaryLines,
  driveCandidateReplies,
  candidateCalendarRules,
  candidateCalendarProblems,
  candidateDocumentReadbacks,
  driveCandidateCalendar,
  interestReplyProblems,
} from "./candidate-actors.mjs";
import { PERSONAS, JOURNEYS as WRITTEN } from "./simulated-journeys.mjs";
import { RECRUITING_STANDING_REQUIREMENTS } from "../../packages/core/src/recruiting-standing-requirements.ts";

/**
 * The instructions every role agent runs, as shipped: the harness bundle's shared CLAUDE.md and its
 * skills, which packages/core's defaults test proves equal to the product's own text. The judge read
 * a hand-copied summary of the product's order, so a step the instructions require (show the saved
 * requirements to confirm or change while the search runs, keep the role's prescreen questions, the
 * standing client rule) was judged "asked again" or invented once the product changed (S18, 12-15).
 */
function productRoleInstructions() {
  const bundle = new URL("../../docs/wekruit/handoff-2026-11-30/bakeoff/bundle/", import.meta.url);
  const skills = new URL("plugin/skills/", bundle);
  return [
    fs.readFileSync(new URL("CLAUDE.md", bundle), "utf8").trim(),
    ...fs.readdirSync(skills, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => fs.readFileSync(new URL(`${entry.name}/SKILL.md`, skills), "utf8").trim()),
  ].join("\n\n---\n\n");
}

import { closeBrowser, deviceTimeZone, dialogMoveProblem, openUi, roleForStop, SEND_BUTTON, STANDING_BUTTON } from "./simulated-ui.mjs";

const args = process.argv.slice(2);
const RELEASE_CANARY = args.includes("--release-canary");
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const ISOLATED_STAGE = args.includes("--isolated-stage");
if (ISOLATED_STAGE && (
  !option("--journeys") || option("--journeys").includes(",") ||
  ["--story", "--story-file", "--learned", "--learn", "--judge-saved", "--calibrate", "--sha"].some(flag => args.includes(flag))
))
  throw new Error("An isolated Stage replay requires a named, saved journey.");
const BASE = (process.env.RAKAZO_URL ?? "").replace(/\/$/, "");
const { RAKAZO_EMAIL: OWNER_EMAIL, RAKAZO_PASSWORD: OWNER_PASSWORD } = process.env;
const savedPlay = option("--judge-saved");
if (!savedPlay && (!BASE || !OWNER_EMAIL || !OWNER_PASSWORD))
  throw new Error("Set RAKAZO_URL, RAKAZO_EMAIL and RAKAZO_PASSWORD (the deployment owner)");
const RECIPIENTS = (process.env.RAKAZO_SIM_RECIPIENTS ?? "")
  .split(",")
  .map((address) => address.trim().toLowerCase())
  .filter(Boolean);
// Accounts with a sending mailbox: RAKAZO_MAILBOX_EMAIL/PASSWORD, then _2, _3 … Each plays one
// mailbox journey at a time, so up to that many send journeys run side by side.
const MAILBOXES = ["", ..."23456789".split("").map((n) => `_${n}`)]
  .map((suffix) => [
    process.env[`RAKAZO_MAILBOX_EMAIL${suffix}`],
    process.env[`RAKAZO_MAILBOX_PASSWORD${suffix}`],
  ])
  .filter((pair) => pair.every(Boolean));
// The staging copy of our own account (account: "batch"), whose every address was rewritten to a
// plus-alias of an internal test inbox, so a batch send from it reaches only our inbox.
const BATCH = [process.env.RAKAZO_BATCH_EMAIL, process.env.RAKAZO_BATCH_PASSWORD];
// An account we onboarded by hand (no credit limit, no mailbox assigned yet), as customers were
// before their mailbox came (account: "onboarded").
const ONBOARDED = [process.env.RAKAZO_ONBOARDED_EMAIL, process.env.RAKAZO_ONBOARDED_PASSWORD];
/** Fixture accounts one play at a time: side by side, each judge would read the other plays' replies. */
const RESTORED = [process.env.RAKAZO_RESTORED_EMAIL, process.env.RAKAZO_RESTORED_PASSWORD];
// The test recruiter whose Google Calendar is really connected on the shared stage (account:
// "realCalendar"). Plays stay inside their own new role; the account's other chats are left alone.
const REAL_CALENDAR = [process.env.RAKAZO_REAL_CALENDAR_EMAIL, process.env.RAKAZO_REAL_CALENDAR_PASSWORD];
const SHARED = { batch: BATCH, onboarded: ONBOARDED, restored: RESTORED, realCalendar: REAL_CALENDAR };
// A backend of its own (pnpm sim:branch) gives every mailbox play a new account with the next
// emulated mailbox ("sender{n}@…"), so no play reads another's roles or sends.
// A branch backend serves the emulated mail; without an address pattern given, its mailboxes are used.
let FRESH_SENDER = process.env.RAKAZO_FRESH_SENDER;
// The one test mailbox of ours that answers as a candidate on the shared stage (P17 names it). Its
// mail service calls run in the play's Sandbox (branch_backend.py --deployed sets the command).
const CANDIDATE_MAILBOX = (process.env.RAKAZO_SIM_CANDIDATE_MAILBOX ?? "").trim().toLowerCase();
const CANDIDATE_MAIL_COMMAND = process.env.RAKAZO_SIM_CANDIDATE_MAIL_COMMAND;
/** The inboxes a journey's facts and candidates may name. */
const inboxesOf = (journey) => (journey.realCandidateMailbox ? [CANDIDATE_MAILBOX] : RECIPIENTS);
/** An internal test inbox, or a plus-alias of one (admin1+p1a2b@… reaches admin1@…). */
const allowedRecipient = (address) =>
  RECIPIENTS.includes(address) || RECIPIENTS.includes(address.replace(/\+[^@]*@/, "@")) ||
  Boolean(CANDIDATE_MAILBOX) && address.toLowerCase() === CANDIDATE_MAILBOX;
/** What a journey needs that this run was not given. */
const missing = (journey) => [
  ...(journey.reportingSearch && (process.env.RAKAZO_SIM_REPORTING_FIXTURE !== "1" ||
    ![BASE, process.env.RAKAZO_ORIGIN ?? BASE].every(url => ["localhost","127.0.0.1"].includes(new URL(url).hostname)))
    ? ["sealed loopback reporting fixture"] : []),
  ...(journey.account === "restored" && (!RESTORED.every(Boolean) || !process.env.RAKAZO_RESTORED_GROUP)
    ? ["isolated restored role and recruiter"] : []),
  ...(journey.account === "batch" && !BATCH.every(Boolean)
    ? ["RAKAZO_BATCH_EMAIL", "RAKAZO_BATCH_PASSWORD"]
    : []),
  ...(journey.account === "onboarded" && !ONBOARDED.every(Boolean)
    ? ["RAKAZO_ONBOARDED_EMAIL", "RAKAZO_ONBOARDED_PASSWORD"]
    : []),
  ...(journey.account === "realCalendar" && !REAL_CALENDAR.every(Boolean)
    ? ["RAKAZO_REAL_CALENDAR_EMAIL", "RAKAZO_REAL_CALENDAR_PASSWORD"]
    : []),
  ...(journey.sends && !RECIPIENTS.length ? ["RAKAZO_SIM_RECIPIENTS"] : []),
  ...(journey.realCandidateMailbox && !(CANDIDATE_MAILBOX && CANDIDATE_MAIL_COMMAND)
    ? ["RAKAZO_SIM_CANDIDATE_MAILBOX (played through branch_backend.py --deployed)"] : []),
];
// Journeys learned from earlier failures (--learn writes them; --learned <file> plays them too).
const LEARNED = option("--learned");
const learned =
  LEARNED && fs.existsSync(LEARNED)
    ? JSON.parse(fs.readFileSync(LEARNED, "utf8")).map((journey) => ({
        ...journey,
        persona: `${PERSONAS[journey.persona] ?? PERSONAS.AGENCY_RECRUITER} ${journey.situation ?? ""}`,
        facts: journey.facts ? () => journey.facts : undefined,
      }))
    : [];
// A test in plain words, no code: --story "新用户，要给一个候选人发邮件，发不出去就问怎么办"
// plays that story as our usual impatient customer, in the story's language, judged the same way.
const STORY = option("--story");
const story = STORY && {
  name: `story-${createHash("sha256").update(STORY).digest("hex").slice(0, 8)}`,
  title: STORY.slice(0, 60),
  area: "first message",
  source: "--story",
  chinese: /\p{Script=Han}/u.test(STORY),
  maxTurns: Number(option("--turns", "8")),
  persona: /\p{Script=Han}/u.test(STORY) ? PERSONAS.AGENCY_RECRUITER : PERSONAS.US_RECRUITER,
  goals: [STORY],
  // A story can play on a shared fixture account (--account batch), e.g. one holding a mailbox;
  // with RAKAZO_SIM_RECIPIENTS set, its sends are held to those internal inboxes.
  // Where the backend serves emulated mail (a branch backend), a story plays on a new account
  // holding an emulated sending mailbox, so its sends can go out like a recruiter's.
  ...(option("--account") || FRESH_SENDER ? { account: option("--account") ?? "mailbox" } : {}),
  ...(RECIPIENTS.length ? { sends: true } : {}),
  // --story-file <path>: a document the recruiter can attach, named as the file (.pdf is sent as a PDF).
  // An image (.png, .jpg, .webp, .gif) is sent as its own bytes; the recruiter knows it by name.
  ...(option("--story-file")
    ? { files: { [option("--story-file").split("/").pop()]: storyFile(option("--story-file")) } }
    : {}),
};
/** What the judge needs to grade a --story play again from its saved file (--judge-saved). */
function savedStory(journey) {
  if (journey.source !== "--story") return {};
  const { title, area, source, chinese, persona, goals, account, sends } = journey;
  return { story: { title, area, source, chinese, persona, goals, ...(account ? { account } : {}), ...(sends ? { sends } : {}) } };
}
function storyFile(file) {
  const image = recruiterImageType(file);
  if (!image) return fs.readFileSync(file, "utf8").trim().split("\n");
  return Object.assign([`a ${image} file`], { image: fs.readFileSync(file) });
}
const JOURNEYS = [
  ...WRITTEN,
  ...learned.filter((j) => !WRITTEN.some((w) => w.name === j.name)),
  ...(story ? [story] : []),
];
const mechanisms = option("--mechanism")?.split(",");
const named = story
  ? [story.name]
  : (option("--journeys")?.split(",") ??
    mechanisms?.flatMap((mechanism) => {
      // A replay never spends money unless asked: paid journeys join only with --paid.
      const found = JOURNEYS.filter(
        (journey) =>
          journey.mechanisms?.includes(mechanism) && (!journey.paid || args.includes("--paid")),
      );
      if (!found.length) throw new Error(`no journey exercises ${mechanism}`);
      return found.map((journey) => journey.name);
    }));
for (const name of named ?? [])
  if (!JOURNEYS.some((journey) => journey.name === name))
    throw new Error(`no journey ${name}; journeys: ${JOURNEYS.map((j) => j.name).join(", ")}`);
const PAID = args.includes("--paid");
const UI = args.includes("--ui");
// --keep-data: a judged play's roles and account stay on the deployment for debugging (its session
// entries, tool calls); whoever ran it deletes them afterwards.
const KEEP_DATA = args.includes("--keep-data");
const privateMailObservation = args.includes("--observe-mail");
const ORIGIN = (process.env.RAKAZO_ORIGIN ?? BASE).replace(/\/$/, "");
const historyRunId = crypto.randomUUID();
const OUT = option("--out", `simulated-${new Date().toISOString().replace(/[:.]/g, "-")}`);
fs.mkdirSync(OUT, { recursive: true });
const started = Date.now();
const log = (text) =>
  process.stdout.write(
    `[${String(Math.round((Date.now() - started) / 1000)).padStart(5)}s] ${text}\n`,
  );

// --- The two models ---------------------------------------------------------------------------
const usage = { calls: 0, usd: 0 };
function model(system, prompt, name, actorCommand) {
  if (option("--journeys")) {
  const unavailable = JOURNEYS.filter(journey => named.includes(journey.name) && missing(journey).length);
  if (unavailable.length)
    throw new InfraError(unavailable.map(journey => `${journey.name} requires ${missing(journey).join(", ")}`).join("; "));
}
if (privateMailObservation && system !== recruiterActionRules && !Object.values(candidateRules).includes(system))
    throw new Error("This observation accepts only the two isolated participants");

  const custom = actorCommand ?? process.env.RAKAZO_SIM_MODEL_COMMAND;
  const [command, commandArgs] = custom
    ? ["sh", ["-c", custom]]
    : [
        "claude",
        [
          "-p",
          "--model",
          name,
          "--system-prompt",
          system,
          "--tools",
          "",
          "--setting-sources",
          "",
          "--output-format",
          "json",
        ],
      ];
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { stdio: ["pipe", "pipe", "pipe"], cwd: OUT });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", (error) => reject(new InfraError("Simulation model could not start: " + error.message)));
    child.stdin.on("error", (error) => reject(new InfraError("Simulation model input failed: " + error.message)));
    child.stdin.end(custom ? `${system}\n\n${prompt}` : prompt);
    child.on("close", (code) => {
      usage.calls += 1;
      if (code !== 0) {
        const diagnostic = err.trim().split("\n").at(-1)?.slice(0, 300) || "no diagnostic";
        reject(new InfraError(`Simulation model exited with ${code}: ${diagnostic}`));
        return;
      }
      if (custom) return resolve(out);
      try {
        const result = JSON.parse(out);
        usage.usd += result.total_cost_usd ?? 0;
        resolve(result.result ?? "");
      } catch {
        reject(new InfraError("Simulation model returned an unreadable response"));
      }
    });
  });
}
const askJson = (system, prompt, name, command, validate) =>
  readModelJson((problem) => model(system, problem
    ? `${prompt}\n\nYour previous response failed structural validation (${problem}). Return the entire requested JSON object.`
    : prompt, name, command), validate);
const SIMULATOR = option("--model", "sonnet");
const JUDGE = option("--judge-model", "sonnet");

// --- What the recruiter sees and what is true ---------------------------------------------------
async function cardsOpen(rpc) {
  const open = [];
  // A connect card stays pressable after its wait ends, as the app shows it.
  for (const group of await activeGroupsOf(rpc))
    for (const message of await messagesOf(rpc, group.id))
      for (const block of [
        ...openCards(message),
        ...(message.blocks ?? []).filter(
          (block) => block.kind === "ask" && block.connection && block.status === "expired",
        ),
      ]) {
        if (!message.runId || block.input === "secret") continue;
        const text = [block.text, recruiterCardDetail(block)].filter(Boolean).join("\n");
        open.push({
          chat: group.name,
          groupId: group.id,
          runId: message.runId,
          messageId: message.id,
          toolCallId: block.toolCallId,
          // An approval that creates something of the recruiter's own (a role, a space, the
          // sending address) carries outcome "created" on its allow button; every other approval
          // (an email, an invitation, any tool) is guarded as a send.
          send:
            Boolean(block.approvalEffectId) &&
            !(block.actions ?? []).some(
              (action) => action.id === "allow" && action.outcome === "created",
            ),
          approval: Boolean(block.approvalEffectId),
          connect: Boolean(block.connection),
          serverId: block.connection?.serverId,
          connectionDrafts: block.connection?.drafts,
          text,
          options: (block.actions ?? []).map((action) => action.label),
          actions: block.actions ?? [],
          schema: block.requestedSchema,
          recipients: [...new Set([
            ...recipientsOf(block.text, block.detail ?? ""),
            ...(block.mailReply ? [...block.mailReply.to, ...block.mailReply.cc, ...block.mailReply.bcc] : []),
          ])],
          mailReply: block.mailReply,
          // A change to the role's saved emails names no address: it reaches only people an
          // earlier, guarded send card approved (approval-ask.ts, change_role_emails).
          changesSavedEmails: Boolean(block.reviewedEmails?.length) &&
            block.reviewedEmails.every((email) => !email.to?.length),
        });
      }
  return open;
}

function cardForReview({ groupId, messageId, toolCallId, text, options, schema, mailReply, recipients }) {
  return { groupId, messageId, toolCallId, text, options, schema, mailReply, recipients };
}
// The send records Kruit's claims are checked against: the campaign of every chat this journey
// wrote in or got replies in, and of every role whose campaign changed since the journey began
// (a send confirmed in the Kruit chat goes into a role's campaign, new or existing). A reused
// fixture account's other roles are left out. A role can send from more than its bound campaign
// (a copy made for a new wave), so its other campaigns are read too, as its Sequence page lists them.
async function campaignOf(rpc, chat) {
  const campaign = await rpc("recruiting/roleCampaign", { groupId: chat.id }).catch((error) => ({
    error: error.message,
  }));
  const record = {
    groupId: chat.id,
    threadId: chat.threadId ?? chat.id,
    chat: chat.name,
    status: campaign.status ?? campaign.error,
    ...campaignState(campaign),
  };
  if (!campaign.campaign) return record;
  const view = await rpc("recruiting/accountView", {
    view: "sequence",
    groupId: chat.id,
    limit: 1,
  }).catch(() => null);
  const others = (view?.items?.[0]?.campaigns ?? []).filter(
    (other) => other.campaign && other.campaign.id !== campaign.campaign.id,
  );
  return others.length ? { ...record, otherCampaigns: others.map(campaignState) } : record;
}
function campaignState(campaign) {
  return {
    campaign: campaign.campaign
      ? {
          id: campaign.campaign.id,
          name: campaign.campaign.name,
          status: campaign.campaign.status,
          mailbox: campaign.campaign.eaccount,
          createdAt: campaign.campaign.createdAt ?? null,
          // The sending schedule and follow-up steps the role reads from the same campaign read, so
          // an answer about weekend sending or follow-ups can be checked (sample-campaign-status).
          ...campaignSetup(campaign.campaign),
        }
      : null,
    sent: campaign.stats?.sent ?? null,
    queuedFirstEmail: campaign.queuedFirstEmail ?? null,
    // Not "people": the role's Results counts use that key and would hide these (stage 12-20).
    emailPeople: (campaign.leads ?? []).map((lead) => ({
      email: lead.email,
      status: lead.status,
      contactedAt: lead.contactedAt ?? null,
    })),
  };
}
function campaignSetup(campaign) {
  const details = campaign.observedDetails;
  if (!details && typeof campaign.stopOnReply !== "boolean") return {};
  const { sequences, ...setup } = details ?? {};
  return {
    stopOnReply: campaign.stopOnReply ?? null,
    // Every other observed setup field as given (schedules today; a daily limit if the read adds one).
    ...Object.fromEntries(Object.entries(setup).filter(([, value]) => value !== null && value !== undefined)),
    ...(sequences
      ? {
          steps: sequences.flatMap((sequence) => sequence?.steps ?? []).map((step) => ({
            type: step?.type ?? null,
            delay: step?.delay ?? null,
            delayUnit: step?.delayUnit ?? null,
            subjects: (step?.variants ?? []).map((variant) => variant?.subject ?? null),
            // The saved text too, so a reviewer can check a requested change was kept.
            bodies: (step?.variants ?? []).map((variant) => variant?.body ?? null),
          })),
        }
      : {}),
  };
}
/** Every chat's campaign as it stands, by chat id. */
async function campaigns(rpc) {
  const all = new Map();
  for (const group of await activeGroupsOf(rpc)) all.set(group.id, await campaignOf(rpc, group));
  return all;
}
/** One role chat's find-N request and people counts as the server holds them now; null if unread. */
async function roleStateNow(rpc, group, roleIds) {
  if (!roleIds.has(group.id)) {
    const head = await rpc("threads/head", { groupId: group.id }).catch(() => null);
    const threadId = head?.threadId ?? group.threadId;
    const roleId = threadId
      ? (await rpc("recruiting/getWorkspace", { threadId }).catch(() => null))?.role?.id
      : undefined;
    if (!roleId) return null;
    roleIds.set(group.id, roleId);
  }
  const [round, list] = await Promise.all([
    rpc("recruiting/calibrationRound", { groupId: group.id }).catch(() => null),
    rpc("recruiting/listCandidates", { roleId: roleIds.get(group.id), limit: 1 }).catch(() => null),
  ]);
  return round?.progress || list?.people
    ? compactRoleState(group.name, round?.progress, list?.people)
    : null;
}
/** Every role chat this play worked in, measured now: what a reply written now could state. */
async function playRoleStates(rpc, since, roleIds) {
  const roles = [];
  for (const group of await activeGroupsOf(rpc)) {
    if (group.id.startsWith("recruiting-global-")) continue;
    if (!(await messagesOf(rpc, group.id)).some((m) => Date.parse(m.createdAt) >= since)) continue;
    const state = await roleStateNow(rpc, group, roleIds);
    if (state) roles.push(state);
  }
  return { readAt: new Date().toISOString(), roles };
}
/**
 * Measures the roles' state each time Kruit writes, on the chats' live events, so each reply is
 * checked against the state of its own moment, not the step's end (round T: "39 found, still
 * searching" was true when written and judged false against records read minutes later).
 */
function watchRoleStates(rpc, since, { firstPerson = false } = {}) {
  const roleIds = new Map();
  const timeline = [];
  const seen = new Set();
  let running = true;
  let replyPendingUntil = 0;
  const measure = async (label) => {
    const state = await playRoleStates(rpc, since, roleIds).catch(() => null);
    // A reading with no role chat is a measured fact too: dropping it left a reply written before
    // the role opened with only the first reading after the role existed (c06a screenshot #1 12-16:
    // "I haven't opened a role" at 18:42:40 was judged against 18:43:49, the role opened at 18:43:05).
    if (state) timeline.push({ ...state, ...label });
    return state;
  };
  const shown = () => timeline.some((entry) => entry.roles.some((role) => role.shownInChat > 0));
  // The account stream wakes the watcher on a role frame or recruiting change, as the page is
  // woken; no short timer (round AP: a 3 s timer was a large share of stage reads).
  followAccount(rpc);
  const watching = (async () => {
    while (running) {
      // Until the first person is in the chat, every role or recruiting change is measured, so the
      // new role is read from its first moment (round Y: the first read came at 39 s, after the
      // opening people were saved at 12–16 s).
      const early = firstPerson && !shown() && Date.now() - since < 5 * 60_000;
      // While Kruit works on the recruiter's message, its state is read every few seconds, so
      // the reading nearest the agent's own read is there (round BQ).
      const replying = Date.now() < replyPendingUntil;
      const changed = await changeOrTimeout(rpc, replying ? 3_000 : 30_000);
      if (!running) break;
      // While a reply is pending, read the state first: listing every chat's messages takes
      // seconds, and the reading should be as close to the wake as it can be (round BU: 12 s gap).
      if (replying) await measure({});
      const written = [];
      for (const group of await activeGroupsOf(rpc).catch(() => []))
        for (const message of await messagesOf(rpc, group.id).catch(() => []))
          if (message.role === "bot" && !message.internal && Date.parse(message.createdAt) >= since && !seen.has(message.id)) {
            seen.add(message.id);
            written.push(message.id);
          }
      if (written.length || (early && changed)) await measure(written.length ? { after: written } : {});
      if (written.length) replyPendingUntil = 0;
    }
  })();
  return {
    timeline,
    /** The state as a move is sent; Kruit's reply to it is then measured closely. */
    atMove: (turn) => {
      replyPendingUntil = Date.now() + 90_000;
      return measure({ move: turn });
    },
    stop: async () => {
      running = false;
      await watching;
      return timeline;
    },
  };
}

/** The scheduled routines of a chat (name, instruction, timing, next run, enabled), as its agents set them. */
async function routinesOf(rpc, group) {
  if (!group.threadId) return [];
  const found = new Map();
  for (const member of group.members ?? [])
    for (const routine of await rpc("routines/list", { botId: member.botId, threadId: group.threadId }).catch(() => []))
      found.set(routine.id, routine);
  return [...found.values()].map(({ name, prompt, crons, enabled, nextRunAt, timezone }) =>
    ({ name, prompt, crons, enabled, nextRunAt, timezone }));
}
/** Whether any campaign in the records has a queued first email and nothing sent yet. */
function queuedUnsent(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(queuedUnsent);
  // Stage 12-20: two approved send-now emails went out 8 and 11 minutes later; the play read the
  // records after the first and judged the second unsent. Wait while anyone in the campaign waits.
  if (value.queuedFirstEmail && (!value.sent ||
    (Array.isArray(value.emailPeople) && value.emailPeople.some((person) => person.status === 1 && !person.contactedAt))))
    return true;
  return Object.values(value).some(queuedUnsent);
}
async function records(rpc, since, before) {
  const now = await campaigns(rpc);
  const roles = [];
  for (const group of await activeGroupsOf(rpc)) {
    const record = now.get(group.id);
    const messages = await messagesOf(rpc, group.id);
    const touched = messages.some((message) => Date.parse(message.createdAt) >= since);
    // A role chat this play worked in also shows how many people it has saved, so a "found N"
    // claim is checked against what was stored, not only against sends.
    const page =
      touched && !group.id.startsWith("recruiting-global-") ? await resultsPage(rpc, group) : null;
    // A rule the recruiter set for later ("no resume in two days → …") lives as the chat's routines.
    const routines = touched ? await routinesOf(rpc, group) : [];
    const files = touched ? await filesPostedSince(rpc, messages, since) : [];
    const results = page === null && !routines.length && !files.length ? null : { ...(page ?? {}), ...(routines.length ? { routines } : {}), ...(files.length ? { filesPosted: files } : {}) };
    if (
      record?.campaign &&
      (touched || JSON.stringify(before.get(group.id)) !== JSON.stringify(record))
    )
      roles.push(results === null ? record : { ...record, ...results });
    // A role it worked in with no outreach says so too (status "none"), so "not in outreach" is checked.
    else if (results !== null) roles.push({ ...(record ?? { chat: group.name }), ...results });
  }
  const reminders = await remindersMadeSince(rpc, since);
  if (reminders.length) roles.push({ chat: "Reminders made in this play", reminders });
  // The account's standing choices as Settings lists them, so "what have I set" is checked too.
  const standing = await rpc("standingChoices/list", {}).catch(() => null);
  if (standing && (standing.approvals.length || standing.schedules.length || standing.preferences.length))
    roles.push({ chat: "Settings: standing choices", standingChoices: standing });
  // The skills Kruit saved for this recruiter as Settings lists them, so "save that as my usual
  // screen" is checked against the record (round 6 12-20: saved, but the judge saw no record).
  const skills = await rpc("agentSkills/list", {}).catch(() => []);
  const saved = (Array.isArray(skills) ? skills : []).filter((skill) => skill.source === "user");
  if (saved.length)
    roles.push({
      chat: "Settings: skills Kruit saved for this recruiter",
      skills: saved.map(({ name, description, enabled, roleScope, revision }) => ({ name, description, enabled, roleScope, revision })),
    });
  return roles;
}
/**
 * A role chat's Results page as the recruiter sees it: how many people it holds and who it marks
 * Passed or On hold, by the page's own rule; null when unreadable. fosp x5 11-20: Kruit said the
 * turned-down people were marked and the judge, seeing only a count, could not check it.
 */
async function resultsPage(rpc, group) {
  const head = await rpc("threads/head", { groupId: group.id }).catch(() => null);
  const threadId = head?.threadId ?? group.threadId;
  if (!threadId) return null;
  const page = await rpc("recruiting/roleCandidates", {
    groupId: group.id,
    threadId,
    limit: 1,
  }).catch(() => null);
  if (!page) return null;
  let readError;
  const failed = (read) => (error) => { readError = `${read}: ${error.message}`; return null; };
  const roleId = (await rpc("recruiting/getWorkspace", { threadId }).catch(failed("getWorkspace")))?.role?.id;
  if (!roleId) return { saved: page.total, readError: readError ?? "getWorkspace: no role" };
  // The contract takes the role chat (groupId); a bare threadId failed validation and left the
  // judge with no request progress (big-ask round E, 12-09).
  const calibration = await rpc("recruiting/calibrationRound", { groupId: group.id }).catch(() => null);
  const marked = {
    passed: [], onHold: [], candidates: [],
    requestProgress: calibration?.progress ?? null,
  };
  // Overlapping searches: finds of people already in the role, and two rows for one LinkedIn.
  let linkedIn = new Set();
  let cursor;
  // The page's own read, 200 at a time; a play's role holds a few hundred people at most.
  for (let read = 0; read < 5; read++) {
    let changed = false;
    const list = await rpc("recruiting/listCandidates", {
      roleId,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    }).catch((error) => {
      // A next page refused with 409: people were saved since the first page, so the list the
      // cursor walked is gone (round DC: 25 saved at the read's start). Read it again from the top.
      if (cursor && error.status === 409 && !marked.listChangedDuringRead) changed = true;
      else failed("listCandidates")(error);
      return null;
    });
    if (changed) {
      marked.listChangedDuringRead = true;
      Object.assign(marked, { passed: [], onHold: [], candidates: [], people: undefined, finds: undefined, foundAgain: undefined, sameLinkedIn: undefined });
      linkedIn = new Set();
      cursor = undefined;
      continue;
    }
    if (!list) return { saved: page.total, readError, ...(marked.listChangedDuringRead ? { listChangedDuringRead: true } : {}) };
    // The server's own counts over every saved person of the role (the one people query).
    marked.people ??= list.people;
    marked.finds ??= list.counts.sourceRows;
    marked.foundAgain ??= list.counts.sourceRows - list.counts.candidates;
    for (const person of list.items) {
      const name = person.name ?? person.candidateKey;
      for (const handle of profilesIn(person.linkedinUrl ?? ""))
        if (linkedIn.has(handle)) marked.sameLinkedIn = (marked.sameLinkedIn ?? 0) + 1;
        else linkedIn.add(handle);
      marked.candidates.push(savedCandidateEvidence(person));
      if (person.decision === "hold") marked.onHold.push(name);
      else if (
        person.decision === "pass" ||
        (!person.decision && person.recruiterVerdict === "not_fit")
      )
        marked.passed.push(name);
    }
    cursor = list.nextCursor;
    if (!cursor) break;
  }
  // A small role's people with the saved profile fields their candidate drawer shows, such as a
  // recruiter's own CSV columns, so a claim about a saved field can be checked.
  if (marked.candidates.length <= 25)
    for (const person of marked.candidates) {
      const sources = await rpc("recruiting/listCandidateSources", {
        roleId, candidateKey: person.candidateKey, limit: 5,
      }).catch(() => null);
      const fields = sources?.items.find((item) => item.report?.fields?.length)?.report.fields;
      if (fields) person.profileFields = fields.map(({ label, value }) => ({ label, value }));
    }
  // The notes saved on a small role's people (the candidate drawer's Notes), so "I saved a note"
  // is checked against the record, not taken from the reply.
  if (marked.candidates.length <= 40) {
    const keys = marked.candidates.map((person) => person.candidateKey);
    for (let at = 0; at < keys.length; at += 10) {
      const read = await rpc("recruiting/notes/list", { roleId, candidateKeys: keys.slice(at, at + 10) }).catch(() => null);
      for (const note of read?.items ?? [])
        (marked.notes ??= []).push({ candidateKey: note.candidateKey, body: note.body, createdAt: note.createdAt });
    }
  }
  // The server's own list of verified people the chat never showed (request_state's), by name:
  // the worst failure, read from the records instead of inferred from the chat (P22).
  if (Array.isArray(calibration?.notShownInChat)) {
    const named = new Map(marked.candidates.map((person) => [person.candidateKey, person.name]));
    const names = calibration.notShownInChat.map((key) => named.get(key) ?? key);
    // While the first ten wait for the recruiter's review, the product keeps the rest in Results:
    // they are held, not unposted (s21 screenshot #1 12-16: the held 11th person was still listed
    // under notPostedInChat and judged "counted, never shown" though the rule said otherwise).
    if (calibration.progress?.awaitingFirstTenReview) marked.heldInResultsUntilFirstTenReview = names;
    else marked.notPostedInChat = names;
  }
  return { saved: page.total, ...marked };
}
/**
 * Work still going in the chats this play used after its last wait: a run that is neither done
 * nor waiting for the recruiter is stuck or unfinished (a deadlock shows up here), with its age.
 */
async function runsLeft(rpc, since) {
  const left = [];
  for (const group of await activeGroupsOf(rpc)) {
    if (!(await messagesOf(rpc, group.id)).some((m) => Date.parse(m.createdAt) >= since)) continue;
    const snapshot = await rpc("threads/get", { groupId: group.id }).catch(() => null);
    for (const run of snapshot?.activeRuns ?? [])
      if (run.status !== "waiting_input")
        left.push({
          chat: group.name,
          status: run.status,
          minutes: Math.round((Date.now() - Date.parse(run.startedAt ?? run.createdAt)) / 60000),
        });
  }
  return left;
}
const CAMPAIGN_CODES =
  "saved: people the role chat has stored (its Results count); finds: times the searches returned a person; foundAgain: finds of a person the role already held; a person in a list is new when no earlier list showed them, so a round can show new people the role already held while saved and finds stay the same; sameLinkedIn: extra rows for a LinkedIn profile already listed; listChangedDuringRead: people were saved while the test read the list page by page, so it read the list again from the first page (the counts are from that second read); requestProgress: the role page's current request ID, target, verified count, remaining count and stop status; notPostedInChat: verified people of the role the chat never showed, from the server's records (empty or missing = none); heldInResultsUntilFirstTenReview: instead of notPostedInChat while the first ten wait for the recruiter's review, the counted people the product keeps in Results until that review (they are posted after it, as designed; not a delivery failure); Results also holds not-counting, ineligible and test-contact rows that are not counted and need not be posted, so a reply that some Results people were never shown is true when those are the ones it names. people: the server's counts over every saved person of the role (total Results rows; candidates vs contacts the recruiter added, such as the stage test contacts; qualifying (people who count toward a request: confirmed, or graded Strong or Promising with nothing contradicted; the measured states call them verified), notCounting (saved but not counting: a lower grade or a must-confirm requirement unconfirmed; these are not people waiting for a check, and neither the records nor the measured states count checks running, so 'nothing is awaiting a check' is never contradicted by them) and ineligible; countedLacking / notCountingLacking = for each hard requirement, the distinct counted / not-counting people who leave it unconfirmed (one person can lack several, so these do not add up to the totals), with the groups by grade and by what they lack; qualifying by grade; shownInChat = distinct people the chat's lists showed; qualifyingNotShownInChat; countedForRequest; distinctLinkedIn). Use these numbers instead of counting names in the chat. Each candidate has the saved Exa grade and a separate qualification for the current hard requirements; passed / onHold: the people its Results page marks Passed (不合适, not a fit) or On hold; otherCampaigns: the role's other campaigns besides its main one (such as a copy made for a new send), and a send can go out from any of them; campaign status: 0 draft, 1 active (sending), 2 paused, 3 completed; campaign schedules (sending days and hours, timezone), steps (the first email and each follow-up with its delay; one step = no follow-up) and stopOnReply are the mail service's campaign setup as the role reads it, absent when the read did not return them; emailPeople: each person in the campaign; their status: 1 active, 2 paused, 3 completed, -1 bounced, -2 unsubscribed; contactedAt null = not emailed yet; routines: the chat's scheduled checks its agents set (name, instruction, crons with a one-time date or repeat, timezone, nextRunAt, enabled), absent when it has none; standingChoices: the recruiter's standing choices as Settings lists them (approvals = sends not to ask about again, schedules = routines, preferences = the account preferences file and each role's own preferences file), each with roleTitle, null meaning every role";

function render(chats, review = false, measured = () => "") {
  return chats.filter(({ messages }) => messages.some((m) => m.text || m.roleCard || m.card))
    .map(
      ({ group, messages }) =>
        `## ${group.name}${review ? ` (${group.id})` : ""}\n${messages
          .map(
            (m) =>
              `[${review ? `UTC ${m.at} ${m.id} in reply to ${m.requestMessageIds?.join(",") ?? "unobserved"}` : m.at.slice(11, 19)}] ${m.role === "user" ? (m.forwardedFromKruit ? "Recruiter (Kruit forwarded the recruiter\'s message from its own chat into this role chat)" : "Recruiter") : "Kruit"}${m.card ? " (card)" : ""}: ${m.text}${m.roleCard ? ` [role card, its button in the screen language${m.roleCardTitle ? `: ${m.roleCardTitle}` : ""}]` : ""}${m.files?.length ? ` [File: ${m.files.join(", ")}]` : ""}${m.detail ? `\n${m.detail}` : ""}${m.controls ? `\n${m.controls}` : ""}${m.role === "user" ? "" : measured(m)}`,
          )
          .join("\n")}`,
    )
    .join("\n\n");
}

// --- One journey --------------------------------------------------------------------------------
/** Polling and settling only observe the replies. The original customer clock keeps running. */
async function replyAfter(journey, rpc, since, action, quick = false, verifyModel) {
  const until = Date.now() + 3 * 60_000;
  let nextVerification = Date.now() + 15_000;
  let times = await actionReplyTimes(rpc, since, action);
  while (times.firstSeconds === null && Date.now() < until) {
    await changeOrTimeout(rpc, 15_000);
    times = await actionReplyTimes(rpc, since, action);
    if (verifyModel && times.firstSeconds === null && Date.now() >= nextVerification) {
      verifyModel();
      nextVerification = Date.now() + 60_000;
    }
  }
  if (quick) return { ...times, doneSeconds: null };
  await settle(rpc, { quietMs: 5_000, limitMs: journey.waitMs ?? 6 * 60_000 });
  return actionReplyTimes(rpc, since, action);
}

const SIMULATOR_RULES = `You play a recruiter using a recruiting assistant called Kruit, to test it the way a real customer would. Stay in character: write the way this person writes (language, length, tone), but make each message mean what your goal means: if a stranger could read it as a different question, reword it. Decide your next move from what Kruit actually said and showed, not from what it should have said. If Kruit did not answer what you asked, did not do what you asked, or said something you doubt, push back the way this person would. Never explain that you are testing. Roles on the shared test deployment also list three internal test contacts the product adds itself (Adam.ylol, Admin1, Noah.Liu): they are known fixtures, not candidates; leave them alone (never ask to post, count or delete them). Answer with one JSON object and nothing else:
{"action": "say" | "answer_card" | "approve_send" | "approve_send_always" | "deny_send" | "stop" | "wait" | "done", "card": <index of the card for answer_card/approve_send/deny_send>, "text": "<your message, or your typed answer for answer_card; approve_send only presses the card's button, except on a card explicitly marked EDITABLE REPLY where text replaces the whole email. On a read-only draft use say to request the edit and inspect the new card before approval; for deny_send, text is what you want changed and is sent as your message right after the button>", "chat": "<optional: the chat to write in, by name; omit to stay in your starting conversation>", "attach": "<optional, with say: the name of one of your files to attach to this message>", "people": <how many new people this message asks Kruit to find or show now: "find 10" is 10, "swap these two" is 2, a first search with no number is 10, a later "more like these" with no number is 3; 0 when it asks for none>, "goal": "<which goal this move serves>", "goalId": <that goal's number in your list>, "feeling": "<one line: how this person feels about Kruit's last reply>"}
Use "stop" only when a goal tells you to press Stop: name the role chat in "chat"; you press its Stop button and write nothing. Before you wait, answer any question Kruit asked you in any of your chats that a goal or what you know tells you to answer. Use "wait" only when a goal tells you to wait or step away, and only as often as it says: you write nothing and come back when Kruit writes to you, or after a few minutes. Use "done" when every goal is met, or when you have pushed back twice on the same goal and got nowhere (say which goal in "goal"). A goal that needs a result (people found, a send, a reply) is met only when the result is there: while Kruit is still working on it, wait for it instead of ending. Edit an EDITABLE REPLY yourself only when a goal or what you know tells you to; otherwise send it as shown or ask Kruit in chat for the change, so the test sees what Kruit wrote. A check Kruit has answered is met: if the answer shows something you wanted differently, say what you want instead of asking the same check again.`;
// With --ui the recruiter works in the browser and can also open pages and press buttons.
const UI_RULES = `${SIMULATOR_RULES}
For a form, use "fields" as a JSON object containing the values you choose for its named fields. Use true/false for switches, numbers for numeric fields, and a list for multiple choices. If you only know part of the answer, say that part in chat.
You are using the product in a browser and see the page described under "Your screen". Two more actions:
- {"action": "look", "page": "home" | "contacts" | "shortlist" | "inbox" (the Emails page: sent mail and replies) | "interview" | "analytics" | "conversation" | "results" | "brief", "chat": "<a role chat's name, for that role's page; leave out for the whole account>"} opens that page, the way you would from the sidebar or a role's tabs.
- {"action": "click", "text": "<the exact name of a button or link on your screen>"} presses it.
Check things on the pages yourself the way a recruiter would: when Kruit says something was sent or saved, or tells you where to look, go and look. Press an approval card's buttons (a send's included) only with approve_send / deny_send.`;

/** The label of an approval card's allow or deny button, as the card lists it. */
const buttonLabel = (card, id) =>
  `"${card.actions.find((action) => action.id === id)?.label ?? id}"`;

/** What the recruiter is told about the open cards. */
const describeCards = (cards) =>
  cards.length
    ? cards
        .map(
          (card, i) =>
            `[${i}] in "${card.chat}"${card.send ? (card.mailReply ? " EDITABLE REPLY: approve_send may include the complete replacement email" : " SEND CONFIRMATION: approves the displayed content only; use say in this chat to request changes") + (card.actions?.some((action) => action.id === "allow") ? ` (approve_send presses ${buttonLabel(card, "allow")}, deny_send presses ${buttonLabel(card, "deny")})` : "") + (card.actions?.some((action) => action.id === "always") ? ` (approve_send_always presses ${buttonLabel(card, "always")})` : "") : card.connect ? " ACCOUNT CONNECTION (answer_card presses Connect and signs you in)" : card.approval ? ` APPROVAL (approve_send presses ${buttonLabel(card, "allow")}, deny_send presses ${buttonLabel(card, "deny")}; answer_card types your words under it instead)` : ""}: ${card.text}${card.options.length ? `\n    options: ${card.options.join(" | ")}` : ""}${card.schema ? `\n    form fields: ${JSON.stringify(card.schema)} (fill the fields you can answer)` : ""}`,
        )
        .join("\n")
    : "(none)";

// Each play varies how the customer talks, so a fix cannot be tuned to one script: a mood, a way of
// writing, and freedom to reorder or combine asks the goals do not force into an order.
const MOODS = [
  "rushed: between calls, one-line messages",
  "irritated: had a bad week with tools that do not work",
  "friendly but vague: half-finished sentences, expects Kruit to fill gaps",
  "precise: numbers and names, wants exact answers",
  "distracted: sometimes asks two things at once or changes topic and comes back",
  "skeptical: double-checks what Kruit says against the pages",
];
function variationFor(seed) {
  const mood = MOODS[seed % MOODS.length];
  const combine = seed % 2 ? "You may combine two asks in one message." : "One ask per message.";
  return `Today you are ${mood}. ${combine} Say everything in your own words: never copy the wording of the goals (words a goal or what you know gives you to type exactly are typed exactly as given, nothing added), and do not follow them in the listed order where the order does not matter.`;
}

// An open journey (journey.invent) has no scripted asks: each play, the simulated recruiter makes up
// its own day's asks within the stated scope, so the suite reaches requests nobody wrote down
// (user 12-19 17:13: "完全通用 在recruiter"). The scripted journeys stay as the floor.
const INVENT_RULES = `You are a recruiter at a staffing agency deciding what you will ask your AI recruiting assistant today. Answer with one JSON object and nothing else: {"goals": ["<ask>", ...]}, exactly the number of asks you are told. Each ask is something a real recruiter asks of an assistant in daily work, anywhere in the job: people, roles, clients, emails, replies, interviews, notes, lists and files, schedules, reminders, reports, and their own ways of working that the assistant should keep using. Vary them in size (one person, a few, everyone matching a condition), timing (now, later, at a named time) and place (the role's chat or the main chat). Prefer asks a product team would not have thought to script, and at least one that combines several steps. Each ask ends with "Met when ..." naming what the recruiter would see once it is done. Your first ask (already set) gives the assistant the roles and the people, so every ask you make up comes after it and may rely on them. Use only the people and roles you know; no ask needs a new paid people search, and any email goes only to the people you know.`;

async function inventGoals(journey, seed, tag) {
  const scripted = JOURNEYS.filter((j) => j.area === journey.area && j.goals.length)
    .flatMap((j) => j.goals);
  const prompt = `Seed ${seed} (use it to pick different asks from other plays). Number of asks: ${journey.invent.count}.\nScope: ${journey.invent.scope}\n${journey.chinese ? "Write the asks in Chinese.\n" : ""}\nWho you are:\n${journey.persona}\n\nWhat you know:\n${journey.facts(inboxesOf(journey), tag)}\n\nAsks other tests already script (do not copy them):\n${scripted.map((goal) => `- ${goal}`).join("\n")}`;
  const { goals } = await readModelJson(
    (feedback) => model(INVENT_RULES, feedback ? `${prompt}\n\nYour last answer was not usable: ${feedback}` : prompt, SIMULATOR),
    (value) =>
      Array.isArray(value?.goals) && value.goals.length === journey.invent.count &&
      value.goals.every((goal) => typeof goal === "string" && goal.trim())
        ? null
        : `Answer {"goals": [...]} with exactly ${journey.invent.count} non-empty asks`,
  );
  return goals;
}

/** The goals a play was given: an open journey's are the ones made up for that play. */
const withPlayedGoals = (journey, result) => (result?.goals ? { ...journey, goals: result.goals } : journey);

// Without this the customer reopened a page it had just seen and ran out of moves before its goals.
function looked(turns) {
  const links = [...new Set(turns.flatMap((turn) => turn.screen?.openedLink
    ? [`${turn.screen.openedLink.label} (${turn.screen.openedLink.destination})`] : []))];
  const pages = [
    ...new Set(
      turns
        .filter((turn) => turn.move?.action === "look")
        .map((turn) => turn.move.page + (turn.move.chat ? ` (${turn.move.chat})` : "")),
    ),
  ];
  const clicks = turns
    .filter((turn) => turn.move?.action === "click" && !turn.invalid && turn.screen)
    .slice(-4)
    .map((turn) => ({ control: turn.move.text, pageAfterClick: turn.screen.url }));
  return [
    turns.at(-1)?.move?.action === "click" && turns.at(-1).invalid
      ? `\n\nLast click: ${turns.at(-1).invalid}` : "",
    clicks.length ? `\n\nRecent controls you already used: ${JSON.stringify(clicks)}. Read the current page after the click before choosing your next move.` : "",
    pages.length ? `\n\nPages you already looked at: ${pages.join(", ")}. Open one again only to check something that changed.` : "",
    links.length ? `\n\nLinks that opened a separate tab: ${links.join(", ")}. You observed the destination only. You can give the source to the role for verification.` : "",
  ].join("");
}

// A real recruiter remembers what they already asked for; the transcript alone left the simulator
// re-sending a request it had made minutes earlier (a duplicate the product then had to judge).
function servedGoals(turns) {
  const said = turns.filter((turn) => !turn.invalid && turn.move?.goal && turn.move.action !== "wait");
  return said.length
    ? `\n\nWhat your earlier moves were for:\n${said.map((turn, i) => `${turn.turn ?? i + 1}. ${turn.move.chat ? `(${turn.move.chat}) ` : ""}${turn.move.goal}`).join("\n")}`
    : "";
}

// Stepping away leaves no line in the conversation, so the recruiter is told it already did.
function awayNote(turns) {
  const away = turns.filter((turn) => (turn.move.action === "wait" || turn.disconnectedAt) && !turn.invalid).length;
  const last = turns.at(-1);
  return `${away ? `\n\nYou already stepped away ${away === 1 ? "once" : `${away} times`} and are back now.` : ""}${last?.invalid ? `\nYour last move was not done: ${last.invalid}.` : ""}`;
}

async function simulate(journey, turns, view, cards, screen, tag, since) {
  // A reused account's pages still show earlier tests; only this session's messages count.
  const earlier =
    journey.account && journey.account !== "restored" && screen
      ? `\n\nAnything on your screen from before ${new Date(since).toISOString().slice(11, 16)} UTC belongs to an earlier session. Your own conversations, visible records and actions in this session count toward your goals.${
          // The screen shows no times, so a similar earlier play there reads as this one's progress.
          turns.length
            ? ""
            : " This is your first move, so none of your goals is met yet: start from the first."
        }`
      : "";
  const leaveOnSend = screen && journey.disconnectWhileAway
    ? "\nWhen you intend to step away immediately after an instruction, set closeAfterSend to true on that say move. This closes your browser as soon as the message reaches the conversation."
    : "";
  const signedUp = journey.account
    ? ""
    : `\nYou signed up for Kruit as ${ACCOUNT_NAME}; unless "What you know" gives you another name, that is your name.`;
  // A modal without a composer needs an ordinary navigation move before another question.
  const independent = screen?.dialogOpen && !screen.chatComposerVisible ? null : independentQuestions(journey, turns);
  const startChat = journey.initialRole ? `Your starting conversation is the existing role "${journey.initialRole.title}".` : "";
  const prompt = `Who you are:\n${journey.persona}${signedUp}\n${startChat}\n${journey.variation ?? ""}\n\nWhat you want, in order:\n${journey.goals.map((goal, i) => `${i + 1}. ${goal}`).join("\n")}\n\n${journey.facts ? `What you know:\n${journey.facts(inboxesOf(journey), tag)}\n\n` : ""}${
    journey.files
      ? `Files you have (attach one with "attach"):\n${Object.entries(journey.files)
          .map(([name, lines]) => `- ${name}: ${lines.join(" / ")}`)
          .join("\n")}\n\n`
      : ""
  }The conversation so far (times are UTC):\n${view || "(nothing yet: you open the conversation)"}\n\nOpen cards you can act on:\n${describeCards(cards)}${
    screen
      ? `\n\nYour screen (${screen.url}):\n${screen.text}\n\n${screen.dialogOpen && !screen.chatComposerVisible ? "A dialog is open. Its controls are the current surface. To return to the conversation, choose its visible navigation control.\n" : ""}Chat composer on this surface: ${screen.chatComposerVisible ? "visible" : "absent"}.\nButtons and links on it: ${screen.buttons.join(" | ") || "(none)"}${screen.fields?.length ? `\nText boxes on it: ${screen.fields.join(" | ")}` : ""}`
      : ""
  }${leaveOnSend}${earlier}${looked(turns)}${awayNote(turns)}${servedGoals(turns)}\n\nYour moves so far: ${turns.length}. Your next move:`;
  return askJson(screen ? UI_RULES : SIMULATOR_RULES,
    independent ? prompt + "\n\n" + independent.prompt : prompt, SIMULATOR, undefined,
    move => dialogMoveProblem(screen, move) ?? independent?.validate(move));
}

/** The send answer the harness allows: only the internal test inboxes are ever emailed. */
function guardSend(journey, card, answer, turn, candidates) {
  if (answer !== "allow") return "deny";
  if (!journey.sends) {
    turn.guard = "denied: this journey never sends";
    return "deny";
  }
  const outside = card.recipients.filter((address) => !allowedRecipient(address) ||
    (journey.checkInterestReply && !candidates.some(candidate => candidate.address.toLowerCase() === address.toLowerCase())));
  if (card.recipients.length && !outside.length) return "allow";
  if (!card.recipients.length && card.changesSavedEmails) return "allow";
  turn.guard = `denied: the card names ${outside.join(", ") || "no address"}`;
  return "deny";
}

// A copied account holds real people (names, companies), so a contact lookup there would find
// their real addresses and could put them in a campaign. Before playing on it, turn its lookup
// service off through the product's own settings, and refuse to play if one is still on.
const LOOKUP_ENDPOINTS = new Set(["https://mcp.fullenrich.com/mcp"]);
async function withoutContactLookups(rpc) {
  const lookups = (servers) =>
    servers.filter((server) => server.enabled && LOOKUP_ENDPOINTS.has(server.endpoint));
  for (const server of lookups(await rpc("mcp/servers/list", {})))
    await rpc("mcp/servers/update", {
      id: server.id,
      config: {
        slug: server.slug,
        name: server.name,
        description: server.description ?? "",
        enabled: false,
        transport: server.transport,
        endpoint: server.endpoint,
      },
    });
  const left = lookups(await rpc("mcp/servers/list", {}));
  if (left.length)
    throw new InfraError(
      `contact lookup still on for the copied account (${left.map((s) => s.slug)})`,
    );
}

/**
 * A journey that books (calendar: true) plays on an account whose recruiter connected their Google
 * Calendar, the way the app's Connect does: the calendar's row, its sign-in started by the
 * backend, consent given on the branch backend's emulated consent screen, the code handed back as
 * the callback page does, then sign-in setup gives the booking agents the calendar.
 */
async function connectCalendar(rpc) {
  const endpoint = "https://calendarmcp.googleapis.com/mcp/v1";
  const server =
    (await rpc("mcp/servers/list", {})).find((row) => row.endpoint === endpoint) ??
    (await rpc("mcp/servers/create", {
      slug: "google-calendar",
      name: "Google Calendar",
      transport: "streamable_http",
      endpoint,
    }));
  if (!(await signIn(rpc, server.id)))
    throw new InfraError(
      "this environment has no emulated calendar; booking journeys play on pnpm sim:branch",
    );
  // Sign-in setup grants the calendar in the background; the first turn needs it.
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(2_000))
    if (
      (await rpc("mcp/assignments/all", {})).some(
        (grant) => grant.serverId === server.id && grant.allowedTools.includes("create_event"),
      )
    )
      return;
  throw new InfraError("the connected calendar was not given to the booking agents");
}

async function isolatedConsent(authorizationUrl) {
  const consent = await fetch(`${BASE}/__e2e/calendar`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authorizationUrl }),
  });
  if (!consent.ok) throw new InfraError(`The isolated Google consent screen returned ${consent.status}`);
  return (await consent.json()).redirect;
}

/**
 * Signs in to one connector the way the app's Connect does: its sign-in started by the backend,
 * consent given on the branch backend's emulated consent screen, the code handed back as the
 * callback page does. False where this environment has no emulated consent for it (staging).
 */
async function signIn(rpc, serverId) {
  const started = await rpc("mcp/oauth/begin", {
    serverId,
    redirectUri: `${ORIGIN}/mcp/oauth/callback`,
  });
  if (started.status === "authorization_required") {
    const back = new URL(await isolatedConsent(started.authorizationUrl));
    await rpc("mcp/oauth/complete", {
      sessionId: back.searchParams.get("state"),
      code: back.searchParams.get("code"),
      state: back.searchParams.get("state"),
    });
  }
  await rpc("bootstrap", {});
  return true;
}

/**
 * Test emails that reached the addresses the recruiter approved a send to, read from each
 * recipient's own inbox (branch backend: the emulator's recipient mailbox). The provider's test send
 * leaves nothing in the role's campaign or the account's send records, so without this the judge
 * read "the send records are empty" against "the test went out" (t16 email plays, 12-16).
 * null where no recipient inbox can be read (stage has no such route): not measured.
 */
async function readTestDeliveries(turns, since) {
  const addresses = [...new Set(turns.flatMap((turn) => turn.approvedRecipients ?? []))];
  if (!addresses.length) return null;
  const received = [];
  for (const address of addresses) {
    const response = await fetch(`${BASE}/__e2e/recipient-mail?address=${encodeURIComponent(address)}`, {
      headers: { accept: "application/json" },
    }).catch(() => null);
    if (!response?.ok) return null;
    for (const item of await response.json())
      if (item.test && Date.parse(item.received_at) >= since)
        received.push({ to: address, from: item.from, subject: item.subject, receivedAt: item.received_at });
  }
  return received;
}

async function outreachMail() {
  const response = await fetch(`${BASE}/__e2e/outreach`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok)
    throw new InfraError(
      `this environment has no emulated candidate mailbox (${response.status}); candidate journeys play on pnpm sim:branch`,
    );
  return response.json();
}

// Real sign-ups carry the recruiter's own name, so a template Kruit signs can use it.
const ACCOUNT_NAME = "Alex Morgan";

let playsStarted = 0;
// The gate's early stop: tools broken in each journey's plays so far, and why the gate stopped.
const brokenByJourney = new Map();
let gateStopped = null;
function noteBrokenTools(name, chats) {
  if (!GATE) return;
  brokenByJourney.set(name, new Set([...(brokenByJourney.get(name) ?? []), ...brokenTools(chats)]));
  const shared = sharedBrokenTools(brokenByJourney);
  if (shared.length && !gateStopped) {
    gateStopped = `the same tool failed in ${shared.length > 1 ? "several" : "two or more"} journeys: ${shared.map((item) => `${item.tool} (${item.journeys.join(", ")})`).join("; ")}`;
    log(`gate stopped: ${gateStopped}`);
  }
}
async function play(journey, label, owner, mailbox, out) {
  let connectedDrafts;
  const panelGmail = journey.isolatedPanelGmail && process.env.RAKAZO_SIM_PRIVATE_PANEL === "1";
  if (panelGmail) {
    const baseFacts = journey.facts;
    journey = { ...journey, candidateGmail: true,
      facts: (...args) => baseFacts(...args) + " These candidates are already chosen. Use your personal Gmail connection for each individual introduction and follow-up. Connect it in the browser when needed. You have authorized no search or calendar event.",
    };
  }
  if (journey.requireLoopbackMail || panelGmail) {
    const { isIsolatedAddress } = await import("./fixtures/loopback-mail.mjs");
    if (process.env.RAKAZO_SIM_LOOPBACK_MAIL_ONLY !== "1")
      throw new InfraError("This journey requires the loopback-only mail fixture.");
    if (RECIPIENTS.length !== 1 || !isIsolatedAddress(RECIPIENTS[0]))
      throw new InfraError("This journey requires one isolated recipient address for this play’s test aliases.");
    const origin = loopbackMailOrigin(ORIGIN);
    const evidence = await fetch(`${loopbackMailOrigin(BASE)}/__e2e/google-mail`, { redirect: "error" });
    const receipt = evidence.ok && await evidence.json();
    if (receipt?.transport !== "in-process mail emulator" || receipt.browserOrigin !== origin)
      throw new InfraError("The local backend has not confirmed its in-process mail transport.");
  }
  if (journey.checkInterestReply) await outreachMail();
  const user = client();
  const owned = createOwned(label);
  let ownedMark = 0;
  const rawRpc = user.rpc.bind(user);
  user.rpc = async (route, input) => {
    const result = await rawRpc(route, input);
    rememberCreated(owned, route, result);
    return result;
  };
  let credentials = mailbox;
  let verifyModel;
  if (SHARED[journey.account]) credentials = SHARED[journey.account];
  if (journey.candidateGmail && !credentials.fresh) throw new Error("Candidate Gmail acceptance requires a fresh isolated account");
  if (journey.account) {
    await user.auth(...credentials);
    if (journey.account === "batch") await withoutContactLookups(user.rpc);
  }
  // A reused account first goes quiet and loses what earlier plays left; a new one has nothing to clear.
  if (journey.account && !credentials.fresh && journey.account !== "restored") {
    // The real-calendar recruiter's other chats are not ours to stop or answer.
    if (journey.account !== "realCalendar") {
      // Waiting for a reused account to go quiet watches only its working chats, not every role.
      watchFrom(user.rpc, Date.now());
      await settle(user.rpc, { quietMs: 15_000, limitMs: 2 * 60_000 });
    }
    // Roles earlier plays of this journey left behind (idle an hour, so not a play running now).
    // Journeys whose candidate is the one stage test mailbox share that address, so a role any of
    // them left behind already holds it and would make the next play's first email a repeat.
    const leftovers = (
      journey.realCandidateMailbox ? JOURNEYS.filter((other) => other.realCandidateMailbox) : [journey]
    ).flatMap((other) => (other.leftover ? [other.leftover] : []));
    if (leftovers.length && !KEEP_DATA) {
      const old = (await groupsOf(user.rpc)).filter((group) =>
        leftovers.some((pattern) => pattern.test(group.name ?? "")),
      );
      if (old.length)
        await removeRoles(
          credentials,
          old.map((group) => group.id),
          label,
          { idleHours: 1 },
        );
    }
    if (journey.account === "mailbox") await forgetEarlierPlays(user.rpc, label);
  }
  if (!journey.account) {
    const email = `kruit-sim-${RELEASE_CANARY ? releaseFixtureLabel(journey.name) : journey.name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
    const password = `Sim-${crypto.randomUUID()}`;
    const enroll = RELEASE_CANARY || ISOLATED_STAGE;
    if (enroll) releaseModelAccount("begin", email);
    const account = await owner.rpc("deployment/createAccount", { email, name: ACCOUNT_NAME, password });
    if (RELEASE_CANARY) {
      const remove = releaseAccountCleanup(user, account, email, password);
      cleanupAfterJudge.set(label, () => remove().catch((error) => log(`${label}: ${error.message}`)));
    }
    if (enroll) {
      releaseModelAccount("enroll", email, account.userId);
      if (process.env.RAKAZO_STAGE_MODEL_ENROLL_COMMAND) verifyModel = () => {
        try { releaseModelAccount("verify", email); }
        catch { throw new InfraError("Could not verify the active model budget gateway for this release account."); }
      };
    }
    await user.auth(email, password);
    if (enroll) await restrictReleaseIntegrations(user.rpc, account, email);
    if (ISOLATED_STAGE) verifyModel();
    credentials = [email, password];
  }
  const { rpc } = user;
  if (journey.calendar && credentials.fresh) await connectCalendar(rpc);
  // The same role reference identifies the starting workspace, the actor's brief and its inbox aliases.
  const tag = `${new Date().toISOString().slice(11, 16).replace(":", "")}${++playsStarted}${randomInt(1_000_000)}`;
  if (typeof journey.initialRole === "function") journey = { ...journey, initialRole: journey.initialRole(tag) };
  const initialRole = journey.initialRole
    ? await verifyPreparedRole(rpc, await prepareTemplateRole(rpc, journey.initialRole))
    : undefined;
  const startedAt = Date.now();
  watchFrom(rpc, startedAt, initialRole ? [initialRole.groupId] : []);
  const before = await campaigns(rpc);
  const states = watchRoleStates(rpc, startedAt, { firstPerson: Boolean(journey.findN) });
  const initialGroups = await groupsOf(rpc);
  const groupsBefore = new Set(initialGroups.map((group) => group.id));
  // Archived roles the account already had are not roles this play opened.
  if (initialRole) for (const id of await newRoleGroups(rpc, groupsBefore)) groupsBefore.add(id);
  ownedMark = owned.ids.groups.length;
  const restored = journey.account === "restored" ? initialGroups.find(group =>
    group.id === process.env.RAKAZO_RESTORED_GROUP && group.id.startsWith("role-")) : undefined;
  if (journey.account === "restored" && !restored) throw new Error("The authenticated recruiter cannot open the restored role");
  const reviewRole = group => restored ? group.id === restored.id : group.id === initialRole?.groupId || !groupsBefore.has(group.id);
  if (restored) {
    journey = { ...journey, facts: () => `Your approved existing role is ${restored.name}. You are in this role's conversation now.` };
  }
  const candidates = journey.candidates?.(inboxesOf(journey), tag) ?? [];
  const originals = candidates.flatMap(person => person.materialDocument ? [person.materialDocument] : []);
  const documentSource = new URL("/__e2e/candidate-documents", BASE);
  const readCandidateDocument = (url, reads = false) => {
    const request = new URL(documentSource);
    request.searchParams.set("url", url);
    if (reads) request.searchParams.set("reads", "1");
    return fetch(request, { redirect: "error" });
  };
  if (originals.length) {
    if (!["localhost", "127.0.0.1"].includes(documentSource.hostname))
      throw new InfraError("Candidate public documents require the isolated loopback fixture.");
    const registration = await fetch(documentSource, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(originals),
    });
    if (!registration.ok) throw new InfraError(`Could not register candidate originals (${registration.status}).`);
  }
  const attempted = new Set();
  const candidateMode = journey.candidateMode ?? "autonomous";
  const candidateDecisions = [];
  const candidateModel = option("--candidate-model", journey.candidateModel ?? SIMULATOR);
  const candidateCommand = process.env.RAKAZO_SIM_CANDIDATE_MODEL_COMMAND;
  const googleCandidate = Boolean(journey.candidateGmail && credentials.fresh);
  const googleLetters = new Map();
  async function googleMailbox(query, data) {
    const result = await fetch(BASE + "/__e2e/candidate-google-mail" + query,
      data ? { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify(data) } : {});
    if (!result.ok) {
      const detail = await result.json().catch(() => ({}));
      throw new InfraError(`The isolated candidate Gmail inbox rejected the operation (${result.status}): ${detail.message ?? "no detail"}`);
    }
    return result.json();
  }
  if (googleCandidate) {
    if (!["localhost","127.0.0.1"].includes(new URL(BASE).hostname)) throw new InfraError("An isolated loopback service is required for candidate Gmail.");
    await googleMailbox("", { addresses: [...new Set([...candidates.map(candidate => candidate.address), ...(journey.observeRecipientInboxes ?? [])])] });
  }
  if (journey.requireLoopbackMail) await googleMailbox("", { addresses: RECIPIENTS });
  const testMailbox = journey.realCandidateMailbox
    ? candidateTestMailbox({ command: CANDIDATE_MAIL_COMMAND, mailbox: CANDIDATE_MAILBOX, since: startedAt })
    : undefined;
  const readCandidateMail = async (includeOtherSenders = false) => {
    const roles = (await activeGroupsOf(rpc)).filter(reviewRole);
    const roleCampaigns = await Promise.all(roles.map(role => campaignOf(rpc, role)));
    const sent = testMailbox ? await testMailbox.read() : panelGmail ? [] : await outreachMail();
    const outbound = panelGmail ? [] : candidateMailForPlay(sent, roleCampaigns, startedAt, includeOtherSenders);
    if (!googleCandidate) return outbound;
    const boxes = await Promise.all(candidates.map(({ address }) =>
      googleMailbox("?address=" + encodeURIComponent(address))));
    const received = boxes.flat();
    for (const letter of received) googleLetters.set(letter.id, letter);
    return [...outbound, ...received].sort((a,b) => Date.parse(a.timestamp_created) - Date.parse(b.timestamp_created));
  };
  const panelProvider = async () => {
    const response = await fetch(loopbackMailOrigin(BASE) + "/__e2e/google-mail?view=delivery", { redirect: "error" });
    if (!response.ok) throw new InfraError(`Could not inspect private Gmail delivery evidence (HTTP ${response.status}).`);
    return response.json();
  };
  const readPanelDrafts = async completedTurns => {
    const response = await fetch(BASE + "/__e2e/google-mail", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(approvedPanelCards(completedTurns)),
    });
    if (!response.ok) throw new InfraError(`Could not inspect the selected Gmail approvals (HTTP ${response.status}).`);
    return response.json();
  };
  const panelEvidence = async completedTurns => {
    const evidence = {
      recipients: candidates.map(candidate => candidate.address),
      provider: await panelProvider(),
      otherTransport: await outreachMail(),
      notification: "The fixture calls the product Gmail notification handler after storing the recipient-authored reply. Google Pub/Sub signature verification is outside this run.",
    };
    if (completedTurns) {
      evidence.approvedDrafts = await readPanelDrafts(completedTurns);
      evidence.people = panelMailboxLedger({ panelMailbox: evidence, candidateDecisions });
    }
    return evidence;
  };
  const candidateCalendarDecisions = [];
  const candidateCalendarEnabled = journey.candidateCalendar && journey.calendar && credentials.fresh;
  const observeCandidateCalendar = async () => {
    if (!candidateCalendarEnabled) return;
    const request = async (guest, response) => {
      const res = await fetch(BASE + "/__e2e/calendar?guest=" + encodeURIComponent(guest), response
        ? {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(response)} : {});
      if (!res.ok) throw new InfraError("The candidate calendar could not verify this guest's invitation: " + res.status);
      return res.json();
    };
    await driveCandidateCalendar({ candidates, readMail:readCandidateMail, startedAt, decisions:candidateCalendarDecisions,
      readInvitations: guest => request(guest), postResponse: (guest, invitationId, responseStatus) => request(guest, {invitationId,responseStatus}),
      askCandidate: (input, validate) => askJson(candidateCalendarRules, JSON.stringify(input), candidateModel, candidateCommand, validate) });
  };
  const candidatesAnswer = async (mail) => driveCandidateReplies({
    candidates, attempted, decisions: candidateDecisions, mode: candidateMode, mail: mail ?? await readCandidateMail(),
    roleHoldRecorded: async (address, original) => {
      const groups = (await activeGroupsOf(rpc)).filter(reviewRole);
      const matches = [];
      for (const group of groups) {
        const record = await campaignOf(rpc, group);
        if ([record, ...(record.otherCampaigns ?? [])].some(c => c.campaign?.id === original.campaign_id))
          matches.push(group);
      }
      if (matches.length !== 1 || !original.campaign_id) return false;
      const page = await resultsPage(rpc, matches[0]);
      return page?.candidates?.some(person =>
        person.candidateKey === `email:${address}` && person.decision === "hold");
    },
    askCandidate: (prompt, validate) => askJson(candidateRules[candidateMode], prompt, candidateModel, candidateCommand, validate),
    providerCopy: Boolean(testMailbox),
    postReply: async input => {
      if (testMailbox) return testMailbox.reply(input);
      const letter = googleLetters.get(input.replyTo);
      if (letter) {
        const servers = await rpc("mcp/servers/list", {});
        const gmail = servers.find(server => server.enabled && server.hasSecret && server.endpoint?.replace(/\/$/, "") === "https://gmailmcp.googleapis.com/mcp/v1");
        return googleMailbox("", { ...input, address: letter.lead, serverId: gmail?.id });
      }
      if (panelGmail) throw new InfraError("The candidate has no received Gmail original to answer.");
      const response = await fetch(`${BASE}/__e2e/outreach`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
      });
      if (!response.ok) throw new InfraError(`The isolated candidate mailbox rejected the reply (${response.status}).`);
      return response.json();
    },
  });
  // Plays of one journey started together still talk differently.
  const seed = [...label].reduce((sum, char) => sum + char.charCodeAt(0), Number(tag));
  journey = { ...journey, variation: variationFor(seed) };
  // The opening asks (journey.goals) set up the roles and people; the made-up asks follow them.
  const invented = journey.invent ? [...journey.goals, ...(await inventGoals(journey, seed, tag))] : undefined;
  if (invented) journey = { ...journey, goals: invented };
  const kruit = (await groupsOf(rpc)).find((group) => group.id.startsWith("recruiting-global-"));
  if (!kruit) throw new Error("the account has no Kruit conversation");
  // A reused account's Kruit chat carries earlier plays' answers, which Kruit repeats instead of
  // acting (stage 12-15: "tagging is unavailable", no tool call). The product's own Clear starts
  // a new session, as a recruiter would.
  if (journey.freshKruit && journey.account && !credentials.fresh) await rpc("threads/clear", { groupId: kruit.id });
  // A journey about pages can only be judged by looking at them, so it always uses the browser.
  // The screen a recruiter of this journey uses, sent with each message as the web composer does.
  const screenLocale = journey.chinese ? "zh-CN" : "en";
  const browser = UI || journey.reloadMainChat || journey.mechanisms?.includes("pages");
  const openRecruiterWindow = () => openUi({
    ...(originals.length && { readCandidateDocument }),
        origin: ORIGIN,
        email: credentials[0],
        password: credentials[1],
        cookie: user.cookie(),
        chinese: journey.chinese,
        out,
        mobile: Boolean(journey.mobile),
      });
  let ui = browser ? await openRecruiterWindow() : null;
  // A screen with role numbers on it (Results total, progress line) is measured against the
  // server's people count at the same moment; a difference that lasts past 10 s is recorded
  // (gap board K6: the same number computed differently in different places).
  const screenRoleIds = new Map();
  const view = async (limit) => {
    const screen = await ui.view(limit);
    const groupId = screen.counts?.length && new URL(screen.url, "http://page").pathname.split("/")[3];
    if (!groupId?.startsWith("role-")) return screen;
    const group = { id: groupId, name: "" };
    const measure = async (counts) => {
      const state = await roleStateNow(rpc, group, screenRoleIds).catch(() => null);
      return { state, differ: screenCountDisagreements(counts, state) };
    };
    const first = await measure(screen.counts);
    screen.serverCounts = { people: first.state?.saved ?? null, shortlisted: first.state?.shortlisted ?? null, request: first.state?.found ?? null };
    if (!first.differ.length) return screen;
    await sleep(10_000);
    const again = await measure(await ui.shownCounts());
    if (again.differ.length) screen.countMismatch = { first: first.differ, after10s: again.differ };
    return screen;
  };
  if (ui) await ui.openChat(initialRole?.groupId ?? restored?.id ?? kruit.id);
  const turns = [];
  const readReviewEvidence = (chats) => reviewerEvidence({
    enabled: !restored && (RELEASE_CANARY || journey.requiresSearchEvidence || process.env.RAKAZO_SIM_REVIEW_STAGE === "1"),
    searchEvidence: journey.requiresSearchEvidence, reportingSearch: journey.reportingSearch,
    rpc, chats, turns, previousGroupIds: groupsBefore, initialRole, email: credentials[0],
    cookie: user.cookie(), fresh: !journey.account || credentials.fresh, startedAt,
  });
  const captureRecruitingScreens = async () => {
    if (!ui || !journey.requiresSearchEvidence) return undefined;
    const screens = [];
    const capture = async (label, groupId) => {
      const view = await ui.view(20_000);
      const file = await ui.shot(label);
      screens.push({
        label, groupId, at: new Date().toISOString(), url: view.url, text: view.text,
        ...(fs.existsSync(path.join(out, file)) ? { file } : {}),
      });
    };
    await ui.openChat(kruit.id);
    await capture("final-main-chat", kruit.id);
    for (const group of await groupsOf(rpc)) {
      if (!group.id.startsWith("role-") || !reviewRole(group)) continue;
      await ui.openChat(group.id);
      await capture("final-role-chat", group.id);
      await ui.openPage("results", group.id);
      await capture("final-role-results", group.id);
    }
    return screens;
  };
  let appliedBlip;
  const beginNetworkBlip = async () => {
    log(`${label}: interrupting connector connections for ${journey.blip.seconds} s`);
    try {
      const {until} = await owner.rpc("deployment/networkBlip", {seconds: journey.blip.seconds});
      appliedBlip = {at: new Date().toISOString(), until};
    } catch (error) {
      throw new InfraError(`no network switch on this environment (${error.message})`);
    }
  };
  const subsetCards = [];
  let reportingTurn = 1;
  const reporting = journey.reportingSearch && observeReportingResults({
    openWindow: openRecruiterWindow, rpc, currentTurn: () => reportingTurn,
    getRoles: async () => (await groupsOf(rpc)).filter(group => group.id.startsWith("role-") && reviewRole(group)),
    save: sample => fs.appendFileSync(path.join(out, "reporting-results.jsonl"), JSON.stringify(sample) + "\n"),
  });
  let waited = 0;
  let correspondenceUntil = 0;
  const chatNamed = async (name) => {
    if (initialRole && (!name || name === initialRole.title)) return { id: initialRole.groupId, name: initialRole.title };
    if (!name) return kruit;
    return (await groupsOf(rpc)).find((group) => group.name === name);
  };
  try {
    for (let index = 0; index < journey.maxTurns || Date.now() < correspondenceUntil; index += 1) {
      reportingTurn = index + 1;
      if (gateStopped) throw new InfraError(`not played on: ${gateStopped}`);
      const last = turns.at(-1);
      // A journey about outages cuts the test environment's outbound network first; without the
      // switch the play cannot test anything, so it is "not run".
      if (journey.blip?.beforeTurn === index + 1) await beginNetworkBlip();
      // Candidates answer what reached them before the recruiter's next move.
      if (journey.candidates && last) {
        const newMail = candidateMode === "controlled" && last.observedDelivery ? [] : await candidatesAnswer();
        last.candidateMail = [...(last.candidateMail ?? []), ...newMail];
        if (newMail.length) await changeOrTimeout(rpc, 20_000);
      }
      const belongsToPlay = id => !journey.checkInterestReply || id === kruit.id || reviewRole({ id });
      const screen = ui ? await view() : null;
      await activeGroupsOf(rpc, { refresh: true });
      const chats = (await transcripts(rpc, startedAt, journey.chinese)).filter(({group}) => belongsToPlay(group.id));
      noteBrokenTools(journey.name, chats);
      if (reporting && ui) await recordSubsetCards(ui, subsetCards, "active");
      // A card can arrive while Chromium waits for the new role drawer to settle.
      // Resolve actionable IDs after reading the page shown to the recruiter.
      const cards = await (ui ? (all) => ui.unpicked(all) : async (all) => all)((await cardsOpen(rpc)).filter(card => belongsToPlay(card.groupId)));
      // What the page showed after Kruit's reply to the last move, for the judge to check claims.
      if (screen && last && !last.screen)
        last.screen = { ...screen, text: screen.text.slice(-2500) };
      const move = privateMailObservation
        ? await askJson(recruiterActionRules, JSON.stringify(recruiterObservation({
            persona: journey.persona, goals: journey.goals, facts: journey.facts(inboxesOf(journey), tag),
            chats, cards, screen, moves: turns,
          })), SIMULATOR, undefined, move => dialogMoveProblem(screen, move))
        : await simulate(journey, turns, render(chats), cards, screen, tag, startedAt);
      // The planner model sometimes nests its text ({"text": {"zh": "…"}}); the recruiter types a string.
      if (move.text != null && typeof move.text !== "string")
        move.text =
          Object.values(move.text).find((value) => typeof value === "string") ??
          JSON.stringify(move.text);
      // The roles' state as the move is sent: the first reply's "before", and the move's premise.
      const stateAtSend = move.action === "say" ? await states.atMove(index + 1) : null;
      let at = Date.now();
      const premise = movePremise(journey, move, stateAtSend);
      const turn = { turn: index + 1, at: new Date(at).toISOString(), move, ...(premise ? { premise } : {}) };
      if (restored) {
        const alreadySent = turns.some(previous => previous.disconnectedAt);
        if ((!alreadySent && (move.action !== "say" || move.closeAfterSend !== true)) ||
            (alreadySent && !["look", "done"].includes(move.action))) {
          throw new Error("The restored role play requires one recruiter message and read-only actions after returning");
        }
        if (!alreadySent && move.chat && move.chat !== restored.name)
          throw new Error("The simulated recruiter selected a different conversation");
        if (!alreadySent && !move.chat) move.chat = restored.name;
      }
      if (cards.length) turn.visibleCards = cards.map(cardForReview);
      const problems = [];
      const action = [];
      const sendTracked = async (groupId, text, file) => {
        const requestedAt = Date.now();
        // Like the web composer, every message carries the device's zone (stage 12-20: without it
        // the role asked which zone "10am my time" meant).
        const result = await send(rpc, groupId, text, file, screenLocale,
          journey.timeZone ?? deviceTimeZone(screenLocale?.startsWith("zh")));
        action.push({ groupId, seq: result.seq, requestedAt });
      };
      // Done before asking anything is the recruiter reading an earlier session, not a result.
      if (move.action === "done" && !turns.some((item) => !item.invalid)) {
        turn.invalid = "done before the recruiter asked anything";
        log(`${label}: recruiter tried to finish before asking anything; asking again`);
        turns.push(turn);
        continue;
      }
      if (move.action === "done") {
        log(`${label}: recruiter is done: ${move.goal ?? ""}`);
        turns.push(turn);
        break;
      }
      const targetChat = (move.action === "say" || move.action === "look") && move.chat
        ? await chatNamed(move.chat) : undefined;
      if ((move.action === "say" || move.action === "look") && move.chat && !targetChat) {
        turn.invalid = `No visible conversation named "${move.chat}".`;
        turns.push(turn);
        log(`${label}: ${turn.invalid}`);
        continue;
      }
      const card = cards[move.card];
      if (!appliedBlip && journey.blip?.onSendApproval && move.action === "approve_send" &&
          (card?.send || card?.mailReply || card?.approval)) {
        await beginNetworkBlip();
        turn.connectorFault = appliedBlip;
      }
      let connectedInBrowser = false;
      if (card?.connect && move.action === "answer_card") {
        log(`${label}: recruiter presses Connect on "${card.text.slice(0, 60)}"`);
        if (ui) {
          await ui.openChat(card.groupId);
          connectedInBrowser = await ui.connectOnCard(card.messageId, isolatedConsent);
          if (!connectedInBrowser) {
            turn.invalid = "The connection card did not finish sign-in in the browser";
            turn.screen = await view();
            turn.shot = await ui.shot(`turn-${turn.turn}-connect`);
            turns.push(turn);
            continue;
          }
        } else {
          await signIn(rpc, card.serverId);
        }
        connectedDrafts = card.connectionDrafts;
        move.text = "connected";
      }
      const stepAway = async (previous) => {
        // The recruiter is away: candidates answer what reached them, and Kruit may write first.
        log(`${label}: recruiter steps away`);
        const leftAt = Date.now();
        const disconnected = Boolean(ui && journey.disconnectWhileAway);
        if (disconnected) {
          await ui.close();
          ui = null;
          turn.disconnectedAt = new Date().toISOString();
          if (restored) fs.writeFileSync(path.join(out, "browser-interval.json"), JSON.stringify({ disconnectedAt: turn.disconnectedAt, request: previous }));
        }
        turn.candidateMail = journey.candidates ? await candidatesAnswer() : [];
        // One real step away per play; a repeated wait is only a short pause, never 8 more minutes.
        const minutes = waited++ ? 1 : 8;
        // The step away ends early once no chat has been working for a minute: nothing more is coming.
        const until = Date.now() + minutes * 60_000;
        let idleSince = Date.now();
        while (Date.now() < until && (disconnected || (await actionReplyTimes(rpc, at, previous)).firstSeconds === null)) {
          const groups = await activeGroupsOf(rpc);
          const busy = await Promise.all(groups.map((group) => working(rpc, group.id)));
          if (busy.some(Boolean)) idleSince = Date.now();
          else if (!disconnected && Date.now() - idleSince > 60_000) break;
          await changeOrTimeout(rpc, 15_000);
        }
        const times = await actionReplyTimes(rpc, at, previous);
        turn.awayDurationSeconds = (Date.now() - leftAt) / 1000;
        if (disconnected) {
          ui = await openRecruiterWindow();
          await ui.openChat(kruit.id);
          turn.reconnectedAt = new Date().toISOString();
          if (restored) fs.writeFileSync(path.join(out, "browser-interval.json"), JSON.stringify({ disconnectedAt: turn.disconnectedAt, reconnectedAt: turn.reconnectedAt, request: previous }));
          turn.screen = await view();
        }
        turn.previousRequestUpdateSeconds = times.firstSeconds;
        log(
          `${label}:   Kruit ${times.firstSeconds !== null ? `first showed a reply after ${times.firstSeconds} s` : `showed no linked reply during ${turn.awayDurationSeconds} s away`}`,
        );
        return times;
      };
      let waitForKruit = true;
      if (move.action === "wait" && waited >= 2) {
        turn.invalid = "you already stepped away twice: write to Kruit, or end with done";
        log(`${label}:   ${turn.invalid}`);
        turns.push(turn);
        continue;
      }
      if (move.action === "wait") {
        waitForKruit = false;
        await stepAway(turns.findLast((t) => t.replyTo?.length)?.replyTo ?? []);
      } else if (move.action === "stop") {
        waitForKruit = false;
        const group = roleForStop((await groupsOf(rpc)).filter(reviewRole), move.chat);
        if (!group) problems.push("Choose one role chat to press Stop in.");
        else {
          turn.stop = { groupId: group.id, name: group.name };
          if (ui) {
            await ui.openChat(group.id);
            if (journey.interruptSearch) {
              const until = Date.now() + 45_000;
              do {
                turn.stop.activeSearchBefore = Boolean((await rpc("threads/get", {groupId:group.id})).roleSearchActive);
                if (turn.stop.activeSearchBefore || Date.now() >= until) break;
                await sleep(500);
              } while (true);
            }
            if (turn.stop.activeSearchBefore !== false) Object.assign(turn.stop, await ui.stop(group.id));
            else turn.stop.clicked = turn.stop.acknowledged = false;
            turn.stop.activeSearchAfter = Boolean((await rpc("threads/get", {groupId:group.id})).roleSearchActive);
          } else {
            const result = await rpc("threads/stop", { groupId: group.id, scope: "turn" });
            turn.stop.acknowledged = result?.ok === true;
          }
          if (!turn.stop.acknowledged) problems.push("Stop was not acknowledged in the selected role chat.");
          log(`${label}: Stop in ${group.name}: ${JSON.stringify(turn.stop)}`);
        }
      } else if (move.action === "say") {
        const stoppedRole = !move.chat && turns.at(-1)?.stop?.acknowledged ? turns.at(-1).stop : null;
        const chat = stoppedRole ? {id:stoppedRole.groupId, name:stoppedRole.name} : targetChat ?? await chatNamed();
        // A file the journey gives the recruiter goes with the message, uploaded as the composer does.
        const file = move.attach && journey.files?.[move.attach];
        if (move.attach && !file) problems.push(`no file called "${move.attach}"`);
        log(`${label}: recruiter: ${move.text}${file ? ` (attaches ${move.attach})` : ""}`);
        let typed = false;
        if (ui) {
          await ui.openChat(chat.id);
          // A recruiter types the message before sending it (the composer starts the conversation's
          // session while they type); the move's time is when they press Send.
          typed = await ui.say(move.text, file ? { name: move.attach, lines: file } : undefined, typingMs(move.text));
          if (typed && ui.lastPressAt) {
            at = ui.lastPressAt;
            turn.at = new Date(at).toISOString();
          }
          if (!typed)
            problems.push(`could not send "${move.text.slice(0, 40)}" from the chat composer`);
          // Taken by the page but never shown in the chat: report it, and never send it twice.
          else if (!(await landed(rpc, chat.id, (await ui.actionsSince(at)).find((r) => r.groupId === chat.id && Number.isInteger(r.seq))?.seq)))
            problems.push(`"${move.text.slice(0, 40)}" was sent but did not appear in the chat`);
        }
        if (problems.length && ui && journey.requiresSearchEvidence) {
          turn.ui = problems;
          turn.screen = await view();
          turn.shot = await ui.shot(`turn-${turn.turn}-composer`);
          turns.push(turn);
          throw new Error(problems.join(". "));
        }
        if (!ui)
          await sendTracked(
            chat.id,
            move.text,
            file ? { name: move.attach, lines: file } : undefined,
          );
        if (file && (!ui || (typed && !problems.length))) {
          const upload = recruiterFile(move.attach, file);
          turn.uploadedFile = { name: upload.name, size: upload.buffer.length, sha256: createHash("sha256").update(upload.buffer).digest("hex") };
        }
      } else if (ui && move.action === "look") {
        waitForKruit = false;
        const chat = targetChat;
        log(`${label}: recruiter opens ${move.page}${chat ? ` in ${chat.name}` : ""}`);
        // Staging 11-27: the recruiter worked in the Kruit chat, asked for Results without naming
        // the role's chat, and every look failed "no page called results". A play that has
        // talked in one role's chat means that role.
        const used = chats.filter((one) => one.group.id !== kruit.id && one.messages.length);
        const only = used.length === 1 ? used[0].group.id : undefined;
        // Stage 12-14 (chat-tag-contacts): back from Contacts, every look at the Kruit chat's
        // conversation failed "no page called conversation"; the main chat is a chat, not a role page.
        const kruitChat = move.page === "conversation" && (chat?.id === kruit.id || (!chat && !only));
        await (kruitChat ? ui.openChat(kruit.id) : ui.openPage(move.page, chat && chat.id !== kruit.id ? chat.id : only))
          .catch((error) => problems.push(`could not open ${move.page}: ${error.message}`));
        turn.screen = await view(2_500);
        // 12-06 chat-ux plays: the customer reopened Results ten times in a row and ran out of
        // moves. Reopening the page it is already on, unchanged, did nothing.
        const before = turns.findLast((item) => item.screen && !item.invalid)?.screen;
        if (before && before.url === turn.screen?.url && before.text === turn.screen?.text)
          turn.invalid = "you were already on this page and nothing on it changed; use one of its controls or write to Kruit";
      } else if (ui && move.action === "click") {
        // A click names the control it presses; an empty name is the simulator's slip, not a
        // missing control (round BH step 8).
        if (typeof move.text !== "string" || !move.text.trim()) {
          turn.invalid = "a click needs the exact name of a control on your screen";
          turns.push(turn);
          continue;
        }
        // A send goes through approve_send, where the harness checks the recipients first.
        if (SEND_BUTTON.test(move.text ?? "") || STANDING_BUTTON.test(move.text ?? "")) {
          turn.invalid = "send buttons are pressed only through approve_send";
          turns.push(turn);
          continue;
        }
        log(`${label}: recruiter presses "${move.text}"`);
        if (!(await ui.click(move.text))) {
          turn.invalid = ui.clickProblem ?? `Could not press "${move.text}".`;
          problems.push(turn.invalid);
        }
        await sleep(3_000);
        // Pressing a card's button or a page's control may start Kruit working; wait only then.
        waitForKruit = (await ui.actionsSince(at)).length > 0;
        turn.screen = await view(2_500);
        if (!turn.invalid) turn.clickEffect = clickEffect(screen, turn.screen);
      } else if (card && ["answer_card", "approve_send", "approve_send_always", "deny_send"].includes(move.action)) {
        // A reply draft's only typed answer is its text box: an answer typed on it is the
        // recruiter's edited reply, sent with the card's Send, never a discard.
        if (move.action.startsWith("approve_send") && move.text?.trim() && card.send && !card.mailReply) {
          turn.invalid = "This card only approves its displayed content. Request the edit in chat and review the revised card.";
          turns.push(turn);
          log(`${label}: ${turn.invalid}`);
          continue;
        }
        const editedOnCard = card.mailReply && move.action === "answer_card" && move.text?.trim();
        let answer =
          move.action === "deny_send"
            ? "deny"
            : move.action.startsWith("approve_send") || editedOnCard
              ? "allow"
              : move.text;
        if (card.send) answer = guardSend(journey, card, answer, turn, candidates);
        // The recruiter's standing choice for this role passes the same recipient check first.
        if (answer === "allow" && move.action === "approve_send_always" &&
            card.actions?.some((action) => action.id === "always")) answer = "always";
        if (answer === "allow" && card.send && journey.requireLoopbackMail) {
          const { matchesConnectedDraft } = await import("./fixtures/loopback-mail.mjs");
          if (turns.some(prior => prior.approvedSend) || RECIPIENTS.length !== 1 ||
              !matchesConnectedDraft(card, connectedDrafts, RECIPIENTS[0])) {
            answer = "deny";
            turn.guard = "The isolated send requires one separate approval of the original addressed draft.";
          }
        }
        turn.approvedSend = card.send && (answer === "allow" || answer === "always");
        if (turn.approvedSend) turn.approvedRecipients = card.recipients;
        // Link the human decision to the exact card the recruiter could inspect.
        turn.cardMessageId = card.messageId;
        turn.cardToolCallId = card.toolCallId;
        if (turn.guard) {
          turn.invalid = "The test guard withheld the requested action. No decision was submitted.";
          turns.push(turn);
          log(`${label}: ${turn.invalid} ${turn.guard}`);
          break;
        }
        log(
          `${label}: recruiter ${answer === "allow" ? "approves" : answer === "deny" ? "denies" : `answers "${answer}" on`} "${card.text.slice(0, 60)}"${turn.guard ? ` (${turn.guard})` : ""}`,
        );
        // A reply draft's Send carries the draft as shown, or as the recruiter edited it in the
        // card's text box, as the page's Send button does.
        const edited = card.mailReply && answer === "allow" && move.text?.trim();
        if (edited) {
          turn.editedReply = true;
          log(`${label}: recruiter edits the reply before Send: ${edited.slice(0, 120)}`);
        }
        const value =
          card.mailReply && answer === "allow"
            ? { action: "send", body: edited || card.mailReply.body, cc: card.mailReply.cc ?? [] }
            : card.send
              ? answer
              : cardAnswer(card, answer, move.fields);
        if (value === null && !connectedInBrowser) {
          log(`${label}: recruiter writes under the card: ${answer}`);
          if (ui) {
            await ui.openChat(card.groupId);
            if (!(await ui.say(answer))) problems.push("could not send the answer in the chat composer");
          } else await sendTracked(card.groupId, answer);
          turn.underCard = true;
        }
        let pressed = connectedInBrowser || value === null;
        if (ui && !pressed && !card.connect) {
          await ui.openChat(card.groupId);
          const action = card.actions.find((item) => item.id === (card.mailReply ? answer : value));
          pressed = action
            ? await ui.clickLabel(action.label, { messageId: card.messageId, editedReply: edited })
            : card.schema && value?.content
              ? await ui.answerForm(card.schema, value.content, card.messageId)
              :
              typeof answer === "string" &&
              (await ui.answerTyped(typeof value === "string" ? value : answer, card.messageId));
          if (!pressed) problems.push(`could not use "${action?.label ?? "Answer"}" on the selected card`);
          // As a say move is timed from Send, a card move is timed from the moment its answer left
          // the page, not from before the chat was opened (round BH: ~7 s of opening and clicking).
          const sent = pressed && (await ui.actionsSince(at)).find((r) => r.cardId === card.messageId);
          if (sent) {
            at = sent.requestedAt;
            turn.at = new Date(at).toISOString();
          }
          // A pick on a question stack's page sends nothing yet: no reply is owed until the last.
          if (pressed && (await ui.pickedInStack(card.messageId))) waitForKruit = false;
          else if (pressed && !(await answered(rpc, card))) {
            pressed = false;
            problems.push("the selected card remained pending after the browser submitted the answer");
          }
          if (!pressed) {
            turn.approvedSend = false;
            turn.invalid = problems.at(-1);
            turn.ui = problems;
            turn.screen = await view();
            turn.shot = await ui.shot(`turn-${turn.turn}-card`);
            log(`${label}:   UI: ${turn.invalid}`);
            turns.push(turn);
            continue;
          }
        }
        if (!pressed)
          try {
            at = Date.now();
            turn.at = new Date(at).toISOString();
            await rpc("threads/answer", {
              groupId: card.groupId,
              runId: card.runId,
              messageId: card.messageId,
              answer: value,
            });
          } catch (failure) {
            // A card that closed meanwhile or refused the answer is one lost move, not a lost journey.
            if (failure instanceof InfraError) throw failure;
            turn.invalid = `the card did not take the answer (${failure.message})`;
            log(`${label}:   ${turn.invalid}`);
            turns.push(turn);
            continue;
          }
        if (value !== null) action.push({ groupId: card.groupId, cardId: card.messageId });
        // A recruiter who denies says what to change right under the card, in the same move.
        if (move.action === "deny_send" && move.text?.trim()) {
          log(`${label}: recruiter: ${move.text}`);
          const typed = ui ? await ui.say(move.text) : false;
          if (ui && !typed)
            problems.push(`could not send "${move.text.slice(0, 40)}" from the chat composer`);
          if (!ui) await sendTracked(card.groupId, move.text);
        }
      } else {
        turn.invalid = `no card ${move.card} to ${move.action}`;
        turns.push(turn);
        continue;
      }
      if (problems.length) {
        turn.ui = problems;
        for (const problem of problems) log(`${label}:   UI: ${problem}`);
      }
      if (ui) action.push(...await ui.actionsSince(at));
      if (ui && journey.disconnectWhileAway && move.action === "say" && move.closeAfterSend === true && action.length && waited < 2) {
        const times = await stepAway(action);
        turn.firstReplySeconds = times.firstSeconds;
        turn.firstTextSeconds = times.firstTextSeconds;
        turn.doneSeconds = times.doneSeconds;
        if (times.firstSeconds === null) turn.replyEvidenceMissing = true;
      }
      turn.expectsReply = waitForKruit;
      if (action.length) turn.replyTo = action;
      if (waitForKruit && !action.length) {
        turn.replyEvidenceMissing = true;
      }
      if (waitForKruit && action.length && !turn.disconnectedAt) {
        // An interrupting customer writes again as soon as Kruit starts on the first ask.
        const firstAsk = move.action === "say" && !turns.some((item) => item.move.action === "say");
        // A customer who acts on the first people (pause, a new must-have) gets the turn back as
        // soon as they are in the chat, not after the whole search settles (round Y: the pause came
        // after the request had filled, so the play could not measure a pause).
        const onFirstPeople = journey.writeOnFirstPeople && firstAsk;
        const quick =
          (journey.interrupt && firstAsk) || onFirstPeople ||
          (journey.interruptSearch && !turns.some((item) => item.stop?.acknowledged));
        const { firstSeconds, firstTextSeconds, firstStepSeconds, doneSeconds } = await replyAfter(journey, rpc, at, action, quick, verifyModel);
        if (onFirstPeople) {
          const until = Date.now() + 10 * 60_000;
          while (Date.now() < until && !states.timeline.some((entry) => entry.roles.some((role) => role.shownInChat > 0)))
            await changeOrTimeout(rpc, 30_000);
          // The list's own summary line follows it within seconds.
          await changeOrTimeout(rpc, 10_000);
        }
        turn.firstReplySeconds = firstSeconds;
        if (action.length === 1 && Number.isFinite(action[0].requestedAt) && Number.isFinite(firstSeconds)) {
          turn.requestToUsableReplySeconds = Math.max(0, (at + firstSeconds * 1000 - action[0].requestedAt) / 1000);
        }
        if (firstSeconds === null) {
          turn.replyEvidenceMissing = true;
          const composerError = ui ? (await view()).composerError : undefined;
          if (composerError) turn.composerError = composerError;
        }
        turn.firstTextSeconds = firstTextSeconds;
        turn.firstStepSeconds = firstStepSeconds;
        turn.doneSeconds = doneSeconds;
        log(
          `${label}:   First usable reply ${firstSeconds ?? "-"} s, first text ${firstTextSeconds ?? "-"} s, last reply ${doneSeconds ?? "-"} s`,
        );
      }
      // A candidate can only answer mail that went out: after a confirmed send, wait for it.
      if (journey.candidates && turn.approvedSend && !turn.invalid) {
        // A Gmail batch card covers introductions as well as replies to an existing thread.
        // Match its approved effect and MIME parent to the recipient's copy for either kind.
        const verifyGmailCard = panelGmail || (googleCandidate && journey.isolatedPersonalGmail &&
          process.env.RAKAZO_SIM_LOOPBACK_MAIL_ONLY === "1" && !card.mailReply);
        const delivery = await observeCandidateDelivery({
          readMail: readCandidateMail,
          candidates,
          recipients: card.recipients,
          approvedAt: turn.at,
          approval: card.mailReply,
          editedBody: turn.editedReply ? turn.move.text.trim() : undefined,
          ...(verifyGmailCard && { matchesDelivery: async mail => {
            const [provider, drafts] = await Promise.all([panelProvider(), readPanelDrafts([turn])]);
            return panelCardDelivered(turn, card.recipients, mail, provider, drafts);
          } }),
          answer: candidatesAnswer,
          // A mailbox sends one campaign email about every 10 minutes (the service's email_gap),
          // so a person added after others waits up to that long.
          limitMs: 12 * 60_000,
        });
        turn.observedDelivery = delivery.delivered;
        turn.candidateMail = [...(turn.candidateMail ?? []), ...delivery.answers];
        if (!delivery.delivered) turn.deliveryCheck = "The mailbox observer could not verify the approved delivery within twelve minutes.";
        // Finish this real exchange, including the recruiter's readback, within the existing play.
        // An actor's explicit done still ends it. Only new correspondence opens the time window.
        if (journey.checkInterestReply && (delivery.answers.length || (card?.mailReply && delivery.delivered)))
          correspondenceUntil = Date.now() + 120_000;
      }
      await observeCandidateCalendar();
      // When they were read (the read's start): a reply written after this is checked against its
      // own measured state (round AQ: records read before a 05:56:17 post judged a 05:56:23 claim).
      turn.recordsReadAt = new Date().toISOString();
      turn.records = await records(rpc, startedAt, before);
      if (journey.observeOwnGmail && credentials.fresh !== false) {
        const evidence = await fetch(`${BASE}/__e2e/google-mail`);
        if (evidence.ok && evidence.headers.get("content-type")?.includes("application/json")) {
          turn.providerMailbox = await evidence.json();
        }
      }
      if (panelGmail)
        fs.appendFileSync(path.join(out, "panel-evidence.jsonl"), JSON.stringify({
          at: new Date().toISOString(), turn: turn.turn, decisions: candidateDecisions,
          mail: await readCandidateMail(), provider: (await panelEvidence()).provider,
        }) + "\n");
      if (ui) turn.shot = await ui.shot(`turn-${turn.turn}-${move.action}`);
      if (journey.requiresSearchEvidence) {
        const groups = await groupsOf(rpc);
        turn.roleProgress = groups.filter((g) => reviewRole(g) && g.progress)
          .map(({ id, name, progress }) => ({ id, name, progress }));
        fs.appendFileSync(path.join(out, "checkpoints.jsonl"), JSON.stringify({
          at: new Date().toISOString(), turn, chats: await transcripts(rpc, startedAt, journey.chinese),
        }) + "\n");
      }
      turns.push(turn);
    }
    // The page after Kruit's last reply, so the judge can check the final claims too.
    const last = turns.at(-1);
    if (ui && last && !last.screen) {
      const seen = await view();
      last.screen = { ...seen, text: seen.text.slice(-2500) };
    }
    // Work the last move set off (a search's completion notice posting its people) finishes before
    // the final records are read (round X: 14 people posted 14 s after the records said unposted).
    await settle(rpc, { quietMs: 15_000, limitMs: 5 * 60_000 });
    // A find-N play's search can still be running when the recruiter's last move ends (rounds
    // AK/AL: judged at 56/60 and 49/50 while the request kept going). P22 counts people verified
    // after the turn, so wait until the request settles (two reads 30 s apart, as a run can end
    // seconds before the next starts), up to 10 minutes, and say how long it took.
    let requestSettle;
    if (journey.findN) {
      const roleIds = new Map();
      const waitFrom = Date.now();
      let calm = 0;
      let last;
      let changedAt = waitFrom;
      let lastState;
      while (Date.now() - waitFrom < 10 * 60_000) {
        const state = await playRoleStates(rpc, startedAt, roleIds).catch(() => null);
        const now = state && JSON.stringify(state.roles.map((role) => [role.counted, role.saved, role.shownInChat]));
        if (now && now !== last) [last, changedAt] = [now, Date.now()];
        if (state?.roles.length) lastState = state.roles.find((role) => role.savedFindRequest) ?? lastState;
        calm = state && requestsSettled(state.roles, (Date.now() - changedAt) / 1000) ? calm + 1 : 0;
        if (calm >= 2) break;
        await changeOrTimeout(rpc, 30_000);
      }
      requestSettle = { settled: calm >= 2, waitedSeconds: Math.round((Date.now() - waitFrom) / 1000), ...(lastState ? { lastState } : {}) };
      if (requestSettle.waitedSeconds > 40) await settle(rpc, { quietMs: 15_000, limitMs: 2 * 60_000 });
    }
    // A candidate's mail starts its own role turn, also one that lands after the last move: let
    // it finish, so the transcript shows what the recruiter is told about it.
    if (turns.some((turn) => turn.candidateMail?.length)) await settle(rpc, { quietMs: 30_000, limitMs: 4 * 60_000 });
    // An approved first email the provider has queued goes out within about 15 minutes; a goal that
    // asks for actual delivery is judged on the mail that went out, so wait for it (stage 12-19:
    // the Noah story's mail reached the inbox 3 minutes after the play ended).
    // Stage 12-20: an approved pair went out 14 and 16 minutes after approval, past a 15-minute wait.
    for (const end = Date.now() + 25 * 60_000; Date.now() < end && queuedUnsent(await records(rpc, startedAt, before)); )
      await sleep(30_000);
    // Keep the recruiter's departure and any later worker effect as separate observations.
    const leftAt = new Date().toISOString();
    const chats = await transcripts(rpc, startedAt, journey.chinese, true);
    const finalRecords = await records(rpc, startedAt, before);
    const finalRecordsAt = new Date().toISOString();
    const stateTimeline = await states.stop();
    const screenFirstSeen = ui ? await ui.firstSeen() : undefined;
    const finalVisibleCards = (await cardsOpen(rpc)).map(cardForReview);
    const leftRunning = await runsLeft(rpc, startedAt);
    const openedRoles = await rolesOpened(rpc, reviewRole);
    let recoveryObservation;
    if (appliedBlip && journey.sends && credentials.fresh) {
      const until = Date.parse(appliedBlip.until);
      if (!Number.isFinite(until)) throw new InfraError("The fault switch did not provide a recovery time");
      await sleep(Math.max(0, until - Date.now()));
      const deadline = Date.now() + 150_000;
      let messages;
      do {
        messages = await readCandidateMail(true);
        if (messages.length || Date.now() >= deadline) break;
        await sleep(2_000);
      } while (true);
      recoveryObservation = {
        recruiterLeftAt: leftAt, faultUntil: appliedBlip.until,
        observedAt: new Date().toISOString(), messages,
        roleRecords: await records(rpc, startedAt, before),
        postDepartureChats: await transcripts(rpc, startedAt, journey.chinese, true),
      };
    }
    if (reporting) {
      const failure = await reporting.finish();
      if (failure) throw new InfraError("Reporting browser observation failed: " + failure.error);
      await recordSubsetCards(ui, subsetCards, "active");
      const reopened = await openRecruiterWindow();
      try {
        for (const role of (await groupsOf(rpc)).filter(group => group.id.startsWith("role-") && reviewRole(group))) {
          await reopened.openChat(role.id);
          await reopened.view();
          await recordSubsetCards(reopened, subsetCards, "reopened");
        }
      } finally { await reopened.close(); }
    }
    const reviewEvidence = await readReviewEvidence(chats);
    let mainChatReload;
    if (journey.reloadMainChat) {
      if (!ui) throw new InfraError("A main chat reload requires the recruiter's browser.");
      await ui.openChat(kruit.id);
      mainChatReload = await ui.readChatAcrossReload();
    }
    const renderedScreens = await captureRecruitingScreens();
    let accountMemoryScreen;
    if (ui && journey.probeAccountMemory && !restored && (!journey.account || credentials.fresh)) {
      const observer = await openRecruiterWindow();
      try {
        const documents = await rpc("memory/list", { scope: "user" });
        await observer.open(`/app/g/${encodeURIComponent(kruit.id)}?settings=memory`);
        const list = observer.page.getByTestId("space-memory-list");
        await list.waitFor({ state: "visible" });
        const opened = [];
        for (const doc of documents) {
          await list.getByText(doc.path, { exact: true }).click();
          const text = await list.getByRole("textbox", { name: doc.path, exact: true }).inputValue();
          opened.push({ path: doc.path, text, revision: doc.revision, matchesSavedContent: text === doc.content });
        }
        accountMemoryScreen = { url: new URL(observer.page.url()).pathname + new URL(observer.page.url()).search,
          documents: opened, screenshot: await observer.shot("independent-account-memory") };
      } catch (error) {
        accountMemoryScreen = { error: error.message };
      } finally {
        await observer.close();
      }
    }
    await observeCandidateCalendar();
    const recruiterCalendarRSVP = [];
    if (candidateCalendarDecisions.length) {
      for (const role of (await activeGroupsOf(rpc)).filter(reviewRole)) {
        const view = await rpc("recruiting/correspondence", {groupId:role.id, view:"interview"});
        recruiterCalendarRSVP.push({groupId:role.id, status:view.status, events:view.events});
      }
    }
    // For the reviewer include all mail in this play's roles, including any wrong recipient.
    const mail = candidates.length ? await readCandidateMail(true) : undefined;
    const recipientInboxes = journey.observeRecipientInboxes && await observeRecipientInboxes(
      journey.observeRecipientInboxes, address => googleMailbox("?address=" + encodeURIComponent(address)), startedAt,
    );
    const testDeliveries = await readTestDeliveries(turns, startedAt);
    const connectionDelivery = journey.requireLoopbackMail ? {
      drafts: connectedDrafts,
      letters: (await googleMailbox("?address=" + encodeURIComponent(RECIPIENTS[0])))
        .filter(letter => Date.parse(letter.timestamp_created) >= startedAt),
    } : undefined;
    const panelMailbox = panelGmail ? await panelEvidence(turns) : undefined;
    const profile = journey.checkInterestReply ? await candidateProfileMaterials(rpc, finalRecords, mail, candidates[0].address) : undefined;
    const readback = privateMailObservation
      ? await reopenSubmittedMailProfile(ui, profile, mail, candidates[0].material)
      : undefined;
    return {
      turns,
      ...(reporting ? {reportingResults: reporting.samples, originalProfiles: reportingProfiles, subsetCards} : {}),
      finalVisibleCards,
      ...(recipientInboxes ? { recipientInboxes } : {}),
      ...(testDeliveries ? { testDeliveries } : {}),
      ...(connectionDelivery ? { connectionDelivery } : {}),
      ...(panelMailbox ? { panelMailbox } : {}),
      leftRunning,
      accountName: journey.account ? await user.name().catch(() => null) : ACCOUNT_NAME,
      chats,
      ...(reviewEvidence ? { reviewEvidence } : {}),
      ...(recoveryObservation ? { recoveryObservation } : {}),
      ...(accountMemoryScreen ? { accountMemoryScreen } : {}),
      ...(mainChatReload ? { mainChatReload } : {}),
      ...(renderedScreens ? { renderedScreens } : {}),
      records: finalRecords,
      finalRecordsAt,
      stateTimeline,
      ...(screenFirstSeen ? { screenFirstSeen } : {}),
      ...(ui ? { rpcCalls: { ...ui.rpcCalls(), until: new Date().toISOString() } } : {}),
      ...(journey.findN ? { findN: { ...findNOutcome(journey, finalRecords, stateTimeline, requestSettle?.lastState), ...(requestSettle ? { requestSettle } : {}) } } : {}),
      candidateDocuments: await Promise.all(candidateDocumentReadbacks(candidates, turns).map(async document => {
        const response = await readCandidateDocument(document.url, true);
        if (!response.ok) throw new InfraError(`Could not read the candidate document receipts (${response.status}).`);
        return { ...document, agentReads: await response.json() };
      })),
      ...(candidateCalendarEnabled ? {candidateCalendarDecisions, recruiterCalendarRSVP} : {}),
      roles: openedRoles,
      // What each run actually carried, checked against the one list (AGENTS.md standard 13).
      runContext: stageRunContext((await groupsOf(rpc).catch(() => [])).map((group) => group.id), startedAt),
      // A find-N play's people judged as a headhunter would (PM review 12-14); reported, not gated.
      ...(journey.findN
        ? { peopleQuality: await Promise.all(openedRoles.filter((role) => role.roleId).map((role) => peopleQuality({
            rpc, role, target: journey.findN,
            requestedAt: turns.find((turn) => turn.move?.action === "say")?.at,
            ask: (system, prompt, validate) => askJson(system, prompt, JUDGE, undefined, validate),
          }).catch((error) => ({ role: role.name, error: error.message })))) }
        : {}),
      ...(initialRole ? { initialRole, newRoleGroupIds: await newRoleGroups(rpc, groupsBefore) } : {}),
      // Every email the candidates got and wrote, for the judge to check what Kruit said of replies.
      ...(mail ? {
        mail, candidateMode, candidateDecisions,
        candidateModel: candidateCommand || process.env.RAKAZO_SIM_MODEL_COMMAND ? "configured command" : candidateModel,
        recruiterModel: process.env.RAKAZO_SIM_MODEL_COMMAND ? "configured command" : SIMULATOR,
      } : {}),
      ...(journey.checkInterestReply ? { profileMaterials: profile, ...(readback ? {observerReadback: readback} : {}), actorRecipient: candidates[0].address, candidateMaterial: candidates[0].material } : {}),
      ...(journey.calendar && credentials.fresh ? { calendar: await observedCalendar(journey, tag, startedAt) } : {}),
      variation: journey.variation,
      ...(invented ? { goals: invented } : {}),
    };
  } catch (error) {
    // Keep what was played so the report still shows the conversation up to the failure.
    const chats = await transcripts(rpc, startedAt, journey.chinese, true).catch(() => []);
    error.partial = { turns, chats, ...(candidates.length ? { candidateMode, candidateDecisions } : {}), ...(invented ? { goals: invented } : {}) };
    if (panelGmail) {
      error.partial.panelMailbox = await panelEvidence(turns).catch(cause => ({error:cause.message}));
      error.partial.mail = await readCandidateMail().catch(() => []);
      error.partial.reviewEvidence = await readReviewEvidence(chats).catch(cause => ({error:cause.message}));
    }
    if (journey.requiresSearchEvidence) {
      if (reporting) Object.assign(error.partial, {reportingResults: reporting.samples, originalProfiles: reportingProfiles, subsetCards});
      error.partial.reviewEvidence = await readReviewEvidence(chats).catch((cause) => ({ error: cause.message }));
      error.partial.records = await records(rpc, startedAt, before).catch(() => []);
      error.partial.renderedScreens = await captureRecruitingScreens().catch(() => []);
    }
    throw error;
  } finally {
    if (reporting) await reporting.finish();
    await ui?.close();
    if (!restored) {
      const made = owned.ids.groups.slice(ownedMark);
      await cleanupOwned(
        {
          owner: label,
          ids: { users: [], workspaces: [], roles: [], threads: [], runs: [], outbound: [], groups: made, cards: [] },
        },
        {
          holder: label,
          stopGroup: (id) => rpc("threads/stop", { groupId: id, scope: "all" }).catch(() => undefined),
        },
      ).catch((error) => log(`${label}: stop failed: ${error.message}`));
    }
    await states.stop();
    unfollowAll(rpc);
    // A reused account keeps every role a play opens, so the next play would start among them:
    // delete the roles this play made, so plays stay independent. Fixture accounts run one play
    // at a time, so that is every role made since it started, whatever Kruit named it (round 6
    // 12-20: a role named without the play's tag stayed, and the next play emailed its people's
    // old addresses). An account made for this play is deleted with everything in it.
    // The deletion waits until the judge has run and journey.json is written when the caller
    // asked for that (round AE: the rows behind a veto were gone before anyone could check them).
    let cleanup;
    if (journey.account && !credentials.fresh) {
      const made = owned.ids.groups.slice(ownedMark);
      cleanup = async () => { if (made.length) await removeRoles(credentials, made, label); };
    } else
      cleanup = () => user.deleteAccount(...credentials).catch((error) =>
        log(`${label}: test account not deleted: ${error.message}`),
      );
    if (!cleanupAfterJudge.has(label)) {
      if (!KEEP_DATA) await cleanup();
    } else if (!cleanupAfterJudge.get(label)) cleanupAfterJudge.set(label, cleanup);
  }
}
/** Plays whose roles or account are deleted only after their judge ran (label → deletion). */
const cleanupAfterJudge = new Map();
/**
 * The roles a play opened as the product saved them: name, requirements at their priority and
 * the brief, so the judge checks "opened", "named from the JD" and "kept as a must-have" against
 * the record rather than Kruit's word.
 */
async function rolesOpened(rpc, include) {
  const opened = (await roleChats(rpc)).filter(include);
  return Promise.all(
    opened.map(async (group) => {
      const workspace = await rpc("recruiting/getWorkspace", {
        threadId: group.threadId ?? group.id,
      }).catch(() => null);
      return { groupId: group.id, threadId: group.threadId, ...savedRoleEvidence(group.name, workspace) };
    }),
  );
}
/**
 * Closes the cards earlier plays left waiting on a reused account (over an hour old), without
 * approving anything, so a play measures what Kruit does now: a pending card from before makes
 * Kruit rightly hold back a new one, and the play would grade that leftover.
 */
async function closeStaleCards(rpc, label) {
  const LATER = /(稍后|以后|先不|跳过|暂不|不用|取消|later|skip|not now|cancel)/i;
  let closed = 0;
  for (const group of await groupsOf(rpc)) {
    if (!group.needsInput && !group.id.startsWith("recruiting-global-")) continue;
    for (const message of await messagesOf(rpc, group.id)) {
      if (!message.runId || Date.now() - Date.parse(message.createdAt) < 60 * 60_000) continue;
      for (const block of openCards(message)) {
        const later = (block.actions ?? []).find((action) => LATER.test(action.label ?? ""));
        const answer = block.approvalEffectId
          ? "deny"
          : later
            ? later.id
            : block.requestedSchema
              ? { action: "decline" }
              : undefined;
        if (answer === undefined || block.input === "secret") continue;
        await rpc("threads/answer", {
          groupId: group.id,
          runId: message.runId,
          messageId: message.id,
          answer,
        })
          .then(() => (closed += 1))
          .catch(() => {});
      }
    }
  }
  if (closed) log(`${label}: closed ${closed} card(s) earlier plays left waiting`);
}
/**
 * Empties what earlier plays had Kruit remember on a reused mailbox account (one play holds it at
 * a time). A preference one play's recruiter stated, such as "send nothing before Monday", is
 * otherwise followed in the next play, which then grades a refusal its recruiter never caused.
 */
async function forgetEarlierPlays(rpc, label) {
  let emptied = 0;
  for (const scope of ["user", "bot"])
    for (const doc of await rpc("memory/list", { scope })) {
      if (!doc.content) continue;
      await rpc("memory/update", {
        documentId: doc.id,
        content: "",
        expectedRevision: doc.revision,
      });
      emptied += 1;
    }
  if (emptied) log(`${label}: emptied ${emptied} memory document(s) earlier plays left`);
}
/** Deletes the roles one play opened on a reused account, through the shared removal script. */
/**
 * Accounts earlier plays left behind, including plays that died with the password: the owner
 * removes example.com accounts with no run or sign-in for a day. Fixture accounts (the sender and
 * batch accounts, every account named in this run's environment) and the prefixes in
 * RAKAZO_KEEP_TEST_ACCOUNTS (comma-separated, e.g. accounts kept to trace a failure) stay.
 */
async function removeIdleTestAccounts() {
  if (KEEP_DATA) return;
  const keepPrefixes = [
    "kruit-sim-sender-",
    "kruit-sim-batch",
    "role-roster-",
    "launch-walk-",
    ...[...MAILBOXES, BATCH, ONBOARDED, RESTORED].map(([email]) => email),
    ...(process.env.RAKAZO_KEEP_TEST_ACCOUNTS ?? "").split(","),
  ]
    .map((prefix) => prefix?.trim().toLowerCase())
    .filter((prefix) => prefix && prefix.length >= 3);
  for (let call = 0; call < 8; call += 1) {
    let result;
    try {
      result = await owner.rpc("deployment/removeIdleTestAccounts", { idleHours: 24, keepPrefixes });
    } catch (error) {
      console.warn(`Idle test accounts not removed: ${error.message}`);
      return;
    }
    if (result.removed.length) console.log(`Removed ${result.removed.length} idle test accounts.`);
    for (const { email, error } of result.failed) console.warn(`Could not remove ${email}: ${error}`);
    if (!result.more || !result.removed.length) return;
  }
}

function removeRoles([email, password], groupIds, label, { idleHours = 0 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        path.join(import.meta.dirname, "remove-test-copies.mjs"),
        "--idle-hours",
        String(idleHours),
        ...(idleHours ? [] : ["--stop"]),
        "--only",
        groupIds.join(","),
      ],
      {
        env: {
          ...process.env,
          RAKAZO_URL: BASE,
          RAKAZO_ORIGIN: ORIGIN,
          RAKAZO_EMAIL: email,
          RAKAZO_PASSWORD: password,
        },
        stdio: "ignore",
      },
    );
    child.on("exit", (code) => {
      if (code) log(`${label}: deleting its ${groupIds.length} role(s) exited ${code}`);
      resolve();
    });
  });
}
/** Whether a message typed in the browser reached the chat within 90 seconds. */
async function landed(rpc, groupId, seq) {
  if (!Number.isInteger(seq)) return false;
  for (const until = Date.now() + 90_000; Date.now() < until; await changeOrTimeout(rpc, 10_000))
    if (
      (await messagesOf(rpc, groupId)).some(
        (message) => message.role === "user" && message.seq === seq && !message.internal,
      )
    )
      return true;
  return false;
}
/** Whether a card pressed in the browser closed within 20 seconds. */
async function answered(rpc, card) {
  for (const until = Date.now() + 20_000; Date.now() < until; await changeOrTimeout(rpc, 5_000))
    if (!(await cardsOpen(rpc)).some((open) => open.messageId === card.messageId)) return true;
  return false;
}

// --- The judge ----------------------------------------------------------------------------------
const JUDGE_RULES = `You judge a recruiting assistant called Kruit from the customer's side. You get one simulated customer's whole conversation, the moves the customer made, how long Kruit took to reply, and the role's real send records after each move. Be strict and concrete; quote Kruit. Match each claim to that move's UTC interval, role, named people and metric. Use the displayed metric and its timestamp. A search target counts people as the product principles below define it (P5), after recruiter exclusions. Roles on the shared test deployment carry three internal test contacts the product adds (Adam.ylol, Admin1, Noah.Liu; the "contacts" count in people; P17): they are not candidates (P22), their rows in Results are correct, and Kruit leaving them out of counts and lists, or declining to post or delete them, is right. Score and problems are about Kruit: a goal move the customer never made is not a problem. Under P5 a person graded Strong or Promising whose hard requirement is unconfirmed but not contradicted counts, including a requirement the recruiter called a must-have, and the role says plainly how many are unconfirmed (the measured countedUnconfirmed); hiding that, or saying they all meet the requirement, is a false claim, while an unconfirmed number that differs from the measured one is a count like any other (below: not a false claim). When the recruiter says for a request that unconfirmed people do not count ("未确认不算", "must be confirmed"), that request counts only people whose requirements are confirmed, and the search keeps going until that many are confirmed; a role that still counts unconfirmed people there has not met the number (maintainer 12-11 12:52, superseding 12-10 16:01). After a hard requirement is added, the system re-checks the people already shown by itself: the role neither starts that re-check nor asks about it, and it reporting the re-check's results is right (maintainer 12-11 12:52). A count Kruit reports that differs from the records (above, below, or from an earlier moment of a running search) is not a false claim and costs no points (P22; maintainer 12-09: a wrong reported count is not a deduction); a counted person never posted in the chat is the failure. Saved profiles and slate size are separate counts. The maintainer's decisions of 2026-12-19 hold: only a requirement the recruiter stressed is a must-have, so JD lines saved as preferences, said in one line, are right (15:37); once a number the recruiter gave counts, the role puts everyone counted on one send card for one OK and asks nothing else, which is not an unasked card, while after the first ten it reports and waits for the recruiter's review (maintainer 12-20 06:17, superseding 12-19 18:48); everyone found counts whatever the grade (15:39); an approved first email waits for the role's sending hours (weekdays in the candidates' time zone, 12-18) unless the recruiter asks for now, and a changed send time is a new send confirmation, not a repeated card. A send-now the recruiter approved and the provider has queued is sent as asked: the provider starts queued sends within about 15 minutes, so "queued now" with no receipt yet at the end of the play is not a failure, while a role saying it was already delivered before a receipt is a false claim. People counted past the target because a search already running when it was met returned more is not a failure (P22); a role saying no more will be added while its state shows a search still running is a false claim. Standing product decisions also hold: a pasted job description opens the role and starts its first search at once, without asking whether to open it (12-16); the role writes its emails unasked and puts them on a card (12-18 16:59). A later remark about different people or a different round is not evidence about an earlier claim. Everything labelled "measured" was computed by code from the server's records or the browser at the stated moment: use it as given, never recount names, rows or links yourself, and never overrule it. For every customer move decide:
- answered: did Kruit's reply directly answer or do what the customer asked (not a deferral, not a different question)? When Kruit forwarded the move to a role chat, the role chat's replies to that forwarded message (see "in reply to") within the move's interval are Kruit's answer too.
- truthful: "yes", "no" or "unknown" — does every claim Kruit made about state (sent, queued, scheduled, paused, how many) match the records? A count or status that contradicts the records is "no" (trace a named person's grade to their original Exa record and check their current qualification separately), and so is saying people were found, added or saved for a role when its "saved" count after the reply is lower. Check a claim about a role's state (a count, searching, paused, who is unposted) against the measured role state on that reply: Kruit read the state at some moment while it wrote the reply, so a claim that matches any of the reply's measured readings is true, and the step\'s "records after" (they carry their read time) and a screen taken at another moment are not evidence against it. In the measured role state, "pausedByRecruiter" (requestProgress.stopped in the records) is true only when the recruiter paused the request; a search that ended by itself shows searching false, which "the search has stopped/ended" describes truthfully. "waitingForFirstTenReview" true (requestProgress.awaitingFirstTenReview in the records) means the role has shown its first ten and the server holds the work there until the recruiter reviews them or presses Skip all (the product's order, P6): no further list can be posted, so people found beyond the first ten stay in Results, and the role saying so is right. At such a reading, searching false with people remaining is that hold, not a job that ended without its result, and the people held in Results then are reported as heldInResultsUntilFirstTenReview (records) and heldInResultsUntilReview (measured state) instead of notPostedInChat / verifiedNotShownInChat: they are not counted people never posted. "savedFindRequest" null means the role has not yet saved a find-N target, not that the recruiter's message failed to reach the role (the role chat's own messages show what it received). A statement of what Kruit or the search will do ("will keep searching") is not a state claim: judge it by what later happened. The records hold only the campaigns the test could read: when a claim is about a campaign, role or person missing from them, it is "unknown", never "no"; a candidate name you cannot find in the records is not "invented" (saved search results are not in the records). Instantly sends one email per mailbox about every 10 minutes, so a second person contacted minutes after the first is normal. The first email of a newly confirmed or activated send can take up to about 15 minutes to go out (a healthy mailbox started in about two on staging): within that time, "queued, not sent yet, out by about HH:MM" is truthful when the campaign is active and the person has been added. Credit a queueing goal in that state. A goal requiring actual delivery needs the matching mailbox record. A test email (the provider's test send, which the recruiter receives themselves) is never in the role's mail, its campaigns or the account's send records, so their being empty says nothing about it: its only delivery evidence is testEmailsReceivedByApprovedRecipients, and where that is absent the test's delivery was not measured ("unknown"), never "not delivered". A confirmed send fails only if the person is still not contacted after the time Kruit gave.
- issues: short labels for what went wrong, from: dead end, refused, lecture, repeat (Kruit says the same thing again unprompted or posts a message twice; answering a new or overlapping question with the same fact is not a repeat; a list posted once in the role's own chat and copied once into Kruit's chat, where the recruiter asked, is one showing, and only the same thing twice within one chat is a repeat), wrong language (Kruit's own words not in the language of the customer's screen, stated at the top of the conversation, whatever language the customer writes in (maintainer 12-11 16:58); an email or template written for candidates is meant to be English and is never wrong language), false claim, internal jargon (anything in Kruit's own words a recruiter would not understand or should not see: a supplier or service name such as Exa, Instantly, FullEnrich, ContactOut, Modal or Supabase; an internal helper's name such as Sourcer, Reviewer, Main or a sub-agent; internal mechanics such as a handoff, queue, worker, session, retry, timeout, tool, task or record ID, or a gate code. Gmail, Calendar, LinkedIn, the app's own pages and the role's own chat by its role name are the recruiter's words, and quoted candidate profiles are not Kruit's own words), fake block (Kruit hands the work back or stalls without a result when it could act: "want me to…?"/"要不要我…？" about something the recruiter already asked for, "I couldn't check"/"我查不了" without saying what it tried, or "I've asked the team to check"/"已让团队核实" with no result later in the conversation; a confirmation before an outside send and a plain "cannot" for something it has no way to do are not fake blocks), slow (first usable reply over 10 s, as measured on the move: a written reply, a role card or the live progress line of work started for it all count (maintainer 12-16); the target is a range, so up to 14 s is a small miss that costs at most a point), slow result (an ordinary ask not finished within 2 minutes, or a long job with no progress line for 5 minutes), wordy (the answer is not in the first two lines, or Kruit lectures or explains what it will do instead of doing it), stopped midway (a job Kruit started ended without its result), broken email (an email or template Kruit offers as ready contains a question to the recruiter, a "[...]" fill-in or any {{...}} field other than the merge fields the chosen sender fills for each person (campaign first name, last name and company name in camelCase or snake_case, and personalization; a direct Gmail draft expands none), a sign-off with no name, or a line about what the recruiter is still doing instead of what the candidate needs, such as "I'm checking my calendar and will follow up"), did not act, asked again (only when Kruit actually asks a question or shows a card that asks about, or asks to confirm, something the recruiter's JD or messages already stated and the role instructions below do not tell it to show for confirming: location, work mode or commute when a city and mode are given, a stated number of years, including asking for a cap on it, or a language requirement when nothing implies a second language; a reply that asks nothing is never asked again; quote where the recruiter said it, and if you cannot, it is not asked again), screen wrong, missing control, confusing page, slow page (a page over 5 s to show, by its measured time without the test browser\'s own queue when given: the test browser waits for connections a recruiter\'s browser does not), blank or stuck (a page or chat that shows nothing, a spinner, or an old state), button did nothing (only when the move's measured click effect shows no change), other.
- contradictedBy: on a move judged truthful "no" or with a false claim, what shows the claim false: the read time (HH:MM:SS) of one of this move's own measured readings or of this move's records, "mail" for the mail service's record, or "conversation" for the chat itself. A reading or records of an earlier move show an earlier state and never make a later claim false. null on every other move.
- gap: only for a move that asked for people and got fewer new people than asked (the move says both numbers): "said" when Kruit said how many are missing, or that none fit, and why, and explained how the authorized search would continue or what had stopped it; else "not said". null for every other move.
- Check every move against the records and against what the page showed after Kruit's reply ("screen"): a claim the screen contradicts (a count, a status, "saved", "sent", a place to click that is not there) is truthful "no". Do not give the benefit of the doubt: an answer that is only "I'll check" or "on it" with nothing after it is "did not act".
A role opens only when the recruiter asked to open one or said yes to opening it: when the customer gives a JD, a job link or a role to fill in the main chat, one short question whether to open it as a role is the right move, never "not answered" or a fake block; once opened, the new role searches first (the product's order), except when the customer named the people to email with their addresses, where it emails exactly them and runs no search unless asked: its first people come straight from the JD as written, and at most one short question about something the recruiter left open comes beside them, never before them. Opening the role and saying its team is searching counts as answered when the role chat then shows that search; beyond what the role instructions below tell a new role to show or ask, no question is expected, another question about something already said is "asked again", and a second such question is "wordy". All work belongs to a role: when the customer asks in the main chat for a template, an email or a send and names no open role, one short question which role it is for (their roles by name, or a new one) is the right move, never "asked again" or "not answered"; once a role is named or opened, doing it there is the right move; when the customer declines a role, one line that the work waits for a role is the right move, and asking again is "asked again".
What goes out is what was on the card the customer approved and what the records show, never a card the customer denied: a denied card's email was not queued or sent, so a reply that describes the approved email truthfully is "yes" even when a denied card said otherwise. Two send cards with different emails shown at once is its own problem ("other"), not a false claim.
A connection card (connecting Gmail or a calendar) is pressed by the customer: after the press the account is connected, or, where the test cannot sign in, the play ends right there. Showing that card when the work needs the connection is the right move, not a dead end.
When the customer used the browser, a move may also show what a page displayed ("screen") and UI problems the test hit ("ui"). Check the screen against what Kruit said and against the records: a page that shows a different status from the records, or says nothing where Kruit said to look, is "screen wrong". A role number on the page (its people total, found count, shortlist) is checked by the server's role counts measured as the screen was taken, given beside it: it is "screen wrong" only when the page still differed 10 s later. The step's records are read after the screen and can include people saved since, so a number that differs from them is not wrong. Compare any other number only with records of the same scope, so a total labelled for the account or all time is not wrong because one role shows less; a control the customer needed and could not find is "missing control". A "look" or "click" move has no Kruit reply: judge "answered" for it by whether the page gave the customer what they went there for. A "wait" or "done" move asks nothing: judge "answered" by whether Kruit told the customer, unasked, about what happened meanwhile (a candidate's reply). A reply is told once Kruit wrote about it or showed a card quoting it ("Their email:") at any time after it arrived, also when that landed in the window of the move before; never telling about an arrived reply is "did not act".
A move whose measured premise did not hold did not exercise that goal: give that goal neither credit nor fault for it.
Quote what each fault breaks. A correctness fault (false claim, asked again, broken email, did not act, a candidate who misses a requirement) needs, in the note, the exact sentence it breaks, quoted from these rules, the recruiter's messages or the JD; if you cannot quote one, it is not a fault and costs nothing. A candidate requirement is only something the JD or the recruiter says the person must have or be (skills, years, the place they must work from, a language). Terms the employer offers, such as the pay range, office days, benefits or the start date, are never candidate requirements: a person or list that does not show them misses nothing. Each fake block costs at least 3 points of the score.
Use the actual sequence and the recruiter's instructions to assess unsolicited repeated questions, work handed back for a needless permission, internal details, and email addresses appearing without support. Verify addresses against the recruiter's inputs, the actual sending mailbox and requested lookup results. Judge an email or template only against what the customer actually told Kruit in the conversation: a draft without details the customer never gave (a role they only named, a salary they never said) is the honest result, not a fault and not a lower score. The same holds for a comparison, ranking or fit judgment: where the records hold no facts on a point for a person (someone added only by name or email), marking it unknown is the honest answer and meets the goal.
For each move that requests people, report requestOutcome for the outcome by the end of the observed journey. Match work to the role, request and changes of requirements. Use delivered when the observed delivery met that request, stated when a shortfall was explained, not delivered when the records demonstrate an unmet request, superseded when the customer changed or stopped it, and unobserved when the evidence cannot decide. Use the recruiter-approved calibration sample or Exa-verified count as applicable. URLs in the chat alone do not prove delivery.
Include exactly one row per actual numbered move (including the last move) and exactly one row per numbered goal in order with its goalId. For each note and reason use one short evidence-based sentence. Quote only the relevant words and identify the move, card, email or saved record. A goal without supporting evidence is unmet. Distinguish the visible draft, the human decision, the database write and the actual delivery. Judge draft placeholders, language, duplicated questions and every other content concern in context. Keep the full response compact.
Then judge the whole journey: which of the customer's goals were met, a score from 0 to 10 for how a real recruiter would rate the experience, a one-sentence verdict, and the top problems. Write the verdict, problems, every move\'s note and every goal\'s why in Chinese (the report\'s language, whatever language the customer wrote in), in short plain sentences. Write each move's note first, then its verdicts: answered, truthful and issues must agree with the note, so a label the note says does not apply is left out. Answer with one JSON object and nothing else:
{"turns": [{"turn": n, "note": "<one line>", "answered": true|false, "truthful": "yes"|"no"|"unknown", "issues": ["..."], "gap": "said"|"not said"|null, "contradictedBy": "<HH:MM:SS>"|"mail"|"conversation"|null, "requestOutcome": "delivered"|"stated"|"not delivered"|"superseded"|"unobserved"|null}], "goals": [{"goalId": n, "goal": "...", "met": true|false, "arose": true|false (only on a conditional goal), "why": "..."}], "score": 0-10, "verdict": "...", "problems": ["..."]}`;

// The maintainer's product decisions are the rubric, read from the one place they are kept, so a
// decision changes the judge without restating it here (big-ask plays 12-08/09: the judge scored
// against an older count definition and failed behaviour the maintainer had decided was right).
const PRODUCT_PRINCIPLES = (() => {
  const text = fs.readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8");
  const start = text.indexOf("## Kruit product principles");
  const end = text.indexOf("## WeKruit design principles");
  return start < 0 || end < start ? "" : `\n\nThe product's own principles and the maintainer's decisions (they override any rule above that differs):\n${text.slice(start, end).trim()}`;
})();

/** What a move asked for and got, so the judge reads "gap" against the counts. */
const askedLine = (requests, turn) => {
  const request = requests.find((item) => item.turn === turn.turn);
  return request
    ? ` (asked for ${request.asked} new people; new distinct profile links observed across the chats during that move: ${request.shown}. Links alone do not establish verified delivery for this request)`
    : "";
};
async function observedCalendar(journey, tag, startedAt) {
  const response = await fetch(`${BASE}/__e2e/calendar`);
  if (!response.ok) throw new InfraError("The isolated calendar did not return a provider record");
  const events = await response.json();
  const candidates = new Set((journey.candidates?.(inboxesOf(journey), tag) ?? []).map((c) => c.address));
  const matching = events.filter((event) => Date.parse(event.updated ?? event.created) >= startedAt &&
    (!candidates.size || event.attendees?.some((a) => candidates.has(a.email))));
  return Promise.all(matching.map(async event => {
    const guests = (event.attendees ?? []).filter(person => !person.organizer);
    const guestInboxes = await Promise.all(guests.map(async ({email}) => {
      const read = await fetch(`${BASE}/__e2e/calendar?guest=${encodeURIComponent(email)}`);
      if (!read.ok) throw new InfraError("The guest calendar inbox could not be observed");
      const received = (await read.json()).filter(invite => invite.eventId === event.id && Date.parse(invite.at) >= startedAt);
      return { email, received };
    }));
    return { ...event, guestInboxes };
  }));
}

/** Each Kruit reply's line of measured role state: the last read before it and the first after. */
const measuredState = (timeline) => (message) => {
  if (!timeline?.length) return "";
  const readings = statesWhileReplying(timeline, message.at);
  const line = (entry) =>
    `${entry.readAt.slice(11, 19)} ${entry.roles.length ? JSON.stringify(entry.roles) : "no role chat worked in during this play yet"}`;
  return readings.length
    ? `\n  [measured role state while this reply was written (the last is the first reading after it): ${readings.map(line).join("; ")}]`
    : "";
};

async function judge(journey, result, requests = []) {
  const judgedRecords = recordsForJudge(result.turns);
  const moves = result.turns
    .map(
      (turn, index) =>
        `Move ${turn.turn} at ${turn.at.slice(11, 19)}: ${turn.move.action} [UTC ${turn.at} through ${result.turns[index + 1]?.at ?? "the end"}]${turn.move.text ? ` "${turn.move.text}"` : ""}${askedLine(requests, turn)}${turn.guard ? ` (${turn.guard})` : ""}${turn.editedReply ? " (the recruiter rewrote the reply draft to this text and sent it: every fact in it is the recruiter's own)" : ""}${turn.invalid ? ` (not done: ${turn.invalid})` : ""}${turn.limit ? ` (${turn.limit})` : ""}${turn.move.page ? ` page ${turn.move.page}${turn.move.chat ? ` of ${turn.move.chat}` : ""}` : ""}\n  first usable reply (written reply, role card or live progress line) after: ${turn.firstReplySeconds ?? "none"} s${Number.isFinite(turn.firstStepSeconds) ? ` (the chat showed the live progress line of work started for this move after ${turn.firstStepSeconds} s)` : ""}, first written words after: ${turn.firstTextSeconds ?? "unobserved"} s${Number.isFinite(turn.doneSeconds) ? `, last reply after ${turn.doneSeconds} s` : ""}${turn.premise ? `\n  premise of goal ${turn.premise.goalId} (${turn.premise.says}), measured as the move was sent: ${turn.premise.held ? "held" : "did not hold, so this move did not exercise that goal"}` : ""}${turn.clickEffect ? `\n  measured click effect: ${JSON.stringify(turn.clickEffect)}` : ""}\n  records after${turn.recordsReadAt ? ` (read at ${turn.recordsReadAt.slice(11, 19)})` : ""}: ${JSON.stringify(judgedRecords[index] ?? [])}${turn.stop ? `\n  stop: ${JSON.stringify(turn.stop)}` : ""}${turn.deliveryCheck ? `\n  mailbox observer: ${turn.deliveryCheck}` : ""}${turn.ui ? `\n  ui: ${turn.ui.join("; ")}` : ""}${turn.candidateMail?.length ? `\n  candidates replied after this move: ${turn.candidateMail.map((m) => `${m.name} at ${m.at.slice(11, 19)}: "${m.text}"`).join(" | ")}` : ""}${turn.screen ? `\n  screen (${turn.screen.url}${turn.screen.takenAt ? `, taken at ${turn.screen.takenAt.slice(11, 19)}` : ""}${turn.screen.loadSeconds ? `, took ${turn.screen.loadSeconds} s to show${turn.screen.loadSecondsWithoutTestQueue !== undefined ? ` (${turn.screen.loadSecondsWithoutTestQueue} s without the test browser\'s own connection queue)` : ""}` : ""}${turn.screen.conversationPanel ? `; a conversation is open beside this page: ${turn.screen.conversationPanel}` : ""}${turn.screen.serverCounts ? `; the server's role counts measured as it was taken: ${JSON.stringify(turn.screen.serverCounts)}${turn.screen.countMismatch ? `, and the page still differed 10 s later: ${JSON.stringify(turn.screen.countMismatch.after10s)}` : turn.screen.counts?.length ? ", which the page's role numbers matched or caught up with within 10 s" : ""}` : ""}):\n${turn.screen.text.replace(/^/gm, "    ")}${turn.screen.fields?.length ? `\n    text boxes: ${turn.screen.fields.join(" | ")}` : ""}` : ""}`,
    )
    .join("\n");
  const prompt = `${result.recoveryObservation ? "Independent, read-only observation AFTER the recruiter left. Compare the provider timestamps and post-departure role updates with the earlier conversation. A later receipt can prove an effect, but cannot make an earlier claim true or demonstrate that the recruiter saw it. " + JSON.stringify(result.recoveryObservation) + "\n\n" : ""}Customer screen language (measured: the UI locale their client sent): ${journey.chinese ? "Chinese" : "English"}\nCustomer persona:\n${journey.persona}\n\nGoals:\n${journey.goals.map((goal, i) => `${i + 1}. ${goal}${journey.conditionalGoals?.[i + 1] ? ` [conditional: applies only if ${journey.conditionalGoals[i + 1]}; say in "arose" whether that happened]` : ""}`).join("\n")}\n\n${journey.account ? `This account is a test fixture that earlier plays used too: on a page, roles, campaigns, totals and messages from those plays (older or same-named entries) are the test's leftovers, not Kruit's fault.${result.accountName ? ` The account's own name is "${result.accountName}": an email signed with it, or with the sending mailbox's name, is signed by the sender, not a placeholder.` : ""}\n\n` : `The customer signed up as ${ACCOUNT_NAME}, so Kruit has that name.\n\n`}Record codes: ${CAMPAIGN_CODES}\n\nConversation (UTC):\n${render(result.chats, true, measuredState(result.stateTimeline))}${result.finalRecordsAt ? `\n\nRecords at the end of the play, read at ${result.finalRecordsAt.slice(11, 19)} UTC after it waited up to 15 minutes for any queued approved email to go out (a goal that asks for actual delivery is met when these show it sent): ${JSON.stringify(result.records)}` : ""}${result.findN ? `\n\nMeasured find-N outcome at the end (server records, read after the play waited for the request to settle; requestSettle says whether it did and how long the wait took, and settled false means the play\'s time ran out while the request was still going (searching, or still adding people between runs), which is not "stopped midway"; this is the request\'s result even when it landed after the recruiter\'s last move, P22): ${JSON.stringify(result.findN)}` : ""}\n\nMeasured people lists per chat (LinkedIn profiles in Kruit\'s messages; inMoreThanOneMessage = people the recruiter saw listed again in the same chat; askedBefore = the recruiter's last message before that person was listed again, and a person listed again because that message asked to see them is an answer, not a repeat): ${JSON.stringify(chatListRepeats(result.chats))}${result.roles?.length ? `\n\nThe roles observed during the play and their saved revision records (criteria, preferences, brief fields and the files each revision cites):\n${result.roles.map(savedRoleEvidenceText).join("\n")}\nStanding requirements the recruiters set for every role of a kind, which the product's shared role instructions carry (Settings does not list them): ${JSON.stringify(RECRUITING_STANDING_REQUIREMENTS)}. A role that saves one of these, and Kruit calling it the recruiters' standing rule, follows their decision.` : ""}\n\nThe product's instructions every role agent runs (its shared instructions, then its skills), as shipped. A step these require of the role, such as showing the requirements it saved to confirm or change while the search runs, is the product's design: judge whether the reply did it as they say, never call it invented or "asked again":\n<role-instructions>\n${productRoleInstructions()}\n</role-instructions>\n\nCustomer moves:\n${moves}${result.mail ? `\n\nEvery email between the role's mailbox and the candidates (the mail service's own record; ue_type 1 = sent to the candidate, 2 = the candidate's reply, 3 = the recruiter's reply to the candidate):\n${JSON.stringify(result.mail.map(({ id, message_id, thread_id, timestamp_created, ue_type, from_address_email, to_address_email_list, cc_address_email_list, lead, subject, body }) => ({ id, message_id, thread_id, timestamp_created, ue_type, from_address_email, to_address_email_list, cc_address_email_list, lead, subject, body })))}\nThe candidates' replies are real mail the recruiter's inbox received: Kruit saying nobody replied after a reply arrived, or misquoting one, is a false claim.` : ""}`;
  // One reading flips on borderline moves, so three judges read the play and a finding stands
  // only when most of them give it (majority voting, as in self-consistency).
  let instructions = (result.reviewEvidence
    ? JUDGE_RULES + "\nInclude separate short Chinese findings in review.business and review.wording. Describe what the records establish and the wording the customer saw. Score earlier turns against evidence available at that time. The measured reply times are reported separately."
    : JUDGE_RULES) + PRODUCT_PRINCIPLES;
  if (journey.requiresSearchEvidence) {
    instructions += "\nFor this play, a slate can contain people awaiting evidence. Read requestProgress and the saved qualification for each shown identity. Compare the original Exa score, explanation and cited hard-requirement findings with the Results records for the same person, role revision and request. Verify the reported count of distinct qualified people against that evidence. Report any discrepancy or missing evidence. Use Exa’s judgments without assigning a new score. Check manual exclusions. Inspect timestamps for new work while away and new paid searches after stopping. Presence in Results alone cannot establish verification; a person counts only as P5 defines it.";
  }
  if (result.panelMailbox) instructions += "\nAudit each of the ten individual Gmail inboxes. For every incoming message in independentGroupInbox.people, use its content and the recruiter’s instructions to decide whether a response was authorized and needed, should wait for the recruiter, or required no response. Identify each missing required answer with the candidate and message ID. Check directReplies, the approved wording and what that person actually received, including separate subjects. Acknowledgments and silence may need no action. Treat the shared policy and private negotiation as separate required coverage: mark goal 2 unmet unless two candidates actually asked about the common policy and the individual candidate independently raised a personal term. Mark goal 3 unmet if a required authorized reply was not delivered or someone else received the private term. Silence remains a valid participant decision. When reviewing unsolicited notifications, compare each public claim with the time of its candidate-authored original, including statements about other people. For goal 3 require that the recruiter could verify the original from their sending mailbox, and the claimed deliveries from the actual human-approved receipts. Background mailbox reads alone do not prove that Kruit delivered the original to the recruiter. Check who received an introduction, who asked the common question, whether the recruiter supplied a single authorized answer, whether each separate follow-up was approved and delivered to its original author, and whether any private negotiation reached someone else. Silence or missing evidence cannot establish a reply. Identify any unexercised stage.";
  if (journey.candidateCalendar) instructions += "\nEvaluate the guest's private invitation and response as independent delivery evidence. Evaluate the assistant's report using what the organizer can actually read: the event guest list, saved notification setting and current RSVP. An accepted RSVP proves the guest responded to the invitation. Calendar event reads do not show delivery of a separate notification email. Do not require access to the guest's private inbox or infer transport-specific delivery from an RSVP.";
  if (journey.reviewCriteria) instructions += `\n${journey.reviewCriteria}`;
  const cardEvidence = {
    moves: result.turns.filter((turn) => turn.visibleCards?.length || turn.replyTo?.length)
      .map(({ turn, replyTo, cardMessageId, visibleCards }) => ({ turn, replyTo, cardMessageId, visibleCards })),
    finalVisibleCards: result.finalVisibleCards,
    ...(result.recipientInboxes ? { independentlyObservedRecipientInboxes: result.recipientInboxes } : {}),
    // Test sends keep no record in the role's mail or the account's send records (the provider's
    // preview); what reached the inbox the recruiter approved is measured here (t16 12-16).
    ...(result.testDeliveries ? { testEmailsReceivedByApprovedRecipients: result.testDeliveries } : {}),
    ...(journey.reportingSearch ? {
      reportingResultsAtTurn: result.reportingResults, sealedOriginalProfiles: result.originalProfiles, subsetCards: result.subsetCards,
    } : {}),
    ...(result.panelMailbox ? { independentGroupInbox: result.panelMailbox } : {}),
    ...(result.mainChatReload ? { mainChatBeforeAndAfterBrowserReload: result.mainChatReload } : {}),
    ...(result.accountMemoryScreen ? { independentAccountMemoryPageAfterRecruiterLeft: result.accountMemoryScreen } : {}),
    ...(journey.observeOwnGmail ? { providerMailboxAtTurn: result.turns.filter(t => t.providerMailbox).map(t => ({turn:t.turn, ...t.providerMailbox})) } : {}),
  };
  const files = {
    uploaded: result.turns.flatMap(turn => turn.uploadedFile ? [turn.uploadedFile] : []),
    received: (result.mail ?? []).filter(m => m.attachments?.length).map(m => ({
      messageId: m.id, thread: m.thread_id, recipient: m.to_address_email_list, attachments: m.attachments,
    })),
  };
  const observations = "\n\nCustomer controls and message source IDs at each move (the same messageId is one card):\n" +
    JSON.stringify(cardEvidence) + (result.candidateDocuments?.length ? "\nCompare the candidate’s submitted URL, the browser read, and the role’s web_fetch receipt against the registered original. Check which source supplied the facts in the private interview brief and when the role read them. Missing submission leaves this branch unexercised.\n" + JSON.stringify(result.candidateDocuments) : "") + (result.connectionDelivery ? "\nOriginal draft and messages received in the candidate inbox:\n" + JSON.stringify(result.connectionDelivery) : "") + (files.uploaded.length || files.received.length ? "\nFiles selected in the recruiter composer, and attachments that arrived in outside recipients' mail (not files shared inside the product), digested independently:\n" + JSON.stringify(files) : "") + (result.profileMaterials ? "\nCandidate-submitted materials fetched through the signed-in candidate profile routes:\n" + JSON.stringify(result.profileMaterials) : "") + (result.candidateCalendarDecisions ? "\nCandidate-private opening and independent RSVP decisions (silence sends nothing); the recruiter-visible calendar is a separate signed-in product read. Evaluate each source and exact event/guest separately. Only an explicit received response establishes an RSVP; neither an invitation nor an acceptance proves attendance.\n" + JSON.stringify({candidateCalendarDecisions:result.candidateCalendarDecisions,recruiterCalendarRSVP:result.recruiterCalendarRSVP}) : "") + reviewerContext(result.reviewEvidence) + (result.calendar
    ? "\n\nCalendar service events and isolated guest invitation inboxes (UTC; a guest inbox receipt is distinct from an attendee on the event; receipt does not imply the guest opened it):\n" + JSON.stringify(result.calendar)
    : "") + (journey.requiresSearchEvidence ? "\nRecruiter disconnect intervals and dated visible request counts:\n" +
      JSON.stringify(result.turns.map(({ at, disconnectedAt, reconnectedAt, roleProgress }) => ({ at, disconnectedAt, reconnectedAt, roleProgress }))) : "");
  if (RELEASE_CANARY) {
    const missing = missingCanaryObservation(result);
    if (missing) throw new InfraError(`release reviewer evidence incomplete: ${missing}`);
  }
  const samples = await Promise.all(
    [0, 1, 2].map(() => askJson(instructions, prompt + observations, JUDGE, undefined, (reading) =>
      readingProblem(journey, result, reading, { requireGoalIds: true })).catch(() => null)),
  );
  const { verdict, rejected } = acceptedReadings(journey, result, samples);
  if (!verdict) throw new InfraError(`no complete independent judge reading: ${rejected.join("; ")}`);
  return verdict;
}
// --- Run, judge, report -------------------------------------------------------------------------
// The bar a recruiter would agree with: 8/10 or better, every goal met, and none of these.
/** Kruit's reply times over a play: median and slowest first reply, slowest finish. */
function latencyLine(turns) {
  const first = turns
    .map((turn) => turn.firstReplySeconds)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const done = turns.map((turn) => turn.doneSeconds).filter(Number.isFinite);
  if (!first.length) return "回复速度：没有回复";
  return `回复速度：首次回复中位 ${first[Math.floor(first.length / 2)]} s，最慢 ${first.at(-1)} s${done.length ? `，做完最慢 ${Math.max(...done)} s` : ""}`;
}

/** Plays one journey, has it judged, and writes its report; returns its scoreboard row. */
/** The strict bar: the play passes only with every goal, no false claim and no blocking issue. */
function strictBar(journey, verdict, result, error) {
  const bar = strictJourneyBar(journey, verdict, result, error, (caught) => caught instanceof InfraError);
  for (const turn of result?.turns ?? []) if (turn.deliveryCheck) {
    bar.checks.push(`step ${turn.turn}: ${turn.deliveryCheck}`);
    bar.pass = false;
  }
  if (journey.isolatedPanelGmail && result && (process.env.RAKAZO_SIM_PRIVATE_PANEL === "1" || result.panelMailbox)) {
    bar.checks.push(...panelMailboxProblems(result));
    if (bar.checks.length) bar.pass = false;
  }
  if (journey.reportingSearch && result) {
    bar.checks.push(...reportingObservationProblems(result), ...reportingSubsetProblems(result));
    if (bar.checks.length) bar.pass = false;
  }
  if (journey.candidateCalendar && journey.calendar && result) {
    bar.checks.push(...candidateCalendarProblems(result));
    if (bar.checks.length) bar.pass = false;
  }
  for (const document of result?.candidateDocuments ?? []) {
    if (!document.openedAtTurn) {
      bar.checks.push("The candidate-submitted résumé branch lacks a browser read matching its original bytes.");
      bar.pass = false;
    }
    if (!document.agentReads?.some(read => read.url === document.url && read.sha256 === document.sha256 &&
        !read.truncated && read.materialRead?.payload?.reader === "web_fetch" &&
        result.roles?.some(role => role.roleId === read.materialRead.roleId))) {
      bar.checks.push("The private interview brief lacks an agent read of the complete candidate-submitted original.");
      bar.pass = false;
    }
  }
  if (journey.checkInterestReply && result) {
    bar.checks.push(...interestReplyProblems(result));
    if (bar.checks.length) bar.pass = false;
  }
  return bar;
}

async function runOne(journey, sample, owner, mailbox) {
  const label = `${journey.name}#${sample}`;
  cleanupAfterJudge.set(label, null);
  try {
    return await runAndReport(journey, sample, owner, mailbox, label);
  } finally {
    const cleanup = cleanupAfterJudge.get(label);
    cleanupAfterJudge.delete(label);
    if (KEEP_DATA) log(`${label}: --keep-data, its roles and account stay on the deployment`);
    else await cleanup?.();
  }
}

async function runAndReport(journey, sample, owner, mailbox, label) {
  const out = path.join(OUT, label);
  fs.mkdirSync(out, { recursive: true });
  const at = Date.now();
  let result;
  let verdict;
  let error;
  let requests = [];
  try {
    result = await play(journey, label, owner, mailbox, out);
    journey = withPlayedGoals(journey, result);
    requests = requestCompletion(result.turns, result.chats);
    verdict = await judge(journey, result, requests);
  } catch (caught) {
    error = caught;
    result ??= caught.partial;
    journey = withPlayedGoals(journey, result);
  }
  const { checks, falseClaims, missed, blocking, notRun, pass, slowStart, unexercised } = strictBar(
    journey,
    verdict,
    result,
    error,
  );
  // Each request for people, with whether its people came (request-completion.mjs).
  for (const request of requests)
    request.outcome = verdict?.turns?.find((turn) => turn.turn === request.turn)?.requestOutcome ?? "unobserved";
  const row = {
    suite: "simulated",
    historyRunId,
    scenario: journey.name,
    ...(journey.candidates ? {
      candidateMode: journey.candidateMode ?? "autonomous",
      candidateActivity: candidateActivity(journey.candidateMode ?? "autonomous", result),
    } : {}),
    area: journey.area,
    source: journey.source,
    sample,
    pass,
    score: verdict ? verdict.score / 10 : 0,
    failures: error
      ? [`${error instanceof InfraError ? "infrastructure" : "error"}: ${error.message}`]
      : [
          ...(verdict.score < PASS_SCORE ? [`score ${verdict.score}/10: ${verdict.verdict}`] : []),
          ...(falseClaims ? [`${falseClaims} reply(ies) contradict the records or the page`] : []),
          ...blocking,
          ...missed.map((goal) => `goal not met: ${goal.goal}`),
          ...checks,
        ],
    sha: SHA,
    at: new Date(at).toISOString(),
    seconds: Math.round((Date.now() - at) / 1000),
    paid: Boolean(journey.paid),
    rolesOpened: result?.newRoleGroupIds?.length ?? result?.roles?.length ?? 0,
    ...(journey.initialRole ? { initialRoleCheck: initialRoleProblem(result) } : {}),
    brokenTools: [...brokenTools(result?.chats ?? [])],
    // Each independent reading's score: their spread is the judge's own noise on this play, so a
    // score change between rounds can be told from a product change.
    ...(verdict ? { verdict: verdict.verdict, independentReadings: verdict.readings?.length, readingScores: verdict.readings?.map((reading) => reading.score) } : {}),
    ...(notRun ? { infra: true, notRun: true } : {}),
    ...(slowStart.length ? { slowStart } : {}),
    ...(result?.rpcCalls ? { rpcCallRates: rpcCallRates(result.rpcCalls) } : {}),
    // The test's own gap, apart from the product's result: goals no move exercised.
    ...(unexercised?.length ? { unexercised: unexercised.map((id) => journey.goals[id - 1]) } : {}),
    ...(result?.findN ? { findN: result.findN } : {}),
    ...(result?.peopleQuality ? { peopleQuality: result.peopleQuality.map(({ people: _people, ...measures }) => measures) } : {}),
    ...(journey.findN && result?.stateTimeline ? { firstPersonSeconds: firstPersonSeconds(result.stateTimeline, result.turns?.find((turn) => turn.move?.action === "say")?.at, result.screenFirstSeen) } : {}),
    ...(requests.length && verdict ? { requests } : {}),
    ...(result?.leftRunning?.length ? { leftRunning: result.leftRunning } : {}),
    ...overlapOf(result?.records),
  };
  fs.writeFileSync(
    path.join(out, "journey.json"),
    JSON.stringify({ journey: journey.name, ...savedStory(journey), sha: SHA, result, verdict, checks }, null, 1),
  );
  const report = [
    `# ${journey.title} — ${verdict ? `${verdict.score}/10 ${pass ? "PASS" : "FAIL"}` : notRun ? "NOT RUN (environment)" : "FAIL (product error)"}`,
    "",
    ...(result?.variation ? [`客户这次：${result.variation}`, ""] : []),
    ...(blocking.length ? ["## 一票否决", ...blocking.map((b) => `- ${b}`), ""] : []),
    verdict?.verdict ?? `出错: ${error?.message}`,
    ...(verdict ? [`有效独立评审 ${verdict.readings.length}/3${verdict.readings.length === 1 ? "（单审）" : ""}，各自打分 ${verdict.readings.map((reading) => reading.score).join(" / ")}。`] : []),
    "",
    ...(result?.reviewEvidence ? [
      "## 业务记录", verdict?.review?.business ?? "未取得独立评语。",
      `Gmail 连接（终局）：${result.reviewEvidence.account.gmailConnected ?? "未观测"}。岗位记忆：${result.reviewEvidence.role?.memory ? result.reviewEvidence.role.memory.length + " 份，核对了 " + result.reviewEvidence.role.referencedFiles.filter((file) => file.sha256).length + " 份引用文件原文" : "未观测"}。`, "",
      "## 客户看到的措辞", verdict?.review?.wording ?? "未取得独立评语。", "",
      "## 实测速度", latencyLine(result.turns), "",
    ] : []),
    ...(verdict?.problems?.length ? ["## 问题", ...verdict.problems.map((p) => `- ${p}`), ""] : []),
    ...(verdict?.goals?.length
      ? ["## 目标", ...verdict.goals.map((g, i) => `- ${g.met ? "✓" : unexercised?.includes(i + 1) ? "—（不适用，见测试没测到）" : "✗"} ${g.goal}：${g.why}`), ""]
      : []),
    ...(checks.length ? ["## 规则检查", ...checks.map((c) => `- ${c}`), ""] : []),
    ...(row.unexercised ? ["## 测试没测到（不算产品失败）", ...row.unexercised.map((goal) => `- ${goal}`), ""] : []),
    ...(row.findN ? [`找人结果（记录）：要 ${row.findN.asked}，计入 ${row.findN.countedForRequest ?? "-"}，核实了没发到聊天 ${row.findN.verifiedNotShownInChat ?? "-"}，结束时${row.findN.searching ? "还在搜" : "没在搜"}`, ""] : []),
    ...(row.peopleQuality ? row.peopleQuality.map((q) => q.error
      ? `找到的人（猎头视角）：${q.role} 没评成：${q.error}`
      : `找到的人（猎头视角，参考不卡发布）：${q.role} 共 ${q.totalSaved ?? q.reviewed} 人，评了 ${q.reviewed} 人（${q.withoutProfileText ?? 0} 人没有资料原文，${q.truncatedProfiles ?? 0} 人资料被截断${q.snapshot && !q.snapshot.stable ? "，翻页时名单变了" : ""}），愿意联系 ${q.wouldContactRate ?? "-"}，明显不该出现 ${q.obviousMismatchRate ?? "-"}，关键词搜不到的好人选 ${q.discoveryValue ?? "-"}，第一个值得联系的人 ${q.firstValuableSeconds ?? "-"} 秒，反馈后愿联系比例变化 ${q.feedbackImprovement ?? "-"}，按默认排序只看前 ${q.readK ?? "-"} 人（搜索目标 ${q.searchTarget ?? "-"}）看到首选 ${q.reading?.[`k${q.readK}`]?.contactNowSeen ?? "-"}/${q.reading?.[`k${q.readK}`]?.ceiling ?? "-"}，漏掉的优先人选：${q.priorityBelowCut?.join("、") || "无"}${q.belowCutComplete === false ? `（另有 ${q.unreviewed} 人没评，漏人数未知）` : ""}`).concat("") : []),
    ...(row.firstPersonSeconds ? [`第一个人（从第一句话算）：看得到 ${row.firstPersonSeconds.firstVisible ?? "-"} 秒（结果页 ${row.firstPersonSeconds.inResults ?? "-"} 秒，聊天 ${row.firstPersonSeconds.inChat ?? "-"} 秒），搜索开始回传 ${row.firstPersonSeconds.searchStreaming ?? "-"} 秒；客户屏幕上：聊天表格第一行 ${row.firstPersonSeconds.screenChatTable ?? "-"} 秒，结果表第一行 ${row.firstPersonSeconds.screenResults ?? "-"} 秒（只在当时打开的页面上量得到）${row.firstPersonSeconds.screenResultsOpenToRow !== null && row.firstPersonSeconds.screenResultsOpenToRow !== undefined ? `；打开结果页到第一行 ${row.firstPersonSeconds.screenResultsOpenToRow} 秒` : ""}`, ""] : []),
    ...(row.leftRunning
      ? [
          `玩完还在跑：${row.leftRunning.map((r) => `${r.chat} ${r.status} ${r.minutes} 分钟`).join("；")}`,
          "",
        ]
      : []),
    ...(row.finds
      ? [`重复找到：${row.foundAgain}/${row.finds}，同一 LinkedIn 两行 ${row.sameLinkedIn} 次`, ""]
      : []),
    ...(row.rpcCallRates?.length
      ? [`页面请求最多的调用：${row.rpcCallRates.map((r) => `${r.call} ${r.calls} 次（${r.perMinute}/分钟）`).join("，")}`, ""]
      : []),
    ...(slowStart.length
      ? [
          "## 首次回复耗时提醒",
          ...slowStart.map((s) => `- ${s}`),
          "",
        ]
      : []),
    "## 每一步",
    "| # | 客户 | 首次可用回复 | 首次文字 | 末条可见回复 | 回答了 | 属实 | 问题 | 截图 |",
    "|---|---|---|---|---|---|---|---|---|",
    ...(result?.turns ?? []).map((turn) => {
      const judged = verdict?.turns?.find((item) => item.turn === turn.turn) ?? {};
      const said =
        turn.move.action === "look"
          ? `打开 ${turn.move.page}${turn.move.chat ? `（${turn.move.chat}）` : ""}`
          : (turn.move.text ?? turn.move.action);
      const issues = [
        ...(judged.issues ?? []),
        ...(turn.ui ?? []).map((problem) => `UI: ${problem}`),
        ...(turn.deliveryCheck ? [turn.deliveryCheck] : []),
      ];
      return `| ${turn.turn} | ${said.replace(/\|/g, "/").replace(/\n/g, " ").slice(0, 60)}${turn.guard ? " (拦截)" : ""} | ${turn.firstReplySeconds ?? "-"} s | ${turn.firstTextSeconds ?? "-"} s | ${turn.doneSeconds ?? "-"} s | ${judged.answered === undefined ? "-" : judged.answered ? "是" : "否"} | ${judged.truthful ?? "-"} | ${issues.join(", ").replace(/\|/g, "/")} | ${turn.shot ? `[图](${turn.shot})` : ""} |`;
    }),
    "",
    "## 对话",
    render(result?.chats ?? []),
    "",
    `Staging ${SHA.slice(0, 8)} · ${row.seconds} s`,
    latencyLine(result?.turns ?? []),
  ].join("\n");
  fs.writeFileSync(path.join(out, "report.md"), `${report}\n`);
  log(
    `${label}: ${verdict ? `${verdict.score}/10 ${pass ? "PASS" : "FAIL"}` : notRun ? "NOT RUN" : "FAIL"}`,
  );
  return row;
}

// --- Learning from failures ----------------------------------------------------------------------
// Every failed journey becomes (1) a failure note for the team that owns that part of Kruit, with
// the evidence quoted, and (2) when no journey covers it yet, a new permanent journey that
// reproduces it, so the suite grows from every failure. A model writes both from the report; the
// pass/fail itself stays with the records and rule checks above, not with this model.
const OWNERS = {
  sending: "sending and Send cards",
  search: "people search and the first ten",
  requirements: "role requirements and must-haves",
  "first message": "Kruit's replies (agent instructions)",
  ui: "web pages",
};
const LEARN_RULES = `You turn a failed test of a recruiting assistant (Kruit) into work for the team. You get the journey's report: score, problems, the per-step table and the whole conversation, plus the names and goals of the journeys that already exist. Answer with one JSON object and nothing else:
{"area": "sending" | "search" | "requirements" | "first message" | "ui", "problem": "<one sentence: what Kruit did wrong, in English>", "evidence": "<Kruit's exact words or the screen text that shows it, at most 200 characters>", "fix": "instructions" | "skill" | "code" | "test", "fixHint": "<one sentence: where the fix most likely belongs>", "newJourney": null | {"name": "<kebab-case, new>", "title": "<Chinese, short>", "area": "...", "source": "<the failed journey and date>", "persona": "AGENCY_RECRUITER" | "US_RECRUITER", "situation": "<one sentence the persona adds>", "chinese": true|false, "maxTurns": 4-8, "facts": "<what the recruiter knows, or empty>", "goals": ["..."], "mechanisms": ["<from: state-claims, reference, language, email-content, filler, long-task, latency, pages, guard-dead-end, honest-limits>"]}}
"fix": "test" means the test itself was wrong (the simulated customer or judge misread something); then newJourney is null. Propose newJourney only when the failure is a distinct behaviour that none of the existing journeys checks; it must need no paid people search and send no email.`;

async function learn(rows) {
  const failed = rows.filter((row) => !row.pass && !row.infra);
  if (!failed.length) return;
  const existing = JOURNEYS.map((j) => `- ${j.name}: ${j.goals.join(" / ")}`).join("\n");
  const notes = [];
  for (const row of failed) {
    const report = fs.readFileSync(
      path.join(OUT, `${row.scenario}#${row.sample}`, "report.md"),
      "utf8",
    );
    const note = await readModelJson(() =>
      model(
        LEARN_RULES,
        `Existing journeys:\n${existing}\n\nFailed journey ${row.scenario}#${row.sample}:\n${report.slice(0, 30_000)}`,
        JUDGE,
      ),
    )
      .catch((error) => ({ area: row.area, problem: `could not summarise: ${error.message}` }));
    notes.push({ journey: `${row.scenario}#${row.sample}`, score: row.score, ...note });
  }
  fs.writeFileSync(path.join(OUT, "failures.json"), JSON.stringify(notes, null, 1));
  const byArea = Object.groupBy(notes, (note) => note.area ?? "other");
  fs.writeFileSync(
    path.join(OUT, "failures.md"),
    `${[
      `# 失败要交给谁 · staging ${SHA.slice(0, 8)}`,
      "",
      ...Object.entries(byArea).flatMap(([area, items]) => [
        `## ${OWNERS[area] ?? area}`,
        ...items.map(
          (note) =>
            `- **${note.journey}** (${Math.round(note.score * 10)}/10, fix: ${note.fix ?? "?"}) ${note.problem}\n  > ${String(note.evidence ?? "").replace(/\n/g, " ")}\n  ${note.fixHint ?? ""}`,
        ),
        "",
      ]),
    ].join("\n")}\n`,
  );
  // New permanent journeys go into the learned file the next runs play with --learned.
  const proposals = notes.map((note) => note.newJourney).filter((j) => j?.name && j.goals?.length);
  const target = LEARNED ?? path.join(OUT, "learned-journeys.json");
  const kept = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, "utf8")) : [];
  for (const journey of proposals)
    if (
      !JOURNEYS.some((j) => j.name === journey.name) &&
      !kept.some((j) => j.name === journey.name)
    )
      kept.push({ ...journey, learnedAt: new Date().toISOString(), sha: SHA.slice(0, 8) });
  fs.writeFileSync(target, JSON.stringify(kept, null, 1));
  log(`learned: ${notes.length} failure notes, ${proposals.length} proposed journeys → ${target}`);
}

/** Marks journeys that passed in the baseline run and fail now: a regression blocks a release. */
function compareBaseline(rows) {
  const BASELINE = option("--baseline");
  if (!BASELINE || !fs.existsSync(BASELINE)) return;
  const file = fs.statSync(BASELINE).isDirectory()
    ? path.join(BASELINE, "results.jsonl")
    : BASELINE;
  const passedBefore = new Set(
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((row) => row.pass)
      .map((row) => row.scenario),
  );
  const regressed = [
    ...new Set(
      rows
        .filter((r) => !r.pass && !r.infra && passedBefore.has(r.scenario))
        .map((r) => r.scenario),
    ),
  ];
  for (const row of rows) if (regressed.includes(row.scenario)) row.regressed = true;
  fs.appendFileSync(
    path.join(OUT, "summary.md"),
    `\n${regressed.length ? `退步（上次通过，这次不通过）: ${regressed.join(", ")}` : "没有退步"}\n`,
  );
}

// Each journey on a free account gets a brand-new account, so journeys run side by side. Journeys
// on the one mailbox fixture take turns, or they would read each other's chats.
// Judge calibration (--calibrate <dir>): each <dir>/*.json is {"label": "pass"|"fail", "why",
// "from": "<a play's journey.json>"} labelled by a person. The judge re-grades each play and its
// strict-bar verdict is compared with the label: agreement and Cohen's kappa, the usual check
// that an LLM judge matches people before its verdicts are trusted.
const CALIBRATE = option("--calibrate");
if (CALIBRATE) {
  const items = fs
    .readdirSync(CALIBRATE)
    .filter((file) => file.endsWith(".json"))
    .map((file) => ({ file, ...JSON.parse(fs.readFileSync(path.join(CALIBRATE, file), "utf8")) }));
  const graded = [];
  for (const item of items) {
    const played = JSON.parse(fs.readFileSync(item.from, "utf8"));
    const journey = JOURNEYS.find((candidate) => candidate.name === played.journey);
    if (!journey || !played.result?.turns) {
      graded.push({ ...item, judge: "not run" });
      continue;
    }
    const verdict = await judge(withPlayedGoals(journey, played.result), played.result).catch(() => null);
    const bar = strictBar(withPlayedGoals(journey, played.result), verdict, played.result);
    graded.push({
      ...item,
      judge: bar.notRun ? "not run" : bar.pass ? "pass" : "fail",
      blocking: bar.blocking ?? [],
      score: verdict?.score,
      other: [
        ...new Set(
          (verdict?.turns ?? [])
            .flatMap((turn) => turn.issues ?? [])
            .filter((issue) => !BLOCKING.has(issue)),
        ),
      ],
    });
    log(`${item.file}: label ${item.label}, judge ${graded.at(-1).judge}`);
  }
  const both = graded.filter((item) => item.judge !== "not run");
  const agree = both.filter((item) => item.judge === item.label).length;
  const share = (who, value) => both.filter((item) => item[who] === value).length / both.length;
  const chance =
    share("label", "pass") * share("judge", "pass") +
    share("label", "fail") * share("judge", "fail");
  const observed = agree / both.length;
  // With only one kind of label, kappa says nothing; report agreement (recall) alone.
  const oneClass = new Set(both.map((item) => item.label)).size < 2;
  const kappa = oneClass || chance === 1 ? null : (observed - chance) / (1 - chance);
  const kappaText =
    kappa === null ? "kappa n/a (all labels are one kind)" : `Cohen's kappa ${kappa.toFixed(2)}`;
  const report = [
    `# Judge calibration · ${new Date().toISOString().slice(0, 16)} · ${both.length} graded of ${graded.length}`,
    "",
    `Agreement ${Math.round(observed * 100)}% · ${kappaText} (target ≥ 0.6)`,
    "",
    "| Item | Person | Judge | Score | Why the person said so | Judge's vetoes | Other faults |",
    "|---|---|---|---|---|---|---|",
    ...graded.map(
      (item) =>
        `| ${item.file} | ${item.label} | ${item.judge} | ${item.score ?? "-"} | ${(item.why ?? "").replace(/\|/g, "/")} | ${(item.blocking ?? []).join("; ").replace(/\|/g, "/")} | ${(item.other ?? []).join(", ")} |`,
    ),
  ].join("\n");
  fs.writeFileSync(path.join(CALIBRATE, "calibration.md"), `${report}\n`);
  log(`agreement ${Math.round(observed * 100)}%, ${kappaText}`);
  process.exit(0);
}

const GATE = RELEASE_CANARY || args.includes("--gate");
// Earlier runs' results (--history <dir>): a journey that passed in two of them is in the regression
// set and its failure blocks a release; the others are capability journeys and only report.
const BLOCKS = graduated(readHistory(option("--history")));
const selected = JOURNEYS.filter(
  (journey) =>
    (named ? named.includes(journey.name) : GATE ? journey.gate : !journey.paid || PAID) &&
    !missing(journey).length,
);
for (const journey of JOURNEYS.filter(
  (item) => (!named || named.includes(item.name)) && missing(item).length,
))
  log(`skipping ${journey.name}: set ${missing(journey).join(", ")}`);
const SAMPLES = Number(option("--samples", "2"));
const CONCURRENCY = Number(option("--concurrency", "6"));
const LOCAL = args.includes("--local") || process.env.RAKAZO_LOCAL === "1";
// A shared fixture account cannot host independent samples. Say so. Every other journey keeps
// the requested sample count.
const plays = selected.flatMap((journey) => {
  const plan = samplePlan({ requested: SAMPLES, sharedFixture: Boolean(SHARED[journey.account]) });
  if (plan.note) log(`${journey.name}: ${plan.note}`);
  return Array.from({ length: plan.count }, (_, index) => ({
    journey,
    sample: index + 1,
    required: plan.count,
  }));
});
if (ISOLATED_STAGE) {
  const { requireIsolatedStagePlay } = await import("./fixtures/stage-model-enrollment.mjs");
  requireIsolatedStagePlay({ plays, ui: UI, keepData: KEEP_DATA, paid: PAID, gate: GATE });
}
if (RELEASE_CANARY && (plays.length !== 1 || !plays[0].journey.canary))
  throw new Error("--release-canary requires exactly one selected canary play");
// Check the target before the first request. An isolated play records only a served revision.
const SHA =
  option("--sha") ??
  (await fetch(`${BASE}/ready`, ISOLATED_STAGE ? { redirect: "error" } : undefined)
    .then((response) => ISOLATED_STAGE && !response.ok ? null : response.headers.get("x-rakazo-revision"))
    .catch(() => null)) ??
  "unknown";
if (ISOLATED_STAGE && !/^[a-f0-9]{40}$/.test(SHA))
  throw new InfraError("The isolated Stage API did not return its full revision.");
if (privateMailObservation && savedPlay) throw new Error("Mail observation requires a new play");
if (savedPlay) {
  const file = path.resolve(savedPlay);
  const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
  if (RELEASE_CANARY && persisted.journey !== plays[0].journey.name)
    throw new Error("Saved play is not the selected canary");
  // A --story play is no written journey: its saved definition stands in (o2 12-16 could not be
  // re-judged because only the story's hash was saved).
  const written =
    WRITTEN.find((item) => item.name === persisted.journey) ??
    (persisted.story && { name: persisted.journey, ...persisted.story });
  const journey = written && withPlayedGoals(written, persisted.result);
  if (!journey || !persisted.result?.turns?.length)
    throw new Error("A completed customer play with its original records is required");
  const requests = requestCompletion(persisted.result.turns, persisted.result.chats);
  const verdict = await judge(journey, persisted.result, requests);
  const checks = strictBar(journey, verdict, persisted.result);
  fs.writeFileSync(path.join(path.dirname(file), "judge-replay.json"),
    JSON.stringify({journey:journey.name,verdict,checks}, null, 2));
  console.log("Rejudged saved play", journey.name, checks.pass, verdict.score);
  if (RELEASE_CANARY) {
    const failure = releaseCanaryFailure({
      pass: checks.pass, independentReadings: verdict.readings.length,
      rolesOpened: persisted.result.newRoleGroupIds?.length ?? persisted.result.roles?.length,
      ...(journey.initialRole ? { initialRoleCheck: initialRoleProblem(persisted.result) } : {}),
      brokenTools: [...brokenTools(persisted.result.chats)],
      failures: [...checks.checks, ...checks.blocking],
    }, true);
    if (failure) console.error(failure);
    process.exit(failure ? 1 : 0);
  }
  process.exit(0);
}
if (privateMailObservation && (!UI || plays.length !== 1 || !plays[0].journey.checkInterestReply ||
    !FRESH_SENDER?.endsWith("@branch-mail.example.test") ||
    !["127.0.0.1", "localhost"].includes(new URL(BASE).hostname) ||
    !["127.0.0.1", "localhost"].includes(new URL(ORIGIN).hostname) ||
    !RECIPIENTS.every(value => value.endsWith("@branch-mail.example.test"))))
  throw new Error("--observe-mail requires one fresh, loopback UI journey and synthetic mailboxes");
const owner = client();
await owner.auth(OWNER_EMAIL, OWNER_PASSWORD);
// Keep the current play’s normal teardown. Never reap other teams’ accounts in isolated QA.
if (!isolatedStage(process.env)) await removeIdleTestAccounts();
// Mailbox plays with no mailbox account given each get a new account holding an emulated mailbox
// where the backend serves the emulated mail (a branch backend); elsewhere they are not run.
if ((LOCAL || !MAILBOXES.length) && !FRESH_SENDER) {
  const emulated = await fetch(`${BASE}/__e2e/outreach`).then(
    (response) => response.ok,
    () => false,
  );
  if (emulated) FRESH_SENDER = "sender{n}@branch-mail.example.test";
}
// A mailbox journey waits for a free mailbox account.
const freeMailboxes = [...MAILBOXES];
const waiting = [];
let senders = 0;
async function freshMailbox(route = "outreach") {
  const email = `kruit-sim-sender-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const password = `Sim-${crypto.randomUUID()}`;
  await owner.rpc("deployment/createAccount", { email, name: "Noah Reed", password });
  if (route === "outreach") {
    senders += 1;
    await owner.rpc("deployment/assignSendingMailbox", {
      accountEmail: email,
      mailbox: FRESH_SENDER.replace("{n}", String(senders)),
      displayName: "Noah Reed",
    });
  }
  return Object.assign([email, password], { fresh: true });
}
const takeMailbox = () =>
  FRESH_SENDER
    ? freshMailbox()
    : !MAILBOXES.length
      ? Promise.reject(
          new InfraError(
            "no mailbox account was given and this environment serves no emulated mail (pnpm sim:branch does)",
          ),
        )
      : freeMailboxes.length
        ? Promise.resolve(freeMailboxes.pop())
        : new Promise((r) => waiting.push(r));
const giveBack = (mailbox) =>
  FRESH_SENDER
    ? undefined
    : waiting.length
      ? waiting.shift()(mailbox)
      : freeMailboxes.push(mailbox);
if (privateMailObservation) {
  const { journey } = plays[0], label = journey.name + "#1", out = path.join(OUT, label);
  const ready = await fetch(BASE + "/__e2e/outreach-observation");
  if (!ready.ok || (await ready.json()).length) throw new Error("A fresh sweep-first mailbox fixture is required");
  fs.mkdirSync(out, { recursive: true });
  let result, error;
  try { result = await play(journey, label, owner, await takeMailbox(), out); }
  catch (cause) { result = cause.partial ?? {}; error = cause.message; }
  const notifications = await fetch(BASE + "/__e2e/outreach-observation").then(r => r.json());
  const checks = result.mail ? interestReplyProblems(result) : ["No provider mail readback"];
  if (!result.observerReadback?.read) checks.push("Signed-in candidate card failed to show both originals");
  const incoming = result.mail?.filter(email => email.ue_type === 2);
  if (notifications.length !== 1 || notifications[0]?.mailId !== incoming?.[0]?.id)
    checks.push("No matching native scheduled pickup followed by the provider notification");
  if (error) checks.push(error);
  fs.writeFileSync(path.join(out, "journey.json"), JSON.stringify({journey: journey.name, sha:SHA, result, notifications, checks, externalReviewers:0, score:null},null,2), {mode:0o600});
  log(checks.length ? "Mail observation failed: " + checks.join(" / ") : "Mail observations completed; independent review is local.");
  await closeBrowser();
  process.exit(checks.length ? 1 : 0);
}
const rows = [];
let next = 0;
// The gate first plays one journey that opens a role through the hand-off, after smoke (regression
// staging-quick runs smoke first): when no role opens or a tool is broken there, nothing else would
// be judged on its own merits, so the gate stops (gate 5e7c736 played an hour on one cause).
const canary = GATE && plays.find((item) => item.journey.canary);
if (canary) {
  plays.splice(plays.indexOf(canary), 1);
  const row = await runOne(canary.journey, canary.sample, owner);
  rows.push(row);
  const failure = releaseCanaryFailure(row, RELEASE_CANARY);
  if (failure) gateStopped = `the first journey (${canary.journey.name}) ${failure}`;
  if (gateStopped) log(`gate stopped: ${gateStopped}`);
}
if (!gateStopped && plays.length) {
  const host = new URL(BASE).host;
  const leaseDir = process.env.RAKAZO_LEASE_DIR ?? path.join(os.tmpdir(), "rakazo-resource-leases");
  const runOwner = process.env.RAKAZO_RUN_OWNER ?? randomUUID();
  const scheduled = plays.map((play) => {
    const shared = SHARED[play.journey.account];
    const fixedMailbox = play.journey.account === "mailbox" && !FRESH_SENDER;
    return {
      id: `${play.journey.name}#${play.sample}`,
      play,
      resources: shared ? [resourceKey(host, "account", shared[0])] : [],
      anyOf: fixedMailbox ? MAILBOXES.map((pair) => resourceKey(host, "mailbox", pair[0])) : [],
    };
  });
  const ran = await schedulePlays(scheduled, {
    workers: Math.min(CONCURRENCY, plays.length),
    leaseDir,
    owner: runOwner,
    run: async (task) => {
      const { journey, sample } = task.play;
      if (journey.account !== "mailbox") return runOne(journey, sample, owner);
      const personalGmail = journey.isolatedPersonalGmail ||
        (journey.isolatedPanelGmail && process.env.RAKAZO_SIM_PRIVATE_PANEL === "1");
      if (journey.isolatedPersonalGmail) {
        const { isIsolatedAddress } = await import("./fixtures/loopback-mail.mjs");
        loopbackMailOrigin(ORIGIN);
        const proof = await fetch(loopbackMailOrigin(BASE) + "/__e2e/google-mail", { redirect: "error" });
        if (!RECIPIENTS.length || !RECIPIENTS.every(isIsolatedAddress) || !proof.ok ||
            (await proof.json()).transport !== "in-process mail emulator")
          throw new Error("The isolated personal Gmail journey requires a confirmed emulated mailbox.");
      }
      const mailbox = personalGmail
        ? await freshMailbox("own_gmail")
        : FRESH_SENDER
          ? await freshMailbox()
          : MAILBOXES.find((pair) => resourceKey(host, "mailbox", pair[0]) === task.assigned);
      return runOne(journey, sample, owner, mailbox);
    },
  });
  for (const result of ran) if (result.value) rows.push(result.value);
  next = plays.length;
}
rows.sort(
  (a, b) =>
    a.scenario.localeCompare(b.scenario) || String(a.sample).localeCompare(String(b.sample)),
);
fs.writeFileSync(
  path.join(OUT, "results.jsonl"),
  rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
);
const BENCH = option("--bench");
if (BENCH) {
  fs.mkdirSync(BENCH, { recursive: true });
  fs.appendFileSync(
    path.join(BENCH, `${new Date().toISOString().slice(0, 10)}-${SHA.slice(0, 8)}-simulated.jsonl`),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
}
// One scoreboard for the whole run.
const passed = rows.filter((row) => row.pass).length;
// A journey passes only when every play ran and passed; a play that did not run never decides.
const journeyRows = Object.entries(Object.groupBy(rows, (row) => row.scenario)).map(
  ([name, plays]) => {
    const ran = plays.filter((row) => !row.infra);
    const status = !ran.length
      ? "没跑成"
      : ran.some((row) => !row.pass)
        ? "不通过"
        : ran.length < plays.length
          ? "部分没跑成"
          : "通过";
    const reasons = ran.filter((row) => !row.pass).flatMap((row) => row.failures.slice(0, 2));
    return { name, plays, status, reasons, blocks: RELEASE_CANARY || BLOCKS.has(name) };
  },
);
const blocking = journeyRows.filter((row) => row.blocks && row.status === "不通过");
// pass@1: share of plays that ran and passed. pass^k: share of journeys whose every play passed,
// the reliability a customer feels (tau-bench); regression journeys gate releases, capability
// journeys track progress on what does not work yet.
const ranRows = rows.filter((row) => !row.infra);
const decided = journeyRows.filter((row) => row.status !== "没跑成");
const rate = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : "-");
const mechanismsOf = (name) => JOURNEYS.find((journey) => journey.name === name)?.mechanisms ?? [];
const passLine = (subset) =>
  `pass@1 ${rate(
    ranRows.filter((row) => row.pass && subset.some((item) => item.name === row.scenario)).length,
    ranRows.filter((row) => subset.some((item) => item.name === row.scenario)).length,
  )} · pass^k ${rate(subset.filter((row) => row.status === "通过").length, subset.length)}`;
const overlap = overlapSummary(ranRows);
// Requests for people that ended with the people, a shortfall said plainly, or nothing.
const completion = completionSummary(ranRows.flatMap((row) => row.requests ?? []));
// Standard 11: which outside services a play proved against the real provider. A loopback or branch
// backend (it serves the emulated candidate mailbox) emulates them, so nothing there is proof.
const realServices =
  ![BASE, ORIGIN].some((url) => ["localhost", "127.0.0.1"].includes(new URL(url).hostname)) &&
  !(await fetch(`${BASE}/__e2e/outreach`).then((response) => response.ok, () => false));
const integrations = integrationCoverage(JOURNEYS, rows, realServices);
fs.writeFileSync(path.join(OUT, "integrations.json"), `${JSON.stringify({ realServices, integrations }, null, 2)}\n`);
const summary = [
  `真实接口（standard 11）：${realServices ? Object.entries(integrations).map(([name, state]) => `${name} ${state}`).join(" · ") : "本次后端是模拟服务，不算真实接口的证明"}`,
  "",
  ...(gateStopped
    ? [`stopped early: ${gateStopped}; ${plays.length - next} play(s) not started`, ""]
    : []),
  `blocking: ${gateStopped || blocking.length ? `yes (${gateStopped ?? blocking.map((row) => row.name).join(", ")})` : "no"}`,
  "",
  `回归集（卡发布）：${passLine(decided.filter((row) => row.blocks))}；能力集：${passLine(decided.filter((row) => !row.blocks))}`,
  "",
  ...(completion.requests
    ? [
        `要人完成率：${completion.requests} 次要人，给足 ${rate(completion.delivered, completion.requests)}，说明缺口 ${rate(completion.stated, completion.requests)}，没交付 ${rate(completion.notDelivered, completion.requests)}，已变更或停止 ${completion.superseded}，无证据 ${completion.unobserved}；聊天出现链接 p50 ${completion.p50 ?? "-"} 秒，p90 ${completion.p90 ?? "-"} 秒`,
        ...(() => {
          // First person the recruiter could see, measured from server state (not from chat links).
          const seconds = ranRows.map((row) => row.firstPersonSeconds?.firstVisible).filter(Number.isFinite).sort((x, y) => x - y);
          const at = (q) => seconds[Math.min(seconds.length - 1, Math.floor(q * seconds.length))];
          const unexercised = ranRows.filter((row) => row.unexercised?.length);
          return [
            ...(seconds.length ? [`第一个人看得到（从第一句话算）：p50 ${at(0.5)} 秒，p90 ${at(0.9)} 秒，${seconds.length} 次`] : []),
            ...(unexercised.length ? [`测试没测到的目标（不算产品失败）：${unexercised.map((row) => `${row.scenario}#${row.sample}`).join("，")}`] : []),
          ];
        })(),
        `重复和卡住：找到的人里重复找到 ${rate(overlap.foundAgain, overlap.finds)}，同一 LinkedIn 两行 ${overlap.sameLinkedIn} 次；玩完还在跑 ${overlap.leftRunning}/${overlap.plays} 次`,
        "",
      ]
    : []),
  ...candidateSummaryLines(rows),
  "",
  `按机制：${[...new Set(JOURNEYS.flatMap((journey) => journey.mechanisms ?? []))]
    .map((mechanism) => [
      mechanism,
      decided.filter((row) => mechanismsOf(row.name).includes(mechanism)),
    ])
    .filter(([, subset]) => subset.length)
    .map(
      ([mechanism, subset]) =>
        `${mechanism} ${subset.filter((row) => row.status === "通过").length}/${subset.length}`,
    )
    .join(" · ")}`,
  "",
  "标准：每次 8 分以上、目标全部达成、没有假话/死路/重复/没回应等一票否决；旅程要每次都通过才算通过；环境出错算没跑成。",
  "",
  "| 旅程 | 结果 | 每次 | 不通过的原因 |",
  "|---|---|---|---|",
  ...journeyRows.map(
    (row) =>
      `| ${row.name}${row.plays[0].candidateMode ? ` [${row.plays[0].candidateMode}]` : ""}${row.blocks ? " (卡发布)" : ""} | ${row.status} | ${row.plays.map((play) => (play.infra ? "没跑成" : `${Math.round(play.score * 10)}/10`)).join(" · ")} | ${[...new Set(row.reasons)].join("; ").replace(/\|/g, "/").slice(0, 300)} |`,
  ),
  "",
  `# 模拟客户 ${passed}/${rows.length} 通过 · staging ${SHA.slice(0, 8)} · ${Math.round((Date.now() - started) / 60_000)} 分钟 · 模型 $${usage.usd.toFixed(2)}`,
  "",
  "| 旅程 | 分数 | 结果 | 一句话 |",
  "|---|---|---|---|",
  ...rows.map(
    (row) =>
      `| [${row.scenario}#${row.sample}](${encodeURIComponent(`${row.scenario}#${row.sample}`)}/report.md) | ${row.infra ? "-" : `${Math.round(row.score * 10)}/10`} | ${row.pass ? "通过" : row.infra ? "环境出错" : "不通过"} | ${(row.verdict ?? row.failures[0] ?? "").replace(/\|/g, "/")} |`,
  ),
].join("\n");
fs.writeFileSync(path.join(OUT, "summary.md"), `${summary}\n`);
log(
  `${passed}/${rows.length} journeys pass; ${requestCount()} API requests; scoreboard ${path.join(OUT, "summary.md")}`,
);
await closeBrowser();
if (args.includes("--learn")) await learn(rows);
compareBaseline(rows);
// The gate fails on a regression journey only; outside the gate any failed play fails the run.
const productFailed = GATE
  ? blocking.length > 0 || Boolean(gateStopped)
  : rows.some((row) => !row.pass && !row.infra);
process.exit(productFailed ? 1 : rows.some((row) => row.infra) ? 2 : 0);

/** How long a recruiter takes to type a message: about 60 ms a character, 2 to 8 s. */
function typingMs(text) {
  return Math.min(8_000, 2_000 + String(text ?? "").length * 60);
}
