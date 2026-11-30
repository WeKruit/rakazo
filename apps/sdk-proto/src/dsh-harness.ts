import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import type { Harness } from "./harness.ts";

/**
 * DeepSeek Harness (`dsh`, github.com/deepseek-ai/deepseek-harness) as the harness, using only what
 * it ships: its TypeScript SDK client over the `sdk` profile, one isolated `dshHome` per account
 * (JSONL sessions, `resumeSession`), the account directory's CLAUDE.md through its native
 * project-instruction loader, the SKILL.md files through its filesystem skill provider and `skill`
 * tool, remote MCP servers through `dsh-mcp-client`, `ask_user_question` through `onUserQuestion`,
 * every MCP call through a Claude Code-format PreToolUse hook, and built-in tool approvals through the
 * SDK's `approval/request`. The model route goes through its
 * pi-ai adapter, so `PROTO_PROVIDER` (default `openai`) and `model` pick any provider it supports.
 *
 * Differences from the shared bundle, both native to dsh: CLAUDE.md's `@memory/account.md` import
 * is not expanded (the model reads the file), and the tool names are dsh's (`ask_user_question`,
 * `read`/`write`/`edit`) rather than the Claude names in the bundle's tool map.
 */
const PROVIDER = process.env.PROTO_PROVIDER ?? "openai";
/**
 * USD per 1M tokens (input, cache read, cache write, output) for cost: dsh reports pi-ai's token
 * usage, not money; the numbers are pi-ai's own registry prices for the model.
 */
const PRICES: Record<string, [number, number, number, number]> = JSON.parse(process.env.PROTO_PRICES ?? "{}");

const yaml = (v: unknown) => JSON.stringify(v);
/**
 * The loader resolves plugin names from the profile directory, whose bundles do not ship the
 * Claude Code hooks bridge; a plugin outside them is named by absolute path (dsh docs,
 * user/develop/basic/index.md, "The plugin path must be absolute").
 */
const HOOKS_PLUGIN = createRequire(import.meta.url).resolve("@deepseek-ai/dsh-hooks-claude-code");

