import { createHash } from "node:crypto";
import { type HistoryReadInput, type HistorySearchInput, type MessageBlock, type RoleReportReferences, roleChatPath, RecruitingCandidateSubsetResultSchema } from "@rakazo/contracts";
import type { BoundApprovalRoute } from "@rakazo/core";
import {
  BACKGROUND_RUN_TRIGGERS,
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  messageFileReferences,
} from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { isStageModelAccount } from "./stage-model-account.js";

/** Only the executor supplies scope; tool arguments cannot widen it. */
export interface HistoryScope {
  spaceId: string;
  userId: string;
  threadId: string;
  botId: string;
  channelId?: string;
  /** Server-captured history boundary. Search excludes the active request and later messages. */
  searchBeforeSeq?: number;
}
/** Embeds a search query with the same model the stored message vectors used; null when unavailable. */
export type HistoryQueryEmbedder = (
  query: string,
) => Promise<{ model: string; vector: number[] } | null>;
/** Below this cosine similarity a message is not about the query; nothing is better than noise. */
const MEANING_MIN_SIMILARITY = 0.3;
const similarity = (vector: number[]) =>
  Prisma.sql`(SELECT sum(a * b) FROM unnest(e.embedding, ${vector}::float8[]) AS v(a, b))`;

/** Embed the query, or null when there is no embedder or it fails: search must not fail on it. */
async function queryVector(
  prisma: PrismaClient,
  userId: string,
  embed: HistoryQueryEmbedder | undefined,
  query: string,
) {
  if (!embed) return null;
  try {
    // A miss is the only history read that can spend outside the model lease.
    if (process.env.MODAL_ENVIRONMENT === "test") {
      const owner = await prisma.user.findUnique({
        where: { id: userId },
        select: { email: true },
      });
      if (!owner?.email || isStageModelAccount(owner.email)) return null;
    }
    return await embed(query);
  } catch {
    return null;
  }
}
interface HistoryRow {
  id: string;
  seq: number;
  role: string;
  runId: string | null;
  replyToMessageId: string | null;
  createdAt: Date;
  blocks: Prisma.JsonValue;
  groupId?: string | null;
}
// Bound complete JSON pages, including cursors. Current retains Pi's legacy 12k
// result clipping; newer strategies preserve structured results within their context budget.
const MAX_RESPONSE_BYTES = 10_000;
const LINK_PAGE_SIZE = 5;
function bounded<
  T extends {
    messages: ReturnType<typeof reference>[];
    receipt?: {
      text: string;
      textOffset: number;
      nextTextOffset: number | null;
      truncated: boolean;
    } | null;
  },
>(response: T): T {
  const refs: Array<{
    text: string;
    textOffset: number;
    nextTextOffset: number | null;
    truncated: boolean;
  }> = [...response.messages];
  if (response.receipt) refs.push(response.receipt);
  if ("runs" in response) {
    const runs = response.runs as Array<{
      outcomes: ReturnType<typeof reference>[];
    }>;
    refs.push(...runs.flatMap((run) => run.outcomes));
  }
  while (Buffer.byteLength(JSON.stringify(response), "utf8") > MAX_RESPONSE_BYTES) {
    const longest = refs.reduce<(typeof refs)[number] | undefined>(
      (best, ref) => (!best || ref.text.length > best.text.length ? ref : best),
      undefined,
    );
    if (!longest || longest.text.length < 2)
      throw new Error("History metadata exceeds response budget");
    let end = Math.floor(longest.text.length / 2);
    if (
      /^[\uDC00-\uDFFF]/.test(longest.text.slice(end)) &&
      /[\uD800-\uDBFF]$/.test(longest.text.slice(0, end))
    )
      end--;
    if (end === 0) throw new Error("History metadata exceeds response budget");
    longest.text = longest.text.slice(0, end);
    longest.truncated = true;
    longest.nextTextOffset = longest.textOffset + longest.text.length;
  }
  return response;
}
export const searchableText = Prisma.sql`jsonb_path_query_array(m.blocks,
  '$[*] ? (@.kind == "text" || @.kind == "channel_message" || @.kind == "bot_message_received" || @.kind == "bot_message_sent" || @.kind == "handoff").text')::text || jsonb_path_query_array(m.blocks, '$[*] ? (@.kind == "subagent").task')::text || jsonb_path_query_array(m.blocks, '$[*] ? (@.kind == "subagent").result')::text`;
