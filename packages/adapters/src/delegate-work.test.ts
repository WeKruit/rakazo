import { describe, expect, it, vi } from "vitest";
import { coordinationTools } from "./agent-session/tools/coordination/index.js";
import { createRunOperations } from "./agent-session/tools/operation.js";
import { builtinAgentTools } from "./builtin-tools.js";
import { giveJob } from "./child-jobs.js";
import type { DelegateWorkContext } from "./delegate-work.js";
import { delegateWork, delegateWorkToolFor } from "./delegate-work.js";

vi.mock("./child-jobs.js", async (actual) => ({
  ...(await actual<typeof import("./child-jobs.js")>()),
  giveJob: vi.fn(async () => ({ ok: true, jobId: "job-1", status: "running", alreadyGiven: true })),
}));
describe("delegateWork to an open role", () => {
  // Free play 11-28 (stop-after-approve): woken by the role's answer, Kruit gave the same message
  // again and its turn ended, so the answer was never passed on.
  it("says a message the role already received was given, without ending the turn", async () => {
    const showRoleCard = vi.fn(async () => undefined);
    const ctx = {
      groupId: "recruiting-global-1",
      redact: (text: string) => text,
      words: "发出了吗",
      deliveryKey: "recruiter-words:m1",
      bot: { id: "main", name: "Main" },
      run: { id: "r", spaceId: "s", threadId: "t-global", botId: "main", userId: "u" },
      showRoleCard,
      deps: {
        prisma: {
          message: { findMany: vi.fn(async () => []) },
          recruitingRole: {
            findFirst: vi.fn(async () => ({
              title: "Senior Data Engineer",
              sourceThread: { id: "t-role", groupId: "role-1" },
            })),
          },
        },
      },
    } as unknown as DelegateWorkContext;
    await expect(delegateWork(ctx, { role_id: "role-id" })).resolves.toMatchObject({
      ok: true,
      roleId: "role-id",
      groupId: "role-1",
      jobId: "job-1",
      alreadyGiven: true,
    });
    expect(showRoleCard).not.toHaveBeenCalled();
  });
});

describe("the native delegate tool's recruiter input", () => {
  const request = "Draft an introduction to Casey using the attached brief.";
  const role = "Seattle engineering";
  const steer = "Only draft a reply to Lee for the Austin role.";
  const messages = [
    { id: "later", seq: 5, blocks: [{ kind: "text", text: "An unrelated later message" }] },
    { id: "steer", seq: 4, blocks: [{ kind: "text", text: steer }] },
    { id: "choice", seq: 3, blocks: [{ kind: "text", text: role, cardAnswer: true }] },
    {
      id: "request",
      seq: 1,
      blocks: [
        { kind: "text", text: request },
        { kind: "file", artifactId: "brief-1", name: "brief.pdf" },
      ],
    },
  ].map((message) => ({
    ...message,
    createdAt: new Date(message.seq),
    updatedAt: new Date(message.seq),
    role: "user",
    botId: null,
    externalTranscriptFor: null,
  }));

  const run = {
    id: "run",
    threadId: "global",
    botId: "main",
    userId: "user",
    spaceId: "space",
    trigger: "user",
    sourceMessageId: "request",
  };
  async function handoff(steering: boolean, specialist = false) {
    const choice = {
      kind: "cardAnswer",
      trigger: "user",
      messageId: "choice",
      payload: { text: role },
    };
    const deps = {
      prisma: {
        message: {
          findMany: vi.fn(async ({ cursor, take }) => {
            const at = cursor ? messages.findIndex((message) => message.id === cursor.id) : 0;
            return at < 0 ? [] : messages.slice(at, at + take);
          }),
        },
        sessionInput: {
          findFirst: vi.fn(async ({ where }) =>
            where.messageId === "steer"
              ? { kind: "message", trigger: "user", messageId: "steer", payload: { text: steer } }
              : choice,
          ),
        },
        thread: { findUnique: vi.fn(async () => ({ activeRecruitingRoleId: "seattle" })) },
        bot: { findMany: vi.fn(async () => [{ id: "sourcer", name: "Sourcer" }]) },
        recruitingRole: {
          findFirst: vi.fn(async () => ({
            title: steering ? "Austin" : role,
            sourceThread: { id: "role-thread", groupId: "role-group" },
          })),
        },
      },
    };
    const [tool] = coordinationTools({
      deps,
      operation: async () => ({
        run,
        bot: { id: "main", name: "Main" },
        thread: { id: "global", groupId: specialist ? "role-seattle" : "recruiting-global-user" },
        secrets: { values: [] },
        recruiterMessage: { id: "choice-card", text: "option_2" },
        ...(steering ? { steeredMessage: { id: "steer", text: steer } } : {}),
      }),
    } as never);
    if (tool?.effect !== "internal") throw new Error("delegate tool missing");
    await tool.run(specialist ? { agent: "sourcer" } : { role_id: "selected-role" }, {
      scope: { sessionId: "session" },
      invocationId: "call",
    } as never);
    return vi.mocked(giveJob).mock.lastCall?.[2];
  }

  it("hands the selected role the original request and its file with the human choice", async () => {
    const given = await handoff(false);
    expect(given?.message).toContain(request);
    expect(given?.message).toContain(role);
    expect(given?.message).toContain("brief.pdf (artifact brief-1)");
    expect(given?.message).not.toContain("unrelated");
    expect(given?.message).not.toContain("option_2");
    expect(given?.recruiterWords).toBe([request, role].join("\n\n"));
    expect(given?.deliveryKey).toBe("recruiter-words:choice");
  });

  it("gives a specialist the consumed choice, original file and request despite a later arrival", async () => {
    const given = await handoff(false, true);
    expect(given?.message).toContain(request);
    expect(given?.message).toContain(role);
    expect(given?.message).toContain("brief.pdf (artifact brief-1)");
    expect(given?.message).not.toContain("unrelated");
    expect(given?.deliveryKey).toBe("recruiter-words:choice");
  });

  it("uses a steering message's words and identity together without carrying the earlier request", async () => {
    const given = await handoff(true);
    expect(given?.recruiterWords).toBe(steer);
    expect(given?.message).toContain(steer);
    expect(given?.message).not.toContain(request);
    expect(given?.deliveryKey).toBe("recruiter-words:steer");
  });
});

