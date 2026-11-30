/**
 * The one swappable part of the bake-off. Everything else (account directory with CLAUDE.md and
 * .claude/skills/*\/SKILL.md, the recruiting MCP server, Exa, mail and calendar MCP servers, the
 * database, the simulated recruiter and candidates, the judge) is shared by every harness.
 */
export type McpEndpoint = { url: string; headers: Record<string, string> };

export type HarnessSessionInput = {
  /** The account's directory: CLAUDE.md (instructions) and .claude/skills/<name>/SKILL.md. */
  cwd: string;
  /** Stable id of this role's conversation (a UUID); resume uses it. */
  sessionId: string;
  model: string;
  /** Remote MCP servers by name: recruiting, people-search, mail, calendar. */
  mcp: Record<string, McpEndpoint>;
  /** Postgres connection for the harness's own session storage. */
  databaseUrl: string;
  /** A question card: the recruiter's answer. */
  ask(question: string, options: string[]): Promise<string>;
  /**
   * Called before every tool call with the server and tool names. Return allow, or deny with the
   * reason the model sees. The runner shows outside sends as confirmation cards here and enforces
   * the paid-search limit.
   */
  approve(server: string, tool: string, input: unknown): Promise<{ allow: true } | { allow: false; message: string }>;
  /** Every visible assistant text and tool call, for the transcript and timings. */
  onText(text: string): void;
  onTool(server: string, tool: string, input: unknown): void;
};

export type HarnessSession = {
  /** One user message in; resolves when the agent's turn has ended. */
  send(text: string): Promise<void>;
  close(): Promise<void>;
  /** Milliseconds from start to a ready session, model spend in USD so far. */
  metrics(): { coldStartMs?: number; costUsd: number };
};

export type Harness = { name: string; open(input: HarnessSessionInput): Promise<HarnessSession> };
