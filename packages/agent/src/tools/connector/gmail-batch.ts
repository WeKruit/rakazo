import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { Prisma } from "@rakazo/db";
import type { GmailReplyHeaders } from "@rakazo/adapters/modules/gmail-message";
import { REVIEWED_EMAIL_BODIES } from "@rakazo/adapters/modules/approval-ask";
import { gmailReplyCard, gmailSenderForCard } from "@rakazo/adapters/modules/gmail-reply-approval";
import { type ReviewedRolePdf, readGmailRolePdf } from "@rakazo/adapters/modules/gmail-role-attachment";
import {
  gmailRouteNote,
  gmailBatchRoute,
  ownMailboxDailyLimitRefusal,
  ownMailboxSendRefusal,
} from "@rakazo/adapters/modules/own-mailbox-sends";
import { recruiterScreenLanguage } from "@rakazo/adapters/modules/recruiter-language";
import {
  candidateAddressForCard,
  type ReviewedCandidateAddress,
} from "@rakazo/adapters/modules/recruiting/candidates/candidate-contact-address";
import type { SendOutcome, SendToolDefinition, ToolCall } from "../../../tools/_kit/contract.js";
import { effectKey, failureText, storedOutcome } from "../../../tools/_kit/effects.js";
import { parametersFor } from "../../../tools/_kit/parameters.js";
import type { ConnectorCatalogDeps } from "./catalog.js";
import { reviewRoleMaterialShare } from "./material-review.js";

// Emails from the recruiter's own Gmail as one list (plan R4, E19): the recruiter confirms the
// whole list on one card, then each person gets one send under an effect of their own, so a
// repeat never emails anyone twice and one unknown outcome stays that person's (Stripe: one
// idempotency key per operation; Gmail sends one message per `messages/send`). Each person's
// effect keeps the Gmail tool's kind and a one-recipient request, so the own-mailbox records
// (duplicate check, Sent-folder settling, daily limit) read it as they read a single send.

/** At most a day of own-mailbox sends (`OWN_MAILBOX_DAILY_SENDS`). */
const MAX_EMAILS = 50;

type Email = Record<string, unknown> & { to: [string] };
interface NotSent {
  to: string;
  reason: string;
}
interface Batch {
  mailbox?: string;
  attachments?: Record<string, ReviewedRolePdf>;
  candidateBindings?: Record<string, ReviewedCandidateAddress>;
  emails: Email[];
  notSent: NotSent[];
  replyHeaders?: Record<string, GmailReplyHeaders>;
}

const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const address = (email: Record<string, unknown>) =>
  Array.isArray(email.to) && typeof email.to[0] === "string"
    ? email.to[0].trim().toLowerCase()
    : undefined;

/** A stored batch request, or undefined for a one-email request (an executor card still open). */
function batchOf(request: JsonValue): Batch | undefined {
  const value = object(request);
  if (!Array.isArray(value?.emails)) return undefined;
  return {
    emails: value.emails as Email[],
    ...(typeof value.mailbox === "string" ? { mailbox: value.mailbox } : {}),
    ...(value.candidateBindings
      ? { candidateBindings: value.candidateBindings as Batch["candidateBindings"] }
      : {}),
    ...(value.attachments ? { attachments: value.attachments as Batch["attachments"] } : {}),
    ...(value.replyHeaders ? { replyHeaders: value.replyHeaders as Batch["replyHeaders"] } : {}),
    notSent: Array.isArray(value.notSent) ? (value.notSent as unknown as NotSent[]) : [],
  };
}

/** One person's effect key, under the batch's own key. */
export function personKey(batchKey: string, to: string): string {
  try {
    const parts = JSON.parse(batchKey) as unknown;
    if (Array.isArray(parts)) return JSON.stringify([...parts, "to", to]);
  } catch {
    // An idempotency key that is not a JSON list: suffix it.
  }
  return `${batchKey}:to:${to}`;
}

export type SendOne = (
  call: ToolCall,
  args: Record<string, unknown>,
  effectId: string,
  key: string,
  createdAt: Date,
) => Promise<SendOutcome>;

