import type { JsonValue } from "@earendil-works/pi-agent-core";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorProvider,
  ConnectorRoute,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import type { MailReply } from "@rakazo/contracts";
import { MailReplySchema } from "@rakazo/contracts";
import { boundDirectApprovalDetails, boundDirectApprovalRequest } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  findSameMailReply,
  mailReplyState,
  publishMailReplyCard,
  recordRoleGmailOriginal,
} from "@rakazo/db";
import { connectorRead } from "@rakazo/adapters/modules/campaign-send-card";
import { FILE_LINK_FIELD, type FileLinks, type LinkedFile, linkRoleFile } from "@rakazo/adapters/modules/file-link";
import { describeReplyToEmail } from "@rakazo/adapters/modules/instantly-native-writes";
import { classifyInstantlyReplyReceipt } from "@rakazo/adapters/modules/instantly-reply";
import { gmailReplyRoute, mailReplyFromKnownAnchor, readGmailReplyCard } from "@rakazo/adapters/modules/mail-reply";
import { mcpObject } from "@rakazo/adapters/modules/recruiting/search/research";
import { openQuestionsForEmail, takeOpenQuestions } from "@rakazo/adapters/modules/reply-open-questions";
import {
  calendarConnected,
  placeCalendarHolds,
  takeProposedTimes,
} from "@rakazo/adapters/modules/recruiting/scheduling/calendar-holds";
import { htmlToPlainText } from "@rakazo/adapters/modules/web/keyless-http-web";
import { reviewRoleMaterialShare } from "./connector/material-review.js";
import type { SendOutcome, SendRequest, SettledSend, ToolCall, ToolScope } from "../../tools/_kit/contract.js";

// A reply to a candidate's email, around the connector send (moved from the executor's
// applyToolNow reply case): its card shows the original email and the exact reply, with the
// candidate's questions the agent listed as open (reply-open-questions.ts, P9: the model lists
// them in a structured field; code only carries them). The recruiter may edit the text on the
// card (db `editMailReplyRequest`), so the request is stored in the bound form that edit reads.
// After the send: the receipt the card reads, the card refreshed, and which open questions the
// sent reply answered. Facts only.

const MARKER = "__rakazoCatalogTool";
const INSTANTLY_REPLIES = new Set(["reply_to_email", "native_instantly_reply_to_email"]);
const GMAIL_THREAD_REPLY = "GMAIL_REPLY_TO_THREAD";

export interface ReplyStepsDeps {
  prisma: PrismaClient;
  connector: ConnectorProvider;
  artifacts?: ArtifactStore;
  /** Signs links to role files sent in a reply (file-link.ts); absent, a file is refused. */
  fileLinks?: FileLinks;
  context(
    scope: Omit<ToolScope, "roleId"> & { roleId?: string | null },
    call?: ToolCall,
  ): Promise<AdapterContext>;
}

type Target = Pick<ConnectorTool, "name" | "route">;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Which reply a connector call is, from its route (a structured fact). */
function replyKind(route: ConnectorRoute | undefined) {
  if (route?.connectorId === "mcp" && INSTANTLY_REPLIES.has(route.toolName)) return "instantly";
  if (route?.connectorId === "composio" && route.toolName.toUpperCase() === GMAIL_THREAD_REPLY)
    return "gmail_thread";
  return undefined;
}

const bound = (route: ConnectorRoute, args: Record<string, unknown>) =>
  boundDirectApprovalRequest(
    {
      connectorId: route.connectorId,
      resourceId: route.resourceId!,
      ...(route.resourceRevision !== undefined ? { resourceRevision: route.resourceRevision } : {}),
      toolName: route.toolName,
    },
    args,
    MARKER,
  ) as JsonValue;

/**
 * The reply's text with one more line at its end, in whichever body field the tool takes. An HTML
 * version is dropped, so what is sent is the plain text the card shows.
 */
function withLine(args: Record<string, unknown>, line: string): Record<string, unknown> {
  const add = (text: unknown, html: unknown) => {
    const plain =
      typeof text === "string" && text.trim() ? text : htmlToPlainText(String(html ?? ""));
    return plain.trim() ? `${plain.trimEnd()}\n\n${line}` : line;
  };
  const { body_html: html, ...rest } = args;
  const body = object(args.body);
  if (body) {
    const { html: bodyHtml, ...text } = body;
    return { ...rest, body: { ...text, text: add(body.text, bodyHtml) } };
  }
  return { ...rest, body_text: add(args.body_text, html) };
}

