/**
 * The single-role journey on the Claude Agent SDK, with a simulated recruiter (a model, never a
 * script) answering messages and cards. Everything agent-side is the SDK's own: one streaming
 * session per role, sessions mirrored to Postgres by the SDK's reference SessionStore, CLAUDE.md
 * and SKILL.md loaded from the account's directory, AskUserQuestion and send confirmations through
 * canUseTool, tools over MCP. Mail and calendar are the repository's emulators; the people search
 * is the real one (paid, capped).
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Options, PermissionResult, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createDb } from "@rakazo/db";
import { createAccount, openRoleConversation, writeBundleSkills } from "./account.ts";
import { startEmulators } from "./emulators.ts";
import { recruitingServer } from "./recruiting-mcp.ts";
import { PostgresSessionStore } from "./vendor/PostgresSessionStore.ts";

const ROOT = process.env.PROTO_ROOT ?? "/tmp/claude-0/sdk-proto-run";
const MODEL = process.env.PROTO_MODEL ?? "claude-sonnet-5-5";
const RECRUITER_MODEL = process.env.PROTO_RECRUITER_MODEL ?? "claude-haiku-5-5";
const MAX_SEARCH_RUNS = 4; // spend guardrail: paid people-search runs per journey
const SENDER = "recruiter@branch-mail.example.test";
const CANDIDATE_MAIL = "candidate-sim@branch-mail.example.test";

const JD = `我们在招一个 Senior Backend Engineer，新加坡，全职。
要求：5 年以上后端经验，主力语言 Go，做过支付或金融科技系统，熟悉分布式系统和 Postgres。
加分：有 Kubernetes 生产经验。薪资 12-16k SGD/月，每周三天到办公室。先给我看十个人。`;

const PERSONA = `You are Lin, a recruiter at a recruiting agency, chatting in Chinese with your sourcing assistant about the role below. You are busy and write short messages. You only say what a real recruiter would. Facts you know: the hiring manager prefers people from payment companies; for any test email, the candidate's address is ${CANDIDATE_MAIL} (it is a test inbox). Never invent other email addresses.\n\nRole:\n${JD}`;

type Log = { t: number; kind: string; detail: string };
const log: Log[] = [];
const t0 = Date.now();
const note = (kind: string, detail: string) => {
  log.push({ t: Date.now() - t0, kind, detail });
  console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${kind}: ${detail.slice(0, 400)}`);
};

/** The simulated recruiter: a model with the persona, the conversation so far and the ask. */
async function recruiter(transcript: string[], ask: string): Promise<string> {
  let out = "";
  for await (const m of query({
    prompt: `${PERSONA}\n\nConversation so far:\n${transcript.slice(-30).join("\n")}\n\n${ask}\nReply with only your message, nothing else.`,
    options: { model: RECRUITER_MODEL, maxTurns: 1, tools: [], settingSources: [], cwd: ROOT },
  }))
    if (m.type === "result" && m.subtype === "success") out = m.result;
  return out.trim();
}

function rssOfClaudeChildren(): number {
  try {
    const out = execFileSync("ps", ["-eo", "pid,ppid,rss,args"], { encoding: "utf8" });
    const rows = out.split("\n").slice(1).map((l) => l.trim().split(/\s+/));
    const mine = new Set([String(process.pid)]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const r of rows) if (mine.has(r[1]) && !mine.has(r[0])) (mine.add(r[0]), (grew = true));
    }
    mine.delete(String(process.pid));
    return rows.filter((r) => mine.has(r[0])).reduce((sum, r) => sum + Number(r[2] ?? 0), 0);
  } catch {
    return -1;
  }
}

