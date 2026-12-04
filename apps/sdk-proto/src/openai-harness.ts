import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { anthropic } from "@ai-sdk/anthropic";
import type { AgentInputItem, Model, Session } from "@openai/agents";
import {
  MCPServerStreamableHttp,
  OpenAIChatCompletionsModel,
  ToolGuardrailFunctionOutputFactory,
  defineToolInputGuardrail,
  run,
  tool,
} from "@openai/agents";
import { aisdk } from "@openai/agents-extensions/ai-sdk";
import {
  Manifest,
  SandboxAgent,
  filesystem,
  localDir,
  localFile,
  shell,
  skills,
} from "@openai/agents/sandbox";
import {
  UnixLocalSandboxClient,
  localDirLazySkillSource,
} from "@openai/agents/sandbox/local";
import OpenAI from "openai";
import { Pool } from "pg";
import { z } from "zod";
import type { Harness } from "./harness.ts";

/**
 * The OpenAI Agents SDK (JS, MIT) as the harness, using what it ships:
 * - one `run()` per recruiter message, streamed, with a `Session` holding the role's history;
 * - `SandboxAgent` on the local Unix sandbox with the `skills` capability (the same SKILL.md files,
 *   indexed from their frontmatter and opened with `load_skill`), `shell` to read them and the
 *   account memory, `filesystem` (apply_patch) to edit the memory;
 * - remote MCP servers (`MCPServerStreamableHttp`) for recruiting, people search, mail and calendar;
 * - a tool input guardrail on every MCP server for the outside-send confirmation and spend limit.
 * The model is swappable: an OpenAI model by name, Claude through the SDK's AI SDK adapter, or any
 * OpenAI-compatible endpoint (Kimi, DeepSeek) through its Chat Completions model.
 *
 * Not in the SDK, so written here and flagged: the Postgres `Session` (the SDK's interface, a
 * 30-line table adapter), the question card tool (`ask_user`; the SDK's interruptions carry
 * approve/reject, not an answer), copying memory/account.md back from the sandbox workspace after
 * a turn, and cost from token usage (the SDK reports tokens, not dollars).
 */

/** The SDK's Session interface on one Postgres table. */
class PostgresSession implements Session {
  constructor(
    private pool: Pool,
    private id: string,
  ) {}
  static async ensureSchema(pool: Pool) {
    await pool.query(
      "create table if not exists openai_agents_session_items (session_id text not null, seq bigserial primary key, item jsonb not null)",
    );
  }
  async getSessionId() {
    return this.id;
  }
  async getItems(limit?: number): Promise<AgentInputItem[]> {
    const { rows } = await this.pool.query(
      limit
        ? "select item from (select item, seq from openai_agents_session_items where session_id = $1 order by seq desc limit $2) t order by seq"
        : "select item from openai_agents_session_items where session_id = $1 order by seq",
      limit ? [this.id, limit] : [this.id],
    );
    return rows.map((r) => r.item as AgentInputItem);
  }
  async addItems(items: AgentInputItem[]) {
    for (const item of items)
      await this.pool.query(
        "insert into openai_agents_session_items (session_id, item) values ($1, $2)",
        [this.id, JSON.stringify(item)],
      );
  }
  async popItem() {
    const { rows } = await this.pool.query(
      "delete from openai_agents_session_items where seq = (select max(seq) from openai_agents_session_items where session_id = $1) returning item",
      [this.id],
    );
    return rows[0]?.item as AgentInputItem | undefined;
  }
  async clearSession() {
    await this.pool.query(
      "delete from openai_agents_session_items where session_id = $1",
      [this.id],
    );
  }
}

/** "claude-…" → Claude via the AI SDK adapter; "<NAME>:<model>" → the OpenAI-compatible endpoint in
 * <NAME>_BASE_URL with <NAME>_API_KEY (e.g. KIMI:kimi-k3, DEEPSEEK:deepseek-chat); else OpenAI. */
function modelFor(spec: string): string | Model {
  if (spec.startsWith("claude")) return aisdk(anthropic(spec));
  const m = spec.match(/^([A-Z_]+):(.+)$/);
  if (m) {
    const client = new OpenAI({
      baseURL: process.env[`${m[1]}_BASE_URL`],
      apiKey: process.env[`${m[1]}_API_KEY`],
    });
    return new OpenAIChatCompletionsModel(client, m[2]);
  }
  return spec;
}

/** USD per million tokens, input/output, from PROTO_PRICE="in,out" (the SDK reports tokens only). */
const PRICE = (process.env.PROTO_PRICE ?? "0,0").split(",").map(Number);

