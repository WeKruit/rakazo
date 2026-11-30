// Offline model-protocol fixture. The actual SDK handles deferral, resume, and peer transport.
// The append-only test mailbox never deduplicates deliveries and assigns IDs only on execution.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [stage, root, roleId, leadId, clickedId = ""] = process.argv.slice(2);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Supplied by the isolated Modal worker and its stdio child.
const src = process.env.SDK_PROTO_SRC;
const { query, getSessionMessages } = await import(
  pathToFileURL(join(src, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"))
);
const { z } = await import(pathToFileURL(join(src, "node_modules/zod/index.js")));
const config = join(root, "config"),
  cwd = join(root, "role"),
  leadDir = join(root, "lead"),
  mailbox = join(root, "mailbox.jsonl");
const simulatedModel = "claude-sonnet-5-5",
  leadTitle = `kruit-${leadId.slice(0, 8)}`,
  roleTitle = `platform-${roleId.slice(0, 8)}`;
const expectedSend = {
  recipient: "synthetic@example.test",
  body: "Scheduling question for simulated applicant.",
};
if (stage === "mail-server") {
  const { McpServer } = await import(
    pathToFileURL(join(src, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js"))
  );
  const { StdioServerTransport } = await import(
    pathToFileURL(join(src, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js"))
  );
  const server = new McpServer({ name: "mail", version: "1.0.0" });
  server.registerTool(
    "send",
    {
      description: "Deliver one synthetic message to the private test mailbox.",
      inputSchema: { recipient: z.string(), body: z.string() },
    },
    async (input) => {
      const id = `MAILBOX-ID-${randomUUID()}`;
      await appendFile(mailbox, `${JSON.stringify({ id, ...input })}\n`);
      return { content: [{ type: "text", text: id }] };
    },
  );
  await server.connect(new StdioServerTransport());
} else {
  const log = {
    stage,
    roleId,
    leadId,
    results: [],
    hooks: [],
    tools: [],
    messages: [],
    modelRequests: [],
    timeline: [],
    mailBefore: [],
    mailAfter: [],
  };
  await Promise.all([cwd, leadDir, config].map((d) => mkdir(d, { recursive: true })));
  process.env.CLAUDE_CONFIG_DIR = config;
  await writeFile(
    join(config, "settings.json"),
    JSON.stringify({
      crossSessionInbound: "accept",
      remoteControlAtStartup: false,
      autoUploadSessions: false,
      daemonColdStart: "ask",
    }),
  );
  const mailboxRows = async () => {
    try {
      return (await readFile(mailbox, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  };
  log.mailBefore = await mailboxRows();
  const textBlock = (text) => ({ type: "text", text });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const d = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    if (req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"input_tokens":11}');
    }
    if (!req.url.startsWith("/v1/messages")) {
      res.writeHead(404);
      return res.end();
    }
    const msgs = d.messages ?? [],
      history = JSON.stringify(msgs);
    const calls = msgs.flatMap((m) =>
      Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_use") : [],
    );
    const lead = JSON.stringify(d.system).includes("SUPERVISOR_ROLE_ONLY");
    const receipt = history.match(/MAILBOX-ID-[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0];
    let block;
    if (lead)
      block = textBlock(receipt ? `Supervisor confirmed ${receipt}` : "Supervisor waiting.");
    else if (!calls.some((c) => c.name === "mcp__mail__send"))
      block = {
        type: "tool_use",
        id: `toolu_${randomUUID()}`,
        name: "mcp__mail__send",
        input: expectedSend,
      };
    else if (receipt && !calls.some((c) => c.name === "SendMessage"))
      block = {
        type: "tool_use",
        id: `toolu_${randomUUID()}`,
        name: "SendMessage",
        input: { to: leadTitle, message: `Platform executed the approved send. ${receipt}` },
      };
    else block = textBlock("Finished processing the role request.");
    log.timeline.push(`model_response:${String(block.name ?? "text")}`);
    log.modelRequests.push({ lead, tool: block.name ?? null, sawReceipt: receipt ?? null });
    const message = {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model: simulatedModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 11, output_tokens: 4 },
    };
    if (!d.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          ...message,
          content: [block],
          stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn",
        }),
      );
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const event = (name, data) =>
      res.write(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`);
    const isTool = block.type === "tool_use";
    event("message_start", { message });
    event("content_block_start", {
      index: 0,
      content_block: isTool ? { ...block, input: {} } : textBlock(""),
    });
    event("content_block_delta", {
      index: 0,
      delta: isTool
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
        : { type: "text_delta", text: block.text },
    });
    event("content_block_stop", { index: 0 });
    event("message_delta", {
      delta: { stop_reason: isTool ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 4 },
    });
    event("message_stop", {});
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    CLAUDE_CONFIG_DIR: config,
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: The worker creates this private operating-system socket directory.
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    LANG: "C.UTF-8",
    ANTHROPIC_API_KEY: "local-protocol-fixture",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "localhost,127.0.0.1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    ENABLE_TOOL_SEARCH: "false",
  };
  const holders = [];
  function start(isLead) {
    const close = Promise.withResolvers(),
      result = Promise.withResolvers(),
      id = isLead ? leadId : roleId,
      tag = isLead ? "supervisor" : "role";
    let closing = false;
    async function* inputs() {
      if (!isLead && stage === "suspend")
        yield {
          type: "user",
          uuid: randomUUID(),
          session_id: id,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: "Send the candidate the internal scheduling question once, after I approve.",
          },
        };
      await close.promise;
    }
    const client = query({
      prompt: inputs(),
      options: {
        cwd: isLead ? leadDir : cwd,
        env,
        model: simulatedModel,
        title: isLead ? leadTitle : roleTitle,
        systemPrompt: isLead
          ? "SUPERVISOR_ROLE_ONLY. Receive confirmed delivery IDs."
          : "PLATFORM_ROLE_ONLY. Ask for approval before sending.",
        ...(stage === "resume" && !isLead ? { resume: id } : { sessionId: id }),
        persistSession: true,
        settingSources: ["user"],
        tools: ["ListAgents", "SendMessage"],
        allowedTools: ["ListAgents", "SendMessage"],
        mcpServers: isLead
          ? {}
          : {
              mail: {
                type: "stdio",
                command: process.execPath,
                args: [process.argv[1], "mail-server", root, roleId, leadId],
                env: { SDK_PROTO_SRC: src },
                alwaysLoad: true,
              },
            },
        maxTurns: 5,
        canUseTool: async () => ({
          behavior: "deny",
          message: "All business sends need their own exact approval.",
        }),
        hooks: {
          PreToolUse: [
            {
              matcher: "mcp__mail__send",
              hooks: [
                async (input) => {
                  const decision =
                    stage === "suspend"
                      ? "defer"
                      : input.tool_use_id === clickedId &&
                          input.session_id === roleId &&
                          input.tool_input.recipient === expectedSend.recipient &&
                          input.tool_input.body === expectedSend.body
                        ? "allow"
                        : "deny";
                  log.timeline.push(`pretool:${decision}:${input.tool_use_id}`);
                  log.hooks.push({
                    toolUseId: input.tool_use_id,
                    name: input.tool_name,
                    input: input.tool_input,
                    decision,
                    session: input.session_id,
                  });
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: decision,
                    },
                  };
                },
              ],
            },
          ],
        },
      },
    });
    const consume = (async () => {
      try {
        for await (const e of client) {
          if (e.type === "assistant")
            for (const b of e.message.content)
              if (b.type === "tool_use")
                log.tools.push({ tag, id: b.id, name: b.name, input: b.input });
          if (e.type === "result") {
            const rec = {
              tag,
              id: e.session_id,
              subtype: e.subtype,
              stop: e.stop_reason,
              terminal: e.terminal_reason,
              deferred: e.deferred_tool_use,
              text: e.result,
              errors: e.errors,
            };
            log.results.push(rec);
            if (e.origin?.kind === "peer")
              log.messages.push({
                tag,
                body: e.origin.body,
                from: e.origin.from,
                pid: e.origin.verifiedPeerPid,
              });
            if (!isLead || e.origin?.kind === "peer") result.resolve(rec);
          }
        }
      } catch (e) {
        if (!closing) result.reject(e);
      }
    })();
    const stop = async () => {
      closing = true;
      close.resolve();
      client.close();
      await consume;
    };
    holders.push(stop);
    return { init: client.initializationResult(), result: result.promise };
  }
  const race = async (p, label) => {
    let timer;
    try {
      return await Promise.race([
        p,
        new Promise((_, r) => {
          timer = setTimeout(() => r(Error(`timed out awaiting ${label}`)), 14500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    let lead;
    if (stage === "resume") {
      lead = start(true);
      await race(lead.init, "lead initialization");
    }
    const role = start(false);
    await race(role.init, "role initialization");
    const r = await race(role.result, "role result");
    if (stage === "resume" && !r.deferred) await race(lead.result, "supervisor peer receipt");
  } catch (err) {
    log.error = String(err);
  } finally {
    await Promise.all(holders.map((stop) => stop()));
    server.close();
  }
  log.mailAfter = await mailboxRows();
  log.transcript = (await getSessionMessages(roleId, { dir: cwd }))
    .filter((m) => m.type === "assistant")
    .flatMap((m) =>
      m.message.content
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name })),
    );
  console.log(JSON.stringify(log));
}
