import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { ArtifactStore, ConnectorTool } from "@rakazo/adapter-kit";
import { recruitingAgentRunWaitJob, recruitingQuickSearchJob } from "@rakazo/adapter-kit";
import { RecruitingRequestProgressSchema, RecruitingResearchToolInputSchema, recruitingSearchBudgetStatus, verifiedRequestCount } from "@rakazo/contracts";
import { isBackgroundRunTrigger, messageBlockForArtifact } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  createResearchArtifact,
  RecruitingCalibrationRoundError,
  RecruitingDiscoveryDeferred,
  readRecruitingAssessments,
  roleDiscoveryGate,
  roleRequestFacts,
  saveRecruiterSuppliedContact,
  saveRecruitingCalibrationRound,
  saveRoleSearchTarget,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { isPeopleSearchEndpoint } from "../../../recruiting/candidates/profiles.js";
import { ExaRunBinding } from "../../../recruiting/search/exa-evidence.js";
import { mcpObject, searchThatFoundNobody } from "../../../recruiting/search/research.js";
import {
  requestCounts,
  searchRowForAgent,
  withoutShownBefore,
} from "../../../recruiting/search/round-check.js";
import { registerSearchExclusions } from "../../../recruiting/search/source-exclusions.js";
import {
  observedRecruitingResults,
  saveReturnedPeopleReceipt,
  settleRecruitingSearchReceipt,
} from "../../../recruiting/search/terminal-collection.js";
import {
  RECRUITING_AGENT_RUN_POLL_MS,
  runningAgentRunId,
} from "../../../recruiting-agent-run-wait.js";
import {
  importRecruitingCandidateCsv,
  RecruitingCsvImportError,
  RecruitingPeopleSearchError,
  savedSearchPeople,
  saveRecruitingPeopleSearch,
} from "../../../recruiting-tools.js";
import { recruitingRoundDelivery, roundOrder } from "../../../turn-end-guard.js";
import { withWorkNote, workEstimateAfterAgentRun } from "../../../work-estimate.js";
import { persistMessageInTransaction } from "../../run-projection.js";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../contract.js";
import { effectKey } from "../effects.js";
import { savedCandidateKeyForm } from "./candidate-keys.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { recruitingToolError } from "./errors.js";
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
  round: {
    roleId: string;
    candidateKeys: string[];
    roleTitle: string;
    round: number;
    calibrationSample: boolean;
  },
  chinese: boolean,
  artifacts: ArtifactStore,
  rememberStorageKey: (key: string) => void,
) {
  const roleId = round.roleId;
  const keys = round.candidateKeys;
  const role = { roleId, userId: turn.run.userId, spaceId: turn.run.spaceId };
  const facts = (await roleRequestFacts(tx, role, [roleId], undefined, keys)).get(roleId);
  if (!facts) throw new Error("The current role request could not be read.");
  const counts = facts.progress;
  const delivery = await recruitingRoundDelivery(tx, {
    roleTitle: round.roleTitle,
    round: round.round,
    chinese,
    qualifications: facts.candidates,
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
  const bytes = Buffer.from(delivery.csv, "utf8");
  const name = `${round.calibrationSample ? "calibration" : "candidates"}-round-${round.round}.csv`;
  const mimeType = "text/csv";
  const stored = await artifacts.put({ name, mimeType, bytes }, turn.context);
  rememberStorageKey(stored.id);
  const row = await createResearchArtifact(tx, turn.actor, turn.run, turn.thread, {
    name,
    mimeType,
    size: bytes.byteLength,
    hash: createHash("sha256").update(bytes).digest("hex"),
    storageKey: stored.id,
    clientNonce: `calibration-csv:${effectId}`,
  });
  const attachment = messageBlockForArtifact(row);
  // No count line under the list: a count written into the chat went stale as later checks landed,
  // and agents read it back over the live count (big-ask plays 12-08: 45 vs 81).
  const text = delivery.text;
  const posted = await persistMessageInTransaction(
    tx,
    turn.run,
    "bot",
    [{ kind: "text", text, recruitingRoundList: { roundId: effectId } }, attachment],
    turn.run.trigger === "bot_message" ? false : undefined,
    `recruiting-round-list:${effectId}`,
  );
  return {
    eventSeq: posted.eventSeq,
    receipt: {
      ...counts,
      verifiedInResults: verifiedRequestCount(counts),
      ...(counts.remaining ? { stillMissing: counts.remaining } : {}),
      shownToRecruiter: {
        messageId: posted.message.id,
        threadId: turn.run.threadId,
        roleId,
        listed: keys.length,
        artifactId: attachment.artifactId,
      },
    },
  };
}

function roundOutcome(value: unknown): ToolOutput {
  const { candidateKeys: _keys, ...receipt } = value as Record<string, unknown>;
  return {
    ...receipt,
    status: "published",
    chatDelivery: "The recruiter can already see this round’s roster, evidence, progress and CSV in this conversation. This completes the list request. End here unless they still need a separate answer.",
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

async function replayRound(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
  stored: Awaited<ReturnType<typeof storedRoundCall>>,
): Promise<ToolOutput> {
  const result = stored?.result as {
    roleId?: string;
    candidateKeys?: string[];
  } | null;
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
      blocks: {
        array_contains: [{ kind: "text", recruitingRoundList: { roundId: stored.id } }],
      },
    },
    select: { id: true, blocks: true },
  });
  if (!message) throw new Error("This recorded round has no visible list in this role chat.");
  const file = Array.isArray(message.blocks)
    ? message.blocks.find(
        (block) =>
          block &&
          typeof block === "object" &&
          !Array.isArray(block) &&
          block.kind === "file" &&
          block.mimeType === "text/csv",
      )
    : undefined;
  const artifactId =
    file && typeof file === "object" && !Array.isArray(file) && typeof file.artifactId === "string"
      ? file.artifactId
      : undefined;
  const current = await requestCounts(deps.prisma, {
    roleId: result.roleId,
    userId: turn.run.userId,
    spaceId: turn.run.spaceId,
  });
  return roundOutcome({
    ...result,
    ...current,
    verifiedInResults: verifiedRequestCount(current),
    stillMissing: current.remaining ?? undefined,
    shownToRecruiter: {
      messageId: message.id,
      threadId: turn.run.threadId,
      roleId: result.roleId,
      listed: result.candidateKeys.length,
      ...(artifactId ? { artifactId } : {}),
    },
  });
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
              const roleId = turn.thread.activeRecruitingRoleId;
              if (roleId)
                await roleDiscoveryGate(deps.prisma, {
                  userId: turn.run.userId,
                  spaceId: turn.run.spaceId,
                  roleId,
                }).catch((error: unknown) => {
                  if (error instanceof RecruitingDiscoveryDeferred) discoveryWaitsOn = error.message;
                });
              return {
                ...facts,
                budgetStatus: recruitingSearchBudgetStatus(searchBudget),
                ...(discoveryWaitsOn ? { discoveryWaitsOn } : {}),
              };
            }
          }
          return output;
        }
        if (input.operation === "save_contact")
          return withEffect(
            call,
            NAME,
            asRequest(args),
            async (effect) =>
              (await saveRecruiterSuppliedContact(
                deps.prisma,
                turn.actor,
                turn.run.id,
                effect.effectId,
                input,
              )) as ToolOutput,
            { atomic: deps.prisma },
          );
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
              let storageKey: string | undefined;
              return (await saveRecruitingCalibrationRound(
                deps.prisma,
                research.actor,
                {
                  runId: turn.run.id,
                  effectId: effect.effectId,
                  effectRequest: effect.request,
                },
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
                      artifacts,
                      (key) => {
                        storageKey = key;
                      },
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
              ).catch(async (error) => {
                if (storageKey) {
                  // A lost commit acknowledgement may still own the file. Delete bytes only
                  // after the database confirms that the round did not retain them.
                  const saved = await deps.prisma.artifact
                    .count({ where: { spaceId: turn.run.spaceId, storageKey } })
                    .catch(() => null);
                  if (saved === 0)
                    await artifacts.remove(storageKey, turn.context).catch(() => undefined);
                }
                throw error;
              })) as ToolOutput;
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
 * finds their receipts; a refusal stops the dispatch with that tool's own error.
 */
export function searchRequestSteps(deps: RecruitingToolDeps) {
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
    const step = (suffix: string): ToolCall => ({ ...call, invocationId: `${call.invocationId}:${suffix}` });
    if (roundAccepted !== undefined)
      await feedback.run(
        prepareFeedbackArguments({ target: "round", operation: "approve", ...(roundAccepted as Record<string, unknown>) }),
        step("round"),
      );
    if (searchTarget !== undefined)
      await research.run({ operation: "set_search_target", ...(searchTarget as Record<string, unknown>) }, step("target"));
    return search;
  };
}