describe("consumed input in a live operation", () => {
  it("retains a file-only steer before the first tool and excludes foreign and non-human messages", async () => {
    const run = {
      id: "op",
      threadId: "role",
      userId: "user",
      spaceId: "space",
      botId: "main",
      sourceMessageId: "first",
      trigger: "user",
    };
    const message = {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async ({ where }) => {
        if (where.id === "first")
          return { id: "first", seq: 1, blocks: [{ kind: "text", text: "First prompt" }] };
        expect(where).toMatchObject({
          role: "user",
          botId: null,
          externalTranscriptFor: null,
          thread: { runs: { some: { id: run.id } } },
        });
        if (where.id === "job")
          return {
            id: "job",
            blocks: [{ kind: "bot_message_received", recruiterWords: "foreign" }],
          };
        if (where.id === "file")
          return { id: "file", blocks: [{ kind: "file", artifactId: "brief", name: "brief.pdf" }] };
        return null;
      }),
    };
    const thread = { id: "role", groupId: "role-group" };
    const rows = { findMany: vi.fn(async () => []) };
    const services = createRunOperations({
      prisma: {
        run: { findFirst: vi.fn(async () => run) },
        bot: {
          findFirstOrThrow: vi.fn(async () => ({
            id: "main",
            computer: { id: "computer", scope: "dedicated" },
          })),
        },
        thread: {
          findFirst: vi.fn(async () => thread),
          findFirstOrThrow: vi.fn(async () => thread),
        },
        connection: rows,
        agentSecret: rows,
        botSecret: rows,
        message,
      },
      secrets: [],
    } as never);
    try {
      await services.steered(run.id, "first");
      await services.steered(run.id, "file");
      await services.steered(run.id, "foreign");
      await services.steered(run.id, "job");
      const facts = await services.get({
        operationId: run.id,
        scope: { ...run, sessionId: "session" },
      } as never);
      expect(facts.steeredMessage).toEqual({ id: "file", text: "" });
    } finally {
      await services.end(run.id);
    }
  });
});

