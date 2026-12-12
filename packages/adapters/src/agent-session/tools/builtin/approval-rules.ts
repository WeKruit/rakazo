import { listApprovalRules, removeApprovalRule } from "@rakazo/db";
import { builtinAgentTools } from "../../../builtin-tools.js";
import type { ToolDefinition } from "../contract.js";
import { defineBuiltin, sourceTool } from "./define.js";
import type { BuiltinServices } from "./services.js";

/**
 * The recruiter's standing approvals (the same business read Settings shows). The agent may read
 * and remove them when the recruiter takes a choice back; only a card answer creates one (P17).
 */
export function approvalRuleTools(services: BuiltinServices): ToolDefinition[] {
  return [
    defineBuiltin(sourceTool(builtinAgentTools, "approval_rules"), "internal", async (args, call) => {
      const { run } = await services.operation(call);
      const actor = { spaceId: run.spaceId, userId: run.userId };
      if (args.action === "remove") {
        const ruleId = typeof args.ruleId === "string" ? args.ruleId : "";
        if (!ruleId) return { error: "remove needs the ruleId from list." };
        const removed = await removeApprovalRule(services.deps.prisma, actor, ruleId);
        return removed ? { removed: ruleId } : { error: `No rule ${ruleId} of this recruiter.` };
      }
      return { rules: await listApprovalRules(services.deps.prisma, actor) };
    }),
  ];
}
