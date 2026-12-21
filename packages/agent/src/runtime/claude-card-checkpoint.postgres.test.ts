import type { PrismaClient } from "@rakazo/db";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { currentClaudeCard } from "./claude-card-checkpoint.js";

// A held-open question (ask_user keepWorking) is posted under a running run but nothing waits on
// it; read as the card the session waits on, a restarted worker would park the role behind it.
// Temporary synthetic tables shadow the product tables.
const enabled = process.env.VERIFY_DATABASE && process.env.DATABASE_URL;
const postgres = enabled ? describe.sequential : describe.skip;

postgres("the card a Claude session waits on (PostgreSQL)", () => {
  let pool: Pool;
  let client: PoolClient;
  // One connection holds the temporary tables; the read is a single tagged-template query.
  const prisma = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) =>
      (await client.query(strings.reduce((sql, part, i) => `${sql}$${i}${part}`), values)).rows,
  } as unknown as PrismaClient;
  const key = {
    spaceId: "space",
    userId: "user",
    threadId: "thread",
    botId: "role",
    sessionId: "session",
  };
  const ask = (heldOpen: boolean) =>
    JSON.stringify([
      {
        kind: "ask",
        toolCallId: heldOpen ? "held-call" : "paused-call",
        text: "Count only confirmed?",
        status: "pending",
        ...(heldOpen ? { heldOpen: true } : {}),
        actions: [
          { id: "choice-1", label: "Yes" },
          { id: "choice-2", label: "No" },
        ],
      },
    ]);

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    client = await pool.connect();
    await client.query(`
      CREATE TEMP TABLE runs (LIKE public.runs INCLUDING DEFAULTS);
      CREATE TEMP TABLE messages (LIKE public.messages INCLUDING DEFAULTS);
      CREATE TEMP TABLE session_inputs (LIKE public.session_inputs INCLUDING DEFAULTS);
      CREATE TEMP TABLE session_entries (LIKE public.session_entries INCLUDING DEFAULTS);
      INSERT INTO runs (id, "spaceId", "userId", "botId", "threadId", trigger, status, "updatedAt")
        VALUES ('run', 'space', 'user', 'role', 'thread', 'follow_up', 'running', now());
    `);
  });
  afterAll(async () => {
    client?.release();
    await pool?.end();
  });

  it("is never a held-open question, only a card a paused call posted", async () => {
    await client.query(
      `INSERT INTO messages (id, "threadId", seq, role, "botId", "runId", blocks)
       VALUES ('held', 'thread', 1, 'bot', 'role', 'run', $1)`,
      [ask(true)],
    );
    expect(await currentClaudeCard(prisma, key, null)).toBeNull();
    await client.query(
      `INSERT INTO messages (id, "threadId", seq, role, "botId", "runId", blocks)
       VALUES ('paused', 'thread', 0, 'bot', 'role', 'run', $1)`,
      [ask(false)],
    );
    expect(await currentClaudeCard(prisma, key, null)).toMatchObject({ id: "paused-call" });
  });

  it("distinguishes an unread follow-up written before the question from the answer after it", async () => {
    await client.query(`
      INSERT INTO messages (id, "threadId", seq, role, "botId", "runId", blocks)
        VALUES ('second', 'thread', 3, 'bot', 'role', 'run', '[{"kind":"ask","toolCallId":"second-call"}]');
      INSERT INTO messages (id, "threadId", seq, role, blocks) VALUES
        ('earlier', 'thread', 2, 'user', '[]'), ('later', 'thread', 4, 'user', '[]'),
        ('elsewhere', 'other', 2, 'user', '[]');
      INSERT INTO session_inputs (id, "sessionId", seq, kind, "messageId", payload, trigger) VALUES
        ('queued', 'session', 1, 'message', 'earlier', '{}', 'user'),
        ('answer', 'session', 2, 'message', 'later', '{}', 'user'),
        ('other', 'session', 3, 'message', 'elsewhere', '{}', 'user');
    `);
    expect(await currentClaudeCard(prisma, key, null)).toMatchObject({ beforeCard: ["queued"] });
  });
});
