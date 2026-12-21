import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { ArchiveMailMaterial, RecruitingCorrespondence } from "@rakazo/contracts";
import { boundDirectApprovalRequest } from "@rakazo/core";
import { createDb, createRoleCampaign, roleCampaignKey, createThreadMessageInTransaction, type Prisma } from "@rakazo/db"
import { pauseRunForInput, submitConversationWakeOnce } from "@rakazo/domain/conversations"
import { candidateMailDispatchLock, projectRecruitingInboxMessages } from "@rakazo/domain/mail"
import { readRoleCrmDecisionPeople } from "@rakazo/domain/candidates";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adapterContextFor } from "@rakazo/agent/tools/adapter-context";
import { createSendConfirmation } from "@rakazo/agent/tools/confirmation";
import { gmailBatchDefinition } from "@rakazo/agent/tools/connector/gmail-batch";
import type { ToolCall } from "@rakazo/agent/tools/contract";
import { createEffectLedger } from "@rakazo/domain/approvals";
import { recordTools } from "@rakazo/agent/tools/recruiting/records";
import type { RecruitingToolDeps } from "@rakazo/agent/tools/recruiting/turn";
import { readActorArtifact } from "./artifact-read.js";
import {
  readCandidateMailDisposition,
  roleMailDispositionProgress,
} from "./candidate-mail-disposition.js";
import {
  authorizeResumeReview,
  readCandidateMailMaterials,
  readRoleResumeHolders,
} from "./candidate-mail-materials.js";
import { runInstantlyWrite } from "./instantly-native-writes.js";
import { roleAddressBook } from "./outreach-stops.js";
import { receivedPart, storeReceivedMailFile } from "./received-mail-file.js";
import { executeRecruitingCandidatesTool } from "./recruiting/candidates/candidates-tool.js";
import { resolveRecruitingContact } from "./recruiting-tools.js";
import { readPublicGoogleFile } from "./web/google-public-file.js";

vi.mock("./web/google-public-file.js", async (original) => ({
  ...(await original<typeof import("./web/google-public-file.js")>()),
  readPublicGoogleFile: vi.fn(),
}));