/** The account instructions are written for Claude Code (CLAUDE.md with an @-include and its tool
 * names); this harness reads the same file and says how those names appear here. */
const TOOL_NAMES_HERE = `In this harness: a tool written mcp__<server>__<tool> is the tool <tool>; AskUserQuestion is ask_user; Read is the shell (cat); Edit and Write are apply_patch. The files are in the workspace: memory/account.md and skills/<name>/SKILL.md (load a skill with load_skill first).`;

export const openaiHarness: Harness = {
  name: "openai-agents-sdk",
  async open(input) {
    const startedAt = Date.now();
    const pool = new Pool({ connectionString: input.databaseUrl, max: 4 });
    await PostgresSession.ensureSchema(pool);
    const session = new PostgresSession(pool, input.sessionId);

    const claudeMd = await readFile(join(input.cwd, "CLAUDE.md"), "utf8");
    const memoryPath = join(input.cwd, "memory", "account.md");
    const instructions = async () =>
      `${claudeMd.replace("@memory/account.md", await readFile(memoryPath, "utf8"))}\n\n${TOOL_NAMES_HERE}`;

    const guard = (server: string) =>
      defineToolInputGuardrail({
        name: `approve-${server}`,
        run: async ({ toolCall }) => {
          const args = JSON.parse(toolCall.arguments || "{}");
          const verdict = await input.approve(server, toolCall.name, args);
          return verdict.allow
            ? ToolGuardrailFunctionOutputFactory.allow()
            : ToolGuardrailFunctionOutputFactory.rejectContent(verdict.message);
        },
      });
    const serverFor = (
      name: string,
      e: { url: string; headers: Record<string, string> },
    ) =>
      new MCPServerStreamableHttp({
        name,
        url: e.url,
        requestInit: { headers: e.headers },
        cacheToolsList: true,
        timeout: Number(process.env.MCP_TOOL_TIMEOUT ?? 600000),
        clientSessionTimeoutSeconds:
          Number(process.env.MCP_TOOL_TIMEOUT ?? 600000) / 1000,
        toolInputGuardrails: [guard(name)],
      });
    // A plugin (Claude Code plugin format) brings skills/ and .mcp.json servers with ${VAR} placeholders.
    const fill = (v: string, env: Record<string, string>) =>
      v.replace(/\$\{(\w+)\}/g, (_, k) => env[k] ?? "");
    const pluginServers: Record<
      string,
      { url: string; headers: Record<string, string> }
    > = {};
    for (const p of input.plugins) {
      const conf = JSON.parse(
        await readFile(join(p.path, ".mcp.json"), "utf8"),
      ) as {
        mcpServers: Record<
          string,
          { url: string; headers?: Record<string, string> }
        >;
      };
      for (const [name, e] of Object.entries(conf.mcpServers))
        pluginServers[name] = {
          url: fill(e.url, p.env),
          headers: Object.fromEntries(
            Object.entries(e.headers ?? {}).map(([k, v]) => [
              k,
              fill(v, p.env),
            ]),
          ),
        };
    }
    const serverOf = new Map<string, string>();
    const connectAll = async (
      eps: Record<string, { url: string; headers: Record<string, string> }>,
    ) => {
      const list = Object.entries(eps).map(([name, e]) => serverFor(name, e));
      await Promise.all(list.map((s) => s.connect()));
      for (const s of list)
        for (const t of await s.listTools()) serverOf.set(t.name, s.name);
      return list;
    };
    const fixed = await connectAll(pluginServers);
    let own = await connectAll(input.mcp);
    const servers = () => [...fixed, ...own];

    const askUser = tool({
      name: "ask_user",
      description:
        "Show the recruiter a question card with options; returns their answer (an option or their own words).",
      parameters: z.object({
        question: z.string(),
        options: z.array(z.string()),
      }),
      execute: async ({ question, options }) => input.ask(question, options),
    });

    const memoryDir = await realpath(join(input.cwd, "memory"));
    // Skills come from the plugin's skills/ (a chat without the plugin, the main chat, has none).
    const skillSources = input.plugins.map((p) => ({
      src: join(p.path, "skills"),
      baseDir: p.path,
    }));
    const agent = new SandboxAgent({
      name: "Kruit",
      model: modelFor(input.model),
      instructions,
      tools: [askUser],
      mcpServers: servers(),
      defaultManifest: new Manifest({
        entries: {
          // The main chat's memory directory is a symlink to the account's; the sandbox copies real paths only.
          memory: localDir({ src: memoryDir }),
          "CLAUDE.md": localFile({ src: join(input.cwd, "CLAUDE.md") }),
        },
        // The account directory is the only host path the workspace is copied from.
        extraPathGrants: [
          { path: input.cwd, readOnly: true },
          { path: memoryDir, readOnly: true },
          ...input.plugins.map((p) => ({ path: p.path, readOnly: true })),
        ],
      }),
      capabilities: [
        ...skillSources.map((k) =>
          skills({ lazyFrom: localDirLazySkillSource(k) }),
        ),
        shell(),
        filesystem(),
      ],
    });
    const client = new UnixLocalSandboxClient();
    const sandbox = await client.create({ manifest: agent.defaultManifest });
    const coldStartMs = Date.now() - startedAt;

    let running:
      | {
          result?: { state: { addInput(t: string): void } };
          done: Promise<void>;
          controller: AbortController;
          early: string[];
        }
      | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    return {
      async send(text) {
        // Sent while a turn runs, the message is staged on the running state (RunState.addInput) and
        // admitted before its next model call; the sender waits for that same turn to end.
        if (running) {
          if (running.result) running.result.state.addInput(text);
          else running.early.push(text);
          return running.done;
        }
        const controller = new AbortController();
        const early: string[] = [];
        const turn = (async () => {
          // The main chat and role chats share one account memory file; start from its current text.
          const current = Buffer.from(await readFile(memoryPath)).toString(
            "base64",
          );
          await sandbox
            .exec({ cmd: `echo ${current} | base64 -d > memory/account.md` })
            .catch(() => undefined);
          // A message staged after the run's last model call is still pending when it ends: run it next.
          let next: string | AgentInputItem[] | undefined = text;
          try {
            while (next) {
              const result = await run(agent, next, {
                stream: true,
                session,
                maxTurns: 100,
                sandbox: { session: sandbox },
                signal: controller.signal,
              });
              running!.result = result;
              for (const t of early.splice(0)) result.state.addInput(t);
              try {
                const readEvents = async () => {
                  for await (const ev of result) {
                    if (ev.type !== "run_item_stream_event") continue;
                    if (ev.name === "message_output_created") {
                      const raw = ev.item.rawItem as {
                        content?: Array<{ type: string; text?: string }>;
                      };
                      const t = (raw.content ?? [])
                        .map((c) => c.text ?? "")
                        .join("");
                      if (t.trim()) input.onText(t);
                    }
                    if (ev.name === "tool_called") {
                      const raw = ev.item.rawItem as {
                        name?: string;
                        arguments?: string;
                        type: string;
                      };
                      const server = serverOf.get(raw.name ?? "") ?? "builtin";
                      let args: unknown = raw.arguments;
                      try {
                        args = JSON.parse(raw.arguments ?? "{}");
                      } catch {}
                      input.onTool(server, raw.name ?? raw.type, args);
                    }
                  }
                };
                await Promise.all([result.completed, readEvents()]);
              } catch (e) {
                if (!controller.signal.aborted) throw e;
              } finally {
                inputTokens += result.state.usage.inputTokens;
                outputTokens += result.state.usage.outputTokens;
              }
              const left = (
                running!.result as unknown as {
                  state: { pendingInput: AgentInputItem[] };
                }
              ).state.pendingInput;
              next =
                !controller.signal.aborted && left.length ? left : undefined;
            }
          } finally {
            running = undefined;
          }
          // The memory file lives in the sandbox workspace while the agent works; keep the account's copy.
          try {
            const updated = await sandbox.readFile({
              path: "memory/account.md",
            });
            await writeFile(
              memoryPath,
              typeof updated === "string"
                ? updated
                : Buffer.from(updated as Uint8Array),
            );
          } catch {}
        })();
        running = { done: turn, controller, early };
        return turn;
      },
      async interrupt() {
        running?.controller.abort();
      },
      async setMcp(mcp) {
        // The runner reads agent.mcpServers before every model call, so new connections apply at once.
        // Servers already connected stay as they are (a call may be running on them); only new ones connect.
        const have = new Set(own.map((s) => s.name));
        own = [...own, ...(await connectAll(Object.fromEntries(Object.entries(mcp).filter(([name]) => !have.has(name)))))];
        agent.mcpServers = servers();
      },
      async close() {
        await Promise.all(
          servers().map((s) => s.close().catch(() => undefined)),
        );
        await sandbox.close?.().catch(() => undefined);
        await pool.end();
      },
      metrics: () => ({
        coldStartMs,
        costUsd: (inputTokens * PRICE[0] + outputTokens * PRICE[1]) / 1e6,
      }),
    };
  },
};
