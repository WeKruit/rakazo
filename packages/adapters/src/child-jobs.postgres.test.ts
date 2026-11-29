import { randomUUID } from "node:crypto";
import { createDb, createThreadMessageInTransaction, type PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import {
  MAX_JOB_DEPTH,
  prepareChildJob,
  recordChildJob,
  returnChildJob,
  returnChildJobs,
} from "./child-jobs.js";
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

async function cleanup(p: PrismaClient, id: string) {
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
) {
  return p.$transaction((tx) =>
    createThreadMessageInTransaction(tx, {
      threadId,
      role,
      blocks: [{ kind: "text", text }],
      ...(botId ? { botId } : {}),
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
  const task = await p.task.create({
    data: {
      spaceId: id,
      botId: `${id}-${bot}`,
      threadId: `${id}-${thread}`,
      userId: id,
      prompt: "job",
      status: "running",
    },
  });
  return p.run.create({
    data: {
      spaceId: id,
      botId: `${id}-${bot}`,
      threadId: `${id}-${thread}`,
      taskId: task.id,
      userId: id,
      status,
      trigger: "bot_message",
      sourceMessageId,
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
  });
}

async function give(p: PrismaClient, id: string, from: string, to: string, text: string) {
  const parent = { threadId: `${id}-${from}`, botId: `${id}-${from}` };
  const child = { threadId: `${id}-${to}`, botId: `${id}-${to}` };
  const prepared = await prepareChildJob(p, { parent, child, childName: to });
  if ("error" in prepared) return prepared;
  const request = await message(p, child.threadId, "user", text);
  const jobId = await recordChildJob(p, prepared, {
    spaceId: id,
    userId: id,
    parent,
    child,
    message: request,
  });
  return { jobId, request, steered: "steer" in prepared };
}

type Deps = Parameters<typeof returnChildJobs>[0];
const events = () =>
  ({
    events: { notify: vi.fn(async () => undefined), wakeSessions: vi.fn(async () => undefined) },
    jobs: { enqueue: vi.fn(async () => undefined) },
  }) as unknown as Omit<Deps, "prisma">;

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

      await message(p, `${id}-lead`, "bot", "Ten people are saved for the role.", `${id}-lead`);
      await p.run.update({
        where: { id: waiting.id },
        data: { status: "completed", completedAt: new Date() },
      });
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
      expect(await p.run.findUnique({ where: { id: jobTurn.id } })).toMatchObject({
        status: "cancelled",
      });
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
