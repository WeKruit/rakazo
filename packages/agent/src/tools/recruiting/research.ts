import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { ArtifactStore, ConnectorTool } from "@rakazo/adapter-kit";
import {
  recruitingAgentRunWaitJob,
  recruitingQuickSearchJob,
  recruitingSuppliedPeopleJob,
} from "@rakazo/adapter-kit";
import { RecruitingRequestProgressSchema, RecruitingResearchToolInputSchema, recruitingSearchBudgetStatus } from "@rakazo/contracts";
import { isBackgroundRunTrigger } from "@rakazo/core";
import type { Prisma } from "@rakazo/db"
import type { PlannedCalibrationRound } from "@rakazo/domain/roles";
import { RecruitingCalibrationRoundError, saveRecruiterSuppliedContact, saveRecruitingCalibrationRound, saveRoleSearchTarget } from "@rakazo/domain/roles"
import { RecruitingDiscoveryDeferred, readRecruitingAssessments, roleDiscoveryGate } from "@rakazo/domain/search";
import { getLogger } from "@rakazo/logging";
import { readRoleState } from "@rakazo/adapters/modules/recruiting/candidates/candidate-page";
import { isPeopleSearchEndpoint } from "@rakazo/adapters/modules/recruiting/candidates/profiles";
import { ExaRunBinding } from "@rakazo/adapters/modules/recruiting/search/exa-evidence";
import { mcpObject, searchThatFoundNobody } from "@rakazo/adapters/modules/recruiting/search/research";
import {
  requestCounts,
  searchRowForAgent,
  withoutShownBefore,
} from "@rakazo/adapters/modules/recruiting/search/round-check";
import { registerSearchExclusions } from "@rakazo/adapters/modules/recruiting/search/source-exclusions";
import {
  observedRecruitingResults,
  saveReturnedPeopleReceipt,
  settleRecruitingSearchReceipt,
} from "@rakazo/adapters/modules/recruiting/search/terminal-collection";
import {
  RECRUITING_AGENT_RUN_POLL_MS,
  runningAgentRunId,
} from "@rakazo/adapters/modules/recruiting-agent-run-wait";
import {
  importRecruitingCandidateCsv,
  RecruitingCsvImportError,
  RecruitingPeopleSearchError,
  savedSearchPeople,
  saveRecruitingPeopleSearch,
} from "@rakazo/adapters/modules/recruiting-tools";
import { recruitingRoundDelivery, roundOrder } from "@rakazo/adapters/modules/turn-end-guard";
import { withWorkNote, workEstimateAfterAgentRun } from "@rakazo/adapters/modules/work-estimate";
import { persistMessageInTransaction } from "../../runtime/run-projection.js";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../../../tools/_kit/contract.js";
import { effectKey } from "../../../tools/_kit/effects.js";
import { savedCandidateKeyForm } from "./candidate-keys.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "../../../tools/errors.js";
import { feedbackTool, prepareFeedbackArguments } from "./feedback.js";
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
      key !== "roleId" || raw.operation === "propose_search_budget"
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
  if (
    args.operation === "calibration_round" &&
    Array.isArray(args.candidateKeys) &&
    args.candidateKeys.every((key) => typeof key === "string") &&
    roleId
  ) {
    const fresh = await withoutShownBefore(
      deps.prisma,
      roleId,
      args.candidateKeys.map(savedCandidateKeyForm),
    );
    if (fresh.shownBefore && !fresh.keys.length)
      return {
        notRecorded: `Not recorded: all ${fresh.shownBefore} were already shown to the recruiter, in ${fresh.shownIn.map(({ round, at }) => `round ${round} (posted ${at})`).join(", ")}, so nothing was listed again.`,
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

/** The round's list text, built before the round's rows are locked. The spreadsheet is built
 * from the same records when the recruiter downloads it (recruitingRoundCsv). */
async function preparedRound(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  input: { groupOf?: Record<string, string> },
  round: PlannedCalibrationRound,
  chinese: boolean,
) {
  const delivery = await recruitingRoundDelivery(deps.prisma, {
    roleTitle: round.roleTitle,
    round: round.round,
    chinese,
    qualifications: round.qualifications,
    threadId: turn.run.threadId,
    spaceId: turn.run.spaceId,
    roleId: round.roleId,
    candidateKeys: round.candidateKeys,
    groupOf: Object.fromEntries(
      Object.entries(input.groupOf ?? {}).map(([key, value]) => [
        savedCandidateKeyForm(key),
        value,
      ]),
    ),
  });
  return { text: delivery.text };
}

/** Post the numbered list within the same transaction as the round and ledger receipt. */
async function shownRound(
  tx: Prisma.TransactionClient,
  turn: RecruitingTurn,
  effectId: string,
  round: PlannedCalibrationRound,
  prepared: Awaited<ReturnType<typeof preparedRound>>,
) {
  // No count under the list or in the receipt: the role's count is request_state's alone (a count
  // written into the chat or a receipt went stale as later checks landed, and agents read it back
  // over the live count; big-ask plays 12-08: 45 vs 81).
  const posted = await persistMessageInTransaction(
    tx,
    turn.run,
    "bot",
    [{ kind: "text", text: prepared.text, recruitingRoundList: { roundId: effectId } }],
    turn.run.trigger === "bot_message" ? false : undefined,
    `recruiting-round-list:${effectId}`,
  );
  return {
    eventSeq: posted.eventSeq,
    receipt: {
      shownToRecruiter: {
        messageId: posted.message.id,
        threadId: turn.run.threadId,
        roleId: round.roleId,
        listed: round.candidateKeys.length,
      },
    },
  };
}

function roundOutcome(value: unknown, request?: RequestAfterList | null): ToolOutput {
  const { candidateKeys: _keys, ...receipt } = value as Record<string, unknown>;
  // Not while the first ten await review: the search waits for it (12-16: the result said sourcing
  // was authorized while the next list was refused for the review).
  const open =
    request &&
    !request.stopped &&
    !request.searching &&
    !request.awaitingFirstTenReview &&
    (request.remaining ?? 0) > 0;
  return {
    ...receipt,
    ...(request ? { requestAfterList: request } : {}),
    ...(open
      ? { requestAuthorized: "The recruiter asked for this request's target, which authorizes sourcing until it is met; it is not met and no search is running." }
      : {}),
    status: "published",
    // Facts only (round AN scarce: "End here" ended the turn with "do you want me to continue?"
    // while the request was open and nothing searched; what to do next is the skills' call).
    chatDelivery: "The recruiter can already see this round’s roster, evidence, progress and CSV in this conversation.",
  } as ToolOutput;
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

type RequestAfterList = {
  target: number | null;
  counted: number;
  remaining: number | null;
  searching: boolean;
  stopped: boolean;
  shownInChat: number;
  countedUnconfirmed: number;
  qualifyingNotShownInChat: number;
  countedLacking?: Record<string, number>;
  awaitingFirstTenReview?: true;
  listRoomBeforeReview?: number;
};

async function requestAfterList(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
): Promise<RequestAfterList | null> {
  const roleId = turn.thread.activeRecruitingRoleId;
  const state = roleId
    ? await readRoleState(deps.prisma, turn.run, roleId).catch(() => null)
    : null;
  return (
    state && {
      target: state.target,
      counted: state.counted,
      remaining: state.remaining,
      searching: state.searching,
      stopped: state.stopped,
      // Stage 12-16 (gap board S20): the role posted the list that took the chat to 10, then told
      // the recruiter "shown you 8" from its run-start read; the receipt states the chat as it stands.
      shownInChat: state.people.shownInChat,
      // Stage 12-16 o1: after a list of 2 with one must-have open for one person, the role wrote
      // "neither has been confirmed"; the receipt now states the counts the records hold.
      countedUnconfirmed: state.people.countedUnconfirmed,
      // Stage 5989036d: "eight more are in Results" from the run-start read, three after this list.
      qualifyingNotShownInChat: state.people.qualifyingNotShownInChat,
      ...(state.people.countedLacking ? { countedLacking: state.people.countedLacking } : {}),
      ...(state.awaitingFirstTenReview ? { awaitingFirstTenReview: true as const } : {}),
      ...(state.listRoomBeforeReview !== undefined
        ? { listRoomBeforeReview: state.listRoomBeforeReview }
        : {}),
    }
  );
}

async function replayRound(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  stored: Awaited<ReturnType<typeof storedRoundCall>>,
  request: RequestAfterList | null,
): Promise<ToolOutput> {
  const result = stored?.result as {
    roleId?: string;
    status?: string;
    candidateKeys?: string[];
  } | null;
  if (
    stored?.status !== "completed" ||
    !result?.roleId ||
    result.roleId !== turn.thread.activeRecruitingRoleId
  )
    throw new Error("No completed calibration call was found for this role.");
  if (result.status === "results_only")
    return { status: result.status, roleId: result.roleId, requestAfterList: request };
  if (!Array.isArray(result.candidateKeys))
    throw new Error("No completed calibration call was found for this role.");
  const message = await deps.prisma.message.findFirst({
    where: {
      threadId: turn.run.threadId,
      runId: stored.runId,
      botId: turn.run.botId,
      role: "bot",
      clientNonce: `recruiting-round-list:${stored.id}`,
      blocks: {
        array_contains: [{ kind: "text", recruitingRoundList: { roundId: stored.id } }],
      },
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
  }, request);
}

async function savedRowsForAgent(deps: RecruitingToolDeps, roleId: string | null, output: unknown) {
  const rows = await savedSearchPeople(deps.prisma, output);
  const keys = rows.flatMap((row) =>
    typeof row.candidateKey === "string" ? [row.candidateKey] : [],
  );
  const assessments = roleId
    ? await readRecruitingAssessments(deps.prisma, roleId, keys)
    : new Map();
  return rows.map((row) => {
    const current = assessments.get(String(row.candidateKey));
    return searchRowForAgent({
      ...row,
      requirements_assessment:
        current?.sourceUrls !== undefined
          ? current.summary
          : "Not checked - awaiting cited evidence for the current requirements",
      ...(current?.sourceUrls?.length
        ? { requirementFindings: current.criteria, sourceUrls: current.sourceUrls }
        : {}),
    });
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
      if (previous?.status === "completed")
        return replayRound(deps, turn, previous, await requestAfterList(deps, turn));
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
        if (completed?.status === "completed")
          return replayRound(deps, turn, completed, await requestAfterList(deps, turn));
        throw new Error(String(args.notRecorded));
      }
      try {
        const input = RecruitingResearchToolInputSchema.parse(args);
        if (
          input.operation === "set_search_target" ||
          input.operation === "resume_search" ||
          input.operation === "set_search_budget" ||
          input.operation === "propose_search_budget"
        ) {
          const output = await withEffect(
            call,
            NAME,
            asRequest(args),
            async (effect) =>
              (await saveRoleSearchTarget(
                deps.prisma,
                turn.actor,
                turn.run.id,
                effect.effectId,
                input,
              )) as ToolOutput,
            { atomic: deps.prisma },
          );
          if (
            input.operation === "propose_search_budget" &&
            output &&
            typeof output === "object" &&
            "eventSeq" in output &&
            typeof output.eventSeq === "number"
          )
            await deps.events
              .notify(turn.run.threadId, output.eventSeq)
              .catch((error) => getLogger().error("budget question realtime notification", error));
          if (input.operation === "set_search_target" || input.operation === "resume_search") {
            const progress = RecruitingRequestProgressSchema.safeParse(output);
            if (progress.success) {
              const { searchBudget, ...facts } = progress.data;
              // The same admission check a discovery run meets, read now, so the saved request
              // says what a search is still waiting on (simulated 2026-12-05: a "five more" turn
              // spent a refused run before recording the round's acceptance).
              let discoveryWaitsOn: string | undefined;
              let savedFacts: Record<string, unknown> | undefined;
              const roleId = turn.thread.activeRecruitingRoleId;
              if (roleId)
                await roleDiscoveryGate(deps.prisma, {
                  userId: turn.run.userId,
                  spaceId: turn.run.spaceId,
                  roleId,
                }).then(
                  (gate) => (savedFacts = gate.savedFacts),
                  (error: unknown) => {
                    if (error instanceof RecruitingDiscoveryDeferred) discoveryWaitsOn = error.message;
                  },
                );
              return {
                ...facts,
                budgetStatus: recruitingSearchBudgetStatus(searchBudget),
                ...(savedFacts ? { inResults: savedFacts } : {}),
                ...(discoveryWaitsOn ? { discoveryWaitsOn } : {}),
              };
            }
          }
          return output;
        }
        if (input.operation === "save_contact") {
          let savedEffectId: string | undefined;
          const output = await withEffect(
            call,
            NAME,
            asRequest(args),
            async (effect) => {
              savedEffectId = effect.effectId;
              return (await saveRecruiterSuppliedContact(
                deps.prisma,
                turn.actor,
                turn.run.id,
                effect.effectId,
                input,
              )) as ToolOutput;
            },
            { atomic: deps.prisma },
          );
          return input.linkedinUrl ? withSuppliedProfiles(deps, call, savedEffectId, output) : output;
        }
        if (!deps.artifacts) throw new Error("Recruiting research requires artifact storage.");
        const artifacts = deps.artifacts;
        if (input.operation === "set_exclusion_sources") {
          const registered = await withEffect(call, NAME, asRequest(args), async () =>
            registerSearchExclusions(deps.prisma, artifacts, turn, input));
          const { candidateKeys, ...receipt } = registered as Awaited<ReturnType<typeof registerSearchExclusions>>;
          return { ...receipt, excludedProfiles: candidateKeys.length };
        }
        const research = actorOf(turn);
        let postedSeq: number | undefined;
        let importEffectId: string | undefined;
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
              const chinese = (input.replyLanguage ?? await turnLanguage(deps, turn)) === "zh";
              return (await saveRecruitingCalibrationRound(
                deps.prisma,
                research.actor,
                {
                  runId: turn.run.id,
                  effectId: effect.effectId,
                  effectRequest: effect.request,
                },
                input,
                (round) => preparedRound(deps, turn, input, round, chinese),
                async (tx, round, prepared) => {
                  try {
                    const posted = await shownRound(tx, turn, effect.effectId, round, prepared);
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
                {
                  prisma: deps.prisma,
                  artifacts,
                  jobs: deps.jobs,
                  observedPage: async (id, binding) => {
                    const page = await observedRecruitingResults(
                      { prisma: deps.prisma, artifacts, jobs: deps.jobs },
                      id,
                      turn.run,
                    );
                    if (page.state !== "saved") return null;
                    await deps.prisma.$transaction((tx) =>
                      settleRecruitingSearchReceipt(tx, call.scope, binding, id, true),
                    );
                    return page.output;
                  },
                },
                trusted,
                input,
                turn.context,
              )) as ToolOutput;
            importEffectId = effect.effectId;
            return (await importRecruitingCandidateCsv(
              { prisma: deps.prisma, artifacts },
              trusted,
              input,
              turn.context,
            )) as ToolOutput;
          },
          { atomic: deps.prisma },
        );
        if (input.operation === "import_csv" && input.mapping.linkedinUrl)
          return withSuppliedProfiles(deps, call, importEffectId, output);
        if (input.operation === "calibration_round") {
          if (postedSeq !== undefined)
            await deps.events
              .notify(turn.run.threadId, postedSeq)
              .catch((error) => getLogger().error("round list realtime notification", error));
          // The request as the list leaves it, on a first call and on its retry alike (round AN
          // scarce, AP backend: a search ended while the first ten filled, and the role asked
          // "shall I continue?" before the open request's continuation notice arrived; 12-16: a
          // retried call came back without it).
          const request = await requestAfterList(deps, turn);
          return postedSeq === undefined
            ? replayRound(deps, turn, await storedRoundCall(deps, turn, call), request)
            : roundOutcome(output, request);
        }
        // The save's effect names its people; a fresh and a replayed call read them alike.
        return input.operation === "save_search"
          ? ({
              ...(output as object),
              candidateRows: await savedRowsForAgent(
                deps,
                turn.thread.activeRecruitingRoleId,
                output,
              ),
            } as ToolOutput)
          : output;
      } catch (error) {
        if (
          error instanceof RecruitingCsvImportError ||
          error instanceof RecruitingPeopleSearchError ||
          error instanceof RecruitingCalibrationRoundError
        )
          throw new Error(error.message);
        // A refusal states its own reason, as every recruiting tool's does (round J 12-09: a
        // generic "the server refused this save" hid "needs the recruiter's own message" and
        // the role repeated the wording to the recruiter).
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
    let backgroundCollection = false;
    if (working) {
      await deps.jobs
        ?.enqueue(
          recruitingAgentRunWaitJob(
            { threadId: call.scope.threadId, botId: call.scope.botId, agentRunId: working },
            new Date(Date.now() + RECRUITING_AGENT_RUN_POLL_MS),
          ),
        )
        .then(() => {
          backgroundCollection = true;
        })
        .catch((error) =>
          getLogger().warn("agent run follow-up not scheduled", { error: String(error) }),
        );
    }
    const countdown = await workEstimateAfterAgentRun(deps.prisma, run, returned);
    const saved = working
      ? null
      : await saveAsItReturns(deps, call, endpoint, searchEffectId, returned);
    const binding = ExaRunBinding.safeParse(
      (returned as { recruitingSearchBinding?: unknown } | null)?.recruitingSearchBinding,
    ).data;
    // A started discovery gets the quick people search beside it (quick-search.ts).
    if (working && binding?.requestId && !binding.candidateKeys.length)
      await deps.jobs
        ?.enqueue(
          recruitingQuickSearchJob({
            threadId: call.scope.threadId,
            botId: call.scope.botId,
            creationEffectId: searchEffectId,
          }),
        )
        .catch((error) =>
          getLogger().warn("quick people search not scheduled", { error: String(error) }),
        );
    const status = mcpObject(returned)?.status;
    if (
      binding &&
      (status === "failed" || status === "cancelled" || (status === "completed" && saved))
    ) {
      await deps.prisma.$transaction((tx) =>
        settleRecruitingSearchReceipt(
          tx,
          call.scope,
          binding,
          searchEffectId,
          status === "completed",
        ),
      );
    }
    const publicRun = working ? { content: [{ type: "text", text: JSON.stringify({ id: working, status }) }] } : returned;
    const result =
      backgroundCollection && publicRun && typeof publicRun === "object"
        ? {
            ...publicRun,
            backgroundCollection:
              "The worker is already watching this search. It saves the results and notifies this role automatically. No routine or reminder is needed.",
          }
        : (saved ?? publicRun);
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
    const services = { prisma: deps.prisma, artifacts: deps.artifacts, jobs: deps.jobs };
    const bound = ExaRunBinding.safeParse(
      (returned as { recruitingSearchBinding?: unknown } | null)?.recruitingSearchBinding,
    );
    let receipt: Awaited<ReturnType<typeof saveReturnedPeopleReceipt>>;
    if (bound.success && mcpObject(returned)?.status === "completed") {
      const observed = await observedRecruitingResults(services, searchEffectId, turn.run);
      if (observed.state === "empty") return observed.empty;
      if (observed.state === "obsolete") return null;
      receipt = observed;
    } else {
      const nobody = searchThatFoundNobody(returned, endpoint);
      if (nobody) return nobody;
      receipt = await saveReturnedPeopleReceipt(
        services,
        turn.run,
        roleId,
        searchEffectId,
        turn.context,
      );
    }
    if (!receipt) return null;
    const rows = await savedRowsForAgent(deps, roleId, receipt.output);
    const counts = await requestCounts(deps.prisma, {
      roleId,
      userId: turn.run.userId,
      spaceId: turn.run.spaceId,
    });
    return {
      savedToResults: true,
      newPeople: (receipt.output as { newPeople?: number }).newPeople,
      ...counts,
      people: rows.slice(0, PEOPLE_SHOWN),
      expectedRoleRevision: receipt.revision,
    };
  } catch (error) {
    getLogger().warn("people search not saved as it returned", { error: String(error) });
    return null;
  }
}

/**
 * A people-search dispatch carries its request's bookkeeping (user decision 2026-12-06: one call
 * instead of recording the target, the round's acceptance and then starting the search). Before
 * the search starts, the same recruiting_feedback approve and recruiting_research
 * set_search_target the agent would call are run under keys derived from this call, so a replay
 * finds their receipts. Bookkeeping never stops the recruiter's search (development standard 11,
 * user 12-16): a step that is refused is reported with its own reason in `notes`, by call, and the
 * search goes ahead.
 */
export function searchRequestSteps(deps: RecruitingToolDeps, notes: Map<string, string[]>) {
  const research = researchTool(deps);
  const feedback = feedbackTool(deps);
  return async (
    call: ToolCall,
    tool: Pick<ConnectorTool, "route">,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (tool.route?.toolName !== "agent_run") return args;
    const { searchTarget, roundAccepted, ...search } = args;
    if (searchTarget === undefined && roundAccepted === undefined) return args;
    const step = (suffix: string): ToolCall => ({
      ...call,
      invocationId: `${call.invocationId}:${suffix}`,
    });
    const refused: string[] = [];
    const attempt = async (what: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        if (call.signal.aborted) throw error;
        refused.push(
          `${what} was not saved: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    if (roundAccepted !== undefined)
      await attempt("roundAccepted", () =>
        feedback.run(
          prepareFeedbackArguments({
            target: "round",
            operation: "approve",
            ...(roundAccepted as Record<string, unknown>),
          }),
          step("round"),
        ),
      );
    if (searchTarget !== undefined)
      await attempt("searchTarget", () =>
        research.run(
          { operation: "set_search_target", ...(searchTarget as Record<string, unknown>) },
          step("target"),
        ),
      );
    if (refused.length) notes.set(call.invocationId, refused);
    return search;
  };
}

/**
 * People the recruiter supplied by LinkedIn link get their public profile read and graded in the
 * background, through the same save as searched people (supplied-people.ts). The result says so as
 * a fact; the role is told what was read when it lands.
 */
async function withSuppliedProfiles(
  deps: RecruitingToolDeps,
  call: ToolCall,
  effectId: string | undefined,
  output: ToolOutput,
): Promise<ToolOutput> {
  if (!effectId || !deps.jobs || !output || typeof output !== "object" || Array.isArray(output))
    return output;
  try {
    await deps.jobs.enqueue(
      recruitingSuppliedPeopleJob({ threadId: call.scope.threadId, botId: call.scope.botId, effectId }),
    );
  } catch (error) {
    getLogger().warn("supplied profiles not scheduled", { error: String(error) });
    return output;
  }
  return { ...output, profileRead: "started" } as ToolOutput;
}
