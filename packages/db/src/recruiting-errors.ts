import { IsolationError } from "./scope.js";

export class RecruitingConflictError extends Error {
  constructor(
    message = "Recruiting revision changed",
    /** The record's current revision, when the conflict is a stale expected revision. */
    readonly currentRevision?: number,
  ) {
    super(message);
    this.name = "RecruitingConflictError";
  }
}

/** A round rule the agent can fix by asking the search again; the message is safe to show the agent. */
export class RecruitingCalibrationRoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecruitingCalibrationRoundError";
  }
}

/**
 * A source reference that is the actor's own but does not check out. Still an IsolationError
 * for every caller; its message says what to change so the save can be repeated at once.
 */
export class RecruitingSourceCheckError extends IsolationError {
  constructor(sourceRefId: string, problem: string) {
    super(
      `Source ${JSON.stringify(sourceRefId)}: ${problem} This is a fixable check, not an outage.`,
    );
    this.name = "RecruitingSourceCheckError";
  }
}

/** A call that named a role revision other than the current one: both revisions, as facts. */
export function staleRoleRevision(current: number, expected: number) {
  return new RecruitingConflictError(
    `The role is at revision ${current}; this call named revision ${expected}.`,
    current,
  );
}
