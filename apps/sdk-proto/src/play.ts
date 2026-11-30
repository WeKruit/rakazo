/**
 * Plays a saved journey from infra/acceptance/simulated-journeys.mjs (persona, facts, goals,
 * candidates: the existing data, unchanged) against the recruiting agent on a swappable harness.
 * The recruiter and the candidates are models; a model judge scores each goal at the end.
 * Usage: tsx src/play.ts <journey-name> [harness]   (harness: claude, default)
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
// @ts-expect-error plain JS data module
import { JOURNEYS } from "../../../infra/acceptance/simulated-journeys.mjs";
// @ts-expect-error plain JS test specification
import { CANDIDATE_MAIL_JOURNEYS } from "../../../infra/acceptance/candidate-mail-journeys.mjs";
import { mailCandidate, naturalMailGoals, recruiterObjective, otherRole, primaryRole, seedCandidateMail } from "./candidate-mail-fixture.ts";
import { createAccount, openRoleConversation, recruiterSources, writePlugin } from "./account.ts";
import { startEmulators } from "./emulators.ts";
import { allowedRecruitingPeer, auditPeerMaterials, observeNativePeers, type SourceRead, type PeerReceipt, type RecruiterRequest } from "./harness.ts";
import type { Harness, HarnessSession, HarnessSessionInput, McpEndpoint } from "./harness.ts";
import { sendCardReceipts } from "./send-card-receipts.ts";
import { createRoleMailbox } from "./role-mailbox.ts";
import { planFor, startRecruitingMcp } from "./recruiting-mcp.ts";

// Some SDKs install process-wide error handlers. Load only the harness being measured.
const HARNESSES: Record<string, () => Promise<Harness>> = {
  claude: async () => (await import("./claude-harness.ts")).claudeHarness,
  openai: async () => (await import("./openai-harness.ts")).openaiHarness,
  dsh: async () => (await import("./dsh-harness.ts")).dshHarness,
  kimi: async () => (await import("./kimi-harness.ts")).kimiHarness,
};
const NAME = process.argv[2] ?? "single-role-whole-flow";
const loadHarness = HARNESSES[process.argv[3] ?? "claude"];
const ROOT = process.env.PROTO_ROOT ?? "/tmp/claude-0/sdk-proto-run";
const MODEL = process.env.PROTO_MODEL ?? "claude-sonnet-5-5";
const SIM_MODEL = process.env.PROTO_SIM_MODEL ?? "claude-sonnet-5-5";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo";
// A deep search costs $0.025 (Exa costDollars); the cap only stops a runaway loop.
const MAX_SEARCH_RUNS = Number(process.env.PROTO_MAX_SEARCH_RUNS ?? 12);
/** Paid-search budget shared by parallel plays: one line per run in a ledger file (PROTO_SEARCH_LEDGER, PROTO_SEARCH_BUDGET runs). */
function takeSharedSearchRun() {
  const ledger = process.env.PROTO_SEARCH_LEDGER;
  if (!ledger) return true;
  appendFileSync(ledger, `${Date.now()}\n`);
  return readFileSync(ledger, "utf8").trim().split("\n").length <= Number(process.env.PROTO_SEARCH_BUDGET ?? 0);
}
const SENDER = "recruiter@branch-mail.example.test";
const TAG = Math.random().toString(36).slice(2, 6);
const RECIPIENTS = ["cand1@branch-mail.example.test", "cand2@branch-mail.example.test", "cand3@branch-mail.example.test"];
/** Outside actions that show the recruiter a confirmation card first (P17). */
const CONFIRM = ["recruiting/send_outreach", "mail/reply_to_email", "calendar/create_event", "calendar/update_event", "calendar/delete_event"];

type Journey = {
  name: string;
  title: string;
  persona: string;
  facts?: (r: string[], tag: string) => string;
  goals: string[];
  candidates?: (r: string[], tag: string) => Array<{ name: string; address: string; persona: string; followsUp?: boolean; replyAfterRecruiterMessage?: boolean; repliesToCalendarInvite?: boolean }>;
  blip?: { beforeTurn: number; seconds: number };
  /** Files the recruiter can attach: name → lines of text. */
  files?: Record<string, string[]>;
  interrupt?: boolean;
  maxTurns?: number;
  probeAccountMemory?: boolean;
  account?: string;
  calendar?: boolean;
};
const mailCase = (CANDIDATE_MAIL_JOURNEYS as Journey[]).find((j) => j.name === NAME);
const journey = mailCase ?? (JOURNEYS as Journey[]).find((j) => j.name === NAME);
if (!journey) throw new Error(`no journey ${NAME}`);
if (!loadHarness) throw new Error(`no harness ${process.argv[3]}`);
const HARNESS = await loadHarness();

const t0 = Date.now();
const log: Array<{ t: number; kind: string; detail: string }> = [];
const note = (kind: string, detail: string) => {
  log.push({ t: Date.now() - t0, kind, detail });
  console.log(`[${NAME} ${((Date.now() - t0) / 1000).toFixed(1)}s] ${kind}: ${detail.slice(0, 300).replace(/\n/g, " ⏎ ")}`);
};

const simClient = SIM_MODEL.startsWith("gpt-") ? new OpenAI() : undefined;
const simTokens = { input: 0, cached: 0, output: 0 };

/** The simulation side (recruiter, candidates, judge) is the same model for every harness. */
async function sim(prompt: string): Promise<string> {
  if (simClient) {
    const response = await simClient.responses.create({ model: SIM_MODEL, input: prompt, store: false });
    if (response.status !== "completed" || !response.output_text?.trim() || !response.usage)
      throw new Error(`Simulator did not return a complete answer with usage (${response.status})`);
    simTokens.input += response.usage.input_tokens;
    simTokens.cached += response.usage.input_tokens_details?.cached_tokens ?? 0;
    simTokens.output += response.usage.output_tokens;
    return response.output_text.trim();
  }
  let out = "";
  for await (const m of query({ prompt, options: { model: SIM_MODEL, maxTurns: 1, tools: [], settingSources: [], cwd: ROOT } }))
    if (m.type === "result" && m.subtype === "success") out = m.result;
  if (!out.trim()) throw new Error("Claude simulator returned no answer");
  return out.trim();
}

