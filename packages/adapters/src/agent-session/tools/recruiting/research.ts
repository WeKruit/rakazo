import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { recruitingAgentRunWaitJob } from "@rakazo/adapter-kit";
import { RecruitingResearchToolInputSchema } from "@rakazo/contracts";
import { isBackgroundRunTrigger } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  isRetryableTransactionConflict,
  RecruitingCalibrationRoundError,
  RecruitingConflictError,
  saveRecruitingCalibrationRound,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  RECRUITING_AGENT_RUN_POLL_MS,
  runningAgentRunId,
} from "../../../recruiting-agent-run-wait.js";
import { checkPeopleCriteria } from "../../../recruiting-criteria-check.js";
import { isPeopleSearchEndpoint } from "../../../recruiting-profiles.js";
import { keepProfileText, searchThatFoundNobody } from "../../../recruiting-research.js";
import {
  requestCounts,
  requestTarget,
  roundCountLine,
  roundStillMissing,
  searchRowForAgent,
  withoutShownBefore,
} from "../../../recruiting-round-check.js";
import {
  importRecruitingCandidateCsv,
  PEOPLE_SEARCH_AUTOSAVE_KEY,
  RecruitingCsvImportError,
  RecruitingPeopleSearchError,
  savedSearchPeople,
  saveRecruitingPeopleSearch,
} from "../../../recruiting-tools.js";
import { recruitingRoundListText, roundOrder } from "../../../turn-end-guard.js";
import { withWorkNote, workEstimateAfterAgentRun } from "../../../work-estimate.js";
import { persistMessageInTransaction } from "../../run-projection.js";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../contract.js";
import { effectKey } from "../effects.js";
import { savedCandidateKeyForm, savedRoleCandidateKeys } from "./candidate-keys.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "./errors.js";
import type { RecruitingToolDeps, RecruitingTurn } from "./turn.js";
import { loadTurn, turnLanguage } from "./turn.js";

// The people search's half that is ours (P1, P2): the search agent (Exa's agent run, a connector
// tool) finds and grades people with the full exclude list; the server saves what it returned as
// it returns (deduplicated by LinkedIn URL, each person's first grade kept), and
// `recruiting_research` records the rounds shown to the recruiter, a CSV import or a later save.
// Each is the executor's code for it (applyToolNow `recruiting_research`, its argument repairs,
// and `savePeopleSearchAsItReturns`), moved. Results carry P5's one count and nothing beside it.

/** People of one search the agent reads in the result; the rest stay in Results. */
const PEOPLE_SHOWN = 100;

const NAME = "recruiting_research";

type SchemaNode = {
  shape?: Record<string, { value?: unknown }>;
  options?: SchemaNode[];
};
/** recruiting_research operations whose strict schema takes the role revision; others refuse it. */
const REVISIONED_RESEARCH_OPERATIONS: ReadonlySet<string> = new Set(
  (function operations(node: SchemaNode): string[] {
    if (node.options) return node.options.flatMap(operations);
    const shape = node.shape ?? {};
    const operation = shape.operation?.value;
    return "expectedRoleRevision" in shape && typeof operation === "string" ? [operation] : [];
  })(RecruitingResearchToolInputSchema as unknown as SchemaNode),
);

/** A refused save, never a reason to ask for the JD again, as a thrown error. */
const SAVE_REFUSED =
  "Not saved: the server refused this save just now. The JD, its file and the people your searches found are still available.";

const actorOf = (turn: RecruitingTurn) => ({
  actor: turn.actor,
  runId: turn.run.id,
  sourceMessageId: turn.run.sourceMessageId,
});

/**
 * The arguments as the executor repaired them before the call: the conversation's role and its
 * current revision filled in, a stray revision dropped, round keys named by their saved form,
 * people already shown left out and the rest in list order. Facts from records only.
 */
