import type { ConnectorRoute } from "@rakazo/adapter-kit";
import type { JsonValue } from "@earendil-works/pi-agent-core";
import { providerAnswer } from "../../../platform-tool-text.js";
import { eventMeetingLink, MEETING_LINK_LABELS, RecruitingSchedulingToolInputSchema } from "@rakazo/contracts";
import { abortableDelay, GMAIL_MCP_ENDPOINT, GOOGLE_CALENDAR_ENDPOINT, recruiterConnectBlock } from "@rakazo/core";
import {
  bindRecruitingSchedulingOperation,
  googleEventMatches,
  googleMeetPending,
  IsolationError,
  listRecruitingSchedulingPlans,
  loadVerifiedRecruitingSchedulingPlan,
  prepareRecruitingSchedulingPlan,
  readRecruitingInterviewOutcomes,
  schedulingReceipt,
} from "@rakazo/db";
import { inputPausedToolResult } from "../../../approval-effect.js";
import { reviewInterviewCalendar } from "../../../send-cards.js";
import { requestConnection } from "../../../request-connection.js";
import { confirmCalendarOrganizer } from "../../../google-calendar-approval.js";
import { gmailReplyCard } from "../../../gmail-reply-approval.js";
import { htmlToPlainText } from "@rakazo/core/node/html-text";
import { calendarEvidenceHash } from "../../../calendar-approval.js";
import { sanitizeConnectorError } from "../../../connector-safety.js";
import { reviewedMaterialDrafts } from "../../../material-sharing.js";
import { requireMcpToolAssignment } from "../../../mcp-connector.js";
import { reviewRoleMaterialShare } from "../connector/material-review.js";
import {
  assertSchedulingCall,
  SchedulingApprovalEvidenceSchema,
  schedulingBookingArguments,
  schedulingPlanHash,
  schedulingPlanReview,
} from "../../../recruiting-scheduling.js";
import { takeOpenQuestions } from "../../../reply-open-questions.js";
import { releaseCalendarHolds, roleCalendarHolds } from "../../../recruiting/scheduling/calendar-holds.js";
import { recruiterTimeZone } from "../../../recruiter-language.js";
import { planMeetingLink } from "../../../recruiting/scheduling/meeting-links.js";
import type { SendToolDefinition, ToolCall, ToolOutput } from "../contract.js";
import { recruitingToolText } from "./definition.js";
import type { ConnectorSend } from "./sends.js";
import { boundSend, boundTarget, resolveSend, resultHas, storedEffect } from "./sends.js";
import type { RecruitingToolDeps, RecruitingTurn } from "./turn.js";
import { loadTurn, turnLanguage } from "./turn.js";

// recruiting_scheduling: the executor's case (applyToolNow) and its booking card (the
// `schedulingSelection` steps), moved. Reading and preparing a plan are internal; booking and
// confirming are outside sends on one card each (P17), stored under the calendar or mail tool
// the plan names, with the plan's approval evidence in the card's effect.

const INSTANTLY_MCP_ENDPOINT = "https://mcp.instantly.ai/mcp";

type Operation = "book" | "confirm";

/** A scheduling failure, as the executor returned it: facts and the plan's state. */
function unavailable(error: unknown, code: string): Error {
  return new Error(`${sanitizeConnectorError(error)} (${code}; nothing was sent)`);
}