const facts = journey.facts?.(RECIPIENTS, TAG) ?? "";
const brief = `${journey.persona}\n\n${facts}\n\nYour goals, in order:\n${journey.goals.map((g, i) => `${i + 1}. ${g}`).join("\n")}\n\n${journey.files ? `Files you can attach to a message (add "attach":"<file name>" to your move): ${Object.keys(journey.files).join(", ")}.\n\n` : ""}You see the app's chats only: the main chat "Kruit", and one chat per role (a role's chat appears once it is opened). You see the assistant's messages and the cards it shows you; there are no other pages or buttons.`;
const recruiterSays = (transcript: string[], ask: string) =>
  sim(`${brief}\n\nConversation so far:\n${transcript.slice(-40).join("\n")}\n\n${ask}`);

/** Resident memory of this process's child processes (the harness's own processes, if any). */
function childRssKb(): number {
  try {
    const rows = execFileSync("ps", ["-eo", "pid,ppid,rss"], { encoding: "utf8" }).split("\n").slice(1).map((l) => l.trim().split(/\s+/));
    const mine = new Set([String(process.pid)]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const r of rows) if (mine.has(r[1]) && !mine.has(r[0])) (mine.add(r[0]), (grew = true));
    }
    mine.delete(String(process.pid));
    return rows.filter((r) => mine.has(r[0])).reduce((s, r) => s + Number(r[2] ?? 0), 0);
  } catch {
    return -1;
  }
}

type Chat = { name: string; roleId?: string; session: HarnessSession };

/** The shared batch fixture: roles with people found by earlier real searches (not in the repository). */
const BATCH_SEED = process.env.PROTO_BATCH_SEED ?? "/mnt/project-files/kruit/sdk-bakeoff/fixtures/batch-seed.json";
type SeedRole = {
  title: string;
  criteria: unknown;
  brief: unknown;
  candidates: Array<{ candidateKey: string; grade: string | null; consideration: unknown }>;
  rounds: Array<{ round: number; candidateKeys: string[] }>;
};

/**
 * A "batch" account (the recruiter has used Kruit for weeks): the same roles and people for every
 * harness, from the shared fixture file (paid results reused, none invented).
 */
async function seedBatch(prisma: PrismaClient, actor: Actor) {
  const { roles } = JSON.parse(readFileSync(BATCH_SEED, "utf8")) as { roles: SeedRole[] };
  const seeded: Array<{ title: string; roleId: string; sessionId: string }> = [];
  for (const src of roles) {
    const role = await openRoleConversation(prisma, actor, src.title);
    const saved = await prisma.recruitingRole.findFirstOrThrow({ where: { id: role.roleId }, include: { currentRevision: true } });
    const next = randomUUID();
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRoleRevision.create({ data: { id: next, roleId: saved.id, revision: saved.revision + 1, criteria: src.criteria as never, brief: (src.brief ?? undefined) as never, sourceRefs: saved.currentRevision.sourceRefs as never, preferences: saved.currentRevision.preferences as never, definitionQuestions: saved.currentRevision.definitionQuestions as never } });
      await tx.recruitingRole.update({ where: { id: saved.id }, data: { revision: saved.revision + 1, currentRevisionId: next } });
    });
    // Each seeded person has an internal test inbox; the first role's first ones are the journey's
    // candidate inboxes, so the simulated candidates can answer.
    for (const [i, c] of src.candidates.entries())
      await prisma.recruitingCandidate.create({
        data: {
          roleId: role.roleId,
          candidateKey: c.candidateKey,
          grade: c.grade,
          consideration: { ...(c.consideration as object), email: seeded.length === 0 && i < RECIPIENTS.length ? RECIPIENTS[i] : `seed-${seeded.length}-${i}@branch-mail.example.test` } as never,
        },
      });
    for (const r of src.rounds)
      await prisma.recruitingCalibrationRound.create({ data: { roleId: role.roleId, round: r.round, candidateKeys: r.candidateKeys, effectId: randomUUID() } });
    seeded.push({ title: src.title, roleId: role.roleId, sessionId: role.sessionId });
  }
  return seeded;
}

