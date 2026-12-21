import { randomUUID } from "node:crypto";
import type {
  Actor,
  RecruitingRoleIdeals,
  RecruitingRoleToolInput,
  RecruitingSourceRef,
} from "@rakazo/contracts";
import {
  EditRecruitingRequirementsInput,
  EditRecruitingRoleFactsInput,
  EditRecruitingRoleIdealsInput,
  RecruitingRoleIdealsSchema,
  recruitingCriterionText,
} from "@rakazo/contracts";
import { RecruitingPlaybookValidationError, recruitingLinkedinPersonKey } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { createThreadMessageInTransaction } from "@rakazo/db";
import {
  getRecruitingWorkspace,
  mergeRecruitingRoleUpdate,
  REQUIREMENT_CHANGE_PEOPLE_FACT,
  recruitingRoleSnapshot,
  requireRecruitingRoleForEdit,
  requireRecruitingThreadForEdit,
  reviseRecruitingRoleInTransaction,
} from "./recruiting.js";
import { staleRoleRevision } from "./recruiting-errors.js";
import { listRecruitingSavedProfiles, withCompanyFacts } from "../candidates/recruiting-saved-profiles.js";
import { IsolationError } from "@rakazo/db";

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
    ...names("background", before.backgrounds, after.backgrounds),
  ];
}

type RoleUpdate = Extract<RecruitingRoleToolInput, { operation: "update" }>;
type PageEditTarget = {
  threadId: string;
  roleId: string;
  expectedRevision: number;
  replacesWhole?: boolean;
};
/** Who made an edit: the recruiter on the page, or the product applying a standing requirement. */
type PageEditAuthor = "recruiter" | "product";

/**
 * A recruiter's edit of a role on its page. It is recorded as the recruiter's message in the role
 * conversation (a product edit as a system line, so nobody reads it as the recruiter's words) and saved through the same merge and revision as the role agent's
 * `recruiting_role` update, so the page and the agent write one record. `change` returns the
 * message's lines (none: nothing to save) and the update fields that the message is the source of.
 */
