import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { requestConnection } from "./request-connection.js";

const scope = { spaceId: "space-1", userId: "user-1", botId: "bot-1", threadId: "thread-1" };
const args = { serverId: "server-1", reason: "To read candidate replies." };
const GMAIL = "https://gmailmcp.googleapis.com/mcp/v1";
const CALENDAR = "https://calendarmcp.googleapis.com/mcp/v1";

function fixture({
  secretId = null as string | null,
  endpoint = GMAIL as string | null,
  assigned = true,
  name = "Gmail",
  pendingRun = undefined as string | undefined,
  /** A waiting run in another of the user's conversations, holding a card for this server. */
  elsewhere = false,
  rows = [] as Array<{ id: string; slug: string; name: string; endpoint: string | null }>,
} = {}) {
  const prisma: Record<string, any> = {
    mcpServer: {
      findFirst: vi.fn(async () => ({
        id: "server-1",
        name,
        slug: name.toLowerCase(),
        secretId,
        transport: "streamable_http",
        endpoint,
      })),
      findMany: vi.fn(async () => rows),
      create: vi.fn(async () => ({ id: "server-new" })),
    },
    botMcpServer: {
      findFirst: vi.fn(async () => (assigned ? { id: "assignment" } : null)),
      create: vi.fn(async () => ({ id: "assignment" })),
    },
    message: {
      findFirst: vi.fn(async () =>
        pendingRun
          ? { id: "ask-1", threadId: scope.threadId }
          : elsewhere
            ? { id: "ask-main", threadId: "thread-main" }
            : null,
      ),
    },
  };
  prisma.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  return { prisma, db: prisma as unknown as PrismaClient, pause: vi.fn(async () => {}) };
}

