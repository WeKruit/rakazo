import { RECRUITING_GLOBAL_AGENT_NAME, resolveBotAddress } from "@rakazo/core";
import { type Prisma } from "@rakazo/db"
import { otherRoleReferents, roleReferents } from "@rakazo/domain/candidates";
import { currentJob, type GivenJob, giveJob, MAX_JOB_DEPTH } from "./child-jobs.js";
import type { ExecutorDeps } from "./executor.js";
import { delegatedRequestMessage } from "./recruiting/roles/global-role-writes.js";
import { openRecruitingRoles } from "@rakazo/domain/roles";
import {
  copyRecruiterMessageToRole,
  openRoleGroup,
  roleRequestParts,
} from "./recruiting/roles/role-start.js";

/**
 * Every agent's one way to give work out: a child job (child-jobs.ts), the way Workloop's `agent`
 * tool starts a child (PRD §1.6) and Claude Code's Agent tool names a subagent type that exists. In
 * the account-wide conversation all work is a role's and goes to the role's lead, so what the role
 * learns stays with one agent. In a role's conversation (or any group) it goes to the named teammate
 * there; elsewhere to the named agent, in its own conversation. The recruiter's own words go
 * verbatim with the saved people, round and files they refer to (the user's decision 11-27 08:36:
 * 只传原话加指代); the agent giving the work writes none of its own. One delivery per request and
 * child, keyed by the recruiter message the words come from, whichever turn or retry gives it.
 */
export type DelegateWorkArgs = {
  agent?: unknown;
  role_id?: unknown;
  new_role?: unknown;
  earlier_messages?: unknown;
  people?: unknown;
  round?: unknown;
};

export type DelegateWorkContext = {
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs">;
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
    sourceMessageId?: string | null;
  };
  bot: { id: string; name: string };
  groupId: string | null | undefined;
  /** The recruiter's own newest words this turn, which are the request. */
  words: string;
  messageId?: string | null;
  originalRequestId?: string | null;
  /** The existing job's request, verified against its receiving session. */
  handedRequest?: string;
  /** The recruiter message the words come from, else the tool call's own id. */
  deliveryKey: string;
  redact: (text: string) => string;
  showRoleCard: (role: { groupId: string; title: string }) => Promise<unknown>;
};

type Given = { error: string } | ({ ok: true } & Record<string, unknown>);

export async function delegateWork(
  ctx: DelegateWorkContext,
  args: DelegateWorkArgs,
): Promise<Given> {
  if (ctx.groupId?.startsWith("recruiting-global-")) return roleJob(ctx, args);
  const agent = String(args.agent ?? "").trim();
  if (!agent) return { error: "Pass agent: the teammate or agent who owns the work." };
  const prisma = ctx.deps.prisma;
  const [thread, bots] = await Promise.all([
    prisma.thread.findUnique({
      where: { id: ctx.run.threadId },
      select: { activeRecruitingRoleId: true },
    }),
    prisma.bot.findMany({
      where: {
        spaceId: ctx.run.spaceId,
        userId: ctx.run.userId,
        archivedAt: null,
        ...(ctx.groupId ? { groupMembers: { some: { groupId: ctx.groupId } } } : {}),
      },
      select: { id: true, name: true, thread: { select: { id: true } } },
    }),
  ]);
  const target =
    resolveBotAddress(bots, { botId: agent }) ?? resolveBotAddress(bots, { name: agent });
  const threadId = ctx.groupId ? ctx.run.threadId : target?.thread?.id;
  if (!target || !threadId) return { error: "Not given: no agent here has that name." };
  if (target.id === ctx.run.botId) return { error: "Not given: that is you." };
  const { words, files, earlier } = await roleRequestParts(
    prisma,
    ctx.run.threadId,
    ctx,
    earlierCount(args),
  );
  if (!words && !files.length && !ctx.handedRequest)
    return { error: "Not given: this conversation has no words from the person to hand over." };
  const refs = await referents(prisma, thread?.activeRecruitingRoleId, args);
  const given = await giveJob(ctx.deps, ctx.run, {
    child: { threadId, botId: target.id, name: target.name },
    senderName: ctx.bot.name,
    message: ctx.redact(
      ctx.handedRequest ?? delegatedRequestMessage(words, refs.people, round(args), files, earlier),
    ),
    recruiterWords: ctx.groupId
      ? undefined
      : ctx.redact([...earlier, words].filter(Boolean).join("\n\n")),
    deliveryKey: ctx.deliveryKey,
  });
  return result(given, {
    given: target.name,
    botId: target.id,
    ...(refs.unknown.length ? { notSavedPeople: refs.unknown } : {}),
  });
}

