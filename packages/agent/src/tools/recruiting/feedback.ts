import {
  type Actor,
  RecruitingFeedbackInputSchema,
  RecruitingInterviewFeedbackSchema,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, nativeRecruiterDeliveryKey, roleSourceNonce } from "@rakazo/db"
import { readRoleDecisionPeople, RecruitingCalibrationRoundError, RecruitingConflictError } from "@rakazo/domain/roles";
import { recordRecruitingInterviewOutcome } from "@rakazo/domain/interviews";
import type { ZodError } from "zod";
import { sanitizeConnectorError } from "@rakazo/adapters/modules/connector-safety";
import {
  executeRecruitingFeedback,
  RecruitingFeedbackValidationError,
  recruitingFeedbackInputError,
} from "@rakazo/adapters/modules/recruiting-feedback";
import { verifyRoleCrmDecisionKeys } from "@rakazo/adapters/modules/recruiting-tools";
import { reconcileRemovedOutreach } from "@rakazo/adapters/modules/recruiting/candidates/candidate-contact";
import type { ActionToolDefinition, ToolOutput } from "../../../tools/_kit/contract.js";
import { savedCandidateKeyForm } from "./candidate-keys.js";
import { asRequest, recruitingToolText } from "./definition.js";
import { withEffect } from "./effects.js";
import { logRefusal, RecruitingToolConflict } from "../../../tools/errors.js";
import type { RecruitingToolDeps } from "./turn.js";
import { loadTurn } from "./turn.js";

/** session-tools.ts's repair for this tool: the server fills sources and names the people. */
export function prepareFeedbackArguments(raw: unknown): Record<string, unknown> {
  const args = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  // An interview outcome names no people and no sources.
  if (args.target === "interview") return args;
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
      // An interview's outcome: the Interview page's same write (recordRecruitingInterviewOutcome).
      if (given.target === "interview") return recordInterviewFeedback(deps.prisma, turn, given);
      const decision =
        (given.target === "candidate" && CANDIDATE_DECISIONS.has(String(given.operation))) ||
        (given.target === "round" && given.operation === "reject");
      // Inference alone cannot authorize a disposition. No private lookup or write is needed.
      if (decision && (given.intent as { basis?: string } | undefined)?.basis === "inferred")
        return { status: "needs_clarification" };
      // Add the authorized role's records and verify the agent's selected candidate keys.
      const roleId = await recruitingFeedbackRole(deps.prisma, {
        activeRoleId: turn.thread.activeRecruitingRoleId,
        spaceId: turn.run.spaceId,
        userId: turn.run.userId,
        args: given,
      });
      if (!roleId)
        throw new Error("Use recruiting_candidates roles to find the roleId for this feedback.");
      if (
        given.target === "candidate" &&
        Array.isArray(given.candidateKeys) &&
        (!given.roleId || given.roleId === roleId)
      ) {
        await verifyRoleCrmDecisionKeys(
          deps,
          turn.actor,
          roleId,
          given.candidateKeys.filter((key): key is string => typeof key === "string"),
          turn.context,
        );
      }
      const { args, error: argsError } = await filledRecruitingFeedbackArgs(deps.prisma, turn.actor, roleId, given);
      if (argsError) throw new Error(argsError);
      // A hold, pass or resume is the recruiter's decision on people: its record and receipt
      // commit together (executeNativeRecruitingCandidateDecision).
      if (decision) {
        const parsed = RecruitingFeedbackInputSchema.safeParse(args);
        if (!parsed.success) throw new Error(recruitingFeedbackInputError(parsed.error));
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
      const result = await withEffect(call, name, asRequest(args), save, decision ? { atomic: deps.prisma } : {});
      if (!decision || args.operation !== "pass" || args.removeFromRole !== true) {
        if (result && typeof result === "object" && "removal" in result) throw new IsolationError();
        return result;
      }
      // A completed effect proves the local removal only. A crash may have preceded the queue check.
      const { removal, ...visible } = result as Awaited<ReturnType<typeof executeRecruitingFeedback>>;
      const { feedback, status } = visible;
      if (status !== "recorded" && status !== "already_recorded") return visible;
      if (feedback.target !== "candidate" || feedback.operation !== "pass" || !feedback.removeFromRole ||
        feedback.roleId !== roleId || feedback.intent.basis !== "direct" ||
        JSON.stringify(feedback.candidateKeys) !== JSON.stringify(args.candidateKeys)) throw new IsolationError();
      const outreach = removal
        ? await reconcileRemovedOutreach(deps, turn.actor, turn.context, roleId, feedback.candidateKeys, removal)
        : { status: "unverified", unverified: feedback.candidateKeys };
      return { ...visible, outreach };
    },
  };
}

