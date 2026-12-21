import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { MailReplySchema } from "@rakazo/contracts";
import { REVIEWED_EMAIL_BODIES } from "@rakazo/adapters/modules/approval-ask";
import { recruiterScreenLanguage } from "@rakazo/adapters/modules/recruiter-language";
import type { SendOutcome, SendToolDefinition, ToolCall } from "../../../tools/_kit/contract.js";
import { effectKey, failureText, storedOutcome } from "../../../tools/_kit/effects.js";
import { PROPOSED_TIMES_FIELD } from "@rakazo/adapters/modules/recruiting/scheduling/calendar-holds";
import { parametersFor } from "../../../tools/_kit/parameters.js";
import type { ConnectorCatalogDeps } from "./catalog.js";
import { personKey } from "./gmail-batch.js";

// Messages to several people in their own email threads on one card (maintainer 12-10: "send X to
// whom" is done once, for one person, a few or everyone already emailed). Each entry is prepared
// exactly as a single reply (connector-reply.ts `prepare`: the thread, its one correspondent, the
// sending mailbox, one message per email), the recruiter confirms the list once, and each person
// is then sent under an effect of their own, so a repeat never writes to anyone twice and one
// unknown outcome stays that person's. The same shape as the Gmail list send (gmail-batch.ts) and
// Stripe's one idempotency key per operation. One entry keeps the single reply card, which the
// recruiter can edit.

/** At most a day of sends from one outreach mailbox at the standard pace. */
const MAX_MESSAGES = 50;

interface Person {
  to: string;
  /** The single reply's stored request (bound form) and card evidence, as `prepare` made them. */
  request: JsonValue;
  evidence: JsonValue;
}
interface NotSent {
  to: string;
  reason: string;
}
interface Batch {
  messages: Person[];
  notSent: NotSent[];
}

const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function batchOf(request: JsonValue): Batch | undefined {
  const value = object(request);
  if (!Array.isArray(value?.messages)) return undefined;
  return {
    messages: value.messages as unknown as Person[],
    notSent: Array.isArray(value.notSent) ? (value.notSent as unknown as NotSent[]) : [],
  };
}

export type SendPersonReply = (
  call: ToolCall,
  request: JsonValue,
  effectId: string,
  key: string,
  approval: { result: unknown; createdAt: Date; recipients: string[] },
) => Promise<SendOutcome>;

