import type { JsonValue } from "@earendil-works/pi-agent-core";
import { fillRecruitingRoleArgs } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { checkUnjudgedPeople } from "../../../recruiting-criteria-check.js";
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
import { loadTurn, turnText } from "./turn.js";

/** The role save's arguments as the executor completed them before the call (applyToolNow). */
export async function filledRoleArgs(
  deps: Pick<RecruitingToolDeps, "prisma">,
  turn: RecruitingTurn,
  given: Record<string, unknown>,
  now = new Date().toISOString(),
): Promise<Record<string, unknown>> {
  let args = normalizeRecruitingRoleArgs(
    given,
    now,
    await runMessageCitation(deps.prisma, turn.run.sourceMessageId, turn.turnMessage),
  );
  if (args.operation === "read") return args;
  // A brief save that names no intent acts on this turn's message.
  const quote = (args.intent as { quote?: unknown } | undefined)?.quote;
  const text = turnText(turn);
  if (args.operation === "update" && text && !(typeof quote === "string" && quote))
    args = { ...args, intent: { basis: "direct", quote: text } };
  return fillRecruitingRoleArgs(deps.prisma, turn.actor, { threadId: turn.thread.id }, args);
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
    const { status, workspace, source, changed, alreadyFound } = saved;
    return {
      status,
      workspace,
      source,
      changed,
      ...(alreadyFound ? { alreadyFound } : {}),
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
      // People saved before these requirements existed are judged on them now, beside the turn
      // (P3): nothing waits for it.
      const savedRole = (saved as { workspace?: { role?: { id?: unknown } } | null }).workspace
        ?.role?.id;
      if (typeof savedRole === "string")
        void checkUnjudgedPeople(
          deps.judge,
          deps.prisma,
          { roleId: savedRole, spaceId: call.scope.spaceId },
          deps.profileReader,
        );
      return saved;
    },
  };
}
