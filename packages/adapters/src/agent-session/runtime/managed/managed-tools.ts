// The managed Kruit agent's custom tools that this app runs (agent config:
// infra/managed-agents/kruit-stage/agents/kruit-stage.md). Every call gets a result: a timeout,
// an error or an unreadable judge answer comes back as an error result stating what happened,
// never as silence, because an unanswered call holds the whole session (platform docs: custom
// tools; reference custom tool loop).

import { getLogger } from "@rakazo/logging";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const JUDGE_MODEL = "claude-sonnet-5-5";
/** Hard limit of one automated tool attempt; one retry follows a 429, 5xx or network error. */
export const TOOL_TIMEOUT_MS = 45_000;
/** Grading calls running at once in one session. */
export const GRADER_CONCURRENCY = 4;

export interface ToolOutcome {
  text: string;
  isError: boolean;
}

class ToolHttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

/** A counting semaphore: at most `limit` tasks run at once. */
export function limiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

function retryable(error: unknown) {
  if (error instanceof ToolHttpError) return error.status === 429 || error.status >= 500;
  return !(error instanceof SyntaxError);
}

/** One attempt within the timeout, then one retry when a retry can change the answer. */
export async function withTimeoutAndRetry<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  timeoutMs = TOOL_TIMEOUT_MS,
): Promise<T> {
  for (let tries = 0; ; tries++) {
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      return await attempt(AbortSignal.any([signal, deadline]));
    } catch (error) {
      if (signal.aborted) throw error;
      if (deadline.aborted) throw new Error("timeout");
      if (tries >= 1 || !retryable(error)) throw error;
    }
  }
}

const levels = ["strong", "partial", "silent", "opposite"] as const;
const resultsSchema = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          level: { type: "string", enum: [...levels] },
          confidence: { type: "number" },
          passage: { type: "string" },
        },
        required: ["id", "level", "confidence", "passage"],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
} as const;

type Verdict = { id: string; level: (typeof levels)[number]; confidence: number; passage: string };

const JUDGE_SYSTEM = [
  "You judge one person's profile against a recruiter's requirements. For each requirement give one level:",
  "strong: the profile states it clearly; partial: it states it briefly or hints at it indirectly;",
  "silent: the profile says nothing either way; opposite: the profile shows the person does not meet it.",
  "confidence is 0 to 1. passage is a span copied verbatim from the profile that the level rests on, or empty.",
  "A requirement marked place: judge where the person is now relative to that place.",
  "Judge only the requirements given, under their ids. Leave out a requirement you could not judge.",
].join("\n");

const LANGUAGE_SYSTEM = [
  "You decide for each person whether their profile shows the stated spoken-language requirement.",
  "Count only an explicit Languages entry, content written in that language, or work explicitly stated to use it.",
  "Name, nationality, birthplace, school and work location do not count.",
  "Levels: strong (clearly shown), partial (brief or indirect), silent (nothing either way), opposite (shows they lack it).",
  "confidence is 0 to 1. passage is a span copied verbatim from that person's profile or passages, or empty.",
  "Answer under each person's id. Leave out a person you could not judge.",
].join("\n");

async function judgeCall(
  key: string,
  system: string,
  user: string,
  signal: AbortSignal,
): Promise<{ verdicts: Verdict[]; usage: unknown }> {
  const response = await fetch(MESSAGES_URL, {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: JUDGE_MODEL,
      max_tokens: 8_000,
      system,
      messages: [{ role: "user", content: user }],
      output_config: { effort: "low", format: { type: "json_schema", schema: resultsSchema } },
    }),
    signal,
  });
  const body = await response.text();
  if (!response.ok) throw new ToolHttpError(response.status, body);
  const message = JSON.parse(body) as {
    stop_reason?: string;
    content?: { type: string; text?: string }[];
    usage?: unknown;
  };
  if (message.stop_reason === "refusal") throw new SyntaxError("the judge declined this profile");
  const text = message.content?.find((block) => block.type === "text")?.text ?? "";
  const parsed = JSON.parse(text) as { results?: unknown };
  if (!Array.isArray(parsed.results)) throw new SyntaxError("the judge's answer has no results");
  return { verdicts: parsed.results as Verdict[], usage: message.usage };
}

