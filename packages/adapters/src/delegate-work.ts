import { RECRUITING_GLOBAL_AGENT_NAME, resolveBotAddress } from "@rakazo/core";
import { roleReferents } from "@rakazo/db";
import { messageBot } from "./bot-messages.js";
import type { ExecutorDeps } from "./executor.js";
import { delegatedRequestMessage, newestRecruiterWords } from "./global-role-writes.js";
import { handoffToGroupBot } from "./group-handoff.js";
import { openRecruitingRoles } from "./open-recruiting-roles.js";
import {
  copyRecruiterMessageToRole,
  earlierRecruiterWords,
  latestRecruiterFiles,
  openRoleGroup,
  roleAlreadyOpenNote,
  roleOpenedFromLatestMessage,
} from "./role-start.js";

/**
 * Every agent's one way to give work out (harness step D, 11-28; one hand-off, 11-29): a child job,
 * the way Workloop's `agent` tool starts a child (PRD §1.6) and Claude Code's Agent tool names a
 * subagent type. In the account-wide conversation all work is a role's: it forwards a request to a
 * role or opens a new one, always to the role's lead, so what the role learns stays with one agent
 * (free play 11-28, candidate-question-memory: an answer the lead sent was unknown to the Outreach
 * teammate the next reply went to). In a role's conversation (or any group) the job goes to the
 * named teammate there; elsewhere to the named agent, in its own conversation. The recruiter's own
 * words go verbatim. The result names the job; its end and the child's last reply in it come back
 * once, and a card it waits on stays in the child's conversation (child-jobs.ts).
 */
export type DelegateWorkArgs = {
  agent?: unknown;
  role_id?: unknown;
  group_id?: unknown;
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
  deliveryKey: string;
  redact: (text: string) => string;
  /** Recruiter-facing text with supplier names hidden (role titles). */
  visible: (text: string) => string;
  showRoleCard: (role: { groupId: string; title: string }) => Promise<unknown>;
  /** Conversations already given this turn's request: one owner each. */
  given: Set<string>;
  /** Roles this turn was already told are open; naming one again opens a second. */
  overruled: Set<string>;
};

type Target = {
  threadId: string;
  groupId: string;
  title: string;
  roleId: string;
  recipient: { id: string; name: string };
};

type Given = { error: string } | ({ ok: true } & Record<string, unknown>);

export async function delegateWork(
  ctx: DelegateWorkContext,
  args: DelegateWorkArgs,
): Promise<Given> {
  if (ctx.groupId?.startsWith("recruiting-global-")) return roleJob(ctx, args);
  if (args.role_id || args.group_id || args.new_role)
    return {
      error:
        "Not given: role_id, group_id and new_role are for the account-wide conversation; here pass agent.",
    };
  const agent = String(args.agent ?? "").trim();
  if (!agent) return { error: "Pass agent: the teammate or agent who owns the work." };
  return ctx.groupId ? teammateJob(ctx, ctx.groupId, agent, args) : agentJob(ctx, agent);
}

/**
 * The recruiter's newest words, verbatim, with the saved people and round they refer to (the
 * user's decision 11-27 08:36: 只传原话加指代); the agent giving the work writes none of its own.
 */
async function ownWords(ctx: DelegateWorkContext, args: DelegateWorkArgs, roleId?: string | null) {
  const words = (await newestRecruiterWords(ctx.deps.prisma, ctx.run.threadId)).trim();
  if (!words) return undefined;
  const refs = Array.isArray(args.people) ? args.people.map(String) : [];
  const referents =
    refs.length && roleId
      ? await roleReferents(ctx.deps.prisma, roleId, refs)
      : { people: [], unknown: refs };
  const round = Number.isInteger(args.round) ? Number(args.round) : undefined;
  return {
    words,
    message: ctx.redact(delegatedRequestMessage(words, referents.people, round)),
    unknown: referents.unknown,
  };
}