export const dshHarness: Harness = {
  name: "deepseek-harness",
  async open(input) {
    const split = (name: string) => {
      const m = name.match(/^mcp__(.+?)__(.+)$/);
      return m ? { server: m[1], tool: m[2] } : { server: "builtin", tool: name };
    };
    const home = join(input.cwd, ".dsh-home");
    await mkdir(home, { recursive: true });
    const providerRow =
      process.env.PROTO_PROVIDER_ROUTE ?? // a hand-declared OpenAI-compatible route (pi-ai format), as JSON
      yaml({ apiKeyEnv: PROVIDER === "deepseek" ? "DEEPSEEK_API_KEY" : "OPENAI_API_KEY" });
    const mcpRows = Object.entries(input.mcp)
      .map(
        ([name, e]) =>
          `    - id: mcp-${name}\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: ${yaml(name)}\n        transport: streamable-http\n        url: ${yaml(e.url)}\n        headers: ${yaml(e.headers)}\n        toolCallTimeoutMs: 600000\n        failOnStartupError: true`,
      )
      .join("\n");
    // Claude Code-format PreToolUse hook through dsh's own hooks-claude-code bridge, on every MCP
    // call: the hook command posts its stdin payload to this process, which asks the runner's
    // approve() (send confirmation, paid-search limit) and answers with Claude Code's
    // permissionDecision allow/deny plus the reason, so the model sees the recruiter's words on a
    // declined card (dsh's approval/request outcome is a closed enum with no message).
    const gate = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const p = safeJson(body) as { tool_name?: string; tool_input?: unknown };
      const { server, tool } = split(String(p.tool_name ?? ""));
      const verdict = await input.approve(server, tool, p.tool_input);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: verdict.allow ? "allow" : "deny",
            ...(verdict.allow ? {} : { permissionDecisionReason: verdict.message }),
          },
        }),
      );
    });
    await new Promise<void>((ok) => gate.listen(0, "127.0.0.1", ok));
    const gatePort = (gate.address() as AddressInfo).port;
    const hooks = join(home, "hooks.json");
    await writeFile(
      hooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "mcp__.*",
              hooks: [
                {
                  type: "command",
                  timeout: 1800,
                  command: `curl -s --noproxy '*' --max-time 1800 -H 'content-type: application/json' --data-binary @- http://127.0.0.1:${gatePort}/pretool`,
                },
              ],
            },
          ],
        },
      }),
    );
    const patch = join(home, "bakeoff.cordis.yml");
    await writeFile(
      patch,
      [
        `- id: llm-pi-ai\n  config:\n    providers:\n      ${yaml(PROVIDER)}: ${providerRow}`,
        `- id: skill-filesystem\n  config:\n    includeDefaultRoots: false\n    customSkillDirs: [${yaml(join(input.cwd, ".claude", "skills"))}]`,
        `- insert:\n${mcpRows}\n    - id: hooks-claude-code\n      name: ${yaml(HOOKS_PLUGIN)}\n      config:\n        configPath: ${yaml(hooks)}`,
      ].join("\n\n") + "\n",
    );

    const calls = new Map<string, { server: string; tool: string; input: unknown }>();
    const memoryDir = join(input.cwd, "memory");
    const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    let firstSeenText = new Set<string>();

    const startedAt = Date.now();
    const harness = new DeepSeekHarness({
      profile: "sdk",
      dshHome: home,
      patches: [patch],
      cwd: input.cwd,
      provider: PROVIDER,
      model: input.model,
      approvalRequests: true,
      initializeTimeoutMs: 60_000,
      env: { ...process.env, DSH_HOME: home, DSH_AGENTS_HOME: join(home, "agents") },
      async onUserQuestion(req) {
        const answers = [];
        for (const q of req.questions as Array<{ id: string; question: string; options?: Array<{ label: string }> }>) {
          const options = (q.options ?? []).map((o) => o.label);
          const said = await input.ask(q.question, options);
          const picked = options.find((o) => o.trim().toLowerCase() === said.trim().toLowerCase());
          answers.push(picked ? { id: q.id, selected: [picked] } : { id: q.id, selected: [], custom: said });
        }
        return { answers } as never;
      },
    });
    harness.client.start();
    harness.client.onRequest(async (method, params) => {
      if (method !== "approval/request") throw new Error(`Unsupported request: ${method}`);
      const p = params as { toolName: string; callId?: string };
      const call = (p.callId && calls.get(p.callId)) || { ...split(p.toolName), input: undefined };
      if (["read", "write", "edit"].includes(call.tool) && call.server === "builtin") {
        const path = String((call.input as { path?: string; file_path?: string } | undefined)?.path ?? (call.input as { file_path?: string } | undefined)?.file_path ?? "");
        return { outcome: path.startsWith(memoryDir) || path.startsWith("memory/") ? "allowed-once" : "rejected" };
      }
      // MCP calls are decided by the PreToolUse hook above; any other built-in that asks (bash) is
      // outside this agent's tools.
      return { outcome: "rejected" };
    });
    await harness.start();
    const coldStartMs = Date.now() - startedAt;
    const session = await harness.resumeSession(input.sessionId).catch(() => harness.session(input.sessionId));

    const onEvent = (ev: Record<string, unknown>) => {
      if (process.env.PROTO_DEBUG_EVENTS) console.error("EVENT", JSON.stringify(ev).slice(0, Number(process.env.PROTO_DEBUG_EVENTS) > 1 ? 20000 : 600));
      const data = (ev.data ?? {}) as Record<string, unknown>;
      if (ev.type === "assistant/message") {
        const blocks = ((data.message as { content?: unknown[] } | undefined)?.content ?? data.content ?? []) as Array<Record<string, unknown>>;
        for (const b of blocks) {
          if (b.type === "text" && String(b.text ?? "").trim() && !firstSeenText.has(String(b.text))) {
            firstSeenText.add(String(b.text));
            input.onText(String(b.text));
          }
          if (b.type === "tool_call" || b.type === "tool-call" || b.type === "tool_use") {
            const name = String(b.name ?? b.toolName ?? "");
            const args = b.input ?? b.args ?? b.arguments;
            const parsed = typeof args === "string" ? safeJson(args) : args;
            const { server, tool } = split(name);
            calls.set(String(b.id ?? b.callId ?? ""), { server, tool, input: parsed });
            input.onTool(server, tool, parsed);
          }
        }
        const u = (data.usage ?? (data.message as { usage?: unknown } | undefined)?.usage) as Record<string, number> | undefined;
        if (u) {
          usage.input += u.inputTokens ?? 0;
          usage.cacheRead += u.cacheReadTokens ?? 0;
          usage.cacheWrite += u.cacheWriteTokens ?? 0;
          usage.output += u.outputTokens ?? 0;
        }
      }
    };

    return {
      async send(text) {
        firstSeenText = new Set();
        await session.run(text, {
          onNotification: (n: { method: string; params: Record<string, unknown> }) => {
            if (n.method === "session.event" && (n.params.sessionId === undefined || n.params.sessionId === input.sessionId))
              onEvent((n.params.event ?? n.params) as Record<string, unknown>);
          },
        } as never);
      },
      async close() {
        await harness.close();
        gate.close();
      },
      metrics() {
        const [pin, pread, pwrite, pout] = PRICES[input.model] ?? [0, 0, 0, 0];
        const costUsd = (usage.input * pin + usage.cacheRead * pread + usage.cacheWrite * pwrite + usage.output * pout) / 1e6;
        return { coldStartMs, costUsd, usage } as never;
      },
    };
  },
};

function safeJson(s: string) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