/** The account-wide conversation: a role's lead, in the role's conversation. */
async function roleJob(ctx: DelegateWorkContext, args: DelegateWorkArgs): Promise<Given> {
  const newRole = ctx.redact(String(args.new_role ?? "")).trim();
  const { words, earlier, files, fileBlocks } = await roleRequestParts(
    ctx.deps.prisma,
    ctx.run.threadId,
    ctx,
    earlierCount(args),
  );
  if ((!words && !files.length) || (newRole && !ctx.messageId))
    return { error: "Not given: this turn has no recruiter request to hand over." };
  const target = newRole
    ? await newRoleTarget(ctx, newRole, args)
    : args.role_id
      ? await roleTarget(ctx, String(args.role_id))
      : { error: "Pass the role's role_id, or new_role." };
  if ("error" in target) return target;
  const inRole = await referents(ctx.deps.prisma, target.roleId, args);
  // A person saved in another of the recruiter's roles (moved here from where they answered).
  const elsewhere = await otherRoleReferents(ctx.deps.prisma, ctx.run, target.roleId, inRole.unknown);
  const refs = { people: inRole.people, unknown: elsewhere.unknown };
  const given = await giveJob(ctx.deps, ctx.run, {
    child: { threadId: target.threadId, botId: ctx.bot.id, name: `${target.title} team` },
    ...(target.opening ? {} : { recruiterFiles: fileBlocks }),
    senderName: RECRUITING_GLOBAL_AGENT_NAME,
    message: ctx.redact(
      [
        target.opening,
        delegatedRequestMessage(
          words,
          refs.people,
          round(args),
          target.opening ? [] : files,
          earlier,
          elsewhere.people,
        ),
      ]
        .filter(Boolean)
        .join("\n\n"),
    ),
    ...(words || earlier.length
      ? { recruiterWords: ctx.redact([...earlier, words].filter(Boolean).join("\n\n")) }
      : {}),
    deliveryKey: ctx.deliveryKey,
  });
  // The role's card is what the recruiter opens while its team works; its ids stay in this
  // conversation's history so a later request or read names the role.
  if ("ok" in given && !given.alreadyGiven)
    await ctx.showRoleCard({ groupId: target.groupId, title: target.title });
  return result(given, {
    given: target.title,
    roleId: target.roleId,
    groupId: target.groupId,
    ...(refs.unknown.length ? { notSavedPeople: refs.unknown } : {}),
  });
}

function result(given: GivenJob, facts: Record<string, unknown>): Given {
  if ("error" in given) return given;
  return {
    ...facts,
    ...given,
    ...(given.alreadyGiven
      ? { note: "Already given: this request reached it before; nothing more was sent." }
      : {}),
  };
}

/** The saved people the words refer to, by candidateKey or LinkedIn URL. */
async function referents(
  prisma: DelegateWorkContext["deps"]["prisma"],
  roleId: string | null | undefined,
  args: DelegateWorkArgs,
) {
  const refs = Array.isArray(args.people) ? args.people.map(String) : [];
  return refs.length && roleId
    ? roleReferents(prisma, roleId, refs)
    : { people: [], unknown: refs };
}

const round = (args: DelegateWorkArgs) =>
  Number.isInteger(args.round) ? Number(args.round) : undefined;

const earlierCount = (args: DelegateWorkArgs) =>
  Math.min(10, Math.max(0, Math.trunc(Number(args.earlier_messages) || 0)));

type Target = {
  threadId: string;
  groupId: string;
  title: string;
  roleId: string;
  opening?: string;
};

async function roleTarget(
  ctx: DelegateWorkContext,
  roleId: string,
): Promise<Target | { error: string }> {
  const role = await ctx.deps.prisma.recruitingRole.findFirst({
    where: { id: roleId, ...openRecruitingRoles(ctx.run) },
    select: { title: true, sourceThread: { select: { id: true, groupId: true } } },
  });
  if (!role?.sourceThread.groupId) return { error: "Not given: no open role has that role_id." };
  return {
    groupId: role.sourceThread.groupId,
    threadId: role.sourceThread.id,
    title: role.title,
    roleId,
  };
}