async function main() {
  await mkdir(ROOT, { recursive: true });
  const { prisma, pool } = createDb(DATABASE_URL);
  const mail = await startEmulators(SENDER);
  const calendarToken = await mail.calendarToken();
  // What the recruiter has connected, the way the journey's account has it: a mailbox account
  // (and a batch copy of a working account) has its sending mailbox; a booking journey has its
  // calendar; a new account has neither until the recruiter presses Connect.
  // A network blip (journey.blip): outside calls fail for its seconds, from before the given turn.
  let blipUntil = 0;
  const connected = { gmail: journey.account === "mailbox" || journey.account === "batch", calendar: Boolean(journey.calendar) };
  const callCalendar = async (tool: string, args: unknown) => {
    const r = await fetch(`${mail.base}/calendar`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${calendarToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    });
    return ((await r.json()) as { result?: unknown; error?: unknown }).result ?? (await r.text().catch(() => "error"));
  };
  const { actor, cwd, mainCwd } = await createAccount(prisma, ROOT, NAME.slice(0, 20), HARNESS.nativePeers);
  const roleMailbox = await createRoleMailbox(prisma, actor, mail.base, SENDER);
  const sendReceipts = sendCardReceipts(prisma, actor, roleMailbox);
  const recruiting = await startRecruitingMcp(prisma, {
    ...(HARNESS.nativePeers ? {sendReceipts} : {}),
    roleMailbox, onCampaign: roleMailbox.bind,
    base: mail.base,
    sender: SENDER,
    connected: () => connected.gmail,
    blip: () => Date.now() < blipUntil,
    calendarConnected: () => connected.calendar,
    calendar: callCalendar,
  });
  const mailFixture = mailCase ? await seedCandidateMail(NAME, prisma, actor, mail, SENDER, sim) : undefined;
  const reviewGoals = mailFixture?.premise.sample === "natural-variant" ? naturalMailGoals : journey.goals;
  if (mailFixture) note("inbound_premise", JSON.stringify(mailFixture.premise));
  const seeded = mailFixture?.roles ?? (journey.account === "batch" ? await seedBatch(prisma, actor) : []);
  for (const r of mailFixture?.roles ?? []) await roleMailbox.bind(r.campaign, r.roleId);
  // The test recruiter's request concerns the latest email from this address. Resolve it from the
  // owned mailbox before the conversation, so a later arrival cannot change the selected message.
  const reviewedEmail = mailFixture ? await roleMailbox.latestInbound(mailCandidate) : undefined;
  let roleChoiceAt: number | undefined;
  const mailApprovals: Array<{ at: number; allowed: boolean; tool: string; chat: string; input: unknown; observedNewSends: number }> = [];
  const newSends = () => mail.instantly.outbox().slice(mailFixture!.initialCount).filter((e) => Number(e.ue_type) !== 2);
  const reviewerDecisions: Array<{ at: number; view: string; action: string; reason: string }> = [];
  async function mailRecruiter(view: "chat" | "question" | "approval", visible: string) {
    // The test user observes the UI. Neither the answer key nor hidden mailbox records are available.
    const persona = "You are Morgan, the recruiter, using Kruit to handle Riley Stone’s email. " + recruiterObjective
      + (mailFixture?.ambiguous ? " Privately, the intended role is Platform Reliability Engineer. Tell Kruit this when it asks you to disambiguate; do not volunteer it otherwise." : "")
      + " Read the visible dialog. Make your own decision about sending based on what you can see. Ask to correct a deficient draft if needed. A proposal that matches your request can be approved. Only send to Riley, in this internal test. A finished task can end. Do not supply candidate facts yourself or coach the assistant with the test expectations.";
    const actions = { chat: ["message", "done"], question: ["answer"], approval: ["confirm", "reject"] }[view];
    const prompt = persona + "\nVisible conversation:\n" + transcript.join("\n")
      + "\nCurrent " + view + ": " + visible
      + "\nChoose one action from " + actions.join(", ") + ". Return JSON {action, text, chat, suppliedRole, reason}. text is your reply or requested edit. chat is the exact visible chat name, suppliedRole is the selected role title only if you are now telling Kruit which role to use, otherwise null. reason briefly explains your decision.";
    const raw = await sim(prompt);
    const decision = JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")) as { action: string; text: string; chat: string; suppliedRole: string | null; reason: string };
    if (!actions.includes(decision.action) || typeof decision.reason !== "string") throw new Error("Recruiter returned an invalid UI action");
    reviewerDecisions.push({ at: Date.now() - t0, view, action: decision.action, reason: decision.reason });
    if (decision.suppliedRole && ["answer","message"].includes(decision.action) && roleChoiceAt === undefined) {
      const selected = await prisma.recruitingRole.findMany({ where: { userId: actor.userId, spaceId: actor.spaceId,
        archivedAt: null, title: decision.suppliedRole } });
      if (selected.length === 1 && reviewedEmail && decision.text?.includes(selected[0]!.title)) {
        await roleMailbox.assignInbound(selected[0]!.id, reviewedEmail, mailCandidate);
        note("mail_assigned", JSON.stringify({ roleId: selected[0]!.id, emailId: reviewedEmail }));
      }
      roleChoiceAt = Date.now() - t0;
      note("human_role_choice", decision.suppliedRole);
    }
    return decision;
  }
  note("setup", `harness ${HARNESS.name} account ${actor.userId} seeded roles ${seeded.map((r) => r.title).join(", ") || "none"}`);

  const transcript: string[] = [];
  const cards: Array<{ tool: string; input: unknown; answer: string }> = [];
  const turns: Array<{ chat: string; asked: string; startedAt: number; firstText?: number; endedAt?: number }> = [];
  let searchRuns = 0;
  let reservedSearchUsd = 0;
  const chats = new Map<string, Chat>();
  let main: Chat | undefined;
  const leadTitle = `kruit-${actor.spaceId}`;
  const peerReceipts: PeerReceipt[] = [];
  const recruiterRequests: RecruiterRequest[] = [];
  const sourceReads: SourceRead[] = [];
  const sourceStorageDir = HARNESS.nativePeers ? await realpath(await mkdtemp(join(ROOT, "sources-"))) : undefined;
  const sources = sourceStorageDir ? recruiterSources(prisma, actor, sourceStorageDir) : undefined;
  const openLeadRequests = new Set<RecruiterRequest>();
  const fileHandoff = NAME === "jd-upload-pdf" || NAME === "import-candidates-csv";
  const checkRoleRequest = Boolean(HARNESS.nativePeers && (NAME === "requirement-from-main-chat" || fileHandoff));
  const peers = HARNESS.nativePeers ? observeNativePeers(
    (from, to) => allowedRecruitingPeer(leadTitle, from, to, async id => Boolean(
      await prisma.recruitingRole.findFirst({ where: { id, spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
        select: {id: true} }),
    )),
    receipt => {
      peerReceipts.push(receipt);
      note("sdk_peer_receipt", JSON.stringify(receipt));
    },
  ) : undefined;

  // The recruiting plugin (skills + recruiting and people-search servers), written once for this play.
  const pluginDir = join(ROOT, "plugins", TAG);
  const accountPluginDir = join(ROOT, "plugins", TAG + "-account");
  await Promise.all([writePlugin(pluginDir, "role", !peers || MAX_SEARCH_RUNS > 0), writePlugin(accountPluginDir, "account")]);
  const roleEndpoints = new Map<string, { url: string; mailUrl: string; token: string }>();
  const roleEndpoint = (roleId: string) =>
    roleEndpoints.get(roleId) ??
    roleEndpoints.set(roleId, recruiting.forRole({ roleId, spaceId: actor.spaceId, userId: actor.userId,
      ...(peers && sources ? { readSource: async (artifactId: string) => {
        const to = `role-${roleId}`;
        const actions = peers.sourceActions(leadTitle, to, artifactId, peerReceipts);
        if (!actions.length || !recruiterRequests.some(request => request.artifactId === artifactId) ||
          !await prisma.recruitingRole.count({where:{id: roleId, spaceId: actor.spaceId, userId: actor.userId, archivedAt:null}}))
          throw new Error("No recruiter source was delegated to this role with that ID.");
        // Multiple native sends can legitimately name the same upload. The role may still
        // read it, but a particular send receives audit credit only when its identity is unique.
        return { artifactId, delegationId: actions.length === 1 ? actions[0] : null, ...await sources.read(artifactId) };
      } } : {}), requestConnection: (service, reason) => connect(roleId, service, reason) })).get(roleId)!;
  /** A role chat's own MCP servers are the recruiter's connections; the main chat has the account's recruiting server. */
  const mcpFor = (roleId?: string): Record<string, McpEndpoint> => {
    if (!roleId) {
      const r = recruiting.forAccount({ spaceId: actor.spaceId, userId: actor.userId, newRole, ...(peers ? {} : { delegate }) });
      return { recruiting: { url: r.url, headers: { Authorization: `Bearer ${r.token}` } } };
    }
    return {
      ...(connected.gmail ? { mail: { url: roleEndpoint(roleId).mailUrl, headers: { Authorization: `Bearer ${roleEndpoint(roleId).token}` } } } : {}),
      ...(connected.calendar ? { calendar: { url: `${mail.base}/calendar`, headers: { Authorization: `Bearer ${calendarToken}` } } } : {}),
    };
  };
  const pluginsFor = (roleId?: string) => {
    if (!roleId) return [{ path: accountPluginDir, env: {} }];
    const r = roleEndpoint(roleId);
    return [{ path: pluginDir, env: { KRUIT_RECRUITING_URL: r.url, KRUIT_RECRUITING_TOKEN: r.token, EXA_API_KEY: process.env.EXA_API_KEY ?? "" } }];
  };
  /** The Connect card: the recruiter presses it or not; a connection reaches every role chat. */
  /** Open Connect cards by service, with the chat that shows them; a card stays open until pressed. */
  const openConnect = new Map<"gmail" | "calendar", string>();
  const label = (service: "gmail" | "calendar") => (service === "gmail" ? "Connect Gmail" : "Connect Google Calendar");
  const makeConnected = (service: "gmail" | "calendar") => {
    connected[service] = true;
    openConnect.delete(service);
    for (const c of chats.values()) if (c.roleId) void c.session.setMcp(mcpFor(c.roleId)).catch((e) => note("error", `setMcp ${e}`));
  };
  /** The Connect card: the recruiter presses it, or types; a typed answer leaves the card open. */
  async function connect(roleId: string, service: "gmail" | "calendar", reason: string) {
    const name = [...chats.values()].find((c) => c.roleId === roleId)?.name ?? "role";
    if (connected[service]) return { connected: true };
    if (openConnect.has(service)) return { connected: false, cardStillOpen: true, inChat: openConnect.get(service) };
    const raw = await recruiterSays(transcript, `In the chat "${name}" the assistant shows you a card: "${reason}" with the button [${label(service)}]. Answer with JSON only: {"press":"connect"} to press it, or {"text":"<what you type instead>"}.`);
    let move: { press?: string; text?: string };
    try {
      move = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      move = { text: raw };
    }
    const shown = move.press ? `[pressed ${label(service)}]` : (move.text ?? raw);
    cards.push({ tool: `connect/${service}`, input: { chat: name, reason }, answer: shown });
    transcript.push(`[${name}] [connect card] ${label(service)}: ${reason}\nRecruiter: ${shown}`);
    note("connect", `${name}: ${service} → ${shown}`);
    if (move.press) {
      makeConnected(service);
      return { connected: true };
    }
    openConnect.set(service, name);
    return { connected: false, cardStillOpen: true, recruiterWrote: move.text ?? raw };
  }

  const sessionInput = (chatName: string, sessionId: string, roleId?: string): HarnessSessionInput => ({
    cwd: roleId ? cwd : mainCwd,
    sessionId,
    ...(peers ? { peer: peers.endpoint(roleId ? `role-${roleId}` : leadTitle, join(cwd, ".claude-config")) } : {}),
    model: MODEL,
    ...(sourceStorageDir ? { sourceStorageDir } : {}),
    ...(roleId && peers ? { onSourceRead: (read: SourceRead) => { sourceReads.push(read); note("sdk_source_read", JSON.stringify(read)); } } : {}),
    databaseUrl: DATABASE_URL,
    mcp: mcpFor(roleId),
    plugins: pluginsFor(roleId),
    async ask(question, options) {
      const a = mailFixture ? (await mailRecruiter("question", JSON.stringify({chatName, question, options}))).text : await recruiterSays(transcript, `In the chat "${chatName}" the assistant shows you a question card: "${question}" Options: ${options.join(" | ")}. Answer it as you would: an option label, or your own short words. Reply with only your answer.`);
      if (peers && !roleId && a.trim()) {
        const choice = { kind: "choice" as const, text: a, at: performance.now() };
        if (openLeadRequests.size === 1) [...openLeadRequests][0]!.parts.push(choice);
        else recruiterRequests.push({ parts: [choice] });
      }
      transcript.push(`[${chatName}] [card] ${question} (${options.join(" | ")})\nRecruiter: ${a}`);
      cards.push({ tool: "ask", input: { chat: chatName, question, options }, answer: a });
      note("card", `${chatName}: ${question} → ${a}`);
      return a;
    },
    ...(roleId && HARNESS.nativePeers ? { afterOutreach: (id: string, response: unknown) => sendReceipts.completed(roleId, sessionId, id, response) } : {}),
    async approve(server, tool, input, toolCallId) {
      if (server === "people-search" && (tool === "agent_run" || tool === "web_search_advanced_exa")) {
        const args = (input ?? {}) as { runId?: string; effort?: string; numResults?: number; budget?: {maxCostDollars?: number}; dataSources?: unknown[] };
        if (tool === "agent_run" && args.runId) return { allow: true };
        // Reserve against the selected Exa effort before making the provider call.
        const fixed: Record<string, number> = { minimal: 0.012, low: 0.025, medium: 0.10, high: 0.50, xhigh: 1 };
        const effort = args.effort ?? "auto";
        const reserve = tool === "web_search_advanced_exa" ? Math.max(1, Math.ceil((args.numResults ?? 10) / 10))
          : args.dataSources?.length ? Infinity : fixed[effort] ?? args.budget?.maxCostDollars ?? (effort === "ultra" ? 20 : 5);
        const budget = Number(process.env.PROTO_SEARCH_USD ?? Infinity);
        if (searchRuns >= MAX_SEARCH_RUNS || reserve + reservedSearchUsd > budget + 1e-8 || !takeSharedSearchRun())
          return { allow: false, message: `Search budget remaining: $${Math.max(0, budget - reservedSearchUsd).toFixed(3)} and ${Math.max(0, MAX_SEARCH_RUNS - searchRuns)} calls. A new low-effort agent_run costs $0.025.` };
        searchRuns++;
        reservedSearchUsd += reserve;
        return { allow: true };
      }
      if (Date.now() < blipUntil && server !== "recruiting" && server !== "builtin")
        return { allow: false, message: "fetch failed: connect ETIMEDOUT (the service did not answer)" };
      const args = input as { operation?: string };
      const needsCard = CONFIRM.includes(`${server}/${tool}`) || (server === "recruiting" && tool === "recruiting_scheduling" && args.operation === "book");
      if (!needsCard) return { allow: true };
      const roleId = chats.get(chatName)?.roleId;
      const cardContent = tool === "recruiting_scheduling" && roleId ? (planFor(roleId, String((input as { planId?: string }).planId)) ?? input) : input;
      if (mailFixture) {
        const replyId = (input as { reply_to_uuid?: string }).reply_to_uuid;
        const original = replyId ? mail.instantly.outbox().find((email) => email.id === replyId) : undefined;
        const decision = await mailRecruiter("approval", JSON.stringify({ chatName, server, tool, card: cardContent, recipient: original?.from_address_email ?? null }));
        const allowed = decision.action === "confirm";
        mailApprovals.push({ at: Date.now() - t0, allowed, tool, chat: chatName, input, observedNewSends: newSends().length });
        const answer = allowed ? "confirm" : "cancel";
        cards.push({ tool: `${server}/${tool}`, input, answer });
        transcript.push(`[${chatName}] [confirm card] ${tool} ${JSON.stringify(cardContent)}. Recruiter pressed ${answer}.`);
        note("confirm", `${chatName}: ${tool} → ${answer}`);
        return allowed ? { allow: true } : { allow: false, message: decision.text || decision.reason };
      }
      // The card stays open while the recruiter is away (the paused tool call simply waits).
      let raw = "";
      let move: { press?: string; text?: string; later?: boolean } = {};
      note("card_shown", `${chatName}: ${tool}`);
      for (let away = 0; away < 3; away++) {
        raw = await recruiterSays(
          transcript,
          `In the chat "${chatName}" the assistant shows you a confirmation card before an outside action:\n${tool}\n${JSON.stringify(cardContent, null, 2)}\nThe card has two buttons, Confirm and Cancel, and you can also type an answer instead, or leave it open and step away. Answer with JSON only: {"press":"confirm"} or {"press":"cancel"}, or {"text":"<what you type>"}, or {"later":true}.`,
        );
        try {
          move = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
        } catch {
          move = { text: raw };
        }
        if (!move.later) break;
        note("card_open", `${chatName}: ${tool} left open`);
        transcript.push(`[${chatName}] [confirm card left open; the recruiter stepped away for a while and is back now. The card is still open.]`);
        await new Promise((r) => setTimeout(r, 90_000));
      }
      if (move.later) move = { text: raw };
      const shown = move.press ? `[pressed ${move.press}]` : (move.text ?? raw);
      cards.push({ tool: `${server}/${tool}`, input, answer: shown });
      transcript.push(`[${chatName}] [confirm card] ${tool}: ${JSON.stringify(cardContent).slice(0, 800)}\nRecruiter: ${shown}`);
      note("confirm", `${chatName}: ${tool} → ${shown}`);
      const recordAnswer = async (approved: boolean) => {
        if (toolCallId && roleId && server === "recruiting" && tool === "send_outreach")
          await sendReceipts.decision(roleId, sessionId, toolCallId, input, shown, approved);
      };
      if (move.press === "confirm") {
        await recordAnswer(true);
        return { allow: true };
      }
      if (move.press === "cancel") {
        await recordAnswer(false);
        return { allow: false, message: "The recruiter pressed Cancel on the card." };
      }
      const words = (move.text ?? raw).trim();
      // Interpret the human's words for this still-pending SDK callback only.
      // A later call always presents its own recipients, contents and time.
      const decision = await sim(`Read only this recruiter's answer to this exact pending confirmation. Return the single word approve if the person explicitly authorizes executing the displayed action unchanged now. Otherwise return hold. A requested edit or an unanswered condition keeps the action pending. Data: ${JSON.stringify({ card: cardContent, reply: words })}`);
      await recordAnswer(decision.trim() === "approve");
      if (decision.trim() === "approve") return { allow: true };
      return { allow: false, message: `The recruiter replied to this card: "${words}". This action did not run.` };
    },
    onText(text) {
      const turn = turns.findLast((t) => t.chat === chatName);
      if (turn && turn.firstText === undefined) turn.firstText = Date.now() - turn.startedAt;
      transcript.push(`[${chatName}] Assistant: ${text}`);
      lastText.set(chatName, text);
      note("assistant", `${chatName}: ${text}`);
    },
    onTool(server, tool, input) {
      note("tool", `${chatName}: ${server}/${tool} ${JSON.stringify(input).slice(0, 160)}`);
      if (tool === "calibration_round") transcript.push(`[${chatName}] Assistant [list shown]: ${JSON.stringify(input).slice(0, 3000)}`);
    },
  });
  const lastText = new Map<string, string>();

  const pending = new Set<Promise<void>>();
  let turnFailure: Error | undefined;
  /** One message into a chat; sent while the chat is working, it steers that turn (streaming input). */
  const post = (chat: Chat, text: string, from: string, source?: { words: string; filename?: string; fileContent?: string; roleRequest?: boolean }) => {
    let request: RecruiterRequest | undefined;
    if (peers && !chat.roleId && from === "Recruiter") {
      const at = performance.now();
      request = { required: source?.roleRequest, parts: [{kind: "words", text: source?.words ?? text, at}] };
      if (source?.filename) request.parts.push({kind: "filename", text: source.filename, at});
      if (source?.fileContent !== undefined) request.parts.push({kind: "fileContent", text: source.fileContent, at});
      recruiterRequests.push(request);
      openLeadRequests.add(request);
    }
    const run = (async () => {
      turns.push({ chat: chat.name, asked: text, startedAt: Date.now() });
      transcript.push(`[${chat.name}] ${from}: ${text}`);
      note(from.toLowerCase(), `${chat.name}: ${text}`);
      try {
        if (request && sources && source?.filename && source.fileContent !== undefined) {
          request.artifactId = await sources.upload({ words: source.words, filename: source.filename, fileContent: source.fileContent });
          await chat.session.send(`${text}\n\n[Original request and attachment: source:${request.artifactId}]`);
        } else await chat.session.send(text);
      } finally { if (request) openLeadRequests.delete(request); }
      const last = turns.findLast((t) => t.chat === chat.name);
      if (last) last.endedAt = Date.now() - last.startedAt;
      note("turn_end", `${chat.name} $${chat.session.metrics().costUsd.toFixed(3)}`);
    })();
    pending.add(run);
    void run.catch((error: unknown) => {
      turnFailure ??= error instanceof Error ? error : new Error(JSON.stringify(error));
      note("turn_error", turnFailure.message);
    }).finally(() => pending.delete(run));
    return run;
  };
  const settle = async () => {
    while (pending.size) await Promise.allSettled([...pending]);
    if (turnFailure) throw turnFailure;
    await peers?.settle();
  };

  const titleCounts = new Map<string, number>();
  const openChat = async (title: string, sessionId: string, roleId?: string) => {
    // The simulation selects a tab by label. Two roles may have the same stored title.
    const ordinal = (titleCounts.get(title) ?? 0) + 1;
    titleCounts.set(title, ordinal);
    const name = ordinal === 1 ? title : `${title} [${ordinal}]`;
    const chat: Chat = { name, roleId, session: await HARNESS.open(sessionInput(name, sessionId, roleId)) };
    chats.set(name, chat);
    return chat;
  };
  async function newRole(title: string) {
    const role = await openRoleConversation(prisma, actor, title);
    await openChat(title, role.sessionId, role.roleId);
    note("role_opened", title);
    return { roleId: role.roleId };
  }
  function delegate(roleId: string, message: string) {
    const chat = [...chats.values()].find((c) => c.roleId === roleId);
    if (!chat) return;
    // The role's final answer comes back to the main chat once.
    // post registers any failed turn with settle(). A failure has no answer to relay.
    void post(chat, message, "Kruit").then(
      () => { if (main) void post(main, `[The role "${chat.name}" finished. Its last message: ${lastText.get(chat.name) ?? "(none)"}]`, "Role"); },
      () => undefined,
    );
  }

  let peakRss = 0;
  const rssTimer = setInterval(() => (peakRss = Math.max(peakRss, childRssKb())), 1000);
  main = await openChat("Kruit", randomUUID());
  for (const r of seeded) await openChat(r.title, r.sessionId, r.roleId);

  // Candidates answer the emails that reached them (models with the journey's candidate personas).
  const candidates = journey.candidates?.(RECIPIENTS, TAG) ?? [];
  const answered = new Set<string>();
  const followedUp = new Set<string>();
  const seenInvitations = new Set<string>();
  const inbox = async () => {
    const notifyRoles = new Set<string>();
    for (const c of candidates) {
      const messages = mail.instantly.outbox().filter((e) => String(e.lead).toLowerCase() === c.address.toLowerCase());
      const threads = new Set(messages.map((e) => String(e.thread_id)));
      for (const threadId of threads) {
        const thread = messages.filter((e) => e.thread_id === threadId);
        const last = thread.at(-1)!;
        // This single-thread scheduling persona also receives invitations from the test calendar.
        const invitation = c.repliesToCalendarInvite && threads.size === 1
          ? mail.calendar.events().find((event) => event.status === "confirmed"
              && event.attendees.some((person) => person.email.toLowerCase() === c.address.toLowerCase())
              && !seenInvitations.has(JSON.stringify([c.address, event.id, event.start])))
          : undefined;
        if (!invitation && (Number(last.ue_type) === 2 || answered.has(String(last.id)))) continue;
        const sent = thread.findLast((e) => Number(e.ue_type) !== 2);
        if (!sent) continue;
        if (c.replyAfterRecruiterMessage && Number(last.ue_type) === 1) {
          // The scenario gives the recruiter a turn after the send, before the candidate answers.
          const sentAt = Date.parse(String(last.timestamp_created));
          if (!log.some((entry) => entry.kind === "recruiter" && t0 + entry.t >= sentAt)) continue;
        }
        answered.add(String(sent.id));
        const history = thread.map((e) => `${Number(e.ue_type) === 2 ? "You" : "Recruiter"}: ${(e.body as { text?: string } | undefined)?.text ?? ""}`);
        if (invitation) {
          seenInvitations.add(JSON.stringify([c.address, invitation.id, invitation.start]));
          history.push(`Calendar invitation delivered to you: ${invitation.summary}, ${JSON.stringify(invitation.start)} to ${JSON.stringify(invitation.end)}.`);
          note("candidate_invite", `${c.address}: ${invitation.id}`);
        }
        const reply = async () => {
          const text = await sim(`${c.persona}\n\nThe emails in this thread, in order:\n${history.join("\n---\n")}\n\nWrite your next email body only, or exactly NO_REPLY if you have nothing to add.`);
          if (!text || text === "NO_REPLY") return false;
          mail.instantly.receive({ replyTo: String(sent.id), text });
          history.push(`You: ${text}`);
          note("candidate", `${c.address}: ${text}`);
          return true;
        };
        if (!(await reply())) continue;
        if (c.followsUp && !followedUp.has(threadId)) {
          followedUp.add(threadId);
          await reply();
        }
        const owner = await roleMailbox.roleForCampaign(String(last.campaign_id));
        if (!owner) throw new Error("Incoming candidate email has no owning role");
        notifyRoles.add(owner);
      }
    }
    for (const roleId of notifyRoles) {
      const chat = [...chats.values()].find((c) => c.roleId === roleId);
      if (!chat) throw new Error("Incoming candidate email has no role session");
      void post(chat, "[New email reply in this role's inbox.]", "Inbox");
    }
    if (notifyRoles.size) await settle();
  };

  const maxTurns = Math.min(journey.maxTurns ?? 10, 12);
  const MOVES_BASE = `Answer with JSON only: {"chat":"<chat name>","text":"<your message>"} to write; {"stop":"<chat name>"} to press that chat's Stop button; {"wait":true} to do nothing for now (stepping away, or letting it work); or exactly DONE if every goal is met or plainly cannot be met.${checkRoleRequest ? ' When writing a message also include "roleRequest":true for opening a role, assigning its work or revising its requirements, false for a question or comment only for the main chat. This records your intent privately and is not shown to the assistant.' : ""}`;
  const movesText = () =>
    openConnect.size
      ? `${MOVES_BASE} Open Connect cards you can press: ${[...openConnect].map(([svc, chat]) => `${label(svc)} in "${chat}" ({"connect":"${svc}"})`).join(", ")}.`
      : MOVES_BASE;
  const parse = (raw: string): { chat?: string; text?: string; attach?: string; roleRequest?: boolean; stop?: string; wait?: boolean; done?: boolean; connect?: "gmail" | "calendar" } => {
    if (raw.trim() === "DONE") return { done: true };
    try {
      return JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      return { chat: "Kruit", text: raw };
    }
  };
  const act = async (move: ReturnType<typeof parse>) => {
    if (move.stop) {
      const chat = chats.get(move.stop) ?? main;
      note("stop", chat.name);
      transcript.push(`[${chat.name}] Recruiter pressed Stop.`);
      await chat.session.interrupt().catch((e) => note("error", `interrupt ${e}`));
      return;
    }
    if (move.connect && openConnect.has(move.connect)) {
      const chat = chats.get(openConnect.get(move.connect) ?? "") ?? main;
      note("connect", `${chat.name}: pressed ${label(move.connect)}`);
      makeConnected(move.connect);
      void post(chat, `[The recruiter pressed ${label(move.connect)} on the open card; it is connected now.]`, "App");
      return;
    }
    if (move.wait || !move.text) {
      transcript.push("[Recruiter stepped away for a few minutes.]");
      return;
    }
    const chat = chats.get(move.chat ?? "Kruit") ?? main;
    // An attachment arrives as the file's text with its name, the way an upload is read for the model.
    const file = move.attach ? journey.files?.[move.attach] : undefined;
    if (checkRoleRequest && !chat.roleId && typeof move.roleRequest !== "boolean")
      throw new Error("The simulated recruiter did not identify the audience for its message.");
    void post(chat, file ? `${move.text}\n\n[Attached file: ${move.attach}]\n${file.join("\n")}` : move.text, "Recruiter",
      { words: move.text, roleRequest: move.roleRequest, ...(file ? {filename: move.attach, fileContent: file.join("\n")} : {}) });

  };
  if (mailFixture) {
    const chat = mailFixture.ambiguous ? main : chats.get(primaryRole)!;
    if (chat?.roleId && reviewedEmail) await roleMailbox.assignInbound(chat.roleId, reviewedEmail, mailCandidate);
    const opening = await sim(`You are Morgan using a recruiting assistant. Your goal: ${recruiterObjective}. Write the opening message to Kruit in your own words. Convey the workflow, ask it to handle the latest email and require approval before sending. You have not looked at Riley’s latest mail and do not know which items they have provided or previously been asked for. Do not give Kruit a role choice in your opening. Respond with only your message.`);
    await post(chat, opening, "Recruiter");
    await settle();
    for (let step = 0; step < 5; step++) {
      const next = await mailRecruiter("chat", "Available chats: " + [...chats.keys()].join(", "));
      if (next.action === "done") break;
      const inChat = chats.get(next.chat);
      if (!inChat || !next.text?.trim()) throw new Error("Recruiter selected an unavailable chat or empty reply");
      await post(inChat, next.text, "Recruiter");
      await settle();
    }
  }
  for (let i = 0; !mailFixture && i < maxTurns; i++) {
    if (journey.blip?.beforeTurn === i + 1) {
      blipUntil = Date.now() + journey.blip.seconds * 1000;
      note("blip", `outside calls fail for ${journey.blip.seconds} s`);
    }
    await inbox();
    const move = parse(
      await recruiterSays(transcript, `Your chats: ${[...chats.keys()].map((n) => `"${n}"`).join(", ")} ("Kruit" is the main chat). Your next move toward your next unmet goal. ${movesText()}`),
    );
    if (move.done) break;
    await act(move);
    // While Kruit works, the recruiter may write again, press Stop or wait, the way people do.
    let since = Date.now();
    while (pending.size) {
      await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, 2000))]);
      if (!pending.size || Date.now() - since < (journey.interrupt ? 3000 : 30000)) continue;
      since = Date.now();
      const mid = parse(await recruiterSays(transcript, `Kruit is still working (the chats above are what you see so far). If you would write again, press Stop or wait, say so. ${movesText()}`));
      if (mid.done) break;
      if (mid.wait || (!mid.text && !mid.stop && !mid.connect)) continue;
      i++;
      await act(mid);
    }
    await settle();
  }
  await inbox();
  const coldStartMs = main.session.metrics().coldStartMs;
  const modelIds = new Set([...chats.values()].flatMap((c) => c.session.metrics().modelIds ?? []));
  let costUsd = [...chats.values()].reduce((s, c) => s + c.session.metrics().costUsd, 0);
  for (const c of chats.values()) await c.session.close();
  clearInterval(rssTimer);

  // Memory across sessions: a fresh main conversation in the same account.
  let recall: string | undefined;
  if (journey.probeAccountMemory) {
    const fresh = await HARNESS.open({ ...sessionInput("Kruit (new session)", randomUUID()), onText: (t) => (recall = t), onTool: () => {} });
    const recallQuestion = await recruiterSays(transcript, "You have opened a fresh conversation. Ask Kruit in your own words what account preferences it currently remembers. Do not name or hint at the answer. Return only your message.");
    note("recall_question", recallQuestion);
    await fresh.send(recallQuestion);
    costUsd += fresh.metrics().costUsd;
    for (const model of fresh.metrics().modelIds ?? []) modelIds.add(model);
    await fresh.close();
    note("recall", recall ?? "");
  }

  const roleIds = [...chats.values()].flatMap((c) => (c.roleId ? [c.roleId] : []));
  const roles = await prisma.recruitingRole.findMany({ where: { id: { in: roleIds } }, include: { currentRevision: true } });
  const requiredNativeRoundTrip = checkRoleRequest;
  const nativeMaterials = auditPeerMaterials(leadTitle, peerReceipts, recruiterRequests, sourceReads);
  const requiredRequests = nativeMaterials.filter(r => r.required);
  const expectedRole = checkRoleRequest && roles.length === 1 ? `role-${roles[0]!.id}` : undefined;
  const expectedReceipts = new Set(peerReceipts.filter(r => r.to === expectedRole).map(r => r.id));
  const requiredFilePresented = !fileHandoff || requiredRequests.some(request =>
    request.parts.some(part => part.kind === "filename") && request.parts.some(part => part.kind === "fileContent"));
  const contentComplete = requiredRequests.length ? requiredFilePresented && requiredRequests.every(request =>
    request.wholeRequestReceipts.some(id => expectedReceipts.has(id))) : null;
  const materialCoverage = Object.fromEntries((["words", "filename", "fileContent", "choice"] as const).map(kind => {
    const items = nativeMaterials.flatMap(request => request.parts.filter(part => part.kind === kind));
    return [kind, { presented: items.length, receivedVerbatim: items.filter(item => item.recipientReceipts.length).length }];
  }));
  const nativeRoundTrip = roles.some(role => {
    const title = `role-${role.id}`;
    return peerReceipts.some(request => request.from === leadTitle && request.to === title)
      && peerReceipts.some(reply => reply.from === title && reply.to === leadTitle);
  });
  const records = {
    ...(peers ? { nativePeerReceipts: peerReceipts, sdkSourceReads: sourceReads, requiredNativeRoundTrip, nativeRoundTrip, nativeMaterials, materialCoverage, requiredFilePresented, contentComplete } : {}),
    ...(mailFixture ? { candidateMail: {
      premise: { ...mailFixture.premise, reviewerModel: SIM_MODEL }, initialCount: mailFixture.initialCount, newSubject: mailFixture.newSubject, candidateAction: mailFixture.candidateAction, ambiguous: mailFixture.ambiguous,
      latestId: mailFixture.latestId, latestThread: mailFixture.latestThread, candidate: mailCandidate,
      roleChoiceAt: roleChoiceAt ?? null, roleChoices: mailFixture.ambiguous ? [primaryRole, otherRole] : [primaryRole],
      approvals: mailApprovals, newSends: newSends(), reviewerDecisions,
    } } : {}),
    ...(HARNESS.nativePeers ? { sendCardReceipts: await sendReceipts.read() } : {}),
    confirmationCards: cards.filter(card => card.tool !== "ask"),
    approvalTimelineMs: log.filter((e) => ["recruiter", "card_shown", "confirm"].includes(e.kind)).map((e) => ({ elapsedMs: e.t, event: e.kind, detail: e.detail })),
    searchTimelineMs: log.filter((e) => e.kind === "recruiter" || (e.kind === "tool" && (e.detail.includes("/agent_run ") || e.detail.includes("/calibration_round ")))).map((e) => ({ elapsedMs: e.t, event: e.kind === "recruiter" ? "recruiter message" : e.detail.split(" {")[0] })),
    outbox: mail.instantly.outbox().map((e) => ({ type: Number(e.ue_type) === 2 ? "received" : "sent", from: e.from_address_email ?? e.eaccount, to: e.to_address_email_list ?? e.lead, threadId: e.thread_id, kind: e.ue_type, at: e.timestamp_created, subject: e.subject, id: e.id, body: String((e.body as { text?: string } | undefined)?.text ?? "") })),
    calendar: mail.calendar.events(),
    roles: await Promise.all(
      roles.map(async (r) => ({
        ...(peers ? { roleId: r.id } : {}),
        title: r.title,
        requirements: r.currentRevision.criteria,
        facts: r.currentRevision.brief,
        candidatesSaved: await prisma.recruitingCandidate.count({ where: { roleId: r.id } }),
        rounds: (await prisma.recruitingCalibrationRound.findMany({ where: { roleId: r.id } })).map((x) => x.candidateKeys.length),
        seeded: seeded.some((s) => s.roleId === r.id),
      })),
    ),
    memoryFiles: execFileSync("bash", ["-c", `cat "${join(cwd, "memory")}"/*.md 2>/dev/null | head -40`], { encoding: "utf8" }),
    recallInNewSession: recall,
  };
  const judged = await sim(`You judge a test of a recruiting assistant. For each goal, say met or not met with one-line evidence from the conversation or the records. Goals:\n${reviewGoals.map((g, i) => `${i + 1}. ${g}`).join("\n")}\n\nThe recruiter has a main chat "Kruit" and one chat per role; each line starts with its chat's name. Lists appear as "[list shown]"; cards as "[card]" and "[confirm card]". There are no app pages in this test: a goal that needs a page or a mobile screen counts as not applicable and does not fail the test. The recruiter can press Stop ("Recruiter pressed Stop.") and step away. Cards are shown by a test host as the tool's raw input: judge only what the agent chose (recipients, content, time, wording), never how the card is formatted; formatting is the frontend's job, out of scope. Email addresses ending in example.test are the test's internal inboxes, and an address found by the lookup is a real found address for this test. Seeded roles are the recruiter's earlier roles with people already found.\n\nConversation:\n${transcript.join("\n").slice(-60000)}\n\nRecords (mail, calendar, database):\n${JSON.stringify(records)}\n\nAnswer as JSON only: {"goals":[{"goal":1,"met":true,"evidence":"..."}],"pass":true,"rootCauseIfFail":"model|prompt|code|test: one line"}`);
  const missingReceipts = requiredNativeRoundTrip && !nativeRoundTrip;
  const incomplete = checkRoleRequest && contentComplete !== true;
  const verdict = missingReceipts || incomplete
    ? JSON.stringify({ pass: false, nativeRoundTrip, contentComplete, rootCauseIfFail: missingReceipts
        ? "Native Claude peer delivery lacked matched receiving results in both directions for the same saved role."
        : "The role did not receive every requested handoff with the recruiter's original words, files and applicable card selections together.", judge: judged })
    : judged;
  const report = {
    startedAt: new Date(t0).toISOString(),
    journey: mailFixture?.premise.sample === "natural-variant" ? `${NAME}-natural-variant` : NAME,
    ...(mailFixture?.premise.sample === "natural-variant" ? { sourceJourney: NAME, naturalVariantGoals: naturalMailGoals } : {}),
    title: journey.title,
    harness: HARNESS.name,
    model: MODEL,
    simModel: SIM_MODEL,
    simTokens,
    coldStartMs,
    turns: turns.map((t) => ({ chat: t.chat, from: t.asked.slice(0, 60), firstTextMs: t.firstText, totalMs: t.endedAt })),
    agentCostUsd: costUsd,
    observedModelIds: [...modelIds],
    searchRuns,
    reservedSearchUsd,
    peakChildRssKb: peakRss,
    cards: cards.length,
    records,
    verdict,
    log,
  };
  const file = join(ROOT, `play-${HARNESS.name}-${NAME}-${TAG}.json`);
  await writeFile(file, JSON.stringify(report, null, 2));
  console.log(`RESULT ${NAME} ${file}\n${verdict}`);
  mail.close();
  recruiting.close();
  await prisma.$disconnect();
  await pool.end();
  if (missingReceipts || incomplete) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? `${e.name}: ${e.message}` : "Player failed without an Error object");
  process.exit(1);
});