/** Original wording may sit inside a PostgreSQL lexeme, especially in unsegmented text. */
function containsOriginalWording(query: string) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements(m.blocks) AS part(block)
    CROSS JOIN (SELECT lower(${query}::text) AS needle) AS literal
    WHERE CASE WHEN block->>'kind' IN ('text','channel_message','bot_message_received','bot_message_sent','handoff')
      THEN strpos(lower(block->>'text'), needle) > 0
      WHEN block->>'kind' = 'candidate_subset' THEN strpos(lower(block#>>'{result,criterion}'), needle) > 0
      WHEN block->>'kind' = 'subagent'
      THEN strpos(lower(block->>'task'), needle) > 0 OR strpos(lower(block->>'result'), needle) > 0
      ELSE false END
  )`;
}
const columns = Prisma.sql`m.id, m.seq, m.role, m."runId", m."replyToMessageId", m."createdAt", m.blocks, t."groupId" AS "groupId"`;
const MINE_SNIPPET_LENGTH = 200;

/**
 * Messages visible to this run. `thread` "conversation" is the current thread through this
 * bot's own authorization; "mine" is every other conversation owned by the same user in the
 * same Space (their bots' threads and their group chats), optionally one given thread. Other
 * users' threads in the Space are never visible under either mode.
 */
function visible(
  scope: HistoryScope,
  thread: "conversation" | { mine: string | null } = "conversation",
): Prisma.Sql {
  const channel = scope.channelId;
  const owned =
    thread === "conversation"
      ? Prisma.sql`t.id = ${scope.threadId}
    AND (t."botId" = ${scope.botId} OR (t."botId" IS NULL AND EXISTS (
      SELECT 1 FROM chat_groups g JOIN chat_group_members member ON member."groupId" = g.id
      WHERE g.id = t."groupId" AND g."spaceId" = ${scope.spaceId} AND g."userId" = ${scope.userId}
        AND g."archivedAt" IS NULL AND member."botId" = ${scope.botId}
    )))`
      : Prisma.sql`${thread.mine ? Prisma.sql`t.id = ${thread.mine}` : Prisma.sql`t.id <> ${scope.threadId}`}
    AND ((t."botId" IS NOT NULL AND EXISTS (SELECT 1 FROM bots owner WHERE owner.id = t."botId"
      AND owner."spaceId" = ${scope.spaceId} AND owner."userId" = ${scope.userId} AND owner."archivedAt" IS NULL))
      OR (t."groupId" IS NOT NULL AND EXISTS (SELECT 1 FROM chat_groups g WHERE g.id = t."groupId"
      AND g."spaceId" = ${scope.spaceId} AND g."userId" = ${scope.userId} AND g."archivedAt" IS NULL)))`;
  return Prisma.sql`
    ${owned} AND t."spaceId" = ${scope.spaceId}
    AND t."userId" = ${scope.userId}
    AND EXISTS (SELECT 1 FROM bots b WHERE b.id = ${scope.botId}
      AND b."spaceId" = ${scope.spaceId} AND b."userId" = ${scope.userId}
      AND b."archivedAt" IS NULL)
    ${
      channel
        ? Prisma.sql`AND (
      (m.role = 'user' AND m.blocks @> ${JSON.stringify([{ kind: "channel_message", channelId: channel }])}::jsonb)
      OR (m.role = 'bot' AND EXISTS (
        SELECT 1 FROM runs r JOIN messages source ON source.id = r."sourceMessageId"
        WHERE r.id = m."runId" AND r."threadId" = t.id
          AND r."spaceId" = ${scope.spaceId} AND r."userId" = ${scope.userId}
          AND r."botId" = ${scope.botId} AND source."threadId" = t.id
          AND source.blocks @> ${JSON.stringify([{ kind: "channel_message", channelId: channel }])}::jsonb
      )))`
        : Prisma.empty
    }
  `;
}
/** Cite only verbatim criterion sources from the recruiter's own conversation for this role. */
export async function roleReportEvidence(
  db: Pick<PrismaClient, "$queryRaw">,
  scope: HistoryScope,
  roleId: string,
) {
  const sources = await db.$queryRaw<{ messageId: string; quote: string }[]>(Prisma.sql`
    SELECT DISTINCT m.id AS "messageId", ref->>'quote' AS quote
    FROM recruiting_roles r
    JOIN threads t ON t.id=r."sourceThreadId" AND t."activeRecruitingRoleId"=r.id
      AND t."userId"=r."userId" AND t."spaceId"=r."spaceId"
    JOIN recruiting_role_revisions v ON v.id=r."currentRevisionId" AND v."roleId"=r.id
    CROSS JOIN LATERAL jsonb_array_elements(v.criteria) criterion
    CROSS JOIN LATERAL jsonb_array_elements(criterion->'sourceRefs') ref
    JOIN messages m ON m.id=ref->'anchor'->>'messageId' AND m."threadId"=t.id
      AND m.role='user' AND m."botId" IS NULL
    WHERE ${visible(scope)} AND r.id=${roleId} AND r."archivedAt" IS NULL
      AND ref->>'kind' IN ('original_material','recruiter_verified') AND ref->'anchor'->>'kind'='message'
      AND length(trim(ref->>'quote'))>0
      AND NOT EXISTS (SELECT FROM external_messages e WHERE e."threadMessageId"=m.id)
      AND EXISTS (SELECT FROM jsonb_array_elements(m.blocks) b
        WHERE b->>'kind'='text' AND strpos(b->>'text',ref->>'quote')>0)
    ORDER BY 1,2`);
  const report = await readRoleReport(db, scope, roleId, scope);
  return {
    threadId: scope.threadId,
    sources,
    ...(report?.latestPublishedReport ? { latestPublishedReport: report.latestPublishedReport } : {}),
  };
}

/** The directory and the report tool address the same original messages in the active role.
 * A text reply is the role's own wording; only a published subset can attest group membership. */
export async function readRoleReport(
  db: Pick<PrismaClient, "$queryRaw">,
  actor: Pick<HistoryScope, "spaceId" | "userId">,
  roleId: string,
  authorScope?: HistoryScope,
  referencesOnly = false,
) {
  if (authorScope?.channelId) return null;
  // Each kind has a different source of authority. Seek the newest eligible message for each
  // independently; a membership or run check on every historical chat message is unnecessary.
  const latest = (kind: "candidate_subset" | "role_reply", predicate: Prisma.Sql) => Prisma.sql`(
    SELECT m.id AS "messageId", ${kind}::text AS kind, ${referencesOnly ? Prisma.sql`NULL::jsonb` : Prisma.sql`m.blocks`} AS blocks
    FROM messages m WHERE m."threadId"=t.id AND m.role='bot' AND ${predicate}
      AND EXISTS (SELECT FROM chat_group_members member WHERE member."groupId"=g.id AND member."botId"=m."botId")
      AND NOT EXISTS (SELECT FROM external_messages x WHERE x."threadMessageId"=m.id)
      ${authorScope ? Prisma.sql`AND ${visible(authorScope)} AND m."botId"=${authorScope.botId}` : Prisma.empty}
    ORDER BY m.seq DESC LIMIT 1)`;
  const subsetMessage = latest("candidate_subset", Prisma.sql`m.blocks @> jsonb_build_array(jsonb_build_object(
    'kind','candidate_subset','result',jsonb_build_object('roleId',r.id,'roleRevisionId',r."currentRevisionId")))`);
  const roleReply = latest("role_reply", Prisma.sql`EXISTS (
    SELECT FROM runs n WHERE n.id=m."runId" AND n."threadId"=t.id AND n."spaceId"=r."spaceId"
      AND n."userId"=r."userId" AND n."botId"=m."botId" AND n."initialRecruitingRoleRevisionId"=r."currentRevisionId"
      AND n.trigger NOT IN (${Prisma.join(BACKGROUND_RUN_TRIGGERS)}))
    AND EXISTS (SELECT FROM jsonb_array_elements(m.blocks) b WHERE b->>'kind'='text' AND length(trim(b->>'text'))>0)`);
  const messages = await db.$queryRaw<{
    messageId: string; roleId: string; roleRevisionId: string; threadId: string; groupId: string;
    kind: "candidate_subset" | "role_reply"; blocks: Prisma.JsonValue;
  }[]>(Prisma.sql`
    SELECT chosen."messageId", r.id AS "roleId", r."currentRevisionId" AS "roleRevisionId",
      t.id AS "threadId", g.id AS "groupId", chosen.kind, chosen.blocks
    FROM recruiting_roles r JOIN threads t ON t.id=r."sourceThreadId" AND t."activeRecruitingRoleId"=r.id
      AND t."spaceId"=r."spaceId" AND t."userId"=r."userId"
    JOIN chat_groups g ON g.id=t."groupId" AND g."spaceId"=t."spaceId" AND g."userId"=t."userId" AND g."archivedAt" IS NULL
    CROSS JOIN LATERAL (${subsetMessage} UNION ALL ${roleReply}) chosen
    WHERE r.id=${roleId} AND r."spaceId"=${actor.spaceId} AND r."userId"=${actor.userId} AND r."archivedAt" IS NULL`);
  const first = messages[0];
  if (!first) return null;
  const references: RoleReportReferences = {
    roleId: first.roleId, roleRevisionId: first.roleRevisionId, groupId: first.groupId, threadId: first.threadId,
  };
  const published = messages.find((row) => row.kind === "candidate_subset");
  const reply = messages.find((row) => row.kind === "role_reply");
  if (published) references.publishedMessageId = published.messageId;
  if (reply) references.replyMessageId = reply.messageId;
  references.roleChatLinks = {
    ...(published ? { publishedReport: roleChatPath(first.groupId, published.messageId) } : {}),
    ...(reply ? { latestReply: roleChatPath(first.groupId, reply.messageId) } : {}),
  };
  const blocks = (raw: Prisma.JsonValue | undefined) => Array.isArray(raw)
    ? raw.filter((b): b is Prisma.JsonObject => !!b && typeof b === "object" && !Array.isArray(b)) : [];
  const subset = blocks(published?.blocks).filter((b) => b.kind === "candidate_subset")
    .map((b) => RecruitingCandidateSubsetResultSchema.safeParse(b.result))
    .find((r) => r.success && r.data.roleRevisionId === first.roleRevisionId && r.data.roleId === first.roleId);
  const text = blocks(reply?.blocks).filter((b) => b.kind === "text" && typeof b.text === "string")
    .map((b) => b.text).join("\n\n");
  return {
    references,
    ...(published && subset?.success ? { latestPublishedReport: { messageId: published.messageId, result: subset.data } } : {}),
    ...(reply && text ? { latestRoleReply: { messageId: reply.messageId, text } } : {}),
  };
}

/** Exact public text blocks a role can preserve as an artifact. Reuse the history reader's
 * actor, membership and channel boundaries; hidden work and external transcripts are ineligible. */
export async function roleMessageTextBlocks(
  prisma: Pick<PrismaClient, "$queryRaw">,
  scope: HistoryScope,
  roleId: string,
  messageId: string,
  currentRequestId?: string | null,
): Promise<string[]> {
  const [row] = await prisma.$queryRaw<{ blocks: Prisma.JsonValue }[]>(Prisma.sql`
    SELECT m.blocks FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE ${visible(scope)} AND m.id = ${messageId} AND t."activeRecruitingRoleId" = ${roleId}
      AND (m.seq < ${scope.searchBeforeSeq ?? 0} OR m.id = ${currentRequestId ?? null})
      AND NOT EXISTS (SELECT FROM external_messages x WHERE x."threadMessageId" = m.id)
      AND ((m.role = 'user' AND m."botId" IS NULL) OR (m.role = 'bot' AND EXISTS (
        SELECT FROM runs r WHERE r.id = m."runId" AND r."threadId" = t.id
          AND r."spaceId" = t."spaceId" AND r."userId" = t."userId"
          AND r.trigger NOT IN (${Prisma.join(BACKGROUND_RUN_TRIGGERS)})
          AND (r."initialRecruitingRoleRevisionId" IS NULL OR EXISTS (
            SELECT FROM recruiting_role_revisions rev WHERE rev.id = r."initialRecruitingRoleRevisionId"
              AND rev."roleId" = ${roleId}
          ))
      )))
  `);
  if (!Array.isArray(row?.blocks)) return [];
  return (row.blocks as MessageBlock[]).flatMap((b) => (b.kind === "text" ? [b.text] : []));
}

function pageSize(value = 10): number {
  if (!Number.isInteger(value) || value < 1)
    throw new Error("History limit must be a positive integer");
  return Math.min(value, 20);
}
function date(value: string | undefined): Date | undefined {
  if (value === undefined) return;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error("Invalid history date");
  return parsed;
}
/** Text only: progress, commands, secret prompts and tool traces are not retrieval content. */
export function historyMessageText(blocks: Prisma.JsonValue): string {
  if (!Array.isArray(blocks)) return "";
  return (
    blocks.filter(
      (block) => block && typeof block === "object" && !Array.isArray(block),
    ) as MessageBlock[]
  )
    .flatMap((block) => {
      if (block.kind === "subagent") return [block.task, block.result ?? ""].filter(Boolean);
      if (block.kind === "candidate_subset") return [JSON.stringify(block.result)];
      return [
        "text",
        "channel_message",
        "bot_message_received",
        "bot_message_sent",
        "handoff",
      ].includes(block.kind) &&
        "text" in block &&
        typeof block.text === "string"
        ? [block.text]
        : [];
    })
    .join("\n");
}
function reference(row: HistoryRow, query = "", maxLength = 800, textOffset = 0) {
  const text = historyMessageText(row.blocks);
  const matchedTerm =
    query && !text.toLowerCase().includes(query.toLowerCase())
      ? (query.split(/\s+/).find((term) => text.toLowerCase().includes(term.toLowerCase())) ??
        query)
      : query;
  if (query) textOffset = Math.max(0, text.toLowerCase().indexOf(matchedTerm.toLowerCase()) - 40);
  return {
    messageId: row.id,
    seq: row.seq,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
    runId: row.runId,
    replyToMessageId: row.replyToMessageId,
    files: messageFileReferences(row.blocks),
    text: text.slice(textOffset, textOffset + maxLength),
    textOffset,
    nextTextOffset: textOffset + maxLength < text.length ? textOffset + maxLength : null,
    truncated: textOffset > 0 || textOffset + maxLength < text.length,
  };
}

/**
 * Tells the agent, in the result itself, whether the history holds evidence for the query, so
 * "not found" never depends on the prompt alone.
 */
function answerability(
  query: string,
  input: HistorySearchInput,
  found: number,
  closestOnly = false,
): { answerability: "found" | "partial" | "none"; missingEvidence?: string } {
  if (found && !closestOnly) return { answerability: "found" };
  const range = [
    input.after ? `from ${input.after}` : "",
    input.before ? `before ${input.before}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const where = `${input.scope === "mine" ? "the user's other conversations" : "this conversation"}${range ? ` ${range}` : ""}`;
  if (found)
    return {
      answerability: "partial",
      missingEvidence: `No message in ${where} has every word of "${query}"; these are only the closest matches. Read them before relying on one.`,
    };
  return {
    answerability: "none",
    missingEvidence: `No message in ${where} matches "${query}". This lookup did not locate the source. Read the relevant conversation or search again with a distinctive phrase${input.scope === "mine" ? "" : ' or scope "mine"'}.`,
  };
}

