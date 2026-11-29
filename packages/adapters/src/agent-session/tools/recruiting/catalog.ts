import { disabledBuiltinToolSet } from "@rakazo/contracts";
import { recruitingAgentScope } from "@rakazo/core";
import { isDeploymentOwnerUser } from "@rakazo/db";
import type { ToolCatalog, ToolDefinition, ToolScope } from "../contract.js";
import { candidatesTool } from "./candidates.js";
import { feedbackTool } from "./feedback.js";
import { recordTools } from "./records.js";
import { roleTool } from "./role.js";
import type { RecruitingToolDeps } from "./turn.js";

// The recruiting family (runner workstream B): each recruiting case of the executor's
// `applyToolNow` as a definition the contract factory turns into a Pi tool. The search
// (`recruiting_research`) is the search thread's and joins through `extra` once it exists; the
// send tools (scheduling, reply, CRM import) follow in their own change, on R1's confirmation.

export function recruitingCatalog(
  deps: RecruitingToolDeps,
  extra: (deps: RecruitingToolDeps) => ToolDefinition[] = () => [],
): ToolCatalog {
  // Built once per worker: the definitions hold no per-session state.
  const candidates = candidatesTool(deps);
  const feedback = feedbackTool(deps);
  const role = roleTool(deps);
  const added = extra(deps);
  return {
    family: "recruiting",
    async load(scope: Omit<ToolScope, "roleId">) {
      const [bot, thread, deploymentOwner] = await Promise.all([
        deps.prisma.bot.findFirst({
          where: { id: scope.botId, spaceId: scope.spaceId, userId: scope.userId },
          select: { name: true, spawnKey: true, disabledBuiltinTools: true },
        }),
        deps.prisma.thread.findFirst({
          where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
          select: { groupId: true },
        }),
        isDeploymentOwnerUser(deps.prisma, scope.userId),
      ]);
      if (!bot || !thread) return [];
      // A recruiting agent is offered its own tools (Claude Code subagent `tools:`), less the
      // ones its owner turned off; any other bot outside the owner's account, the recruiting base.
      const allowed = recruitingAgentScope(bot, thread.groupId, { deploymentOwner })?.tools;
      const disabled = disabledBuiltinToolSet(bot.disabledBuiltinTools);
      return [role, candidates, feedback, ...recordTools(deps, disabled), ...added].filter(
        (definition) =>
          !disabled.has(definition.name) && (!allowed || allowed.includes(definition.name)),
      );
    },
  };
}