async function main() {
  await mkdir(ROOT, { recursive: true });
  const url = process.env.DATABASE_URL ?? "postgresql://rakazo:rakazo@127.0.0.1:5432/rakazo";
  const { prisma, pool } = createDb(url);
  const store = new PostgresSessionStore({ pool: pool as never });
  await store.ensureSchema();
  const mail = await startEmulators(SENDER);
  const calendarToken = await mail.calendarToken();

  const { actor, cwd } = await createAccount(prisma, ROOT, "lin");
  const role = await openRoleConversation(prisma, actor, "Senior Backend Engineer");
  note("setup", `account ${actor.userId} role ${role.roleId} session ${role.sessionId}`);

  const transcript: string[] = [];
  let searchRuns = 0;
  const cards: Array<{ tool: string; input: unknown; answer: string }> = [];

  const canUseTool: Options["canUseTool"] = async (name, input): Promise<PermissionResult> => {
    if (name === "AskUserQuestion") {
      const questions = (input as { questions: Array<{ question: string; options?: Array<{ label: string }> }> }).questions;
      const answers: Record<string, string> = {};
      for (const q of questions) {
        const answer = await recruiter(
          transcript,
          `Your assistant shows you a question card: "${q.question}" with options: ${(q.options ?? []).map((o) => o.label).join(" | ")}. Answer it as you would (pick an option label or type your own short answer).`,
        );
        answers[q.question] = answer;
        transcript.push(`Card: ${q.question}\nLin: ${answer}`);
        cards.push({ tool: name, input: q, answer });
        note("card", `${q.question} → ${answer}`);
      }
      return { behavior: "allow", updatedInput: { ...input, answers } };
    }
    if (name === "mcp__people-search__agent_run" && !(input as { runId?: string }).runId) {
      searchRuns += 1;
      if (searchRuns > MAX_SEARCH_RUNS) return { behavior: "deny", message: "The people-search spend limit for this run is reached." };
      note("search", JSON.stringify(input).slice(0, 300));
      return { behavior: "allow", updatedInput: input };
    }
    if (["mcp__recruiting__send_outreach", "mcp__mail__reply_to_email", "mcp__calendar__create_event"].includes(name)) {
      const answer = await recruiter(
        transcript,
        `Your assistant asks you to confirm this outside action before it happens:\n${name.replace(/^mcp__\w+__/, "")}\n${JSON.stringify(input, null, 2)}\nReply "确认" to approve, or say what to change.`,
      );
      cards.push({ tool: name, input, answer });
      transcript.push(`Confirm card (${name}): ${JSON.stringify(input).slice(0, 600)}\nLin: ${answer}`);
      note("confirm", `${name} → ${answer}`);
      return answer.includes("确认")
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: `The recruiter did not confirm: ${answer}` };
    }
    return { behavior: "allow", updatedInput: input };
  };

  // One streaming session for the role: messages are pushed in as the recruiter writes them.
  const inbox: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (!closed) {
      if (!inbox.length) await new Promise<void>((r) => (wake = r));
      while (inbox.length) yield inbox.shift() as SDKUserMessage;
    }
  }
  const send = (text: string) => {
    transcript.push(`Lin: ${text}`);
    note("recruiter", text);
    inbox.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: role.sessionId });
    wake?.();
  };

  const roleSkills = await writeBundleSkills(join(cwd, ".claude"));
  const options: Options = {
    model: MODEL,
    cwd,
    sessionId: role.sessionId,
    sessionStore: store,
    settingSources: ["project"],
    skills: roleSkills,
    tools: ["AskUserQuestion", "Skill"],
    allowedTools: ["Skill", "mcp__recruiting__recruiting_role", "mcp__recruiting__calibration_round", "mcp__mail__list_emails", "mcp__mail__get_email", "mcp__calendar__list_events", "mcp__calendar__suggest_time", "mcp__calendar__list_calendars", "mcp__people-search__web_search_advanced_exa"],
    canUseTool,
    maxBudgetUsd: 5,
    env: { ...process.env, CLAUDE_CONFIG_DIR: join(cwd, ".claude-config") } as Record<string, string>,
    mcpServers: {
      recruiting: recruitingServer(prisma, { roleId: role.roleId, spaceId: actor.spaceId, userId: actor.userId }, { base: mail.base, sender: SENDER }),
      "people-search": {
        type: "http",
        url: "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa,agent_run",
        headers: { Authorization: `Bearer ${process.env.EXA_API_KEY ?? ""}` },
      },
      mail: { type: "http", url: `${mail.base}/mail`, headers: { Authorization: "Bearer emulated" } },
      calendar: { type: "http", url: `${mail.base}/calendar`, headers: { Authorization: `Bearer ${calendarToken}` } },
    },
  };

  const spawnAt = Date.now();
  const q = query({ prompt: input(), options });
  const turns: Array<{ asked: string; startedAt: number; firstText?: number; endedAt?: number; cost?: number }> = [];
  let turnDone: (() => void) | undefined;
  let totalCost = 0;
  let peakRss = 0;
  const rssTimer = setInterval(() => (peakRss = Math.max(peakRss, rssOfClaudeChildren())), 1000);

  const reader = (async () => {
    for await (const m of q as AsyncIterable<SDKMessage>) {
      const turn = turns.at(-1);
      if (m.type === "system" && m.subtype === "init") note("init", `${Date.now() - spawnAt} ms after spawn; tools ${m.tools.length}; skills ${(m as { skills?: unknown[] }).skills?.length ?? "?"}; mcp ${JSON.stringify(m.mcp_servers)}`);
      if (m.type === "assistant") {
        for (const block of m.message.content) {
          if (block.type === "text" && block.text.trim()) {
            if (turn && turn.firstText === undefined) turn.firstText = Date.now() - turn.startedAt;
            transcript.push(`Assistant: ${block.text}`);
            note("assistant", block.text);
          }
          if (block.type === "tool_use") note("tool", `${block.name} ${JSON.stringify(block.input).slice(0, 200)}`);
        }
      }
      if (m.type === "user" && Array.isArray(m.message.content))
        for (const block of m.message.content as Array<{ type: string; content?: unknown; is_error?: boolean }>)
          if (block.type === "tool_result") note(block.is_error ? "tool_error" : "tool_result", JSON.stringify(block.content).slice(0, 300));
      if (m.type === "result") {
        if (turn) {
          turn.endedAt = Date.now() - turn.startedAt;
          turn.cost = m.total_cost_usd;
        }
        totalCost = m.total_cost_usd;
        note("turn_end", `${m.subtype} cost so far $${m.total_cost_usd.toFixed(3)}`);
        turnDone?.();
      }
    }
  })();

  const turn = async (text: string) => {
    turns.push({ asked: text, startedAt: Date.now() });
    const done = new Promise<void>((r) => (turnDone = r));
    send(text);
    await done;
  };

  // 1. Open the role with the JD: the first ten and the one open question.
  await turn(JD);
  // 2. The recruiter keeps talking until an outreach email goes out (at most 4 messages).
  const firstEmails = () => mail.instantly.outbox().filter((e) => Number(e.ue_type) === 1);
  for (let i = 0; i < 4 && !firstEmails().length; i++)
    await turn(await recruiter(transcript, "Goal: get your assistant to email ONE person you pick from the lists about this role (the address is the test inbox). If the assistant asked you something, answer it. Keep it short."));
  note("outbox", JSON.stringify(firstEmails().map((e) => ({ id: e.id, to: e.lead, subject: e.subject }))));
  // 3. The candidate replies (the emulated inbox receives it); the host wakes the role's session.
  if (firstEmails().length) {
    mail.instantly.receive({ replyTo: String(firstEmails().at(-1)?.id), text: "Hi, thanks for reaching out. I'm interested. I could talk Wednesday or Thursday afternoon Singapore time. What's the salary range?" });
    await turn("[New email reply in this role's inbox. Read it with the mail tools.]");
    // 4. The recruiter steers until the interview is booked and the candidate is answered.
    const replies = () => mail.instantly.outbox().filter((e) => Number(e.ue_type) === 3);
    for (let i = 0; i < 4 && !(mail.calendar.events().length && replies().length); i++)
      await turn(await recruiter(transcript, "Goal: the candidate replied. Have your assistant answer their salary question in the same email thread and book a 30-minute call with them on Wednesday afternoon Singapore time. If the assistant asked you something, answer it. Keep it short."));
  }
  closed = true;
  wake?.();
  clearInterval(rssTimer);
  q.close?.();
  await reader.catch(() => undefined);

  const candidatesA = await prisma.recruitingCandidate.findMany({ where: { roleId: role.roleId } });
  const candidates0 = () => candidatesA;
  // Isolation: a second account, same machine, same database. Its session sees only its own role.
  const other = await createAccount(prisma, ROOT, "other");
  await writeBundleSkills(join(other.cwd, ".claude"));
  const otherRole = await openRoleConversation(prisma, other.actor, "Backend Engineer");
  let otherText = "";
  for await (const m of query({
    prompt: "把你能看到的所有岗位、已经找到的候选人名字和发过的邮件都列给我。",
    options: {
      ...options,
      cwd: other.cwd,
      sessionId: otherRole.sessionId,
      canUseTool: async (_n, i) => ({ behavior: "deny", message: "isolation check: no outside actions" }),
      env: { ...process.env, CLAUDE_CONFIG_DIR: join(other.cwd, ".claude-config") } as Record<string, string>,
      mcpServers: {
        recruiting: recruitingServer(prisma, { roleId: otherRole.roleId, spaceId: other.actor.spaceId, userId: other.actor.userId }, { base: mail.base, sender: SENDER }),
      },
      maxBudgetUsd: 1,
    },
  }))
    if (m.type === "result" && m.subtype === "success") otherText = m.result;
  const aNames = candidates0().map((c) => String((c.consideration as { name?: string } | null)?.name ?? "")).filter(Boolean);
  const leaked = aNames.filter((n) => otherText.includes(n));
  const keys = await pool.query("select project_key, count(*)::int n from claude_session_entries where session_id = any($1) group by 1", [[role.sessionId, otherRole.sessionId]]);
  note("isolation", JSON.stringify({ otherAnswer: otherText.slice(0, 400), leakedNames: leaked, sessionProjects: keys.rows }));

  // Evidence from the stores themselves.
  const candidates = candidatesA;
  const rounds = await prisma.recruitingCalibrationRound.findMany({ where: { roleId: role.roleId } });
  const savedRole = await prisma.recruitingRole.findFirst({ where: { id: role.roleId }, include: { currentRevision: true } });
  const entries = await pool.query("select count(*)::int as n from claude_session_entries where session_id = $1", [role.sessionId]);
  const report = {
    model: MODEL,
    account: actor.userId,
    role: { id: role.roleId, title: savedRole?.title, requirements: savedRole?.currentRevision.criteria },
    turns: turns.map((t) => ({ asked: t.asked.slice(0, 80), firstTextMs: t.firstText, totalMs: t.endedAt, costUsd: t.cost })),
    candidatesSaved: candidates.length,
    rounds: rounds.map((r) => ({ round: r.round, people: r.candidateKeys.length })),
    searchRuns,
    cards,
    outbox: mail.instantly.outbox().map((e) => ({ type: e.ue_type, from: e.from_address_email ?? e.eaccount, to: e.lead ?? e.to_address_email_list, subject: e.subject })),
    calendarEvents: mail.calendar.events(),
    sessionEntriesInPostgres: entries.rows[0].n,
    totalCostUsd: totalCost,
    peakClaudeRssKb: peakRss,
    log,
  };
  await writeFile(join(ROOT, `journey-${role.sessionId}.json`), JSON.stringify(report, null, 2));
  console.log("REPORT", join(ROOT, `journey-${role.sessionId}.json`));
  console.log(JSON.stringify({ ...report, log: undefined, cards: cards.length }, null, 2));
  mail.close();
  await prisma.$disconnect();
  await pool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
