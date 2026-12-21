import type { Actor, MessageBlock, RecruitingSourceRef } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema, RecruitingMaterialReadPayloadSchema } from "@rakazo/contracts";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient, SourceMessage } from "@rakazo/db";
import {
  absorbedRecruiterMessages,
  humanMessageInclude,
  isNativeHumanMessage,
  IsolationError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { RecruitingSourceCheckError } from "./recruiting-errors.js";

/** A message as a source: where it is, never what it says. */
export function humanMessageSource(message: SourceMessage): RecruitingSourceRef {
  const text = (message.blocks as { kind: string }[]).findIndex((block) => block.kind === "text");
  return {
    id: `human-message:${message.id}`,
    kind: "original_material",
    anchor: {
      kind: "message",
      messageId: message.id,
      locator: text < 0 ? "blocks[0]" : `blocks[${text}].text`,
    },
    readState: "read",
    readAt: new Date().toISOString(),
  };
}

/** The person's current message as a role citation, used when a criterion arrives uncited. */
function currentMessageSourceRef(
  message:
    | {
        id: string;
        role: string;
        botId: string | null;
        blocks: readonly MessageBlock[];
      }
    | null
    | undefined,
) {
  if (message?.role !== "user" || message.botId !== null) return undefined;
  const blockIndex = message.blocks.findIndex(
    (block) => block.kind === "text" && block.text.trim().length > 0,
  );
  const block = message.blocks[blockIndex];
  if (block?.kind !== "text") return undefined;
  return {
    id: "current-message-source",
    kind: "original_material",
    anchor: {
      kind: "message",
      messageId: message.id,
      locator: `blocks[${blockIndex}].text`,
    },
    readState: "read",
    readAt: new Date().toISOString(),
    quote: block.text.trim(),
  };
}

/**
 * The citation the runtime records for a message citation: the run's own message (the newest
 * person's message it took in). The model is not shown message ids.
 */
export async function runMessageCitation(
  prisma: PrismaClient,
  sourceMessageId: string | null,
  turnMessage?: Parameters<typeof currentMessageSourceRef>[0],
): Promise<ReturnType<typeof currentMessageSourceRef>> {
  const load = (id: string) =>
    prisma.message.findUnique({
      where: { id },
      select: { id: true, role: true, botId: true, blocks: true, runId: true },
    });
  let source = turnMessage && turnMessage.id === sourceMessageId
    ? turnMessage
    : sourceMessageId ? await load(sourceMessageId) : null;
  // Work handed over by Kruit: the recruiter's own message is the one the handing-over run took in.
  const handed = (source?.blocks as MessageBlock[] | undefined)?.find(
    (block) => block.kind === "bot_message_received",
  );
  if (handed?.kind === "bot_message_received" && handed.returnToMessageId) {
    const outbound = await load(handed.returnToMessageId);
    const run = outbound?.runId
      ? await prisma.run.findUnique({
          where: { id: outbound.runId },
          select: { sourceMessageId: true },
        })
      : null;
    source = run?.sourceMessageId ? await load(run.sourceMessageId) : null;
  }
  return currentMessageSourceRef(
    source ? { ...source, blocks: source.blocks as MessageBlock[] } : turnMessage,
  );
}

type LooseRecord = Record<string, unknown>;
const looseRecord = (value: unknown): value is LooseRecord =>
  !!value && typeof value === "object" && !Array.isArray(value);
const looseArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Fill a role save from the server's own records before it is checked, so a value the model
 * copied imperfectly never rejects the save. Ownership is unchanged: every artifact, message and
 * role read here is scoped to the actor, and the save still runs every isolation check.
 * - A file reference takes its fingerprint from the file row and its url and read time from the
 *   native read receipt; a role reference without a selection reads the extracted text.
 * - A file id that is no file of this person, beside exactly one real file, is that file.
 * - An update or revise acts on the conversation's current role.
 * - A brief that cites a source id the save does not define cites the recruiter's message that
 *   holds that value (else their latest message) for their own words, or the role's only
 *   material for JD facts.
 * - A criterion with no brief rule gets the rule its priority implies.
 */
export async function fillRecruitingRoleArgs(
  prisma: PrismaClient,
  actor: Actor,
  context: {
    threadId: string;
    run?: { id: string; botId: string; threadId: string; sourceMessageId: string | null };
    currentMessageId?: string;
  },
  args: LooseRecord,
): Promise<LooseRecord> {
  if (args.operation !== "update" && args.operation !== "revise") return args;
  const ids = new Set<string>();
  const earlier = new Map<string, string>();
  const excerptKey = (sourceId: unknown, messageId: string) => JSON.stringify([sourceId, messageId]);
  const messageOf = (record: LooseRecord) =>
    looseRecord(record.anchor) && record.anchor.kind === "message" &&
    typeof record.anchor.messageId === "string" ? record.anchor.messageId : null;
  const artifactOf = (value: unknown) => {
    const anchor = looseRecord(value) ? value.anchor : undefined;
    return looseRecord(anchor) &&
      anchor.kind === "artifact" &&
      looseRecord(anchor.artifact) &&
      typeof anchor.artifact.artifactId === "string"
      ? anchor.artifact.artifactId
      : null;
  };
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (looseRecord(value)) {
      const id = artifactOf(value);
      if (id) ids.add(id);
      const messageId = messageOf(value);
      if (context.run && messageId && messageId !== context.currentMessageId)
        earlier.set(excerptKey(value.id, messageId), messageId);
      Object.values(value).forEach(collect);
    }
  };
  collect(args);
  const [thread, files, events] = await Promise.all([
    prisma.thread
      .findUniqueOrThrow({
        where: { id: context.threadId },
        select: { spaceId: true, userId: true, activeRecruitingRoleId: true },
      })
      .then((row) => (row.spaceId === actor.spaceId && row.userId === actor.userId ? row : null)),
    ids.size
      ? prisma.artifact.findMany({
          where: { id: { in: [...ids] }, spaceId: actor.spaceId, userId: actor.userId },
          select: { id: true, hash: true },
        })
      : [],
    ids.size
      ? prisma.event.findMany({
          where: {
            spaceId: actor.spaceId,
            type: "recruiting.material.read",
            OR: [...ids].map((id) => ({
              payload: { path: ["artifact", "artifactId"], equals: id },
            })),
          },
          select: { payload: true },
        })
      : [],
  ]);
  const hashes = new Map(files.map((file) => [file.id, file.hash]));
  const soleFile = hashes.size === 1 ? [...hashes.keys()][0] : undefined;
  const receipts = new Map<string, { url: string; readAt: string }>();
  for (const event of events) {
    const payload = RecruitingMaterialReadPayloadSchema.safeParse(event.payload);
    if (
      payload.success &&
      hashes.get(payload.data.artifact.artifactId) === payload.data.artifact.sha256
    )
      receipts.set(payload.data.artifact.artifactId, {
        url: payload.data.url,
        readAt: payload.data.readAt,
      });
  }
  const excerpts = new Map<string, LooseRecord>();
  const prior = new Map<string, LooseRecord>();
  const fill = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(fill);
    if (!looseRecord(value)) return value;
    const record = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fill(item)]),
    );
    const messageId = messageOf(value);
    if (context.run && messageId && messageId !== context.currentMessageId) {
      const excerpt = excerpts.get(excerptKey(record.id, messageId));
      if (excerpt) return excerpt;
      const source = prior.get(messageId);
      if (!source)
        throw new RecruitingSourceCheckError(String(record.id),
          "Use a message already read for this role, or omit messageId to cite the current request.");
      return { ...source, id: record.id, kind: record.kind };
    }
    const cited = artifactOf(value);
    // Staging 11-26: one of two citations of the same PDF had a letter added to its id, and the
    // whole save was refused. An id that is no file of this person, in a save that cites exactly
    // one real file, is that file.
    const id = cited && !hashes.has(cited) && soleFile ? soleFile : cited;
    const hash = id ? hashes.get(id) : undefined;
    if (!id || !hash || !looseRecord(record.anchor)) return record;
    if (id !== cited) getLogger().warn("recruiting.source.repaired", { reason: "file_id_unknown" });
    const anchor = record.anchor as LooseRecord;
    const filled: LooseRecord = {
      ...record,
      anchor: {
        ...anchor,
        artifact: { ...(anchor.artifact as LooseRecord), artifactId: id, sha256: hash },
        ...(record.selection === undefined ? { locator: "text" } : {}),
      },
    };
    const receipt = receipts.get(id);
    if (receipt && record.kind === "original_material") return { ...filled, ...receipt };
    if (filled.readState === "unread") return filled;
    // A file has no read receipt: the read time is the server's, never the model's. The citation
    // the role already saved keeps its time; a new one is read no later than this save.
    const kept = savedReadAt.get(`${String(record.id)}\u0000${id}`);
    return { ...filled, readAt: kept ?? new Date().toISOString() };
  };
  const revision =
    (args.operation === "update" || earlier.size) && thread?.activeRecruitingRoleId
      ? await prisma.recruitingRole
          .findFirst({
            where: {
              id: thread.activeRecruitingRoleId,
              spaceId: actor.spaceId,
              userId: actor.userId,
            },
            select: { currentRevisionId: true },
          })
          .then((role) =>
            role
              ? prisma.recruitingRoleRevision.findUnique({
                  where: { id: role.currentRevisionId },
                  select: { sourceRefs: true, criteria: true },
                })
              : null,
          )
      : null;
  // Full revisions can reuse an excerpt without inheriting the old requirements or rules.
  const saved = args.operation === "update" ? revision : null;
  const savedReadAt = new Map<string, string>();
  const previousSources = [
    ...looseArray(revision?.sourceRefs),
    ...looseArray(revision?.criteria).flatMap((criterion) =>
      looseRecord(criterion) ? looseArray(criterion.sourceRefs) : [],
    ),
  ];
  for (const source of previousSources) {
    if (looseRecord(source)) {
      const id = messageOf(source);
      if (id && source.readState === "read" && source.quote) {
        const key = excerptKey(source.id, id);
        if (earlier.delete(key)) excerpts.set(key, source);
      }
    }
    const file = artifactOf(source);
    if (saved && file && looseRecord(source) && typeof source.readAt === "string")
      savedReadAt.set(`${String(source.id)}\u0000${file}`, source.readAt);
  }
  if (context.run && earlier.size) {
    const { run } = context;
    if (!thread || run.threadId !== context.threadId) throw new IsolationError();
    const pending = new Set(earlier.values());
    const admitted = run.sourceMessageId && pending.has(run.sourceMessageId)
      ? await prisma.message.findMany({
          where: { id: run.sourceMessageId, threadId: run.threadId }, include: humanMessageInclude,
        })
      : [];
    if ([...pending].some((id) => id !== run.sourceMessageId))
      admitted.push(...await absorbedRecruiterMessages(prisma, run));
    for (const msg of admitted) {
      if (!pending.has(msg.id) || !isNativeHumanMessage(msg)) continue;
      const block = MessageBlockSchema.array().parse(msg.blocks).find((b) => b.kind === "text");
      if (block?.text.trim()) prior.set(msg.id, { ...humanMessageSource(msg), quote: block.text.trim() });
    }
  }
  const filled = fill(args) as LooseRecord;
  if (
    (filled.operation === "update" || filled.operation === "revise") &&
    thread?.activeRecruitingRoleId
  )
    filled.roleId = thread.activeRecruitingRoleId;
  // One source ID names one reference. A reused ID on a different reference (another quote) gets
  // a fresh ID instead of failing the save; citations by the old ID keep the first reference.
  const byId = new Map<string, string>();
  for (const source of saved ? previousSources : [])
    if (looseRecord(source) && typeof source.id === "string")
      byId.set(source.id, stableJsonValue(source));
  const distinct = (references: unknown) =>
    Array.isArray(references)
      ? references.map((source) => {
          if (!looseRecord(source) || typeof source.id !== "string") return source;
          const value = stableJsonValue(source);
          let id = source.id;
          for (let n = 2; byId.has(id) && byId.get(id) !== value; n++) id = `${source.id}-${n}`;
          byId.set(id, value);
          return id === source.id ? source : { ...source, id };
        })
      : references;
  filled.sourceRefs = distinct(filled.sourceRefs);
  if (filled.sourceRefs === undefined) delete filled.sourceRefs;
  const criterionList = looseRecord(filled.criteria)
    ? looseArray(filled.criteria.upsert)
    : looseArray(filled.criteria);
  const deduped = criterionList.map((criterion) =>
    looseRecord(criterion)
      ? { ...criterion, sourceRefs: distinct(criterion.sourceRefs) }
      : criterion,
  );
  if (Array.isArray(filled.criteria)) filled.criteria = deduped;
  else if (looseRecord(filled.criteria) && Array.isArray(filled.criteria.upsert))
    filled.criteria = { ...filled.criteria, upsert: deduped };
  if (!looseRecord(filled.brief)) return filled;
  // Brief citations and rules resolve against the sources this save (and, for an update, the
  // current revision) defines.
  const criteria = [
    ...looseArray(filled.criteria),
    ...(looseRecord(filled.criteria) ? looseArray(filled.criteria.upsert) : []),
    ...looseArray(saved?.criteria),
  ].filter(looseRecord);
  const sources = [
    ...looseArray(filled.sourceRefs),
    ...criteria.flatMap((criterion) => looseArray(criterion.sourceRefs)),
    ...looseArray(saved?.sourceRefs),
  ].filter(looseRecord);
  const known = new Set(sources.map((source) => source.id));
  // The role's material: read pages first, then pasted messages, in the order the role lists them.
  const onPage = (source: LooseRecord) =>
    looseRecord(source.anchor) && source.anchor.kind === "artifact";
  const quoted = sources.filter(
    (source) =>
      source.kind === "original_material" &&
      (typeof source.quote === "string" ||
        (looseRecord(source.anchor) && source.anchor.kind === "message")),
  );
  const material = [
    ...new Map(
      [...quoted.filter(onPage), ...quoted.filter((source) => !onPage(source))].map((source) => [
        source.id,
        source,
      ]),
    ).values(),
  ];
  let humans: { id: string; text: string }[] | undefined;
  const humanMessages = async () => {
    humans ??= (
      await prisma.message.findMany({
        where: { threadId: context.threadId, role: "user", botId: null },
        include: humanMessageInclude,
        orderBy: { seq: "desc" },
        take: 50,
      })
    )
      .filter(isNativeHumanMessage)
      .map((message) => ({
        id: message.id,
        text: (message.blocks as { kind: string; text?: string }[])
          .flatMap((block) => (block.kind === "text" && block.text ? [block.text] : []))
          .join("\n"),
      }));
    return humans;
  };
  const resolve = async (id: unknown, origin: unknown, value: unknown) => {
    if (typeof id !== "string" || known.has(id) || /^human-message:.+/.test(id)) return id;
    const fromMaterial = origin === "jd" || origin === "hm" || !/^human/i.test(id);
    if (origin !== "user_instruction" && fromMaterial) {
      const text = typeof value === "string" ? value.trim() : "";
      const holder =
        (text && material.find((source) => String(source.quote).includes(text))) || material[0];
      return holder ? holder.id : id;
    }
    const messages = await humanMessages();
    const text = typeof value === "string" ? value.trim() : "";
    const holder = (text && messages.find((message) => message.text.includes(text))) || messages[0];
    return holder ? `human-message:${holder.id}` : id;
  };
  const brief = { ...filled.brief } as LooseRecord;
  for (const key of ["fields", "searchFilters", "rules"] as const) {
    if (!Array.isArray(brief[key])) continue;
    brief[key] = await Promise.all(
      (brief[key] as unknown[]).map(async (item) => {
        if (!looseRecord(item)) return item;
        const value = item.value ?? item.statement;
        const given = looseArray(item.sourceRefIds);
        // A sourced fact without a citation cites what holds it; "human" and "jd" are placeholders
        // that resolve() maps to the recruiter's message or the role's material.
        const wanted =
          given.length || item.origin === "inferred" || item.state === "missing"
            ? given
            : [item.origin === "user_instruction" ? "human" : "jd"];
        const refs = await Promise.all(wanted.map((ref) => resolve(ref, item.origin, value)));
        return {
          ...item,
          sourceRefIds: [...new Set(refs)].filter(
            (ref) =>
              given.includes(ref) ||
              known.has(ref as string) ||
              /^human-message:/.test(String(ref)),
          ),
        };
      }),
    );
  }
  // A question must ask about a field of this brief: one on a near-miss key ("Locations",
  // "work-location") moves to that field, and one on a field the brief lacks is dropped.
  if (Array.isArray(brief.questions) && Array.isArray(brief.fields)) {
    const loose = (key: unknown) =>
      String(key)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .replace(/s$/, "");
    const keys = brief.fields.flatMap((field) =>
      looseRecord(field) && typeof field.key === "string" ? [field.key] : [],
    );
    brief.questions = brief.questions.flatMap((question) => {
      if (!looseRecord(question) || keys.includes(question.fieldKey as string)) return [question];
      const key = keys.find((candidate) => loose(candidate) === loose(question.fieldKey));
      return key ? [{ ...question, fieldKey: key }] : [];
    });
  }
  if (Array.isArray(brief.questions))
    brief.questions = await Promise.all(
      brief.questions.map(async (question) =>
        looseRecord(question) && typeof question.answeredBySourceRefId === "string"
          ? {
              ...question,
              answeredBySourceRefId: await resolve(
                question.answeredBySourceRefId,
                "user_instruction",
                undefined,
              ),
            }
          : question,
      ),
    );
  const rules = Array.isArray(brief.rules) ? brief.rules : [];
  brief.rules = rules;
  const ruled = new Set(rules.flatMap((rule) => (looseRecord(rule) ? [rule.criterionId] : [])));
  const removed = new Set(looseRecord(filled.criteria) ? looseArray(filled.criteria.remove) : []);
  for (const criterion of criteria) {
    if (ruled.has(criterion.id) || removed.has(criterion.id)) continue;
    const cited = looseArray(criterion.sourceRefs).find(
      (source) => looseRecord(source) && typeof source.quote === "string",
    ) as LooseRecord | undefined;
    const source = cited ?? material[0];
    if (typeof source?.id !== "string") continue;
    ruled.add(criterion.id);
    rules.push({
      criterionId: criterion.id,
      origin:
        looseRecord(source.anchor) && source.anchor.kind === "message" ? "user_instruction" : "jd",
      effect: criterion.priority === "hard" ? "reject" : "flag",
      sourceRefIds: [source.id],
    });
  }
  return { ...filled, brief };
}
