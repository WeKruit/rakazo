import { createHash, randomUUID } from "node:crypto";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { ArchiveMailMaterial, RecruitingCorrespondence } from "@rakazo/contracts";
import { createDb, createRoleCampaign, projectRecruitingInboxMessages } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adapterContextFor } from "./agent-session/tools/adapter-context.js";
import { createSendConfirmation } from "./agent-session/tools/confirmation.js";
import type { ToolCall } from "./agent-session/tools/contract.js";
import { createEffectLedger } from "./agent-session/tools/effects.js";
import { recordTools } from "./agent-session/tools/recruiting/records.js";
import type { RecruitingToolDeps } from "./agent-session/tools/recruiting/turn.js";
import { readActorArtifact } from "./artifact-read.js";
import { readCandidateMailMaterials } from "./candidate-mail-materials.js";
import { receivedPart, storeReceivedMailFile } from "./received-mail-file.js";

const url = process.env.INBOX_TEST_DATABASE_URL;
(url ? describe.sequential : describe.skip)("mail originals on the role candidate profile", () => {
  const { prisma, pool } = createDb(url!);
  const id = randomUUID(),
    scope = { userId: id, spaceId: id },
    actor = { ...scope, email: id + "@example.test", isDeploymentOwner: false };
  const botId = randomUUID(),
    roleId = randomUUID(),
    other = randomUUID(),
    sourceId = randomUUID(),
    runId = randomUUID(),
    groupId = randomUUID(),
    sender = "robin@example.test",
    friend = "casey@example.test";
  const old = randomUUID(),
    update = randomUUID(),
    portfolio = "https://example.test/a",
    profile = "https://github.com/example",
    cv = "https://example.test/b";
  const subject = "Materials",
    body = `This is my first version ${cv}. My sample is ${portfolio}. My profile is ${profile}. Contact me there, or @robin. For Casey (${friend}) this is their site https://casey.example.test.`;
  const bytes = new Map<string, Uint8Array>();
  const artifacts: ArtifactStore = {
    describe: () => ({
      id: "test-mail-artifacts",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { stream: false },
    }),
    async put(artifact) {
      const key = randomUUID();
      bytes.set(key, artifact.bytes);
      return { id: key, hash: createHash("sha256").update(artifact.bytes).digest("hex") };
    },
    async remove(key) {
      bytes.delete(key);
    },
    async get(key) {
      const file = bytes.get(key);
      if (!file) throw new Error("Missing mail artifact");
      return file;
    },
  };
  const effects = createEffectLedger(prisma);
  const services = { effects, confirmation: createSendConfirmation({ prisma, effects }) };
  const notes = (connector?: RecruitingToolDeps["connector"]) =>
    recordTools(
      {
        prisma,
        artifacts,
        events: {} as never,
        connector,
        adapterContext: (call) => adapterContextFor({ prisma })(call.scope, call),
      },
      new Set(),
    ).find((t) => t.name === "recruiting_notes")!;
  const run = (
    input: Record<string, unknown>,
    invocationId = randomUUID(),
    connector?: RecruitingToolDeps["connector"],
  ) =>
    notes(connector).run(input, {
      scope: { ...scope, threadId: roleId, botId, sessionId: id, roleId, hideVendors: true },
      operationId: runId,
      invocationId,
      signal: new AbortController().signal,
      services,
      progress: vi.fn(),
      memo: { getMemo: async () => undefined, setMemo: async () => undefined },
    } satisfies ToolCall);
  const item = (
    category: ArchiveMailMaterial["category"],
    source: ArchiveMailMaterial["source"],
    extra: Record<string, unknown> = {},
  ) => ({
    operation: "archive_material",
    category,
    source,
    ownerEmail: sender,
    sourceId,
    providerMessageId: old,
    ...extra,
  });
  const receipt = (
    id: string,
    body: string,
    date: string,
  ): RecruitingCorrespondence["emails"][number] => ({
    id: sourceId + ":" + id,
    sourceId,
    sourceName: "Mailbox",
    providerMessageId: id,
    providerThreadId: "thread",
    eaccount: "hiring@example.test",
    direction: "received",
    savedRead: null,
    sender,
    recipients: ["hiring@example.test"],
    subject,
    body,
    snippet: false,
    date,
    url: null,
  });
  const profileKey = (who: string) => "linkedin:/in/" + who;
  beforeAll(async () => {
    if (new URL(url!).hostname !== "127.0.0.1") throw Error("Use isolated local PostgreSQL");
    await prisma.user.create({ data: { id, email: actor.email, name: "Account" } });
    await prisma.organization.create({ data: { id, slug: id, name: id, createdAt: new Date() } });
    await prisma.space.create({ data: { id, organizationId: id, name: id } });
    await prisma.bot.create({
      data: { ...scope, id: botId, name: "Hiring", color: "blue", spawnKey: id },
    });
    for (const role of [roleId, other]) {
      const g = role === roleId ? groupId : randomUUID();
      await prisma.chatGroup.create({ data: { id: g, ...scope, name: role } });
      await prisma.chatGroupMember.create({ data: { botId, groupId: g } });
      await prisma.thread.create({ data: { ...scope, id: role, groupId: g } });
      await prisma.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: {
            id: role,
            ...scope,
            currentRevisionId: role,
            revision: 1,
            sourceThreadId: role,
            title: role,
          },
        });
        await tx.recruitingRoleRevision.create({
          data: {
            id: role,
            roleId: role,
            revision: 1,
            criteria: [],
            preferences: [],
            sourceRefs: [],
            definitionQuestions: [],
          },
        });
        await tx.thread.update({ where: { id: role }, data: { activeRecruitingRoleId: role } });
      });
    }
    await prisma.run.create({
      data: { ...scope, id: runId, botId, threadId: roleId, trigger: "user", status: "running" },
    });
    const enrich = await prisma.mcpServer.create({
      data: {
        ...scope,
        name: "Native",
        slug: "enrich",
        transport: "streamable_http",
        endpoint: "https://mcp.fullenrich.com/mcp",
      },
    });
    await prisma.mcpServer.create({
      data: {
        ...scope,
        id: sourceId,
        name: "Mail",
        slug: "mail",
        transport: "streamable_http",
        endpoint: "https://mcp.instantly.ai/mcp",
      },
    });
    for (const address of [sender, friend]) {
      const slug = address.split("@")[0]!;
      await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: profileKey(slug) } });
      await prisma.externalEffect.create({
        data: {
          runId,
          spaceId: id,
          kind: "mcp__enrich__native_find_emails",
          status: "completed",
          idempotencyKey: randomUUID(),
          request: [
            "__rakazoCatalogTool",
            "direct",
            {
              route: {
                connectorId: "mcp",
                resourceId: enrich.id,
                resourceRevision: enrich.revision,
                toolName: "native_find_emails",
              },
              args: { people: [] },
            },
          ],
          result: {
            structuredContent: {
              people: [
                {
                  linkedin_url: "https://www.linkedin.com/in/" + slug,
                  emails: [{ address, type: "work", status: "DELIVERABLE" }],
                },
              ],
            },
          },
        },
      });
    }
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [
        receipt(old, body, "2025-01-01T00:00:00.000Z"),
        receipt(update, "These two files are my latest materials.", "2025-01-02T00:00:00.000Z"),
      ],
      observedAt: new Date(),
    });
  });
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
    await pool.end();
  });
  it("reports role-verified identity separately from accessible archived material", async () => {
    const candidateKey = profileKey("casey");
    const key = `sourced:${candidateKey}`;
    const read = (candidateKeys: string[], targetRole = roleId) =>
      readCandidateMailMaterials(prisma, actor, { roleId: targetRole, candidateKeys });
    const unresolved = { status: "identity_unresolved", items: [] };
    const empty = { status: "no_archived_materials", items: [] };
    expect.soft(await read([key])).toEqual(empty);
    expect.soft(await read([key], other)).toEqual(unresolved);
    expect.soft(await read([`sourced:${randomUUID()}`])).toEqual(unresolved);
    expect.soft(await read([key, `sourced:${profileKey("robin")}`])).toEqual(unresolved);
    const messageId = randomUUID();
    const letter = {
      ...receipt(messageId, "My portfolio.", "2025-01-04T00:00:00Z"),
      sender: friend,
    };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [letter],
    });
    const material = await run(
      item(
        "other",
        { kind: "text", text: letter.body },
        {
          ownerEmail: friend,
          providerMessageId: messageId,
        },
      ),
    );
    const where = { roleId_candidateKey: { roleId, candidateKey } };
    await prisma.recruitingCandidate.delete({ where });
    try {
      expect.soft(await read([key])).toEqual({ status: "available", items: [material] });
      expect.soft(await read([key], other)).toEqual(unresolved);
      await expect(
        readCandidateMailMaterials(
          prisma,
          { ...actor, userId: randomUUID() },
          {
            roleId,
            candidateKeys: [key],
          },
        ),
      ).rejects.toThrow("Resource not found");
      await prisma.recruitingInboxMessage.deleteMany({
        where: { roleId, sourceId, email: { path: ["providerMessageId"], equals: messageId } },
      });
      expect.soft(await read([key])).toEqual(unresolved);
    } finally {
      await prisma.recruitingCandidate.create({ data: { roleId, candidateKey } });
    }
    expect(await read([key])).toEqual(empty);
  });
  it("reads historical material from either proven role identity, excluding a shared address, a changed binding and another role", async () => {
    const crmId = randomUUID(),
      secondId = randomUUID();
    const target = {
      mcpServerId: sourceId,
      serverRevision: 1,
      organizationId: randomUUID(),
      crmRoleId: randomUUID(),
      crmClientId: randomUUID(),
      clientLabel: "client",
      roleLabel: "role",
    };
    const contactData = {
      ...scope,
      mcpServerId: sourceId,
      organizationId: target.organizationId,
      name: "Same name",
      email: sender,
      contactStatus: "active",
      outreachStatus: "",
      clientLabel: "client",
      roleLabel: "role",
      syncedAt: new Date(),
    };
    const crmRole = await prisma.recruitingCrmRole.create({
      data: {
        ...scope,
        mcpServerId: sourceId,
        organizationId: target.organizationId,
        crmRoleId: target.crmRoleId,
        clientId: target.crmClientId,
        clientLabel: "client",
        roleLabel: "role",
        syncedAt: new Date(),
      },
    });
    await prisma.botMcpServer.create({
      data: { ...scope, botId, serverId: sourceId, allowAllTools: true },
    });
    const archived = await run(item("other", { kind: "text", text: "This is my first version" }));
    const sourceKey = "sourced:" + profileKey("robin");
    expect(archived).toMatchObject({ candidateKey: sourceKey });
    const attach = {
      ...scope,
      roleId,
      mcpServerId: sourceId,
      serverRevision: 1,
      organizationId: target.organizationId,
      crmRoleId: target.crmRoleId,
      sourceMaterial: "verified role",
      target,
      observedAt: new Date(),
    };
    await prisma.recruitingCrmWorkspaceAttachment.create({ data: attach });
    const contact = async (candidateId: string, slug: string, email: string) => {
      const person = await prisma.recruitingCrmContact.create({
        data: {
          ...contactData,
          email,
          crmCandidateId: candidateId,
          linkedinUrl: "https://www.linkedin.com/in/" + slug,
        },
      });
      await prisma.recruitingCrmRoleContact.create({
        data: { roleId: crmRole.id, contactId: person.id, syncedAt: new Date() },
      });
      return person;
    };
    const materials = (candidateKeys: string[], role = roleId) =>
      readCandidateMailMaterials(prisma, actor, { roleId: role, candidateKeys });
    const read = async (candidateKeys: string[]) => (await materials(candidateKeys)).items;
    const unresolved = { status: "identity_unresolved", items: [] };
    const empty = { status: "no_archived_materials", items: [] };
    try {
      const robin = await contact(crmId, "robin", sender);
      const same = await contact(randomUUID(), "someone-else", sender);
      expect(await read(["crm:" + crmId])).toContainEqual(archived);
      expect(await read([sourceKey, "crm:" + crmId])).toContainEqual(archived);
      expect(await materials([sourceKey, `crm:${same.crmCandidateId}`])).toEqual(unresolved);
      expect(await materials([`crm:${same.crmCandidateId}`])).toEqual(empty);
      expect(await materials([`crm:${crmId}`], other)).toEqual(unresolved);
      await prisma.recruitingCrmContact.update({
        where: { id: same.id },
        data: { linkedinUrl: robin.linkedinUrl },
      });
      expect(await read(["crm:" + crmId])).toEqual([]);
      await prisma.recruitingCrmContact.update({
        where: { id: same.id },
        data: { archivedAt: new Date() },
      });
      const email = "alias-" + id + "@example.test";
      const originalContact = await contact(secondId, "later-source", email);
      const nextTarget = { ...target, organizationId: randomUUID(), crmRoleId: randomUUID() };
      const nextRole = await prisma.recruitingCrmRole.create({
        data: {
          ...scope,
          mcpServerId: sourceId,
          organizationId: nextTarget.organizationId,
          crmRoleId: nextTarget.crmRoleId,
          clientId: target.crmClientId,
          clientLabel: "client",
          roleLabel: "role",
          syncedAt: new Date(),
        },
      });
      // Provider IDs and shared contact addresses can already exist in a different namespace.
      const otherPerson = await prisma.recruitingCrmContact.create({
        data: {
          ...contactData,
          organizationId: nextTarget.organizationId,
          crmCandidateId: secondId,
          email,
          linkedinUrl: "https://linkedin.com/in/unrelated-owner",
        },
      });
      await prisma.recruitingCrmRoleContact.create({
        data: { roleId: nextRole.id, contactId: otherPerson.id, syncedAt: new Date() },
      });
      const messageId = randomUUID();
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        observedAt: new Date(),
        emails: [
          { ...receipt(messageId, "My application.", "2025-04-01T00:00:00Z"), sender: email },
        ],
      });
      const prior = await run(
        item(
          "other",
          { kind: "text", text: "My application." },
          { ownerEmail: email, providerMessageId: messageId },
        ),
      );
      expect(prior).toMatchObject({ candidateKey: "crm:" + secondId });
      await prisma.recruitingCandidate.create({
        data: { roleId, candidateKey: profileKey("later-source") },
      });
      expect(await read(["sourced:" + profileKey("later-source")])).toContainEqual(prior);
      await prisma.recruitingCrmContact.update({
        where: { id: originalContact.id },
        data: { email: "changed-" + email },
      });
      expect.soft(await read(["crm:" + secondId])).toContainEqual(prior);
      await prisma.recruitingCrmWorkspaceAttachment.delete({ where: { roleId } });
      expect(await materials([`crm:${crmId}`])).toEqual(unresolved);
      expect(await materials([`crm:${secondId}`])).toEqual(unresolved);
      expect(await read([sourceKey])).toContainEqual(archived);
      await prisma.recruitingCrmWorkspaceAttachment.create({
        data: {
          ...attach,
          organizationId: nextTarget.organizationId,
          crmRoleId: nextTarget.crmRoleId,
          target: nextTarget,
          observedAt: new Date(),
        },
      });
      expect(await materials([`crm:${secondId}`])).toEqual(empty);
    } finally {
      await prisma.recruitingCrmWorkspaceAttachment.deleteMany({ where: { roleId } });
      await prisma.externalEffect.deleteMany({
        where: { runId, kind: "recruiting_mail_material" },
      });
    }
  });
  it("opens a supplied contact's archived material only after the observed role send and retains it on the later sourced profile", async () => {
    const address = `named-${id}@example.test`,
      key = `email:${address}`;
    const campaignId = randomUUID(),
      receivedId = randomUUID();
    const letter = {
      ...receipt(receivedId, "Email is my preference.", "2025-06-02T00:00:00Z"),
      sender: address,
      campaignId,
      eaccount: "hiring@example.test",
    };
    const command = item(
      "contact",
      { kind: "text", text: letter.body },
      { ownerEmail: address, providerMessageId: receivedId, preferredContact: true },
    );
    const makeCampaign = (leads: Record<string, { email: string; leadId: string }>) =>
      createRoleCampaign(
        prisma,
        { ...scope, roleId, runId, mcpServerId: sourceId, key: randomUUID(), link: "sequence" },
        { campaignId, eaccount: letter.eaccount, leads },
      );
    await makeCampaign({ [key]: { email: address, leadId: randomUUID() } });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [letter],
    });
    const namedIdentity = (targetRole = roleId) =>
      readCandidateMailMaterials(prisma, actor, {
        roleId: targetRole,
        candidateKeys: [`sourced:${key}`],
      });
    expect(await namedIdentity()).toEqual({ status: "identity_unresolved", items: [] });
    await expect(run(command)).rejects.toThrow(/uniquely identified/);
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [
        {
          ...receipt(randomUUID(), "Would you like to hear more?", "2025-06-01T00:00:00Z"),
          direction: "sent",
          sender: letter.eaccount,
          recipients: [address],
          campaignId,
        },
      ],
    });
    expect(await namedIdentity()).toEqual({ status: "no_archived_materials", items: [] });
    const archived = await run(command);
    expect(archived).toMatchObject({ candidateKey: `sourced:${key}` });
    const list = (candidateKey: string, targetRole = roleId) =>
      readCandidateMailMaterials(prisma, actor, {
        roleId: targetRole,
        candidateKeys: [candidateKey],
      }).then((r) => r.items);
    expect(await list(`sourced:${key}`)).toContainEqual(archived);
    expect(await namedIdentity(other)).toEqual({ status: "identity_unresolved", items: [] });
    const sourced = profileKey("named-" + id);
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: sourced } });
    await makeCampaign({ [sourced]: { email: address, leadId: randomUUID() } });
    expect(await list(`sourced:${sourced}`)).toContainEqual(archived);
    expect(await list("sourced:" + profileKey("casey"))).not.toContainEqual(archived);
  });
  it("files mixed items, an explicit referral and a replacement and reopens each original after another tool session", async () => {
    const owner = { ...scope, botId, groupId, runId, sourceId },
      file = { name: "same.pdf", mimeType: "application/pdf" };
    const firstBody = Buffer.from("%PDF-1.4 first"),
      secondBody = Buffer.from("%PDF-1.4 second");
    const fake = await prisma.artifact.create({
      data: {
        ...scope,
        botId,
        groupId,
        ...file,
        size: 5,
        hash: createHash("sha256").update("wrong").digest("hex"),
        storageKey: "spoof",
        clientNonce: `email-attachment:${groupId}:${sourceId}:${old}:0`,
      },
    });
    const first = await storeReceivedMailFile(
      { prisma, artifacts },
      owner,
      receivedPart(owner, old, "0"),
      file,
      firstBody,
      new AbortController().signal,
      fake.clientNonce!,
    );
    const second = await storeReceivedMailFile(
      { prisma, artifacts },
      owner,
      receivedPart(owner, update, "0"),
      file,
      secondBody,
      new AbortController().signal,
    );
    if (!first || !second) throw Error("Expected new mail files");
    expect(first.id).not.toBe(fake.id);
    const original = await run(item("resume", { kind: "url", url: cv }, { currentResume: true }));
    expect(original).toMatchObject({
      candidateKey: "sourced:" + profileKey("robin"),
      currentResume: true,
    });
    await run(item("portfolio", { kind: "url", url: portfolio }));
    await run(item("profile", { kind: "url", url: profile }));
    await run(
      item("contact", { kind: "url", url: profile }, { channel: "GitHub", preferredContact: true }),
    );
    await run(item("contact", { kind: "text", text: "@robin" }));
    await run(item("resume", { kind: "attachment", artifactId: first.id }));
    await run(
      item(
        "resume",
        { kind: "attachment", artifactId: second.id },
        { providerMessageId: update, currentResume: true },
      ),
    );
    const referral = item(
      "portfolio",
      { kind: "url", url: "https://casey.example.test" },
      { ownerEmail: friend },
    );
    await expect(run(referral)).rejects.toThrow(/owner|ownership/i);
    await run({
      ...referral,
      ownerQuote: `For Casey (${friend}) this is their site https://casey.example.test`,
    });
    await expect(run(item("resume", { kind: "url", url: "https://example.test" }))).rejects.toThrow(
      /exact link/i,
    );
    await expect(run(item("resume", { kind: "attachment", artifactId: fake.id }))).rejects.toThrow(
      /verified bytes/i,
    );
    await expect(
      run(item("resume", { kind: "attachment", artifactId: second.id })),
    ).rejects.toThrow(/exact role/i);
    await expect(run(item("resume", { kind: "text", text: "invented" }))).rejects.toThrow(
      /absent/i,
    );
    await run(item("resume", { kind: "url", url: cv }, { currentResume: true }));
    const { items } = await readCandidateMailMaterials(prisma, actor, {
      roleId,
      candidateKeys: ["sourced:" + profileKey("robin")],
    });
    expect(items).toHaveLength(7);
    expect(items.filter((e) => e.currentResume).map((e) => e.source)).toEqual([
      expect.objectContaining({ artifactId: second.id }),
    ]);
    expect(items.filter((e) => e.preferredContact)).toHaveLength(1);
    expect(
      (
        await readCandidateMailMaterials(prisma, actor, {
          roleId: other,
          candidateKeys: ["sourced:" + profileKey("robin")],
        })
      ).items,
    ).toEqual([]);
    expect(
      (
        await readCandidateMailMaterials(prisma, actor, {
          roleId,
          candidateKeys: ["sourced:" + profileKey("casey")],
        })
      ).items,
    ).toHaveLength(1);
    for (const [f, b] of [
      [first, firstBody],
      [second, secondBody],
    ] as const) {
      const read = await readActorArtifact({ prisma, artifacts }, actor, { artifactId: f.id });
      expect(read.bytes).toEqual(b);
    }
    expect(
      (await prisma.artifact.findUniqueOrThrow({ where: { id: fake.id } })).receivedMailSource,
    ).toBeNull();
  });
  it("archives a connected Drive original under its candidate, rechecks permission, and reopens changed bytes after access returns", async () => {
    const connection = await prisma.connection.create({
      data: {
        ...scope,
        provider: "googledrive",
        displayName: "Recruiting Drive",
        status: "connected",
        providerRef: randomUUID(),
      },
    });
    const originalMail = randomUUID(),
      driveUrl = "https://drive.google.com/file/d/cv/view";
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [receipt(originalMail, `My résumé is at ${driveUrl}`, "2025-01-03T09:00:00.000Z")],
      observedAt: new Date(),
    });
    const file = item(
      "resume",
      { kind: "url", url: driveUrl },
      { currentResume: true, providerMessageId: originalMail },
    );
    const sourceBytes = Buffer.from([37, 80, 68, 70, 45, 128, 255]);
    let content = sourceBytes,
      permitted = true,
      calls = 0;
    const connector: NonNullable<RecruitingToolDeps["connector"]> = {
      async *execute(call) {
        calls++;
        expect(call.route?.resourceId).toBe(connection.id);
        expect(call.args).toEqual({ fileId: "cv" });
        yield {
          type: "result",
          data: permitted
            ? {
                status: 200,
                data: { id: "cv", capabilities: { canDownload: true } },
                copy: {
                  base64: content.toString("base64"),
                  name: "CV.pdf",
                  mimeType: "application/pdf",
                  format: "original_file",
                },
              }
            : {
                status: 403,
                data: { error: { errors: [{ reason: "insufficientFilePermissions" }] } },
                copy: null,
              },
        };
      },
    };
    const saved = async () => {
      const { items } = await readCandidateMailMaterials(prisma, actor, {
        roleId,
        candidateKeys: ["sourced:" + profileKey("robin")],
      });
      const current = items.find((row) => row.providerMessageId === originalMail);
      expect(current?.currentResume).toBe(true);
      if (current?.source.kind !== "url") throw Error("Expected original Drive link");
      expect(current.source.url).toBe(driveUrl);
      return current.source.driveAccess;
    };
    const originalCall = randomUUID();
    await run(file, originalCall, connector);
    await run(file, originalCall, connector);
    expect(calls).toBe(1);
    const first = (await saved())!.savedCopy!;
    expect(first).toMatchObject({
      format: "original_file",
      mimeType: "application/pdf",
      target: { groupId },
      name: "CV.pdf",
    });
    expect(
      (await readActorArtifact({ prisma, artifacts }, actor, { artifactId: first.artifactId }))
        .bytes,
    ).toEqual(sourceBytes);
    await prisma.artifact.delete({ where: { id: first.artifactId } });
    expect(await saved()).toMatchObject({ status: "download_permitted", copyRemoved: true });
    expect((await saved())?.savedCopy).toBeUndefined();
    await run(file, randomUUID(), connector);
    expect(await saved()).toMatchObject({ status: "download_permitted", copyRemoved: true });
    expect((await saved())?.savedCopy).toBeUndefined();
    permitted = false;
    await run(file, randomUUID(), connector);
    expect(await saved()).toMatchObject({ status: "access_denied" });
    expect((await saved())?.savedCopy).toBeUndefined();
    permitted = true;
    content = Buffer.concat([sourceBytes, Buffer.from([1])]);
    await run(file, randomUUID(), connector);
    const restored = (await saved())!.savedCopy!;
    expect(restored.artifactId).not.toBe(first.artifactId);
    expect(
      (await readActorArtifact({ prisma, artifacts }, actor, { artifactId: restored.artifactId }))
        .bytes,
    ).toEqual(content);
    // Its provider answer was captured while permitted. Release it after a later permission check.
    let onCapture!: () => void;
    let resume!: () => void;
    const captured = new Promise<void>((resolve) => {
      onCapture = resolve;
    });
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const delayed: NonNullable<RecruitingToolDeps["connector"]> = {
      async *execute(call, ctx) {
        for await (const event of connector.execute(call, ctx)) {
          onCapture();
          await released;
          yield event;
        }
      },
    };
    const earlier = run(file, randomUUID(), delayed);
    await captured;
    try {
      permitted = false;
      await run(file, randomUUID(), connector);
    } finally {
      resume();
      await earlier;
    }
    expect(await saved()).toMatchObject({ status: "access_denied" });
    expect((await saved())?.savedCopy).toBeUndefined();
    expect(
      (
        await readCandidateMailMaterials(prisma, actor, {
          roleId: other,
          candidateKeys: ["sourced:" + profileKey("robin")],
        })
      ).items,
    ).toEqual([]);
  });
  it("keeps a deleted current résumé in email history and prevents an in-flight redelivery from restoring its bytes", async () => {
    const owner = { ...scope, botId, groupId, runId, sourceId };
    const providerMessageId = randomUUID();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [receipt(providerMessageId, "Updated résumé", "2025-03-01T00:00:00Z")],
      observedAt: new Date(),
    });
    const part = receivedPart(owner, providerMessageId, "1");
    const file = { name: "CV.pdf", mimeType: "application/pdf" };
    const raw = Buffer.from("%PDF- latest");
    const save = (store: ArtifactStore) =>
      storeReceivedMailFile(
        { prisma, artifacts: store },
        owner,
        part,
        file,
        raw,
        new AbortController().signal,
      );
    let entered!: () => void;
    let release!: () => void;
    const beforePut = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = save({
      ...artifacts,
      async put(input, ctx) {
        entered();
        await released;
        return artifacts.put(input, ctx);
      },
    });
    await beforePut;
    try {
      const published = await save(artifacts);
      if (!published) throw Error("Expected a new file");
      await run(
        item(
          "resume",
          { kind: "attachment", artifactId: published.id },
          { providerMessageId, currentResume: true },
        ),
      );
      const read = () =>
        readCandidateMailMaterials(prisma, actor, {
          roleId,
          candidateKeys: ["sourced:" + profileKey("robin")],
        });
      expect(
        (await read()).items.find((x) => x.providerMessageId === providerMessageId),
      ).toMatchObject({ currentResume: true });
      const row = await prisma.artifact.delete({ where: { id: published.id } });
      bytes.delete(row.storageKey);
      const result = await read();
      const removed = result.items.find((x) => x.providerMessageId === providerMessageId);
      expect(removed).toMatchObject({
        currentResume: false,
        source: { kind: "removed_attachment", name: file.name },
      });
      expect(removed?.source).not.toHaveProperty("artifactId");
      expect(result.items.some((m) => m.currentResume)).toBe(false);
      const remaining = bytes.size;
      release();
      expect(await pending).toBeNull();
      expect(await save(artifacts)).toBeNull();
      expect(bytes.size).toBe(remaining);
      expect(
        await prisma.artifact.count({ where: { ...scope, receivedMailSource: { equals: part } } }),
      ).toBe(0);
    } finally {
      release();
      await pending;
    }
  });
});