// The forwarding-address approval uses a connected personal Gmail account.
vi.mock("@rakazo/core", () =>
  import("./testing/gmail-user-connection.js").then((m) => m.coreWithGmail()),
);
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
    friend = "casey@example.test",
    inlineOwner = "erin@example.test";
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
        webOrigin: "https://app.example.test",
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
  const readNamed = (query: string) => executeRecruitingCandidatesTool({ prisma, artifacts },
    { actor, runId, threadId: roleId, botId }, { operation: "list", query, limit: 1 },
    { ...scope, botId, runId, operationId: runId, traceId: runId, signal: new AbortController().signal },
  );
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
    for (const address of [sender, friend, inlineOwner]) {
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
    await deliverOriginals(roleId, [old]);
  });
  it("stores an interview brief on the active role and reads it back only there", async () => {
    const candidateKey = "sourced:" + profileKey("robin");
    const body = "Interview preparation for this role";
    const saved = await run({ operation: "create", candidateKey, body });
    expect(saved).toMatchObject({ candidateKey, roleId, body });
    if (!saved || typeof saved !== "object" || !("id" in saved)) throw new Error("No saved note");
    const expectedPage = new URL("/app/g/" + groupId, "https://app.example.test");
    expectedPage.search = new URLSearchParams({
      view: "contacts",
      detail: "notes." + candidateKey,
      note: String(saved.id),
    }).toString();
    expect(saved).toMatchObject({ notesPage: expectedPage.href });
    expect(await run({ operation: "list", candidateKeys: [candidateKey] })).toMatchObject({
      items: [expect.objectContaining({ roleId, body })],
    });
    await expect(run({ operation: "create", roleId: other, candidateKey, body })).rejects.toThrow();
    await expect(
      run({ operation: "list", roleId: other, candidateKeys: [candidateKey] }),
    ).rejects.toThrow();
    const foreign = await prisma.recruitingCandidateNote.create({
      data: {
        ownerUserId: actor.userId,
        spaceId: actor.spaceId,
        roleId: other,
        candidateKey,
        body: "Other role",
      },
    });
    expect(await run({ operation: "list", roleId, candidateKeys: [candidateKey] })).toMatchObject({
      items: [{ id: saved.id, roleId, body }],
    });
    await expect(run({ operation: "update", id: foreign.id, body })).rejects.toThrow();
    await expect(run({ operation: "delete", id: foreign.id })).rejects.toThrow();
    expect(
      await prisma.recruitingCandidateNote.findUnique({ where: { id: foreign.id } }),
    ).toMatchObject({ body: "Other role", deletedAt: null });
  });
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
    await pool.end();
  });
  it("serializes candidate removal with staging an address known only to the campaign", async () => {
    const candidateKey = profileKey("queue-race");
    const email = "queue-race@example.test";
    const campaignId = randomUUID();
    const key = roleCampaignKey(sourceId, roleId);
    const context = { ...scope, botId, runId, operationId: runId, traceId: runId, signal: new AbortController().signal };
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey } });
    await createRoleCampaign(prisma, { ...scope, roleId, runId, mcpServerId: sourceId, key, link: "own" }, { campaignId, leads: {} });
    try {
      const added = await runInstantlyWrite(prisma, async (method, path) => {
        if (method === "POST" && path === "/leads/list") return { items: [] };
        if (method !== "GET" || path !== `/campaigns/${campaignId}`) throw new Error("Unexpected provider operation");
        // Between reading the decision and saving staged, a separate transaction must not take the removal lock.
        const [probe] = await prisma.$queryRaw<{ acquired: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${JSON.stringify(candidateMailDispatchLock(scope))}, 0)) AS acquired`;
        expect(probe?.acquired).toBe(false);
        return { status: 1 };
      }, context, sourceId, "native_instantly_add_shortlist_leads", {
        role_id: roleId, candidates: [{ candidate_key: candidateKey, email }],
      });
      expect(added).toMatchObject({ readyToSend: [candidateKey] });
      const addresses = await roleAddressBook(prisma, scope, roleId, [candidateKey], true);
      expect(addresses({ candidateKey, occurrences: [] })).toEqual([email]);
      const removed = await runInstantlyWrite(prisma, async () => ({ items: [] }), {
        ...context, removedFromRole: { effectId: randomUUID(), candidateKeys: [candidateKey] }, reauthorize: async () => {},
      }, sourceId, "native_instantly_pause_campaign", { role_id: roleId, scope: "role", email });
      expect(removed).toMatchObject({ stopped: true, roleId, email });
      const row = await prisma.recruitingRoleCampaign.findUniqueOrThrow({ where: { key } });
      expect((row.state as { staged: unknown }).staged).toEqual({});
    } finally {
      await prisma.recruitingRoleCampaign.deleteMany({ where: { key } });
      await prisma.recruitingCandidate.deleteMany({ where: { roleId, candidateKey } });
    }
  });

  it("files from the reviewed person's delivered forwarding address", async () => {
    const gmail = await prisma.mcpServer.create({
      data: {
        ...scope,
        name: "Gmail",
        slug: "gmail",
        transport: "streamable_http",
        endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      },
    });
    for (const slug of ["reviewed-first", "reviewed-second"])
      await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: profileKey(slug) } });
    const artifact = await prisma.artifact.create({
      data: {
        ...scope,
        name: "Sourced profiles",
        mimeType: "application/json",
        size: 3,
        hash: "a".repeat(64),
        storageKey: randomUUID(),
      },
    });
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId: id,
        runId,
        kind: "recruiting_research",
        status: "completed",
        request: { operation: "save_search", expectedRoleRevision: 1 },
        idempotencyKey: randomUUID(),
      },
    });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId: effect.id,
        roleId,
        roleRevisionId: roleId,
        observedAt: new Date(),
        artifactId: artifact.id,
        artifactHash: artifact.hash,
        rowCount: 2,
      },
    });
    await prisma.recruitingCandidateOccurrence.createMany({
      data: ["reviewed-first", "reviewed-second"].map((slug, i) => ({
        pageId: effect.id,
        rowIndex: i,
        roleId,
        candidateKey: profileKey(slug),
        name: i === 0 ? "Hazel Vale" : "Casey Morgan",
        email: slug + "@example.test",
        issues: [],
      })),
    });
    const alias = "forwarding@example.test",
      box = "hiring@example.test";
    const tool = gmailBatchDefinition(
      {
        prisma,
        context: async () => ({
          ...scope,
          operationId: runId,
          runId,
          botId,
          signal: new AbortController().signal,
        }),
        connector: {
          async *execute() {
            yield { type: "result", data: { mailbox: box } };
          },
        },
      } as never,
      {
        name: "mcp__gmail__send_message",
        inputSchema: { type: "object", properties: {} },
        route: {
          connectorId: "mcp",
          resourceId: gmail.id,
          resourceRevision: 1,
          toolName: "send_message",
        },
      } as never,
      "gmail_send",
      vi.fn(),
      vi.fn(),
    );
    const card = await tool.prepareSend(
      {
        emails: [
          {
            to: [alias],
            candidateKey: profileKey("reviewed-first"),
            subject: "Role",
            body: "Hello",
          },
        ],
      },
      {
        scope: { ...scope, threadId: roleId, botId, sessionId: id, roleId, hideVendors: true },
        invocationId: randomUUID(),
        operationId: runId,
        signal: new AbortController().signal,
        services,
        progress: vi.fn(),
        memo: { getMemo: async () => undefined, setMemo: async () => undefined },
      },
    );
    if (!("card" in card)) throw new Error("Gmail address review missing");
    expect(card.card.content).toContain("Hazel Vale <" + alias + ">");
    expect(card.request).toMatchObject({
      candidateBindings: {
        [alias]: {
          candidateKey: profileKey("reviewed-first"),
          name: "Hazel Vale",
          sourceId: gmail.id,
          roleId,
        },
      },
    });
    expect((card.request as { emails: unknown[] }).emails[0]).not.toHaveProperty("candidateKey");

    const email = (
      messageId: string,
      thread: string,
      from: string,
      to: string,
      direction: "sent" | "received",
    ) => ({
      ...receipt(
        messageId,
        "My current resume: " + cv + ". Phone is best: +1 202 555 0142.",
        "2026-01-04T09:00:00Z",
      ),
      id: gmail.id + ":" + messageId,
      sourceId: gmail.id,
      providerThreadId: thread,
      eaccount: box,
      sender: from,
      recipients: [to],
      direction,
    });
    const approve = async (key: string, thread: string, targetRole = roleId, legacy = false) => {
      const op =
        targetRole === roleId
          ? runId
          : (
              await prisma.run.create({
                data: { ...scope, botId, threadId: targetRole, trigger: "user", status: "running" },
              })
            ).id;
      const sentId = randomUUID();
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId: targetRole,
        observedAt: new Date(),
        emails: [email(sentId, thread, box, alias, "sent")],
      });
      await prisma.externalEffect.create({
        data: {
          spaceId: id,
          runId: op,
          status: "completed",
          kind: "mcp__gmail__send_message",
          idempotencyKey: randomUUID(),
          request: {
            emails: [{ to: [alias], body: "Hello", subject: "Role" }],
            mailbox: box,
            ...(legacy
              ? {}
              : {
                  candidateBindings: {
                    [alias]: {
                      roleId: targetRole,
                      sourceId: gmail.id,
                      candidateKey: key,
                      name: "Reviewed candidate",
                    },
                  },
                }),
          },
          result: {
            emails: [
              {
                to: alias,
                status: "sent",
                result: {
                  structuredContent: {
                    to: alias,
                    from: box,
                    sent: true,
                    messageId: sentId,
                    threadId: thread,
                  },
                },
              },
            ],
          },
        },
      });
      return sentId;
    };
    const sendIn = (thread: string, from = alias) =>
      projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        observedAt: new Date(),
        emails: [email(thread + "-in-" + from, thread, from, box, "received")],
      });
    const file = (thread: string, from = alias, ownerEmail = from) =>
      run(
        item(
          "resume",
          { kind: "url", url: cv },
          { ownerEmail, sourceId: gmail.id, providerMessageId: thread + "-in-" + from },
        ),
      );
    await sendIn("first");
    await expect(file("first")).rejects.toThrow();
    await approve(profileKey("reviewed-first"), "first");
    await expect(file("first")).resolves.toMatchObject({
      candidateKey: "sourced:" + profileKey("reviewed-first"),
    });
    const anchored = { sourceId: gmail.id, providerMessageId: "first-in-" + alias };
    const wake = await deliverOriginals(roleId, [anchored.providerMessageId], gmail.id);
    await run(
      item(
        "resume",
        { kind: "url", url: cv },
        { ...anchored, ownerEmail: alias, currentResume: true },
      ),
    );
    await run(
      item(
        "contact",
        { kind: "text", text: "+1 202 555 0142" },
        { ...anchored, ownerEmail: alias, channel: "phone", preferredContact: true },
      ),
    );
    const profile = await readCandidateMailMaterials(prisma, actor, {
      roleId,
      candidateKeys: ["sourced:" + profileKey("reviewed-first")],
    });
    const filed = profile.items.filter((m) => m.providerMessageId === anchored.providerMessageId);
    expect(filed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: "resume", currentResume: true }),
        expect.objectContaining({ category: "contact", preferredContact: true }),
      ]),
    );
    const disposition = await run({
      operation: "resolve_mail_materials", suppliedCategories: [],
      ...anchored,
      outcome: "archived",
      materialReceiptIds: filed.map((m) => m.materialReceiptId),
    });
    expect(disposition).toMatchObject({ outcome: "archived" });
    expect(await wake.outstanding()).toEqual([]);
    const search = (query: string) =>
      resolveRecruitingContact(
        { prisma },
        actor,
        { roleId, nameOrEmail: query },
        {
          ...scope,
          operationId: runId,
          traceId: runId,
          botId,
          signal: new AbortController().signal,
        },
      );
    expect(await search("Hazel Vale")).toMatchObject({
      status: "resolved",
      matches: [{ email: alias, candidateKey: profileKey("reviewed-first") }],
    });
    expect(await search(alias)).toMatchObject({
      status: "resolved",
      matches: [{ email: alias, candidateKey: profileKey("reviewed-first") }],
    });
    const addressBook = await roleAddressBook(prisma, scope, roleId, [
      profileKey("reviewed-first"),
    ]);
    expect(addressBook({ candidateKey: profileKey("reviewed-first"), occurrences: [] })).toContain(
      alias,
    );
    await sendIn("other-subject");
    // A sender tied to several roles belongs to the one that wrote to them last, never to Kruit.
    await expect(file("other-subject")).resolves.toMatchObject({
      candidateKey: "sourced:" + profileKey("reviewed-first"),
    });
    await deliverOriginals(roleId, ["other-subject-in-" + alias], gmail.id);
    await expect(file("other-subject")).resolves.toMatchObject({
      candidateKey: "sourced:" + profileKey("reviewed-first"),
    });
    await sendIn("first", "third@example.test");
    await expect(file("first", "third@example.test")).rejects.toThrow();
    const legacySent = await approve(profileKey("reviewed-first"), "legacy", roleId, true);
    const quote = "Hazel Vale owns the forwarding address " + alias + ".";
    const designation = {
      operation: "confirm_contact_address",
      candidateKey: profileKey("reviewed-first"),
      address: alias,
      sourceId: gmail.id,
      sentMessageId: legacySent,
      authorizationQuote: quote,
    };
    await expect(run(designation)).rejects.toThrow();
    await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: roleId,
        role: "user",
        blocks: [{ kind: "text", text: quote }],
      }),
    );
    // Which person the quoted words designate is the agent's reading (P9); code checks the quote
    // is the recruiter's own and the approved send really went to this address.
    await expect(run({ ...designation, sentMessageId: "unrelated-outbound" })).rejects.toThrow();
    const confirmed = await run(designation);
    expect(confirmed).toMatchObject({
      address: alias,
      candidateKey: profileKey("reviewed-first"),
      threadId: "legacy",
    });
    await expect(run(designation)).resolves.toEqual(confirmed);
    await approve(profileKey("reviewed-second"), "second");
    expect(await search(alias)).toMatchObject({ status: "ambiguous" });
    await sendIn("ambiguous");
    await expect(file("ambiguous")).rejects.toThrow();
    await sendIn("second");
    await expect(file("second")).resolves.toMatchObject({
      candidateKey: "sourced:" + profileKey("reviewed-second"),
    });
    await prisma.recruitingCandidate.create({
      data: { roleId: other, candidateKey: profileKey("reviewed-first") },
    });
    await approve(profileKey("reviewed-first"), "different-role", other);
    await sendIn("legacy");
    await expect(file("legacy")).resolves.toMatchObject({
      candidateKey: "sourced:" + profileKey("reviewed-first"),
    });
    expect(
      await run({
        operation: "list_contact_addresses",
        candidateKey: profileKey("reviewed-first"),
      }),
    ).toMatchObject({
      addresses: expect.arrayContaining([
        expect.objectContaining({ address: alias, threadId: "legacy", shared: true }),
      ]),
    });
    await sendIn("different-role");
    await expect(file("different-role")).rejects.toThrow();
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
    await deliverOriginals(roleId, [messageId]);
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
      const crmKey = profileKey("robin");
      const observed = (binding: typeof target, key = crmKey) =>
        prisma.$transaction((tx) => readRoleCrmDecisionPeople(tx, actor, roleId, [key], binding));
      expect(await observed(target)).toMatchObject([
        { requestedKey: crmKey, email: sender, crmCandidateId: crmId },
      ]);
      expect(await observed(target, same.crmCandidateId)).toEqual([]);
      await expect(observed({ ...target, serverRevision: 2 })).rejects.toThrow(/binding changed/i);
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
      const crmResume = "https://resume.example.test/applicant";
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        observedAt: new Date(),
        emails: [
          { ...receipt(messageId, "My application. " + crmResume, "2025-04-01T00:00:00Z"), sender: email },
        ],
      });
      await deliverOriginals(roleId, [messageId]);
      const prior = await run(
        item(
          "other",
          { kind: "text", text: "My application." },
          { ownerEmail: email, providerMessageId: messageId },
        ),
      );
      expect(prior).toMatchObject({ candidateKey: "crm:" + secondId });
      const cvOnCrm = await run(item("resume", { kind: "url", url: crmResume },
        { ownerEmail: email, providerMessageId: messageId, currentResume: true }));
      expect(cvOnCrm).toMatchObject({ candidateKey: "crm:" + secondId });
      const crmDecisionKey = `crm-contact:${originalContact.id}`;
      await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: crmDecisionKey } });
      expect(await readNamed(crmDecisionKey)).toMatchObject({ items: [{
        candidateKey: crmDecisionKey, crmCandidateIds: [secondId], roleCandidateProfile: {
          materialsStatus: "available", currentResume: { providerMessageId: messageId, source: { kind: "url", url: crmResume } },
        },
      }] });
      await prisma.recruitingCandidate.delete({ where: { roleId_candidateKey: { roleId, candidateKey: crmDecisionKey } } });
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
    await expect(run(command)).rejects.toThrow(/no saved candidate.*save_contact/);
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
    const robin = `sourced:${profileKey("robin")}`;
    expect((await readRoleResumeHolders(prisma, actor, { roleId })).candidateKeys).not.toContain(robin);
    const original = await run(item("resume", { kind: "url", url: cv }, { currentResume: true }));
    expect(original).toMatchObject({
      candidateKey: "sourced:" + profileKey("robin"),
      currentResume: true,
    });
    const candidateKey = profileKey("robin");
    const candidateKeys = [`sourced:${candidateKey}`];
    const recruiterProfile = () => readCandidateMailMaterials(prisma, actor, { roleId, candidateKeys });
    const initial = (await recruiterProfile()).items.find((m) => m.currentResume)!;
    expect(initial).toMatchObject({ providerMessageId: old, source: { kind: "url", url: cv } });
    expect(await run({ operation: "list_materials", candidateKeys })).toMatchObject({
      surface: "role_candidate_profile", items: expect.arrayContaining([initial]),
    });
    expect(await readNamed("Robin")).toMatchObject({ items: [{ candidateKey, resumeUrl: null,
      roleCandidateProfile: { materialsStatus: "available", currentResume: {
        sourceId, providerMessageId: old, materialReceiptId: initial.materialReceiptId, source: initial.source,
      } },
    }] });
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
    await expect(run(item("other", { kind: "text", text: "invented" }))).rejects.toThrow(/absent/i);
    await run(item("resume", { kind: "url", url: cv }, { currentResume: true }));
    const { items } = await readCandidateMailMaterials(prisma, actor, {
      roleId,
      candidateKeys: ["sourced:" + profileKey("robin")],
    });
    expect(items).toHaveLength(7);
    expect(items.filter((e) => e.currentResume).map((e) => e.source)).toEqual([
      expect.objectContaining({ artifactId: second.id }),
    ]);
    expect((await readRoleResumeHolders(prisma, actor, { roleId })).candidateKeys).toContain(robin);
    expect(await readNamed("Robin")).toMatchObject({ items: [{ roleCandidateProfile: {
      currentResume: { providerMessageId: update, source: { kind: "attachment", artifactId: second.id } },
    } }] });
    expect(items.filter((e) => e.preferredContact)).toHaveLength(1);
    for (const m of items) {
      const url = new URL(m.inboxUrl!, "https://app.test");
      expect(url.searchParams.get("mailMessage")).toBe(m.providerMessageId);
      expect(url.searchParams.get("role")).toBe(roleId);
      expect(url.searchParams.get("mailThread")).toBeTruthy();
    }
    const replacement = randomUUID();
    await projectRecruitingInboxMessages(prisma, actor, {roleId, emails:[
      receipt(replacement,"Please use my new handle @robin2 instead.","2025-01-03T00:00:00.000Z"),
    ],observedAt:new Date()});
    const latestContact = item("contact",{kind:"text",text:"@robin2"},{providerMessageId:replacement, channel:"work chat",preferredContact:true});
    await run(latestContact);
    await run(item("contact",{kind:"url",url:profile},{channel:"GitHub",preferredContact:true}));
    const changed = await recruiterProfile();
    expect(changed.items.filter(entry=>entry.preferredContact).map(entry=>entry.providerMessageId)).toEqual([replacement]);
    expect(changed.items.find(entry=>entry.channel==="GitHub")?.preferredContact).toBe(false);
    await run({...latestContact,preferredContact:false,address:"@robin2"});
    expect((await recruiterProfile()).items.filter(entry=>entry.preferredContact)).toHaveLength(0);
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
  it("saves a Drive résumé shared with anyone who has the link, with no Drive connected, and records one that needs permission", async () => {
    const originalMail = randomUUID(),
      driveUrl = "https://docs.google.com/document/d/open-cv/edit";
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [receipt(originalMail, `My résumé: ${driveUrl}`, "2025-01-04T09:00:00.000Z")],
      observedAt: new Date(),
    });
    const file = item("resume", { kind: "url", url: driveUrl }, { providerMessageId: originalMail });
    const text = Buffer.from("Robin Example\nStaff engineer\n");
    vi.mocked(readPublicGoogleFile).mockResolvedValueOnce({
      status: "download_permitted",
      file: { bytes: text, name: "Robin CV.txt", mimeType: "text/plain", format: "document_export" },
    });
    await run(file);
    const saved = async () => {
      const { items } = await readCandidateMailMaterials(prisma, actor, {
        roleId,
        candidateKeys: ["sourced:" + profileKey("robin")],
      });
      const current = items.find((row) => row.providerMessageId === originalMail);
      if (current?.source.kind !== "url") throw Error("Expected original Drive link");
      return current.source.driveAccess;
    };
    const opened = await saved();
    expect(opened).toMatchObject({
      status: "download_permitted",
      via: "public_link",
      savedCopy: { name: "Robin CV.txt", format: "document_export", target: { groupId } },
    });
    expect(
      (await readActorArtifact({ prisma, artifacts }, actor, {
        artifactId: opened!.savedCopy!.artifactId,
      })).bytes,
    ).toEqual(text);
    vi.mocked(readPublicGoogleFile).mockResolvedValueOnce({ status: "access_denied" });
    await run(file);
    expect(await saved()).toMatchObject({ status: "access_denied", via: "public_link" });
    expect((await saved())?.savedCopy).toBeUndefined();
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
  async function deliverOriginals(
    threadId: string,
    [first, ...context]: [string, ...string[]],
    mailSourceId: string = sourceId,
  ) {
    const anchor = await prisma.recruitingInboxMessage.findFirstOrThrow({
      where: {
        ...scope,
        roleId: threadId,
        sourceId: mailSourceId,
        email: { path: ["providerMessageId"], equals: first },
      },
      select: { id: true },
    });
    const key = { ...scope, threadId, botId };
    const wake = (await prisma.$transaction((tx) =>
      submitConversationWakeOnce(tx, key, {
        kind: "followUp",
        trigger: "recruiting_checkin",
        payload: {
          internal: true,
          text: "Candidate originals",
          wakeKey: "inbound-mail:" + anchor.id,
          checkinReplyIds: [first, ...context],
        },
      }),
    ))!;
    const session = { ...key, sessionId: wake.sessionId };
    return {
      session,
      inputId: wake.inputId,
      outstanding: async () =>
        (await roleMailDispositionProgress(prisma, session, wake.inputId)).missing,
    };
  }

  it("quotes the complete incoming original when forwarding without a recruiter update", async () => {
    const id = randomUUID();
    const body = "Background information. ".repeat(80) + "My answer is at the end.";
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId, emails: [receipt(id, body, "2025-01-05T00:00:00Z")], observedAt: new Date(),
    });
    const wake = await deliverOriginals(roleId, [id]);
    await run({
      operation: "resolve_mail_materials", suppliedCategories: [], sourceId, providerMessageId: id,
      outcome: "no_new_material", reason: "The candidate provided a written answer.",
    });
    const result = await roleMailDispositionProgress(prisma, wake.session, wake.inputId);
    expect(result?.candidateUpdate).toContain(body);
  });

  it("reads the recruiter's update only from the incoming original being notified", async () => {
    const id = randomUUID();
    const update = "Robin declined the role because of the onsite schedule.";
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [receipt(id, "I cannot relocate.", "2025-01-05T00:00:00Z")],
      observedAt: new Date(),
    });
    const wake = await deliverOriginals(roleId, [id]);
    await run({
      operation: "resolve_mail_materials", suppliedCategories: [],
      sourceId,
      providerMessageId: id,
      outcome: "no_new_material",
      reason: "No new application materials in this reply.",
      recruiterUpdate: update,
    });
    expect(await roleMailDispositionProgress(prisma, wake.session, wake.inputId)).toMatchObject({
      candidateUpdate: update,
      missing: [],
      pendingClarification: false,
    });
    await expect(
      roleMailDispositionProgress(prisma, { ...wake.session, userId: "other" }, wake.inputId),
    ).rejects.toThrow();
  });
  it("keeps a racing no-material decision from concealing a new filing", async () => {
    const providerMessageId = randomUUID();
    const original = { sourceId, providerMessageId };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [receipt(providerMessageId, body, "2025-01-05T00:00:00Z")],
      observedAt: new Date(),
    });
    const wake = await deliverOriginals(roleId, [providerMessageId]);
    const [, filed] = await Promise.allSettled([
      run({
        operation: "resolve_mail_materials", suppliedCategories: [],
        ...original,
        outcome: "no_new_material",
        reason: "Nothing else to retain.",
      }),
      run(item("resume", { kind: "url", url: cv }, { providerMessageId })),
    ]);
    expect(filed.status).toBe("fulfilled");
    expect(await wake.outstanding()).toEqual([providerMessageId]);
    expect(await readCandidateMailDisposition(prisma, actor, { roleId, ...original })).toBeNull();
  });

  it("attributes a single native question to the exact delivered original without interpreting its wording", async () => {
    const providerMessageId = randomUUID();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [receipt(providerMessageId, body, "2025-01-05T00:00:00Z")],
      observedAt: new Date(),
    });
    const wake = await deliverOriginals(roleId, [providerMessageId]);
    await run({
      operation: "resolve_mail_materials", suppliedCategories: [],
      sourceId,
      providerMessageId,
      outcome: "needs_clarification",
      reason: "Ownership of work sample",
    });
    expect(
      await pauseRunForInput(prisma, {
        spaceId: id,
        threadId: roleId,
        botId,
        runId,
        blocks: [
          {
            kind: "ask",
            toolCallId: randomUUID(),
            text: "作品是谁的？",
            status: "pending",
            actions: [
              { id: "choice-1", label: "Robin" },
              { id: "choice-2", label: "Casey" },
            ],
          },
        ],
      }),
    ).toBe(true);
    try {
      expect(await wake.outstanding()).toEqual([providerMessageId]);
      await prisma.sessionInput.update({
        where: { id: wake.inputId },
        data: { operationId: runId },
      });
      expect(await roleMailDispositionProgress(prisma, wake.session, wake.inputId)).toEqual({
        missing: [],
        pendingClarification: true,
      });
    } finally {
      await prisma.run.update({ where: { id: runId }, data: { status: "running" } });
    }
  });

  it("settles only the assigned original with every filed receipt visible on its candidate profile", async () => {
    const providerMessageId = randomUUID();
    const correctionId = randomUUID();
    const corrected = receipt(providerMessageId, body, "2025-01-05T00:00:00.000Z");
    const correction = receipt(
      correctionId,
      "Please keep my other material under this role.",
      "2025-01-06T00:00:00.000Z",
    );
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [corrected, correction],
      observedAt: new Date(),
    });
    const resolve = (outcome: string, fields: Record<string, unknown> = {}) =>
      run({
        operation: "resolve_mail_materials",
        sourceId,
        providerMessageId,
        outcome,
        suppliedCategories: [],
        ...fields,
      });
    await expect(resolve("no_new_material", { reason: "No new material" })).rejects.toThrow(
      /assigned original/i,
    );
    const wake = await deliverOriginals(roleId, [correctionId, providerMessageId]);
    const { outstanding } = wake;
    expect(await outstanding()).toEqual([correctionId, providerMessageId]);
    await expect(
      resolve("no_new_material", { reason: "Nothing", providerMessageId: randomUUID() }),
    ).rejects.toThrow(/assigned original/i);
    await expect(
      resolve("no_new_material", { reason: "Nothing", sourceId: randomUUID() }),
    ).rejects.toThrow(/assigned original/i);
    await expect(resolve("archived", { materialReceiptIds: [randomUUID()] })).rejects.toThrow(
      /receipt/i,
    );
    const archive = async (
      category: ArchiveMailMaterial["category"],
      url: string,
      messageId = providerMessageId,
    ) => {
      const result = await run(
        item(category, { kind: "url", url }, { providerMessageId: messageId }),
      );
      expect(result).toHaveProperty("materialReceiptId", expect.any(String));
      return (result as { materialReceiptId: string }).materialReceiptId;
    };
    const first = await archive("portfolio", portfolio);
    // 12-05 reschedule: an interview-only phone number was called "no new material".
    await expect(
      resolve("no_new_material", { reason: "Interview-only number", suppliedCategories: ["contact"] }),
    ).rejects.toThrow(/archive_material/);
    await expect(
      resolve("archived", { materialReceiptIds: [first], suppliedCategories: ["portfolio", "contact"] }),
    ).rejects.toThrow(/supplied contact/);
    const unrelated = await archive("portfolio", portfolio, old);
    await expect(resolve("archived", { materialReceiptIds: [unrelated] })).rejects.toThrow(
      /receipt/i,
    );
    await expect(resolve("no_new_material", { reason: "Nothing new." })).rejects.toThrow(
      /receipt/i,
    );
    const pending = {
      reason: "Please identify who owns the second link.",
      materialReceiptIds: [first],
    };
    expect(await resolve("needs_clarification", pending)).toMatchObject({
      outcome: "needs_clarification",
      ...pending,
    });
    expect(await outstanding()).toEqual([correctionId, providerMessageId]);
    const teammate = await prisma.bot.create({
      data: { ...scope, name: "Coordinator", color: "blue" },
    });
    await prisma.chatGroupMember.create({ data: { groupId, botId: teammate.id } });
    const sharedRun = await prisma.run.create({
      data: { ...scope, botId: teammate.id, threadId: roleId, trigger: "user", status: "running" },
    });
    const sharedKey = { spaceId: id, threadId: roleId, botId: teammate.id, runId: sharedRun.id };
    expect(
      await pauseRunForInput(prisma, {
        ...sharedKey,
        blocks: [
          {
            kind: "ask",
            toolCallId: randomUUID(),
            text: "这些材料分别属于谁？",
            status: "pending",
            actions: [
              { id: "choice-1", label: "Robin" },
              { id: "choice-2", label: "Casey" },
            ],
          },
        ],
      }),
    ).toBe(true);
    const question = await prisma.message.findFirstOrThrow({
      where: { runId: sharedRun.id, threadId: roleId, role: "bot" },
    });
    const bound = { ...pending, clarificationMessageId: question.id };
    expect(await resolve("needs_clarification", bound)).toMatchObject(bound);
    expect(await outstanding()).toEqual([correctionId]);
    await prisma.run.update({ where: { id: sharedRun.id }, data: { status: "completed" } });
    expect(await outstanding()).toEqual([correctionId, providerMessageId]);
    expect(
      await run({ operation: "read_mail_disposition", sourceId, providerMessageId }),
    ).toMatchObject({
      disposition: { outcome: "needs_clarification", reason: pending.reason },
    });
    const draft = {
      from: "hiring@example.test",
      to: [friend],
      cc: [],
      bcc: [],
      subject: "Re: Materials",
      body: "Please identify the owner.",
      inReplyTo: { sourceId, emailId: providerMessageId, threadId: "thread", subject, sender },
      status: "needs_approval" as const,
      sentAt: null,
    };
    const draftRun = await prisma.run.create({
      data: {
        ...scope,
        botId: teammate.id,
        threadId: roleId,
        trigger: "user",
        status: "waiting_input",
      },
    });
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId: id,
        runId: draftRun.id,
        kind: "mcp__mail__native_instantly_reply_to_email",
        status: "intended",
        idempotencyKey: randomUUID(),
        request: [],
        result: { mailReplyApproval: draft },
      },
    });
    const reply = {
      kind: "ask" as const,
      text: "Review reply",
      approvalEffectId: effect.id,
      status: "pending" as const,
      mailReply: draft,
      actions: [
        { id: "allow", label: "Send" },
        { id: "deny", label: "Discard" },
      ],
    };
    const card = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: roleId,
        runId: draftRun.id,
        botId: teammate.id,
        role: "bot",
        blocks: [reply],
      }),
    );
    const bindDraft = () =>
      resolve("needs_clarification", { ...pending, clarificationMessageId: card.id });
    await expect(bindDraft()).rejects.toThrow(/clarification draft/i);
    await prisma.message.update({
      where: { id: card.id },
      data: {
        blocks: [
          {
            ...reply,
            mailReply: { ...draft, to: [sender], inReplyTo: { ...draft.inReplyTo, emailId: old } },
          },
        ],
      },
    });
    await expect(bindDraft()).rejects.toThrow(/clarification draft/i);
    await prisma.message.update({
      where: { id: card.id },
      data: { blocks: [{ ...reply, mailReply: { ...draft, to: [sender] } }] },
    });
    await expect(bindDraft()).rejects.toThrow(/clarification draft/i);
    const request = boundDirectApprovalRequest(
      {
        connectorId: "mcp",
        resourceId: sourceId,
        resourceRevision: 1,
        toolName: "native_instantly_reply_to_email",
      },
      { reply_to_uuid: providerMessageId, eaccount: draft.from, to: sender, body_text: draft.body },
      "__rakazoCatalogTool",
    );
    await prisma.externalEffect.update({
      where: { id: effect.id },
      data: { request: request as Prisma.InputJsonValue },
    });
    await bindDraft();
    expect(await outstanding()).toEqual([correctionId]);
    await prisma.externalEffect.update({ where: { id: effect.id }, data: { status: "denied" } });
    expect(await outstanding()).toEqual([correctionId, providerMessageId]);
    const second = await archive("profile", profile);
    expect(await outstanding()).toEqual([correctionId, providerMessageId]);
    expect(
      await run({ operation: "read_mail_disposition", sourceId, providerMessageId }),
    ).toMatchObject({
      disposition: { outcome: "needs_clarification", reason: pending.reason },
    });
    await expect(resolve("needs_clarification", pending)).rejects.toThrow(/receipt/i);
    await expect(resolve("archived", { materialReceiptIds: [second] })).rejects.toThrow(/receipt/i);
    const ids = [first, second].sort();
    const [a, b] = await Promise.all([
      resolve("archived", { materialReceiptIds: ids }),
      resolve("archived", { materialReceiptIds: [...ids].reverse() }),
    ]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({
      outcome: "archived",
      materialReceiptIds: ids,
      providerMessageId,
      sourceId,
    });
    expect(
      await readCandidateMailDisposition(prisma, actor, { roleId, sourceId, providerMessageId }),
    ).toEqual(a);
    expect(
      await readCandidateMailDisposition(prisma, actor, {
        roleId: other,
        sourceId,
        providerMessageId,
      }),
    ).toBeNull();
    await expect(
      resolve("needs_clarification", { ...pending, materialReceiptIds: ids }),
    ).rejects.toThrow(/already/i);
    const noNew = {
      reason: "The correction only confirms the role.",
      providerMessageId: correctionId,
    };
    expect(await resolve("no_new_material", noNew)).toMatchObject({
      outcome: "no_new_material",
      materialReceiptIds: [],
    });
    expect(await outstanding()).toEqual([]);
    await archive("portfolio", portfolio);
    expect(await outstanding()).toEqual([]);
    await archive("resume", cv);
    expect(await outstanding()).toEqual([providerMessageId]);
    const otherCorrectionId = randomUUID();
    const otherCorrection = receipt(
      otherCorrectionId,
      "The recruiter moved the original to another role.",
      "2025-01-07T00:00:00.000Z",
    );
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: other,
      emails: [corrected, otherCorrection],
      observedAt: new Date(),
    });
    const reassigned = await deliverOriginals(other, [otherCorrectionId, providerMessageId]);
    expect(await outstanding()).toEqual([]);
    expect(await reassigned.outstanding()).toEqual([otherCorrectionId, providerMessageId]);
    await expect(resolve("no_new_material", { reason: "No longer mine." })).rejects.toThrow(
      /assigned original/i,
    );
    await expect(
      roleMailDispositionProgress(
        prisma,
        { ...wake.session, sessionId: randomUUID() },
        wake.inputId,
      ),
    ).rejects.toThrow();
  });
  it("files an exact sharing withdrawal in the originating role profile only", async () => {
    const providerMessageId = randomUUID();
    const text = "Please stop sharing my portfolio with this role's hiring manager.";
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId, observedAt: new Date(), emails: [{
        ...receipt(providerMessageId, text, "2025-01-07T00:00:00Z"),
        sender: inlineOwner, providerThreadId: providerMessageId,
      }],
    });
    await deliverOriginals(roleId, [providerMessageId]);
    const args = {
      operation: "archive_material", category: "sharing_permission",
      sharing: { decision:"withdraw", target:{category:"portfolio"} },
      ownerEmail: inlineOwner, sourceId, providerMessageId,
    };
    await expect(run({ ...args, source: { kind: "text", text: "All roles are withdrawn." } })).rejects.toThrow();
    const saved = await run({ ...args, source: { kind: "text", text } });
    const candidateKeys = ["sourced:" + profileKey("erin")];
    const selected = await readCandidateMailMaterials(prisma, actor, { roleId, candidateKeys });
    expect(selected.items).toContainEqual(saved);
    expect(saved).toMatchObject({sharing:{decision:"withdraw",target:{category:"portfolio"}}});
    const separate = await readCandidateMailMaterials(prisma, actor, { roleId: other, candidateKeys });
    expect(separate.items.some(x => x.providerMessageId === providerMessageId)).toBe(false);
  });
  it("files source-backed experience, preserves an unconfirmed PDF and reviews previously filed originals once", async () => {
    const providerMessageId = randomUUID();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId, observedAt: new Date(),
      emails: [{ ...receipt(providerMessageId, "Here are the requested documents.", "2025-04-02T12:00:00Z"), sender: inlineOwner, providerThreadId: providerMessageId }],
    });
    await deliverOriginals(roleId, [providerMessageId]);
    const owner = { ...scope, botId, groupId, runId, sourceId };
    const upload = async (part: string, name: string, mimeType: string, contents: Buffer) => {
      const file = await storeReceivedMailFile({ prisma, artifacts }, owner,
        receivedPart(owner, providerMessageId, part), { name, mimeType }, contents, new AbortController().signal);
      if (!file) throw Error("Test original missing");
      return item("resume", { kind: "attachment", artifactId: file.id }, { providerMessageId, ownerEmail: inlineOwner });
    };
    const source = await upload("1", "resume.txt", "text/plain", Buffer.from(
      "Erin <erin@example.test>\nMS in Biology, Example University.\nResearch associate, Field Labs (2020–2024).\nRNA sequencing\nAtlas Project\nBoard certification\nFluent in French\nPublications\nA Field Atlas, 2021",
    ));
    const profile = { identity: "matched", ownerIdentityQuote: "Erin <erin@example.test>",
      sections: [
        {kind: "education", quotes: ["MS in Biology, Example University."]},
        {kind: "experience", quotes: ["Research associate, Field Labs (2020–2024)."]},
        {kind: "skills", quotes: ["RNA sequencing"]}, {kind: "projects", quotes: ["Atlas Project"]},
        {kind: "certifications", quotes: ["Board certification"]}, {kind: "languages", quotes: ["Fluent in French"]},
        {kind: "other", heading: "Publications", quotes: ["A Field Atlas, 2021"]},
      ] };
    const legacy = await run(source) as { materialReceiptId: string };
    const selection = {action: "review_resume" as const, roleId, candidateKey: "sourced:" + profileKey("erin"), materialReceiptId:legacy.materialReceiptId};
    const authorize = (threadId: string, review: typeof selection) =>
      prisma.$transaction(tx => authorizeResumeReview(tx, actor, threadId, review));
    await authorize(roleId, selection);
    await expect(authorize(other, selection)).rejects.toThrow();
    await expect(authorize(roleId, {...selection, roleId:other})).rejects.toThrow();
    await expect(authorize(roleId, {...selection, candidateKey:"sourced:" + profileKey("robin")})).rejects.toThrow();
    await expect(authorize(roleId, {...selection, materialReceiptId:randomUUID()})).rejects.toThrow();
    const list = () => run({ operation: "list_materials", candidateKeys: ["sourced:" + profileKey("erin")] });
    const oldProfile = {identity: "matched", ownerIdentityQuote: profile.ownerIdentityQuote,
      education: profile.sections[0]!.quotes, experience: profile.sections[1]!.quotes};
    const old = await prisma.externalEffect.findUniqueOrThrow({where:{id:legacy.materialReceiptId}});
    await prisma.externalEffect.update({where:{id:old.id},data:{
      request:{...source, resumeProfile:oldProfile}, result:{...old.result as object,resumeProfile:oldProfile},
    }});
    expect(await list()).toMatchObject({
      resumeProfileInputSchema: {properties:{sections:{type:"array",items:{oneOf:expect.arrayContaining([
        expect.objectContaining({required:["kind","quotes"],properties:expect.objectContaining({quotes:expect.objectContaining({type:"array"})})}),
      ])}}}},
      resumesToReview: expect.arrayContaining([
      { materialReceiptId: legacy.materialReceiptId, archiveInput: {...source, reviewReceiptId:legacy.materialReceiptId} },
    ]) });
    const review = {...source, reviewReceiptId:legacy.materialReceiptId};
    await expect(run({...review, reviewReceiptId:randomUUID(), resumeProfile:profile})).rejects.toThrow();
    await Promise.all([
      run({...review, resumeProfile:profile}),
      run({...review, resumeProfile:profile}),
    ]).then(results => expect(results.map(r => (r as {materialReceiptId:string}).materialReceiptId))
      .toEqual([legacy.materialReceiptId, legacy.materialReceiptId]));
    await expect(run({ ...review, resumeProfile: { ...profile, sections:[{kind:"skills",quotes:["RNA sequencing","Invented skill"]}] } }))
      .rejects.toThrow("resumeProfile.sections[0].quotes[1]");
    await expect(run({ ...review, resumeProfile: { ...profile, sections:[{kind:"other",heading:"Invented heading",quotes:["A Field Atlas, 2021"]}] } })).rejects.toThrow("resumeProfile.sections[0].heading");
    const filed = await run({ ...review, resumeProfile: profile }) as { materialReceiptId: string };
    expect(filed.materialReceiptId).toBe(legacy.materialReceiptId);
    expect(await run({ ...review, resumeProfile: profile })).toMatchObject({ materialReceiptId: filed.materialReceiptId });
    const reviewed = await list() as { resumesToReview?: Array<{ materialReceiptId: string }>; items: Array<{ resumeProfile?: unknown }> };
    expect(reviewed.resumesToReview?.some((r) => r.materialReceiptId === legacy.materialReceiptId) ?? false).toBe(false);
    expect(reviewed.items.filter((r) => r.resumeProfile)).toContainEqual(expect.objectContaining({resumeProfile: profile}));

    const pdf = await readFile(new URL("../../../infra/acceptance/fixtures/cases/handoff-resume.pdf", import.meta.url));
    const mismatch = await upload("2", "applicant.pdf", "application/pdf", pdf);
    await expect(run({...mismatch, resumeProfile:{identity:"unconfirmed",sections:[]}})).resolves.toMatchObject({
      resumeProfile:{identity:"unconfirmed",sections:[]},
    });
    const quoted = { sections: [{kind:"experience",quotes:["Led usability research and design validation."]}] };
    await expect(run({ ...mismatch, resumeProfile: { ...quoted, identity: "matched", ownerIdentityQuote: "Morgan Lane" } }))
      .rejects.toThrow(/identity unconfirmed/i);
    await expect(run({ ...mismatch, resumeProfile: { ...quoted, identity: "unconfirmed" } }))
      .resolves.toMatchObject({ resumeProfile: { ...quoted, identity: "unconfirmed" } });
  });

  it("copies the complete selected résumé directly from its original, keeping the contact and negotiation separate", async () => {
    const providerMessageId = randomUUID();
    const first = "Platform engineer with five years of experience.";
    const last = "- Improved the on-call process.";
    const middle = "- Built deployment templates. ".repeat(90);
    const resume = [first, "", middle, "- Managed Kubernetes.", last].join("\r\n");
    const text = `Preferred contact: ${inlineOwner}\r\nRésumé: ${resume} Could we discuss timing?`;
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [
        {
          ...receipt(providerMessageId, text, "2025-01-07T00:00:00Z"),
          sender: inlineOwner,
          providerThreadId: providerMessageId,
        },
      ],
    });
    await deliverOriginals(roleId, [providerMessageId]);
    const make = (source: Record<string, unknown>) => ({
      operation: "archive_material",
      category: "resume",
      ownerEmail: inlineOwner,
      currentResume: true,
      sourceId,
      providerMessageId,
      source,
    });
    await expect(run(make({ kind: "text", text: first }))).rejects.toThrow(/range/i);
    await expect(
      run(make({ kind: "text_range", startText: "templates", endText: last })),
    ).rejects.toThrow(/unique/i);
    const archived = await run(make({ kind: "text_range", startText: first, endText: last }));
    const contact = await run(
      item(
        "contact",
        { kind: "text", text: inlineOwner },
        { providerMessageId, ownerEmail: inlineOwner, preferredContact: true, channel: "email" },
      ),
    );
    const result = await readCandidateMailMaterials(prisma, actor, {
      roleId,
      candidateKeys: ["sourced:" + profileKey("erin")],
    });
    expect(result.items.filter((x) => x.providerMessageId === providerMessageId)).toEqual(
      expect.arrayContaining([archived, contact]),
    );
    expect(archived).toMatchObject({ currentResume: true, source: { kind: "text", text: resume } });
  });
});