/** Other conversations of the same user: title, short snippet and a read_history reference. */
async function searchMine(
  prisma: PrismaClient,
  scope: HistoryScope,
  input: HistorySearchInput,
  query: string,
  limit: number,
  embed?: HistoryQueryEmbedder,
) {
  const before = date(input.before);
  const after = date(input.after);
  // ponytail: (createdAt, id) is the cursor because seq is per thread; the row tuple order is exact.
  const cursor =
    before && input.beforeMessageId
      ? Prisma.sql`AND (m."createdAt", m.id) < (${before}, ${input.beforeMessageId})`
      : before
        ? Prisma.sql`AND m."createdAt" < ${before}`
        : Prisma.empty;
  const originalScope = Prisma.sql`${visible(scope, { mine: null })}
      ${after ? Prisma.sql`AND m."createdAt" >= ${after}` : Prisma.empty}
      ${cursor}`;
  const rows = await prisma.$queryRaw<Array<MineRow>>(Prisma.sql`
    SELECT ${columns}, m."threadId" AS "threadId",
      (SELECT owner.name FROM bots owner WHERE owner.id = t."botId") AS "botName",
      (SELECT g.name FROM chat_groups g WHERE g.id = t."groupId") AS "groupName", t."groupId" AS "groupId", t."botId" AS "ownerBotId"
    FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE m.id IN (
      SELECT m.id FROM messages m JOIN threads t ON t.id = m."threadId"
      WHERE ${originalScope} AND to_tsvector('simple', ${searchableText}) @@ plainto_tsquery('simple', ${query})
      UNION ALL
      SELECT m.id FROM messages m JOIN threads t ON t.id = m."threadId"
      WHERE ${originalScope} AND ${containsOriginalWording(query)}
    )
    ORDER BY m."createdAt" DESC, m.id DESC LIMIT ${limit + 1}
  `);
  // Every word missed. Rank by meaning first, then by how many of the words a message shares: a
  // paraphrase often shares a stray word with an unrelated message, which must not hide the one
  // that means the same (first page only; ranked results have no cursor).
  const fullMiss = !rows.length && !before;
  const vector = fullMiss ? await queryVector(prisma, scope.userId, embed, query) : null;
  const meaningRows = vector
    ? await prisma.$queryRaw<Array<MineRow>>(Prisma.sql`
        SELECT * FROM (
          SELECT ${columns}, m."threadId" AS "threadId",
            (SELECT owner.name FROM bots owner WHERE owner.id = t."botId") AS "botName",
            (SELECT g.name FROM chat_groups g WHERE g.id = t."groupId") AS "groupName", t."groupId" AS "groupId", t."botId" AS "ownerBotId",
            ${similarity(vector.vector)} AS "similarity"
          FROM message_embeddings e JOIN messages m ON m.id = e."messageId"
          JOIN threads t ON t.id = m."threadId"
          WHERE e.model = ${vector.model} AND ${visible(scope, { mine: null })}
            ${after ? Prisma.sql`AND m."createdAt" >= ${after}` : Prisma.empty}
        ) ranked WHERE "similarity" >= ${MEANING_MIN_SIMILARITY}
        ORDER BY "similarity" DESC LIMIT ${limit}
      `)
    : [];
  const meaning = meaningRows.length > 0;
  rows.push(...meaningRows);
  const anyWord = fullMiss && /\s/.test(query);
  if (anyWord && rows.length < limit) {
    const seen = new Set(rows.map((row) => row.id));
    rows.push(
      ...(
        await prisma.$queryRaw<Array<MineRow>>(Prisma.sql`
        SELECT ${columns}, m."threadId" AS "threadId",
          (SELECT owner.name FROM bots owner WHERE owner.id = t."botId") AS "botName",
          (SELECT g.name FROM chat_groups g WHERE g.id = t."groupId") AS "groupName", t."groupId" AS "groupId", t."botId" AS "ownerBotId"
        FROM messages m JOIN threads t ON t.id = m."threadId"
        WHERE ${visible(scope, { mine: null })}
          ${after ? Prisma.sql`AND m."createdAt" >= ${after}` : Prisma.empty}
          AND to_tsvector('simple', ${searchableText}) @@ replace(plainto_tsquery('simple', ${query})::text, '&', '|')::tsquery
        ORDER BY ts_rank_cd(to_tsvector('simple', ${searchableText}), replace(plainto_tsquery('simple', ${query})::text, '&', '|')::tsquery) DESC,
          m."createdAt" DESC, m.id DESC
        LIMIT ${limit}
      `)
      ).filter((row) => !seen.has(row.id)),
    );
  }
  const ranked = anyWord || meaning;
  const page = rows.slice(0, limit);
  const last = !ranked && rows.length > limit ? page.at(-1)! : undefined;
  return {
    untrusted: true as const,
    query,
    scope: "mine" as const,
    ...(meaning
      ? { match: "meaning_ranked" as const }
      : anyWord
        ? { match: "some_words_ranked" as const }
        : {}),
    ...answerability(query, input, page.length, ranked),
    coverage: {
      scope: "requested_query_and_range" as const,
      status: last || ranked ? ("partial" as const) : ("exhausted" as const),
    },
    messages: page.map((row) => ({
      threadId: row.threadId,
      threadTitle: row.botName ?? row.groupName ?? "",
      messageId: row.id,
      role: row.role,
      createdAt: row.createdAt.toISOString(),
      snippet: reference(row, query, MINE_SNIPPET_LENGTH).text,
      link: messageLink(row, row.id),
    })),
    nextSearch: last
      ? {
          query,
          scope: "mine" as const,
          before: last.createdAt.toISOString(),
          beforeMessageId: last.id,
          limit,
          ...(input.after !== undefined ? { after: input.after } : {}),
        }
      : null,
  };
}

