import { createHash } from "node:crypto";
import { disabledBuiltinToolSet, RECHECK_SEARCH_GUIDANCE, RecheckSearchKeysSchema } from "@rakazo/contracts";
import { GOOGLE_CALENDAR_ENDPOINT, recruitingAgentScope, roleLeadManagesSkills } from "@rakazo/core";
import { RECHECK_JOB_BATCH, recruitingRecheckRejudgeJob } from "@rakazo/adapter-kit";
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
      const agentScope = recruitingAgentScope(bot, thread.groupId, { deploymentOwner });
      const allowed = agentScope?.tools;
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
      const candidates = candidatesTool(deps, async (call, batch) => {
        call.signal.throwIfAborted();
        const { roleId, candidateKeys: allKeys, evidence, preferencesOnly, automatic } = batch;
        if (roleId !== thread.activeRecruitingRoleId || (call.scope.roleId && call.scope.roleId !== roleId))
          throw new Error("The active role changed. Reload this role before rechecking.");
        // The recruiter's card 2026-12-14: people whose full profile text is saved are re-read by
        // the judge first (rejudge-saved.ts); only the rest go to the paid search re-check.
        // Evidence the recruiter supplied is new material, so that re-check stays with the search.
        let saved = preferencesOnly || automatic === "saved" ? allKeys : [];
        if (!preferencesOnly && !automatic && !evidence) {
          const unreadable = new Set<string>();
          // candidatesTool checks artifact storage before invoking recheck.
          const texts = await savedProfileTexts(deps.prisma, scope, roleId, allKeys, { artifacts: deps.artifacts!, unreadable });
          if (unreadable.size) throw new Error("The saved profile page could not be read.");
          // Keep job membership stable across retries even if the DB returns a different order.
          saved = [...texts.keys()].sort();
        }
        const candidateKeys = preferencesOnly ? [] : allKeys.filter((key) => !saved.includes(key));
        // Validate the search subset before enqueueing any part of a mixed request.
        if (candidateKeys.length && !RecheckSearchKeysSchema.safeParse(candidateKeys).success)
          throw new Error(RECHECK_SEARCH_GUIDANCE);
        if (saved.length) {
          if (!deps.jobs) throw new Error("Saved profile checks could not be queued. Check job availability before retrying.");
          const { revision } = await roleSearchRequirementsSnapshot(deps.prisma, {
            roleId,
            spaceId: scope.spaceId,
            userId: scope.userId,
          });
          for (let start = 0; start < saved.length; start += RECHECK_JOB_BATCH) {
            call.signal.throwIfAborted();
            await deps.jobs.enqueue(
              recruitingRecheckRejudgeJob({
                threadId: scope.threadId,
                botId: scope.botId,
                runId: call.operationId,
                // Automatic batches share the job key for the same role, revision and people.
                ...(automatic ? { automatic: true } : { invocationId: call.invocationId }),
                roleId,
                requirementsRevision: revision,
                candidateKeys: saved.slice(start, start + RECHECK_JOB_BATCH),
                ...(preferencesOnly ? { preferencesOnly: true } : {}),
              }),
            );
          }
        }
        call.signal.throwIfAborted();
        if (!candidateKeys.length) {
          const queued = preferencesOnly
            // Queued only: the job reports who it read when it finishes (rejudge-saved.ts).
            ? { niceToHaveChecksQueued: saved.length, changesGradesOrRanking: false }
            : { savedProfileChecksQueued: saved.length };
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
        call.signal.throwIfAborted();
        const tool = server && searchTools.find((t) => t.route?.resourceId === server.id);
        if (!tool || !options.connector)
          throw new Error("This role has no assigned people-search connection.");
        // Jobs already key by membership. Paid reads need a distinct effect even if earlier batches disappear on replay.
        if (automatic) {
          const hash = createHash("sha256").update(JSON.stringify([roleId, [...candidateKeys].sort()])).digest("hex");
          call = { ...call, invocationId: `${call.invocationId}:${hash}` };
        }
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
      }, agentScope?.connectorTools === "reports");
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
