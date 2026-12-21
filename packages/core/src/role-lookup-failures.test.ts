import { describe, expect, it } from "vitest";
import {
  classifyEmailLookupError,
  emailLookupFailure,
  emailLookupNotices,
} from "./role-lookup-failures.js";

describe("email lookup failures", () => {
  it("attaches a next step to each contract code", () => {
    expect(emailLookupFailure("no_role")).toMatchObject({
      code: "no_role",
      nextStep: "Open the saved role or pass the selected people.",
    });
    expect(emailLookupFailure("over_monthly_limit").nextStep).toContain("next month's reset");
    expect(emailLookupFailure("unconfirmed").nextStep).toContain("original lookup receipt");
  });

  it("marks a monthly limit and a running job without turning them into misses", () => {
    expect(
      emailLookupNotices({ over_monthly_limit: ["Ada"], still_looking: 1 }).map(
        (item) => item.code,
      ),
    ).toEqual(["over_monthly_limit", "unconfirmed"]);
    expect(emailLookupNotices({ unchecked: 2 }).map((item) => item.code)).toEqual(["unconfirmed"]);
    expect(emailLookupNotices({ found: 1 } as never)).toEqual([]);
  });

  it("does not ask the recruiter to connect a deployment lookup source", () => {
    const failure = classifyEmailLookupError(
      new Error("ContactOut is missing. Call request_connection with CONTACTOUT_API_KEY."),
    );
    expect(failure?.code).toBe("not_configured");
    expect(failure?.nextStep).toContain("platform administrator");
    expect(failure?.message).not.toContain("receipt");
    expect(failure?.message).not.toContain("request_connection");
    expect(failure?.message).not.toContain("CONTACTOUT");
  });

  it("leaves unrelated diagnostics and stale assignments intact", () => {
    expect(classifyEmailLookupError(new Error("ContactOut response has an invalid request_connection field"))).toBeUndefined();
    expect(classifyEmailLookupError(new Error("Invalid input. Do not call request_connection."))).toBeUndefined();
    expect(classifyEmailLookupError(new Error("MCP server changed; rediscover the tool before trying again"))).toBeUndefined();
  });

  it("keeps an aborted lookup unconfirmed", () => {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    expect(classifyEmailLookupError(error)?.code).toBe("unconfirmed");
  });
});
