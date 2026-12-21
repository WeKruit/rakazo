import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { LongSearchChoice, ReplyLanguage, WorkEstimate } from "@rakazo/core";
import { LONG_SEARCH_ASK_AFTER_MS } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { recruiterScreenLanguage } from "../../recruiter-language.js";
import { currentOpenEstimate, WORK_ESTIMATE_KIND } from "../../work-estimate.js";

/**
 * A people search still running after a minute offers the recruiter an email when it finishes
 * (the product's own account email, like the waiting-card nudge), for this search or from now on.
 * The choice for one search is one effect row keyed by its first wave's countdown row, shared by
 * every wave that continues the same ask; the standing choice is
 * the recruiter's notification preference. Nothing here talks to the agent or the search.
 */
export const LONG_SEARCH_NOTICE_KIND = "long_search_notice";
const key = (estimateId: string) => `${LONG_SEARCH_NOTICE_KIND}:${estimateId}`;
/** A finished search is emailed about only this long after it ended. */
const EMAIL_WINDOW_MS = 6 * 60 * 60_000;
/** The role's report normally follows the search's end within seconds; email anyway after this. */
const REPORT_GRACE_MS = 5 * 60_000;

type Owner = { spaceId: string; userId: string };

async function standingChoice(prisma: PrismaClient, owner: Owner): Promise<LongSearchChoice> {
  const row = await prisma.notificationPreference.findUnique({
    where: { spaceId_userId: { spaceId: owner.spaceId, userId: owner.userId } },
    select: { longSearch: true },
  });
  return row?.longSearch === "email" || row?.longSearch === "wait" ? row.longSearch : "ask";
}

function choiceOf(row: { status: string } | null): LongSearchChoice | null {
  if (!row) return null;
  return row.status === "cancelled" ? "wait" : "email";
}

/** The conversation's current work, with the recruiter's choice for a search. */
export async function workEstimateForRecruiter(
  prisma: PrismaClient,
  owner: Owner,
  threadId: string,
  now = Date.now(),
): Promise<WorkEstimate | null> {
  const open = await currentOpenEstimate(prisma, { spaceId: owner.spaceId, threadId }, now);
  if (!open) return null;
  const { id: _id, firstId, reported: _reported, ...estimate } = open;
  if (estimate.kind !== "search") return estimate;
  const chosen = await prisma.externalEffect.findUnique({
    where: { idempotencyKey: key(firstId) },
    select: { status: true },
  });
  return { ...estimate, longSearch: choiceOf(chosen) ?? (await standingChoice(prisma, owner)) };
}

/** Records the recruiter's choice for the search running in this conversation. */
export async function chooseLongSearch(
  prisma: PrismaClient,
  owner: Owner,
  threadId: string,
  input: { choice: "email" | "wait"; remember: boolean },
  now = Date.now(),
): Promise<WorkEstimate | null> {
  if (input.remember)
    await prisma.notificationPreference.upsert({
      where: { spaceId_userId: { spaceId: owner.spaceId, userId: owner.userId } },
      create: { spaceId: owner.spaceId, userId: owner.userId, longSearch: input.choice },
      update: { longSearch: input.choice },
    });
  const open = await currentOpenEstimate(prisma, { spaceId: owner.spaceId, threadId }, now);
  if (open?.kind === "search") {
    const estimate = await prisma.externalEffect.findUnique({
      where: { id: open.id },
      select: { runId: true },
    });
    if (estimate) {
      const status = input.choice === "email" ? "intended" : "cancelled";
      const request = { estimateId: open.firstId, choice: input.choice };
      await prisma.externalEffect.createMany({
        data: [
          {
            spaceId: owner.spaceId,
            runId: estimate.runId,
            kind: LONG_SEARCH_NOTICE_KIND,
            idempotencyKey: key(open.firstId),
            status,
            request,
          },
        ],
        skipDuplicates: true,
      });
      // The latest choice stands until the email is claimed; a claimed one is never reopened.
      await prisma.externalEffect.updateMany({
        where: { idempotencyKey: key(open.firstId), status: { in: ["intended", "cancelled"] } },
        data: { status, request },
      });
    }
  }
  return workEstimateForRecruiter(prisma, owner, threadId, now);
}

/**
 * Emails the recruiter once for each finished search they asked to hear about: chosen for that
 * search, or by their standing choice for a search that ran past a minute. Sent after the role
 * reported the search in its conversation, so the link opens the result.
 */