async function recordInterviewFeedback(
  prisma: PrismaClient,
  turn: Awaited<ReturnType<typeof loadTurn>>,
  given: Record<string, unknown>,
): Promise<ToolOutput> {
  const roleId = turn.thread.activeRecruitingRoleId;
  if (!roleId)
    throw new Error("This conversation has no role, so no interview outcome was recorded.");
  const parsed = RecruitingInterviewFeedbackSchema.safeParse(given);
  if (!parsed.success) throw new Error(recruitingFeedbackInputError(parsed.error));
  const { target: _target, operation: _operation, ...outcome } = parsed.data;
  try {
    return (await recordRecruitingInterviewOutcome(
      prisma,
      turn.actor,
      { ...outcome, roleId },
      { recordedBy: "agent", sourceMessageId: turn.turnMessage?.id ?? null },
    )) as unknown as ToolOutput;
  } catch (error) {
    if (error instanceof IsolationError) throw new Error(error.message);
    throw error;
  }
}

/** How a failed feedback save opens, so the agent never reports it as recorded. */
const FEEDBACK_NOT_SAVED = "Not recorded: nothing was saved.";

/**
 * What the agent is told when a feedback save is refused. A check that says what to change
 * (a source reference) is passed on, so the next call can fix it.
 */
export function feedbackSaveRefused(error: Error): string {
  const fix =
    error.message && error.message !== "Resource not found"
      ? error.message
      : "Use recruiting_candidates roles to find the roleId for Kruit, and resolve to check candidate keys on that role. Use only sourceRefs returned in this conversation or omit them.";
  return `${FEEDBACK_NOT_SAVED} ${fix}`;
}

/**
 * The role a recruiting_feedback call is about: the conversation's own role, or in Kruit's
 * conversation the recruiter's role it names. Branch fd5e4705 (st4): from the main chat, three
 * turned-down people ("这三个别再给了") were refused six times for a missing role revision and
 * summary, because only a role's own conversation had them filled, so Results showed no marks.
 */
export async function recruitingFeedbackRole(
  prisma: { recruitingRole: Pick<PrismaClient["recruitingRole"], "findFirst"> },
  input: {
    activeRoleId: string | null | undefined;
    spaceId: string;
    userId: string;
    args: Record<string, unknown>;
  },
): Promise<string | undefined> {
  if (input.activeRoleId) return input.activeRoleId;
  if (typeof input.args.roleId !== "string" || !input.args.roleId.trim()) return undefined;
  const role = await prisma.recruitingRole.findFirst({
    where: { id: input.args.roleId, spaceId: input.spaceId, userId: input.userId },
    select: { id: true },
  });
  return role?.id;
}

/**
 * Fills the recruiting_feedback fields the server knows for the conversation's role (role,
 * revision, an empty source list or the server's read time on each source, and a summary from the
 * quote). Checks the exact keys or
 * profile URLs selected by the agent. When a named person is not saved
 * on the role, the error lists the latest round's people with their keys.
 */
