import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { getRecruitingRoleSnapshot } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { recruitingRoleBriefText, recruitingRoleContext } from "../recruiting/roles/context.js";

// The role a conversation works on goes into every run's opening context, beside the run facts,
// as an SDK UserPromptSubmit hook adds context to each prompt
// (https://code.claude.com/docs/en/agent-sdk/hooks). Pi `before_run` places it after the run's
// prompt; each copy replaces the earlier ones.

/** The message field that names which role revision a context message carries. */
export const ROLE_CONTEXT_KEY = "rakazoRoleContext";

/** Whether the session already holds a context message under this key since its last compaction. */
export type ContextSeen = (key: string) => Promise<boolean>;

/** The role context message a run adds, or undefined when the session already holds it. */
export function roleContextFor(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string; threadId: string; botId: string },
) {
  const actor: Actor = {
    spaceId: scope.spaceId,
    userId: scope.userId,
    email: "",
    isDeploymentOwner: false,
  };
  return async (_seen: ContextSeen, afterCompaction = false): Promise<AgentMessage | undefined> => {
    try {
      const workspace = await getRecruitingRoleSnapshot(prisma, actor, {
        threadId: scope.threadId,
      });
      if (!workspace) return undefined;
      // Every run carries the role as it stands now, not once per revision: a compaction that
      // landed while a turn's reads ran left later turns without it (stage 12-19 15:43), and the
      // recruiter's decisions in it must be in each turn (user 12-19).
      const key = `${workspace.role.id}:${workspace.revision.id}`;
      // After a compaction the role goes back in brief; the rest stays one read away.
      const text = afterCompaction
        ? recruitingRoleBriefText(workspace)
        : (
            await recruitingRoleContext(
              prisma,
              actor,
              { workspace, threadId: scope.threadId, userId: scope.userId, spaceId: scope.spaceId },
              (value) => value,
            )
          ).text;
      return {
        role: "user",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
        [ROLE_CONTEXT_KEY]: key,
      } as AgentMessage;
    } catch (error) {
      // Not added this run, so the next run reads it again.
      getLogger().warn("role_context.read_failed", {
        threadId: scope.threadId,
        botId: scope.botId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        role: "user",
        content: [
          {
            type: "text",
            text: "<run_facts>\nCould not be read this run: the role.\n</run_facts>",
          },
        ],
        timestamp: Date.now(),
      };
    }
  };
}
