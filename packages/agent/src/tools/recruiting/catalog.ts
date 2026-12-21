import { disabledBuiltinToolSet } from "@rakazo/contracts";
import { GOOGLE_CALENDAR_ENDPOINT, recruitingAgentScope, roleLeadManagesSkills } from "@rakazo/core";
import { recruitingRecheckRejudgeJob } from "@rakazo/adapter-kit";
import { isDeploymentOwnerUser } from "@rakazo/db"
import { roleSearchRequirementsSnapshot } from "@rakazo/domain/search";
import { savedProfileTexts } from "@rakazo/adapters/modules/recruiting/candidates/rejudge-saved";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/adapters/modules/recruiting/search/people-search-runs";
import { type ConnectorCatalogDeps, readDefinition } from "../connector/catalog.js";
import type { ActionToolDefinition, ToolCatalog, ToolDefinition, ToolScope } from "../../../tools/_kit/contract.js";
import { candidatesTool } from "./candidates.js";
import { crmImportTool } from "./crm-import.js";
import { recruitingToolText } from "./definition.js";
import { feedbackTool } from "./feedback.js";
import { personalSkillsTool } from "./personal-skills.js";
import { recordTools } from "./records.js";
import { researchTool } from "./research.js";
import { roleTool } from "./role.js";
import { schedulingTool } from "./scheduling.js";
import type { ConnectorSend } from "./sends.js";
import type { RecruitingToolDeps } from "./turn.js";

// The recruiting family (runner workstream B): each recruiting case of the executor's
// `applyToolNow` as a definition the contract factory turns into a Pi tool. The search
// (`recruiting_research`, research.ts) records what the search returned and the rounds shown. The
// booking and CRM import call the connector through workstream C's one connector send.