export function schedulingTool(
  deps: RecruitingToolDeps,
  send?: ConnectorSend,
  readEvent?: (route: ConnectorRoute, eventId: string, call: ToolCall) => Promise<ToolOutput>,
): SendToolDefinition {
  const name = "recruiting_scheduling";

  const findCalendar = (turn: RecruitingTurn) =>
    deps.prisma.mcpServer.findFirst({
      where: {
        spaceId: turn.run.spaceId,
        userId: turn.run.userId,
        enabled: true,
        endpoint: GOOGLE_CALENDAR_ENDPOINT,
        OR: [{ secretId: { not: null } }, { transport: "stdio" }],
      },
      select: { id: true, revision: true },
    });

  const NO_CALENDAR =
    "No calendar is connected to this account, so no free times can be read and nothing can be booked.";

  /** Whether a calendar exists is a fact the agent needs before anything else. */
  const requireCalendar = async (turn: RecruitingTurn) => {
    const calendar = await findCalendar(turn);
    if (!calendar) throw new Error(NO_CALENDAR);
    return calendar;
  };

  /**
   * Without a calendar this call pauses on the same Connect card request_connection shows (the
   * run's input pause, held by the SDK as a deferred tool call); once connected, the agent's work
   * resumes with the calendar tools. When no card can be shown, the fact comes back instead.
   */
  const calendarOrConnectCard = async (
    turn: RecruitingTurn,
    call: ToolCall,
  ): Promise<{ calendar: { id: string; revision: number } } | { paused: ToolOutput }> => {
    const calendar = await findCalendar(turn);
    if (calendar) return { calendar };
    const { run } = turn;
    const result = await requestConnection(
      deps.prisma,
      {
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        threadId: run.threadId,
        ...(turn.thread.activeRecruitingRoleId ? { roleId: turn.thread.activeRecruitingRoleId } : {}),
      },
      { provider: "Google Calendar", reason: "To read your free times and book interviews on your calendar." },
      async (requested) =>
        deps.events.pauseRunForInput({
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          runId: run.id,
          blocks: [
            {
              ...(call.scope.hideVendors ? recruiterConnectBlock(requested) : requested),
              toolCallId: call.toolCallId,
            },
          ],
        }),
    );
    if (!result) return { paused: inputPausedToolResult() };
    if ("error" in result) throw new Error(`${NO_CALENDAR} ${result.error}`);
    // An open card here or in another conversation: the fact and where it is.
    return { paused: { ...result, calendarConnected: false } };
  };

  const checkOrganizer = async (turn: RecruitingTurn, route: ConnectorRoute, requested: string) => {
    if (!deps.connector) throw new Error("The connected calendar organizer could not be verified.");
    await confirmCalendarOrganizer(
      {
        connector: deps.connector,
        context: turn.context,
        route,
        authorize: async (read) => {
          await requireMcpToolAssignment(deps.prisma, turn.context, read, read.toolName);
        },
      },
      requested,
    );
  };

  const checkSlot = async (turn: RecruitingTurn, route: ConnectorRoute, args: Record<string, unknown>, candidate: string) => {
    if (!deps.connector) throw new Error("Calendar availability could not be verified.");
    await reviewInterviewCalendar({
      connector: deps.connector, prisma: deps.prisma, context: turn.context,
      roleId: turn.thread.activeRecruitingRoleId, route, args,
    }, candidate);
  };

  const planOf = (turn: RecruitingTurn, planId: string, forConfirmation = false) =>
    loadVerifiedRecruitingSchedulingPlan(deps.prisma, turn.actor, {
      threadId: turn.thread.id,
      planId,
      forConfirmation,
    });

  return {
    name,
    ...recruitingToolText(name),
    family: "recruiting",
    readOperations: ["read"],
    pauses: true,
    effect: "send",
    confirms: (args) => args.operation === "book" || args.operation === "confirm",
    async run(args, call) {
      const turn = await loadTurn(deps, call);
      const found = await calendarOrConnectCard(turn, call);
      if ("paused" in found) return found.paused;
      const { calendar } = found;
      try {
        const input = RecruitingSchedulingToolInputSchema.parse(args);
        if (input.operation === "prepare") {
          const { operation: _operation, addMeetingLink: _addMeetingLink, meetingLink, ...prepare } = input;
          if (prepare.interviewerIsOrganizer)
            await checkOrganizer(
              turn,
              {
                connectorId: "mcp",
                resourceId: calendar.id,
                resourceRevision: calendar.revision,
                toolName: "create_event",
              },
              prepare.interviewer.email,
            );
          const plan = await prepareRecruitingSchedulingPlan(deps.prisma, turn.actor, {
            ...prepare,
            threadId: turn.thread.id,
            runId: turn.run.id,
            calendar: { sourceId: calendar.id, sourceRevision: calendar.revision },
            meeting: await planMeetingLink(deps.prisma, turn.actor, meetingLink),
          });
          return { ...plan, invitationApproval: { operation: "book", planId: plan.id } };
        }
        if (input.operation === "read" && input.planId) return await planOf(turn, input.planId);
        // Bounded: the full plans and reads are many kilobytes each; read one by planId.
        const listed = await listRecruitingSchedulingPlans(deps.prisma, turn.actor, {
          threadId: turn.thread.id,
        });
        return {
          plans: listed.plans.map((plan) => ({
            planId: plan.id,
            candidate: plan.candidate.name,
            interviewer: plan.interviewer.name,
            start: plan.calendar.start,
            lengthInMinutes: plan.calendar.lengthInMinutes,
            bookingStatus: plan.bookingStatus,
            confirmationStatus: plan.confirmationStatus,
          })),
          freeTimes: listed.slots.map(({ start, lengthInMinutes }) => ({ start, lengthInMinutes })),
          // Busy on the calendar because this role proposed them to a candidate (calendar-holds.ts).
          heldForProposals: turn.thread.activeRecruitingRoleId
            ? await roleCalendarHolds(deps.prisma, {
                spaceId: turn.run.spaceId,
                userId: turn.run.userId,
                roleId: turn.thread.activeRecruitingRoleId,
              })
            : [],
          // What came of this role's interviews, as recorded (recruiting_feedback or the Interview page).
          interviewOutcomes: turn.thread.activeRecruitingRoleId
            ? await readRecruitingInterviewOutcomes(deps.prisma, turn.actor, [
                turn.thread.activeRecruitingRoleId,
              ])
            : [],
          partial: listed.partial,
        };
      } catch (error) {
        throw unavailable(error, "SCHEDULING_PLAN_UNAVAILABLE");
      }
    },
    async prepareSend(args, call) {
      const turn = await loadTurn(deps, call);
      await requireCalendar(turn);
      try {
        const input = RecruitingSchedulingToolInputSchema.parse(args);
        if (input.operation !== "book" && input.operation !== "confirm")
          throw new Error(`Operation ${input.operation} is not a booking.`);
        const operation: Operation = input.operation;
        const plan = await planOf(turn, input.planId!, operation === "confirm");
        // A booking or confirmation this plan already has is its outcome; it is never sent twice.
        const linkedId = operation === "book" ? plan.bookingEffectId : plan.confirmationEffectId;
        if (linkedId) {
          const linked = await deps.prisma.externalEffect.findFirst({
            where: {
              id: linkedId,
              spaceId: turn.run.spaceId,
              run: { threadId: turn.thread.id, userId: turn.run.userId },
            },
          });
          if (!linked) throw new IsolationError();
          if (
            linked.runId !== call.operationId ||
            ["completed", "uncertain", "executing", "denied", "failed"].includes(linked.status)
          )
            return {
              settled: {
                plan,
                operation,
                status: ["completed", "uncertain"].includes(linked.status)
                  ? operation === "book"
                    ? plan.bookingStatus
                    : plan.confirmationStatus
                  : linked.status,
                effectId: linked.id,
                automaticRetry: false,
              } as unknown as JsonValue,
            };
        }
        const original = plan.originalEmail;
        if (
          operation === "confirm" &&
          (!original || !plan.mailSourceId || !plan.mailSourceRevision)
        )
          throw new IsolationError(
            "This candidate has no original email thread for a confirmation reply.",
          );
        const gmail =
          operation === "confirm" &&
          (await deps.prisma.mcpServer.findFirst({
            where: {
              id: plan.mailSourceId!,
              revision: plan.mailSourceRevision!,
              userId: turn.actor.userId,
              spaceId: turn.actor.spaceId,
              enabled: true,
              endpoint: GMAIL_MCP_ENDPOINT,
            },
            select: { id: true },
          }));
        const route =
          operation === "book"
            ? {
                connectorId: "mcp",
                resourceId: plan.calendar.sourceId,
                resourceRevision: plan.calendar.sourceRevision,
                toolName: "create_event",
              }
            : {
                connectorId: "mcp",
                resourceId: plan.mailSourceId!,
                resourceRevision: plan.mailSourceRevision!,
                toolName: gmail ? "send_message" : "native_instantly_reply_to_email",
              };
        const providerArgs =
          input.operation === "book"
            ? (input.arguments ?? schedulingBookingArguments(plan))
            : gmail
              ? {
                  to: [plan.candidate.email],
                  replyThreadId: original!.providerThreadId,
                  subject: input.subject,
                  body: input.body.text ?? htmlToPlainText(input.body.html ?? ""),
                }
              : {
                  eaccount: original!.eaccount,
                  reply_to_uuid: original!.providerMessageId,
                  subject: input.subject,
                  body: input.body,
                  open_questions: input.open_questions ?? [],
                  instructions_to_assistant: null,
                };
        assertSchedulingCall(plan, operation, route, providerArgs);
        if (operation === "book" && plan.interviewerIsOrganizer)
          await checkOrganizer(turn, route, plan.interviewer.email);
        if (operation === "book") await checkSlot(turn, route, providerArgs, plan.candidate.email);
        // The invitation's text reaches every guest; the confirmation goes to the candidate alone.
        const refusal = operation === "book"
          ? await reviewRoleMaterialShare(deps, call, reviewedMaterialDrafts(null, [], providerArgs), "prepare")
          : undefined;
        if (refusal) throw new IsolationError(refusal);
        const assigned = await requireMcpToolAssignment(
          deps.prisma,
          turn.context,
          route,
          route.toolName,
        );
        const url = assigned.server.endpoint ? URL.parse(assigned.server.endpoint) : null;
        const expected =
          operation === "book"
            ? GOOGLE_CALENDAR_ENDPOINT
            : gmail
              ? GMAIL_MCP_ENDPOINT
              : INSTANTLY_MCP_ENDPOINT;
        if (!url || `${url.origin}${url.pathname.replace(/\/$/, "")}` !== expected)
          throw new IsolationError();
        const gmailCard =
          gmail && deps.connector
            ? await gmailReplyCard({
                connector: deps.connector,
                context: turn.context,
                route,
                args: providerArgs,
                executionId: turn.context.operationId,
              })
            : null;
        if (
          gmail &&
          (!gmailCard ||
            gmailCard.result.gmailReplyHeaders.headers.parentMessageId !==
              original!.providerMessageId ||
            gmailCard.result.gmailReplyHeaders.headers.mailbox !== original!.eaccount)
        )
          throw new IsolationError(
            "The selected Gmail original is no longer the current reply in this mailbox.",
          );
        const resolved = await resolveSend(
          deps,
          turn.context,
          route,
          gmailCard?.args ?? providerArgs,
          {
            exactArgs: true,
          },
        );
        const { args: sendArgs, open } = takeOpenQuestions(resolved.args);
        const [language, recruiterZone] = await Promise.all([
          turnLanguage(deps, turn),
          recruiterTimeZone(deps.prisma, turn.actor),
        ]);
        return boundSend(
          { ...resolved, args: sendArgs },
          {
            title:
              operation === "book"
                ? language === "zh"
                  ? "面试邀请"
                  : "Interview"
                : language === "zh"
                  ? "面试确认邮件"
                  : "Interview confirmation",
            recipients:
              operation === "book"
                ? schedulingBookingArguments(plan).attendees.map(({ email }) => email)
                : [plan.candidate.email],
            content: [
              schedulingPlanReview(plan, operation, language, recruiterZone),
              ...(input.operation === "confirm"
                ? [
                    gmailCard?.result.gmailReplyHeaders.headers.subject ?? input.subject,
                    gmailCard
                      ? String(gmailCard.args.body)
                      : (input.body.text ?? input.body.html ?? ""),
                    ...(gmail ? (input.open_questions ?? []) : open),
                  ]
                : []),
            ].join("\n\n"),
          },
          (request) =>
            ({
              ...gmailCard?.result,
              schedulingApprovalEvidence: SchedulingApprovalEvidenceSchema.parse({
                kind: "recruiting_scheduling",
                version: 1,
                planId: plan.id,
                operation,
                requestHash: calendarEvidenceHash(request),
                planHash: schedulingPlanHash(plan),
                bookingEffectId: operation === "confirm" ? plan.bookingEffectId : null,
              }),
            }) as unknown as JsonValue,
        );
      } catch (error) {
        throw unavailable(error, "SCHEDULING_PLAN_UNAVAILABLE");
      }
    },
    dispatches: (effect) => resultHas(effect.result, "schedulingApprovalEvidence"),
    async dispatch(request, call: ToolCall, effectId) {
      if (!send) throw new Error("Native scheduling sends are unavailable");
      const turn = await loadTurn(deps, call);
      const effect = await storedEffect(deps, call, effectId);
      let operation: Operation;
      let meet: Awaited<ReturnType<typeof planOf>> | undefined;
      let target: ReturnType<typeof boundTarget>;
      let schedulingCandidate: string | undefined;
      let heldFor: { roleId: string; email: string } | undefined;
      try {
        // The time booked is the time on the card: the plan, its hash and this request are the
        // ones the card showed, or nothing is sent (R4 E20).
        const evidence = SchedulingApprovalEvidenceSchema.parse(
          (effect.result as { schedulingApprovalEvidence?: unknown } | null)
            ?.schedulingApprovalEvidence,
        );
        const plan = await planOf(turn, evidence.planId);
        if (
          evidence.requestHash !== calendarEvidenceHash(request) ||
          evidence.planHash !== schedulingPlanHash(plan) ||
          (evidence.operation === "confirm" && evidence.bookingEffectId !== plan.bookingEffectId)
        )
          throw new IsolationError();
        operation = evidence.operation;
        if (operation === "book" && (plan.addGoogleMeetUrl || plan.externalMeeting)) meet = plan;
        schedulingCandidate = plan.candidate.email;
        if (operation === "book" && plan.candidate.email && turn.thread.activeRecruitingRoleId)
          heldFor = { roleId: turn.thread.activeRecruitingRoleId, email: plan.candidate.email };
        target = boundTarget(request, effect.kind);
        assertSchedulingCall(plan, operation, target.route, target.args);
        if (operation === "book" && plan.interviewerIsOrganizer)
          await checkOrganizer(turn, target.route, plan.interviewer.email);
        if (operation === "book") await checkSlot(turn, target.route, target.args, plan.candidate.email);
        await bindRecruitingSchedulingOperation(deps.prisma, turn.actor, {
          threadId: turn.thread.id,
          planId: plan.id,
          operation,
          effectId,
        });
      } catch (error) {
        throw unavailable(error, "SCHEDULING_PLAN_CHANGED");
      }
      const outcome = await send(
        call,
        {
          tool: target.tool,
          args: target.args,
          ...(meet?.externalMeeting && { externalMeeting: meet.externalMeeting }),
          ...(schedulingCandidate ? { schedulingCandidate } : {}),
        },
        effectId,
        operation === "confirm" ? { schedulingConfirmationEffectId: effectId } : {},
      );
      // The approved send is final even if the read fails. Only a separate read on the same
      // connection may supply the link, and the normal connector ledger keeps its evidence.
      if (meet && outcome.status === "sent") {
        let answer: unknown = outcome.result;
        const eventId = schedulingReceipt(answer)?.id;
        const booked = (outcome.result as { bookedMeetingLink?: unknown } | null)?.bookedMeetingLink;
        const bookedMeetingLink = typeof booked === "string" ? booked : undefined;
        let conferenceUrl: string | undefined;
        if (readEvent && typeof eventId === "string" && eventId) {
          const start = Date.parse(meet.calendar.start);
          for (const wait of meet.externalMeeting ? [0] : [0, 500, 1500]) {
            if (wait) await abortableDelay(wait, call.signal);
            if (call.signal.aborted || Date.now() >= start) break;
            answer = await readEvent(target.route, eventId, {
              ...call, invocationId: `${call.invocationId}:meet-readback:${wait}`,
            }).catch((cause) => sanitizeConnectorError(cause));
            const event = schedulingReceipt(answer);
            if (call.signal.aborted || Date.now() >= start || event?.id !== eventId) break;
            if (googleMeetPending(meet, event)) continue;
            if (googleEventMatches(meet, event, { forConfirmation: true, bookedMeetingLink }))
              conferenceUrl = eventMeetingLink(event);
            break;
          }
        }
        outcome.result = {
          eventId: typeof eventId === "string" ? eventId : null,
          ...(meet.externalMeeting && { meetingTool: MEETING_LINK_LABELS[meet.externalMeeting.provider] }),
          ...(conferenceUrl ? { conferenceUrl } : {
            meetingLinkPending: true, automaticRetry: false,
            providerAnswer: sanitizeConnectorError(providerAnswer(answer)),
          }),
        };
      }
      // A booked candidate's proposed-time holds end (calendar-holds.ts).
      if (operation === "book" && outcome.status === "sent" && heldFor && deps.connector) {
        const released = await releaseCalendarHolds(
          { prisma: deps.prisma, connector: deps.connector },
          turn.context,
          { spaceId: turn.run.spaceId, userId: turn.run.userId, roleId: heldFor.roleId, candidateEmail: heldFor.email },
        ).catch(() => 0);
        if (released) {
          const result = outcome.result && typeof outcome.result === "object" && !Array.isArray(outcome.result)
            ? outcome.result : { result: outcome.result };
          return { ...outcome, result: { ...result, releasedCalendarHolds: released } as JsonValue };
        }
      }
      return outcome;
    },
  };
}