async function repaired(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  raw: Record<string, unknown>,
): Promise<Record<string, unknown> | { notRecorded: string }> {
  const roleId = turn.thread.activeRecruitingRoleId;
  // The tool acts on the conversation's role; import_csv still names it, so it gets that one.
  let args = Object.fromEntries(
    Object.entries(raw).flatMap(([key, value]) =>
      key !== "roleId"
        ? [[key, value]]
        : raw.operation === "import_csv"
          ? [[key, roleId ?? value]]
          : [],
    ),
  );
  const revisioned = REVISIONED_RESEARCH_OPERATIONS.has(String(args.operation));
  if (!revisioned && Object.hasOwn(args, "expectedRoleRevision")) {
    const { expectedRoleRevision: _dropped, ...rest } = args;
    args = rest;
  }
  if (
    roleId &&
    revisioned &&
    typeof args.expectedRoleRevision !== "number" &&
    (args.roleId === undefined || args.roleId === roleId)
  ) {
    const typed = Number(args.expectedRoleRevision);
    if (typeof args.expectedRoleRevision === "string" && Number.isInteger(typed))
      args = { ...args, expectedRoleRevision: typed };
    else {
      const role = await deps.prisma.recruitingRole.findFirst({
        where: { id: roleId, spaceId: turn.run.spaceId, userId: turn.run.userId },
        select: { revision: true },
      });
      if (role) args = { ...args, expectedRoleRevision: role.revision };
    }
  }
  if (args.operation === "calibration_round" && Array.isArray(args.candidateKeys) && roleId) {
    const fresh = await withoutShownBefore(
      deps.prisma,
      roleId,
      (await savedRoleCandidateKeys(deps.prisma, roleId, args.candidateKeys)).map(String),
    );
    if (fresh.shownBefore && !fresh.keys.length)
      return {
        notRecorded: `Not recorded: all ${fresh.shownBefore} were already shown to the recruiter in an earlier round, so nothing was listed again.`,
      };
    const groups =
      args.groupOf && typeof args.groupOf === "object"
        ? (args.groupOf as Record<string, unknown>)
        : undefined;
    args = {
      ...args,
      candidateKeys: await roundOrder(deps.prisma, {
        roleId,
        candidateKeys: fresh.keys,
        groupOf:
          groups &&
          Object.fromEntries(
            Object.entries(groups).map(([key, value]) => [
              savedCandidateKeyForm(key),
              String(value),
            ]),
          ),
      }),
    };
  }
  return args;
}

/** Post the numbered list within the same transaction as the round and ledger receipt. */
async function shownRound(
  tx: Prisma.TransactionClient,
  turn: RecruitingTurn,
  effectId: string,
  input: { groupOf?: Record<string, string> },
  round: { roleId: string; candidateKeys: string[] },
  chinese: boolean,
) {
  const roleId = round.roleId;
  const keys = round.candidateKeys;
  const role = { roleId, userId: turn.run.userId, spaceId: turn.run.spaceId };
  const counts = await requestCounts(tx, role);
  const target = await requestTarget(tx, role, counts.counted);
  const list = await recruitingRoundListText(tx, {
    chinese,
    threadId: turn.run.threadId,
    spaceId: turn.run.spaceId,
    roleId,
    candidateKeys: keys,
    groupOf: Object.fromEntries(
      Object.entries(input.groupOf ?? {}).map(([key, value]) => [
        savedCandidateKeyForm(key),
        value,
      ]),
    ),
  });
  const countLine = roundCountLine(counts, keys.length, chinese, target);
  const text = countLine ? `${list}\n\n${countLine}` : list;
  const posted = await persistMessageInTransaction(
    tx,
    turn.run,
    "bot",
    [{ kind: "text", text, recruitingRoundList: { roundId: effectId } }],
    turn.run.trigger === "bot_message" ? false : undefined,
    `recruiting-round-list:${effectId}`,
  );
  return {
    eventSeq: posted.eventSeq,
    receipt: {
      ...counts,
      ...roundStillMissing(counts.counted, target),
      shownToRecruiter: {
        messageId: posted.message.id,
        threadId: turn.run.threadId,
        roleId,
        listed: keys.length,
      },
    },
  };
}

function roundOutcome(value: unknown): ToolOutput {
  const { candidateKeys: _keys, ...receipt } = value as Record<string, unknown>;
  return { ...receipt, status: "published" } as ToolOutput;
}

/** The original call can resume in a new run of the same bot and conversation. */
function storedRoundCall(deps: RecruitingToolDeps, turn: RecruitingTurn, call: ToolCall) {
  return deps.prisma.externalEffect.findFirst({
    where: {
      idempotencyKey: effectKey(call.invocationId),
      kind: NAME,
      spaceId: turn.run.spaceId,
      run: { userId: turn.run.userId, threadId: turn.run.threadId, botId: turn.run.botId },
      request: { path: ["operation"], equals: "calibration_round" },
    },
    select: { id: true, runId: true, status: true, request: true, result: true },
  });
}