/** A teammate in this conversation (a role's Sourcer, Outreach or Scheduling): same room. */
async function teammateJob(
  ctx: DelegateWorkContext,
  groupId: string,
  agent: string,
  args: DelegateWorkArgs,
): Promise<Given> {
  const thread = await ctx.deps.prisma.thread.findUnique({
    where: { id: ctx.run.threadId },
    select: { activeRecruitingRoleId: true },
  });
  const own = await ownWords(ctx, args, thread?.activeRecruitingRoleId);
  if (!own)
    return { error: "Not given: this conversation has no words from the person to hand over." };
  const given = await handoffToGroupBot(ctx.deps, ctx.run, groupId, {
    agent,
    message: own.message,
    deliveryKey: ctx.deliveryKey,
  });
  if ("error" in given) return { error: given.error };
  return {
    ok: true,
    given: given.given,
    botId: given.botId,
    ...(given.jobId ? { jobId: given.jobId, status: "running" } : {}),
    ...(given.steered ? { steered: true } : {}),
    ...(given.alreadyGiven ? { alreadyGiven: true } : {}),
    ...(own.unknown.length ? { notSavedPeople: own.unknown } : {}),
  };
}

/** Another of the person's agents, in its own conversation. */
async function agentJob(ctx: DelegateWorkContext, agent: string): Promise<Given> {
  const bots = await ctx.deps.prisma.bot.findMany({
    where: { spaceId: ctx.run.spaceId, userId: ctx.run.userId, archivedAt: null },
    select: { id: true, name: true, thread: { select: { id: true } } },
  });
  const target =
    resolveBotAddress(bots, { botId: agent }) ?? resolveBotAddress(bots, { name: agent });
  if (!target?.thread) return { error: "No agent of this person has that name." };
  if (target.thread.id === ctx.run.threadId) return { error: "cannot hand off to yourself" };
  const words = (await newestRecruiterWords(ctx.deps.prisma, ctx.run.threadId)).trim();
  if (!words)
    return { error: "Not given: this conversation has no words from the person to hand over." };
  const sent = await messageBot(ctx.deps, ctx.run, ctx.bot, {
    bot_id: target.id,
    thread_id: target.thread.id,
    message: ctx.redact(delegatedRequestMessage(words, [])),
    recruiter_words: ctx.redact(words),
    deliveryKey: ctx.deliveryKey,
  });
  if (!sent.ok) return { error: sent.error };
  return {
    ok: true,
    given: sent.name,
    botId: sent.botId,
    ...jobFacts(sent),
    ...("replayed" in sent && sent.replayed ? { alreadyGiven: true } : {}),
  };
}

