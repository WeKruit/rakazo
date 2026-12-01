import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import type { Options, SDKMessage, SDKMessageOrigin, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { Pool } from "pg";
import type { Harness, NativePeer, SourceRead } from "./harness.ts";
import { PostgresSessionStore } from "./vendor/PostgresSessionStore.ts";

/** An idle recipient's result carries its origin. If the peer's message merged into a working
 * turn the SDK replays the applied user input and preserves the original turn's result origin. */
export function observePeerTurn(peer: NativePeer) {
  const replays = new Map<string, {origin: Extract<SDKMessageOrigin, {kind: "peer"}>; answered: boolean}>();
  return (m: SDKMessage) => {
    if (m.type === "user" && m.origin?.kind === "peer" && m.uuid)
      replays.set(m.uuid, {origin: m.origin, answered: false});
    if (m.type === "assistant" && !m.error)
      for (const replay of replays.values()) replay.answered = true;
    if (m.type !== "result" || m.subtype !== "success" || m.is_error) return;
    const origin = m.origin?.kind === "peer" ? m.origin : undefined;
    let accounted = false;
    for (const [id, item] of replays) {
      const direct = !accounted && origin && origin.body === item.origin.body
        && origin.verifiedPeerPid === item.origin.verifiedPeerPid;
      if (!direct && !item.answered) continue;
      peer.received(item.origin.body, item.origin.verifiedPeerPid,
        {mechanism: direct ? "resultOrigin" : "mergedUserReplay", resultId: m.uuid, replayId: id});
      if (direct) accounted = true;
      replays.delete(id);
    }
    if (origin && !accounted)
      peer.received(origin.body, origin.verifiedPeerPid, {mechanism: "resultOrigin", resultId: m.uuid});
  };
}

/** Only the native SDK's tool_result for the role's own recruiting tool proves a read. */
export function observeSourceReads(role: string, record: (read: SourceRead) => void) {
  const pending = new Map<string, string>();
  return (message: SDKMessage) => {
    if (message.type === "assistant" && !message.error) {
      for (const block of message.message.content) {
        if (block.type !== "tool_use" || !/^mcp__(?:plugin_[^_]+_)?recruiting__artifact_read$/.test(block.name)) continue;
        const id = (block.input as { artifactId?: string })?.artifactId;
        if (typeof id === "string") pending.set(block.id, id);
      }
    }
    if (message.type !== "user" || !Array.isArray(message.message.content)) return;
    for (const block of message.message.content) {
      if (block.type !== "tool_result") continue;
      const expected = pending.get(block.tool_use_id);
      pending.delete(block.tool_use_id);
      if (!expected || block.is_error) continue;
      const text = typeof block.content === "string" ? block.content :
        block.content?.length === 1 && block.content[0]?.type === "text" ? block.content[0].text : undefined;
      if (!text) continue;
      try {
        const response = JSON.parse(text);
        const { artifactId, delegationId, words, filename, fileContent } = response;
        if (artifactId === expected && [delegationId, words, filename, fileContent].every(value => typeof value === "string"))
          record({ role, toolUseId: block.tool_use_id, artifactId, delegationId, returned: { words, filename, fileContent } });
      } catch { /* An SDK truncation or error message cannot attest the original bytes. */ }
    }
  };
}

/** Restrict direct file tools on the private backing store, including paths through symlinks. */
async function insideSourceStorage(path: string, root: string): Promise<boolean> {
  const target = resolve(path);
  const actual = await realpath(target).catch(() => realpath(dirname(target)));
  return actual === root || actual.startsWith(root + sep);
}

/**
 * The Claude Agent SDK as the harness, using only what it ships: a streaming `query()` session per
 * role (`sessionId`, `resume`), the reference Postgres SessionStore, CLAUDE.md and SKILL.md from
 * the account directory (`settingSources: ['project']`, `the role's assigned plugin skills`), AskUserQuestion and
 * every other approval through `canUseTool`, remote MCP servers, and `maxBudgetUsd`.
 */
export const claudeHarness: Harness = {
  name: "claude-agent-sdk",
  nativePeers: true,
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
    const peer = input.peer;
    let peerPid: number | undefined;
    const observePeer = peer ? observePeerTurn(peer) : undefined;
    const observeSource = peer && input.onSourceRead ? observeSourceReads(peer.title, input.onSourceRead) : undefined;
    const options: Options = {
      model: input.model,
      cwd: input.cwd,
      sessionId: input.sessionId,
      sessionStore: store,
      settingSources: peer ? ["user", "project"] : ["project"],
      skills: input.skills ?? [],
      tools: ["AskUserQuestion", "Skill", "Read", "Write", "Edit", ...(peer ? ["ListAgents", "SendMessage"] : [])],
      allowedTools: peer ? ["Skill", "ListAgents", "SendMessage"] : ["Skill"],
      maxBudgetUsd: Number(process.env.PROTO_CLAUDE_SESSION_USD ?? 5),
      plugins: input.plugins.map((p) => ({ type: "local" as const, path: p.path })),
      env: { ...process.env, ...Object.assign({}, ...input.plugins.map((p) => p.env)), CLAUDE_CONFIG_DIR: peer?.configDir ?? join(input.cwd, ".claude-config") } as Record<string, string>,
      ...(peer ? {
        title: peer.title,
        extraArgs: { "replay-user-messages": null },
        persistSession: true,
        // The kernel stamps the connecting CLI's pid on local deliveries. Bind it to the account
        // endpoint that launched that process, independent of any name asserted in the message.
        spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
          const child = spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"] });
          child.stderr.resume();
          if (!child.pid) throw new Error("Claude peer process did not start.");
          peerPid = child.pid;
          return child;
        },
        hooks: {
          ...(input.afterOutreach ? { PostToolUse: [{ matcher: "mcp__.*__send_outreach", hooks: [async event => {
            if (event.hook_event_name === "PostToolUse" && event.session_id === input.sessionId && !event.agent_id) {
              const { server, tool } = split(event.tool_name);
              if (server === "recruiting" && tool === "send_outreach") await input.afterOutreach!(event.tool_use_id, event.tool_response);
            }
            return {};
          }] }] } : {}),
          PreToolUse: [
          ...(input.sourceStorageDir ? [{ matcher: "Read|Write|Edit", hooks: [async (event: import("@anthropic-ai/claude-agent-sdk").HookInput) => {
            if (event.hook_event_name !== "PreToolUse") return {};
            const path = (event.tool_input as { file_path?: string }).file_path;
            if (typeof path !== "string") return {};
            if (await insideSourceStorage(resolve(input.cwd, path), input.sourceStorageDir!).catch(() => true))
              return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const,
                permissionDecisionReason: "Read a delegated recruiter source through artifact_read." } };
            return {};
          }] }] : []),
          { matcher: "SendMessage", hooks: [async (event) => {
          const deny = { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const,
            permissionDecisionReason: "Send directly to an active account role or its Kruit lead using its exact ListAgents title." } };
          if (event.hook_event_name !== "PreToolUse" || event.session_id !== input.sessionId || event.agent_id) return deny;
          const args = event.tool_input as { to?: unknown; message?: unknown };
          if (typeof args?.to !== "string" || typeof args.message !== "string" || !args.message.trim()) return deny;
          try { if (!await peer.sending(event.tool_use_id, args.to, args.message)) return deny; }
          catch { return deny; }
          return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const } };
        }] }] },
      } satisfies Partial<Options> : {}),
      mcpServers: toServers(input.mcp),
      canUseTool: async (name, args, request) => {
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
        const verdict = await input.approve(server, tool, args, request.toolUseID);
        return verdict.allow ? { behavior: "allow", updatedInput: args } : { behavior: "deny", message: verdict.message };
      },
    };
    const startedAt = Date.now();
    let coldStartMs: number | undefined;
    let costUsd = 0;
    const modelIds = new Set<string>();
    // The SDK result echoes the client UUIDs of the inputs actually consumed by that turn,
    // including a prompt merged into a running turn between tool calls.
    const turnDone = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
    let failure: Error | undefined;
    const q = query({ prompt: prompt(), options });
    const reader = (async () => {
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (peer && m.session_id && m.session_id !== input.sessionId) throw new Error("Unexpected native peer session identity.");
        observePeer?.(m);
        observeSource?.(m);
        if (peer && m.type === "user" && Array.isArray(m.message.content))
          for (const block of m.message.content) {
            if (block.type !== "tool_result") continue;
            // SendMessage reports an unreachable recipient with a structured success:false even
            // when the tool protocol succeeded. Release that attempt so the model can retry.
            const content = typeof block.content === "string" ? [block.content]
              : (block.content ?? []).flatMap(part => part.type === "text" ? [part.text] : []);
            if (block.is_error || content.some(text => {
              try { return JSON.parse(text)?.success === false; } catch { return false; }
            })) peer.failed(block.tool_use_id);
          }
        if (m.type === "system" && m.subtype === "init" && coldStartMs === undefined) coldStartMs = Date.now() - startedAt;
        // A synthetic assistant API error frame is followed by the turn's correlated result.
        if (m.type === "assistant" && !m.error)
          for (const b of m.message.content) {
            if (b.type === "text" && b.text.trim()) input.onText(b.text);
            if (b.type === "tool_use") {
              const { server, tool } = split(b.name);
              input.onTool(server, tool, b.input);
            }
          }
        if (m.type === "result") {
          for (const id of Object.keys(m.modelUsage ?? {})) {
            modelIds.add(id);
            const required = process.env.PROTO_REQUIRE_CLAUDE_MODEL;
            if (required && id !== required && !id.startsWith(required + "-")) throw new Error(`Claude reported an unexpected model: ${id}`);
          }
          costUsd = m.total_cost_usd;
          const error = m.subtype !== "success"
            ? new Error([m.subtype, ...(m.errors ?? [])].join(": "))
            : m.is_error ? new Error(m.result || "Claude turn failed") : undefined;
          if (peer && m.origin?.kind === "peer" && error) throw error;
          const consumed = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []);
          // Startup/worker failures may have no triggering user UUID. A success without one
          // can belong to a system turn and acknowledges none of this client's messages.
          if (error && consumed.length === 0) throw error;
          for (const uuid of consumed) {
            const waiter = turnDone.get(uuid);
            if (!waiter) continue;
            turnDone.delete(uuid);
            if (error) waiter.reject(error);
            else waiter.resolve();
          }
        }
      }
    })().catch((error) => {
      failure = error instanceof Error ? error : new Error(String(error));
    }).finally(() => {
      peer?.ended();
      failure ??= new Error("Claude session ended");
      closed = true;
      queue.length = 0;
      wake?.();
      for (const waiter of turnDone.values()) waiter.reject(failure);
      turnDone.clear();
    });
    if (peer) {
      // Idle registration does not submit a model prompt. A newly opened role is addressable
      // before new_role returns its database identity to the lead.
      try {
        await q.initializationResult();
        if (closed || !peerPid) throw new Error("The peer exited before its native session was ready.");
        peer.started(peerPid);
      }
      catch (error) { closed = true; wake?.(); q.close(); await reader; await pool.end(); throw error; }
    }
    return {
      async send(text) {
        if (closed || failure) throw failure ?? new Error("Claude session ended");
        const uuid = randomUUID();
        const done = new Promise<void>((resolve, reject) => turnDone.set(uuid, { resolve, reject }));
        queue.push({ type: "user", uuid, message: { role: "user", content: text }, parent_tool_use_id: null, session_id: input.sessionId });
        wake?.();
        await done;
      },
      async close() {
        closed = true;
        queue.length = 0;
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
      metrics: () => ({ coldStartMs, costUsd, modelIds: [...modelIds] }),
    };
  },
};