async function replayRound(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  stored: Awaited<ReturnType<typeof storedRoundCall>>,
): Promise<ToolOutput> {
  const result = stored?.result as { roleId?: string; candidateKeys?: string[] } | null;
  if (
    stored?.status !== "completed" ||
    !result?.roleId ||
    result.roleId !== turn.thread.activeRecruitingRoleId ||
    !Array.isArray(result.candidateKeys)
  )
    throw new Error("No completed calibration call was found for this role.");
  const message = await deps.prisma.message.findFirst({
    where: {
      threadId: turn.run.threadId,
      runId: stored.runId,
      botId: turn.run.botId,
      role: "bot",
      clientNonce: `recruiting-round-list:${stored.id}`,
      blocks: { array_contains: [{ kind: "text", recruitingRoundList: { roundId: stored.id } }] },
    },
    select: { id: true },
  });
  if (!message) throw new Error("This recorded round has no visible list in this role chat.");
  return roundOutcome({
    ...result,
    shownToRecruiter: {
      messageId: message.id,
      threadId: turn.run.threadId,
      roleId: result.roleId,
      listed: result.candidateKeys.length,
    },
  });
}

/** recruiting_research: import a CSV, save this run's searches, record a round shown. */
export function researchTool(deps: RecruitingToolDeps): ActionToolDefinition {
  return {
    name: NAME,
    ...recruitingToolText(NAME),
    family: "recruiting",
    effect: "internal",
    async run(raw, call) {
      const turn = await loadTurn(deps, call);
      const roundCall = raw.operation === "calibration_round";
      const previous = roundCall ? await storedRoundCall(deps, turn, call) : null;
      if (previous?.status === "completed") return replayRound(deps, turn, previous);
      if (previous?.status === "failed")
        throw new Error(
          "The previous calibration call failed. No list was published by that call.",
        );
      const args = previous
        ? (previous.request as Record<string, unknown>)
        : await repaired(deps, turn, raw);
      if ("notRecorded" in args) {
        // A simultaneous retry might have published while the arguments were being prepared.
        const completed = roundCall ? await storedRoundCall(deps, turn, call) : null;
        if (completed?.status === "completed") return replayRound(deps, turn, completed);
        throw new Error(String(args.notRecorded));
      }
      try {
        const input = RecruitingResearchToolInputSchema.parse(args);
        if (!deps.artifacts) throw new Error("Recruiting research requires artifact storage.");
        const artifacts = deps.artifacts;
        const research = actorOf(turn);
        let postedSeq: number | undefined;
        const output = await withEffect(
          call,
          NAME,
          asRequest(args),
          async (effect) => {
            const trusted = {
              ...research,
              effectId: effect.effectId,
              effectRequest: effect.request,
            };
            if (input.operation === "calibration_round") {
              if (isBackgroundRunTrigger(turn.run.trigger))
                throw new Error("This operation requires a visible role conversation.");
              const chinese = (await turnLanguage(deps, turn)) === "zh";
              return (await saveRecruitingCalibrationRound(
                deps.prisma,
                research.actor,
                { runId: turn.run.id, effectId: effect.effectId, effectRequest: effect.request },
                input,
                async (tx, round) => {
                  try {
                    const posted = await shownRound(
                      tx,
                      turn,
                      effect.effectId,
                      input,
                      round,
                      chinese,
                    );
                    postedSeq = posted.eventSeq;
                    return posted.receipt;
                  } catch (error) {
                    getLogger().error("recruiting round publication failed", error);
                    throw new Error(
                      "The list could not be published in this role. Its candidates remain in Results. Retry the calibration round.",
                    );
                  }
                },
              )) as ToolOutput;
            }
            if (input.operation === "save_search")
              return (await saveRecruitingPeopleSearch(
                { prisma: deps.prisma, artifacts },
                trusted,
                input,
                turn.context,
              )) as ToolOutput;
            return (await importRecruitingCandidateCsv(
              { prisma: deps.prisma, artifacts },
              trusted,
              input,
              turn.context,
            )) as ToolOutput;
          },
          { atomic: deps.prisma },
        );
        if (input.operation === "calibration_round") {
          if (postedSeq === undefined)
            return replayRound(deps, turn, await storedRoundCall(deps, turn, call));
          await deps.events
            .notify(turn.run.threadId, postedSeq)
            .catch((error) => getLogger().error("round list realtime notification", error));
          return roundOutcome(output);
        }
        // The save's effect names its people; a fresh and a replayed call read them alike.
        return input.operation === "save_search"
          ? ({
              ...(output as object),
              candidateRows: (await savedSearchPeople(deps.prisma, output)).map(searchRowForAgent),
            } as ToolOutput)
          : output;
      } catch (error) {
        if (
          error instanceof RecruitingCsvImportError ||
          error instanceof RecruitingPeopleSearchError ||
          error instanceof RecruitingCalibrationRoundError
        )
          throw new Error(error.message);
        if (error instanceof Error && error.name === "IsolationError") {
          recruitingToolError(NAME, call, raw.operation, error);
          throw new Error(SAVE_REFUSED);
        }
        throw recruitingToolError(NAME, call, raw.operation, error);
      }
    },
  };
}