type MineRow = HistoryRow & {
  threadId: string;
  botName: string | null;
  groupName: string | null;
  groupId: string | null;
  ownerBotId: string | null;
};

/** The app path that opens a conversation at one message. */
export function messageLink(
  thread: { groupId: string | null; ownerBotId: string | null },
  messageId: string,
): string | undefined {
  const base = thread.groupId
    ? `/app/g/${encodeURIComponent(thread.groupId)}`
    : thread.ownerBotId
      ? `/app/${encodeURIComponent(thread.ownerBotId)}`
      : undefined;
  return base ? `${base}?m=${encodeURIComponent(messageId)}` : undefined;
}

type MineSearchResult = Awaited<ReturnType<typeof searchMine>>;
type ConversationSearchResult = Awaited<ReturnType<typeof searchConversation>>;

/**
 * PostgreSQL full text search, descending sequence cursor, at most five excerpts. When no message
 * shares a word with the query and an embedder is given, messages are ranked by meaning instead.
 */
export function searchHistory(
  prisma: PrismaClient,
  scope: HistoryScope,
  input: HistorySearchInput & { scope: "mine" },
  embed?: HistoryQueryEmbedder,
): Promise<MineSearchResult>;
export function searchHistory(
  prisma: PrismaClient,
  scope: HistoryScope,
  input: HistorySearchInput & { scope?: "conversation" },
  embed?: HistoryQueryEmbedder,
): Promise<ConversationSearchResult>;
export function searchHistory(
  prisma: PrismaClient,
  scope: HistoryScope,
  input: HistorySearchInput,
  embed?: HistoryQueryEmbedder,
): Promise<MineSearchResult | ConversationSearchResult>;
export async function searchHistory(
  prisma: PrismaClient,
  scope: HistoryScope,
  input: HistorySearchInput,
  embed?: HistoryQueryEmbedder,
): Promise<MineSearchResult | ConversationSearchResult> {
  const query = input.query.trim();
  if (!query || query.length > 500)
    throw new Error("History query must contain 1 to 500 characters");
  const limit = Math.min(pageSize(input.limit), 5);
  return input.scope === "mine"
    ? searchMine(prisma, scope, input, query, limit, embed)
    : searchConversation(prisma, scope, input, query, limit, embed);
}

