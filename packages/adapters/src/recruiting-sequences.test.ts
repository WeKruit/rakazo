import { describe, expect, it, vi } from "vitest";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  IsolationError: class IsolationError extends Error {},
}));
vi.mock("@rakazo/domain/roles", async (original) => ({
  ...(await original<typeof import("@rakazo/domain/roles")>()),
  getRecruitingWorkspace: vi.fn(async () => ({
    role: { id: "role", title: "Engineer" },
    revision: { brief: null },
  })),
}));

vi.mock("./recruiting-reads.js", () => ({ getRecruitingRoleCampaign: vi.fn() }));

import { getRecruitingRoleCampaign } from "./recruiting-reads.js";
import { executeRecruitingSequence } from "./recruiting-sequences.js";

const actor = { userId: "user", spaceId: "space" } as never;
const target = { kind: "bot", botId: "bot", threadId: "thread" } as const;
function dependencies() {
  const assignment = {
    botId: "bot",
    allowAllTools: true,
    allowedTools: [],
    server: { id: "server", revision: 1 },
  };
  const execute = vi.fn(async function* () {
    yield {
      type: "result" as const,
      data: {
        structuredContent: {
          result: {
            roleId: "role",
            roleTitle: "Engineer",
            mailboxes: [],
            campaign: null,
          },
        },
      },
    };
  });
  return {
    prisma: {
      botMcpServer: { findFirst: vi.fn(async () => assignment) },
      recruitingSendingMailbox: {
        findMany: vi.fn(async () => [{ email: "team@example.test", displayName: "Maya Chen" }]),
      },
    } as never,
    connectors: { execute } as never,
    reauthorize: vi.fn(async () => target),
    stillAuthorized: vi.fn(async () => true),
    execute,
  };
}
it("rejects activation and arbitrary tool commands before connector dispatch", async () => {
  const deps = dependencies();
  await expect(
    executeRecruitingSequence(deps, actor, target, {
      operation: "activate",
      roleId: "role",
      serverId: "server",
    } as never),
  ).rejects.toThrow();
  expect(deps.execute).not.toHaveBeenCalled();
});
it("rejects results if authorization is revoked while the provider responds", async () => {
  const deps = dependencies();
  deps.stillAuthorized.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(
    executeRecruitingSequence(deps, actor, target, {
      operation: "read",
      roleId: "role",
      serverId: "server",
    }),
  ).rejects.toThrow();
  expect(deps.execute).toHaveBeenCalledOnce();
});

it("checks exact campaign membership before response changes and reports asynchronous updates honestly", async () => {
  const deps = dependencies();
  const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
  vi.mocked(getRecruitingRoleCampaign).mockResolvedValue({
    status: "ready",
    serverId: "server",
    leads: [],
    campaign: { id, name: "Saved", eaccount: null, status: 1, stopOnReply: true },
  });
  let member = false;
  const calls: string[] = [];
  deps.execute.mockImplementation(async function* (request: { tool: string }) {
    calls.push(request.tool);
    yield {
      type: "result" as const,
      data: {
        structuredContent: {
          result: request.tool.endsWith("list_leads")
            ? {
                items: [
                  {
                    email: "person@example.test",
                    campaign: member ? id : "another",
                    lt_interest_status: null,
                  },
                ],
              }
            : { accepted: true },
        },
      },
    };
  } as never);
  const input = {
    operation: "response",
    roleId: "role",
    serverId: "server",
    campaignId: id,
    email: "person@example.test",
    response: "interested",
  } as never;
  await expect(executeRecruitingSequence(deps, actor, target, input)).rejects.toThrow();
  expect(calls).toEqual(["native_instantly_list_leads"]);
  member = true;
  calls.length = 0;
  const output = await executeRecruitingSequence(deps, actor, target, input);
  expect(output).toMatchObject({
    response: { email: "person@example.test", state: "pending", interest: 1 },
  });
  expect(calls).toEqual([
    "native_instantly_list_leads",
    "native_instantly_update_lead_interest",
    "native_instantly_list_leads",
  ]);
});

