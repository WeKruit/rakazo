import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import type { Harness } from "./harness.ts";

/**
 * Moonshot's own harness, Kimi Code CLI (`@moonshot-ai/kimi-code`, MIT), driven through its official
 * programmatic interface: `kimi acp`, the Agent Client Protocol over stdio, with the official ACP
 * client library. (The Kimi Agent SDK 0.1.8 still speaks the archived kimi-cli `--wire` protocol,
 * which Kimi Code 2.x does not have.) Only what Kimi Code ships is used:
 * - instructions: its AGENTS.md loader (`$KIMI_CODE_HOME/AGENTS.md`) holding the shared bundle;
 * - skills: its Agent Skills loader (`extra_skill_dirs` → the account's `.claude/skills`);
 * - the model: its provider config (`[providers]`, `[models]`), so the LLM behind the harness is a
 *   config line (OpenAI by default; `KIMI_PROVIDER_TYPE`/`KIMI_BASE_URL`/`KIMI_API_KEY_ENV` swap it);
 * - tools: its permission rules deny every built-in tool except AskUserQuestion, Skill, Read, Write,
 *   Edit; MCP servers are passed in ACP `session/new`; every approval and question arrives as ACP
 *   `session/request_permission`;
 * - sessions: its own session store under `$KIMI_CODE_HOME` (one per account), resumed with
 *   ACP `session/resume`.
 * ACP carries no free text back with a card, so when the recruiter answers a question card in their
 * own words or declines a send with a change, those words reach the agent as the recruiter's next
 * message, exactly as a person typing into the chat while a card waits.
 */
const DENIED_BUILTINS = [
  "Bash", "Grep", "Glob", "Agent", "AgentSwarm", "WebSearch", "FetchURL", "ReadMediaFile", "TodoList",
  "TaskList", "TaskOutput", "TaskStop", "WaitFor", "CronCreate", "CronList", "CronDelete", "NotifyUser",
  "ExitPlanMode", "CreateGoal", "GetGoal", "SetGoalBudget", "UpdateGoal", "Tower*",
];

const PROVIDER = {
  type: process.env.KIMI_PROVIDER_TYPE ?? "openai_responses",
  baseUrl: process.env.KIMI_BASE_URL ?? "https://api.openai.com/v1",
  apiKeyEnv: process.env.KIMI_API_KEY_ENV ?? "OPENAI_API_KEY",
  contextSize: Number(process.env.KIMI_MAX_CONTEXT ?? 400000),
};
/** USD per million tokens for the agent model (input, cached input, output); Kimi Code reports tokens, not money. */
const PRICE = (process.env.KIMI_PRICE_PER_MTOK ?? "1.25,0.125,10").split(",").map(Number);

function configToml(model: string, skillsDirs: string[]) {
  const rules = DENIED_BUILTINS.map(
    (p) => `[[permission.rules]]\ndecision = "deny"\npattern = "${p}"\nscope = "user"\nreason = "Not available here."\n`,
  ).join("\n");
  return `default_model = "agent"
default_permission_mode = "manual"
extra_skill_dirs = ${JSON.stringify(skillsDirs)}
telemetry = false

[providers.agent]
type = "${PROVIDER.type}"
base_url = "${PROVIDER.baseUrl}"
api_key_env = "${PROVIDER.apiKeyEnv}"

[models.agent]
provider = "agent"
model = "${model}"
max_context_size = ${PROVIDER.contextSize}

${rules}`;
}

/** Sums every token-usage record Kimi Code wrote for one session (its own session files). */
async function sessionTokens(home: string, sessionId: string) {
  const totals = { input: 0, cached: 0, output: 0 };
  const walk = async (dir: string): Promise<string[]> => {
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...(await walk(p)));
      else if (p.includes(sessionId)) out.push(p);
    }
    return out;
  };
  const seen = new Set<string>();
  const visit = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (o.usage && typeof o.usage === "object") {
      const u = o.usage as Record<string, number>;
      const key = JSON.stringify([o.id ?? o.providerMessageId ?? "", u]);
      if (!seen.has(key)) {
        seen.add(key);
        const cached = u.inputCacheRead ?? u.input_cache_read ?? u.cachedInputTokens ?? 0;
        totals.cached += cached;
        totals.input += (u.inputOther ?? u.input_other ?? u.inputTokens ?? u.input_tokens ?? 0) + (u.inputCacheCreation ?? u.input_cache_creation ?? 0);
        totals.output += u.output ?? u.outputTokens ?? u.output_tokens ?? 0;
      }
    }
    for (const child of Object.values(o)) visit(child);
  };
  for (const file of await walk(join(home, "sessions"))) {
    for (const line of (await readFile(file, "utf8").catch(() => "")).split("\n")) {
      try {
        visit(JSON.parse(line));
      } catch {}
    }
  }
  return totals;
}