const str = (value: unknown) => (typeof value === "string" ? value : "");

/** Keeps verdicts for ids that were asked about, and a passage only when it is a verbatim span. */
function keepVerdicts(verdicts: Verdict[], sources: Map<string, string[]>) {
  return verdicts.flatMap((verdict) => {
    const texts = sources.get(verdict.id);
    if (!texts || !levels.includes(verdict.level)) return [];
    const passage = verdict.passage.trim();
    return [
      {
        id: verdict.id,
        level: verdict.level,
        confidence: Math.max(0, Math.min(1, Number(verdict.confidence) || 0)),
        passage: passage && texts.some((text) => text.includes(passage)) ? passage : "",
      },
    ];
  });
}

export async function judgeRequirements(
  key: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ result: unknown; usage: unknown }> {
  const profile = str(input.profile);
  const requirements = (Array.isArray(input.requirements) ? input.requirements : []) as Record<string, unknown>[];
  if (!profile || !requirements.length) throw new SyntaxError("profile and requirements are required");
  const asked = requirements.map((r) => ({ id: str(r.id), statement: str(r.statement), place: r.place === true }));
  const { verdicts, usage } = await judgeCall(
    key,
    JUDGE_SYSTEM,
    JSON.stringify({ requirements: asked, profile }),
    signal,
  );
  return {
    result: { results: keepVerdicts(verdicts, new Map(asked.map((r) => [r.id, [profile]]))) },
    usage,
  };
}

export async function languageCheck(
  key: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ result: unknown; usage: unknown }> {
  const requirement = str(input.requirement);
  const rows = (Array.isArray(input.rows) ? input.rows : []).slice(0, 6) as Record<string, unknown>[];
  if (!requirement || !rows.length) throw new SyntaxError("requirement and rows are required");
  const people = rows.map((row) => ({
    id: str(row.id),
    ...(str(row.name) ? { name: str(row.name) } : {}),
    profile: str(row.profile),
    ...(row.passages && typeof row.passages === "object" ? { passages: row.passages } : {}),
  }));
  const { verdicts, usage } = await judgeCall(
    key,
    LANGUAGE_SYSTEM,
    JSON.stringify({ requirement, people }),
    signal,
  );
  const sources = new Map(
    people.map((p) => [
      p.id,
      [p.profile, ...Object.values((p.passages ?? {}) as Record<string, unknown>).map(str)],
    ]),
  );
  return { result: { results: keepVerdicts(verdicts, sources) }, usage };
}

/** Runs one grading call with the timeout, retry and log the custom tool spec asks for. */
export async function runGrader(
  name: "judge_requirements" | "language_check",
  key: string | undefined,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  const started = Date.now();
  const log = (outcome: string, usage?: unknown) =>
    getLogger().info("managed_kruit.tool", { tool: name, ms: Date.now() - started, outcome, usage });
  if (!key) {
    log("no_key");
    return { text: "grading unavailable: the judge has no API key configured", isError: true };
  }
  try {
    const run = name === "judge_requirements" ? judgeRequirements : languageCheck;
    const { result, usage } = await withTimeoutAndRetry((s) => run(key, input, s), signal);
    log("ok", usage);
    return { text: JSON.stringify(result), isError: false };
  } catch (error) {
    if (signal.aborted) throw error;
    const reason =
      error instanceof ToolHttpError && (error.status === 401 || error.status === 403)
        ? "authentication failed"
        : error instanceof Error
          ? error.message
          : String(error);
    log(`error: ${reason}`);
    return { text: `grading unavailable: ${reason}`, isError: true };
  }
}