it.each(["read", "pause"] as const)(
  "returns verified %s without awaiting the derived-cache write",
  async (operation) => {
    const { runInstantlyWrite } = await import("./instantly-native-writes.js");
    const deps = dependencies();
    const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
    let campaign: Record<string, unknown> = {
      id,
      name: "Original",
      status: 1,
      email_list: ["team@example.test"],
      sequences: [],
      campaign_schedule: {
        schedules: [
          {
            name: "Weekdays",
            timezone: "America/Chicago",
            timing: { from: "09:00", to: "17:00" },
            days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
          },
        ],
      },
    };
    const entries = new Map<string, Record<string, unknown>>([
      [
        "instantly-role-campaign:server:role",
        {
          spaceId: "space",
          status: "completed",
          kind: "instantly_role_campaign",
          result: { campaignId: id, campaignName: "Original" },
        },
      ],
    ]);
    let release!: (value: number) => void;
    const blocked = new Promise<number>((resolve) => {
      release = resolve;
    });
    // The Sequence page's own deferred observation write waits; a saved draft's readback is
    // written with the save.
    const drafts: unknown[] = [];
    const write = vi.fn(async (_query: { sql: string; values: unknown[] }) => blocked);
    const executeRaw = vi.fn(async (query: { sql: string; values: unknown[] }) => {
      if (query.sql.includes("WITH owned")) return write(query);
      drafts.push(JSON.parse(String(query.values[0])));
      return 1;
    });
    const roleCampaigns = {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => {
        const entry = entries.get(where.key) as
          | { spaceId: string; result: { campaignId: string; campaignName?: string } }
          | undefined;
        return entry
          ? {
              key: where.key,
              spaceId: entry.spaceId,
              userId: "user",
              roleId: "role",
              mcpServerId: "server",
              campaignId: entry.result.campaignId,
              campaignName: entry.result.campaignName ?? null,
              eaccount: null,
              state: {},
            }
          : null;
      }),
      findMany: vi.fn(async () => []),
    };
    const effects = {
      findUnique: vi.fn(
        async ({ where }: { where: { idempotencyKey: string } }) =>
          entries.get(where.idempotencyKey) ?? null,
      ),
      findMany: vi.fn(async () => [...entries.values()]),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        entries.set(String(data.idempotencyKey), data);
        return data;
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { idempotencyKey: string };
          data: Record<string, unknown>;
        }) => {
          Object.assign(entries.get(where.idempotencyKey)!, data);
          return { count: 1 };
        },
      ),
    };
    Object.assign(deps.prisma, {
      $executeRaw: executeRaw,
      externalEffect: effects,
      recruitingRoleCampaign: roleCampaigns,
      recruitingSendingMailbox: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => null),
      },
      recruitingRole: { findFirst: vi.fn(async () => ({ id: "role", title: "Engineer" })) },
      run: { findFirst: vi.fn(async () => ({ id: "existing-run" })) },
    });
    const sequence: string[] = [];
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const rest = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (path === "/accounts?limit=100") return { items: [{ email: "team@example.test" }] };
      if (path.startsWith("/accounts/")) return { email: "team@example.test" };
      if (method === "POST" && path.endsWith("/pause")) {
        campaign = { ...campaign, status: 2 };
        sequence.push("mutation-completed");
        vi.setSystemTime(new Date("2031-01-01T00:00:00.000Z"));
        return { success: true };
      }
      if (method === "PATCH") {
        campaign = { ...campaign, ...(body as object) };
        sequence.push("mutation-completed");
        vi.setSystemTime(new Date("2031-01-01T00:00:00.000Z"));
        return campaign;
      }
      sequence.push("verification-read");
      return campaign;
    });
    deps.execute.mockImplementation(async function* (
      request: { tool: string; args: object },
      context: import("@rakazo/adapter-kit").AdapterContext,
    ) {
      const result = await runInstantlyWrite(
        deps.prisma,
        rest,
        context,
        "server",
        request.tool,
        request.args,
      );
      yield { type: "result", data: { structuredContent: { result } } };
    } as never);
    const work: Array<() => Promise<void>> = [];
    try {
      const result = await executeRecruitingSequence(
        {
          ...deps,
          deferSequenceObservation: (job) => {
            work.push(job);
          },
        },
        actor,
        target,
        operation === "read"
          ? { operation, roleId: "role", serverId: "server" }
          : { operation, roleId: "role", serverId: "server", campaignId: id },
      );
      expect(result.campaign).toMatchObject({
        id,
        name: "Original",
        status: operation === "pause" ? 2 : 1,
      });
      expect(result.observedAt).toBe(
        operation === "read" ? "2030-01-01T00:00:00.000Z" : "2031-01-01T00:00:00.000Z",
      );
      if (operation !== "read")
        expect(sequence.lastIndexOf("verification-read")).toBeGreaterThan(
          sequence.indexOf("mutation-completed"),
        );
      expect(write).not.toHaveBeenCalled();
      {
        expect(work).toHaveLength(1);
        let finished = false;
        const pending = work[0]!().then(() => {
          finished = true;
        });
        for (let i = 0; i < 30; i++) await Promise.resolve();
        expect(write).toHaveBeenCalledOnce();
        expect(finished).toBe(false);
        release(1);
        await pending;
        expect(finished).toBe(true);
        deps.stillAuthorized.mockResolvedValue(false);
        await expect(work[0]!()).rejects.toThrow();
        expect(write).toHaveBeenCalledOnce();
      }
    } finally {
      release?.(1);
      vi.useRealTimers();
    }
  },
);

