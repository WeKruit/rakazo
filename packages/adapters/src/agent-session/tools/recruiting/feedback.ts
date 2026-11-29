import { RecruitingFeedbackInputSchema } from "@rakazo/contracts";
import {
  IsolationError,
  RecruitingCalibrationRoundError,
  RecruitingConflictError,
} from "@rakazo/db";
import type { ZodError } from "zod";
import { sanitizeConnectorError } from "../../../connector-safety.js";
// The executor's argument filling for this tool, used as it is; the delete PR (workstream D)
// moves these functions next to this file when executor.ts goes.
import {
  feedbackSaveRefused,
  filledRecruitingFeedbackArgs,
  recruitingFeedbackRole,
} from "../../../executor.js";
import {
  executeRecruitingFeedback,
  RecruitingFeedbackValidationError,
  recruitingFeedbackInputError,
} from "../../../recruiting-feedback.js";
import type { ActionToolDefinition, ToolOutput } from "../contract.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { logRefusal, RecruitingToolConflict } from "./errors.js";
import type { RecruitingToolDeps } from "./turn.js";
import { loadTurn } from "./turn.js";

/** session-tools.ts's repair for this tool: the server fills sources and names the people. */
export function prepareFeedbackArguments(raw: unknown): Record<string, unknown> {
  const args = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const { candidateKeys, ...rest } = args;
  return {
    ...rest,
    sourceRefs: Array.isArray(args.sourceRefs) ? args.sourceRefs : [],
    ...(typeof candidateKeys === "string"
      ? { candidateKeys: [candidateKeys] }
      : Array.isArray(candidateKeys) && candidateKeys.length
        ? { candidateKeys }
        : {}),
  };
}

const CANDIDATE_DECISIONS = new Set(["hold", "pass", "resume"]);

/** recruiting_feedback: the executor's case (applyToolNow), moved. */
export function feedbackTool(deps: RecruitingToolDeps): ActionToolDefinition {
  const name = "recruiting_feedback";
  return {
    name,
    ...recruitingToolText(name),
    family: "recruiting",
    effect: "internal",
    prepareArguments: prepareFeedbackArguments,
    async run(given, call) {
      const turn = await loadTurn(deps, call);
      let args = given;
      let argsError: string | undefined;
      // The server fills what it knows about the conversation's role and names a person the
      // recruiter mentioned by their saved key, so feedback saves on the first call.
      const roleId = await recruitingFeedbackRole(deps.prisma, {
        activeRoleId: turn.thread.activeRecruitingRoleId,
        spaceId: turn.run.spaceId,
        userId: turn.run.userId,
        args,
      });
      if (roleId) {
        const filled = await filledRecruitingFeedbackArgs(deps.prisma, roleId, args);
        args = filled.args;
        argsError = filled.error;
      }
      if (argsError) throw new Error(argsError);
      // A hold, pass or resume is the recruiter's decision on people: its record and receipt
      // commit together (executeNativeRecruitingCandidateDecision).
      const decision =
        args.target === "candidate" && CANDIDATE_DECISIONS.has(String(args.operation));
      if (decision) {
        const parsed = RecruitingFeedbackInputSchema.safeParse(args);
        if (!parsed.success) throw new Error(recruitingFeedbackInputError(parsed.error));
        // An inferred decision is not the recruiter's; it is not recorded.
        if (parsed.data.intent.basis === "inferred") return { status: "needs_clarification" };
      }
      const save = async (effect: { effectId: string; request: unknown }): Promise<ToolOutput> => {
        try {
          return (await executeRecruitingFeedback(
            { prisma: deps.prisma },
            {
              actor: turn.actor,
              runId: call.operationId,
              sourceMessageId: turn.run.sourceMessageId,
            },
            args,
            turn.context,
            decision
              ? {
                  mutation: {
                    effectId: effect.effectId,
                    effectRequest: effect.request,
                    threadId: turn.thread.id,
                  },
                }
              : undefined,
          )) as unknown as ToolOutput;
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          logRefusal(name, call, args.operation, error);
          if (error instanceof IsolationError) throw new Error(feedbackSaveRefused(error));
          if (error instanceof RecruitingConflictError)
            throw new RecruitingToolConflict(error.message, error.currentRevision);
          if (error.name === "ZodError")
            throw new Error(recruitingFeedbackInputError(error as unknown as ZodError));
          if (
            error instanceof RecruitingFeedbackValidationError ||
            error instanceof RecruitingCalibrationRoundError
          )
            throw new Error(sanitizeConnectorError(error));
          throw error;
        }
      };
      return withEffect(call, name, asRequest(args), save, decision ? { atomic: deps.prisma } : {});
    },
  };
}
