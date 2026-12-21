import * as recruiting from "./recruiting-client-companies.js";
import { randomUUID } from "node:crypto";
import { boundDirectApprovalRequest } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../db/src/client.js";
import { createGroupInTransaction, createGroupRepos } from "../conversations/groups.js";
import {
  getRecruitingWorkspace,
  getRecruitingWorkspaceCrmSourceMaterial,
  getRecruitingWorkspaceCrmTarget,
  openVerifiedRecruitingCrmWorkspace,
  recruitingCrmConversationId,
} from "../roles/recruiting.js";
import {
  listSyncedRecruitingCrmRoleCampaigns,
  listSyncedRecruitingCrmScopeRoles,
  readSyncedCrmRoles,
  readSyncedRecruitingCrmRole,
} from "./recruiting-crm-sync.js";
import { getRecruitingWorkspaces } from "../roles/recruiting-workspaces.js";

const suite = process.env.VERIFY_DATABASE ? describe.sequential : describe.skip;
suite("verified legacy CRM workspace", () => {
  const db = createDb(process.env.DATABASE_URL!);
  const prisma = db.prisma;
  const id = randomUUID();
  const userId = `user-${id}`;
  const spaceId = `space-${id}`;
  const organizationId = `org-${id}`;
  const actor = { userId, spaceId, email: `${id}@example.test`, isDeploymentOwner: false };
  const bots = [`a-${id}`, `b-${id}`];
  const serverId = `server-${id}`;
  const target = {
    mcpServerId: serverId,
    serverRevision: 1,
    organizationId: "00000000-0000-4000-8000-000000000001",
    crmRoleId: "00000000-0000-4000-8000-000000000002",
    crmClientId: "00000000-0000-4000-8000-000000000003",
    clientLabel: "Client",
    roleLabel: "Engineer",
  };
  const open = (crmRoleId = target.crmRoleId) =>
    openVerifiedRecruitingCrmWorkspace(prisma, actor, {
      target: { ...target, crmRoleId },
      verifiedBotId: bots[0]!,
      botIds: bots,
      roleText: "Actual source job description",
    });
  beforeAll(async () => {
    await prisma.user.create({ data: { id: userId, email: actor.email, name: "Synthetic" } });
    await prisma.organization.create({
      data: { id: organizationId, name: "Synthetic", slug: organizationId, createdAt: new Date() },
    });
    await prisma.member.create({
      data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Synthetic" } });
    await prisma.spaceMember.create({
      data: { id: randomUUID(), organizationId, spaceId, userId, createdAt: new Date() },
    });
    await prisma.bot.createMany({
      data: bots.map((id) => ({ id, userId, spaceId, name: id, color: "blue" })),
    });
    await prisma.mcpServer.create({
      data: {
        id: serverId,
        userId,
        spaceId,
        name: "CRM",
        slug: "crm",
        transport: "http",
        endpoint: "https://example.test/mcp",
      },
    });
    await prisma.botMcpServer.create({
      data: {
        botId: bots[0]!,
        serverId,
        userId,
        spaceId,
        allowAllTools: false,
        allowedTools: ["get_crm_role"],
      },
    });
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await db.pool.end();
  });
  it("concurrent opens share one role and preserve an empty transcript and unapproved intake", async () => {
    const [a, b] = await Promise.all([open(), open()]);
    expect(a).toEqual(b);
    expect(await prisma.recruitingRole.count({ where: { userId, spaceId } })).toBe(1);
    expect(await prisma.message.count({ where: { threadId: a.threadId } })).toBe(0);
    expect(await prisma.externalEffect.count({ where: { spaceId } })).toBe(0);
    const workspace = await getRecruitingWorkspace(prisma, actor, { threadId: a.threadId });
    expect(workspace?.crmTarget?.bindingEffectId).toBeNull();
    // A CRM-linked role read among many gives the same answer as read alone.
    expect(
      (await getRecruitingWorkspaces(prisma, actor, [a.threadId])).get(a.threadId),
    ).toEqual(workspace);
    expect(await getRecruitingWorkspaceCrmTarget(prisma, actor, { threadId: a.threadId })).toEqual(
      target,
    );
    expect(
      (
        await prisma.recruitingCrmWorkspaceAttachment.findUniqueOrThrow({
          where: { roleId: a.roleId },
        })
      ).sourceMaterial,
    ).toBe("Actual source job description");
  });
  it("reads only the current exact attachment source and refuses stale role scope", async () => {
    const a = await open();
    const material = await getRecruitingWorkspaceCrmSourceMaterial(prisma, actor, {
      threadId: a.threadId,
      roleId: a.roleId,
    });
    expect(material?.text).toBe("Actual source job description");
    expect(material?.target).toEqual(target);
    await expect(
      getRecruitingWorkspaceCrmSourceMaterial(prisma, actor, {
        threadId: a.threadId,
        roleId: "another-role",
      }),
    ).rejects.toThrow();
    await prisma.botMcpServer.updateMany({ where: { serverId }, data: { allowedTools: [] } });
    await expect(
      getRecruitingWorkspaceCrmSourceMaterial(prisma, actor, {
        threadId: a.threadId,
        roleId: a.roleId,
      }),
    ).rejects.toThrow();
    await prisma.botMcpServer.updateMany({
      where: { serverId },
      data: { allowedTools: ["get_crm_role"] },
    });
  });
  it("attaches a role to an earlier CRM conversation that has none", async () => {
    const crmRoleId = "00000000-0000-4000-8000-000000000007";
    const reference = {
      sourceId: serverId,
      serverRevision: 1,
      organizationId: target.organizationId,
      crmRoleId,
    };
    const earlier = await prisma.$transaction((tx) =>
      createGroupInTransaction(tx, actor, {
        id: recruitingCrmConversationId(actor, reference),
        name: "Engineer · Client",
        botIds: bots,
        crmRoleReference: reference,
      }),
    );
    const before = (await createGroupRepos(prisma).listGroups(actor)).find(
      (group) => group.id === earlier.id,
    );
    expect(before?.roleId).toBeUndefined();
    expect(before?.crmRoleReference).toMatchObject(reference);
    const opened = await open(crmRoleId);
    expect(opened.groupId).toBe(earlier.id);
    expect(opened.threadId).toBe(earlier.thread!.id);
    expect(
      (await prisma.thread.findUniqueOrThrow({ where: { id: opened.threadId } }))
        .activeRecruitingRoleId,
    ).toBe(opened.roleId);
    expect(await open(crmRoleId)).toEqual(opened);
  });
  it("does not guess roles from matching titles", async () => {
    const a = await open();
    const b = await open("00000000-0000-4000-8000-000000000004");
    expect(a.roleId).not.toBe(b.roleId);
  });
  it("rejects stale epochs and revoked permissions", async () => {
    const a = await open();
    await prisma.mcpServer.update({ where: { id: serverId }, data: { revision: 2 } });
    await expect(open()).rejects.toThrow();
    await expect(
      getRecruitingWorkspaceCrmTarget(prisma, actor, { threadId: a.threadId }),
    ).rejects.toThrow();
    await prisma.mcpServer.update({ where: { id: serverId }, data: { revision: 1 } });
    await prisma.botMcpServer.updateMany({ where: { serverId }, data: { allowedTools: [] } });
    await expect(open()).rejects.toThrow();
    await prisma.botMcpServer.updateMany({
      where: { serverId },
      data: { allowedTools: ["get_crm_role"] },
    });
  });
  async function fixtureBinding(
    workspace: { roleId: string; threadId: string },
    selected: typeof target,
  ) {
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: bots[0]!,
        threadId: workspace.threadId,
        // An earlier run that bound the CRM role; the workspace's own run is the live one.
        status: "completed",
        trigger: "user",
      },
    });
    const read = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "mcp__crm__get_crm_role",
        idempotencyKey: randomUUID(),
        status: "completed",
        request: boundDirectApprovalRequest(
          {
            connectorId: "mcp",
            resourceId: serverId,
            resourceRevision: 1,
            toolName: "get_crm_role",
          },
          { p_org: selected.organizationId, p_role: selected.crmRoleId },
          "__rakazoCatalogTool",
        ) as never,
        result: {
          structuredContent: {
            data: {
              role_spec_id: selected.crmRoleId,
              client_id: selected.crmClientId,
              client_label: selected.clientLabel,
              role_label: selected.roleLabel,
            },
          },
        },
      },
    });
    const effectId = randomUUID();
    await prisma.externalEffect.create({
      data: {
        id: effectId,
        spaceId,
        runId: run.id,
        kind: "recruiting_crm_target",
        idempotencyKey: randomUUID(),
        status: "completed",
        request: {
          operation: "bind",
          roleId: workspace.roleId,
          expectedRoleRevision: 1,
          expectedBindingEffectId: null,
          crmRoleReadEffectId: read.id,
        },
        result: {
          status: "connected",
          roleId: workspace.roleId,
          bindingEffectId: effectId,
          target: selected,
        },
      },
    });
    await prisma.recruitingRole.update({
      where: { id: workspace.roleId },
      data: { crmBindingEffectId: effectId },
    });
  }
  it("rejects a conflicting native binding without reassigning the existing attachment", async () => {
    const a = await open();
    const different = { ...target, crmRoleId: "00000000-0000-4000-8000-000000000009" };
    await fixtureBinding(a, different);
    await expect(open(different.crmRoleId)).rejects.toThrow();
    await expect(
      getRecruitingWorkspaceCrmTarget(prisma, actor, { threadId: a.threadId }),
    ).rejects.toThrow();
    expect(
      (
        await prisma.recruitingCrmWorkspaceAttachment.findUniqueOrThrow({
          where: { roleId: a.roleId },
        })
      ).crmRoleId,
    ).toBe(target.crmRoleId);
    await prisma.recruitingRole.update({
      where: { id: a.roleId },
      data: { crmBindingEffectId: null },
    });
  });
  it("rejects an archived legacy binding even without an attachment", async () => {
    const crmRoleId = "00000000-0000-4000-8000-000000000008";
    const a = await open(crmRoleId);
    await fixtureBinding(a, { ...target, crmRoleId });
    await prisma.recruitingCrmWorkspaceAttachment.delete({ where: { roleId: a.roleId } });
    await prisma.recruitingRole.update({
      where: { id: a.roleId },
      data: { archivedAt: new Date() },
    });
    const count = await prisma.recruitingRole.count({ where: { userId, spaceId } });
    await expect(open(crmRoleId)).rejects.toThrow();
    expect(await prisma.recruitingRole.count({ where: { userId, spaceId } })).toBe(count);
  });
  it("does not restore archived canonical roles", async () => {
    const a = await open();
    await prisma.recruitingRole.update({
      where: { id: a.roleId },
      data: { archivedAt: new Date() },
    });
    await expect(open()).rejects.toThrow();
    expect(await prisma.recruitingRole.count({ where: { userId, spaceId } })).toBe(4);
  });
  it("reads the synced CRM roles of the owner's enabled first-party server only", async () => {
    const endpoint = "https://first-party.example.test/mcp";
    const servers = [
      { id: `synced-${id}`, endpoint, enabled: true },
      { id: `off-${id}`, endpoint, enabled: false },
      { id: `other-${id}`, endpoint: "https://other.example.test/mcp", enabled: true },
    ];
    for (const server of servers) {
      await prisma.mcpServer.create({
        data: {
          ...server,
          userId,
          spaceId,
          name: server.id,
          slug: server.id,
          transport: "streamable_http",
        },
      });
    }
    const role = (mcpServerId: string, crmRoleId: string, archivedAt: Date | null = null) => ({
      userId,
      spaceId,
      mcpServerId,
      organizationId: target.organizationId,
      organizationName: "Agency",
      crmRoleId,
      clientId: target.crmClientId,
      clientLabel: "Client",
      roleLabel: `Role ${crmRoleId.slice(-1)}`,
      syncedAt: new Date("2026-12-11T00:00:00.000Z"),
      archivedAt,
    });
    await prisma.recruitingCrmRole.createMany({
      data: [
        role(servers[0]!.id, "00000000-0000-4000-8000-00000000000a"),
        role(servers[0]!.id, "00000000-0000-4000-8000-00000000000b", new Date()),
        role(servers[1]!.id, "00000000-0000-4000-8000-00000000000c"),
        role(servers[2]!.id, "00000000-0000-4000-8000-00000000000d"),
      ],
    });
    const stranger = { ...actor, userId: `stranger-${id}` };
    expect(await readSyncedCrmRoles(prisma, actor, undefined)).toEqual({ items: [] });
    expect(await readSyncedCrmRoles(prisma, stranger, endpoint)).toEqual({ items: [] });
    expect(await readSyncedCrmRoles(prisma, actor, endpoint)).toEqual({
      items: [
        {
          serverId: servers[0]!.id,
          serverRevision: 1,
          organizationId: target.organizationId,
          organizationName: "Agency",
          crmRoleId: "00000000-0000-4000-8000-00000000000a",
          clientId: target.crmClientId,
          clientLabel: "Client",
          roleLabel: "Role a",
          summary: null,
          syncedAt: "2026-12-11T00:00:00.000Z",
        },
      ],
    });
  });
  it("reads one synced CRM role and pages its campaigns for the owner only", async () => {
    const mcpServerId = `campaigns-${id}`;
    await prisma.mcpServer.create({
      data: {
        id: mcpServerId,
        userId,
        spaceId,
        name: mcpServerId,
        slug: mcpServerId,
        endpoint: "https://campaigns.example.test/mcp",
        transport: "streamable_http",
        enabled: true,
      },
    });
    const scope = { mcpServerId, organizationId: target.organizationId };
    const roleId = "00000000-0000-4000-8000-0000000000e1";
    const syncedAt = new Date("2026-12-11T00:00:00.000Z");
    const owner = { userId, spaceId, mcpServerId, organizationId: target.organizationId };
    await prisma.recruitingCrmRole.createMany({
      data: [
        {
          ...owner,
          crmRoleId: roleId,
          clientId: target.crmClientId,
          clientLabel: "Client",
          roleLabel: "Live",
          syncedAt,
        },
        {
          ...owner,
          crmRoleId: "00000000-0000-4000-8000-0000000000e2",
          clientId: target.crmClientId,
          clientLabel: "Client",
          roleLabel: "Gone",
          syncedAt,
          archivedAt: syncedAt,
        },
      ],
    });
    const campaign = (n: number, created: string | null, archivedAt: Date | null = null) => ({
      ...owner,
      crmCampaignId: `c${n}`,
      name: `Campaign ${n}`,
      status: n,
      crmRoleId: roleId,
      campaignCreatedAt: created ? new Date(created) : null,
      mirrorSyncedAt: syncedAt,
      syncedAt,
      archivedAt,
    });
    await prisma.recruitingCrmCampaign.createMany({
      data: [
        campaign(1, "2026-12-01T00:00:00.000Z"),
        campaign(2, "2026-12-03T00:00:00.000Z"),
        campaign(3, null),
        campaign(4, "2026-12-04T00:00:00.000Z", syncedAt),
      ],
    });
    const stranger = { ...actor, userId: `stranger-${id}` };

    expect(await readSyncedRecruitingCrmRole(prisma, actor, scope, roleId)).toEqual({
      crmRoleId: roleId,
      clientId: target.crmClientId,
      clientLabel: "Client",
      roleLabel: "Live",
      summary: null,
      archived: false,
    });
    expect(await readSyncedRecruitingCrmRole(prisma, stranger, scope, roleId)).toBeNull();
    expect(await listSyncedRecruitingCrmScopeRoles(prisma, actor, scope)).toEqual([
      { crmRoleId: roleId, clientId: target.crmClientId, clientLabel: "Client", roleLabel: "Live", summary: null },
    ]);
    expect(await listSyncedRecruitingCrmScopeRoles(prisma, stranger, scope)).toBeNull();
    expect(
      await readSyncedRecruitingCrmRole(
        prisma,
        actor,
        scope,
        "00000000-0000-4000-8000-0000000000e2",
      ),
    ).toMatchObject({ roleLabel: "Gone", archived: true });

    const first = await listSyncedRecruitingCrmRoleCampaigns(prisma, actor, scope, roleId, {
      offset: 0,
      limit: 2,
    });
    expect(first?.items.map((item) => item.id)).toEqual(["c2", "c1"]);
    expect(first?.nextOffset).toBe(2);
    const second = await listSyncedRecruitingCrmRoleCampaigns(prisma, actor, scope, roleId, {
      offset: 2,
      limit: 2,
    });
    expect(second).toEqual({
      items: [{ id: "c3", name: "Campaign 3", status: 3, syncedAt: syncedAt.toISOString() }],
      nextOffset: null,
    });
    expect(
      await listSyncedRecruitingCrmRoleCampaigns(prisma, stranger, scope, roleId, {
        offset: 0,
        limit: 2,
      }),
    ).toBeNull();
    expect(
      await listSyncedRecruitingCrmRoleCampaigns(
        prisma,
        actor,
        scope,
        "00000000-0000-4000-8000-0000000000e2",
        {
          offset: 0,
          limit: 2,
        },
      ),
    ).toBeNull();
  });

  // A supplied company page can fill an incomplete client even after a previous lookup.
  it("shows a client company as being looked up until the search answered", async () => {
    const section = await prisma.botSection.create({
      data: { userId, spaceId, name: `Lookup ${Date.now()}` },
    });
    const read = () => recruiting.readRecruitingClientCompany(prisma, actor, section.id);
    expect((await read()).lookingUp).toBe(false);
    await prisma.chatGroup.create({
      data: { userId, spaceId, name: "Role", sectionId: section.id },
    });
    expect((await read()).lookingUp).toBe(true);
    await recruiting.editRecruitingClientCompany(prisma, actor, {
      sectionId: section.id,
      change: { description: "Builds robots." },
    });
    expect((await read()).lookingUp).toBe(true);
    await prisma.recruitingClientCompany.update({
      where: { sectionId: section.id },
      data: { lookedUpAt: new Date() },
    });
    expect((await read()).lookingUp).toBe(false);

    const edit = (change: Record<string, string | null>) =>
      recruiting.editRecruitingClientCompany(prisma, actor, { sectionId: section.id, change });
    const website = "https://example.org";
    await prisma.recruitingClientCompany.update({
      where: { sectionId: section.id }, data: { lookedUpAt: null, website },
    });
    expect((await read()).lookingUp).toBe(false);
    expect((await edit({ linkedinUrl: "https://example.org/company/one" })).lookingUp).toBe(false);
    expect((await edit({ linkedinUrl: "https://linkedin.com/company/one/admin" })).lookingUp).toBe(false);
    const page = "https://www.linkedin.com/company/example-one";
    expect(await edit({ linkedinUrl: page })).toMatchObject({ lookingUp: true, website });
    await prisma.recruitingClientCompany.update({
      where: { sectionId: section.id }, data: { lookedUpAt: new Date() },
    });
    expect((await edit({ linkedinUrl: `${page}/home/` })).lookingUp).toBe(false);
    expect(await edit({ linkedinUrl: "https://linkedin.com/company/example-two/home/" })).toMatchObject({
      lookingUp: true, website,
    });
    expect((await edit({ industry: "Design" })).lookingUp).toBe(false);
    expect(await edit({ website: null })).toMatchObject({ lookingUp: true, industry: "Design" });
  });
});
