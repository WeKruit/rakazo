import type { Actor } from "@rakazo/contracts";
import { Prisma, type PrismaClient } from "@rakazo/db";
import { readRoleDecisionPeople } from "../roles/recruiting-role-decisions.js";
import { setCandidateShortlistInTransaction } from "../roles/recruiting.js";

/**
 * People the agent put into a role's email are on that role's shortlist: the Shortlist tab and the
 * funnel read the same shared shortlist write a recruiter's page action uses. Each person is its
 * own transaction, so one refusal never undoes the others; the outcome comes back as facts.
 */
export async function shortlistRolePeopleForEmail(
  prisma: PrismaClient,
  actor: Actor,
  input: { runId: string; roleId: string; candidateKeys: readonly string[] },
) {
  const run = await prisma.run.findFirst({
    where: { id: input.runId, spaceId: actor.spaceId, userId: actor.userId },
    select: { botId: true },
  });
  const thread = await prisma.thread.findFirst({
    where: { spaceId: actor.spaceId, userId: actor.userId, activeRecruitingRoleId: input.roleId },
    select: { id: true },
  });
  const keys = [...new Set(input.candidateKeys)];
  if (!run || !thread) return { shortlisted: [] as string[], notShortlisted: keys, reason: "role chat not found" };
  const shortlisted: string[] = [];
  const notShortlisted: { candidateKey: string; error: string }[] = [];
  for (const candidateKey of keys) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = ${thread.id} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
        );
        const [person] = await readRoleDecisionPeople(tx, actor, input.roleId, [candidateKey]);
        if (!person) throw new Error("not a person of this role");
        if (person.shortlisted) return;
        await setCandidateShortlistInTransaction(
          tx,
          actor,
          { threadId: thread.id, roleId: input.roleId, candidateKey, expectedRevision: person.revision, shortlisted: true },
          { runId: input.runId, botId: run.botId, effectId: `email-shortlist:${input.runId}` },
        );
      });
      shortlisted.push(candidateKey);
    } catch (error) {
      notShortlisted.push({ candidateKey, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { shortlisted, notShortlisted };
}
