import { agentRequestProgress } from "@rakazo/contracts";
import type { JsonValue } from "@earendil-works/pi-agent-core";
import { fillRecruitingRoleArgs } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { startOpeningSearchAfterSave } from "../../../recruiting/search/opening-search.js";
import {
  executeRecruitingRoleTool,
  normalizeRecruitingRoleArgs,
  repairedRoleSave,
  runMessageCitation,
} from "../../../recruiting-tools.js";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../contract.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "./errors.js";
import type { RecruitingToolDeps, RecruitingTurn } from "./turn.js";
import { loadTurn } from "./turn.js";

/** The role save's arguments as the executor completed them before the call (applyToolNow). */
export async function filledRoleArgs(
  deps: Pick<RecruitingToolDeps, "prisma">,
  turn: RecruitingTurn,
  given: Record<string, unknown>,
  now = new Date().toISOString(),
): Promise<Record<string, unknown>> {
  const args = normalizeRecruitingRoleArgs(
    given,
    now,
    await runMessageCitation(deps.prisma, turn.run.sourceMessageId, turn.turnMessage),
  );
  if (args.operation === "read") return args;
  return fillRecruitingRoleArgs(deps.prisma, turn.actor, { threadId: turn.thread.id }, args);
}

/** recruiting_role: the executor's case (applyToolNow and `executeRole`), moved. */
export function roleTool(
  deps: RecruitingToolDeps,
  dispatchSearch?: (args: Record<string, unknown>, call: ToolCall) => Promise<ToolOutput>,
): ActionToolDefinition {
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
        sourceMessageId: turn.run.sourceMessageId,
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
    const { status, workspace, source, changed, alreadyFound, progress, needingRecheck, countedLacking } =
      saved;
    return {
      status,
      workspace,
      source,
      changed,
      ...(alreadyFound ? { alreadyFound } : {}),
      ...(progress ? { progress: agentRequestProgress(progress) } : {}),
      ...(needingRecheck ? { needingRecheck } : {}),
      ...(countedLacking ? { countedLacking } : {}),
    } as ToolOutput;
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
      const args = await filledRoleArgs(deps, turn, given);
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
          async (effect) => result(await execute(call, turn, saveArgs, effect)),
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
      // Only the saved requirements fulfill an opening request. Reads and unrelated edits do
      // not dispatch; missing authorization and prior searches are checked from current records.
      if (
        dispatchSearch &&
        saved &&
        typeof saved === "object" &&
        !Array.isArray(saved) &&
        "changed" in saved &&
        saved.changed === true &&
        (args.operation === "update" || args.operation === "revise") &&
        (args.criteria !== undefined || args.brief !== undefined) &&
        turn.thread.activeRecruitingRoleId
      ) {
        try {
          const firstSearch = await startOpeningSearchAfterSave(
            deps.prisma,
            call,
            turn.thread.activeRecruitingRoleId,
            turn.run.sourceMessageId,
            dispatchSearch,
          );
          if (firstSearch !== undefined) return { ...saved, firstSearch };
        } catch (error) {
          // The requirements are already committed. Preserve them and expose the dispatch
          // outcome as a separate fact; never claim that a refused or uncertain search ran.
          return {
            ...saved,
            firstSearch: {
              error: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }
      return saved;
    },
  };
}