describe("send now from the page", () => {
  const campaignId = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
  const waiting = (email: string) => ({
    candidateKey: null,
    email,
    status: 1,
    interestStatus: null,
    contactedAt: null,
  });
  function sendNow(confirmed: string[][]) {
    const deps = dependencies();
    const effects = new Map<string, Record<string, unknown>>();
    Object.assign(deps.prisma, {
      run: { findFirst: vi.fn(async () => ({ id: "run" })) },
      // Completed activate_campaign receipts of this user's runs for this campaign.
      $queryRaw: vi.fn(async () =>
        confirmed.map((recipients) => ({ result: { campaignId, recipients } })),
      ),
      externalEffect: {
        findUnique: vi.fn(
          async ({ where }: { where: { idempotencyKey: string } }) =>
            effects.get(where.idempotencyKey) ?? null,
        ),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          effects.set(String(data.idempotencyKey), data);
          return data;
        }),
        update: vi.fn(
          async ({ where, data }: { where: { idempotencyKey: string }; data: object }) =>
            Object.assign(effects.get(where.idempotencyKey)!, data),
        ),
      },
    });
    vi.mocked(getRecruitingRoleCampaign).mockResolvedValue({
      status: "ready",
      serverId: "server",
      campaign: {
        id: campaignId,
        name: "Engineer",
        eaccount: null,
        status: 1,
        stopOnReply: true,
      },
      leads: [waiting("ada@x.test"), waiting("bo@x.test")],
    });
    const command = {
      operation: "send_now" as const,
      expectedRevision: "a".repeat(64),
      roleId: "role",
      serverId: "server",
      campaignId,
      clientNonce: "press-1",
      recipients: ["ada@x.test", "Bo@x.test"],
    };
    const tools = () =>
      (deps.execute.mock.calls as unknown as [{ tool: string }][]).map(([call]) => call.tool);
    return { deps, effects, command, tools };
  }

  it("renders each waiting person's source email and changes the revision for a body-only edit", async () => {
    const { deps } = sendNow([["ada@x.test", "bo@x.test"]]);
    let body = "Hi {{firstName}}, this is your first email.";
    const execute = vi.fn(async function* (call: { tool: string }) {
      const result =
        call.tool === "native_instantly_get_campaign"
          ? {
              status: 1,
              email_gap: 10,
              email_list: ["recruiter@x.test"],
              sequences: [
                { steps: [{ variants: [{ subject: "A role for {{firstName}}", body }] }] },
              ],
            }
          : {
              items: [
                { email: "ada@x.test", first_name: "Ada" },
                { email: "bo@x.test", first_name: "Bo" },
              ],
            };
      yield { type: "result", data: { structuredContent: { result } } };
    });
    deps.connectors = { execute } as never;
    const read = async () =>
      (
        await executeRecruitingSequence(deps, actor, target, {
          operation: "preview_send_now",
          roleId: "role",
          serverId: "server",
          campaignId,
        })
      ).sendNowPreview!;
    const shown = await read();
    expect(shown.emails).toEqual([
      {
        email: "ada@x.test",
        name: "Ada",
        subject: "A role for Ada",
        body: "Hi Ada, this is your first email.",
      },
      {
        email: "bo@x.test",
        name: "Bo",
        subject: "A role for Bo",
        body: "Hi Bo, this is your first email.",
      },
    ]);
    body = "Hi {{firstName}}, the wording changed.";
    expect((await read()).revision).not.toBe(shown.revision);
    body = "Hi [First name], this is an old draft.";
    await expect(read()).rejects.toThrow(/field/);
    expect(
      execute.mock.calls.every(([call]) =>
        ["native_instantly_get_campaign", "native_instantly_list_leads"].includes(call.tool),
      ),
    ).toBe(true);
  });

  // Plan R4 E13: Send now on the page wrote a chat message for the recruiter and brought a second
  // card; the page's own dialog press is the one confirmation, for a send already confirmed.
  it("sends a confirmed queue now once, however often the press arrives", async () => {
    const { deps, effects, command, tools } = sendNow([["ada@x.test"], ["bo@x.test"]]);
    await executeRecruitingSequence(deps, actor, target, command);
    await executeRecruitingSequence(deps, actor, target, command);
    expect(tools().filter((tool) => tool === "native_instantly_activate_campaign")).toHaveLength(1);
    const calls = deps.execute.mock.calls as unknown as [{ tool: string; args: unknown }][];
    expect(
      calls.find(([call]) => call.tool === "native_instantly_activate_campaign")?.[0],
    ).toMatchObject({
      args: { campaign_id: campaignId, send_now: true },
    });
    expect([...effects.values()]).toMatchObject([
      { kind: "instantly_send_now", status: "completed", runId: "run" },
    ]);
  });

  it("refuses people the recruiter never confirmed, or a different list than the page showed", async () => {
    const unconfirmed = sendNow([["ada@x.test"]]);
    await expect(
      executeRecruitingSequence(unconfirmed.deps, actor, target, unconfirmed.command),
    ).rejects.toThrow("bo@x.test");
    expect(unconfirmed.tools()).not.toContain("native_instantly_activate_campaign");
    const changed = sendNow([["ada@x.test", "bo@x.test"]]);
    await expect(
      executeRecruitingSequence(changed.deps, actor, target, {
        ...changed.command,
        recipients: ["ada@x.test"],
      }),
    ).rejects.toThrow();
    expect(changed.tools()).not.toContain("native_instantly_activate_campaign");
  });

  it("refuses another role's or another connection's campaign", async () => {
    const other = sendNow([["ada@x.test", "bo@x.test"]]);
    await expect(
      executeRecruitingSequence(other.deps, actor, target, {
        ...other.command,
        campaignId: "11111111-2222-4333-8444-555555555555",
      }),
    ).rejects.toThrow();
    expect(other.tools()).not.toContain("native_instantly_activate_campaign");
  });
});

