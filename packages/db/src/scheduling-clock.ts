import { Temporal } from "@js-temporal/polyfill";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import { IsolationError } from "./scope.js";

/** Resolve the wall time as stated in its source zone; derive every other clock from that instant. */
export function convertInterviewTime(local: string, sourceZone: string, displayZones: string[]) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(local))
    throw new Error("Supply the original local date and time without an offset.");
  const wall = Temporal.PlainDateTime.from(local);
  const earlier = wall.toZonedDateTime(sourceZone, { disambiguation: "earlier" });
  const later = wall.toZonedDateTime(sourceZone, { disambiguation: "later" });
  if (!earlier.toPlainDateTime().equals(wall) || !later.toPlainDateTime().equals(wall))
    throw new Error("That local time does not exist. Check the proposed time with its source.");
  const options = earlier.equals(later) ? [earlier] : [earlier, later];
  return {
    needsClockChoice: options.length > 1,
    options: options.map(time => ({
      utc: time.toInstant().toString(),
      clocks: [...new Set([sourceZone, ...displayZones])].map(zone => {
        const zoned = time.withTimeZone(zone);
        return { zone, dateTime: zoned.toPlainDateTime().toString(), offset: zoned.offset };
      }),
    })),
  };
}

export function interviewClock(start: string, zone: string) {
  const instant = Temporal.Instant.from(start);
  const chosen = instant.toZonedDateTimeISO(zone);
  // A Z time is an instant returned by a connected calendar. An offset time states
  // both a local clock reading and the offset that the person is asking to use.
  const wall = start.endsWith("Z")
    ? chosen.toPlainDateTime()
    : Temporal.PlainDateTime.from(start.replace(/[+-]\d\d:\d\d$/, ""));
  const alternatives = (["earlier", "later"] as const).map((disambiguation) =>
    wall.toZonedDateTime(zone, { disambiguation }),
  );
  if (!alternatives.every((time) => time.toPlainDateTime().equals(wall)))
    throw new IsolationError(
      `The local time ${wall} does not exist in ${zone}. Ask for a different local time before preparing an invitation.`,
    );
  if (!chosen.toPlainDateTime().equals(wall))
    throw new IsolationError(
      `The supplied UTC offset does not match ${wall} in ${zone}. Check the source time before preparing an invitation.`,
    );
  if (alternatives[0]!.equals(alternatives[1]!)) return undefined;
  return alternatives.map((time, index) => {
    const id = new Date(time.epochMilliseconds).toISOString();
    const abbreviation = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "short",
    })
      .formatToParts(time.epochMilliseconds)
      .find((p) => p.type === "timeZoneName")!.value;
    return {
      id,
      offset: time.offset,
      abbreviation,
      selected: time.epochNanoseconds === instant.epochNanoseconds,
      label: `${index === 0 ? "First" : "Second"} · ${wall.toString({ smallestUnit: "minute" })} ${abbreviation} (UTC${time.offset})`,
    };
  });
}