async function searchConversation(
  prisma: PrismaClient,
  scope: HistoryScope,
  input: HistorySearchInput,
  query: string,
  limit: number,
  embed?: HistoryQueryEmbedder,
) {
  const before = date(input.before);
  const after = date(input.after);
  if (
    input.beforeSeq !== undefined &&
    (!Number.isInteger(input.beforeSeq) || input.beforeSeq < 0)
  ) {
    throw new Error("Invalid history cursor");
  }
  if (
    scope.searchBeforeSeq !== undefined &&
    (!Number.isInteger(scope.searchBeforeSeq) || scope.searchBeforeSeq < 0)
  )
    throw new Error("Invalid history search boundary");
  const beforeSeq = Math.min(
    input.beforeSeq ?? Number.POSITIVE_INFINITY,
    scope.searchBeforeSeq ?? Number.POSITIVE_INFINITY,
  );
  const searchScope = Prisma.sql`${visible(scope)}
    ${before ? Prisma.sql`AND m."createdAt" < ${before}` : Prisma.empty}
    ${after ? Prisma.sql`AND m."createdAt" >= ${after}` : Prisma.empty}
    ${Number.isFinite(beforeSeq) ? Prisma.sql`AND m.seq < ${beforeSeq}` : Prisma.empty}`;
  // ponytail: filename matching scans scoped message blocks; add a filename index if scale requires it.
  // Separate ID branches preserve the conversational GIN expression; IN deduplicates exact messages.
  const rows = await prisma.$queryRaw<HistoryRow[]>(Prisma.sql`
    SELECT ${columns} FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE m.id IN (
      SELECT m.id FROM messages m JOIN threads t ON t.id = m."threadId"
      WHERE ${searchScope}
        AND to_tsvector('simple', ${searchableText}) @@ plainto_tsquery('simple', ${query})
      UNION ALL
      SELECT m.id FROM messages m JOIN threads t ON t.id = m."threadId"
      WHERE ${searchScope}
        AND m.blocks @> '[{"kind":"file"}]'::jsonb
        AND to_tsvector('simple', ${searchableText} || jsonb_path_query_array(m.blocks,
          '$[*] ? (@.kind == "file").name')::text || regexp_replace(jsonb_path_query_array(m.blocks,
          '$[*] ? (@.kind == "file").name')::text, '[[:punct:]]+', ' ', 'g')) @@ plainto_tsquery('simple', ${query})
      UNION ALL
      SELECT m.id FROM messages m JOIN threads t ON t.id = m."threadId"
      WHERE ${searchScope} AND ${containsOriginalWording(query)}
    )
    ORDER BY m.seq DESC LIMIT ${limit + 1}
  `);
  // No message shares the words: rank this conversation by meaning instead (no cursor).
  const meaning = !rows.length ? await queryVector(prisma, scope.userId, embed, query) : null;
  if (meaning)
    rows.push(
      ...(await prisma.$queryRaw<HistoryRow[]>(Prisma.sql`
        SELECT * FROM (
          SELECT ${columns}, ${similarity(meaning.vector)} AS "similarity"
          FROM message_embeddings e JOIN messages m ON m.id = e."messageId"
          JOIN threads t ON t.id = m."threadId"
          WHERE e.model = ${meaning.model} AND ${searchScope}
        ) ranked WHERE "similarity" >= ${MEANING_MIN_SIMILARITY}
        ORDER BY "similarity" DESC LIMIT ${limit}
      `)),
    );
  const page = rows.slice(0, limit);
  const nextBeforeSeq = !meaning && rows.length > limit ? page.at(-1)!.seq : null;
  return bounded({
    untrusted: true as const,
    query,
    ...(meaning ? { match: "meaning_ranked" as const } : {}),
    coverage: {
      scope: "requested_query_and_range" as const,
      status: nextBeforeSeq === null && !meaning ? ("exhausted" as const) : ("partial" as const),
    },
    ...answerability(query, input, page.length, Boolean(meaning)),
    messages: page.map((row) => reference(row, query)),
    nextBeforeSeq,
    nextSearch:
      nextBeforeSeq === null
        ? null
        : {
            query,
            beforeSeq: nextBeforeSeq,
            limit,
            ...(input.after !== undefined ? { after: input.after } : {}),
            ...(input.before !== undefined ? { before: input.before } : {}),
          },
  });
}

