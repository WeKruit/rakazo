import { sanitizeConnectorError } from "@rakazo/adapters/modules/connector-safety";
import { RecruitingPlaybookValidationError } from "@rakazo/core";
import { IsolationError } from "@rakazo/db"
import { RecruitingConflictError, RecruitingSourceCheckError } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";

// The executor's `roleError` (applyToolNow), moved: the same facts, now a thrown Error as Pi's
// `AgentTool` contract asks ("throw on failure"); the log keeps which check refused the call.

const NOT_AN_OUTAGE =
  "This is not an outage; the JD, its file and the people already found are still saved.";

/** A refused write whose message also carries the role's current revision. */
export class RecruitingToolConflict extends Error {
  constructor(
    message: string,
    readonly currentRevision?: number,
  ) {
    super(
      currentRevision === undefined
        ? message
        : `${message} The role's current revision is ${currentRevision}.`,
    );
    this.name = "RecruitingToolConflict";
  }
}

export function logRefusal(
  tool: string,
  call: { operationId: string },
  operation: unknown,
  error: Error,
) {
  getLogger().warn("recruiting.tool.rejected", {
    runId: call.operationId,
    tool,
    operation,
    error: error.name,
    ...(error instanceof RecruitingPlaybookValidationError || error instanceof IsolationError
      ? { check: error.message }
      : {}),
    ...(error.name === "ZodError"
      ? {
          issues: (
            error as unknown as {
              issues: Array<{ code: string; path: PropertyKey[]; keys?: string[] }>;
            }
          ).issues
            .slice(0, 5)
            .map((issue) => ({ code: issue.code, path: issue.path, keys: issue.keys })),
        }
      : {}),
    at: error.stack?.split("\n").slice(1, 4).join(" | "),
  });
}

/** A recruiting call's failure as the model reads it; anything unexpected is rethrown as is. */
export function recruitingToolError(
  tool: string,
  call: { operationId: string },
  operation: unknown,
  error: unknown,
): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  logRefusal(tool, call, operation, error);
  if (error instanceof RecruitingSourceCheckError)
    return new Error(`${error.message} ${NOT_AN_OUTAGE}`);
  // A refusal keeps its own reason for every tool (no-blocks audit 12-20: recruiting_candidates
  // replaced each one with "These saved sources could not be read", and the bare one was said to
  // belong to another conversation whatever the cause). A bare one keeps its text here; the tool
  // server names the call's ids (namedNotFound). Account isolation stays (security).
  if (error instanceof IsolationError) return new Error(`${error.message} ${NOT_AN_OUTAGE}`); // allowed-gate: security
  if (error instanceof RecruitingConflictError)
    return new RecruitingToolConflict(error.message, error.currentRevision);
  if (error instanceof RecruitingPlaybookValidationError || error.name === "ZodError")
    return new Error(`${sanitizeConnectorError(error)} ${NOT_AN_OUTAGE}`);
  return error;
}
