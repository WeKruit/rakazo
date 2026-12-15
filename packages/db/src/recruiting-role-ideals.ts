import { randomUUID } from "node:crypto";
import type { Actor, RecruitingRoleIdeals, RecruitingSourceRef } from "@rakazo/contracts";
import { EditRecruitingRoleIdealsInput, RecruitingRoleIdealsSchema } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { createThreadMessageInTransaction } from "./messages.js";
import {
  getRecruitingWorkspace,
  mergeRecruitingRoleUpdate,
  recruitingRoleSnapshot,
  requireRecruitingRoleForEdit,
  requireRecruitingThreadForEdit,
  reviseRecruitingRoleInTransaction,
} from "./recruiting.js";
import { staleRoleRevision } from "./recruiting-errors.js";
import { IsolationError } from "./scope.js";

/** The lines an edit of a role's ideals adds, changes and removes; facts only. */
export function describeIdealsChange(before: RecruitingRoleIdeals, after: RecruitingRoleIdeals) {
  const person = (p: RecruitingRoleIdeals["people"][number]) =>
    [p.name ? `${p.name} (${p.linkedinUrl})` : p.linkedinUrl, ...p.reasons].join(" — ");
  const was = new Map(before.people.map((p) => [p.linkedinUrl, person(p)]));
  const now = new Set(after.people.map((p) => p.linkedinUrl));
  const names = (kind: string, old: readonly string[], next: readonly string[]) => [
    ...next.filter((name) => !old.includes(name)).map((name) => `Add ideal ${kind}: ${name}`),
    ...old.filter((name) => !next.includes(name)).map((name) => `Remove ideal ${kind}: ${name}`),
  ];
  return [
    ...after.people.flatMap((p) => {
      const previous = was.get(p.linkedinUrl);
      if (previous === person(p)) return [];
      return [
        previous === undefined
          ? `Add ideal person: ${person(p)}`
          : `Change ideal person: ${previous} → ${person(p)}`,
      ];
    }),
    ...before.people
      .filter((p) => !now.has(p.linkedinUrl))
      .map((p) => `Remove ideal person: ${person(p)}`),
    ...names("company", before.companies, after.companies),
    ...names("industry", before.industries, after.industries),
  ];
}

/**
 * The recruiter's edit of a role's ideal people, companies and industries on the page. Like a
 * requirement edit it is recorded as the recruiter's message in the role conversation, and it is
 * saved through the same merge and revision as the role agent's `recruiting_role` update, so the
 * page and the agent write one record.
 */
export async function editRecruitingRoleIdeals(prisma: PrismaClient, actor: Actor, raw: unknown) {
  const input = EditRecruitingRoleIdealsInput.parse(raw);
  const loaded = await getRecruitingWorkspace(prisma, actor, { threadId: input.threadId });
  if (loaded?.role.id !== input.roleId) throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = ${input.threadId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
    );
    const thread = await requireRecruitingThreadForEdit(tx, actor, input.threadId);
    if (thread.activeRecruitingRoleId !== input.roleId) throw new IsolationError();
    const role = await requireRecruitingRoleForEdit(tx, actor, input.roleId, true, thread);
    if (role.revision !== input.expectedRevision)
      throw staleRoleRevision(role.revision, input.expectedRevision);
    const current = await recruitingRoleSnapshot(tx, role);
    const before = RecruitingRoleIdealsSchema.parse(current.revision.ideals ?? {});
    const lines = describeIdealsChange(before, input.ideals);
    if (!lines.length) return current;
    const text = [
      `Update the ideal people, companies and industries for ${role.title} (requirements version ${role.revision} → ${role.revision + 1}); they are preferences, not requirements:`,
      ...lines,
    ].join("\n");
    const message = await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text }],
    });
    const source: RecruitingSourceRef = {
      id: randomUUID(),
      kind: "recruiter_verified",
      anchor: { kind: "message", messageId: message.id, locator: "blocks[0].text" },
      readState: "read",
      readAt: new Date().toISOString(),
      quote: text,
    };
    const merged = mergeRecruitingRoleUpdate(current, {
      operation: "update",
      roleId: role.id,
      expectedRevision: role.revision,
      intent: { basis: "direct", quote: text },
      sourceRefs: [source],
      ideals: input.ideals,
    });
    return reviseRecruitingRoleInTransaction(tx, actor, merged, role, thread);
  });
}