/** Anchor authorization and neighbor authorization use the same predicate. */
export async function readHistory(
  prisma: PrismaClient,
  scope: HistoryScope,
  input: HistoryReadInput,
  authorizeReceipt?: (route: BoundApprovalRoute) => Promise<boolean>,
) {
  const limit = Math.min(pageSize(input.limit), 5);
  const direction = input.direction ?? "around";
  if (
    input.textOffset !== undefined &&
    (!Number.isInteger(input.textOffset) || input.textOffset < 0)
  )
    throw new Error("Invalid history text offset");
  if (!["around", "older", "newer"].includes(direction))
    throw new Error("Invalid history direction");
  // Another conversation of the same user reads messages only: runs, artifacts and receipts
  // stay bound to the current thread's authorization.
  const crossThread = Boolean(input.threadId && input.threadId !== scope.threadId);
  const where = crossThread ? visible(scope, { mine: input.threadId! }) : visible(scope);
  const anchors = await prisma.$queryRaw<HistoryRow[]>(Prisma.sql`
    SELECT ${columns} FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE ${where} AND m.id = ${input.messageId} LIMIT 1
  `);
  const anchor = anchors[0];
  if (!anchor)
    return {
      untrusted: true as const,
      messages: [],
      runs: [],
      snapshots: [],
      nextRunId: null,
      nextArtifactId: null,
      nextOutcomeSeq: null,
      nextEffectId: null,
      receipt: null,
      olderMessageId: null,
      newerMessageId: null,
    };
  const bound =
    direction === "older"
      ? Prisma.sql`m.seq < ${anchor.seq}`
      : direction === "newer"
        ? Prisma.sql`m.seq > ${anchor.seq}`
        : Prisma.sql`m.seq >= ${Math.max(0, anchor.seq - Math.floor(limit / 2))}`;
  const rows =
    input.textOffset !== undefined && !input.effectId
      ? [anchor]
      : await prisma.$queryRaw<HistoryRow[]>(Prisma.sql`
    SELECT ${columns} FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE ${where} AND ${bound}
    ORDER BY m.seq ${direction === "older" ? Prisma.sql`DESC` : Prisma.sql`ASC`} LIMIT ${limit}
  `);
  rows.sort((a, b) => a.seq - b.seq);
  const anchoredRunIds = rows.flatMap((row) =>
    row.role === "bot" && row.runId ? [row.runId] : [],
  );
  // Source-less background runs require an authorized surviving output anchor.
  const runRows = crossThread
    ? []
    : await prisma.run.findMany({
        where: {
          spaceId: scope.spaceId,
          userId: scope.userId,
          threadId: scope.threadId,
          ...(anchor.groupId ? {} : { botId: scope.botId }),
          ...(input.linkedRunId
            ? { id: input.linkedRunId }
            : input.runAfterId
              ? { id: { gt: input.runAfterId } }
              : {}),
          ...(scope.channelId
            ? {
                sourceMessage: {
                  threadId: scope.threadId,
                  role: "user",
                  blocks: {
                    array_contains: [{ kind: "channel_message", channelId: scope.channelId }],
                  },
                },
              }
            : {
                AND: [
                  {
                    OR: [
                      { sourceMessage: { threadId: scope.threadId } },
                      { sourceMessageId: null, id: { in: anchoredRunIds } },
                    ],
                  },
                ],
              }),
          OR: [
            { sourceMessageId: { in: rows.map((row) => row.id) } },
            { id: { in: anchoredRunIds } },
          ],
        },
        select: {
          id: true,
          botId: true,
          sourceMessageId: true,
          status: true,
          createdAt: true,
          completedAt: true,
        },
        orderBy: { id: "asc" },
        take: LINK_PAGE_SIZE + 1,
      });
  const runs = runRows.slice(0, LINK_PAGE_SIZE);
  const [outcomeRows, artifactRows] = await Promise.all([
    runs.length
      ? prisma.$queryRaw<HistoryRow[]>(Prisma.sql`
    SELECT ${columns} FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE ${visible(scope)} AND m.role = 'bot' AND m."runId" IN (${Prisma.join(runs.map((run) => run.id))})
      ${input.outcomeAfterSeq !== undefined ? Prisma.sql`AND m.seq > ${input.outcomeAfterSeq}` : Prisma.empty}
    ORDER BY m.seq ASC LIMIT ${LINK_PAGE_SIZE + 1}
  `)
      : Promise.resolve([]),
    runs.length
      ? prisma.artifact.findMany({
          where: {
            spaceId: scope.spaceId,
            userId: scope.userId,
            ...(anchor.groupId
              ? { groupId: anchor.groupId }
              : { botId: scope.botId, groupId: null }),
            runId: { in: runs.map((run) => run.id) },
            ...(input.artifactAfterId ? { id: { gt: input.artifactAfterId } } : {}),
          },
          select: {
            id: true,
            runId: true,
            name: true,
            mimeType: true,
            size: true,
          },
          take: LINK_PAGE_SIZE + 1,
          orderBy: { id: "asc" },
        })
      : Promise.resolve([]),
  ]);
  const outcomes = outcomeRows.slice(0, LINK_PAGE_SIZE);
  const artifacts = artifactRows.slice(0, LINK_PAGE_SIZE);
  const effectRunIds = runs.filter((run) => run.botId === scope.botId).map((run) => run.id);
  const effectWhere: Prisma.ExternalEffectWhereInput = {
    spaceId: scope.spaceId,
    status: "completed",
    runId: { in: effectRunIds },
    run: {
      spaceId: scope.spaceId,
      userId: scope.userId,
      threadId: scope.threadId,
      botId: scope.botId,
    },
    request: { path: ["0"], equals: "__rakazoCatalogTool" },
  };
  const effectSelect = {
    id: true,
    runId: true,
    kind: true,
    status: true,
    createdAt: true,
    request: true,
  } as const;
  const effects: Array<Prisma.ExternalEffectGetPayload<{ select: typeof effectSelect }>> = [];
  let receipt: {
    effectId: string;
    runId: string;
    kind: string;
    text: string;
    textOffset: number;
    nextTextOffset: number | null;
    truncated: boolean;
    offsetUnit: "utf16";
  } | null = null;
  if (input.linkedRunId && authorizeReceipt && effectRunIds.length) {
    let afterId = input.effectAfterId;
    // ponytail: scan only bounded metadata batches; denied routes never become public cursors.
    // If inaccessible receipts dominate at scale, move this filter into an authorized SQL join.
    while (effects.length <= LINK_PAGE_SIZE) {
      const batch = input.effectId
        ? [
            await prisma.externalEffect.findFirst({
              where: { ...effectWhere, id: input.effectId },
              select: effectSelect,
            }),
          ].filter((effect) => effect !== null)
        : await prisma.externalEffect.findMany({
            where: { ...effectWhere, ...(afterId ? { id: { gt: afterId } } : {}) },
            select: effectSelect,
            orderBy: { id: "asc" },
            take: LINK_PAGE_SIZE + 1,
          });
      for (const effect of batch) {
        const details =
          boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool") ??
          catalogApprovalDetails(effect.request, "__rakazoCatalogTool");
        const route = details?.route;
        if (
          (!effect.kind.startsWith("mcp__") &&
            !["connectors_execute_tool", "mcp_execute_tool"].includes(effect.kind)) ||
          route?.connectorId !== "mcp" ||
          !(await authorizeReceipt(route))
        )
          continue;
        effects.push(effect);
        if (input.effectId) {
          // Fetch the result only after current host authorization, preserving the exact bound request.
          const saved = await prisma.externalEffect.findFirst({
            where: {
              ...effectWhere,
              id: effect.id,
              AND: [{ request: { equals: effect.request as Prisma.InputJsonValue } }],
            },
            select: { result: true },
          });
          if (saved) {
            const text = JSON.stringify(saved.result);
            const offset = input.textOffset ?? 0;
            if (
              offset > text.length ||
              (offset > 0 &&
                /^[\uDC00-\uDFFF]/.test(text.slice(offset)) &&
                /[\uD800-\uDBFF]$/.test(text.slice(0, offset)))
            )
              throw new Error("Invalid history receipt text offset");
            let selected = text.slice(offset, offset + 2000);
            if (/[\uD800-\uDBFF]$/.test(selected)) selected = selected.slice(0, -1);
            const end = offset + selected.length;
            receipt = {
              effectId: effect.id,
              runId: effect.runId,
              kind: effect.kind,
              text: selected,
              textOffset: offset,
              nextTextOffset: end < text.length ? end : null,
              truncated: offset > 0 || end < text.length,
              offsetUnit: "utf16",
            };
          }
        }
        if (effects.length > LINK_PAGE_SIZE) break;
      }
      if (input.effectId || batch.length < LINK_PAGE_SIZE + 1) break;
      afterId = batch.at(-1)!.id;
    }
  }
  const effectPage = effects.slice(0, LINK_PAGE_SIZE);
  return bounded({
    untrusted: true as const,
    nextRunId: runRows.length > LINK_PAGE_SIZE ? runs.at(-1)!.id : null,
    nextArtifactId: artifactRows.length > LINK_PAGE_SIZE ? artifacts.at(-1)!.id : null,
    nextOutcomeSeq: outcomeRows.length > LINK_PAGE_SIZE ? outcomes.at(-1)!.seq : null,
    nextEffectId: effects.length > LINK_PAGE_SIZE ? effectPage.at(-1)!.id : null,
    receipt,
    messages: rows.map((row) =>
      reference(
        row,
        "",
        2000,
        row.id === anchor.id && !input.effectId ? (input.textOffset ?? 0) : 0,
      ),
    ),
    runs: runs.map((run) => ({
      ...run,
      outcomes: outcomes.filter((row) => row.runId === run.id).map((row) => reference(row)),
      artifacts: artifacts.filter((artifact) => artifact.runId === run.id),
      effects: effectPage
        .filter((effect) => effect.runId === run.id)
        .map((effect) => ({
          effectId: effect.id,
          kind: effect.kind,
          status: effect.status,
          createdAt: effect.createdAt,
        })),
    })),
    snapshots: rows.map((row) => {
      const linkedRuns = runs.filter(
        (run) => run.sourceMessageId === row.id || run.id === row.runId,
      );
      const outcome = outcomes.find((message) =>
        linkedRuns.some((run) => run.id === message.runId),
      );
      return {
        anchorMessageId: row.id,
        fromSeq: row.seq,
        toSeq: row.seq,
        createdAt: row.createdAt.toISOString(),
        version: createHash("sha256").update(JSON.stringify(row.blocks)).digest("hex"),
        topic: reference(row, "", 200).text,
        openRunIds: linkedRuns
          .filter((run) => !["completed", "failed", "cancelled"].includes(run.status))
          .map((run) => run.id),
        outcome: outcome ? reference(outcome, "", 200).text : null,
        source: "original" as const,
      };
    }),
    olderMessageId: rows[0]?.id ?? null,
    newerMessageId: rows.at(-1)?.id ?? null,
  });
}
