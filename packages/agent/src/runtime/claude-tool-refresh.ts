import { createHash } from "node:crypto";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { getLogger } from "@rakazo/logging";

type NativeQuery = Parameters<typeof query>[0];

/** Digest of the tool definitions a session's tool server lists (names, descriptions, schemas). */
export function toolCatalogDigest(tools: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(tools)).digest("hex");
}

/**
 * Claude Code keeps a conversation's tool definitions, like its system prompt, as recorded on its
 * first request until the conversation is compacted (prompt-caching "Connecting or removing an MCP
 * server"; TypeScript Options.systemPrompt `snapshot`). A resumed session whose tools changed in a
 * release is compacted first, with the documented `/compact` prompt and the same options, so its
 * next request records the current tools (agent-sdk/skills "Compact history with /compact").
 * Returns whether the SDK reported a compaction.
 */
export async function compactForCurrentTools(
  options: NativeQuery["options"],
  log: Record<string, unknown>,
): Promise<boolean> {
  let compacted = false;
  try {
    for await (const m of query({
      prompt: "/compact",
      options: { ...options, hooks: {}, canUseTool: undefined, maxTurns: 1 },
    })) {
      if (m.type === "system" && m.subtype === "compact_boundary") compacted = true;
    }
  } catch (error) {
    getLogger().warn("recruiting.sdk.tools_compact_failed", { ...log, error: String(error) });
  }
  getLogger().info("recruiting.sdk.tools_compacted", { ...log, compacted });
  return compacted;
}
