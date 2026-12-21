import type { Actor } from "@rakazo/contracts";
import { resolveGroupTargetBotIds } from "@rakazo/core";
import { ensureConversationSession } from "@rakazo/domain/conversations";
import type { RouterDeps } from "./router-deps.js";
import { resolveThreadTarget } from "./thread-target.js";

/**
 * The recruiter is writing in this conversation: start the session the message will reach, so
 * its reply skips the start-up (worker pickup, session load, agent process). It is the same wake a
 * submitted input gets, without an input; an unused session idles out as usual. Comparable to
 * connection pre-warming on input intent (preconnect / warm pools).
 */
export async function prepareConversation(
  deps: Pick<RouterDeps, "prisma" | "events">,
  actor: Actor,
  input: { botId?: string; groupId?: string },
): Promise<void> {
  const target = await resolveThreadTarget(deps.prisma, actor, input);
  const botIds =
    target.kind === "bot"
      ? [target.botId]
      : resolveGroupTargetBotIds({
          members: target.members.map((member) => ({ id: member.botId, name: member.name })),
        });
  const sessions = await Promise.all(
    botIds.map((botId) =>
      ensureConversationSession(deps.prisma, {
        spaceId: actor.spaceId,
        userId: actor.userId,
        threadId: target.threadId,
        botId,
      }),
    ),
  );
  await deps.events.wakeSessions(sessions.map((session) => session.id));
}
