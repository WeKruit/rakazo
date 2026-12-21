import { randomUUID } from "node:crypto";
import { createDb, createThreadMessageInTransaction, type PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { giveJob, MAX_JOB_DEPTH, returnChildJob, returnChildJobs } from "./child-jobs.js";
import { stopConversationWork } from "./stop-work.js";

const live = process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL;

async function account(p: PrismaClient, id: string, bots: string[]) {
  await p.user.create({ data: { id, name: "Synthetic owner", email: `${id}@test.invalid` } });
  await p.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
  await p.space.create({ data: { id, name: id, organizationId: id } });
  for (const bot of bots) {
    await p.bot.create({
      data: { id: `${id}-${bot}`, spaceId: id, userId: id, name: bot, color: "purple" },
    });
    await p.thread.create({
      data: { id: `${id}-${bot}`, spaceId: id, userId: id, botId: `${id}-${bot}` },
    });
  }
}

/** A role's conversation with these members. */
async function room(p: PrismaClient, id: string, members: string[]) {
  await p.chatGroup.create({
    data: {
      id: `${id}-room`,
      spaceId: id,
      userId: id,
      name: "Role",
      members: { create: members.map((bot) => ({ botId: `${id}-${bot}` })) },
      thread: { create: { id: `${id}-room`, spaceId: id, userId: id } },
    },
  });
}

async function cleanup(p: PrismaClient, id: string) {
  await p.chatGroup.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
  await p.thread.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
  await p.bot.deleteMany({ where: { spaceId: id } }).catch(() => undefined);
  await p.space.deleteMany({ where: { id } }).catch(() => undefined);
  await p.organization.deleteMany({ where: { id } }).catch(() => undefined);
  await p.user.deleteMany({ where: { id } }).catch(() => undefined);
}

function message(
  p: PrismaClient,
  threadId: string,
  role: "user" | "bot",
  text: string,
  botId?: string,
  runId?: string,
) {
  return p.$transaction((tx) =>
    createThreadMessageInTransaction(tx, {
      threadId,
      role,
      blocks: [{ kind: "text", text }],
      ...(botId ? { botId } : {}),
      ...(runId ? { runId } : {}),
    }),
  );
}

async function run(
  p: PrismaClient,
  id: string,
  bot: string,
  status: string,
  sourceMessageId: string,
  thread = bot,
) {
  return p.run.create({
    data: {
      spaceId: id,
      botId: `${id}-${bot}`,
      threadId: `${id}-${thread}`,
      userId: id,
      status,
      trigger: "bot_message",
      sourceMessageId,
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
  });
}

type Deps = Parameters<typeof returnChildJobs>[0];
const events = () =>
  ({
    events: { notify: vi.fn(async () => undefined), wakeSessions: vi.fn(async () => undefined) },
    jobs: { enqueue: vi.fn(async () => undefined) },
  }) as unknown as Omit<Deps, "prisma">;

/** The sender's running turn gives the job; a key names the request it carries. */
async function give(
  p: PrismaClient,
  id: string,
  from: string,
  to: string,
  text: string,
  key: string = randomUUID(),
  thread = to,
) {
  const at = thread === to ? from : thread;
  const source = await message(p, `${id}-${at}`, "user", `ask ${key}`);
  const sender = await run(p, id, from, "running", source.id, at);
  const given = await giveJob({ ...events(), prisma: p }, sender, {
    child: { threadId: `${id}-${thread}`, botId: `${id}-${to}`, name: to },
    senderName: from,
    message: text,
    deliveryKey: key,
  });
  // The sender's turn ends, and the child's lane takes the input.
  await p.run.update({
    where: { id: sender.id },
    data: { status: "completed", completedAt: new Date() },
  });
  await p.sessionInput.updateMany({
    where: { session: { threadId: `${id}-${thread}` } },
    data: { deliveredAt: new Date() },
  });
  if ("error" in given) return given;
  const request = await p.message.findFirstOrThrow({
    where: { clientNonce: `job-request:${key}:${id}-${to}` },
  });
  return { ...given, jobId: given.jobId!, request };
}

it.skipIf(live)(
  "returns a job's end and last reply once, steers more work into it, and refuses a hand-back",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const id = `child-job-${randomUUID()}`;
    try {
      await account(p, id, ["kruit", "lead"]);
      const first = await give(p, id, "kruit", "lead", "Find ten backend engineers.");
      if ("error" in first) throw new Error(first.error);
      // Audit 11-29 row 5: more work for an open job is the same job, not a second request.
      const more = await give(p, id, "kruit", "lead", "Only Berlin.");
      expect(more).toMatchObject({ jobId: first.jobId, steered: true });
      // The same request given again (a retry, or a later turn) is not delivered twice.
      expect(await give(p, id, "kruit", "lead", "Only Berlin.", "same")).toMatchObject({
        jobId: first.jobId,
      });
      expect(await give(p, id, "kruit", "lead", "Only Berlin.", "same")).toMatchObject({
        jobId: first.jobId,
        alreadyGiven: true,
      });
      expect(await p.message.count({ where: { clientNonce: `job-request:same:${id}-lead` } })).toBe(
        1,
      );
      // Audit 11-29 row 4: a job never goes back to the agent that gave it.
      expect(await give(p, id, "lead", "kruit", "Here you go")).toMatchObject({
        error: expect.stringContaining(first.jobId),
      });

      // A child waiting on the recruiter's card is not finished: nothing returns.
      const waiting = await run(p, id, "lead", "waiting_input", first.request.id);
      const deps: Deps = { ...events(), prisma: p };
      await returnChildJobs(deps, `${id}-lead`);
      expect(await p.childJob.findUnique({ where: { id: first.jobId } })).toMatchObject({
        endedAt: null,
      });

      await message(p, `${id}-lead`, "bot", "Ten people are saved for the role.", `${id}-lead`, waiting.id);
      await p.run.update({
        where: { id: waiting.id },
        data: { status: "completed", completedAt: new Date() },
      });
      // The same child answered an unrelated request before the return worker ran.
      const other = await message(p, `${id}-lead`, "user", "A different request.");
      const later = await run(p, id, "lead", "completed", other.id);
      await message(p, `${id}-lead`, "bot", "Unrelated private reply.", `${id}-lead`, later.id);
      await Promise.all([returnChildJob(deps, waiting.id), returnChildJob(deps, waiting.id)]);
      await returnChildJob(deps, waiting.id);

      const returned = await p.message.findMany({
        where: { threadId: `${id}-kruit`, clientNonce: `child-job:${first.jobId}` },
      });
      expect(returned).toHaveLength(1);
      expect(JSON.stringify(returned[0]?.blocks)).toContain(
        `Job ${first.jobId} (lead) ended: completed.`,
      );
      expect(JSON.stringify(returned[0]?.blocks)).not.toContain("has not seen");
      expect(JSON.stringify(returned[0]?.blocks)).not.toContain("Verified result");
      expect(JSON.stringify(returned[0]?.blocks)).not.toContain("Unrelated private reply");
      expect(await p.childJob.findUnique({ where: { id: first.jobId } })).toMatchObject({
        status: "completed",
        output: "Ten people are saved for the role.",
      });
    } finally {
      await cleanup(p, id);
      await db.prisma.$disconnect();
    }
  },
);

it.skipIf(live)("links a job steered into an already running child turn by its input receipt", async () => {
  const db = createDb(process.env.DATABASE_URL!);
  const p = db.prisma;
  const id = `child-job-${randomUUID()}`;
  try {
    await account(p, id, ["kruit", "lead"]);
    const earlier = await message(p, `${id}-lead`, "user", "Review my list.");
    const running = await run(p, id, "lead", "running", earlier.id);
    const given = await give(p, id, "kruit", "lead", "How many?");
    if ("error" in given) throw new Error(given.error);
    await p.sessionInput.updateMany({ where: { messageId: given.request.id }, data: { operationId: running.id } });
    await message(p, `${id}-lead`, "bot", "Ten.", `${id}-lead`, running.id);
    await p.run.update({ where: { id: running.id }, data: { status: "completed", completedAt: new Date() } });
    await returnChildJob({ ...events(), prisma: p }, running.id);
    expect(await p.childJob.findUnique({ where: { id: given.jobId } })).toMatchObject({
      status: "completed", output: "Ten.",
    });
  } finally {
    await cleanup(p, id);
    await db.prisma.$disconnect();
  }
});

it.skipIf(live)(
  "limits depth by the job tree, and stop ends only the jobs this conversation gave",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const id = `child-job-${randomUUID()}`;
    const chain = ["kruit", "lead", "sourcer", "outreach", "scheduler"];
    try {
      await account(p, id, chain);
      const jobs = [];
      for (let depth = 1; depth <= MAX_JOB_DEPTH; depth++)
        jobs.push(await give(p, id, chain[depth - 1]!, chain[depth]!, `stage ${depth}`));
      expect(jobs.every((job) => !("error" in job))).toBe(true);
      expect(
        await give(p, id, chain[MAX_JOB_DEPTH]!, chain[MAX_JOB_DEPTH + 1]!, "more"),
      ).toMatchObject({ error: expect.stringContaining("depth limit") });

      const first = jobs[0] as { jobId: string; request: { id: string } };
      const jobTurn = await run(p, id, "lead", "queued", first.request.id);
      // The recruiter's own work in the lead's conversation is not a job of Kruit's.
      const own = await message(p, `${id}-lead`, "user", "Also check Munich.");
      const ownTurn = await run(p, id, "sourcer", "queued", own.id, "lead");
      const kruitTurn = await run(p, id, "kruit", "running", own.id);

      const stopped = await stopConversationWork(
        { prisma: p, events: events().events },
        { id: kruitTurn.id, spaceId: id, userId: id, threadId: `${id}-kruit` },
      );
      expect(stopped.stoppedJobs).toHaveLength(MAX_JOB_DEPTH);
      // The job's turn is stopped (its session carries the stop out); the recruiter's own is not.
      expect(stopped.stoppedTurns).toBe(1);
      expect(
        await p.sessionInput.count({
          where: { kind: "stop", session: { threadId: `${id}-lead`, botId: `${id}-lead` } },
        }),
      ).toBe(1);
      expect(await p.run.findUnique({ where: { id: ownTurn.id } })).toMatchObject({
        status: "queued",
      });
      expect(await p.childJob.count({ where: { spaceId: id, status: "stopped" } })).toBe(
        MAX_JOB_DEPTH,
      );
    } finally {
      await cleanup(p, id);
      await db.prisma.$disconnect();
    }
  },
);

