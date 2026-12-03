import { clockToolName, recruitingClockServer } from "./claude-clock.js";
import { type ModelUsage, query } from "@anthropic-ai/claude-agent-sdk";
import { RECRUITING_CLAUDE_MODEL } from "./session-load.js";

export interface ReadOnlyClaudeRuntime {
  cwd: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
  recordUsage(uuid: string, model: string, usage: ModelUsage): Promise<void>;
}

/** An independent model turn. Optional local time arithmetic has no access to the suspended session. */
export async function readOnlyClaudeTurn(
  runtime: ReadOnlyClaudeRuntime,
  instruction: string,
  evidence: unknown,
  options: { useInterviewClock?: boolean } = {},
) {
  runtime.signal.throwIfAborted();
  const controller = new AbortController();
  const stop = () => controller.abort();
  runtime.signal.addEventListener("abort", stop, { once: true });
  let client: ReturnType<typeof query> | undefined;
  try {
    client = query({
      prompt: JSON.stringify(evidence),
      options: {
        cwd: runtime.cwd,
        env: runtime.env,
        model: RECRUITING_CLAUDE_MODEL,
        systemPrompt: instruction,
        tools: [],
        skills: [],
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "dontAsk",
        persistSession: false,
        ...(options.useInterviewClock ? {
          allowedTools: [clockToolName],
          mcpServers: { clock: recruitingClockServer() },
          maxTurns: 3,
        } : { maxTurns: 1 }),
        effort: "low",
        abortController: controller,
      },
    });
    for await (const result of client) {
      if (result.type !== "result") continue;
      for (const [model, usage] of Object.entries(result.modelUsage ?? {}))
        await runtime.recordUsage(result.uuid, model, usage);
      if (result.subtype === "success" && !result.is_error)
        return { uuid: result.uuid, text: result.result.trim() };
      break;
    }
    throw new Error("The read-only recruiting turn did not complete.");
  } finally {
    runtime.signal.removeEventListener("abort", stop);
    client?.close();
  }
}