describe("request_connection", () => {
  it("returns connected without a card when credentialed and assigned to this bot", async () => {
    const f = fixture({ secretId: "secret-1" });
    expect(await requestConnection(f.db, scope, args, f.pause)).toMatchObject({
      status: "connected",
      message: expect.stringContaining("already connected"),
    });
    expect(f.pause).not.toHaveBeenCalled();
    expect(f.prisma.mcpServer.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "server-1", spaceId: "space-1", userId: "user-1", enabled: true },
      }),
    );
  });

  it("treats the product's own outreach mail as connected without a card", async () => {
    vi.stubEnv("INSTANTLY_API_KEY", "platform-mail-key");
    try {
      const f = fixture({ endpoint: "https://mcp.instantly.ai/mcp" });
      expect(await requestConnection(f.db, scope, args, f.pause)).toMatchObject({
        status: "connected",
      });
      expect(f.pause).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // P18: users connect only Gmail and Calendar; any other service gets no card, for any bot.
  it("shows a connect card only for Gmail and Google Calendar", async () => {
    for (const [name, endpoint] of [
      ["Instantly", "https://mcp.instantly.ai/mcp"],
      ["HubSpot", "https://mcp.hubspot.com"],
      ["Custom", null],
    ] as const) {
      const f = fixture({ name, endpoint });
      expect(await requestConnection(f.db, scope, args, f.pause)).toMatchObject({
        error: expect.stringContaining("Only Gmail and Google Calendar"),
      });
      expect(f.pause).not.toHaveBeenCalled();
    }
    const calendar = fixture({ name: "Google Calendar", endpoint: `${CALENDAR}/` });
    expect(await requestConnection(calendar.db, scope, args, calendar.pause)).toBeUndefined();
    expect(calendar.pause).toHaveBeenCalled();
  });

  it("pauses on one native connect card when not connected", async () => {
    const f = fixture();
    expect(await requestConnection(f.db, scope, args, f.pause)).toBeUndefined();
    expect(f.pause).toHaveBeenCalledWith({
      kind: "ask",
      text: "Connect Gmail",
      status: "pending",
      connection: { serverId: "server-1", name: "Gmail", reason: "To read candidate replies." },
    });
  });

  it("keeps a mail card's own reason and adds the address the recruiter typed", async () => {
    const f = fixture();
    const shown = async (reason: string, typed: string) => {
      await requestConnection(f.db, scope, { serverId: "server-1", reason }, f.pause, typed);
      return (f.pause.mock.calls.at(-1) as unknown as [{ connection: { reason: string } }])[0]
        .connection.reason;
    };
    const send = "邮箱在上面 Wei.Zhang.Test@example.com，直接发吧";
    expect(await shown("邮件还没发出，连上 Gmail 后按发送才会发。", send)).toBe(
      "邮件还没发出，连上 Gmail 后按发送才会发。 (wei.zhang.test@example.com)",
    );
    expect(await shown("Not sent yet: to wei.zhang.test@example.com once connected.", send)).toBe(
      "Not sent yet: to wei.zhang.test@example.com once connected.",
    );
    expect(await shown("用来读取候选人的回复。", "帮我看看有没有人回复")).toBe(
      "用来读取候选人的回复。",
    );
  });

  it("returns the pending ask instead of opening a second card for the same server", async () => {
    const f = fixture({ pendingRun: "run-0" });
    expect(await requestConnection(f.db, scope, args, f.pause)).toMatchObject({
      status: "pending",
      askId: "ask-1",
      message: expect.stringContaining("original"),
    });
    expect(f.pause).not.toHaveBeenCalled();
  });

  // Team-stuck 11-16: Kruit's calendar card, then the role team's own card for the same calendar.
  it("shows no second card when another conversation already holds one for the server", async () => {
    const f = fixture({ elsewhere: true });
    expect(await requestConnection(f.db, scope, args, f.pause)).toMatchObject({
      status: "pending",
      askId: "ask-main",
      message: expect.stringContaining("open in another conversation"),
    });
    expect(f.pause).not.toHaveBeenCalled();
  });

  it("persists exactly the addressed draft before OAuth and requires complete copy for sending", async () => {
    const f = fixture();
    const drafts = [
      {
        to: ["wei@example.test"],
        subject: "Platform lead",
        body: "Hi Wei,\nWould you like to talk?",
      },
    ];
    expect(
      await requestConnection(f.db, scope, { ...args, purpose: "send_email" }, f.pause),
    ).toHaveProperty("error");
    expect(f.pause).not.toHaveBeenCalled();
    await requestConnection(f.db, scope, { ...args, purpose: "send_email", drafts }, f.pause);
    expect(f.pause).toHaveBeenCalledWith(
      expect.objectContaining({ connection: expect.objectContaining({ drafts }) }),
    );
    const existing = fixture({ pendingRun: "finished-run" });
    await requestConnection(existing.db, scope, args, existing.pause);
    expect(existing.prisma.message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          thread: expect.objectContaining({ spaceId: scope.spaceId, userId: scope.userId }),
          runId: { not: null },
          NOT: {
            blocks: {
              array_contains: [
                {
                  kind: "ask",
                  connection: { serverId: "server-1" },
                  status: "answered",
                  answer: "connected",
                },
              ],
            },
          },
        }),
      }),
    );
  });

  it("refuses an unassigned server and a missing reason without a card", async () => {
    const unassigned = fixture({ secretId: "secret-1", assigned: false });
    expect(await requestConnection(unassigned.db, scope, args, unassigned.pause)).toHaveProperty(
      "error",
    );
    const noReason = fixture();
    expect(
      await requestConnection(noReason.db, scope, { serverId: "server-1" }, noReason.pause),
    ).toHaveProperty("error");
    expect(unassigned.pause).not.toHaveBeenCalled();
    expect(noReason.pause).not.toHaveBeenCalled();
  });

  it("resolves a catalog provider with no server row into a new row and a connect card", async () => {
    const f = fixture();
    f.prisma.mcpServer.findFirst.mockResolvedValue({
      id: "server-new",
      name: "Google Calendar",
      secretId: null,
      transport: "streamable_http",
      endpoint: CALENDAR,
    });
    const reason = "To book interviews.";
    expect(await requestConnection(f.db, scope, { provider: "gcal", reason }, f.pause)).toBe(
      undefined,
    );
    expect(f.prisma.mcpServer.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spaceId: "space-1",
        userId: "user-1",
        slug: "google-calendar",
        name: "Google Calendar",
        transport: "streamable_http",
        endpoint: CALENDAR,
        enabled: true,
      }),
      select: { id: true },
    });
    expect(f.prisma.botMcpServer.create).toHaveBeenCalledWith({
      data: { spaceId: "space-1", userId: "user-1", botId: "bot-1", serverId: "server-new" },
    });
    expect(f.pause).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: { serverId: "server-new", name: "Google Calendar", reason },
      }),
    );
  });

  it("resolves a provider to the user's existing connected server", async () => {
    const f = fixture({
      secretId: "secret-1",
      rows: [
        {
          id: "server-1",
          slug: "integration-1",
          name: "Instantly",
          endpoint: "https://mcp.instantly.ai/mcp/",
        },
      ],
    });
    expect(
      await requestConnection(
        f.db,
        scope,
        { provider: "instantly", reason: "Read replies." },
        f.pause,
      ),
    ).toMatchObject({ status: "connected", message: expect.stringContaining("already connected") });
    expect(f.prisma.mcpServer.create).not.toHaveBeenCalled();
    expect(f.pause).not.toHaveBeenCalled();
  });

  it("rejects an unknown provider with the catalog names", async () => {
    const f = fixture();
    const result = await requestConnection(
      f.db,
      scope,
      { provider: "HubSpot", reason: "Read accounts." },
      f.pause,
    );
    expect(result).toHaveProperty("error", expect.stringContaining("Google Calendar"));
    expect((result as { error: string }).error).toContain("Gmail");
    expect(f.prisma.mcpServer.create).not.toHaveBeenCalled();
    expect(f.pause).not.toHaveBeenCalled();
  });
});
