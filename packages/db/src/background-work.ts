import type { ThreadBackgroundTask } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_RUN_TRIGGERS,
  isAutomationRunTrigger,
  isBackgroundRunTrigger,
} from "@rakazo/core";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";

/**
 * The one answer to "what is running for this conversation?" (like a Pi lane that knows whether
 * its operation is open, and Claude Code's one task list for background work). Every screen, the
 * Stop button, the hand-off routing, the wait tool and the simulated customer read it.
 */

const BUSY_RUN_STATUSES = ["queued", "leased", "running"] as const;
const WAITING_RUN_STATUSES = ["waiting_input", "waiting_takeover"] as const;

/**
 * A run that is a live turn of a conversation: every agent's turn doing real work (a person's
 * turn, a teammate's request, a handed-off stage, a routine), or any turn paused on a person's
 * answer or takeover. Ticket work and the retired quality check run beside the conversation
 * and are not its work; their asks stay answerable.
 */
export const liveTurnWhere = {
  OR: [
    { status: { in: [...BUSY_RUN_STATUSES] }, trigger: { notIn: [...BACKGROUND_RUN_TRIGGERS] } },
    { status: { in: [...WAITING_RUN_STATUSES] } },
  ],
} satisfies Prisma.RunWhereInput;

function isLiveTurn(run: { status: string; trigger: string }): boolean {
  return (WAITING_RUN_STATUSES as readonly string[]).includes(run.status)
    ? true
    : (BUSY_RUN_STATUSES as readonly string[]).includes(run.status) &&
        !isBackgroundRunTrigger(run.trigger);
}

const turnInclude = {
  bot: { select: { name: true } },
  sourceMessage: { select: { blocks: true, threadId: true } },
} as const;

type TurnRow = Prisma.RunGetPayload<{ include: typeof turnInclude }>;

export type ConversationTurn = Omit<TurnRow, "sourceMessage"> & {
  /** The conversation whose request this turn answers, when another conversation sent it. */
  returnThreadId: string | null;
  /** A stage handed over inside this conversation. */
  handoff: boolean;
};

/** One piece of work that makes a conversation busy. */
export type ConversationWorkItem = {
  id: string;
  kind: ThreadBackgroundTask["kind"];
  /** Where it runs: this conversation, or one this conversation handed work to. */
  threadId: string;
  /** The agent whose turn it is, for runs. */
  botId?: string;
};

export type ConversationWork = {
  threadId: string;
  /** Something is running for the conversation: `running` is not empty. */
  working: boolean;
  /** A turn here is paused on a person's answer. */
  waitingInput: boolean;
  /** The active role owns a native search which can be stopped after its agent turn ends. */
  roleSearchActive?: boolean;
  /** The role this conversation is the chat of, so its page knows the role before any roster read. */
  recruitingRoleId?: string;
  approvalVerificationActive?: boolean;
  /** Everything running for the conversation, here and in conversations it handed work to. */
  running: ConversationWorkItem[];
  /** Live turns in this conversation, waiting ones included, newest first. */
  turns: ConversationTurn[];
  /** Runs and provider jobs of the open jobs this one gave elsewhere, waiting runs included. */
  elsewhere: Array<ConversationWorkItem & { status: string }>;
  /** The Background tasks panel: what can be watched and cancelled from this conversation. */
  background: ThreadBackgroundTask[];
};

type WorkDb = Pick<PrismaClient, "$queryRaw" | "run">;

function returnThreadIdOf(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null;
  for (const block of blocks)
    if (
      block &&
      typeof block === "object" &&
      (block as { kind?: unknown }).kind === "bot_message_received" &&
      typeof (block as { returnThreadId?: unknown }).returnThreadId === "string"
    )
      return (block as { returnThreadId: string }).returnThreadId;
  return null;
}

function hasHandoff(blocks: unknown): boolean {
  return (
    Array.isArray(blocks) &&
    blocks.some(
      (block) =>
        block && typeof block === "object" && (block as { kind?: unknown }).kind === "handoff",
    )
  );
}

function instructionFrom(blocks: Prisma.JsonValue | null) {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    if (
      (block.kind === "handoff" ||
        block.kind === "bot_message_received" ||
        block.kind === "text") &&
      typeof block.text === "string"
    )
      return block.text;
  }
}

/**
 * What is running for each conversation, scoped to the conversation's owner: every agent's live
 * turn in it, the cloud agents and provider jobs it started, and the work running in conversations
 * it handed a request to.
 */