export async function filledRecruitingFeedbackArgs(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
  args: Record<string, unknown>,
): Promise<{ args: Record<string, unknown>; error?: string }> {
  const filled: Record<string, unknown> = { ...args };
  if (filled.roleId && filled.roleId !== roleId)
    return { args, error: "The supplied roleId differs from this role. Use Kruit to route feedback to the selected role." };
  // Only a preference has expectedRevision; on role, round or candidate feedback it is the role's
  // revision misnamed. fosp x5 11-20 (1ae3a9c3): three identical calls refused for it, no marks.
  if (filled.target !== "preference" && "expectedRevision" in filled) {
    if (typeof filled.expectedRoleRevision !== "number")
      filled.expectedRoleRevision = filled.expectedRevision;
    delete filled.expectedRevision;
  }
  if (typeof filled.roleId !== "string" || !filled.roleId.trim()) filled.roleId = roleId;
  if (typeof filled.expectedRoleRevision !== "number" && filled.roleId === roleId) {
    const role = await prisma.recruitingRole.findUnique({
      where: { id: roleId },
      select: { revision: true },
    });
    if (role) filled.expectedRoleRevision = role.revision;
  }
  // A read time is the server's, as for a role's file citations (db5d188): round F 12-09 left
  // every source's readAt out, so each feedback save was refused and nothing was recorded.
  const readAt = new Date().toISOString();
  // A role cites the recruiter's words by the id Kruit forwarded; the role's own copy of that
  // message is the record in this conversation (round H 12-09: "keep these two out" was refused
  // because the cited message was Kruit's, and the exclusion was never saved).
  const cited = (Array.isArray(filled.sourceRefs) ? filled.sourceRefs : []).flatMap((source) => {
    const anchor = (source as { anchor?: { kind?: unknown; messageId?: unknown } } | null)?.anchor;
    return anchor?.kind === "message" && typeof anchor.messageId === "string" ? [anchor.messageId] : [];
  });
  const copies = cited.length
    ? new Map(
        (
          await prisma.message.findMany({
            where: {
              thread: { sourcedRecruitingRoles: { some: { id: roleId } } },
              clientNonce: { in: cited.map((id) => roleSourceNonce(nativeRecruiterDeliveryKey(id))) },
              role: "user",
              botId: null,
            },
            select: { id: true, clientNonce: true },
          })
        ).map((copy) => [copy.clientNonce, copy.id]),
      )
    : new Map<string | null, string>();
  const ownCopy = (source: unknown) => {
    const anchor = (source as { anchor?: { kind?: unknown; messageId?: unknown } } | null)?.anchor;
    if (anchor?.kind !== "message" || typeof anchor.messageId !== "string") return source;
    const copy = copies.get(roleSourceNonce(nativeRecruiterDeliveryKey(anchor.messageId)));
    return copy ? { ...(source as object), anchor: { ...anchor, messageId: copy } } : source;
  };
  filled.sourceRefs = (Array.isArray(filled.sourceRefs) ? filled.sourceRefs : []).map(ownCopy).map((source) =>
    source &&
    typeof source === "object" &&
    (source as { readState?: unknown }).readState !== "unread"
      ? { ...source, readAt }
      : source,
  );
  const intent = filled.intent as { quote?: unknown } | undefined;
  if (
    (typeof filled.summary !== "string" || !filled.summary.trim()) &&
    typeof intent?.quote === "string"
  )
    filled.summary = intent.quote;
  if (filled.target !== "candidate") return { args: filled };
  const given = Array.isArray(filled.candidateKeys) ? filled.candidateKeys : [];
  const keys = given.map((key) => (typeof key === "string" ? savedCandidateKeyForm(key) : key));
  const strings = keys.filter((key): key is string => typeof key === "string");
  const saved = new Map(
    (await readRoleDecisionPeople(prisma, actor, roleId, strings)).map((p) => [p.requestedKey, p.revision]),
  );
  const unknown = given.filter((_, index) => !saved.has(keys[index] as string));
  if (keys.length && !unknown.length) {
    const candidateKeys = [...new Set(strings)];
    if (CANDIDATE_DECISIONS.has(String(filled.operation)) && filled.candidateRevisions === undefined)
      filled.candidateRevisions = candidateKeys.map(candidateKey => ({
        candidateKey,
        expectedRevision: saved.get(candidateKey),
      }));
    return { args: { ...filled, candidateKeys } };
  }
  const round = await prisma.recruitingCalibrationRound.findFirst({
    where: { roleId },
    orderBy: { round: "desc" },
    select: { candidateKeys: true },
  });
  const names = round
    ? new Map(
        (
          await prisma.recruitingCandidateOccurrence.findMany({
            where: {
              roleId,
              candidateKey: { in: round.candidateKeys },
              name: { not: null },
            },
            select: { name: true, candidateKey: true },
            distinct: ["candidateKey"],
          })
        ).map((row) => [row.candidateKey, row.name]),
      )
    : new Map<string, string | null>();
  const people = (round?.candidateKeys ?? []).map((key) => `${names.get(key) ?? "?"} = ${key}`);
  return {
    args: filled,
    error: [
      FEEDBACK_NOT_SAVED,
      unknown.length
        ? `No saved person on this role matches ${unknown.map((key) => JSON.stringify(key)).join(", ")}.`
        : "candidateKeys must name at least one person.",
      people.length ? `People in the latest round: ${people.join("; ")}.` : "",
      'Use the keys of the people the recruiter named, or for feedback about the round as a whole use target "round" with operation "scope".',
    ]
      .filter(Boolean)
      .join(" "),
  };
}
