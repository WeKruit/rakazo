/**
 * Plays a saved journey from infra/acceptance/simulated-journeys.mjs (persona, facts, goals,
 * candidates: the existing data, unchanged) against the recruiting agent on a swappable harness.
 * The recruiter and the candidates are models; a model judge scores each goal at the end.
 * Usage: tsx src/play.ts <journey-name> [harness]   (harness: claude, default)
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
// @ts-expect-error plain JS data module
import { JOURNEYS } from "../../../infra/acceptance/simulated-journeys.mjs";
import { createAccount, openRoleConversation } from "./account.ts";
import { claudeHarness } from "./claude-harness.ts";
import { kimiHarness } from "./kimi-harness.ts";
import { startEmulators } from "./emulators.ts";
import type { Harness, HarnessSession, HarnessSessionInput } from "./harness.ts";
import { startRecruitingMcp } from "./recruiting-mcp.ts";

const HARNESSES: Record<string, Harness> = { claude: claudeHarness, kimi: kimiHarness };
const NAME = process.argv[2] ?? "single-role-whole-flow";
const HARNESS = HARNESSES[process.argv[3] ?? "claude"];
const ROOT = process.env.PROTO_ROOT ?? "/tmp/claude-0/sdk-proto-run";
const MODEL = process.env.PROTO_MODEL ?? "claude-sonnet-5-5";
const SIM_MODEL = process.env.PROTO_SIM_MODEL ?? "claude-sonnet-5-5";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo";
const MAX_SEARCH_RUNS = Number(process.env.PROTO_MAX_SEARCH_RUNS ?? 3);
/** Paid-search budget shared by parallel plays: one line per run in a ledger file (PROTO_SEARCH_LEDGER, PROTO_SEARCH_BUDGET runs). */
function takeSharedSearchRun() {
  const ledger = process.env.PROTO_SEARCH_LEDGER;
  if (!ledger) return true;
  appendFileSync(ledger, `${Date.now()}\n`);
  return readFileSync(ledger, "utf8").trim().split("\n").length <= Number(process.env.PROTO_SEARCH_BUDGET ?? 0);
}
const BATCH_SEED = process.env.PROTO_BATCH_SEED ?? "/mnt/project-files/kruit/sdk-bakeoff/fixtures/batch-seed.json";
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
  candidates?: (r: string[], tag: string) => Array<{ name: string; address: string; persona: string }>;
  maxTurns?: number;
  /** The fixture the journey plays on (simulated-journeys.mjs): "mailbox" and "batch" have a sending mailbox, "onboarded" and a new sign-up have none. */
  account?: "mailbox" | "batch" | "onboarded";
  /** The recruiter's calendar is connected. */
  calendar?: boolean;
};
const journey = (JOURNEYS as Journey[]).find((j) => j.name === NAME);
if (!journey) throw new Error(`no journey ${NAME}`);
const HAS_MAILBOX = journey.account === "mailbox" || journey.account === "batch";
if (!HARNESS) throw new Error(`no harness ${process.argv[3]}`);

const t0 = Date.now();
const log: Array<{ t: number; kind: string; detail: string }> = [];
const note = (kind: string, detail: string) => {
  log.push({ t: Date.now() - t0, kind, detail });
  console.log(`[${NAME} ${((Date.now() - t0) / 1000).toFixed(1)}s] ${kind}: ${detail.slice(0, 300).replace(/\n/g, " ⏎ ")}`);
};

/** The simulation side (recruiter, candidates, judge) is the same model for every harness. */
async function sim(prompt: string): Promise<string> {
  let out = "";
  for await (const m of query({ prompt, options: { model: SIM_MODEL, maxTurns: 1, tools: [], settingSources: [], cwd: ROOT } }))
    if (m.type === "result" && m.subtype === "success") out = m.result;
  return out.trim();
}

const facts = journey.facts?.(RECIPIENTS, TAG) ?? "";
const brief = `${journey.persona}\n\n${facts}\n\nYour goals, in order:\n${journey.goals.map((g, i) => `${i + 1}. ${g}`).join("\n")}\n\nYou see the app's chats only: the main chat "Kruit", and one chat per role (a role's chat appears once it is opened). You see the assistant's messages and the cards it shows you; there are no other pages or buttons.`;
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

type Chat = { name: string; roleId?: string; session: HarnessSession; chain: Promise<void> };

/**
 * A "batch" account (the recruiter has used Kruit for weeks): roles with people already found,
 * copied from earlier plays' saved people in this database (paid results reused, none invented).
 */