type Choice = {
  source: "candidate_email" | "recruiter_message";
  quote: string;
};
type Source = {
  id: string;
  text: string;
  seq?: number;
  replyToMessageId?: string | null;
  cardAnswer?: boolean;
  questionRunId?: string | null;
};
function containsQuote(text: string, quote: string) {
  const literal = quote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = /^[\p{L}\p{N}]/u.test(quote) ? "(?<![\\p{L}\\p{N}])" : "";
  const end = /[\p{L}\p{N}]$/u.test(quote) ? "(?![\\p{L}\\p{N}])" : "";
  return new RegExp(start + literal + end, "u").test(text);
}
const sourceColumns = {
  id: true,
  runId: true,
  threadId: true,
  role: true,
  botId: true,
  blocks: true,
  seq: true,
  replyToMessageId: true,
} as const;
function humanSource(
  message: Prisma.MessageGetPayload<{ select: typeof sourceColumns }> | null | undefined,
  threadId: string,
): Source | undefined {
  if (!message || message.threadId !== threadId || message.role !== "user" || message.botId)
    return undefined;
  const words = MessageBlockSchema.array()
    .parse(message.blocks)
    .filter((b) => b.kind === "text");
  return {
    id: message.id,
    seq: message.seq,
    replyToMessageId: message.replyToMessageId,
    text: words.map((b) => b.text).join("\n"),
    cardAnswer: words.some((b) => b.cardAnswer === true),
    questionRunId: message.runId,
  };
}
export async function confirmInterviewClock(
  prisma: PrismaClient,
  input: {
    runId: string;
    threadId: string;
    userId: string;
    spaceId: string;
    start: string;
    zone: string;
    candidateEmail: string;
    choice?: Choice;
    email?: Source;
  },
) {
  const options = interviewClock(input.start, input.zone);
  if (!options) return undefined;
  const selected = options.find((opt) => opt.selected)!;
  const other = options.find((opt) => !opt.selected)!;
  const clarify = (reason = "No choice was supplied.") =>
    new IsolationError(
      `This local time occurs twice in ${input.zone}. Ask which occurrence they mean for ${input.candidateEmail} before booking; include this candidate address in the question. ${reason} Pass these two options unchanged to ask_user: ${JSON.stringify(options.map((o) => o.label))}. Once identified, pass clockChoice with the source and their exact words.`,
    );
  const evidence = input.choice;
  if (!evidence) throw clarify();
  let source = input.email;
  if (evidence.source === "recruiter_message") {
    const run = await prisma.run.findFirst({
      where: {
        id: input.runId,
        threadId: input.threadId,
        userId: input.userId,
        spaceId: input.spaceId,
      },
      select: { botId: true, prompt: true, sourceMessage: { select: sourceColumns } },
    });
    if (!run) throw clarify("The recruiter request does not belong to this conversation.");
    source = humanSource(run.sourceMessage, input.threadId);
    // Resuming a native question can retain the original request as the run source.
    // Its card answer is an authenticated human message in the same conversation.
    if (!source || !containsQuote(source.text, evidence.quote)) {
      const answer = await prisma.sessionInput.findFirst({
        where: {
          session: {
            spaceId: input.spaceId,
            userId: input.userId,
            threadId: input.threadId,
            botId: run.botId,
          },
          kind: "cardAnswer",
          messageId: { not: null },
          OR: [
            { operationId: input.runId },
            { payload: { path: ["runId"], equals: input.runId } },
            // The SDK may act on this button before acknowledging delivery. Both the
            // run's prompt and the pending native input carry the recruiter's exact answer.
            ...(run.prompt && containsQuote(run.prompt, evidence.quote)
              ? [
                  {
                    operationId: null,
                    deliveredAt: null,
                    payload: { path: ["text"], equals: run.prompt },
                  },
                ]
              : []),
          ],
        },
        select: { messageId: true },
        orderBy: { seq: "desc" },
      });
      if (answer?.messageId) {
        const message = await prisma.message.findFirst({
          where: { id: answer.messageId, threadId: input.threadId, role: "user", botId: null },
          select: sourceColumns,
        });
        source = humanSource(message, input.threadId);
      }
    }
  }
  if (!source || !containsQuote(source.text, evidence.quote))
    throw clarify("The quoted choice was not found in the specified source.");
  // Offset/zone labels identify an instant mechanically. Free text is interpreted by the
  // agent only against an actual earlier two-option question in this role. Keep its words
  // on the approval so the recruiter can check the interpretation before any write.
  const mentions = (words: string, label: string) =>
    words
      .split(/[^\p{L}\p{N}:+-]+/u)
      .some(
        (token) =>
          token.toUpperCase() === label.toUpperCase() ||
          token.toUpperCase() === `UTC${label}` ||
          token.toUpperCase() === `GMT${label}`,
      );
  const specified = (words: string, o: typeof selected) =>
    mentions(words, o.abbreviation) || mentions(words, o.offset);
  if (specified(evidence.quote, other)) throw clarify("The quote names the other occurrence.");
  if (source.cardAnswer || !specified(evidence.quote, selected) || specified(source.text, other)) {
    if (source.seq === undefined)
      throw clarify("The email does not identify this occurrence unambiguously.");
    const priorQuestion = await prisma.message.findFirst({
      where: {
        threadId: input.threadId,
        role: "bot",
        ...(source.cardAnswer && source.questionRunId ? { runId: source.questionRunId } : {}),
        ...(source.replyToMessageId ? { id: source.replyToMessageId } : {}),
        seq: { lt: source.seq },
        blocks: {
          array_contains: [{ kind: "ask", actions: options.map((o) => ({ label: o.label })) }],
        },
      },
      select: { blocks: true },
      orderBy: { seq: "desc" },
    });
    if (!priorQuestion)
      throw clarify("There is no matching two-occurrence question for this answer.");
    const ask = MessageBlockSchema.array()
      .parse(priorQuestion.blocks)
      .find(
        (b) =>
          b.kind === "ask" &&
          input.candidateEmail.length > 0 &&
          containsQuote(b.text.toLowerCase(), input.candidateEmail.toLowerCase()) &&
          options.every((o) => b.actions?.some((a) => a.label === o.label)),
      );
    if (ask?.kind !== "ask")
      throw clarify("The answered question did not identify this candidate.");
    const chosenButton = ask.actions?.find((a) => a.id === ask.answer);
    if (chosenButton && chosenButton.label !== selected.label)
      throw clarify("The recruiter chose the other occurrence.");
    // Plain messages can arrive without a reply link. The native question's recorded
    // answer must then agree with the actual source instead of reusing an older question.
    if (
      !source.replyToMessageId &&
      !chosenButton &&
      (!ask.answer || !containsQuote(ask.answer, evidence.quote))
    )
      throw clarify("The source is not an answer to this question.");
  }
  return {
    source: evidence.source,
    sourceId: source.id,
    quote: evidence.quote,
  };
}