export const kimiHarness: Harness = {
  name: "kimi-code",
  async open(input) {
    const home = join(input.cwd, ".kimi-code-home");
    await mkdir(home, { recursive: true });
    // Plugins (Claude Code format): Kimi Code has no loader for them, so their skills directories go to
    // its own extra_skill_dirs and their .mcp.json servers, placeholders filled, join the session's MCP list.
    const pluginServers: Record<string, { url: string; headers: Record<string, string> }> = {};
    for (const plugin of input.plugins) {
      const raw = await readFile(join(plugin.path, ".mcp.json"), "utf8").catch(() => "{}");
      const filled = raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => plugin.env[name] ?? process.env[name] ?? "");
      for (const [name, server] of Object.entries((JSON.parse(filled) as { mcpServers?: Record<string, { url: string; headers?: Record<string, string> }> }).mcpServers ?? {}))
        pluginServers[name] = { url: server.url, headers: server.headers ?? {} };
    }
    const skillDirs = [...input.plugins.map((p) => join(p.path, "skills")), join(input.cwd, ".claude", "skills")].filter((d) => existsSync(d));
    await writeFile(join(home, "config.toml"), configToml(input.model, skillDirs));
    // The shared bundle's instructions, with the account memory it imports inlined (Kimi Code has no @import).
    const instructions = await readFile(join(input.cwd, "CLAUDE.md"), "utf8");
    const memory = await readFile(join(input.cwd, "memory", "account.md"), "utf8").catch(() => "");
    await writeFile(join(home, "AGENTS.md"), instructions.replace("@memory/account.md", memory));

    const startedAt = Date.now();
    const child = spawn(process.env.KIMI_BIN ?? "kimi", ["acp"], {
      cwd: input.cwd,
      env: { ...process.env, KIMI_CODE_HOME: home, KIMI_CODE_TRUST_WORKSPACE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d).slice(-4000)));
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const memoryDir = join(input.cwd, "memory");
    const trace = join(home, "acp-trace.jsonl");
    const toolName = new Map<string, string>();
    const argsText = new Map<string, string>();
    const reported = new Set<string>();
    const argsOf = (id: string): unknown => {
      try {
        return JSON.parse(argsText.get(id) ?? "{}");
      } catch {
        return { unparsed: argsText.get(id) };
      }
    };
    const typedAfterTurn: string[] = [];
    let text = "";
    const flush = () => {
      if (text.trim()) input.onText(text.trim());
      text = "";
    };
    const split = (name: string) => {
      const m = name.match(/^mcp__(.+?)__(.+)$/);
      return m ? { server: m[1], tool: m[2] } : { server: "builtin", tool: name };
    };

    const app = client({ name: "rakazo-sdk-proto" })
      .onNotification(methods.client.session.update, async (ctx) => {
        const u = ctx.params.update as Record<string, unknown> & { sessionUpdate: string };
        if (u.sessionUpdate !== "agent_message_chunk") await appendFile(trace, `${JSON.stringify(u)}\n`);
        if (u.sessionUpdate === "agent_message_chunk") {
          const c = u.content as { type: string; text?: string };
          if (c.type === "text") text += c.text ?? "";
        }
        // Kimi Code streams a call's arguments as the call's text content (cumulative) before asking
        // for approval, and sends rawInput only once the call runs.
        if (u.sessionUpdate === "tool_call") {
          flush();
          toolName.set(String(u.toolCallId), String(u.title ?? ""));
        }
        if (u.sessionUpdate === "tool_call_update") {
          const id = String(u.toolCallId);
          const streamed = (u.content as Array<{ content?: { text?: string } }> | undefined)?.[0]?.content?.text;
          if (u.rawInput === undefined && u.status === "in_progress" && streamed) argsText.set(id, streamed);
          if (u.rawInput !== undefined && !reported.has(id)) {
            reported.add(id);
            const { server, tool } = split(String(u.title ?? toolName.get(id) ?? ""));
            input.onTool(server, tool, u.rawInput);
          }
        }
      })
      .onRequest(methods.client.session.requestPermission, async (ctx) => {
        const { toolCall, options } = ctx.params;
        await appendFile(trace, `${JSON.stringify({ permission: ctx.params })}\n`);
        const allow = options.find((o) => o.kind === "allow_once")?.optionId ?? options[0].optionId;
        const reject = options.find((o) => o.kind === "reject_once")?.optionId ?? options.at(-1)?.optionId ?? "reject";
        const pick = (optionId: string) => ({ outcome: { outcome: "selected" as const, optionId } });
        // A question card: options are q<i>_opt_<n> plus Skip.
        if (options.some((o) => /^q\d+_opt_/.test(o.optionId))) {
          flush();
          const labels = options.filter((o) => o.kind === "allow_once").map((o) => o.name);
          const question = String(toolCall.title ?? "");
          const answer = await input.ask(question, labels);
          const chosen = options.find((o) => o.kind === "allow_once" && o.name.trim().toLowerCase() === answer.trim().toLowerCase());
          if (chosen) return pick(chosen.optionId);
          typedAfterTurn.push(answer);
          return pick(reject);
        }
        const name = String(toolCall.title ?? "");
        const args = toolCall.rawInput ?? argsOf(String(toolCall.toolCallId));
        if (["Read", "Write", "Edit"].includes(name)) {
          const path = String((args as { path?: string; file_path?: string } | undefined)?.path ?? (args as { file_path?: string } | undefined)?.file_path ?? "");
          // The main chat's memory folder is a link to the account's; Kimi Code may report either path.
          const inMemory = [memoryDir, realpathSync(memoryDir)].some((dir) => join(input.cwd, path).startsWith(dir) || path.startsWith(dir));
          return pick(inMemory ? allow : reject);
        }
        if (name === "Skill") return pick(allow);
        const { server, tool } = split(name);
        const verdict = await input.approve(server, tool, args);
        if (verdict.allow) return pick(allow);
        typedAfterTurn.push(verdict.message);
        return pick(reject);
      });
    const conn = app.connect(stream);
    const agent = conn.agent;

    await agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "rakazo-sdk-proto", version: "0.0.0" },
    });
    const toServers = (mcp: Record<string, { url: string; headers: Record<string, string> }>) =>
      Object.entries({ ...pluginServers, ...mcp }).map(([name, e]) => ({
        type: "http" as const,
        name,
        url: e.url,
        headers: Object.entries(e.headers).map(([n, value]) => ({ name: n, value })),
      }));
    const mcpServers = toServers(input.mcp);
    // The bake-off's sessionId names the conversation; Kimi Code names its own sessions, so keep the map in its home.
    const mapFile = join(home, "proto-sessions.json");
    const map: Record<string, string> = JSON.parse(await readFile(mapFile, "utf8").catch(() => "{}"));
    let kimiSessionId = map[input.sessionId];
    if (kimiSessionId) await agent.request(methods.agent.session.resume, { sessionId: kimiSessionId, cwd: input.cwd, mcpServers });
    else {
      kimiSessionId = (await agent.request(methods.agent.session.new, { cwd: input.cwd, mcpServers })).sessionId;
      map[input.sessionId] = kimiSessionId;
      await writeFile(mapFile, JSON.stringify(map));
    }
    const coldStartMs = Date.now() - startedAt;
    let costUsd = 0;
    let running: Promise<void> | undefined;
    const refreshCost = async () => {
      const t = await sessionTokens(home, kimiSessionId);
      costUsd = (t.input * PRICE[0] + t.cached * PRICE[1] + t.output * PRICE[2]) / 1e6;
    };

    return {
      // Kimi Code's ACP refuses a second prompt while a turn runs ("another turn is already in
      // progress"; its internal turn.steer is not exposed over ACP), so a message sent mid-turn waits
      // for that turn to end and goes in next, as an ACP client's message queue does. Stop (interrupt)
      // ends the running turn at once, so the queued message then runs immediately.
      async send(message) {
        typedAfterTurn.push(message);
        if (running) return running;
        running = (async () => {
          try {
            while (typedAfterTurn.length) {
              const next = typedAfterTurn.splice(0).join("\n");
              const res = await agent
                .request(methods.agent.session.prompt, { sessionId: kimiSessionId, prompt: [{ type: "text", text: next }] })
                .catch((e: unknown) => {
                  throw new Error(`kimi acp prompt failed: ${e instanceof Error ? e.message : JSON.stringify(e)}\n${stderr}`);
                });
              flush();
              if (res.stopReason !== "end_turn") input.onText(`[turn ended: ${res.stopReason}]`);
            }
            await refreshCost();
          } finally {
            running = undefined;
          }
        })();
        return running;
      },
      async interrupt() {
        await agent.notify(methods.agent.session.cancel, { sessionId: kimiSessionId });
      },
      // A connection made mid-conversation: ACP session/resume carries the new MCP server list.
      async setMcp(mcp) {
        await agent.request(methods.agent.session.resume, { sessionId: kimiSessionId, cwd: input.cwd, mcpServers: toServers(mcp) });
      },
      async close() {
        await agent.request(methods.agent.session.close, { sessionId: kimiSessionId }).catch(() => undefined);
        child.kill();
      },
      metrics: () => ({ coldStartMs, costUsd }),
    };
  },
};
