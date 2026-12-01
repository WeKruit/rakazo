import { readDriveAccess } from "../../../candidate-drive-access.js";
import { readMailFiles } from "../../../candidate-mail-files.js";
import {
  MATERIAL_EFFECT,
  readCandidateMailMaterials,
  verifyMailMaterial,
} from "../../../candidate-mail-materials.js";
import {
  RecruitingCrmTargetToolInputSchema,
  RecruitingNotesToolInputSchema,
  RecruitingProfilesToolInputSchema,
  RecruitingRemindersToolInputSchema,
} from "@rakazo/contracts";
import {
  executeNativeRecruitingShortlist,
  executeRecruitingCrmBinding,
  executeRecruitingNotesTool,
  executeRecruitingRemindersTool,
  getRecruitingCrmTarget,
} from "@rakazo/db";
import {
  executeRecruitingProfilesTool,
  RecruitingProfileError,
} from "../../../recruiting-profiles.js";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../contract.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "./errors.js";
import type { RecruitingToolDeps } from "./turn.js";
import { loadTurn } from "./turn.js";

// The recruiter's own records: notes, reminders, saved profiles, the shortlist and the CRM
// destination. Each `run` is the executor's case for that tool (applyToolNow), moved: the same
// service, no card (P17: internal bookkeeping). A write whose service keeps its receipt with its
// records (shortlist, CRM binding) has an effect row; the others keep no row, as nothing reads
// one: the call's result in the Pi session is its record (step 16 class D).

type Run = (args: Record<string, unknown>, call: ToolCall) => Promise<ToolOutput>;

function guarded(name: string, run: Run): Run {
  return async (args, call) => {
    try {
      return await run(args, call);
    } catch (error) {
      throw recruitingToolError(name, call, args.operation, error);
    }
  };
}

function internal(name: string, run: Run): ActionToolDefinition {
  return {
    name,
    ...recruitingToolText(name),
    family: "recruiting",
    effect: "internal",
    run: guarded(name, run),
  };
}

export function recordTools(
  deps: RecruitingToolDeps,
  disabled: ReadonlySet<string>,
): ActionToolDefinition[] {
  const actorOf = async (call: ToolCall) => (await loadTurn(deps, call)).actor;
  return [
    internal("recruiting_notes", async (args, call) => {
      const turn = await loadTurn(deps, call);
      const input = RecruitingNotesToolInputSchema.parse(args);
      const actor = turn.actor;
      if (input.operation === "list_materials") {
        if (!turn.thread.activeRecruitingRoleId)
          throw new Error("Read materials in their assigned role conversation.");
        return readCandidateMailMaterials(deps.prisma, actor, {
          roleId: turn.thread.activeRecruitingRoleId,
          candidateKeys: input.candidateKeys,
        });
      }
      if (input.operation === "read_mail_files") return readMailFiles(deps, turn, input);
      if (input.operation === "archive_material") {
        const roleId = turn.thread.activeRecruitingRoleId;
        if (!roleId)
          throw new Error("File candidate materials in their assigned role conversation.");
        return withEffect(call, MATERIAL_EFFECT, asRequest(args), async () => {
          const verified = await verifyMailMaterial(
            deps.prisma,
            actor,
            {
              roleId,
              threadId: turn.thread.id,
              groupId: turn.thread.groupId,
              botId: turn.run.botId,
            },
            input,
          );
          if (verified.source.kind === "url") {
            const driveAccess = await readDriveAccess(deps, turn, verified, verified.source.url);
            if (driveAccess) verified.source.driveAccess = driveAccess;
          }
          return { ...verified };
        });
      }
      return executeRecruitingNotesTool(deps.prisma, actor, call.scope.botId, input);
    }),
    internal("recruiting_reminders", async (args, call) => {
      const actor = await actorOf(call);
      return executeRecruitingRemindersTool(
        deps.prisma,
        actor,
        call.scope.botId,
        RecruitingRemindersToolInputSchema.parse(args),
      );
    }),
    // Stores a lookup this run already made.
    internal("recruiting_profiles", async (args, call) => {
      const actor = await actorOf(call);
      try {
        return (await executeRecruitingProfilesTool(
          deps.prisma,
          actor,
          call.operationId,
          RecruitingProfilesToolInputSchema.parse(args),
        )) as ToolOutput;
      } catch (error) {
        if (error instanceof RecruitingProfileError) throw new Error(error.message);
        throw error;
      }
    }),
    // Page, rows and effect commit together in the service's transaction.
    internal("recruiting_shortlist", async (args, call) => {
      const actor = await actorOf(call);
      const request = asRequest(args);
      return withEffect(
        call,
        "recruiting_shortlist",
        request,
        async (effect) =>
          (await executeNativeRecruitingShortlist(
            deps.prisma,
            actor,
            {
              runId: call.operationId,
              threadId: call.scope.threadId,
              botId: call.scope.botId,
              effectId: effect.effectId,
              effectRequest: effect.request,
            },
            args,
          )) as ToolOutput,
        { atomic: deps.prisma },
      );
    }),
    internal("recruiting_crm_target", async (args, call) => {
      const actor = await actorOf(call);
      const input = RecruitingCrmTargetToolInputSchema.parse(args);
      if (input.operation === "read")
        return getRecruitingCrmTarget(deps.prisma, actor, {
          runId: call.operationId,
          roleId: input.roleId,
        });
      // A bot can keep reading its CRM destination with binding turned off.
      if (disabled.has("recruiting_crm_bind"))
        throw new Error("This tool is disabled for this bot.");
      // The binding and its receipt commit together in the service's transaction.
      return withEffect(
        call,
        "recruiting_crm_target",
        asRequest(args),
        async (effect) =>
          (await executeRecruitingCrmBinding(
            deps.prisma,
            actor,
            {
              runId: call.operationId,
              threadId: call.scope.threadId,
              botId: call.scope.botId,
              effectId: effect.effectId,
              effectRequest: effect.request,
            },
            input,
          )) as ToolOutput,
        { atomic: deps.prisma },
      );
    }),
  ];
}
