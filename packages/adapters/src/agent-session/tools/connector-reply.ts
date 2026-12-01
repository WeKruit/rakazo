import type { JsonValue } from "@earendil-works/pi-agent-core";
import type {
  AdapterContext,
  ConnectorProvider,
  ConnectorRoute,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import type { MailReply } from "@rakazo/contracts";
import { MailReplySchema } from "@rakazo/contracts";
import { boundDirectApprovalDetails, boundDirectApprovalRequest } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  editMailReplyRequest,
  findSameMailReply,
  latestMailReplyReplacement,
  mailReplyState,
  publishMailReplyCard,
  recordRoleGmailOriginal,
} from "@rakazo/db";
import { connectorRead } from "../../campaign-send-card.js";
import { describeReplyToEmail } from "../../instantly-native-writes.js";
import { classifyInstantlyReplyReceipt } from "../../instantly-reply.js";
import { gmailReplyRoute, mailReplyFromKnownAnchor, readGmailReplyCard } from "../../mail-reply.js";
import { mcpObject } from "../../recruiting-research.js";
import { openQuestionsForEmail, takeOpenQuestions } from "../../reply-open-questions.js";
import type { SendOutcome, SendRequest, SettledSend, ToolCall, ToolScope } from "./contract.js";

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
      const { args, open } = takeOpenQuestions(raw);
      const roleId = await roleOf(call);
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
      // A candidate's email gets one reply: a re-wake or a retry that answers it again gets the
      // earlier reply's state instead of a second card (findSameMailReply, match "email").
      const { earlier, replacement } = await deps.prisma.$transaction(async (tx) => {
        const earlier = await findSameMailReply(tx, {
          spaceId: call.scope.spaceId,
          threadId: call.scope.threadId,
          effectId: "",
          requestRunId: call.operationId,
          draft,
          match: "email",
        });
        return {
          earlier,
          replacement: earlier
            ? undefined
            : await latestMailReplyReplacement(tx, call.scope, draft),
        };
      });
      if (earlier)
        return {
          settled: {
            sent: false,
            reason:
              earlier.status === "discarded"
                ? "The recruiter discarded this reply. Wait for a new recruiter request before drafting it again."
                : "this email already has a reply",
            inReplyTo: { emailId: draft.inReplyTo.emailId },
            earlierReply: { status: earlier.status },
          },
        };
      let request = bound(route, args);
      if (replacement) {
        if (
          draft.subject !== replacement.previous.subject ||
          JSON.stringify(draft.to) !== JSON.stringify(replacement.previous.to) ||
          JSON.stringify(draft.bcc) !== JSON.stringify(replacement.previous.bcc)
        )
          throw new Error(
            "Use the original subject and recipients for the recruiter's edited reply.",
          );
        const { body, previous } = replacement;
        request = editMailReplyRequest(request, draft, {
          action: "send",
          body,
          cc: previous.cc,
        }) as JsonValue;
        draft = { ...draft, body, cc: previous.cc };
        if (instantlyReply)
          instantlyReply = {
            ...instantlyReply,
            body: draft.body,
            subject: draft.subject,
            cc: draft.cc,
          };
      }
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
