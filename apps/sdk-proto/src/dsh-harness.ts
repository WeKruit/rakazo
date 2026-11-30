import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import type { Harness } from "./harness.ts";

/**
 * DeepSeek Harness (`dsh`, github.com/deepseek-ai/deepseek-harness) as the harness, using only what
 * it ships: its TypeScript SDK client over the `sdk` profile, one isolated `dshHome` per account
 * (JSONL sessions, `resumeSession`), the account directory's CLAUDE.md through its native
 * project-instruction loader, the SKILL.md files through its filesystem skill provider and `skill`
 * tool, remote MCP servers through `dsh-mcp-client`, `ask_user_question` through `onUserQuestion`,
 * and every tool approval through the SDK's `approval/request`. The model route goes through its
 * pi-ai adapter, so `PROTO_PROVIDER` (default `openai`) and `model` pick any provider it supports.
 *
 * Differences from the shared bundle, both native to dsh: CLAUDE.md's `@memory/account.md` import
 * is not expanded (the model reads the file), and the tool names are dsh's (`ask_user_question`,
 * `read`/`write`/`edit`) rather than the Claude names in the bundle's tool map.
 */
const PROVIDER = process.env.PROTO_PROVIDER ?? "openai";
/** USD per 1M tokens (input, cached input, output) for cost; dsh reports tokens, not money. */
const PRICES: Record<string, [number, number, number]> = JSON.parse(process.env.PROTO_PRICES ?? "{}");

const yaml = (v: unknown) => JSON.stringify(v);

export const dshHarness: Harness = {
  name: "deepseek-harness",
  async open(input) {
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
    // Claude Code-format hooks (dsh's own hooks-claude-code bridge): every MCP tool call asks first,
    // so the runner's approve() sees each one (send confirmation, paid-search limit), as on the
    // Claude leg's canUseTool.
    const hooks = join(home, "hooks.json");
    await writeFile(
      hooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "mcp__.*",
              hooks: [{ type: "command", command: `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask"}}'` }],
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
        `- insert:\n${mcpRows}\n    - id: hooks-claude-code\n      name: '@deepseek-ai/dsh-hooks-claude-code'\n      config:\n        configPath: ${yaml(hooks)}`,
      ].join("\n\n") + "\n",
    );

    const calls = new Map<string, { server: string; tool: string; input: unknown }>();
    const split = (name: string) => {
      const m = name.match(/^mcp__(.+?)__(.+)$/);
      return m ? { server: m[1], tool: m[2] } : { server: "builtin", tool: name };
    };
    const memoryDir = join(input.cwd, "memory");
    const usage = { input: 0, cached: 0, output: 0 };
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
      if (call.server === "builtin" && call.tool !== "skill" && call.tool !== "ask_user_question") return { outcome: "rejected" };
      const verdict = await input.approve(call.server, call.tool, call.input);
      return { outcome: verdict.allow ? "allowed-once" : "rejected" };
    });
    await harness.start();
    const coldStartMs = Date.now() - startedAt;
    const session = await harness.resumeSession(input.sessionId).catch(() => harness.session(input.sessionId));

    const onEvent = (ev: Record<string, unknown>) => {
      if (process.env.PROTO_DEBUG_EVENTS) console.error("EVENT", JSON.stringify(ev).slice(0, 600));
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
          usage.input += u.input ?? u.inputTokens ?? u.prompt_tokens ?? 0;
          usage.cached += u.cacheRead ?? u.cachedInputTokens ?? 0;
          usage.output += u.output ?? u.outputTokens ?? u.completion_tokens ?? 0;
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
      },
      metrics() {
        const [pin, pcached, pout] = PRICES[input.model] ?? [0, 0, 0];
        const costUsd = ((usage.input - usage.cached) * pin + usage.cached * pcached + usage.output * pout) / 1e6;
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
