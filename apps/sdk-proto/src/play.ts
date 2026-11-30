/**
 * Plays a saved journey from infra/acceptance/simulated-journeys.mjs (persona, facts, goals,
 * candidates: the existing data, unchanged) against the recruiting agent on a swappable harness.
 * The recruiter and the candidates are models; a model judge scores each goal at the end.
 * Usage: tsx src/play.ts <journey-name> [harness]   (harness: claude, default)
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createDb } from "@rakazo/db";
// @ts-expect-error plain JS data module
import { JOURNEYS } from "../../../infra/acceptance/simulated-journeys.mjs";
import { createAccount, openRoleConversation } from "./account.ts";
import { claudeHarness } from "./claude-harness.ts";
import { openaiHarness } from "./openai-harness.ts";
import { startEmulators } from "./emulators.ts";
import type { Harness, HarnessSessionInput } from "./harness.ts";
import { startRecruitingMcp } from "./recruiting-mcp.ts";

const HARNESSES: Record<string, Harness> = { claude: claudeHarness, openai: openaiHarness };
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
const brief = `${journey.persona}\n\n${facts}\n\nYour goals, in order:\n${journey.goals.map((g, i) => `${i + 1}. ${g}`).join("\n")}\n\nThere is no app around this chat: you see only the assistant's messages and the cards it shows you. "The main Kruit chat" and "the role's chat" are both this one conversation.`;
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

async function main() {
  await mkdir(ROOT, { recursive: true });
  const { prisma, pool } = createDb(DATABASE_URL);
  const mail = await startEmulators(SENDER);
  const calendarToken = await mail.calendarToken();
  const recruiting = await startRecruitingMcp(prisma, { base: mail.base, sender: HAS_MAILBOX ? SENDER : "" });
  const { actor, cwd } = await createAccount(prisma, ROOT, NAME.slice(0, 20));
  const role = await openRoleConversation(prisma, actor, "New role");
  note("setup", `harness ${HARNESS.name} account ${actor.userId} role ${role.roleId}`);

  const transcript: string[] = [];
  const cards: Array<{ tool: string; input: unknown; answer: string }> = [];
  const turns: Array<{ asked: string; startedAt: number; firstText?: number; endedAt?: number }> = [];
  let searchRuns = 0;

  const sessionInput = (sessionId: string, roleId: string): HarnessSessionInput => {
    const r = recruiting.forRole({ roleId, spaceId: actor.spaceId, userId: actor.userId });
    return {
      cwd,
      sessionId,
      model: MODEL,
      databaseUrl: DATABASE_URL,
      mcp: {
        recruiting: { url: r.url, headers: { Authorization: `Bearer ${r.token}` } },
        "people-search": { url: "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,agent_run", headers: { Authorization: `Bearer ${process.env.EXA_API_KEY ?? ""}` } },
        // The account's connections, as the journey's fixture has them.
        ...(HAS_MAILBOX ? { mail: { url: `${mail.base}/mail`, headers: { Authorization: "Bearer emulated" } } } : {}),
        ...(journey.calendar ? { calendar: { url: `${mail.base}/calendar`, headers: { Authorization: `Bearer ${calendarToken}` } } } : {}),
      },
      async ask(question, options) {
        const a = await recruiterSays(transcript, `The assistant shows you a question card: "${question}" Options: ${options.join(" | ")}. Answer it as you would: an option label, or your own short words. Reply with only your answer.`);
        transcript.push(`[card] ${question} (${options.join(" | ")})\nRecruiter: ${a}`);
        cards.push({ tool: "ask", input: { question, options }, answer: a });
        note("card", `${question} → ${a}`);
        return a;
      },
      async approve(server, tool, input) {
        if (server === "people-search" && tool === "agent_run" && !(input as { runId?: string }).runId) {
          if (++searchRuns > MAX_SEARCH_RUNS || !takeSharedSearchRun()) return { allow: false, message: "This run's people-search spend limit is reached." };
          return { allow: true };
        }
        if (!CONFIRM.includes(`${server}/${tool}`)) return { allow: true };
        const a = await recruiterSays(transcript, `The assistant shows you a confirmation card before an outside action:\n${tool}\n${JSON.stringify(input, null, 2)}\nPress Confirm (reply exactly CONFIRM) or reply with what to change. Reply with only that.`);
        cards.push({ tool: `${server}/${tool}`, input, answer: a });
        transcript.push(`[confirm card] ${tool}: ${JSON.stringify(input).slice(0, 800)}\nRecruiter: ${a}`);
        note("confirm", `${tool} → ${a}`);
        return a.trim().toUpperCase().startsWith("CONFIRM") ? { allow: true } : { allow: false, message: `The recruiter did not confirm. They said: ${a}` };
      },
      onText(text) {
        const turn = turns.at(-1);
        if (turn && turn.firstText === undefined) turn.firstText = Date.now() - turn.startedAt;
        transcript.push(`Assistant: ${text}`);
        note("assistant", text);
      },
      onTool(server, tool, input) {
        note("tool", `${server}/${tool} ${JSON.stringify(input).slice(0, 160)}`);
        if (tool === "calibration_round") transcript.push(`Assistant [list shown]: ${JSON.stringify(input).slice(0, 3000)}`);
      },
    };
  };

  let peakRss = 0;
  const rssTimer = setInterval(() => (peakRss = Math.max(peakRss, childRssKb())), 1000);
  const session = await HARNESS.open(sessionInput(role.sessionId, role.roleId));
  const turn = async (text: string, from = "Recruiter") => {
    turns.push({ asked: text, startedAt: Date.now() });
    transcript.push(`${from}: ${text}`);
    note(from.toLowerCase(), text);
    await session.send(text);
    const last = turns.at(-1);
    if (last) last.endedAt = Date.now() - last.startedAt;
    note("turn_end", `$${session.metrics().costUsd.toFixed(3)}`);
  };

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

  const maxTurns = Math.min(journey.maxTurns ?? 10, 12);
  for (let i = 0; i < maxTurns; i++) {
    if ((await deliverReplies()) > 0) await turn("[New email reply in this role's inbox.]", "Inbox");
    const next = await recruiterSays(transcript, "Write your next message to the assistant toward your next unmet goal. If every goal is met or plainly cannot be met, reply exactly DONE. Reply with only the message.");
    if (next === "DONE") break;
    await turn(next);
  }
  if ((await deliverReplies()) > 0) await turn("[New email reply in this role's inbox.]", "Inbox");
  const { coldStartMs, costUsd } = session.metrics();
  await session.close();
  clearInterval(rssTimer);

  // Memory across sessions: a fresh role conversation in the same account.
  let recall: string | undefined;
  if (journey.goals.some((g) => /remember|记住|signature|署名/i.test(g))) {
    const second = await openRoleConversation(prisma, actor, "Second role");
    const fresh = await HARNESS.open({ ...sessionInput(second.sessionId, second.roleId), onText: (t) => (recall = t), onTool: () => {} });
    await fresh.send("我之前让你记住的偏好是什么？");
    await fresh.close();
    note("recall", recall ?? "");
  }

  const records = {
    outbox: mail.instantly.outbox().map((e) => ({ type: Number(e.ue_type) === 2 ? "received" : "sent", from: e.from_address_email ?? e.eaccount, to: e.lead ?? e.to_address_email_list, subject: e.subject, body: String((e.body as { text?: string } | undefined)?.text ?? "").slice(0, 600) })),
    calendar: mail.calendar.events(),
    candidatesSaved: await prisma.recruitingCandidate.count({ where: { roleId: role.roleId } }),
    rounds: (await prisma.recruitingCalibrationRound.findMany({ where: { roleId: role.roleId } })).map((r) => r.candidateKeys.length),
    memoryFiles: execFileSync("bash", ["-c", `cat "${join(cwd, "memory")}"/*.md 2>/dev/null | head -40`], { encoding: "utf8" }),
    recallInNewSession: recall,
  };
  const verdict = await sim(`You judge a test of a recruiting assistant. For each goal, say met or not met with one-line evidence from the conversation or the records. Goals:\n${journey.goals.map((g, i) => `${i + 1}. ${g}`).join("\n")}\n\nThis test has no app around the chat: "main Kruit chat" and "role's chat" are one conversation; lists appear as "[list shown]"; cards as "[card]" and "[confirm card]". Goals about app pages, buttons or other conversations count as not applicable.\n\nConversation:\n${transcript.join("\n").slice(-60000)}\n\nRecords (mail, calendar, database):\n${JSON.stringify(records).slice(0, 12000)}\n\nAnswer as JSON only: {"goals":[{"goal":1,"met":true,"evidence":"..."}],"pass":true,"rootCauseIfFail":"model|prompt|code|test: one line"}`);
  const report = {
    journey: NAME,
    title: journey.title,
    harness: HARNESS.name,
    model: MODEL,
    coldStartMs,
    turns: turns.map((t) => ({ from: t.asked.slice(0, 60), firstTextMs: t.firstText, totalMs: t.endedAt })),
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