export function instantlyReplyBatchDefinition(
  deps: ConnectorCatalogDeps,
  tool: ConnectorTool,
  /** The single reply definition: one entry, and cards stored before lists existed. */
  single: SendToolDefinition,
  sendPerson: SendPersonReply,
): SendToolDefinition {
  const entry = parametersFor(tool) as unknown as Record<string, unknown>;
  const entryProperties = (entry.properties ?? {}) as Record<string, unknown>;
  return {
    ...single,
    description: `${tool.description} Pass one entry in \`messages\` per person; several people (for example everyone already emailed who has not answered) go on one card the recruiter confirms once, each in their own thread.`,
    parameters: parametersFor({
      ...tool,
      inputSchema: {
        type: "object",
        properties: {
          messages: {
            type: "array",
            minItems: 1,
            maxItems: MAX_MESSAGES,
            description: "One message per person, each in that person's own thread.",
            items: entry,
          },
          // A card-only field given beside a one-message list belongs to that message.
          ...(entryProperties[PROPOSED_TIMES_FIELD]
            ? { [PROPOSED_TIMES_FIELD]: entryProperties[PROPOSED_TIMES_FIELD] }
            : {}),
        },
        required: ["messages"],
        additionalProperties: false,
      },
    }),

    async prepareSend(args, call) {
      const entries = Array.isArray(args.messages) ? args.messages.map(object) : [];
      if (!entries.length || entries.some((value) => !value))
        throw new Error("messages must list one object per person.");
      if (args[PROPOSED_TIMES_FIELD] !== undefined) {
        if (entries.length !== 1)
          throw new Error(`${PROPOSED_TIMES_FIELD} beside the list applies to one message; the list has ${entries.length}.`);
        const own = entries[0]![PROPOSED_TIMES_FIELD];
        if (!Array.isArray(own) || !own.length)
          entries[0] = { ...entries[0]!, [PROPOSED_TIMES_FIELD]: args[PROPOSED_TIMES_FIELD] };
      }
      if (entries.length === 1) return single.prepareSend(entries[0]!, call);
      // A repeat of a call already recorded keeps its stored list; its people were checked.
      const recorded = await deps.prisma.externalEffect.findUnique({
        where: { idempotencyKey: effectKey(call.invocationId) },
        select: { spaceId: true, request: true },
      });
      const batch =
        (recorded?.spaceId === call.scope.spaceId && batchOf(recorded.request as JsonValue)) ||
        (await checkedBatch(entries as Record<string, unknown>[], call));
      if (!batch.messages.length)
        throw new Error(
          `Nothing was sent and no card was shown: ${batch.notSent.map((person) => `${person.to || "?"}: ${person.reason}`).join(" ")}`,
        );
      const chinese = (await recruiterScreenLanguage(deps.prisma, call.scope)) === "zh";
      const drafts = batch.messages.map((person) =>
        MailReplySchema.parse(object(person.evidence)?.mailReplyApproval),
      );
      return {
        request: batch as unknown as JsonValue,
        evidence: { mailReplyBatch: true },
        card: {
          title: chinese
            ? `在各自的邮件线程里发送 ${drafts.length} 封邮件`
            : `Send ${drafts.length} emails, each in its own thread`,
          recipients: drafts.flatMap((draft) => draft.to),
          reviewedEmails: drafts.map((draft, index) => ({
            to: draft.to,
            subject: draft.subject,
            ...(index < REVIEWED_EMAIL_BODIES ? { body: draft.body } : {}),
          })),
          content: [
            ...drafts.map((draft) =>
              [
                chinese ? `发件人：${draft.from}` : `From: ${draft.from}`,
                chinese ? `收件人：${draft.to.join(", ")}` : `To: ${draft.to.join(", ")}`,
                chinese ? `主题：${draft.subject}` : `Subject: ${draft.subject}`,
                chinese
                  ? `接着原邮件：${draft.inReplyTo.subject ?? ""}`
                  : `In the thread of: ${draft.inReplyTo.subject ?? ""}`,
                "",
                draft.body,
              ].join("\n"),
            ),
            ...(batch.notSent.length
              ? [
                  `${chinese ? "不发送：" : "Not sent:"}\n${batch.notSent.map((person) => `${person.to}: ${person.reason}`).join("\n")}`,
                ]
              : []),
          ].join("\n\n---\n\n"),
        },
      };
    },

    async dispatch(request, call, effectId) {
      const batch = batchOf(request);
      if (!batch) return single.dispatch(request, call, effectId);
      const effect = await deps.prisma.externalEffect.findUniqueOrThrow({
        where: { id: effectId },
        select: { idempotencyKey: true, spaceId: true, createdAt: true },
      });
      if (effect.spaceId !== call.scope.spaceId)
        throw new Error("This send does not belong to this space.");
      if (!(await deps.effects.begin(effectId, "approved"))) {
        // Another call took the list, or it finished: its stored outcome is this call's.
        const current = await deps.effects.outcome(effectId, tool.name);
        if (current.status === "uncertain") return { status: "unknown", result: current.result };
        const stored = storedOutcome(current, tool.name);
        if ("result" in stored) return { status: "sent", result: stored.result };
        throw new Error(`The ${tool.name} send is ${current.status}; it was not dispatched again.`);
      }
      const people: Array<Record<string, unknown>> = [];
      for (const person of batch.messages)
        people.push(await sendOne(call, effect.idempotencyKey, effect.createdAt, person));
      for (const person of batch.notSent) people.push({ ...person, status: "not_sent" });
      const result = { messages: people } as unknown as JsonValue;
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

  /** Each entry prepared as its own reply; one that cannot be is listed with its reason. */
  async function checkedBatch(entries: Record<string, unknown>[], call: ToolCall): Promise<Batch> {
    const messages: Person[] = [];
    const notSent: NotSent[] = [];
    const listed = new Set<string>();
    for (const [index, args] of entries.entries()) {
      try {
        // Each entry gets its own invocation, as if it were its own call.
        const prepared = await deps.replies?.prepare(
          { ...call, invocationId: `${call.invocationId}:${index}` },
          tool,
          args,
        );
        if (!prepared) throw new Error("This is not a reply in an email thread.");
        if ("settled" in prepared) {
          notSent.push({
            to: String(args.reply_to_uuid ?? ""),
            reason: String(object(prepared.settled)?.reason ?? "not prepared"),
          });
          continue;
        }
        const draft = MailReplySchema.parse(object(prepared.evidence)?.mailReplyApproval);
        const to = draft.to.join(", ").toLowerCase();
        if (listed.has(to)) {
          notSent.push({ to, reason: `${to} is listed twice; one email goes to them.` });
          continue;
        }
        listed.add(to);
        messages.push({ to, request: prepared.request, evidence: prepared.evidence ?? null });
      } catch (error) {
        notSent.push({
          to: String(args.reply_to_uuid ?? ""),
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { messages, notSent };
  }

  /** One person's message, once, under their own effect. */
  async function sendOne(
    call: ToolCall,
    batchKey: string,
    createdAt: Date,
    person: Person,
  ): Promise<Record<string, unknown>> {
    const key = personKey(batchKey, person.to);
    const draft = MailReplySchema.parse(object(person.evidence)?.mailReplyApproval);
    const claimed = await deps.effects.claim({
      scope: call.scope,
      runId: call.operationId,
      kind: tool.name,
      idempotencyKey: key,
      request: person.request,
    });
    try {
      // The person's effect carries the reply it shows, as a single reply card's does, so
      // the role's reply records and duplicate checks read it the same way.
      await deps.prisma.externalEffect.updateMany({
        where: { id: claimed.effectId, status: "intended" },
        data: { result: person.evidence as never },
      });
      const outcome = await sendPerson(call, person.request, claimed.effectId, key, {
        result: person.evidence,
        createdAt,
        recipients: [...draft.to, ...draft.cc, ...draft.bcc],
      });
      return outcome.status === "unknown"
        ? {
            to: person.to,
            status: "unknown",
            reason: failureText(outcome.result) ?? "The outcome is unknown.",
          }
        : { to: person.to, status: "sent", result: outcome.result };
    } catch (error) {
      return {
        to: person.to,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