describe("the page saves the role's one set of emails through the agent's writes", () => {
  const id = "7a0a8e6e-4c2a-4d5f-9d4e-2d1f3c4b5a69";
  const revision = "b".repeat(64);
  const draft = {
    name: "Engineer",
    eaccount: "team@example.test",
    steps: [{ subject: "Hi", body: "New copy", delay_days: 0 }],
    timezone: "America/Chicago",
    send_hours: "any_time" as const,
  };
  function withCampaign(status: number | null, steps: object[] = []) {
    const deps = dependencies();
    const calls: string[] = [];
    deps.execute.mockImplementation(async function* (request: { tool: string }) {
      calls.push(request.tool);
      yield {
        type: "result" as const,
        data: {
          structuredContent: {
            result: {
              roleId: "role",
              roleTitle: "Engineer",
              mailboxes: [],
              campaign:
                status === null
                  ? null
                  : {
                      id,
                      name: "Engineer",
                      status,
                      editable: true,
                      revision,
                      eaccount: "team@example.test",
                      steps,
                      timezone: "America/Chicago",
                      send_hours: "any_time",
                    },
            },
          },
        },
      };
    } as never);
    (deps.prisma as { run?: unknown }).run = { findFirst: vi.fn(async () => ({ id: "run" })) };
    return { deps, calls };
  }
  const save = (extra: object = {}) => ({
    operation: "save" as const,
    roleId: "role",
    serverId: "server",
    campaignId: id,
    expectedRevision: revision,
    draft,
    ...extra,
  });

  it("saves an unsent role's emails with ensure_role_campaign", async () => {
    const { deps, calls } = withCampaign(0);
    const shown = await executeRecruitingSequence(deps, actor, target, save());
    // User 12-18: the page shows the sender name, never the sending address.
    expect(shown.campaign?.eaccount).toBe("Maya Chen");
    expect(JSON.stringify(shown)).not.toContain("team@example.test");
    expect(calls).toEqual([
      "native_instantly_get_role_draft",
      "native_instantly_ensure_role_campaign",
      "native_instantly_get_role_draft",
    ]);
  });

  it("changes a sending role's emails only after the recruiter confirmed it on the page", async () => {
    const refused = withCampaign(1);
    await expect(executeRecruitingSequence(refused.deps, actor, target, save())).rejects.toThrow(
      "Confirm the change",
    );
    expect(refused.calls).toEqual(["native_instantly_get_role_draft"]);
    const confirmed = withCampaign(1);
    await executeRecruitingSequence(confirmed.deps, actor, target, save({ confirmChange: true }));
    expect(confirmed.calls).toContain("native_instantly_change_role_emails");
    expect(confirmed.calls).not.toContain("native_instantly_ensure_role_campaign");
  });

  it("reads and saves follow-ups the agent left without a subject (reply in the first thread)", async () => {
    // Stage ae3a7ef4: the page read of a role Kruit had saved threw a ZodError (follow-up subject "").
    const steps = [
      { subject: "Backend role", body: "Hi", delay_days: 0 },
      { subject: "", body: "Following up", delay_days: 3 },
    ];
    const { deps, calls } = withCampaign(0, steps);
    const read = await executeRecruitingSequence(deps, actor, target, {
      operation: "read",
      roleId: "role",
      serverId: "server",
    });
    expect(read.campaign?.steps[1]?.subject).toBe("");
    await executeRecruitingSequence(deps, actor, target, save({ draft: { ...draft, steps } }));
    expect(calls).toContain("native_instantly_ensure_role_campaign");
  });

  it("refuses a save made on emails that changed since the page read them", async () => {
    const { deps, calls } = withCampaign(0);
    await expect(
      executeRecruitingSequence(deps, actor, target, save({ expectedRevision: "c".repeat(64) })),
    ).rejects.toThrow("changed since you opened them");
    expect(calls).toEqual(["native_instantly_get_role_draft"]);
  });
});