async function saveRolePageEdit(
  prisma: PrismaClient,
  actor: Actor,
  target: PageEditTarget,
  author: PageEditAuthor,
  change: (
    current: Awaited<ReturnType<typeof recruitingRoleSnapshot>>,
    source: RecruitingSourceRef,
  ) => {
    heading: string;
    lines: string[];
    update: Pick<RoleUpdate, "criteria" | "ideals" | "brief">;
  },
) {
  const loaded = await getRecruitingWorkspace(prisma, actor, { threadId: target.threadId });
  if (loaded?.role.id !== target.roleId) throw new IsolationError();
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "threads" WHERE "id" = ${target.threadId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} FOR NO KEY UPDATE`,
    );
    const thread = await requireRecruitingThreadForEdit(tx, actor, target.threadId);
    if (thread.activeRecruitingRoleId !== target.roleId) throw new IsolationError();
    const role = await requireRecruitingRoleForEdit(tx, actor, target.roleId, true, thread);
    // Item edits (requirements, details) apply to the role as it is now: the recruiter's click is
    // never bounced because the agent saved meanwhile. A whole-list replace (ideals) still names
    // the version it replaces, so it never drops what the page did not show.
    if (target.replacesWhole && role.revision !== target.expectedRevision)
      throw staleRoleRevision(role.revision, target.expectedRevision);
    const current = await recruitingRoleSnapshot(tx, role);
    // An opening default may have raced another open or a recruiter lifting it.
    if (author === "product" && role.revision !== target.expectedRevision) return current;
    // The source is cited by what the edit adds; its quote is the message written below.
    const source: RecruitingSourceRef = {
      id: randomUUID(),
      kind: "recruiter_verified",
      anchor: { kind: "message", messageId: "", locator: "blocks[0].text" },
      readState: "read",
      readAt: new Date().toISOString(),
      quote: "",
    };
    const edit = change(current, source);
    if (!edit.lines.length) return current;
    const text = [
      `${edit.heading} for ${role.title} (requirements version ${role.revision} → ${role.revision + 1}):`,
      ...edit.lines,
    ].join("\n");
    const message = await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      role: author === "product" ? "system" : "user",
      blocks: [{ kind: "text", text }],
    });
    Object.assign(source, {
      anchor: { ...source.anchor, messageId: message.id },
      quote: text,
    });
    const merged = mergeRecruitingRoleUpdate(current, {
      operation: "update",
      roleId: role.id,
      expectedRevision: role.revision,
      intent: { basis: "direct", quote: text },
      sourceRefs: [source],
      ...edit.update,
    });
    return reviseRecruitingRoleInTransaction(tx, actor, merged, role, thread);
  });
}

/** The recruiter's edit of a role's ideal people, companies and industries on the page. */
export async function editRecruitingRoleIdeals(prisma: PrismaClient, actor: Actor, raw: unknown) {
  const input = EditRecruitingRoleIdealsInput.parse(raw);
  return saveRolePageEdit(prisma, actor, { ...input, replacesWhole: true }, "recruiter", (current) => ({
    heading:
      "Update the ideal people, companies, industries and backgrounds; they are preferences, not requirements,",
    lines: describeIdealsChange(
      RecruitingRoleIdealsSchema.parse(current.revision.ideals ?? {}),
      input.ideals,
    ),
    update: { ideals: input.ideals },
  }));
}

/**
 * The recruiter's edit of a role's facts on the page (salary range, location, visa sponsorship,
 * skills needed and any other brief field): the same brief the role agent's update writes, each
 * set fact cited by the page edit's message, which also answers an open question about it.
 */
export async function editRecruitingRoleFacts(prisma: PrismaClient, actor: Actor, raw: unknown) {
  const input = EditRecruitingRoleFactsInput.parse(raw);
  return saveRolePageEdit(prisma, actor, input, "recruiter", (current, source) => {
    const brief = current.revision.brief ?? {
      fields: [],
      searchFilters: [],
      questions: [],
      rules: [],
    };
    const lines: string[] = [];
    let fields = [...brief.fields];
    let questions = [...brief.questions];
    for (const item of input.set) {
      const saved = fields.find((field) => field.key === item.key);
      if (item.value === null) {
        if (!saved) continue;
        lines.push(`Clear ${item.key}${saved.value ? ` (was ${saved.value})` : ""}`);
        fields = fields.filter((field) => field.key !== item.key);
        questions = questions.filter((question) => question.fieldKey !== item.key);
        continue;
      }
      if (saved?.state === "known" && saved.value === item.value) continue;
      lines.push(`${item.key}: ${item.value}`);
      const next = {
        key: item.key,
        value: item.value,
        origin: "user_instruction" as const,
        state: "known" as const,
        consequential: saved?.consequential ?? item.consequential ?? false,
        sourceRefIds: [source.id],
      };
      fields = saved
        ? fields.map((field) => (field.key === item.key ? next : field))
        : [...fields, next];
      questions = questions.map((question) =>
        question.fieldKey === item.key && !question.answeredBySourceRefId
          ? { ...question, answeredBySourceRefId: source.id }
          : question,
      );
    }
    return {
      heading: "Update the role details",
      lines,
      update: { brief: { ...brief, fields, questions } },
    };
  });
}

const PRIORITY_NAME = { hard: "must-have", preferred: "nice-to-have" } as const;

/**
 * The recruiter's edit of a role's must-haves and nice-to-haves on the page: add one, reword or
 * move a one-statement requirement, or remove one. Same record and merge as the agent's update.
 */
export async function editRecruitingRequirements(
  prisma: PrismaClient,
  actor: Actor,
  raw: unknown,
  author: PageEditAuthor = "recruiter",
) {
  const input = EditRecruitingRequirementsInput.parse(raw);
  return saveRolePageEdit(prisma, actor, input, author, (current, source) => {
    const saved = new Map(current.revision.criteria.map((item) => [item.id, item]));
    const lines: string[] = [];
    const upsert: NonNullable<NonNullable<RoleUpdate["criteria"]>["upsert"]>[number][] = [];
    for (const item of input.add ?? []) {
      lines.push(`Add ${PRIORITY_NAME[item.priority]}: ${item.statement}`);
      upsert.push({
        id: randomUUID(),
        priority: item.priority,
        expression: { kind: "atom", id: randomUUID(), statement: item.statement },
        sourceRefs: [source],
        definitionQuestions: [],
      });
    }
    for (const edit of input.change ?? []) {
      const before = saved.get(edit.criterionId);
      if (!before) throw new RecruitingPlaybookValidationError("Unknown criterion.");
      const text = recruitingCriterionText(before.expression);
      const priority = edit.priority ?? before.priority;
      const reworded = edit.statement !== undefined && edit.statement !== text;
      if (reworded && (before.expression.kind !== "atom" || before.expression.employmentRule))
        throw new RecruitingPlaybookValidationError(
          "Only a one-statement requirement can be reworded here.",
        );
      if (!reworded && priority === before.priority) continue;
      lines.push(
        reworded
          ? `Change ${PRIORITY_NAME[before.priority]}: ${text} → ${PRIORITY_NAME[priority]}: ${edit.statement}`
          : `Make ${PRIORITY_NAME[priority]}: ${text}`,
      );
      upsert.push({
        ...before,
        priority,
        // A reworded requirement is a new statement: its atom gets a new id, so no finding for the
        // old wording is read as a finding for the new one.
        expression:
          reworded && before.expression.kind === "atom"
            ? { kind: "atom", id: randomUUID(), statement: edit.statement! }
            : before.expression,
        verificationMethod: reworded ? undefined : before.verificationMethod,
        sourceRefs: [...before.sourceRefs, source],
      });
    }
    const remove = (input.remove ?? []).filter((id) => {
      const before = saved.get(id);
      if (!before) throw new RecruitingPlaybookValidationError("Unknown criterion.");
      lines.push(
        `Remove ${PRIORITY_NAME[before.priority]}: ${recruitingCriterionText(before.expression)}`,
      );
      return true;
    });
    if (lines.length) lines.push(REQUIREMENT_CHANGE_PEOPLE_FACT);
    return {
      // The product's edit says whose rule it is: the source panel shows this line as the quote.
      heading:
        author === "product"
          ? "Recruiters' standing requirement for a role opened for a named client, saved as the role opened"
          : "Update recruiting requirements",
      lines,
      update: { criteria: { upsert, remove } },
    };
  });
}

/**
 * The role's ideal people with the profile saved for each (the same record and shape as a
 * candidate's), so the page shows them like candidates; null until the profile is saved.
 */
export async function readRecruitingRoleIdealProfiles(
  prisma: PrismaClient,
  actor: Actor,
  target: { threadId: string },
) {
  const workspace = await getRecruitingWorkspace(prisma, actor, target);
  if (!workspace) return { people: [] };
  const ideals = RecruitingRoleIdealsSchema.parse(workspace.revision.ideals ?? {});
  const keyed = ideals.people.map((person) => ({
    ...person,
    personKey: recruitingLinkedinPersonKey(person.linkedinUrl),
  }));
  const saved = await listRecruitingSavedProfiles(
    prisma,
    actor,
    keyed.flatMap((person) => (person.personKey ? [person.personKey] : [])),
  );
  await withCompanyFacts(prisma, saved.values());
  return {
    people: keyed.map(({ personKey, ...person }) => ({
      ...person,
      profile: (personKey && saved.get(personKey)) || null,
    })),
  };
}
