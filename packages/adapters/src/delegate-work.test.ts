import { describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "./builtin-tools.js";
import type { DelegateWorkContext } from "./delegate-work.js";
import { delegateWork, delegateWorkToolFor } from "./delegate-work.js";

vi.mock("./child-jobs.js", async (actual) => ({
  ...(await actual<typeof import("./child-jobs.js")>()),
  giveJob: vi.fn(async () => ({ ok: true, jobId: "job-1", status: "running", alreadyGiven: true })),
}));
vi.mock("./role-start.js", async (actual) => ({
  ...(await actual<typeof import("./role-start.js")>()),
  latestRecruiterFiles: vi.fn(async () => []),
  earlierRecruiterWords: vi.fn(async () => []),
}));

describe("delegateWork to an open role", () => {
  // Free play 11-28 (stop-after-approve): woken by the role's answer, Kruit gave the same message
  // again and its turn ended, so the answer was never passed on.
  it("says a message the role already received was given, without ending the turn", async () => {
    const showRoleCard = vi.fn(async () => undefined);
    const ctx = {
      groupId: "recruiting-global-1",
      visible: (text: string) => text,
      redact: (text: string) => text,
      words: "发出了吗",
      deliveryKey: "recruiter-words:m1",
      bot: { id: "main", name: "Main" },
      run: { id: "r", spaceId: "s", threadId: "t-global", botId: "main", userId: "u" },
      showRoleCard,
      deps: {
        prisma: {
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
