import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { ReplyLanguage } from "@rakazo/core";
import { pendingInputAttention } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { appendEventInTransaction } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { recruiterScreenLanguage } from "./recruiter-language.js";

const QUESTION_NUDGE_AFTER_MS = 10 * 60_000;

type WaitingCard = {
  threadId: string;
  attention: "approval" | "question";
};

/**
 * Surface each card still waiting on the recruiter once, in a role conversation or the main
 * chat, whether it asks a question or a confirmation; never answer it or start another model
 * run. With account email configured, the recruiter also gets one email per card, named after
 * the role and in their screen's language, so work does not sit waiting while they are away.
 */
export async function reconcileRecruitingQuestions(deps: {
  prisma: PrismaClient;
  events?: ThreadEvents;
  email?: TransactionalEmailProvider;
  webOrigin?: string;
  now: Date;
  batchSize: number;
  cursor?: { at: Date; id: string };
}) {
  const runs = await deps.prisma.run.findMany({
    where: {
      status: "waiting_input",
      updatedAt: { lte: new Date(deps.now.getTime() - QUESTION_NUDGE_AFTER_MS) },
      ...(deps.cursor
        ? {
            OR: [
              { updatedAt: { gt: deps.cursor.at } },
              { updatedAt: deps.cursor.at, id: { gt: deps.cursor.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: deps.batchSize,
    select: { id: true, threadId: true, spaceId: true, botId: true, updatedAt: true },
  });
  for (const run of runs) {
    const nudged = await deps.prisma.$transaction(async (tx) => {
      // Same lock as answering a card: an answer wins before the nudge or follows it. A thread
      // busy with other work is skipped until the next pass rather than held in this transaction.
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM threads WHERE id = ${run.threadId} FOR NO KEY UPDATE SKIP LOCKED`;
      if (!locked.length) return [];
      const waiting = await tx.run.findFirst({
        where: { id: run.id, status: "waiting_input", updatedAt: run.updatedAt },
        select: { id: true },
      });
      if (!waiting) return [];
      const cards = await tx.message.findMany({
        where: {
          runId: run.id,
          threadId: run.threadId,
          role: "bot",
          blocks: { array_contains: [{ kind: "ask", status: "pending" }] },
        },
        orderBy: { seq: "asc" },
        select: { id: true, blocks: true },
      });
      const thread = await tx.thread.findUnique({
        where: { id: run.threadId },
        select: { activeRecruitingRoleId: true },
      });
      const fresh: { seq: number; card: WaitingCard }[] = [];
      for (const card of cards) {
        const attention = pendingInputAttention(card.blocks);
        if (!attention) continue;
        const previous = await tx.event.findFirst({
          where: {
            runId: run.id,
            type: "thread.meta",
            payload: { path: ["questionNudgeCardId"], equals: card.id },
          },
          select: { id: true },
        });
        if (previous) continue;
        if (!fresh.length)
          await tx.thread.update({ where: { id: run.threadId }, data: { unread: true } });
        const appended = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          runId: run.id,
          type: "thread.meta",
          payload: {
            questionNudgeCardId: card.id,
            attention,
            roleId: thread?.activeRecruitingRoleId ?? null,
            unread: true,
          },
        });
        fresh.push({ seq: appended.seq, card: { threadId: run.threadId, attention } });
      }
      return fresh;
    });
    const last = nudged.at(-1);
    if (!last) continue;
    await deps.events?.notify(run.threadId, last.seq);
    if (deps.email) for (const { card } of nudged) await emailWaitingCard(deps, run.spaceId, card);
  }
  const last = runs.at(-1);
  return runs.length === deps.batchSize && last ? { at: last.updatedAt, id: last.id } : undefined;
}

const WAITING_EMAIL: Record<
  ReplyLanguage,
  {
    subject: (role: string | undefined) => string;
    text: Record<WaitingCard["attention"], string>;
    open: (link: string) => string;
  }
> = {
  en: {
    subject: (role) => (role ? `${role}: your answer is needed` : "Your answer is needed"),
    text: {
      question: "Kruit has a question before it can continue.",
      approval: "Kruit is waiting for your confirmation. Nothing is sent until you confirm.",
    },
    open: (link) => `Open it: ${link}`,
  },
  zh: {
    subject: (role) => (role ? `${role}：需要你的回复` : "需要你的回复"),
    text: {
      question: "Kruit 有一个问题，等你回答后继续。",
      approval: "Kruit 在等你确认。你确认之前不会发出任何内容。",
    },
    open: (link) => `打开查看：${link}`,
  },
};

/** One short email to the conversation owner; the card itself stays the only place to answer. */
async function emailWaitingCard(
  deps: { prisma: PrismaClient; email?: TransactionalEmailProvider; webOrigin?: string },
  spaceId: string,
  card: WaitingCard,
) {
  try {
    const thread = await deps.prisma.thread.findUnique({
      where: { id: card.threadId },
      select: {
        userId: true,
        group: { select: { id: true } },
        activeRecruitingRole: { select: { title: true } },
      },
    });
    if (!thread || !deps.email) return;
    const user = await deps.prisma.user.findUnique({
      where: { id: thread.userId },
      select: { email: true, emailVerified: true },
    });
    if (!user?.emailVerified || !user.email) return;
    const language =
      (await recruiterScreenLanguage(deps.prisma, { spaceId, userId: thread.userId }).catch(
        () => undefined,
      )) ?? "en";
    const copy = WAITING_EMAIL[language];
    const title = thread.activeRecruitingRole?.title?.trim() || undefined;
    const link =
      deps.webOrigin && thread.group
        ? new URL(`/app/g/${thread.group.id}`, deps.webOrigin).href
        : "";
    await deps.email.send({
      to: user.email,
      subject: copy.subject(title),
      text: [copy.text[card.attention], link ? copy.open(link) : ""].filter(Boolean).join("\n\n"),
    });
  } catch (error) {
    getLogger().error("waiting card email", error);
  }
}
