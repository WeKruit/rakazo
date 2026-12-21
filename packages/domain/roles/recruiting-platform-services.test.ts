import { discoveryWarmJob } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { namesSupplier } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { ensurePlatformServices, ensureRecruitingGrants } from "./recruiting-bootstrap.js";

const actor: Actor = {
  userId: "person-a",
  spaceId: "personal-a",
  email: "a@example.test",
  isDeploymentOwner: false,
};
const SEARCH = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa";
const ENRICH = "https://mcp.fullenrich.com/mcp";

type Server = { transport?: string; id: string; endpoint: string; secretId: string | null; enabled: boolean };

function fixture(
  options: {
    servers?: Record<string, Server>;
    missing?: Record<string, string[]>;
    /** False for an account without the recruiting defaults. */
    installed?: boolean;
    lead?: boolean;
    linked?: number;
    grants?: { id: string; botId: string; allowAllTools: boolean; allowedTools: string[] }[];
    /** The crew's retired Reviewer bots that are not archived yet. */
    reviewers?: { id: string; archivedAt?: Date }[];
    /** Connected Google Calendars and the Scheduling bots of the crew. */
    calendars?: { id: string }[];
    scheduling?: { id: string }[];
    /** Connected Gmail, the Outreach bots of the crew and their existing Gmail grants. */
    gmail?: { id: string }[];
    outreach?: { id: string }[];
    gmailGrants?: {
      botId: string;
      serverId: string;
      allowAllTools: boolean;
      allowedTools: string[];
    }[];
  } = {},
) {
  const servers = { ...options.servers };
  const missing = { ...options.missing };
  let current = "";
  const tx = {
    $queryRaw: vi.fn(async () => []),
    capabilityInstall: { count: vi.fn(async () => (options.installed === false ? 0 : 1)) },
    spaceMember: {
      findUnique: vi.fn(async () => ({ organizationId: "org", space: { deletingAt: null } })),
    },
    mcpServer: {
      findFirst: vi.fn(async ({ where }: { where: { slug: string } }) => {
        current = where.slug;
        return servers[current] ? { transport: "streamable_http", ...servers[current] } : null;
      }),
      findMany: vi.fn(async ({ where }: { where: { endpoint?: string } }) =>
        where.endpoint?.includes("gmailmcp") ? (options.gmail ?? []) : (options.calendars ?? []),
      ),
      create: vi.fn(async ({ data }: { data: { slug: string; endpoint: string } }) => {
        servers[data.slug] = {
          id: data.slug,
          endpoint: data.endpoint,
          secretId: null,
          enabled: true,
        };
        return servers[data.slug];
      }),
    },
    bot: {
      count: vi.fn(async () => 0),
      findFirst: vi.fn(async () => (options.lead === false ? null : { id: "main-bot" })),
      findMany: vi.fn(async ({ where }: { where: unknown }) =>
        JSON.stringify(where).includes(":reviewer")
          ? (options.reviewers ?? [])
          : JSON.stringify(where).includes(":scheduling")
            ? [
                ...(options.scheduling ?? []),
                ...(JSON.stringify(where).includes(":outreach") ? (options.outreach ?? []) : []),
              ]
            : options.outreach && JSON.stringify(where).includes(":outreach")
              ? options.outreach
              : (missing[current] ?? []).map((id) => ({
                  id,
                  name: id.startsWith("outreach") ? "Outreach" : id,
                  spawnKey: null,
                })),
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    routine: { updateMany: vi.fn(async () => ({ count: 0 })) },
    chatGroupMember: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    botMcpServer: {
      count: vi.fn(async () => options.linked ?? 0),
      findMany: vi.fn(async ({ where }: { where: unknown }) =>
        options.gmailGrants && JSON.stringify(where).includes("serverId")
          ? options.gmailGrants.filter((grant) =>
              JSON.stringify(where).includes(`"${grant.botId}"`),
            )
          : (options.grants ?? []),
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
      createMany: vi.fn(async () => ({ count: 1 })),
      createManyAndReturn: vi.fn(async ({ data }: { data: { botId: string }[] }) => {
        missing[current] = [];
        return data;
      }),
    },
  };
  const prisma = {
    ...tx,
    $transaction: vi.fn(async (work: ((client: typeof tx) => Promise<unknown>) | unknown[]) =>
      typeof work === "function" ? work(tx) : Promise.all(work),
    ),
  } as unknown as PrismaClient;
  return { prisma, tx };
}

describe("ensurePlatformServices", () => {
  it("repairs only incomplete grants before role discovery, skipping ready or disabled services", async () => {
    const f = fixture({
      missing: { fullenrich: ["main-bot"] },
      grants: [{ id: "old", botId: "main-bot", allowAllTools: false, allowedTools: ["web_search_advanced_exa"] }],
    });
    const grant = (slug: string, endpoint: string, enabled = true) => ({
      server: { slug, endpoint, enabled }, allowAllTools: false, allowedTools: ["web_search_advanced_exa"],
    });
    const search = grant("people-search", SEARCH);
    const bot = {
      name: "Main", spawnKey: "recruiting:person-a:main",
      mcpServers: [search, grant("instantly", "https://mcp.instantly.ai/mcp", false)],
    };
    await ensureRecruitingGrants(f.prisma, actor, undefined, bot);
    expect(f.tx.mcpServer.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ slug: "fullenrich" }),
    });
    expect(f.tx.botMcpServer.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "old" }),
      data: { allowedTools: ["web_search_advanced_exa", "agent_run"] },
    });
    search.allowedTools.push("agent_run");
    bot.mcpServers.push(grant("fullenrich", ENRICH));
    const ready = fixture();
    await ensureRecruitingGrants(ready.prisma, actor, undefined, bot);
    expect(ready.tx.capabilityInstall.count).not.toHaveBeenCalled();
    expect(ready.tx.botMcpServer.findMany).not.toHaveBeenCalled();
  });

  it("leaves restricted grants and personal search aliases alone before the first role turn", async () => {
    const f = fixture();
    const grant = (slug: string, endpoint: string, allowedTools: string[]) => ({
      server: { slug, endpoint, enabled: true }, allowAllTools: false, allowedTools,
    });
    await ensureRecruitingGrants(f.prisma, actor, undefined, {
      name: "Main", spawnKey: "recruiting:person-a:main",
      mcpServers: [
        grant("people-search", SEARCH, ["web_search_exa"]),
        grant("personal", SEARCH, ["web_search_advanced_exa"]),
        grant("fullenrich", ENRICH, []),
        grant("instantly", "https://mcp.instantly.ai/mcp", ["list_emails"]),
      ],
    });
    expect(f.tx.capabilityInstall.count).not.toHaveBeenCalled();
    expect(f.tx.botMcpServer.findMany).not.toHaveBeenCalled();
  });

  it("archives the crew's retired Reviewer and leaves an account without one alone", async () => {
    const f = fixture({ reviewers: [{ id: "reviewer-bot" }] });
    await ensurePlatformServices(f.prisma, actor);
    expect(f.tx.bot.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["reviewer-bot"] }, archivedAt: null },
      data: { archivedAt: expect.any(Date), pinned: false },
    });
    expect(f.tx.routine.updateMany).toHaveBeenCalledWith({
      where: { botId: { in: ["reviewer-bot"] } },
      data: { active: false, nextRunAt: null },
    });
    const none = fixture();
    await ensurePlatformServices(none.prisma, actor);
    expect(none.tx.bot.updateMany).not.toHaveBeenCalled();
  });

  // Staging 37245ee8: the Reviewer was archived but stayed a member of the Kruit conversation,
  // a new role copies that conversation's members, and opening it failed as "not found".
  it("takes the retired Reviewer out of every conversation, also one archived by an earlier pass", async () => {
    const f = fixture({ reviewers: [{ id: "reviewer-bot" }] });
    await ensurePlatformServices(f.prisma, actor);
    expect(f.tx.chatGroupMember.deleteMany).toHaveBeenCalledWith({
      where: { botId: { in: ["reviewer-bot"] } },
    });
    const earlier = fixture({ reviewers: [{ id: "reviewer-bot", archivedAt: new Date() }] });
    await ensurePlatformServices(earlier.prisma, actor);
    expect(earlier.tx.chatGroupMember.deleteMany).toHaveBeenCalledWith({
      where: { botId: { in: ["reviewer-bot"] } },
    });
    expect(earlier.tx.bot.updateMany).not.toHaveBeenCalled();
  });

  it("creates the services and links the crew members that predate them", async () => {
    const f = fixture({
      missing: {
        "people-search": ["main-bot", "sourcer-bot"],
        fullenrich: ["main-bot", "outreach-bot"],
      },
    });
    const enqueue = vi.fn(async () => {});
    await ensurePlatformServices(f.prisma, actor, { enqueue });
    expect(enqueue.mock.calls).toEqual(
      ["main-bot", "sourcer-bot", "outreach-bot"].map((id) => [discoveryWarmJob(id)]),
    );
    enqueue.mockClear();
    expect(f.tx.mcpServer.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ slug: "people-search", endpoint: SEARCH }),
    });
    expect(f.tx.botMcpServer.createManyAndReturn).toHaveBeenCalledWith({
      select: { botId: true },
      data: ["main-bot", "sourcer-bot"].map((botId) =>
        expect.objectContaining({
          botId,
          serverId: "people-search",
          allowAllTools: false,
          allowedTools: ["web_search_advanced_exa", "agent_run"],
        }),
      ),
      skipDuplicates: true,
    });
    expect(f.tx.botMcpServer.createManyAndReturn).toHaveBeenCalledWith({
      select: { botId: true },
      data: [
        expect.objectContaining({ botId: "main-bot" }),
        expect.objectContaining({
          botId: "outreach-bot",
          serverId: "fullenrich",
          allowedTools: ["get_credits", "enrich_bulk", "get_enrichment_results"],
        }),
      ],
      skipDuplicates: true,
    });
    f.tx.botMcpServer.createManyAndReturn.mockClear();
    await ensurePlatformServices(f.prisma, actor, { enqueue });
    expect(enqueue).not.toHaveBeenCalled();
    expect(f.tx.botMcpServer.createManyAndReturn).not.toHaveBeenCalled();
  });

  // The model reads a connection's name and description (team roster, tool results), so a
  // platform service is named by what it does (plan step 14e).
  it("names each platform service by what it does, never by its supplier", async () => {
    const f = fixture({
      missing: {
        "people-search": ["main-bot"],
        fullenrich: ["outreach-bot"],
        instantly: ["main-bot"],
      },
      scheduling: [{ id: "scheduling-bot" }],
    });
    await ensurePlatformServices(f.prisma, actor);
    const created = f.tx.mcpServer.create.mock.calls.map(
      ([{ data }]) => data as unknown as { slug: string; name: string; description: string },
    );
    expect(created.map((data) => data.slug)).toEqual(
      expect.arrayContaining(["people-search", "fullenrich", "instantly"]),
    );
    expect(created.filter((data) => namesSupplier(`${data.name}\n${data.description}`))).toEqual(
      [],
    );
  });

  it("gives outreach the plain web search only, which never fills Results", async () => {
    const f = fixture({ missing: { "people-search": ["outreach-bot"] } });
    await ensurePlatformServices(f.prisma, actor);
    expect(f.tx.botMcpServer.createManyAndReturn).toHaveBeenCalledWith({
      select: { botId: true },
      data: [expect.objectContaining({ botId: "outreach-bot", allowedTools: ["web_search_exa"] })],
      skipDuplicates: true,
    });
  });

  it("links outreach to the enrichment connection the crew already uses, even with its own key", async () => {
    const f = fixture({
      servers: { fullenrich: { id: "own", endpoint: ENRICH, secretId: "secret", enabled: true } },
      missing: { fullenrich: ["outreach-bot"] },
      linked: 1,
    });
    await ensurePlatformServices(f.prisma, actor);
    expect(f.tx.mcpServer.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ slug: "fullenrich" }),
    });
    expect(f.tx.botMcpServer.createManyAndReturn).toHaveBeenCalledWith({
      select: { botId: true },
      data: [expect.objectContaining({ botId: "outreach-bot", serverId: "own" })],
      skipDuplicates: true,
    });
  });

  it("rechecks revocation under the setup lock before linking Outreach", async () => {
    const f = fixture({
      servers: { fullenrich: { id: "own", endpoint: ENRICH, secretId: "saved-id", enabled: true } },
      missing: { fullenrich: ["outreach-bot"] },
    });
    // The last assignment disappears between the preflight read and the locked read.
    f.tx.botMcpServer.count.mockResolvedValueOnce(1);
    const enqueue = vi.fn(async () => {});
    await ensurePlatformServices(f.prisma, actor, { enqueue });
    expect(f.tx.botMcpServer.count).toHaveBeenCalledTimes(2);
    expect(f.tx.botMcpServer.createManyAndReturn).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("leaves unused customized or disabled connections and non-recruiting spaces alone", async () => {
    const enqueue = vi.fn(async () => {});
    for (const server of [
      { id: "own", endpoint: "https://search.example.test/mcp", secretId: null, enabled: true },
      { id: "own", endpoint: SEARCH, secretId: "secret", enabled: true },
      { id: "own", endpoint: SEARCH, secretId: null, enabled: false },
      { id: "own", endpoint: SEARCH, secretId: null, enabled: true, transport: "sse" },
    ]) {
      const f = fixture({
        servers: { "people-search": server },
        missing: { "people-search": ["main-bot"] },
      });
      await ensurePlatformServices(f.prisma, actor, { enqueue });
      expect(f.tx.botMcpServer.createManyAndReturn).not.toHaveBeenCalled();
    }
    for (const none of [
      fixture({ lead: false, missing: { fullenrich: ["outreach-bot"] } }),
      fixture({ installed: false, missing: { fullenrich: ["outreach-bot"] } }),
    ]) {
      await ensurePlatformServices(none.prisma, actor, { enqueue });
      expect(none.tx.mcpServer.create).not.toHaveBeenCalled();
      expect(none.tx.botMcpServer.createManyAndReturn).not.toHaveBeenCalled();
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("gives the people search's agent run to crews that already search", async () => {
    const f = fixture({
      grants: [
        {
          id: "searches",
          botId: "sourcer-bot",
          allowAllTools: false,
          allowedTools: ["web_search_exa", "web_search_advanced_exa"],
        },
        { id: "web", botId: "outreach-bot", allowAllTools: false, allowedTools: ["web_search_exa"] },
      ],
    });
    const enqueue = vi.fn(async () => {});
    await ensurePlatformServices(f.prisma, actor, { enqueue });
    expect(enqueue.mock.calls).toEqual([[discoveryWarmJob("sourcer-bot")]]);
    expect(f.tx.botMcpServer.findMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        server: expect.objectContaining({ slug: "people-search", endpoint: SEARCH, transport: "streamable_http", enabled: true }),
      }),
    });
    expect(f.tx.botMcpServer.updateMany).toHaveBeenCalledTimes(1);
    expect(f.tx.botMcpServer.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "searches" }),
      data: { allowedTools: ["web_search_exa", "web_search_advanced_exa", "agent_run"] },
    });
  });

  it("gives Scheduling the Google Calendar it was never granted, connected or not yet", async () => {
    // Simulated 11-16, team-stuck-tell-me: the calendar was added but not connected, so only
    // Main had it; Scheduling found no calendar, handed the booking back twice, and the connect
    // card came two minutes late. Scheduling asks for the connection on its own calendar.
    const f = fixture({ calendars: [{ id: "calendar" }], scheduling: [{ id: "scheduling-bot" }] });
    await ensurePlatformServices(f.prisma, actor);
    expect(f.tx.mcpServer.findMany).toHaveBeenCalledWith({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        endpoint: "https://calendarmcp.googleapis.com/mcp/v1",
        enabled: true,
      },
      select: { id: true },
    });
    expect(f.tx.botMcpServer.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          botId: "scheduling-bot",
          serverId: "calendar",
          allowAllTools: false,
          allowedTools: expect.arrayContaining(["suggest_time", "create_event"]),
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("lets Main book on the calendar itself, adding the booking tools to its read grant", async () => {
    // Simulated 11-16, calendar-not-connected: Main could only read the calendar, so it handed the
    // booking to Scheduling, which told the recruiter the calendar was Main's to connect.
    const reads = ["list_calendars", "list_events", "get_event", "search_events", "suggest_time"];
    const f = fixture({
      calendars: [{ id: "calendar" }],
      scheduling: [{ id: "main-bot" }],
      gmailGrants: [
        { botId: "main-bot", serverId: "calendar", allowAllTools: false, allowedTools: reads },
      ],
    });
    await ensurePlatformServices(f.prisma, actor);
    expect(f.tx.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([{ spawnKey: `recruiting:${actor.userId}:main` }]),
        }),
      }),
    );
    expect(f.tx.botMcpServer.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ botId: "main-bot", serverId: "calendar" }),
      data: {
        allowedTools: [
          ...reads,
          "create_event",
          "update_event",
          "delete_event",
          "respond_to_event",
        ],
      },
    });
  });

  it("adds no calendar grant when no Google Calendar was added", async () => {
    const f = fixture({ scheduling: [{ id: "scheduling-bot" }] });
    await ensurePlatformServices(f.prisma, actor);
    expect(f.tx.botMcpServer.createMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ botId: "scheduling-bot", serverId: "calendar" })],
      }),
    );
  });

  it("lets Outreach and Scheduling send from a connected Gmail, adding only the send tools", async () => {
    const drafts = [
      "get_message",
      "get_thread",
      "search_threads",
      "list_drafts",
      "get_draft",
      "create_draft",
    ];
    const f = fixture({
      gmail: [{ id: "gmail" }],
      outreach: [{ id: "outreach-bot" }],
      scheduling: [{ id: "scheduling-bot" }],
      gmailGrants: [
        { botId: "outreach-bot", serverId: "gmail", allowAllTools: false, allowedTools: drafts },
        { botId: "scheduling-bot", serverId: "gmail", allowAllTools: false, allowedTools: drafts },
      ],
    });
    await ensurePlatformServices(f.prisma, actor);
    for (const botId of ["outreach-bot", "scheduling-bot"])
      expect(f.tx.botMcpServer.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ botId, serverId: "gmail" }),
        data: { allowedTools: [...drafts, "send_message", "reply", "forward"] },
      });
  });

  it("connects every crew to the product's outreach mail, with no key from the user", async () => {
    // The crew lookup for this service includes Scheduling, so the fixture answers with it.
    const f = fixture({ scheduling: [{ id: "scheduling-bot" }] });
    const enqueue = vi.fn(async () => {});
    await ensurePlatformServices(f.prisma, actor, { enqueue });
    expect(enqueue.mock.calls).toEqual([[discoveryWarmJob("scheduling-bot")]]);
    expect(f.tx.mcpServer.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        slug: "instantly",
        endpoint: "https://mcp.instantly.ai/mcp",
      }),
    });
    expect(
      f.tx.mcpServer.create.mock.calls.find(([c]) => c.data.slug === "instantly")?.[0].data,
    ).not.toHaveProperty("secretId");
    expect(f.tx.botMcpServer.createManyAndReturn).toHaveBeenCalledWith({
      select: { botId: true },
      data: ["scheduling-bot"].map((botId) =>
        expect.objectContaining({
          botId,
          serverId: "instantly",
          allowAllTools: false,
          allowedTools: ["get_email", "list_emails", "reply_to_email"],
        }),
      ),
      skipDuplicates: true,
    });
  });
});