export function gmailBatchDefinition(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTool,
  exposedName: string,
  sendOne: SendOne,
  /** The one-email send, for a card the executor stored with one email's request. */
  sendSingle: (
    call: ToolCall,
    args: Record<string, unknown>,
    effectId: string,
  ) => Promise<SendOutcome>,
): SendToolDefinition {
  const context = (call: ToolCall) => deps.context(call.scope, call);
  return {
    name: tool.name,
    ...(exposedName !== tool.name ? { exposedName } : {}),
    description:
      "Send plain-text emails from the recruiter's own connected Gmail, one email per person in `emails`, each signed as the recruiter (their saved signature or name), never a generic name such as Recruiting Team. The recruiter confirms the whole list on one card before any goes out; each person then gets their own email. When preparing candidate outreach, resolve the selected person in this role. If the recruiter supplied a new candidate directly in chat, save them with recruiting_research save_contact and use its candidateKey. Other correspondents such as clients and coordinators do not become candidates. Supply the saved role candidateKey when the recipient is the selected candidate's own address, including a forwarding address the recruiter explicitly designates for them. For a coordinator, client, or other noncandidate, set recipientKind to other and omit candidateKey. Their verified profile name and this address will be shown together for approval. To prepare a requested share of candidate material, read the authorized original and its sharing decision. Use the original link or the saved attachment version for the named recipient. This preparation checks sharing permission before a send approval can open. For a role PDF pass its precise attachmentArtifactId on the intended email. To follow up, pass that person's replyThreadId (the thread id of the earlier email) so it goes as a reply in that thread." +
      gmailRouteNote(tool.inputSchema),
    parameters: parametersFor({
      ...tool,
      inputSchema: {
        type: "object",
        properties: {
          emails: {
            type: "array",
            minItems: 1,
            maxItems: MAX_EMAILS,
            description: "One email per person.",
            items: {
              ...tool.inputSchema,
              properties: {
                ...(tool.inputSchema.properties as object),
                recipientKind: { type: "string", enum: ["candidate", "other"], description: "In a role, identify a noncandidate correspondent as other. A candidate requires the saved candidateKey." },
                candidateKey: {
                  type: "string",
                  description:
                    "Selected candidate key in this role (from Results), including when the recruiter gave a different contact address.",
                },
              },
            },
          },
        },
        required: ["emails"],
        additionalProperties: false,
      },
    }),
    family: "connector",
    ...(tool.deferred ? { deferred: true } : {}),
    effect: "send",

    async prepareSend(args, call) {
      // A repeat of a call already recorded keeps its stored request; its people were checked.
      const recorded = await deps.prisma.externalEffect.findUnique({
        where: { idempotencyKey: effectKey(call.invocationId) },
        select: { spaceId: true, request: true },
      });
      const stored =
        recorded?.spaceId === call.scope.spaceId && batchOf(recorded.request as JsonValue);
      const batch = stored || (await checkedBatch(deps, args, call));
      if (!batch.emails.length)
        throw new Error(
          `Nothing was sent and no card was shown: ${batch.notSent.map((person) => person.reason).join(" ")}`,
        );
      if (call.scope.roleId) {
        const refusal=await reviewRoleMaterialShare(deps,call,batch.emails.map(email=>({
          recipients:email.to, body:[email.subject,email.body].join("\n"),
          attachmentArtifactId:typeof email.attachmentArtifactId === "string" ? email.attachmentArtifactId : undefined,
          attachmentHash:batch.attachments?.[email.to[0]]?.hash,
        })), "prepare");
        if (refusal) throw new Error(refusal);
      }
      const language = await recruiterScreenLanguage(deps.prisma, call.scope);
      const chinese = language === "zh";
      const files = new Map<string, ReviewedRolePdf>();
      for (const email of batch.emails) {
        const pdf = batch.attachments?.[email.to[0]];
        if (pdf) files.set(pdf.id, pdf);
      }
      return {
        request: batch as unknown as JsonValue,
        evidence: { gmailSend: true },
        display: { language },
        card: {
          title: chinese
            ? `用你的 Gmail 发送 ${batch.emails.length} 封邮件`
            : batch.emails.length === 1
              ? "Send this email from your Gmail"
              : `Send ${batch.emails.length} emails from your Gmail`,
          recipients: batch.emails.map((email) => email.to[0]),
          reviewedEmails: batch.emails.map((email, index) => ({
            to: email.to,
            ...(typeof email.subject === "string" ? { subject: email.subject } : {}),
            ...(index < REVIEWED_EMAIL_BODIES && typeof email.body === "string"
              ? { body: email.body }
              : {}),
          })),
          ...(files.size
            ? {
                files: [...files.values()].map(({ id, name, size }) => ({
                  kind: "file" as const,
                  artifactId: id,
                  name,
                  size,
                  mimeType: "application/pdf",
                })),
              }
            : {}),
          content: [
            ...batch.emails.map((email) => {
              const address = email.to[0];
              const person = batch.candidateBindings?.[address];
              const recipient = person ? `${person.name} <${address}>` : address;
              return [
                ...(batch.mailbox
                  ? [chinese ? `发件人：${batch.mailbox}` : `From: ${batch.mailbox}`]
                  : []),
                chinese ? `收件人：${recipient}` : `To: ${recipient}`,
                typeof email.subject === "string"
                  ? chinese
                    ? `主题：${email.subject}`
                    : `Subject: ${email.subject}`
                  : chinese
                    ? "回复原邮件"
                    : "Reply in the earlier thread",
                ...(typeof email.replyThreadId === "string" &&
                batch.replyHeaders?.[email.to[0]]?.inReplyTo
                  ? [
                      chinese
                        ? `回复原信：${batch.replyHeaders[email.to[0]]!.inReplyTo}`
                        : `In reply to: ${batch.replyHeaders[email.to[0]]!.inReplyTo}`,
                    ]
                  : []),
                ...(batch.attachments?.[email.to[0]]
                  ? [
                      chinese
                        ? `附件：${batch.attachments[email.to[0]]!.name}（版本 ${batch.attachments[email.to[0]]!.version}，${batch.attachments[email.to[0]]!.size} 字节）`
                        : `Attachment: ${batch.attachments[email.to[0]]!.name} (version ${batch.attachments[email.to[0]]!.version}, ${batch.attachments[email.to[0]]!.size} bytes)`,
                    ]
                  : []),
                "",
                String(email.body ?? ""),
              ].join("\n");
            }),
            ...(batch.notSent.length
              ? [
                  `${chinese ? "未发送：" : "Not sent:"}\n${batch.notSent.map((person) => `${person.to}: ${person.reason}`).join("\n")}`,
                ]
              : []),
          ].join("\n\n---\n\n"),
        },
      };
    },

    async dispatch(request, call, effectId) {
      const batch = batchOf(request);
      if (!batch) return sendSingle(call, object(request) ?? {}, effectId);
      const effect = await deps.prisma.externalEffect.findUniqueOrThrow({
        where: { id: effectId },
        select: { idempotencyKey: true, spaceId: true, status: true, createdAt: true },
      });
      if (effect.spaceId !== call.scope.spaceId)
        throw new Error("This send does not belong to this space.");
      let earlierDeliveries: Map<string, Record<string, unknown>> | undefined;
      if (!(await deps.effects.begin(effectId, "approved"))) {
        // Another call took the batch, or it finished: the people already done keep their
        // outcome below and the rest go once; a finished batch returns what it stored.
        const current = await deps.prisma.externalEffect.findUniqueOrThrow({
          where: { id: effectId },
          select: { status: true, result: true },
        });
        if (current.status === "uncertain") {
          const deliveries = object(current.result)?.emails;
          if (!Array.isArray(deliveries))
            return { status: "unknown", result: current.result as JsonValue };
          earlierDeliveries = new Map(deliveries.flatMap(value => {
            const delivery = object(value);
            return delivery && typeof delivery.to === "string" ? [[delivery.to, delivery] as const] : [];
          }));
        }
        if (current.status !== "executing" && current.status !== "uncertain") {
          const stored = storedOutcome(
            { status: current.status, result: (current.result ?? null) as JsonValue },
            tool.name,
          );
          if ("result" in stored) return { status: "sent", result: stored.result };
          throw new Error(
            `The ${tool.name} send is ${current.status}; it was not dispatched again.`,
          );
        }
      }
      const people: Array<Record<string, unknown>> = [];
      for (const email of batch.emails) {
        if (earlierDeliveries) {
          const prior = earlierDeliveries.get(email.to[0]);
          if (!prior || prior.status !== "unknown") {
            people.push(prior ?? { to: email.to[0], status: "unknown" });
            continue;
          }
          // A finished batch may only recover a recipient's existing dispatch.
          const child = await deps.prisma.externalEffect.findUnique({
            where: { idempotencyKey: personKey(effect.idempotencyKey, email.to[0]) },
            select: { status: true },
          });
          if (!child || !["completed", "executing", "uncertain"].includes(child.status)) {
            people.push(prior);
            continue;
          }
        }
        people.push(
          await sendPerson(
            deps,
            tool,
            call,
            effect.idempotencyKey,
            email,
            effect.createdAt,
            batch.mailbox,
            batch.attachments?.[email.to[0]],
            typeof email.replyThreadId === "string" ? batch.replyHeaders?.[email.to[0]] : undefined,
            sendOne,
          ),
        );
      }
      for (const person of batch.notSent) people.push({ ...person, status: "not_sent" });
      const result = { emails: people } as unknown as JsonValue;
      const unknown = people.some((person) => person.status === "unknown");
      const sent = people.some((person) => person.status === "sent");
      if (!sent && !unknown) {
        await deps.effects.complete(effectId, "failed", result);
        throw new Error(
          `Nothing was sent: ${people.map((person) => `${person.to}: ${person.reason}`).join(" ")}`,
        );
      }
      await deps.effects.complete(effectId, unknown ? "unknown" : "succeeded", result);
      return { status: unknown ? "unknown" : "sent", result };
    },
  };

  async function checkedBatch(
    deps: ConnectorCatalogDeps,
    args: Record<string, unknown>,
    call: ToolCall,
  ): Promise<Batch> {
    const emails: Email[] = [];
    const notSent: NotSent[] = [];
    const listed = new Set<string>();
    let mailbox: string | undefined;
    const replyHeaders: Record<string, GmailReplyHeaders> = {};
    const attachments: Record<string, ReviewedRolePdf> = {};
    const candidateBindings: Record<string, ReviewedCandidateAddress> = {};
    const actor = await context(call);
    const [limit, routeRefusal] = await Promise.all([
      ownMailboxDailyLimitRefusal(deps.prisma, actor),
      gmailBatchRoute(deps.prisma, actor),
    ]);
    for (const email of Array.isArray(args.emails) ? args.emails : []) {
      const raw = object(email);
      const { candidateKey, recipientKind, ...fields } = raw ?? {};
      const to = address(fields);
      if (!raw || !to)
        throw new Error(
          "Each emails entry must be an object with to as an array containing one recipient email address.",
        );
      if (call.scope.roleId && !candidateKey && recipientKind !== "other")
        throw new Error("For candidate outreach, resolve the role candidate or use recruiting_research save_contact with the original recruiter message and pass its candidateKey. For a noncandidate recipient set recipientKind to other.");
      if (recipientKind === "other" && candidateKey !== undefined)
        throw new Error("A noncandidate recipient cannot use another person’s candidateKey.");
      if (listed.has(to)) {
        notSent.push({ to, reason: `${to} is listed twice; one email goes to them.` });
        continue;
      }
      listed.add(to);
      if (candidateKey !== undefined) {
        if (typeof candidateKey !== "string" || !tool.route?.resourceId)
          throw new Error("The candidate must identify a saved role profile.");
        candidateBindings[to] = await candidateAddressForCard(
          deps.prisma,
          { spaceId: call.scope.spaceId, userId: call.scope.userId },
          call.scope.threadId,
          tool.route.resourceId,
          candidateKey,
        );
      }
      if (typeof fields.attachmentArtifactId === "string") {
        const file = await readGmailRolePdf(
          deps.prisma,
          deps.artifacts,
          await context(call),
          fields.attachmentArtifactId,
        );
        attachments[to] = file.metadata;
      }
      // The account's send route, as the send itself applies it, before any card opens.
      const refusal = limit ?? routeRefusal(fields) ?? (await refusalFor(fields, to, call));
      if (refusal) notSent.push({ to, reason: refusal });
      else if (typeof fields.replyThreadId === "string") {
        try {
          const card = await gmailReplyCard({
            connector: deps.connector,
            context: await context(call),
            route: tool.route!,
            args: fields,
            executionId: call.invocationId,
          });
          const headers = card.result.gmailReplyHeaders.headers;
          if (!headers.mailbox || (mailbox && headers.mailbox !== mailbox))
            throw new Error("Gmail could not verify the same sending address for this card.");
          mailbox = headers.mailbox;
          replyHeaders[to] = headers;
          emails.push({ ...card.args, to: [to] });
        } catch (error) {
          notSent.push({
            to,
            reason: error instanceof Error ? error.message : "The Gmail thread could not be read.",
          });
        }
      } else {
        mailbox ??= await gmailSenderForCard({
          connector: deps.connector,
          context: await context(call),
          route: tool.route!,
          args: fields,
          executionId: call.invocationId,
        });
        emails.push({ ...fields, to: [to] });
      }
    }
    return {
      emails,
      notSent,
      ...(mailbox ? { mailbox } : {}),
      ...(Object.keys(candidateBindings).length ? { candidateBindings } : {}),
      ...(Object.keys(attachments).length ? { attachments } : {}),
      ...(Object.keys(replyHeaders).length ? { replyHeaders } : {}),
    };
  }

  async function refusalFor(email: Record<string, unknown>, to: string, call: ToolCall) {
    return ownMailboxSendRefusal(deps.prisma, await context(call), {
      to,
      replyThreadId: typeof email.replyThreadId === "string" ? email.replyThreadId : undefined,
      resend: email.resend === true,
    });
  }

  /** One person's email, once, under their own effect. */
  async function sendPerson(
    deps: ConnectorCatalogDeps,
    tool: ConnectorTool,
    call: ToolCall,
    batchKey: string,
    email: Email,
    createdAt: Date,
    mailbox: string | undefined,
    attachment: ReviewedRolePdf | undefined,
    headers: GmailReplyHeaders | undefined,
    sendOne: SendOne,
  ): Promise<Record<string, unknown>> {
    const to = email.to[0];
    const key = personKey(batchKey, to);
    const existing = await deps.prisma.externalEffect.findUnique({
      where: { idempotencyKey: key },
    });
    if (!existing) {
      // Checked again as it goes: the day's limit and the people it must not reach can change
      // between the card and the press.
      const refusal =
        (await ownMailboxDailyLimitRefusal(deps.prisma, await context(call))) ??
        (await refusalFor(email, to, call));
      if (refusal) return { to, status: "not_sent", reason: refusal };
    }
    const claimed = await deps.effects.claim({
      scope: call.scope,
      runId: call.operationId,
      kind: tool.name,
      idempotencyKey: key,
      request: email as unknown as JsonValue,
    });
    try {
      const evidence =
        headers && typeof email.replyThreadId === "string"
          ? { gmailReplyHeaders: { replyThreadId: email.replyThreadId, headers } }
          : mailbox
            ? { gmailMailbox: mailbox }
            : undefined;
      if (evidence) {
        // A resumed child uses the sender and original thread its parent card displayed.
        await deps.prisma.externalEffect.updateMany({
          where: { id: claimed.effectId, status: "intended", result: { equals: Prisma.DbNull } },
          data: { result: { ...evidence, ...(attachment ? { gmailAttachment: attachment } : {}) } },
        });
      }
      const outcome = await sendOne(call, email, claimed.effectId, key, createdAt);
      return outcome.status === "unknown"
        ? {
            to,
            status: "unknown",
            reason: failureText(outcome.result) ?? "The outcome is unknown.",
          }
        : { to, status: "sent", result: outcome.result };
    } catch (error) {
      return {
        to,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
