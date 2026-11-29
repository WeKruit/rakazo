import type { MessageBlock } from "@rakazo/contracts";
import { RECRUITING_GLOBAL_AGENT_NAME } from "@rakazo/core";
import { roleReferents } from "@rakazo/db";
import { messageBot } from "./bot-messages.js";
import type { ExecutorDeps } from "./executor.js";
import { delegatedRequestMessage } from "./global-role-writes.js";
import {
  copyRecruiterMessageToRole,
  earlierRecruiterWords,
  latestRecruiterFiles,
  openRoleGroup,
  roleAlreadyOpenNote,
  roleOpenedFromLatestMessage,
} from "./role-start.js";

/**
 * The account-wide conversation's one way to give work out (harness step D, 11-28): a child job in
 * a role's conversation, the way Workloop's `agent` tool starts a child (PRD §1.6) and Claude Code
 * names a subagent type. All work is a role's: the main conversation forwards a request to a role
 * or opens a new one, always to the role's lead, so what the role learns stays with one agent
 * (free play 11-28, candidate-question-memory: an answer the lead sent was unknown to the Outreach
 * teammate the next reply went to). The child's final answer
 * comes back once its conversation is idle (bot-messages.ts, returnBotMessageOutcome), and a card it
 * waits on is shown in the asking conversation (showDelegatedTeamCard).
 */
/** What the recruiter gave that opens a role (maintainer 11-28 14:50–14:53: a JD or link is confirmed first); the model reads the words. */
const OPENS_ROLE = new Set(["recruiter_confirmed", "recruiter_asked_to_open"]);

export type DelegateWorkArgs = {
  role_id?: unknown;
  group_id?: unknown;
  new_role?: unknown;
  opens_because?: unknown;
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

export async function delegateWork(
  ctx: DelegateWorkContext,
  args: DelegateWorkArgs,
): Promise<{ error: string } | ({ ok: true } & Record<string, unknown>)> {
  if (!ctx.groupId?.startsWith("recruiting-global-"))
    return { error: "delegate_work works only in the account-wide conversation." };
  const newRole = ctx.visible(ctx.redact(String(args.new_role ?? ""))).trim();
  if (newRole && !OPENS_ROLE.has(String(args.opens_because ?? "")))
    return {
      error:
        "Not opened: a role opens only when the recruiter confirmed opening it or asked to open one (opens_because).",
    };
  if (newRole && args.opens_because === "recruiter_confirmed") {
    const refused = await openRoleCardRefusal(ctx);
    if (refused) return { error: refused };
  }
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
    intent: "request",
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
    ...(referents.unknown.length ? { notSavedPeople: referents.unknown } : {}),
  };
}

/**
 * A confirmed opening rests on the card that asked (ask_user with opens_role): its first option is
 * the yes, so a recruiter who picked another option opened nothing (free play 11-28, one-off-email:
 * 「先不新建岗位」 picked, then a role opened). Words typed on the card go to the model, as ever.
 */
async function openRoleCardRefusal(ctx: DelegateWorkContext): Promise<string | undefined> {
  const recent = await ctx.deps.prisma.message.findMany({
    where: { threadId: ctx.run.threadId, role: "bot" },
    orderBy: { seq: "desc" },
    take: 20,
    select: { blocks: true },
  });
  const card = recent
    .flatMap((message) => (Array.isArray(message.blocks) ? (message.blocks as MessageBlock[]) : []))
    .find(
      (block): block is Extract<MessageBlock, { kind: "ask" }> =>
        block.kind === "ask" && Boolean(block.opensRole),
    );
  if (!card)
    return "Not opened: a confirmed role opens from the recruiter's answer on the card that asks (ask_user with opens_role and the option that opens it first).";
  if (card.status !== "answered" || !card.answer)
    return "Not opened: the recruiter has not answered the card asking whether to open it.";
  const picked = card.actions?.find((action) => action.id === card.answer);
  if (picked && picked.id !== card.actions?.[0]?.id)
    return `Not opened: on the card the recruiter chose 「${picked.label}」, not to open the role.`;
  return undefined;
}

const earlierCount = (args: DelegateWorkArgs) =>
  Math.min(10, Math.max(0, Math.trunc(Number(args.earlier_messages) || 0)));

type Resolved = (Target & { opening?: string; deliveryKey?: string }) | { error: string };

async function roleTarget(
  ctx: DelegateWorkContext,
  args: DelegateWorkArgs,
): Promise<Resolved> {
  const { prisma } = ctx.deps;
  const scope = { spaceId: ctx.run.spaceId, userId: ctx.run.userId, archivedAt: null };
  const role = args.role_id
    ? await prisma.recruitingRole.findFirst({
        where: { id: String(args.role_id), ...scope },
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