export async function conversationWorkFor(
  db: WorkDb,
  threadIds: readonly string[],
): Promise<Map<string, ConversationWork>> {
  const ids = [...new Set(threadIds)];
  const byThread = new Map<string, ConversationWork>();
  if (ids.length === 0) return byThread;
  const [owners, runs, jobs, elsewhere] = await Promise.all([
    db.$queryRaw<
      {
        id: string;
        spaceId: string;
        userId: string;
        roleSearchActive: boolean;
        recruitingRoleId: string | null;
        approvalVerificationActive: boolean;
      }[]
    >`
      SELECT t.id, t."spaceId", t."userId", COALESCE((
        SELECT q."stoppedAt" IS NULL AND q."activeSearchKey" IS NOT NULL
        FROM recruiting_search_requests q JOIN recruiting_roles r ON r.id=q."roleId"
        WHERE r.id=t."activeRecruitingRoleId" AND r."sourceThreadId"=t.id
          AND r."spaceId"=t."spaceId" AND r."userId"=t."userId" AND r."archivedAt" IS NULL
        ORDER BY q."sourceSeq" DESC LIMIT 1
      ), false) AS "roleSearchActive", (
        SELECT r.id FROM recruiting_roles r
        WHERE r.id=t."activeRecruitingRoleId" AND r."sourceThreadId"=t.id
          AND r."spaceId"=t."spaceId" AND r."userId"=t."userId" AND r."archivedAt" IS NULL
      ) AS "recruitingRoleId", EXISTS (
        SELECT 1 FROM external_effects v JOIN runs r ON r.id=v."runId"
        JOIN external_effects e ON e.id=v.request->>'effectId' AND e.status='approved'
        WHERE v.kind='approved_send_verification' AND v.status='running' AND v."spaceId"=t."spaceId"
          AND r."threadId"=t.id AND r."userId"=t."userId"
      ) AS "approvalVerificationActive" FROM threads t WHERE t.id = ANY(${ids}::text[])`,
    db.run.findMany({
      where: { threadId: { in: ids }, status: { in: [...ACTIVE_RUN_STATUSES] } },
      include: turnInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }),
    db.$queryRaw<
      (Omit<
        ThreadBackgroundTask,
        "startedAt" | "estimateMs" | "description" | "sourceMessageId"
      > & {
        description: string | null;
        sourceMessageId: string | null;
        threadId: string;
        startedAt: Date | null;
        estimateMs: number | null;
      })[]
    >`
      WITH owned AS (
        SELECT id, "spaceId", "userId" FROM threads WHERE id = ANY(${ids}::text[])
      )
      SELECT c.id, o.id AS "threadId", 'cloud_agent' AS kind,
        CASE WHEN c."cancelRequested" THEN 'cancelling' ELSE 'running' END AS status,
        c."createdAt" AS "startedAt", NULL::int AS "estimateMs", c.title AS description, m.id AS "sourceMessageId"
      FROM cloud_agents c
      JOIN owned o ON c."threadId" = o.id AND c."spaceId" = o."spaceId" AND c."userId" = o."userId"
      LEFT JOIN messages m ON m.id=c."messageId" AND m."threadId"=o.id
      WHERE c.status = 'running'
      UNION ALL
      SELECT e.id, o.id AS "threadId", 'agent_run' AS kind, 'running' AS status,
        e."createdAt" AS "startedAt",
        CASE WHEN jsonb_typeof(e.request->'estimateMs') = 'number'
          THEN (e.request->>'estimateMs')::int END AS "estimateMs",
        m.blocks#>>'{0,text}' AS description, m.id AS "sourceMessageId"
      FROM external_effects e
      JOIN runs r ON r.id = e."runId"
      JOIN owned o ON r."threadId" = o.id AND r."spaceId" = o."spaceId" AND r."userId" = o."userId"
      LEFT JOIN messages m ON m.id=r."sourceMessageId" AND m."threadId"=o.id
      WHERE e."spaceId" = o."spaceId" AND e.kind = 'work_estimate' AND e.status = 'running'
        AND starts_with(e."idempotencyKey", 'work_estimate:agent_run_')
    `,
    // Live work is a handful of rows account-wide, so this starts from it and keeps the turns
    // that belong to an open job a conversation gave (child_jobs).
    db.$queryRaw<
      {
        forThreadId: string;
        id: string;
        kind: "run" | "agent_run";
        threadId: string;
        botId: string;
        status: string;
      }[]
    >`
      WITH owned AS (
        SELECT id, "spaceId", "userId" FROM threads WHERE id = ANY(${ids}::text[])
      ), live AS (
        SELECT r.id, 'run' AS kind, r."threadId", r."botId", r.status, r."spaceId", r."userId",
          r."sourceMessageId"
        FROM runs r
        WHERE (r.status IN (${Prisma.join([...BUSY_RUN_STATUSES])})
            AND r.trigger NOT IN (${Prisma.join([...BACKGROUND_RUN_TRIGGERS])}))
          OR r.status IN (${Prisma.join([...WAITING_RUN_STATUSES])})
        UNION ALL
        SELECT e.id, 'agent_run' AS kind, r."threadId", r."botId", 'running' AS status,
          r."spaceId", r."userId", r."sourceMessageId"
        FROM external_effects e
        JOIN runs r ON r.id = e."runId"
        WHERE e.kind = 'work_estimate' AND e.status = 'running' AND e."spaceId" = r."spaceId"
          AND starts_with(e."idempotencyKey", 'work_estimate:agent_run_')
      )
      SELECT o.id AS "forThreadId", l.id, l.kind, l."threadId", l."botId", l.status
      FROM live l
      JOIN owned o ON l."spaceId" = o."spaceId" AND l."userId" = o."userId" AND l."threadId" <> o.id
      WHERE EXISTS (
        SELECT 1 FROM child_jobs j
        WHERE j."parentThreadId" = o.id AND j."childThreadId" = l."threadId"
          AND j."endedAt" IS NULL AND l."sourceMessageId" = ANY(j."messageIds")
      )
      ORDER BY l.kind, l.id
    `,
  ]);
  for (const owner of owners)
    byThread.set(owner.id, {
      threadId: owner.id,
      ...(owner.approvalVerificationActive ? { approvalVerificationActive: true } : {}),
      ...(owner.roleSearchActive ? { roleSearchActive: true } : {}),
      ...(owner.recruitingRoleId ? { recruitingRoleId: owner.recruitingRoleId } : {}),
      working: false,
      waitingInput: false,
      running: [],
      turns: [],
      elsewhere: [],
      background: [],
    });
  const owner = new Map(owners.map((row) => [row.id, row]));
  for (const { sourceMessage, ...run } of runs) {
    const work = byThread.get(run.threadId);
    const thread = owner.get(run.threadId);
    if (!work || !thread || run.spaceId !== thread.spaceId || run.userId !== thread.userId)
      continue;
    const handoff = hasHandoff(sourceMessage?.blocks);
    const busy = (BUSY_RUN_STATUSES as readonly string[]).includes(run.status);
    if (isLiveTurn(run)) {
      work.turns.push({ ...run, returnThreadId: returnThreadIdOf(sourceMessage?.blocks), handoff });
      if (busy)
        work.running.push({ id: run.id, kind: "run", threadId: run.threadId, botId: run.botId });
      if (run.status === "waiting_input") work.waitingInput = true;
    }
    if (isAutomationRunTrigger(run.trigger) || handoff) {
      const blocks = sourceMessage?.threadId === run.threadId ? sourceMessage.blocks : null;
      const description = instructionFrom(blocks) ?? run.prompt;
      work.background.push({
        ...(blocks && run.sourceMessageId ? { sourceMessageId: run.sourceMessageId } : {}),
        ...(description ? { description } : {}),
        id: run.id,
        kind: "run",
        status: "running",
        startedAt: (run.startedAt ?? run.createdAt).toISOString(),
        estimateMs: null,
      });
    }
  }
  for (const { threadId, startedAt, estimateMs, description, sourceMessageId, ...job } of jobs) {
    const work = byThread.get(threadId);
    if (!work) continue;
    work.background.push({
      ...job,
      ...(description ? { description } : {}),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      ...(startedAt instanceof Date ? { startedAt: startedAt.toISOString() } : {}),
      estimateMs: estimateMs && estimateMs > 0 ? estimateMs : null,
    });
    work.running.push({ id: job.id, kind: job.kind, threadId });
  }
  for (const { forThreadId, ...item } of elsewhere) {
    const work = byThread.get(forThreadId);
    if (!work) continue;
    work.elsewhere.push(item);
    if ((BUSY_RUN_STATUSES as readonly string[]).includes(item.status))
      work.running.push({
        id: item.id,
        kind: item.kind,
        threadId: item.threadId,
        ...(item.kind === "run" ? { botId: item.botId } : {}),
      });
  }
  for (const work of byThread.values()) {
    work.background.sort((a, b) =>
      a.kind === b.kind ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.kind < b.kind ? -1 : 1,
    );
    work.working = work.running.length > 0;
  }
  return byThread;
}

/** What is running for one conversation; see conversationWorkFor. */
export async function conversationWork(db: WorkDb, threadId: string): Promise<ConversationWork> {
  return (
    (await conversationWorkFor(db, [threadId])).get(threadId) ?? {
      threadId,
      working: false,
      waitingInput: false,
      running: [],
      turns: [],
      elsewhere: [],
      background: [],
    }
  );
}