export function createReplySteps(deps: ReplyStepsDeps) {
  const roleOf = async (call: ToolCall) =>
    call.scope.roleId ??
    (
      await deps.prisma.thread.findFirst({
        where: { id: call.scope.threadId, spaceId: call.scope.spaceId },
        select: { activeRecruitingRoleId: true },
      })
    )?.activeRecruitingRoleId ??
    null;

  return {
    /**
     * A reply's card and stored request, or undefined for any other send. Throws, with facts,
     * when the original email or the sending mailbox cannot back the reply.
     */
    async prepare(
      call: ToolCall,
      tool: Target,
      raw: Record<string, unknown>,
    ): Promise<SendRequest | SettledSend | undefined> {
      const kind = replyKind(tool.route);
      if (!kind || !tool.route?.resourceId) return undefined;
      const context = await deps.context(call.scope, call);
      const taken = takeOpenQuestions(raw);
      const open = taken.open;
      const proposed = takeProposedTimes(taken.args);
      let args = proposed.args;
      const roleId = await roleOf(call);
      // A role file goes as a link at the end of the body (file-link.ts): the provider's reply
      // takes no file, and the card shows the exact text with the link the person will get.
      let fileLink: LinkedFile | undefined;
      if (FILE_LINK_FIELD in args) {
        const { [FILE_LINK_FIELD]: fileId, ...rest } = args;
        if (kind !== "instantly" || typeof fileId !== "string" || !fileId)
          throw new Error(
            `Not sent: ${FILE_LINK_FIELD} names one saved file id. Nothing was sent.`,
          );
        const linked = await linkRoleFile(
          { prisma: deps.prisma, artifacts: deps.artifacts, links: deps.fileLinks },
          context,
          call.scope.threadId,
          fileId,
        );
        fileLink = linked.shown;
        args = withLine(rest, linked.line);
      }
      let route = tool.route;
      let draft: MailReply;
      let instantlyReply: Awaited<ReturnType<typeof describeReplyToEmail>> | undefined;
      if (kind === "gmail_thread") {
        route = gmailReplyRoute(route, context);
        draft = await readGmailReplyCard(
          deps.connector,
          route,
          args,
          context,
          undefined,
          roleId
            ? async (email) => {
                await recordRoleGmailOriginal(
                  deps.prisma,
                  { ...call.scope, roleId },
                  route.resourceRevision,
                  email,
                );
              }
            : undefined,
        );
      } else {
        const read = connectorRead(deps.connector, route, call.invocationId, context);
        instantlyReply = await describeReplyToEmail(
          read,
          route.toolName === "reply_to_email"
            ? {
                reply_to_uuid: args.reply_to_uuid,
                eaccount: args.eaccount,
                subject: args.subject,
                body: { text: args.body_text ?? args.body_html ?? "" },
                ...(args.cc_address_email_list
                  ? { cc_address_email_list: args.cc_address_email_list }
                  : {}),
              }
            : args,
        );
        if (instantlyReply.refusal)
          throw new Error(
            `Not sent: the sending mailbox cannot send this reply (${instantlyReply.refusal}). Nothing was sent.`,
          );
        draft = await mailReplyFromKnownAnchor(
          deps.prisma,
          route,
          args,
          instantlyReply.original ?? {},
          roleId,
        );
      }
      if (roleId) draft.inReplyTo.roleId = roleId;
      if (open.length) draft.openQuestions = open;
      // Each complete reply is shown to pick from; the card starts on the body the agent sent.
      if (taken.options) draft.replyOptions = taken.options;
      // The card names the times it will hold only when a calendar can hold them.
      if (
        proposed.times.length &&
        (await calendarConnected(deps.prisma, { spaceId: call.scope.spaceId, userId: context.userId }))
      )
        draft.proposedTimes = proposed.times;
      if (fileLink) {
        // The candidate's sharing decision on this file is checked before a card opens.
        const refusal = await reviewRoleMaterialShare(
          deps,
          call,
          [
            {
              recipients: [...draft.to, ...draft.cc, ...draft.bcc],
              body: [draft.subject, draft.body].join("\n"),
              attachmentArtifactId: fileLink.artifactId,
              attachmentHash: fileLink.hash,
            },
          ],
          "prepare",
        );
        if (refusal) throw new Error(refusal);
      }
      // A candidate's email gets one reply: a re-wake or a retry that answers it again gets the
      // earlier reply's state instead of a second card (findSameMailReply, match "email").
      const earlier = await deps.prisma.$transaction((tx) =>
        findSameMailReply(tx, {
          spaceId: call.scope.spaceId,
          threadId: call.scope.threadId,
          effectId: "",
          requestRunId: call.operationId,
          draft,
          match: "email",
        }),
      );
      if (earlier)
        return {
          settled: {
            sent: false,
            reason:
              earlier.status === "discarded"
                ? "The recruiter discarded this reply; no recruiter request since has asked for it again."
                : "this email already has a reply",
            inReplyTo: { emailId: draft.inReplyTo.emailId },
            earlierReply: { status: earlier.status },
          },
        };
      if (taken.instructions) draft.inReplyTo.instructionsToAssistant = taken.instructions;
      const request = bound(route, args);
      return {
        request,
        card: {
          title: "",
          recipients: draft.to,
          content: "",
          mailReply: draft,
        },
        ...(instantlyReply ? { display: { instantlyReply } } : {}),
        evidence: {
          mailReplyApproval: draft,
          ...(instantlyReply?.original ? { replyAnchor: instantlyReply.original } : {}),
          ...(fileLink ? { fileLink } : {}),
        } as JsonValue,
      };
    },

    /**
     * After a reply's send: the receipt its card reads, the card refreshed, and the open
     * questions the sent reply answered, beside the provider's result.
     */
    async sent(
      call: ToolCall,
      tool: Target,
      effectId: string,
      evidence: unknown,
      outcome: SendOutcome,
    ): Promise<SendOutcome> {
      const saved = object(evidence);
      const draft = MailReplySchema.safeParse(saved?.mailReplyApproval).data;
      if (!draft) return outcome;
      const effect = await deps.prisma.externalEffect.findFirst({
        where: { id: effectId, spaceId: call.scope.spaceId },
      });
      if (!effect) return outcome;
      // An official reply's provider result is a message record, not proof by itself: it must
      // match the original email it answers (classifyInstantlyReplyReceipt).
      if (
        outcome.status === "sent" &&
        tool.route?.connectorId === "mcp" &&
        tool.route.toolName === "reply_to_email" &&
        effect.status === "completed"
      ) {
        const args = boundDirectApprovalDetails(effect.request, MARKER)?.args ?? {};
        const receipt = classifyInstantlyReplyReceipt(
          args,
          saved?.replyAnchor,
          mcpObject(outcome.result),
        );
        await deps.prisma.externalEffect.updateMany({
          where: { id: effectId, status: "completed" },
          data:
            receipt.status === "unknown"
              ? { status: "uncertain", result: { providerResult: outcome.result } as never }
              : { result: { ...receipt, providerResult: outcome.result } as never },
        });
        if (receipt.status === "unknown") outcome = { status: "unknown", result: outcome.result };
      }
      const current = await deps.prisma.externalEffect.findFirst({ where: { id: effectId } });
      const state = current ? mailReplyState(draft, current) : undefined;
      // The times the sent reply offered are held on the recruiter's calendar (calendar-holds.ts).
      const context = await deps.context(call.scope, call);
      const calendarHolds =
        state?.status === "sent" && draft.proposedTimes?.length && draft.inReplyTo.roleId && draft.to[0]
          ? await placeCalendarHolds(
              deps,
              context,
              {
                spaceId: call.scope.spaceId,
                userId: context.userId,
                roleId: draft.inReplyTo.roleId,
                candidateEmail: draft.to[0],
                replyEffectId: effectId,
              },
              draft.proposedTimes,
            ).catch((error: unknown) => [{ status: "failed" as const, error: String(error).slice(0, 300) }])
          : undefined;
      await publishMailReplyCard(deps.prisma, call.scope, effectId).catch(() => undefined);
      const answered =
        state?.status === "sent"
          ? await openQuestionsForEmail(deps.prisma, {
              spaceId: call.scope.spaceId,
              threadId: call.scope.threadId,
              draft: state,
            })
          : [];
      const replyCard = {
        status: state?.status ?? "unknown",
        ...(state?.status === "sent" ? { sentBody: state.body } : {}),
        ...(answered.length ? { answeredOpenQuestions: answered } : {}),
        ...(calendarHolds ? { calendarHolds } : {}),
      };
      const result = object(outcome.result);
      return {
        ...outcome,
        result: (result
          ? { ...result, replyCard }
          : { result: outcome.result, replyCard }) as JsonValue,
      };
    },
  };
}

export type ReplySteps = ReturnType<typeof createReplySteps>;
