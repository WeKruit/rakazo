import type { AdapterContext } from "@rakazo/adapter-kit";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { recruitingGlobalGroupId } from "@rakazo/domain/roles";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleRunTools } from "@rakazo/agent/runtime/session-tools";
import { rememberResolvedContactEmails } from "./recruiting-tools.js";
import {
  threadHistoryAnchor as anchor,
  createInstantlyMailboxFixture,
  logicalHref,
  type threadHistoryRoute as route,
} from "./testing/mcp-connector-fixture.js";

afterEach(() => vi.unstubAllGlobals());

describe("account conversation mailbox permissions", () => {
  it.each([
    "new mailbox",
    "two campaigns",
    "contact lookup",
    "foreign mailbox",
    "no confirmed mailbox",
    "foreign row",
    "foreign campaign",
    "foreign campaign requested with personal key",
    "role conversation",
    "revoked mailbox",
  ])(
    "offers Kruit no mailbox reads and keeps the account mailbox read scoped: %s",
    async (scenario) => {
      const f = createInstantlyMailboxFixture();
      vi.stubEnv(
        "INSTANTLY_API_KEY",
        scenario === "foreign campaign requested with personal key" ? "" : f.state.key,
      );
      const ctx = { ...f.context, runId: "global-run", accountWideConversation: true };
      const whereOwner = { userId: ctx.userId, spaceId: ctx.spaceId, mcpServerId: f.server.id };
      const campaigns =
        scenario === "new mailbox" ? [] : [anchor.campaign_id, anchor.organization_id];
      let owned = scenario !== "no confirmed mailbox";
      const mailbox = vi.fn(async ({ where }) => {
        expect(where).toEqual(whereOwner);
        return owned ? [{ email: anchor.eaccount }] : [];
      });
      const run = vi.fn(async ({ where }) => {
        expect(where).toMatchObject({
          id: ctx.runId,
          userId: ctx.userId,
          spaceId: ctx.spaceId,
          botId: ctx.botId,
          thread: {
            groupId: recruitingGlobalGroupId(ctx),
            activeRecruitingRoleId: null,
          },
        });
        return scenario === "role conversation" ? null : { id: ctx.runId };
      });
      Object.assign(f.prisma, {
        run: { findFirst: run },
        recruitingSendingMailbox: { findMany: mailbox },
        recruitingRoleCampaign: {
          findMany: vi.fn(async ({ where }) => {
            expect(where).toEqual(whereOwner);
            return campaigns.map((campaignId) => ({ campaignId }));
          }),
        },
        $queryRaw: vi.fn(async () => []),
      });
      // Start with the actual scoped connector discovery and the account chat's tool assembly.
      const groupId = recruitingGlobalGroupId(ctx);
      const discovered = await f.connector.discoverTools(ctx as AdapterContext);
      const sample = discovered.find(
        (entry) => entry.route?.toolName === "native_instantly_list_mailbox_emails",
      )!;
      const gmail = {
        ...sample,
        name: "personal_gmail_send_message",
        readOnly: false,
        route: { ...sample.route!, resourceId: "personal-gmail", toolName: "send_message" },
      };
      const assembled = await assembleRunTools({
        prisma: {
          ...f.prisma,
          deploymentSettings: { findUnique: async () => null },
          mcpServer: {
            findMany: async ({ where }: { where: object }) => {
              expect(where).toMatchObject({ spaceId: ctx.spaceId, userId: ctx.userId });
              return [
                { ...f.server, name: "Mail" },
                {
                  id: "personal-gmail",
                  slug: "gmail",
                  name: "Gmail",
                  endpoint: GMAIL_MCP_ENDPOINT,
                },
                {
                  ...f.server,
                  name: "CRM",
                  id: "other",
                  endpoint: "https://mcp.example.test/mcp",
                  slug: "recruiting-crm",
                },
              ];
            },
          },
          actionApprovalRule: { findMany: async () => [] },
        } as never,
        run: { ...ctx, trigger: "user" },
        bot: { spawnKey: "recruiting:u1:main", disabledBuiltinTools: [] },
        thread: { groupId, activeRecruitingRoleId: null },
        discovered: [
          ...discovered,
          gmail,
          ...["get_thread", "get_message", "search_threads"].map((name) => ({
            ...gmail,
            name: `personal_gmail_${name}`,
            readOnly: undefined,
            route: { ...gmail.route, toolName: name },
          })),
          {
            ...gmail,
            name: "forged_get_thread",
            route: { ...gmail.route, resourceId: "other", toolName: "get_thread" },
          },
          {
            ...gmail,
            name: "forged_search_threads",
            route: { ...gmail.route, resourceId: "other", toolName: "search_threads" },
          },
          { ...gmail, name: "forged_send", route: { ...gmail.route, resourceId: "other" } },
          {
            ...gmail,
            name: "other_gmail_write",
            route: { ...gmail.route, toolName: "delete_message" },
          },
          { ...sample, name: "forged_mailbox", route: { ...sample.route!, resourceId: "other" } },
        ],
        email: false,
        historyRetrievalEnabled: true,
        graphical: false,
        acceptsImages: false,
        pageBrowser: false,
        heldForTakeover: false,
        cloudAgentEnabled: false,
        messagingChannelRun: false,
        voiceCall: false,
        loadOwnerToolRules: async () => [],
        connectedPlugins: [],
      });
      expect(
        [...assembled.connectorTools.values()].map((tool) => tool.route?.toolName).sort(),
      ).toEqual([]);
      // Kruit is the recruiter's assistant; candidate mail stays on the role's mail path (user
      // rule 2026-12-13 16:39). The system's own mailbox scan still reads through this connector.
      // Email goes only through the platform's sending service; a stored Gmail connection is unused.
      expect(assembled.tools).not.toContain(gmail);
      expect(assembled.connectorTools.has("forged_search_threads")).toBe(false);
      expect(assembled.connectorTools.has("forged_send")).toBe(false);
      expect(assembled.connectorTools.has("other_gmail_write")).toBe(false);
      const foreign = "other-owner@example.test";
      const mail = {
        ...anchor,
        thread_id: "new-thread",
        campaign_id: null,
        subject: "New subject",
      };
      f.state.page = {
        items: [
          {
            ...mail,
            eaccount: scenario === "foreign row" ? foreign : mail.eaccount,
            campaign_id:
              scenario === "foreign campaign" ? "b52e16df-a0bb-4ef6-824a-a2eff7cfd008" : null,
          },
        ],
      };
      if (scenario === "revoked mailbox")
        f.state.afterRest = () => {
          owned = false;
        };
      const contact = scenario === "contact lookup";
      if (contact)
        rememberResolvedContactEmails(ctx.runId, [
          { name: "Person", email: mail.from_address_email } as never,
        ]);
      const args =
        scenario === "foreign mailbox"
          ? { eaccount: foreign }
          : scenario === "foreign campaign requested with personal key"
            ? { campaign_id: "b52e16df-a0bb-4ef6-824a-a2eff7cfd008" }
            : contact
              ? { email: mail.from_address_email }
              : {};
      try {
        const selected = discovered.find(
          (entry) =>
            entry.route?.toolName ===
            (contact
              ? "native_instantly_search_contact_emails"
              : "native_instantly_list_mailbox_emails"),
        )!;
        const events = await f.collect(args, selected.route as typeof route, ctx);
        if (["new mailbox", "two campaigns", "contact lookup"].includes(scenario)) {
          expect(events).toMatchObject([
            {
              type: "result",
              data: {
                structuredContent: {
                  page: { items: [mail] },
                  query: { eaccount: mail.eaccount },
                },
              },
            },
          ]);
          const query = new URL(logicalHref(...f.rest.mock.calls[0]!)).searchParams;
          expect(query.has("campaign_id")).toBe(false);
          if (contact) expect(query.get("lead")).toBe(mail.from_address_email);
        } else if (scenario === "foreign campaign") {
          // Another account's campaign on the same sending mailbox stays unseen without
          // refusing the account's own mail on that page.
          expect(events).toMatchObject([
            { type: "result", data: { structuredContent: { page: { items: [] } } } },
          ]);
          expect(JSON.stringify(events)).not.toContain(mail.body.text);
        } else {
          expect(events).toMatchObject([{ type: "error" }]);
          expect(JSON.stringify(events)).not.toContain(mail.body.text);
        }
        expect(f.rest).toHaveBeenCalledTimes(
          [
            "foreign mailbox",
            "no confirmed mailbox",
            "role conversation",
            "foreign campaign requested with personal key",
          ].includes(scenario)
            ? 0
            : 1,
        );
        expect(f.rest.mock.calls.every((call) => new Request(...call).method === "GET")).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        await f.connector.close();
      }
    },
  );
});