describe("a tool call woken by a child job", () => {
  const request = "Only draft for Lee. Files the recruiter attached: brief.pdf (artifact brief).";
  const run = {
    id: "wake-run",
    threadId: "role",
    spaceId: "space",
    userId: "user",
    botId: "lead",
    trigger: "bot_message",
  };
  async function wake(returned: boolean, authorized: boolean) {
    const parentInput = {
      kind: "message",
      trigger: "bot_message",
      messageId: "from-account",
      payload: { internal: true },
    };
    const resultInput = {
      kind: "message",
      trigger: "follow_up",
      messageId: "returned",
      payload: { internal: true, wakeKey: "child-job:finished" },
    };
    const prisma = {
      bot: { findMany: vi.fn(async () => [{ id: "sourcer", name: "Sourcer" }]) },
      thread: { findUnique: vi.fn(async () => ({ activeRecruitingRoleId: "role" })) },
      sessionInput: {
        findFirst: vi.fn(async ({ where }) => {
          expect(where).toMatchObject({ sessionId: "session", deliveredAt: { not: null } });
          return where.messageId || !returned ? parentInput : resultInput;
        }),
      },
      childJob: {
        findFirst: vi.fn(async ({ where }) => {
          expect(where).toMatchObject({ spaceId: "space", userId: "user" });
          if (!authorized) return null;
          if (where.id) {
            expect(where).toMatchObject({
              id: "finished",
              parentThreadId: "role",
              parentBotId: "lead",
            });
            return { childThreadId: "role", childBotId: "sourcer", messageIds: ["job-request"] };
          }
          expect(where).toMatchObject({
            childThreadId: "role",
            childBotId: "lead",
            messageIds: { has: "from-account" },
          });
          return { id: "account-job" };
        }),
      },
      message: {
        findFirst: vi.fn(async ({ where }) => {
          if (where.clientNonce) {
            expect(where).toMatchObject({ threadId: "role", id: { in: ["job-request"] } });
            return { clientNonce: "job-request:recruiter-words:from-account:sourcer" };
          }
          expect(where).toEqual({ threadId: "role", id: "from-account" });
          return {
            blocks: [
              {
                kind: "bot_message_received",
                intent: "request",
                recruiterWords: "Only draft for Lee.",
                text: request,
              },
            ],
          };
        }),
        findMany: vi.fn(async () => []),
      },
    };
    const [tool] = coordinationTools({
      deps: { prisma },
      operation: async () => ({
        run,
        bot: { id: "lead", name: "Lead" },
        thread: { id: "role", groupId: "role-group" },
        secrets: { values: [] },
        recruiterMessage: { id: "later", text: "Unconsumed change to a different person." },
      }),
    } as never);
    if (tool?.effect !== "internal") throw new Error("delegate tool missing");
    return tool.run({ agent: "sourcer" }, {
      scope: { sessionId: "session" },
      invocationId: "call",
    } as never);
  }
  it.each([false, true])(
    "retains the attributable child request and original delivery key (result wake %s)",
    async (returned) => {
      await wake(returned, true);
      expect(vi.mocked(giveJob).mock.lastCall?.[2]).toMatchObject({
        message: request,
        deliveryKey: "recruiter-words:from-account",
      });
    },
  );
  it.each([false, true])(
    "declines a handoff without a matching owned job (result wake %s)",
    async (returned) => {
      const calls = vi.mocked(giveJob).mock.calls.length;
      await expect(wake(returned, false)).rejects.toThrow("no recruiter request");
      expect(vi.mocked(giveJob).mock.calls).toHaveLength(calls);
    },
  );
});

describe("delegate_work as each conversation offers it", () => {
  const tool = builtinAgentTools.find((candidate) => candidate.name === "delegate_work");
  if (!tool) throw new Error("delegate_work is a builtin");
  const keys = (shaped: typeof tool) =>
    Object.keys((shaped.inputSchema as { properties: object }).properties).sort();

  it("offers roles in the account-wide conversation and no agent", () => {
    const shaped = delegateWorkToolFor(tool, { accountWide: true });
    expect(keys(shaped)).not.toContain("agent");
    expect(keys(shaped)).toEqual(expect.arrayContaining(["role_id", "new_role"]));
  });

  // Audit 11-29 row 6: the model named a closed role; a role is chosen from the open ones.
  it("offers the open roles by id, and no role_id when none is open", () => {
    const roles = [{ id: "role-a", title: "Senior Data Engineer" }];
    const shaped = delegateWorkToolFor(tool, { accountWide: true, roles });
    const schema = shaped.inputSchema as { properties: Record<string, { enum?: string[] }> };
    expect(schema.properties.role_id?.enum).toEqual(["role-a"]);
    expect(keys(delegateWorkToolFor(tool, { accountWide: true, roles: [] }))).not.toContain(
      "role_id",
    );
  });

  it("offers only the other teammates in a role's conversation", () => {
    const shaped = delegateWorkToolFor(tool, { accountWide: false, teammates: ["Sourcer"] });
    const schema = shaped.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
      required?: string[];
    };
    expect(keys(shaped)).not.toEqual(expect.arrayContaining(["role_id"]));
    expect(schema.properties.agent?.enum).toEqual(["Sourcer"]);
    expect(schema.required).toEqual(["agent"]);
  });
});