/** The account-wide conversation: a role's lead, in the role's conversation. */
async function roleJob(ctx: DelegateWorkContext, args: DelegateWorkArgs): Promise<Given> {
  const newRole = ctx.visible(ctx.redact(String(args.new_role ?? ""))).trim();
  const target = newRole
    ? await newRoleTarget(ctx, newRole, args)
    : args.role_id || args.group_id
      ? await roleTarget(ctx, args)
      : { error: "Pass the role's roleId or groupId, or new_role." };
  if ("error" in target) return target;
  if (
    !newRole &&
    (await roleOpenedFromLatestMessage(ctx.deps.prisma, ctx.run.threadId, {
      groupId: target.groupId,
      title: target.title,
    }))
  )
    return {
      ok: true,
      given: target.title,
      roleId: target.roleId,
      groupId: target.groupId,
      alreadyGiven: true,
      note: "Already given: the role was opened from this same message; nothing more was sent.",
    };
  // Staging 426d09b9, stop-after-approve: two hand-offs of one request a second apart gave the role
  // two runs racing on the same send card.
  if (ctx.given.has(target.threadId))
    return {
      ok: true,
      given: target.title,
      roleId: target.roleId,
      groupId: target.groupId,
      alreadyGiven: true,
      note: "Already given in this turn; nothing more was sent.",
    };
  ctx.given.add(target.threadId);
  const words = ctx.words.trim();
  if (!words && !target.opening) {
    ctx.given.delete(target.threadId);
    return { error: "Not given: this turn has no recruiter words to hand over." };
  }
  // Only structured referents go with the recruiter's words; Kruit writes no brief (the user's
  // decision 11-27 08:36: 只传原话加指代). Play s174: a free brief added 「并继续做下一轮」.
  const refs = Array.isArray(args.people) ? args.people.map(String) : [];
  const referents = refs.length
    ? await roleReferents(ctx.deps.prisma, target.roleId, refs)
    : { people: [], unknown: refs };
  const round = Number.isInteger(args.round) ? Number(args.round) : undefined;
  const files = target.opening ? [] : await latestRecruiterFiles(ctx.deps.prisma, ctx.run.threadId);
  // Branch play 11-28 (step D): a request got only the recruiter's newest words, without the email
  // they referred to; the earlier messages go verbatim, counted as new_role counts them.
  const earlier = target.opening
    ? []
    : await earlierRecruiterWords(ctx.deps.prisma, ctx.run.threadId, earlierCount(args));
  const sent = await messageBot(ctx.deps, ctx.run, ctx.bot, {
    bot_id: target.recipient.id,
    thread_id: target.threadId,
    sender_label: RECRUITING_GLOBAL_AGENT_NAME,
    target_label: `${target.title} team`,
    message: ctx.redact(
      target.opening ?? delegatedRequestMessage(words, referents.people, round, files, earlier),
    ),
    ...(words ? { recruiter_words: ctx.redact(words) } : {}),
    deliveryKey: target.deliveryKey ?? ctx.deliveryKey,
  });
  if (!sent.ok) {
    ctx.given.delete(target.threadId);
    return { error: sent.error };
  }
  // The same recruiter message was given to this role before (free play 11-28, stop-after-approve:
  // woken by the role's answer, Kruit gave it again instead of passing the answer on).
  if ("replayed" in sent && sent.replayed)
    return {
      ok: true,
      given: target.title,
      roleId: target.roleId,
      groupId: target.groupId,
      ...jobFacts(sent),
      alreadyGiven: true,
      note: "Already given: the role received this message before; nothing more was sent.",
    };
  // A role's card is what the recruiter opens while its team works (handoff8 11-27: a line written
  // before the work said "I've drafted a reply" though nothing was drafted).
  await ctx.showRoleCard({ groupId: target.groupId, title: target.title });
  // The role's ids stay in this conversation's history, so a later request or read names it
  // (branch play 11-28, long-search-finishes: with only the title, the next request tried to
  // open it again and a status read had no role to read).
  return {
    ok: true,
    given: target.title,
    roleId: target.roleId,
    groupId: target.groupId,
    ...jobFacts(sent),
    ...(referents.unknown.length ? { notSavedPeople: referents.unknown } : {}),
  };
}

/** The job's id and status, as Workloop's `agent` returns {id, status}. */
const jobFacts = (sent: { jobId?: string; status?: string; steered?: true }) => ({
  ...(sent.jobId ? { jobId: sent.jobId, status: sent.status ?? "running" } : {}),
  ...(sent.steered ? { steered: true } : {}),
});

const earlierCount = (args: DelegateWorkArgs) =>
  Math.min(10, Math.max(0, Math.trunc(Number(args.earlier_messages) || 0)));

type Resolved = (Target & { opening?: string; deliveryKey?: string }) | { error: string };

