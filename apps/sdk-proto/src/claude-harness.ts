import { join } from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { Pool } from "pg";
import type { Harness } from "./harness.ts";
import { PostgresSessionStore } from "./vendor/PostgresSessionStore.ts";

/**
 * The Claude Agent SDK as the harness, using only what it ships: a streaming `query()` session per
 * role (`sessionId`, `resume`), the reference Postgres SessionStore, CLAUDE.md and SKILL.md from
 * the account directory (`settingSources: ['project']`, `skills: 'all'`), AskUserQuestion and
 * every other approval through `canUseTool`, remote MCP servers, and `maxBudgetUsd`.
 */
export const claudeHarness: Harness = {
  name: "claude-agent-sdk",
  async open(input) {
    const pool = new Pool({ connectionString: input.databaseUrl, max: 4 });
    const store = new PostgresSessionStore({ pool });
    await store.ensureSchema();
    const queue: SDKUserMessage[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      while (!closed) {
        if (!queue.length) await new Promise<void>((r) => (wake = r));
        while (queue.length) yield queue.shift() as SDKUserMessage;
      }
    }
    const split = (name: string) => {
      // A plugin's server is named mcp__plugin_<plugin>_<server>__<tool>.
      const m = name.replace(/^mcp__plugin_[^_]+_/, "mcp__").match(/^mcp__(.+?)__(.+)$/);
      return m ? { server: m[1], tool: m[2] } : { server: "builtin", tool: name };
    };
    const memoryDir = join(input.cwd, "memory");
    const toServers = (mcp: typeof input.mcp) =>
      Object.fromEntries(Object.entries(mcp).map(([name, e]) => [name, { type: "http" as const, url: e.url, headers: e.headers }]));
    const options: Options = {
      model: input.model,
      cwd: input.cwd,
      sessionId: input.sessionId,
      sessionStore: store,
      settingSources: ["project"],
      skills: "all",
      tools: ["AskUserQuestion", "Skill", "Read", "Write", "Edit"],
      allowedTools: ["Skill"],
      maxBudgetUsd: 5,
      plugins: input.plugins.map((p) => ({ type: "local" as const, path: p.path })),
      env: { ...process.env, ...Object.assign({}, ...input.plugins.map((p) => p.env)), CLAUDE_CONFIG_DIR: join(input.cwd, ".claude-config") } as Record<string, string>,
      mcpServers: toServers(input.mcp),
      canUseTool: async (name, args) => {
        if (name === "AskUserQuestion") {
          const qs = (args as { questions: Array<{ question: string; options?: Array<{ label: string }> }> }).questions;
          const answers: Record<string, string> = {};
          for (const q of qs) answers[q.question] = await input.ask(q.question, (q.options ?? []).map((o) => o.label));
          return { behavior: "allow", updatedInput: { ...args, answers } };
        }
        // Memory is files in the account's memory folder; nothing else on disk.
        if (["Read", "Write", "Edit"].includes(name) && !String((args as { file_path?: string }).file_path ?? "").startsWith(memoryDir))
          return { behavior: "deny", message: "Only the memory folder can be read or written." };
        const { server, tool } = split(name);
        const verdict = await input.approve(server, tool, args);
        return verdict.allow ? { behavior: "allow", updatedInput: args } : { behavior: "deny", message: verdict.message };
      },
    };
    const startedAt = Date.now();
    let coldStartMs: number | undefined;
    let costUsd = 0;
    // Messages sent while a turn runs steer it (streaming input); every waiting send resolves when the turn ends.
    let turnDone: Array<() => void> = [];
    const q = query({ prompt: prompt(), options });
    const reader = (async () => {
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (m.type === "system" && m.subtype === "init" && coldStartMs === undefined) coldStartMs = Date.now() - startedAt;
        if (m.type === "assistant")
          for (const b of m.message.content) {
            if (b.type === "text" && b.text.trim()) input.onText(b.text);
            if (b.type === "tool_use") {
              const { server, tool } = split(b.name);
              input.onTool(server, tool, b.input);
            }
          }
        if (m.type === "result") {
          costUsd = m.total_cost_usd;
          for (const r of turnDone.splice(0)) r();
        }
      }
    })();
    return {
      async send(text) {
        const done = new Promise<void>((r) => turnDone.push(r));
        queue.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: input.sessionId });
        wake?.();
        await done;
      },
      async close() {
        closed = true;
        wake?.();
        q.close?.();
        await reader.catch(() => undefined);
        await pool.end();
      },
      async interrupt() {
        await q.interrupt();
      },
      async setMcp(mcp) {
        await q.setMcpServers(toServers(mcp));
      },
      metrics: () => ({ coldStartMs, costUsd }),
    };
  },
};