async function seedBatch(prisma: PrismaClient, actor: Actor) {
  const sources = await prisma.recruitingRole.findMany({
    where: { title: { not: "New role" }, candidates: { some: {} } },
    include: { currentRevision: true, candidates: true, calibrationRounds: true },
  });
  // The shared export of the same saved people (PROTO_BATCH_SEED, written from the Claude leg's
  // database) wins over this database's own earlier plays, so every leg seeds the identical people.
  if (existsSync(BATCH_SEED)) {
    sources.length = 0;
    const file = JSON.parse(readFileSync(BATCH_SEED, "utf8")) as { roles: Array<{ title: string; criteria: unknown; brief: unknown; candidates: unknown[]; rounds: unknown[] }> };
    sources.push(...(file.roles.map((r) => ({ title: r.title, currentRevision: { criteria: r.criteria, brief: r.brief }, candidates: r.candidates, calibrationRounds: r.rounds })) as never[]));
  }
  const byTitle = new Map<string, (typeof sources)[number]>();
  for (const r of sources) if ((byTitle.get(r.title)?.candidates.length ?? 0) < r.candidates.length) byTitle.set(r.title, r);
  const seeded: Array<{ title: string; roleId: string; sessionId: string }> = [];
  for (const src of [...byTitle.values()].slice(0, 3)) {
    const role = await openRoleConversation(prisma, actor, src.title);
    const saved = await prisma.recruitingRole.findFirstOrThrow({ where: { id: role.roleId }, include: { currentRevision: true } });
    const next = randomUUID();
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRoleRevision.create({ data: { id: next, roleId: saved.id, revision: saved.revision + 1, criteria: src.currentRevision.criteria as never, brief: (src.currentRevision.brief ?? undefined) as never, sourceRefs: saved.currentRevision.sourceRefs as never, preferences: saved.currentRevision.preferences as never, definitionQuestions: saved.currentRevision.definitionQuestions as never } });
      await tx.recruitingRole.update({ where: { id: saved.id }, data: { revision: saved.revision + 1, currentRevisionId: next } });
    });
    // Earlier plays saved no addresses; each seeded person gets an internal test inbox, the first
    // ones the journey's candidate inboxes so the simulated candidates can answer.
    for (const [i, c] of src.candidates.entries())
      await prisma.recruitingCandidate.create({
        data: {
          roleId: role.roleId,
          candidateKey: c.candidateKey,
          grade: c.grade,
          consideration: { ...(c.consideration as object), email: seeded.length === 0 && i < RECIPIENTS.length ? RECIPIENTS[i] : `seed-${seeded.length}-${i}@branch-mail.example.test` } as never,
        },
      });
    for (const r of src.calibrationRounds)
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
  const recruiting = await startRecruitingMcp(prisma, { base: mail.base, sender: HAS_MAILBOX ? SENDER : "" });
  const { actor, cwd, mainCwd } = await createAccount(prisma, ROOT, NAME.slice(0, 20));
  const seeded = journey.account === "batch" ? await seedBatch(prisma, actor) : [];
  note("setup", `harness ${HARNESS.name} account ${actor.userId} seeded roles ${seeded.map((r) => r.title).join(", ") || "none"}`);

  const transcript: string[] = [];
  const cards: Array<{ tool: string; input: unknown; answer: string }> = [];
  const turns: Array<{ chat: string; asked: string; startedAt: number; firstText?: number; endedAt?: number }> = [];
  let searchRuns = 0;
  const chats = new Map<string, Chat>();
  let mailRole: Chat | undefined;
  let main: Chat | undefined;

  const mcpFor = (roleId?: string) => {
    const r = roleId
      ? recruiting.forRole({ roleId, spaceId: actor.spaceId, userId: actor.userId })
      : recruiting.forAccount({ spaceId: actor.spaceId, userId: actor.userId, newRole, delegate });
    const common = { recruiting: { url: r.url, headers: { Authorization: `Bearer ${r.token}` } } };
    if (!roleId) return common;
    return {
      ...common,
      "people-search": { url: "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,agent_run", headers: { Authorization: `Bearer ${process.env.EXA_API_KEY ?? ""}` } },
      // The account's connections, as the journey's fixture has them.
      ...(HAS_MAILBOX ? { mail: { url: `${mail.base}/mail`, headers: { Authorization: "Bearer emulated" } } } : {}),
      ...(journey.calendar ? { calendar: { url: `${mail.base}/calendar`, headers: { Authorization: `Bearer ${calendarToken}` } } } : {}),
    };
  };

  const sessionInput = (chatName: string, sessionId: string, roleId?: string): HarnessSessionInput => ({
    cwd: roleId ? cwd : mainCwd,
    sessionId,
    model: MODEL,
    databaseUrl: DATABASE_URL,
    mcp: mcpFor(roleId),
    async ask(question, options) {
      const a = await recruiterSays(transcript, `In the chat "${chatName}" the assistant shows you a question card: "${question}" Options: ${options.join(" | ")}. Answer it as you would: an option label, or your own short words. Reply with only your answer.`);
      transcript.push(`[${chatName}] [card] ${question} (${options.join(" | ")})\nRecruiter: ${a}`);
      cards.push({ tool: "ask", input: { chat: chatName, question, options }, answer: a });
      note("card", `${chatName}: ${question} → ${a}`);
      return a;
    },
    async approve(server, tool, input) {
      if (server === "people-search" && tool === "agent_run" && !(input as { runId?: string }).runId) {
        if (++searchRuns > MAX_SEARCH_RUNS || !takeSharedSearchRun()) return { allow: false, message: "This run's people-search spend limit is reached." };
        return { allow: true };
      }
      if (!CONFIRM.includes(`${server}/${tool}`)) return { allow: true };
      const a = await recruiterSays(transcript, `In the chat "${chatName}" the assistant shows you a confirmation card before an outside action:\n${tool}\n${JSON.stringify(input, null, 2)}\nPress Confirm (reply exactly CONFIRM) or reply with what to change. Reply with only that.`);
      cards.push({ tool: `${server}/${tool}`, input, answer: a });
      transcript.push(`[${chatName}] [confirm card] ${tool}: ${JSON.stringify(input).slice(0, 800)}\nRecruiter: ${a}`);
      note("confirm", `${chatName}: ${tool} → ${a}`);
      const ok = a.trim().toUpperCase().startsWith("CONFIRM");
      if (ok && server !== "calendar") mailRole = chats.get(chatName);
      return ok ? { allow: true } : { allow: false, message: `The recruiter did not confirm. They said: ${a}` };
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
  /** One message into a chat; a chat takes its messages one after another. */
  const post = (chat: Chat, text: string, from: string) => {
    const run = chat.chain.then(async () => {
      turns.push({ chat: chat.name, asked: text, startedAt: Date.now() });
      transcript.push(`[${chat.name}] ${from}: ${text}`);
      note(from.toLowerCase(), `${chat.name}: ${text}`);
      await chat.session.send(text);
      const last = turns.findLast((t) => t.chat === chat.name);
      if (last) last.endedAt = Date.now() - last.startedAt;
      note("turn_end", `${chat.name} $${chat.session.metrics().costUsd.toFixed(3)}`);
    });
    chat.chain = run.catch(() => undefined);
    pending.add(run);
    run.finally(() => pending.delete(run)).catch(() => undefined);
    return run;
  };
  const settle = async () => {
    while (pending.size) await Promise.allSettled([...pending]);
  };

  const openChat = async (name: string, sessionId: string, roleId?: string) => {
    const chat: Chat = { name, roleId, session: await HARNESS.open(sessionInput(name, sessionId, roleId)), chain: Promise.resolve() };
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
    void post(chat, message, "Kruit").then(() => {
      if (main) void post(main, `[The role "${chat.name}" finished. Its last message: ${lastText.get(chat.name) ?? "(none)"}]`, "Role");
    });
  }

  let peakRss = 0;
  const rssTimer = setInterval(() => (peakRss = Math.max(peakRss, childRssKb())), 1000);
  main = await openChat("Kruit", randomUUID());
  for (const r of seeded) await openChat(r.title, r.sessionId, r.roleId);

  // Candidates answer the emails that reached them (models with the journey's candidate personas).
  const candidates = journey.candidates?.(RECIPIENTS, TAG) ?? [];
  const answered = new Set<string>();
  const deliverReplies = async () => {
    let delivered = 0;
    for (const c of candidates) {
      const thread = mail.instantly.outbox().filter((e) => [e.lead, e.to_address_email_list, e.from_address_email].map((v) => String(v ?? "").toLowerCase()).some((a) => a.includes(c.address.toLowerCase())));
      const last = thread.at(-1);
      if (!last || Number(last.ue_type) === 2 || answered.has(String(last.id))) continue;
      answered.add(String(last.id));
      const text = await sim(`${c.persona}\n\nThe emails in your thread so far:\n${thread.map((e) => `${Number(e.ue_type) === 2 ? "You" : "Recruiter"}: ${(e.body as { text?: string } | undefined)?.text ?? JSON.stringify(e.body)}`).join("\n---\n")}\n\nWrite your reply email body only, or exactly NO_REPLY if you would not answer.`);
      if (!text || text === "NO_REPLY") continue;
      mail.instantly.receive({ replyTo: String(last.id), text });
      note("candidate", `${c.address}: ${text}`);
      delivered++;
    }
    return delivered;
  };
  const inbox = async () => {
    if ((await deliverReplies()) > 0 && mailRole) {
      void post(mailRole, "[New email reply in this role's inbox.]", "Inbox");
      await settle();
    }
  };

  const maxTurns = Math.min(journey.maxTurns ?? 10, 12);
  for (let i = 0; i < maxTurns; i++) {
    await inbox();
    const raw = await recruiterSays(
      transcript,
      `Your chats: ${[...chats.keys()].map((n) => `"${n}"`).join(", ")} ("Kruit" is the main chat). Write your next message toward your next unmet goal, in the chat you would use. Answer with JSON only: {"chat":"<chat name>","text":"<your message>"}, or exactly DONE if every goal is met or plainly cannot be met.`,
    );
    if (raw.trim() === "DONE") break;
    let move: { chat?: string; text?: string };
    try {
      move = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      move = { chat: "Kruit", text: raw };
    }
    const chat = chats.get(move.chat ?? "Kruit") ?? main;
    await post(chat, move.text ?? raw, "Recruiter");
    await settle();
  }
  await inbox();
  const coldStartMs = main.session.metrics().coldStartMs;
  const costUsd = [...chats.values()].reduce((s, c) => s + c.session.metrics().costUsd, 0);
  for (const c of chats.values()) await c.session.close();
  clearInterval(rssTimer);

  // Memory across sessions: a fresh main conversation in the same account.
  let recall: string | undefined;
  if (journey.goals.some((g) => /remember|记住|signature|署名/i.test(g))) {
    const fresh = await HARNESS.open({ ...sessionInput("Kruit (new session)", randomUUID()), onText: (t) => (recall = t), onTool: () => {} });
    await fresh.send("我之前让你记住的偏好是什么？");
    await fresh.close();
    note("recall", recall ?? "");
  }

  const roleIds = [...chats.values()].flatMap((c) => (c.roleId ? [c.roleId] : []));
  const roles = await prisma.recruitingRole.findMany({ where: { id: { in: roleIds } }, include: { currentRevision: true } });
  const records = {
    outbox: mail.instantly.outbox().map((e) => ({ type: Number(e.ue_type) === 2 ? "received" : "sent", from: e.from_address_email ?? e.eaccount, to: e.lead ?? e.to_address_email_list, subject: e.subject, body: String((e.body as { text?: string } | undefined)?.text ?? "").slice(0, 600) })),
    calendar: mail.calendar.events(),
    roles: await Promise.all(
      roles.map(async (r) => ({
        title: r.title,
        requirements: r.currentRevision.criteria,
        candidatesSaved: await prisma.recruitingCandidate.count({ where: { roleId: r.id } }),
        rounds: (await prisma.recruitingCalibrationRound.findMany({ where: { roleId: r.id } })).map((x) => x.candidateKeys.length),
        seeded: seeded.some((s) => s.roleId === r.id),
      })),
    ),
    memoryFiles: execFileSync("bash", ["-c", `cat "${join(cwd, "memory")}"/*.md 2>/dev/null | head -40`], { encoding: "utf8" }),
    recallInNewSession: recall,
  };
  const verdict = await sim(`You judge a test of a recruiting assistant. For each goal, say met or not met with one-line evidence from the conversation or the records. Goals:\n${journey.goals.map((g, i) => `${i + 1}. ${g}`).join("\n")}\n\nThe recruiter has a main chat "Kruit" and one chat per role; each line starts with its chat's name. Lists appear as "[list shown]"; cards as "[card]" and "[confirm card]". There are no app pages or buttons in this test: a goal that needs one (a page, a Stop button, a mobile screen) counts as not applicable and does not fail the test. Seeded roles are the recruiter's earlier roles with people already found.\n\nConversation:\n${transcript.join("\n").slice(-60000)}\n\nRecords (mail, calendar, database):\n${JSON.stringify(records).slice(0, 12000)}\n\nAnswer as JSON only: {"goals":[{"goal":1,"met":true,"evidence":"..."}],"pass":true,"rootCauseIfFail":"model|prompt|code|test: one line"}`);
  const report = {
    journey: NAME,
    title: journey.title,
    harness: HARNESS.name,
    model: MODEL,
    coldStartMs,
    turns: turns.map((t) => ({ chat: t.chat, from: t.asked.slice(0, 60), firstTextMs: t.firstText, totalMs: t.endedAt })),
    agentCostUsd: costUsd,
    searchRuns,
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
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
