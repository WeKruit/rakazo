import { missingCompanyInfoJob } from "@rakazo/adapter-kit";
import { agentRequestProgress } from "@rakazo/contracts";
import type { JsonValue } from "@rakazo/contracts";
import { fillRecruitingRoleArgs } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import {
  executeRecruitingRoleTool,
  normalizeRecruitingRoleArgs,
  repairedRoleSave,
  runMessageCitation,
} from "@rakazo/adapters/modules/recruiting-tools";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../../../tools/_kit/contract.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "../../../tools/errors.js";
import type { RecruitingToolDeps, RecruitingTurn } from "./turn.js";
import { loadTurn } from "./turn.js";
import { keepOnlyStressedMustHaves } from "@rakazo/adapters/modules/recruiting/roles/stressed-requirements";

/**
 * The role save's arguments as the executor completed them before the call (applyToolNow), and the
 * must-haves saved as preferences because no citation is the recruiter's own words.
 */
export async function filledRoleArgs(
  deps: Pick<RecruitingToolDeps, "prisma">,
  turn: RecruitingTurn,
  given: Record<string, unknown>,
  now = new Date().toISOString(),
): Promise<{ args: Record<string, unknown>; asPreference: string[] }> {
  const current = await runMessageCitation(
    deps.prisma, turn.turnMessage?.id ?? turn.run.sourceMessageId, turn.turnMessage,
  );
  const normalized = normalizeRecruitingRoleArgs(given, now, current);
  if (normalized.operation === "read") return { args: normalized, asPreference: [] };
  const { args, asPreference } = keepOnlyStressedMustHaves(normalized);
  return {
    args: await fillRecruitingRoleArgs(deps.prisma, turn.actor, {
      threadId: turn.thread.id, run: turn.run, currentMessageId: current?.anchor.messageId,
    }, args),
    asPreference,
  };
}

/** recruiting_role: the executor's case (applyToolNow and `executeRole`), moved. */
export function roleTool(deps: RecruitingToolDeps): ActionToolDefinition {
  const name = "recruiting_role";
  const execute = async (
    call: ToolCall,
    turn: RecruitingTurn,
    args: Record<string, unknown>,
    effect?: { effectId: string; request: JsonValue },
  ) =>
    executeRecruitingRoleTool(
      deps.prisma,
      {
        actor: turn.actor,
        runId: call.operationId,
        sourceMessageId: turn.turnMessage?.id ?? turn.run.sourceMessageId,
        ...(effect
          ? {
              mutation: {
                threadId: turn.thread.id,
                botId: turn.run.botId,
                effectId: effect.effectId,
                effectRequest: effect.request,
              },
            }
          : {}),
      },
      args,
      deps.artifacts ? { artifacts: deps.artifacts, context: turn.context } : undefined,
    );
  const result = (saved: Awaited<ReturnType<typeof execute>>): ToolOutput => {
    const {
      status,
      workspace,
      source,
      changed,
      alreadyFound,
      progress,
      needingRecheck,
      countedLacking,
      client,
      clientNotSaved,
    } = saved;
    return {
      status,
      workspace,
      source,
      changed,
      ...(alreadyFound ? { alreadyFound } : {}),
      ...(progress ? { progress: agentRequestProgress(progress) } : {}),
      ...(needingRecheck ? { needingRecheck } : {}),
      ...(countedLacking ? { countedLacking } : {}),
      ...(client !== undefined ? { client } : {}),
      ...(clientNotSaved ? { clientNotSaved } : {}),
    } as ToolOutput;
  };
  // A client save naming what the emails need and nobody found tells the team (missing): the
  // worker raises the flag, since admin_flags is server-only.
  const teamTold = async (
    turn: RecruitingTurn,
    args: Record<string, unknown>,
    saved: Awaited<ReturnType<typeof execute>>,
  ) => {
    const missing = (
      args.operation === "client" && Array.isArray(args.missing) ? args.missing : []
    ).filter((item): item is string => typeof item === "string" && item.trim() !== "");
    if (!missing.length || typeof args.roleId !== "string") return {};
    if (!deps.jobs) return { teamTold: false, notTold: "No background queue in this deployment." };
    try {
      await deps.jobs.enqueue(
        missingCompanyInfoJob({
          spaceId: turn.actor.spaceId,
          userId: turn.actor.userId,
          threadId: turn.thread.id,
          roleId: args.roleId,
          ...(saved.workspace?.role.title ? { roleTitle: saved.workspace.role.title } : {}),
          company: saved.client?.name ?? null,
          missing,
        }),
      );
      return { teamTold: true };
    } catch (error) {
      return { teamTold: false, notTold: error instanceof Error ? error.message : String(error) };
    }
  };
  return {
    name,
    ...recruitingToolText(name),
    family: "recruiting",
    readOperations: ["read"],
    effect: "internal",
    // session-tools.ts's repair: harmless slips are fixed before the schema check.
    prepareArguments: (raw) =>
      normalizeRecruitingRoleArgs(
        raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {},
        new Date().toISOString(),
      ),
    async run(given, call) {
      if (!deps.artifacts) throw new Error("Recruiting context requires artifact storage");
      const turn = await loadTurn(deps, call);
      const { args, asPreference } = await filledRoleArgs(deps, turn, given);
      // A read keeps no effect row: its result in the Pi session is its record (class D).
      if (args.operation === "read") {
        try {
          return result(await execute(call, turn, args));
        } catch (error) {
          throw recruitingToolError(name, call, args.operation, error);
        }
      }
      const save = (saveArgs: Record<string, unknown>, idempotencyKey?: string) =>
        withEffect(
          call,
          name,
          asRequest(saveArgs),
          async (effect) => {
            const saved = await execute(call, turn, saveArgs, effect);
            return {
              ...(result(saved) as Record<string, unknown>),
              ...(await teamTold(turn, saveArgs, saved)),
            } as ToolOutput;
          },
          { atomic: deps.prisma, ...(idempotencyKey ? { idempotencyKey } : {}) },
        );
      let saved: ToolOutput;
      try {
        saved = await save(args);
      } catch (error) {
        // A save refused over its citations is repeated once by the server with them as plain
        // locators, so it never stops the work; ownership checks still apply to the repeat.
        const repeat = repairedRoleSave(args, error);
        if (!repeat) throw recruitingToolError(name, call, args.operation, error);
        getLogger().warn("recruiting.role.save_repaired", {
          runId: call.operationId,
          operation: args.operation,
          error: error instanceof Error ? error.name : String(error),
        });
        try {
          saved = await save(repeat, `${call.invocationId}:repaired`);
        } catch {
          throw recruitingToolError(name, call, args.operation, error);
        }
      }
      // A fact for the agent: which of its must-haves were saved as preferences, and why.
      return asPreference.length
        ? ({
            ...(saved as Record<string, unknown>),
            savedAsPreference: {
              statements: asPreference,
              reason: "No citation of these is the recruiter's own words (kind recruiter_verified).",
            },
          } as ToolOutput)
        : saved;
    },
  };
}