async function roleTarget(ctx: DelegateWorkContext, args: DelegateWorkArgs): Promise<Resolved> {
  const { prisma } = ctx.deps;
  const scope = { spaceId: ctx.run.spaceId, userId: ctx.run.userId, archivedAt: null };
  // The same open roles the roles read lists (staging 11-29, schedule-interview: a roleId from an
  // older play's history named a role whose conversation was archived, and the hand-off failed).
  const role = args.role_id
    ? await prisma.recruitingRole.findFirst({
        where: { id: String(args.role_id), ...openRecruitingRoles(ctx.run) },
        select: { title: true, sourceThread: { select: { id: true, groupId: true } } },
      })
    : null;
  const group =
    role?.sourceThread.groupId ||
    !args.group_id ||
    String(args.group_id).startsWith("recruiting-global-")
      ? null
      : await prisma.chatGroup.findFirst({
          where: { id: String(args.group_id), ...scope },
          select: {
            id: true,
            name: true,
            thread: { select: { id: true, activeRecruitingRoleId: true } },
          },
        });
  const found = role?.sourceThread.groupId
    ? {
        groupId: role.sourceThread.groupId,
        threadId: role.sourceThread.id,
        title: role.title ?? "",
        roleId: String(args.role_id),
      }
    : group?.thread?.activeRecruitingRoleId
      ? {
          groupId: group.id,
          threadId: group.thread.id,
          title: group.name,
          roleId: group.thread.activeRecruitingRoleId,
        }
      : null;
  if (!found) return { error: "No active role with that roleId or groupId." };
  return { ...found, recipient: ctx.bot };
}

/** A new role: open its conversation, copy the recruiter's message there, and give it to its lead. */
async function newRoleTarget(
  ctx: DelegateWorkContext,
  title: string,
  args: DelegateWorkArgs,
): Promise<Resolved> {
  const { prisma } = ctx.deps;
  const team = await prisma.chatGroupMember.findMany({
    where: { groupId: ctx.groupId! },
    select: { botId: true },
    orderBy: { createdAt: "asc" },
  });
  const opened = await openRoleGroup(prisma, {
    spaceId: ctx.run.spaceId,
    userId: ctx.run.userId,
    threadId: ctx.run.threadId,
    title,
    fallback: ctx.deliveryKey,
    botIds: team.map((row) => row.botId),
    overruled: ctx.overruled,
  });
  if (opened.openHere) {
    ctx.overruled.add(opened.openHere.groupId);
    return { error: roleAlreadyOpenNote(opened.openHere) };
  }
  const { roleKey, group, roleId, askedMessageId } = opened;
  if (!group.thread || !roleId) return { error: "The role conversation could not be opened." };
  // Its conversation first shows the recruiter's own message, so the role starts from their words.
  const opening = await copyRecruiterMessageToRole(ctx.deps, ctx.run, {
    threadId: group.thread.id,
    botId: ctx.bot.id,
    deliveryKey: roleKey,
    title,
    earlierMessages: earlierCount(args),
    askedMessageId,
  });
  if (!opening)
    return { error: "Not opened: the recruiter's latest message has no request to hand over." };
  const recipient = ctx.bot;
  return {
    groupId: group.id,
    threadId: group.thread.id,
    title,
    roleId,
    recipient,
    opening,
    deliveryKey: roleKey,
  };
}

type DelegateTool = { name: string; description: string; inputSchema: Record<string, unknown> };

const ACCOUNT_WIDE_ONLY = ["role_id", "group_id", "new_role"] as const;

/**
 * delegate_work as this conversation can use it, the way Claude Code's Agent tool lists only the
 * subagent types that exist: the account-wide conversation gives work to roles, every other
 * conversation to a named agent, and in a group only to a teammate other than itself. Arguments
 * this conversation would refuse are not offered (free plays 11-29: role leads passed role_id,
 * named themselves or a name not in the room, and the call was refused 8 times in 21 plays).
 */
export function delegateWorkToolFor<T extends DelegateTool>(
  tool: T,
  conversation: { accountWide: boolean; teammates?: readonly string[] },
): T {
  const schema = tool.inputSchema as { properties?: Record<string, Record<string, unknown>> };
  const properties = { ...(schema.properties ?? {}) };
  if (conversation.accountWide) {
    delete properties.agent;
  } else {
    for (const name of ACCOUNT_WIDE_ONLY) delete properties[name];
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
