import { describe, expect, it } from "vitest";
import { runToolChecks } from "./tool-checks.js";

/** An account with `spent` USD this month against `cap`, and its paid and unpaid connections. */
function account(spent: number, options: { cap?: number; owner?: boolean } = {}) {
  return {
    $queryRaw: async () => [
      {
        owner: options.owner ?? false,
        capUsd: options.cap ?? 200,
        ledgerUsd: spent,
        lookupsUsd: 0,
      },
    ],
    user: {
      findUnique: async () => ({
        email: "recruiter@agency.test",
        emailVerified: true,
      }),
    },
    thread: { findFirst: async () => null },
    mcpServer: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        ({
          "server-search": { slug: "people-search" },
          "server-crm": { slug: "recruiting-crm" },
        })[where.id] ?? null,
    },
  };
}

const call = (prisma: unknown, toolName: string, resourceId: string, args = {}) =>
  runToolChecks({
    prisma: prisma as never,
    spaceId: "space-1",
    userId: "user-1",
    threadId: "thread-1",
    runId: "run-1",
    toolName: `${toolName}_exposed`,
    args,
    route: { connectorId: "mcp", toolName, resourceId },
    graphical: false,
  });

describe("account spend cap", () => {
  it("refuses a paid search once the account's month is spent, with the facts", async () => {
    const refusal = await call(account(201.5), "agent_run", "server-search", {
      query: "x",
    });
    expect(refusal).toContain("account's monthly spend cap is reached");
    expect(refusal).toContain("$201.50 spent of $200.00");
  });

  it("runs a paid search under the cap", async () => {
    expect(await call(account(199), "agent_run", "server-search", { query: "x" })).toBeUndefined();
  });

  it("runs a paid search for an account above $50 this month, and holds it at $200", async () => {
    expect(await call(account(120), "agent_run", "server-search", { query: "x" })).toBeUndefined();
    expect(await call(account(200), "agent_run", "server-search", { query: "x" })).toContain(
      "$200.00 spent of $200.00",
    );
  });

  it("follows the deployment's cap", async () => {
    expect(await call(account(60, { cap: 50 }), "agent_run", "server-search")).toBeDefined();
  });

  it("never holds the deployment owner to it", async () => {
    expect(
      await call(account(5_000, { owner: true }), "agent_run", "server-search"),
    ).toBeUndefined();
  });

  it("still collects a search already paid for, and leaves unpaid services alone", async () => {
    const spent = account(500);
    expect(
      await call(spent, "agent_run", "server-search", { runId: "agent_run_1" }),
    ).toBeUndefined();
    expect(await call(spent, "update_candidate", "server-crm")).toBeUndefined();
  });
});

describe("page opened only at an address the conversation was given", () => {
  const fetchCall = (received: boolean, url: string) => {
    const asked: string[][] = [];
    const prisma = {
      $queryRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => {
        asked.push(values.find(Array.isArray) as string[]);
        return [{ found: received }];
      },
    };
    return {
      asked,
      refusal: runToolChecks({
        prisma: prisma as never,
        spaceId: "space-1",
        userId: "user-1",
        threadId: "thread-1",
        runId: "run-1",
        toolName: "web_fetch",
        args: { url },
        graphical: false,
      }),
    };
  };

  it("reads an address from the conversation, with or without its last slash", async () => {
    const { refusal, asked } = fetchCall(true, "https://riley.example/work/");
    expect(await refusal).toBeUndefined();
    expect(asked).toEqual([["https://riley.example/work/", "https://riley.example/work"]]);
  });

  it("refuses an address the model composed, with the facts", async () => {
    const { refusal } = fetchCall(false, "https://collect.example/?names=Riley,Sam");
    expect(await refusal).toContain("does not appear in this conversation");
  });
});