export function recruitingCatalog(
  deps: RecruitingToolDeps,
  options: {
    send?: ConnectorSend;
    connector?: ConnectorCatalogDeps;
    extra?: (deps: RecruitingToolDeps) => ToolDefinition[];
  } = {},
): ToolCatalog {
  // Built once per worker: the definitions hold no per-session state.

  const feedback = feedbackTool(deps);
  const role = roleTool(deps);
  const crmImport = crmImportTool(deps, options.send);
  const research = researchTool(deps);
  const added = options.extra?.(deps) ?? [];
  return {
    family: "recruiting",
    async load(scope: Omit<ToolScope, "roleId">, discovered) {
      const [bot, thread, deploymentOwner] = await Promise.all([
        deps.prisma.bot.findFirst({
          where: { id: scope.botId, spaceId: scope.spaceId, userId: scope.userId },
          select: { name: true, spawnKey: true, disabledBuiltinTools: true },
        }),
        deps.prisma.thread.findFirst({
          where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
          select: { groupId: true, activeRecruitingRoleId: true },
        }),
        isDeploymentOwnerUser(deps.prisma, scope.userId),
      ]);
      if (!bot || !thread) return [];
      // A recruiting agent is offered its own tools (Claude Code subagent `tools:`), less the
      // ones its owner turned off; any other bot outside the owner's account, the recruiting base.
      const allowed = recruitingAgentScope(bot, thread.groupId, { deploymentOwner })?.tools;
      const disabled = disabledBuiltinToolSet(bot.disabledBuiltinTools);
      const scheduling = schedulingTool(deps, options.send, async (route, eventId, call) => {
        const tool = discovered.find(
          (t) =>
            t.route?.connectorId === "mcp" &&
            t.route.toolName === "get_event" &&
            t.route.resourceId === route.resourceId &&
            t.route.resourceRevision === route.resourceRevision,
        );
        if (!tool || !options.connector) return null;
        return readDefinition(options.connector, tool, tool.name, GOOGLE_CALENDAR_ENDPOINT).run(
          { eventId },
          call,
        );
      });
      const candidates = candidatesTool(deps, async (call, allKeys, evidence, preferencesOnly) => {
        // The recruiter's card 2026-12-14: people whose full profile text is saved are re-read by
        // the judge first (rejudge-saved.ts); only the rest go to the paid search re-check.
        // Evidence the recruiter supplied is new material, so that re-check stays with the search.
        const roleId = thread.activeRecruitingRoleId;
        // Nice-to-haves only: the judge reads the saved profiles; nothing is searched (P2).
        if (preferencesOnly) {
          if (!roleId || !deps.jobs) throw new Error("Re-checking people runs in the role's own conversation; Kruit hands the request to it.");
          const { revision } = await roleSearchRequirementsSnapshot(deps.prisma, {
            roleId,
            spaceId: scope.spaceId,
            userId: scope.userId,
          });
          await deps.jobs.enqueue(
            recruitingRecheckRejudgeJob({
              threadId: scope.threadId,
              botId: scope.botId,
              runId: call.operationId,
              invocationId: call.invocationId,
              automatic: call.scope.system,
              roleId,
              requirementsRevision: revision,
              candidateKeys: allKeys,
              preferencesOnly: true,
            }),
          );
          const queued = { niceToHavesReadFromSavedProfiles: allKeys.length };
          return { details: queued, content: [{ type: "text", text: JSON.stringify(queued) }] };
        }
        const saved =
          !evidence && roleId && deps.jobs
            ? [...(await savedProfileTexts(deps.prisma, scope, roleId, allKeys)).keys()]
            : [];
        if (saved.length) {
          const { revision } = await roleSearchRequirementsSnapshot(deps.prisma, {
            roleId: roleId!,
            spaceId: scope.spaceId,
            userId: scope.userId,
          });
          await deps.jobs!.enqueue(
            recruitingRecheckRejudgeJob({
              threadId: scope.threadId,
              botId: scope.botId,
              runId: call.operationId,
              invocationId: call.invocationId,
              automatic: call.scope.system,
              roleId: roleId!,
              requirementsRevision: revision,
              candidateKeys: saved,
            }),
          );
        }
        const candidateKeys = allKeys.filter((key) => !saved.includes(key));
        if (!candidateKeys.length) {
          const queued = { rereadFromSavedProfiles: saved.length };
          return { details: queued, content: [{ type: "text", text: JSON.stringify(queued) }] };
        }
        const searchTools = discovered.filter(
          (t) =>
            t.route?.connectorId === "mcp" &&
            t.route.toolName === "agent_run" &&
            t.route.resourceId,
        );
        const server = await deps.prisma.mcpServer.findFirst({
          where: {
            id: { in: searchTools.map((t) => t.route!.resourceId!) },
            spaceId: scope.spaceId,
            userId: scope.userId,
            enabled: true,
            endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT,
          },
          select: { id: true },
        });
        const tool = server && searchTools.find((t) => t.route?.resourceId === server.id);
        if (!tool || !options.connector)
          throw new Error("This role has no assigned people-search connection.");
        return readDefinition(
          options.connector,
          tool,
          tool.name,
          PLATFORM_PEOPLE_SEARCH_ENDPOINT,
        ).run(
          {
            query: evidence
              ? `Recheck the named people. Additional evidence supplied by the recruiter: ${evidence}`
              : "Recheck the named people against the saved hard requirements.",
            // A re-check grades people already found, a narrow task: Exa's agent docs recommend
            // the fixed low tier when cost and latency matter more than completeness
            // (exa.ai/docs/reference/agent). Measured 12-12 on 12 re-checks: $0.025 vs ~$0.22 a
            // run, twice as fast, 87% cell agreement with auto; the recruiter chose low (2026-12-12).
            effort: "low",
            recheckCandidateKeys: candidateKeys,
          },
          call,
        );
      });
      // The Contacts page's Export from chat runs the same contacts read and file post
      // (a tool named for the action: the export as an operation flag went unused on stage 12-15).
      const exportPeople: ActionToolDefinition = {
        ...candidates,
        name: "recruiting_export_people",
        ...recruitingToolText("recruiting_export_people"),
        run: (args, call) => candidates.run({ ...args, operation: "contacts", export: true }, call),
      };
      return [
        role,
        research,
        candidates,
        exportPeople,
        feedback,
        scheduling,
        crmImport,
        ...(roleLeadManagesSkills(bot, thread) ? [personalSkillsTool(deps)] : []),
        ...recordTools(deps, disabled),
        ...added,
      ].filter(
        (definition) =>
          !disabled.has(definition.name) && (!allowed || allowed.includes(definition.name)),
      );
    },
  };
}