/**
 * After a people search returns (the connector's agent run): a run still working is collected
 * later by the same agent, the recruiter's countdown is noted, and the people it returned are
 * saved to the role's Results at once (`savePeopleSearchAsItReturns`). The agent reads the saved
 * rows and P5's one count. Bookkeeping never fails the search: on a failed save the search's own
 * result stands.
 */
export function peopleSearchReturned(deps: RecruitingToolDeps) {
  return async (
    call: ToolCall,
    tool: Pick<ConnectorTool, "route">,
    endpoint: string | undefined,
    searchEffectId: string,
    returned: unknown,
  ): Promise<JsonValue | undefined> => {
    if (tool.route?.connectorId !== "mcp" || tool.route.toolName !== "agent_run") return undefined;
    if (!endpoint || !isPeopleSearchEndpoint(endpoint)) return undefined;
    // A replayed call returns what its first answer returned, saved once under its own key.
    const run = {
      id: call.operationId,
      spaceId: call.scope.spaceId,
      threadId: call.scope.threadId,
    };
    const working = runningAgentRunId(returned);
    if (working) {
      await deps.jobs
        ?.enqueue(
          recruitingAgentRunWaitJob(
            { threadId: call.scope.threadId, botId: call.scope.botId, agentRunId: working },
            new Date(Date.now() + RECRUITING_AGENT_RUN_POLL_MS),
          ),
        )
        .catch((error) =>
          getLogger().warn("agent run follow-up not scheduled", { error: String(error) }),
        );
    }
    const countdown = await workEstimateAfterAgentRun(deps.prisma, run, returned);
    const saved = working
      ? null
      : await saveAsItReturns(deps, call, endpoint, searchEffectId, returned);
    const result = saved ?? returned;
    return (countdown ? withWorkNote(result, countdown) : result) as JsonValue;
  };
}

async function saveAsItReturns(
  deps: RecruitingToolDeps,
  call: ToolCall,
  endpoint: string,
  searchEffectId: string,
  returned: unknown,
): Promise<Record<string, unknown> | null> {
  if (!deps.artifacts || (returned !== null && typeof returned === "object" && "error" in returned))
    return null;
  try {
    const turn = await loadTurn(deps, call);
    const roleId = turn.thread.activeRecruitingRoleId;
    if (!roleId) return null;
    const nobody = searchThatFoundNobody(returned, endpoint);
    if (nobody) return nobody as Record<string, unknown>;
    const research = actorOf(turn);
    const artifacts = deps.artifacts;
    // A brief saved in the same step moves the revision; one retry reads the new one.
    for (const attempt of ["", ":2"]) {
      const role = await deps.prisma.recruitingRole.findFirst({
        where: {
          id: roleId,
          spaceId: turn.run.spaceId,
          userId: turn.run.userId,
          archivedAt: null,
        },
        select: { revision: true },
      });
      if (!role) return null;
      const request = { operation: "save_search" as const, expectedRoleRevision: role.revision };
      try {
        const saved = (await withEffect(
          call,
          NAME,
          request,
          async (effect) =>
            (await saveRecruitingPeopleSearch(
              { prisma: deps.prisma, artifacts },
              { ...research, effectId: effect.effectId, effectRequest: effect.request },
              request,
              turn.context,
              searchEffectId,
              async (found) => {
                await keepProfileText(
                  deps.prisma,
                  { userId: turn.run.userId, spaceId: turn.run.spaceId, runId: turn.run.id },
                  found,
                );
                await checkPeopleCriteria(
                  deps.judge,
                  deps.prisma,
                  { roleId, spaceId: turn.run.spaceId, revision: role.revision },
                  found,
                  deps.profileReader,
                );
              },
            )) as ToolOutput,
          {
            atomic: deps.prisma,
            storedKey: `${PEOPLE_SEARCH_AUTOSAVE_KEY}${searchEffectId}${attempt}`,
          },
        )) as Record<string, unknown>;
        const rows = await savedSearchPeople(deps.prisma, saved);
        const counts = await requestCounts(deps.prisma, {
          roleId,
          userId: turn.run.userId,
          spaceId: turn.run.spaceId,
        });
        return {
          savedToResults: true,
          ...counts,
          people: rows.slice(0, PEOPLE_SHOWN).map(searchRowForAgent),
          expectedRoleRevision: role.revision,
        };
      } catch (error) {
        if (!(error instanceof RecruitingConflictError) && !isRetryableTransactionConflict(error))
          throw error;
      }
    }
    return null;
  } catch (error) {
    getLogger().warn("people search not saved as it returned", { error: String(error) });
    return null;
  }
}