it.skipIf(live)(
  "gives a teammate in the same conversation the same kind of job, and returns its last reply",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const id = `child-job-${randomUUID()}`;
    try {
      await account(p, id, ["lead", "sourcer"]);
      await room(p, id, ["lead", "sourcer"]);
      const given = await give(p, id, "lead", "sourcer", "Find ten.", "k", "room");
      if ("error" in given) throw new Error(given.error);
      expect(given.request).toMatchObject({ role: "bot", botId: `${id}-lead` });
      expect(await give(p, id, "lead", "outsider", "x", "k2", "room")).toMatchObject({
        error: expect.stringContaining("no longer available"),
      });
      const turn = await run(p, id, "sourcer", "completed", given.request.id, "room");
      await message(p, `${id}-room`, "bot", "Ten saved.", `${id}-sourcer`, turn.id);
      await returnChildJob({ ...events(), prisma: p }, turn.id);
      const back = await p.message.findFirstOrThrow({
        where: { threadId: `${id}-room`, clientNonce: `child-job:${given.jobId}` },
      });
      expect(back.blocks).toMatchObject([
        { kind: "handoff", toBotId: `${id}-lead`, report: "completed" },
      ]);
      expect(JSON.stringify(back.blocks)).toContain("Ten saved.");
    } finally {
      await cleanup(p, id);
      await db.prisma.$disconnect();
    }
  },
);