/** A new role: open its conversation, copy the recruiter's message there, and give it to its lead. */
async function newRoleTarget(
  ctx: DelegateWorkContext,
  title: string,
  args: DelegateWorkArgs,
): Promise<Target | { error: string }> {
  const team = await ctx.deps.prisma.chatGroupMember.findMany({
    where: { groupId: ctx.groupId! },
    select: { botId: true },
    orderBy: { createdAt: "asc" },
  });
  const opened = await openRoleGroup(ctx.deps.prisma, {
    spaceId: ctx.run.spaceId,
    userId: ctx.run.userId,
    threadId: ctx.run.threadId,
    title,
    askedMessageId: ctx.originalRequestId ?? ctx.messageId!,
    decisionMessageId: ctx.messageId!,
    botIds: team.map((row) => row.botId),
  });
  const { roleKey, group, roleId } = opened;
  if (!group.thread || !roleId)
    return { error: "Not opened: the role conversation could not be opened." };
  // Its conversation first shows the recruiter's own message, so the role starts from their words.
  const opening = await copyRecruiterMessageToRole(ctx.deps, ctx.run, {
    threadId: group.thread.id,
    botId: ctx.bot.id,
    deliveryKey: roleKey,
    title,
    earlierMessages: earlierCount(args),
    askedMessageId: ctx.messageId!,
    originalRequestId: ctx.originalRequestId,
  });
  if (!opening)
    return { error: "Not opened: the recruiter's latest message has no request to hand over." };
  return { groupId: group.id, threadId: group.thread.id, title, roleId, opening };
}

/**
 * Who this agent can give work to here, as Claude Code's Agent tool lists only the subagent types
 * that exist and Workloop gives no spawn tool at max depth: the open roles (account-wide), or the
 * teammates other than itself and the agent whose job it is doing. Undefined: offer no delegate_work.
 */
export async function delegateChoices(
  db: Pick<Prisma.TransactionClient, "childJob" | "chatGroupMember" | "recruitingRole">,
  scope: {
    spaceId: string;
    userId: string;
    threadId: string;
    botId: string;
    groupId?: string | null;
  },
): Promise<
  | { accountWide: boolean; teammates?: string[]; roles?: { id: string; title: string }[] }
  | undefined
> {
  const accountWide = Boolean(scope.groupId?.startsWith("recruiting-global-"));
  const own = await currentJob(db, scope);
  if ((own?.depth ?? 0) >= MAX_JOB_DEPTH) return undefined;
  if (accountWide) {
    const roles = await db.recruitingRole.findMany({
      where: openRecruitingRoles(scope),
      select: { id: true, title: true },
      orderBy: { title: "asc" },
      take: 100,
    });
    return { accountWide, roles };
  }
  if (!scope.groupId) return { accountWide };
  const members = await db.chatGroupMember.findMany({
    where: { groupId: scope.groupId, botId: { not: scope.botId }, bot: { archivedAt: null } },
    select: { botId: true, bot: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
  });
  const teammates = members
    .filter(
      (member) => !(own?.parentThreadId === scope.threadId && own.parentBotId === member.botId),
    )
    .map((member) => member.bot.name);
  return teammates.length ? { accountWide, teammates } : undefined;
}

type DelegateTool = { name: string; description: string; inputSchema: Record<string, unknown> };

/**
 * delegate_work as this conversation can use it: only the arguments and choices it accepts here
 * (free plays 11-29: role leads passed role_id, named themselves or a name not in the room, and the
 * call was refused 8 times in 21 plays; staging 11-29: a closed role's id from old history).
 */
export function delegateWorkToolFor<T extends DelegateTool>(
  tool: T,
  conversation: NonNullable<Awaited<ReturnType<typeof delegateChoices>>>,
): T {
  const schema = tool.inputSchema as { properties?: Record<string, Record<string, unknown>> };
  const properties = { ...(schema.properties ?? {}) };
  if (conversation.accountWide) {
    delete properties.agent;
    if (conversation.roles && properties.role_id) {
      if (conversation.roles.length)
        properties.role_id = {
          ...properties.role_id,
          enum: conversation.roles.map((role) => role.id),
          description: `The open role: ${conversation.roles.map((role) => `${role.id} = ${JSON.stringify(role.title)}`).join("; ")}.`,
        };
      else delete properties.role_id;
    }
  } else {
    for (const name of ["role_id", "new_role"]) delete properties[name];
    if (conversation.teammates && properties.agent)
      properties.agent = {
        ...properties.agent,
        enum: [...conversation.teammates],
        description: "The teammate in this conversation who does the work.",
      };
  }
  const required = conversation.accountWide ? [] : ["agent"];
  return {
    ...tool,
    inputSchema: { ...tool.inputSchema, properties, ...(required.length ? { required } : {}) },
  };
}