export async function reconcileLongSearchEmails(deps: {
  prisma: PrismaClient;
  email?: TransactionalEmailProvider;
  webOrigin?: string;
  now: Date;
  batchSize: number;
}) {
  if (!deps.email) return;
  // Waves of one search share its first wave's id and start; only its last wave is emailed about.
  // Limit only ready notices. Newer searches that need no email must not crowd out older ones.
  const ended = await deps.prisma.$queryRaw<{
    id: string;
    firstId: string;
    spaceId: string;
    runId: string;
    threadId: string;
    userId: string;
    noticeId: string | null;
    request: { roleId?: unknown; saved?: unknown };
  }[]>`
    SELECT e.id, f."firstId", e."spaceId", e."runId", e.request, r."threadId", r."userId",
      n.id AS "noticeId"
    FROM external_effects e
    CROSS JOIN LATERAL (SELECT COALESCE(e.request->>'firstId', e.id) AS "firstId") f
    JOIN runs r ON r.id = e."runId"
    LEFT JOIN external_effects n ON n."idempotencyKey" = ${key("")} || f."firstId"
    LEFT JOIN notification_preferences p ON p."spaceId" = e."spaceId" AND p."userId" = r."userId"
    WHERE e.kind = ${WORK_ESTIMATE_KIND} AND e.status = 'done'
      AND starts_with(e."idempotencyKey", ${`${WORK_ESTIMATE_KIND}:agent_run_`})
      AND e.request->>'kind' = 'search'
      AND e."updatedAt" >= ${new Date(deps.now.getTime() - EMAIL_WINDOW_MS)}
      AND (n.status = 'intended' OR (n.id IS NULL AND p."longSearch" = 'email'
        AND e."updatedAt" - COALESCE((e.request->>'since')::timestamptz AT TIME ZONE 'UTC', e."createdAt")
          >= ${LONG_SEARCH_ASK_AFTER_MS} * interval '1 millisecond'))
      AND (e."updatedAt" <= ${new Date(deps.now.getTime() - REPORT_GRACE_MS)} OR EXISTS (
        SELECT 1 FROM messages m WHERE m."threadId" = r."threadId"
          AND m.role = 'bot' AND m."createdAt" > e."updatedAt"
      ))
    ORDER BY e."updatedAt", e.id
    LIMIT ${deps.batchSize}
  `;
  for (const row of ended) {
    try {
      const { request, noticeId } = row;
      const owner = { spaceId: row.spaceId, userId: row.userId };
      const roleId = typeof request.roleId === "string" ? request.roleId : undefined;
      const added =
        roleId && typeof request.saved === "number"
          ? Math.max(
              0,
              (await deps.prisma.recruitingCandidate.count({ where: { roleId } })) - request.saved,
            )
          : null;
      // Claim the email once, after the reads that can fail: the row moves to completed before sending.
      const claimedAt = deps.now.toISOString();
      const claimedId = noticeId
        ? (
            await deps.prisma.externalEffect.updateMany({
              where: { id: noticeId, status: "intended" },
              data: { status: "completed", result: { claimedAt } },
            })
          ).count === 1
          ? noticeId
          : null
        : await deps.prisma.externalEffect
            .create({
              data: {
                spaceId: row.spaceId,
                runId: row.runId,
                kind: LONG_SEARCH_NOTICE_KIND,
                idempotencyKey: key(row.firstId),
                status: "completed",
                request: { estimateId: row.firstId, choice: "email", standing: true },
                result: { claimedAt },
              },
              select: { id: true },
            })
            .then(
              (created) => created.id,
              () => null,
            );
      if (!claimedId) continue;
      // The row keeps what happened to the email, so a missing one can be told from a sent one.
      const outcome = await emailSearchDone(deps, owner, row.threadId, added).catch(
        (error: unknown) => {
          getLogger().error("long search email", error);
          return { failed: error instanceof Error ? error.message : String(error) };
        },
      );
      await deps.prisma.externalEffect.update({
        where: { id: claimedId },
        data: {
          status: "sent" in outcome ? "completed" : "failed",
          result: { claimedAt, ...outcome },
        },
      });
    } catch (error) {
      getLogger().error("long search email", error);
    }
  }
}

const DONE_EMAIL: Record<
  ReplyLanguage,
  {
    subject: (role: string | undefined) => string;
    text: (role: string | undefined, added: number | null) => string;
    open: (link: string) => string;
  }
> = {
  en: {
    subject: (role) => (role ? `${role}: the search finished` : "Your search finished"),
    text: (role, added) =>
      [
        role ? `Kruit finished the search for ${role}.` : "Kruit finished your search.",
        added === null
          ? ""
          : added === 1
            ? "1 new person is in Results."
            : `${added} new people are in Results.`,
      ]
        .filter(Boolean)
        .join(" "),
    open: (link) => `Open it: ${link}`,
  },
  zh: {
    subject: (role) => (role ? `${role}：人选找好了` : "人选找好了"),
    text: (role, added) =>
      [
        role ? `Kruit 已为「${role}」找完人选。` : "Kruit 已找完人选。",
        added === null ? "" : `结果里新增 ${added} 人。`,
      ]
        .filter(Boolean)
        .join(""),
    open: (link) => `打开查看：${link}`,
  },
};

async function emailSearchDone(
  deps: { prisma: PrismaClient; email?: TransactionalEmailProvider; webOrigin?: string },
  owner: Owner,
  threadId: string,
  added: number | null,
): Promise<{ sent: string } | { failed: string }> {
  const [user, thread] = await Promise.all([
    deps.prisma.user.findUnique({
      where: { id: owner.userId },
      select: { email: true, emailVerified: true },
    }),
    deps.prisma.thread.findUnique({
      where: { id: threadId },
      select: {
        group: { select: { id: true } },
        activeRecruitingRole: { select: { title: true } },
      },
    }),
  ]);
  if (!deps.email) return { failed: "no account email provider" };
  if (!user?.emailVerified || !user.email) return { failed: "the recruiter has no verified email" };
  const language =
    (await recruiterScreenLanguage(deps.prisma, owner).catch(() => undefined)) ?? "en";
  const copy = DONE_EMAIL[language];
  const title = thread?.activeRecruitingRole?.title?.trim() || undefined;
  const link =
    deps.webOrigin && thread?.group
      ? new URL(`/app/g/${thread.group.id}`, deps.webOrigin).href
      : "";
  await deps.email.send({
    to: user.email,
    subject: copy.subject(title),
    text: [copy.text(title, added), link ? copy.open(link) : ""].filter(Boolean).join("\n\n"),
  });
  return { sent: new Date().toISOString() };
}
