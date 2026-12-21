import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { GlobalRecruitingInboxOutputSchema, inboxThreadKey } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT, noReplyDueAt } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerHeldOpenQuestions, heldOpenQuestions } from "../conversations/closed-asks.js";
import { createDb } from "../../db/src/client.js";
import { createThreadMessageInTransaction } from "../../db/src/messages.js";
import {
  indexRecruitingInboxBatch,
  projectRecruitingInboxMessages,
  readGlobalRecruitingInbox,
  readGlobalRecruitingInboxSummary,
  readObservedRoleMail,
} from "./recruiting-global-inbox.js";
import { markRecruitingInbox, markRecruitingThreadHandled } from "./recruiting-inbox.js";
import { applyOutreachStatusToReminders } from "../outreach/recruiting-outreach-people.js";
import { createRecruitingReminder } from "../roles/recruiting-reminders.js";
import { setRecruitingCandidateFocus } from "../candidates/recruiting-candidate-focus.js";
import { clearRecruitingFailedSend, readRecruitingToday } from "../roles/recruiting-today.js";

const url = process.env.INBOX_TEST_DATABASE_URL;
const suite = url ? describe.sequential : describe.skip;
suite("stored global Inbox projection", () => {
  const db = createDb(url!);
  const prisma = db.prisma;
  const suffix = randomUUID();
  const actors = ["first", "other"].map((name) => ({
    userId: `inbox-${name}-${suffix}`,
    spaceId: `inbox-space-${name}-${suffix}`,
    email: `${name}-${suffix}@example.test`,
    isDeploymentOwner: false,
  }));
  const actor = actors[0]!;
  const roleId = actor.userId;
  const message = (
    id: string,
    extra: Partial<RecruitingCorrespondence["emails"][number]> = {},
  ): RecruitingCorrespondence["emails"][number] => ({
    id,
    sourceId: "source",
    sourceName: "Work mail",
    providerMessageId: id,
    providerThreadId: id,
    eaccount: "host@example.test",
    campaignId: null,
    savedRead: null,
    direction: "received",
    sender: "candidate@example.test",
    recipients: ["host@example.test"],
    subject: `Subject ${id}`,
    body: `Full ${id} needleHiddenWord`,
    snippet: false,
    date: "2026-10-01T10:00:00Z",
    url: null,
    ...extra,
  });
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.hostname !== "127.0.0.1" || !parsed.pathname.startsWith("/rakazo_a2_rls_inbox"))
      throw new Error("Requires isolated local Inbox fixture database");
    for (const a of actors) {
      await prisma.user.create({ data: { id: a.userId, name: "Synthetic", email: a.email } });
      await prisma.organization.create({
        data: { id: a.spaceId, name: "Synthetic", slug: a.spaceId, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id: a.spaceId, organizationId: a.spaceId, name: "Synthetic" },
      });
      await prisma.member.create({
        data: {
          id: a.userId,
          organizationId: a.spaceId,
          userId: a.userId,
          role: "member",
          createdAt: new Date(),
        },
      });
      await prisma.bot.create({
        data: {
          id: a.userId,
          userId: a.userId,
          spaceId: a.spaceId,
          name: "Synthetic",
          color: "blue",
        },
      });
      await prisma.thread.create({
        data: { id: a.userId, userId: a.userId, spaceId: a.spaceId, botId: a.userId },
      });
      await prisma.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: {
            id: a.userId,
            userId: a.userId,
            spaceId: a.spaceId,
            sourceThreadId: a.userId,
            title: "Synthetic role",
            revision: 1,
            currentRevisionId: a.userId,
          },
        });
        await tx.recruitingRoleRevision.create({
          data: {
            id: a.userId,
            roleId: a.userId,
            revision: 1,
            sourceRefs: [],
            criteria: [],
            preferences: [],
            definitionQuestions: [],
          },
        });
        await tx.thread.update({
          where: { id: a.userId },
          data: { activeRecruitingRoleId: a.userId },
        });
      });
    }
  });
  afterAll(async () => {
    for (const a of actors) {
      await prisma.organization.deleteMany({ where: { id: a.spaceId } });
      await prisma.user.deleteMany({ where: { id: a.userId } });
    }
    await prisma.$disconnect();
    await db.pool.end();
  });
  const read = (
    input: Partial<Parameters<typeof readGlobalRecruitingInbox>[2]> = {},
    a: Actor = actor,
  ) => readGlobalRecruitingInbox(prisma, a, { limit: 50, ...input });
  it("releases the summary connection before rechecking the recruiter's session", async () => {
    const only = createDb(url!, { poolMax: 1 });
    const checks: boolean[] = [];
    try {
      await readGlobalRecruitingInboxSummary(only.prisma, actor, async () => {
        const result = await only.pool.query("SELECT true AS authorized");
        checks.push(result.rows[0].authorized);
      });
      expect(checks).toEqual([true, true]);
    } finally {
      await only.prisma.$disconnect();
      await only.pool.end();
    }
  });

  it("shows the full sent and received mail of the active role only to the owning reader", async () => {
    const source = "role-mail-source";
    const original = message("first-contact", {
      sourceId: source,
      direction: "sent",
      body: "Original invitation",
    });
    const reply = message("candidate-reply", {
      sourceId: source,
      body: "Here is my CV",
      providerThreadId: original.providerThreadId,
      date: "2026-10-02T10:00:00Z",
      attachments: [{ id: "original-cv", name: "cv.txt", mimeType: "text/plain", size: 20 }],
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [original, reply],
      observedAt: new Date(),
    });
    const scope = { roleId, threadId: actor.userId, sourceIds: [source], limit: 10 };
    expect((await readObservedRoleMail(prisma, actor, scope)).map((r) => r.email)).toEqual([
      reply,
      original,
    ]);
    expect(
      (await readObservedRoleMail(prisma, actor, { ...scope, limit: 1 })).map((r) => r.email.id),
    ).toEqual([reply.id]);
    expect(await readObservedRoleMail(prisma, actors[1]!, scope)).toEqual([]);
    expect(
      await readObservedRoleMail(prisma, actor, { ...scope, threadId: actors[1]!.userId }),
    ).toEqual([]);
    expect(
      await readObservedRoleMail(prisma, actor, { ...scope, sourceIds: ["unrelated"] }),
    ).toEqual([]);
  });
  it("attaches only the approved immutable file delivered with each historical sent Gmail original", async () => {
    const owner = { spaceId: actor.spaceId, userId: actor.userId };
    const server = await prisma.mcpServer.create({
      data: {
        ...owner,
        slug: "gmail-files",
        name: "Gmail",
        transport: "streamable_http",
        endpoint: GMAIL_MCP_ENDPOINT,
      },
    });
    const run = await prisma.run.create({
      data: {
        ...owner,
        threadId: roleId,
        botId: roleId,
        trigger: "user",
        status: "completed",
        initialRecruitingRoleRevisionId: roleId,
      },
    });
    const files = await Promise.all(
      [1, 2].map((version) =>
        prisma.artifact.create({
          data: {
            ...owner,
            botId: roleId,
            name: "Original.pdf",
            version,
            size: 20 + version,
            mimeType: "application/pdf",
            hash: createHash("sha256").update(String(version)).digest("hex"),
            storageKey: randomUUID(),
          },
        }),
      ),
    );
    const descriptor = ({ id, hash, size, version, name }: (typeof files)[number]) => ({
      id,
      hash,
      size,
      version,
      name,
    });
    const cardFile = ({ id, size, name, mimeType }: (typeof files)[number]) => ({
      kind: "file",
      artifactId: id,
      size,
      name,
      mimeType,
    });
    const mailbox = "owner@example.test";
    const sent = files.map((file, i) =>
      message(`sent-file-${i}`, {
        sourceId: server.id,
        direction: "sent",
        sender: mailbox,
        eaccount: mailbox,
        recipients: [`candidate-${i}@example.test`],
        body: "Please see the attached role.",
      }),
    );
    const request = {
      mailbox,
      notSent: [],
      emails: sent.map((mail, i) => ({
        to: mail.recipients,
        subject: mail.subject,
        body: mail.body,
        attachmentArtifactId: files[i]!.id,
      })),
      attachments: Object.fromEntries(
        sent.map((mail, i) => [mail.recipients[0]!, descriptor(files[i]!)]),
      ),
    };
    const deliveries = sent.map((mail, i) => ({
      to: mail.recipients[0]!,
      status: "sent",
      result: {
        structuredContent: {
          to: mail.recipients[0]!,
          from: mailbox,
          sent: true,
          subject: mail.subject,
          threadId: mail.providerThreadId,
          messageId: mail.providerMessageId,
          attachment: descriptor(files[i]!),
        },
      },
    }));
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "mcp__gmail-files__send_message",
        idempotencyKey: randomUUID(),
        status: "completed",
        request,
        result: { emails: deliveries },
      },
    });
    const ask = { kind: "ask", status: "answered", answer: "allow", approvalEffectId: effect.id };
    const card = await prisma.message.create({
      data: {
        threadId: roleId,
        runId: run.id,
        botId: roleId,
        role: "bot",
        seq: 200,
        blocks: [ask, ...files.map(cardFile)],
      },
    });
    const decision = {
      messageId: card.id,
      effectId: effect.id,
      answer: "allow",
      answeredByUserId: actor.userId,
    };
    const press = await prisma.event.create({
      data: {
        threadId: roleId,
        spaceId: actor.spaceId,
        botId: roleId,
        runId: run.id,
        type: "effect.approval.answered",
        seq: 200,
        payload: decision,
      },
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: sent,
      observedAt: new Date(),
    });
    const scope = { roleId, threadId: roleId, sourceIds: [server.id], limit: 10 };
    async function attachments() {
      const rows = await readObservedRoleMail(prisma, actor, scope);
      return sent.map(
        (mail) =>
          rows.find((row) => row.email.id === mail.id)?.email.attachments?.map((file) => file.id) ??
          [],
      );
    }
    const [first, second] = files;
    await prisma.run.update({
      where: { id: run.id },
      data: { initialRecruitingRoleRevisionId: actors[1]!.userId },
    });
    expect(await attachments()).toEqual([[], []]);
    await prisma.run.update({
      where: { id: run.id },
      data: { initialRecruitingRoleRevisionId: roleId },
    });
    expect(await attachments()).toEqual([[first!.id], [second!.id]]);
    const exact = await read({
      thread: {
        roleId,
        emailId: sent[0]!.providerMessageId!,
        key: inboxThreadKey({
          sourceId: server.id,
          organizationId: null,
          mailbox,
          threadId: sent[0]!.providerThreadId!,
        }),
      },
    });
    expect(exact.items[0]?.email.attachments).toEqual([
      { id: first!.id, size: first!.size, name: first!.name, mimeType: first!.mimeType },
    ]);
    expect(await readObservedRoleMail(prisma, actors[1]!, scope)).toEqual([]);
    await prisma.event.update({
      where: { id: press.id },
      data: { payload: { ...decision, answeredByUserId: actors[1]!.userId } },
    });
    expect(await attachments()).toEqual([[], []]);
    await prisma.event.update({ where: { id: press.id }, data: { payload: decision } });
    await prisma.message.update({
      where: { id: card.id },
      data: { blocks: [{ ...ask, answer: "deny" }, ...files.map(cardFile)] },
    });
    expect(await attachments()).toEqual([[], []]);
    await prisma.message.update({
      where: { id: card.id },
      data: { blocks: [ask, ...files.map(cardFile)] },
    });
    for (const mismatch of [
      { from: "other@example.test" },
      { messageId: "other-message" },
      { threadId: "other-thread" },
      { to: sent[1]!.recipients[0] },
      { attachment: descriptor(second!) },
    ]) {
      const changed = {
        ...deliveries[0]!,
        result: { structuredContent: { ...deliveries[0]!.result.structuredContent, ...mismatch } },
      };
      await prisma.externalEffect.update({
        where: { id: effect.id },
        data: { result: { emails: [changed, deliveries[1]!] } },
      });
      expect(await attachments()).toEqual([[], [second!.id]]);
    }
    await prisma.externalEffect.update({
      where: { id: effect.id },
      data: { result: { emails: deliveries } },
    });
    await prisma.artifact.update({ where: { id: first!.id }, data: { hash: second!.hash } });
    expect(await attachments()).toEqual([[], [second!.id]]);
    await prisma.externalEffect.update({
      where: { id: effect.id },
      data: { result: { emails: [] } },
    });
    expect(await attachments()).toEqual([[], []]);
    await prisma.artifact.update({ where: { id: first!.id }, data: { hash: first!.hash } });
    await prisma.externalEffect.update({
      where: { id: effect.id },
      data: { result: { emails: deliveries } },
    });
    const indexed = { id: "second-indexed-file", name: "Details.csv", size: 42, mimeType: "text/csv" };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [{ ...sent[0]!, attachments: [indexed] }],
    });
    expect(await attachments()).toEqual([[first!.id, indexed.id].sort(), [second!.id]]);
  });
  it("returns the saved thread mailbox and direction after a sparse reread of the same original", async () => {
    const source = "scope-from-index";
    const original = message("sparse-reply", {
      sourceId: source,
      providerThreadId: "known-thread",
      body: "Sparse reread of the role correspondence",
    });
    const { direction, eaccount, ...sparse } = original;
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [original],
      observedAt: new Date("2026-10-01"),
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [sparse],
      observedAt: new Date("2026-10-02"),
    });
    const thread = {
      sourceId: source,
      organizationId: null,
      mailbox: eaccount!,
      threadId: original.providerThreadId!,
    };
    const stored = await prisma.recruitingInboxMessage.findFirstOrThrow({
      where: { roleId, sourceId: source, sourceKind: "observed" },
    });
    expect(stored.email).toHaveProperty("eaccount", eaccount);
    const role = await readObservedRoleMail(prisma, actor, {
      roleId,
      threadId: actor.userId,
      sourceIds: [source],
      limit: 10,
    });
    const account = await read({ thread: { roleId, key: inboxThreadKey(thread) } });
    expect(role.map((r) => r.email)).toEqual([original]);
    expect(account.items.map((r) => r.email)).toEqual([original]);
  });
  it("preserves complete bodies and attachments after a later partial observation, with bounded search", async () => {
    const full = message("retained", {
      attachments: [{ id: "file", name: "resume.pdf", mimeType: "application/pdf", size: 40 }],
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [full],
      observedAt: new Date("2026-10-02T00:00:00Z"),
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [
        {
          ...full,
          body: "Preview",
          snippet: true,
          attachments: [{ ...full.attachments![0]!, name: "corrected-resume.pdf" }],
        },
      ],
      observedAt: new Date("2026-10-03T00:00:00Z"),
    });
    const page = await read({ query: "needleHiddenWord" });
    expect(page.items).toHaveLength(1);
    const detail = await read({ thread: { roleId, key: page.items[0]!.key } });
    expect(detail.items[0]?.email.body).toBe(full.body);
    expect(detail.items[0]?.email.attachments).toEqual([
      { ...full.attachments![0]!, name: "corrected-resume.pdf" },
    ]);
    expect(detail.items[0]?.email.snippet).toBe(false);
  });
  it("lists an HTML body by what it says and keeps the exact body for the open thread", async () => {
    const html = message("html-body", {
      body: `<!DOCTYPE html><html><head><title>Re: Role</title></head><body><div>Hi Avery,</div><div><br /></div><div>htmlNeedle ${"x".repeat(400)}</div></body></html>`,
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [html],
      observedAt: new Date("2026-10-02T00:00:00Z"),
    });
    const page = await read({ query: "htmlNeedle" });
    expect(page.items[0]?.email.body.startsWith("Hi Avery,")).toBe(true);
    expect(page.items[0]?.email.body).not.toContain("<");
    expect(page.items[0]?.email.snippet).toBe(true);
    const detail = await read({ thread: { roleId, key: page.items[0]!.key } });
    expect(detail.items[0]?.email.body).toBe(html.body);
  });
  it("retains original attachments from older observations without downgrading newer content or descriptors", async () => {
    for (const duplicate of [false, true]) {
      const id = `out-of-order-${duplicate}`;
      const newer = message(id, {
        body: "Newest retained canonical body",
        date: "2026-10-04T00:00:00Z",
        ...(duplicate
          ? {
              attachments: [
                { id: "shared", name: "newer.pdf", mimeType: "application/pdf", size: 20 },
              ],
            }
          : {}),
      });
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        emails: [newer],
        observedAt: new Date("2026-10-05T00:00:00Z"),
      });
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        emails: [
          {
            ...newer,
            body: "Older obsolete body",
            date: "2026-10-01T00:00:00Z",
            attachments: [
              { id: "original", name: "original.pdf", mimeType: "application/pdf", size: 10 },
              ...(duplicate
                ? [{ id: "shared", name: "older.pdf", mimeType: "application/pdf", size: 5 }]
                : []),
            ],
          },
        ],
        observedAt: new Date("2026-10-02T00:00:00Z"),
      });
      const row = (await read({ query: `Subject ${id}` })).items[0]!;
      expect(row.email.body).toBe(newer.body);
      expect(row.email.date).toBe(newer.date);
      expect(row.email.attachments?.find((file) => file.id === "original")?.name).toBe(
        "original.pdf",
      );
      if (duplicate)
        expect(row.email.attachments?.find((file) => file.id === "shared")?.name).toBe("newer.pdf");
      const retained = await prisma.recruitingInboxMessage.findFirstOrThrow({
        where: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          email: { path: ["id"], equals: id },
        },
      });
      expect(retained.observedAt.toISOString()).toBe("2026-10-05T00:00:00.000Z");
      expect(retained.searchText).toContain(newer.body);
      expect(retained.searchText).not.toContain("Older obsolete body");
    }
  });
  it("names each CRM row's saved person from one read, matching source, organization and candidate", async () => {
    const server = await prisma.mcpServer.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        slug: `inbox-crm-${suffix}`,
        name: "Synthetic CRM",
        transport: "http",
      },
    });
    const id = (n: number) => `00000000-0000-4000-8000-00000000010${n}`;
    const [orgA, orgB, saved, archived, missing] = [id(1), id(2), id(3), id(4), id(5)];
    const scope = { spaceId: actor.spaceId, userId: actor.userId, mcpServerId: server.id };
    const contact = (
      organizationId: string,
      crmCandidateId: string,
      name: string,
      archivedAt?: Date,
    ) =>
      prisma.recruitingCrmContact.create({
        data: {
          ...scope,
          organizationId,
          crmCandidateId,
          name,
          contactStatus: "unknown",
          outreachStatus: "unknown",
          clientLabel: "Client",
          roleLabel: "Role",
          syncedAt: new Date(),
          ...(archivedAt ? { archivedAt } : {}),
        },
      });
    await contact(orgA, saved, "Saved person");
    await contact(orgB, saved, "Other organization person");
    await contact(orgA, archived, "Archived person", new Date());
    const crm = (organizationId: string, candidateId: string) => ({
      organizationId,
      serverRevision: 1,
      crmRoleId: "00000000-0000-4000-8000-000000000109",
      candidateId,
      threadId: `crm-${organizationId}-${candidateId}`,
      direction: "received" as const,
    });
    const rows = [
      ["crm-saved", server.id, crm(orgA, saved)],
      ["crm-other-org", server.id, crm(orgB, saved)],
      ["crm-archived", server.id, crm(orgA, archived)],
      ["crm-missing", server.id, crm(orgA, missing)],
      ["crm-other-source", "other-source", crm(orgA, saved)],
    ] as const;
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date("2026-10-06T00:00:00Z"),
      emails: rows.map(([id, sourceId, identity]) =>
        message(id, { sourceId, crm: identity, body: `crmPersonNeedle ${id}` }),
      ),
    });
    const page = await read({ query: "crmPersonNeedle" });
    const named = Object.fromEntries(
      page.items.map((row) => [row.email.providerMessageId, row.person?.name ?? null]),
    );
    expect(named).toEqual({
      "crm-saved": "Saved person",
      "crm-other-org": "Other organization person",
      "crm-archived": null,
      "crm-missing": null,
      "crm-other-source": null,
    });
  });
  it("keeps equal campaign/message IDs in different sources and organizations separate", async () => {
    const base = message("collision", {
      campaignId: "same-campaign",
      providerMessageId: "same-message",
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [
        ...["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"].map(
          (organizationId, index) => ({
            ...base,
            crm: {
              organizationId,
              serverRevision: 1,
              crmRoleId: "00000000-0000-4000-8000-000000000003",
              candidateId: "00000000-0000-4000-8000-000000000004",
              threadId: "collision",
              direction: "received" as const,
            },
            attachments: [
              {
                id: `org-file-${index}`,
                name: `organization-${index}.pdf`,
                mimeType: "application/pdf",
                size: 10,
              },
            ],
          }),
        ),
        base,
        {
          ...base,
          sourceId: "other-source",
          attachments: [
            { id: "other-file", name: "other.pdf", mimeType: "application/pdf", size: 10 },
          ],
        },
      ],
      observedAt: new Date("2026-10-04T00:00:00Z"),
    });
    const page = await read({ query: "collision" });
    expect(page.items).toHaveLength(4);
    for (const [index, org] of [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ].entries()) {
      expect(
        page.items
          .find((row) => row.email.crm?.organizationId === org)
          ?.email.attachments?.map((file) => file.id),
      ).toEqual([`org-file-${index}`]);
    }
    expect(
      page.items.find((row) => row.email.sourceId === "source" && !row.email.crm)?.email
        .attachments,
    ).toBeUndefined();
  });
  it("searches outbound text within an incoming thread while keeping its incoming card, and lists sent-only threads", async () => {
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [
        message("search-incoming", {
          providerThreadId: "search-conversation",
          body: "Incoming reply",
        }),
        message("search-outbound", {
          providerThreadId: "search-conversation",
          direction: "sent",
          body: "outboundUniqueNeedle",
          date: "2026-10-02T00:00:00Z",
        }),
        message("search-sent-only", { direction: "sent", body: "outboundUniqueNeedle" }),
      ],
    });
    const page = await read({ query: "outboundUniqueNeedle" });
    expect(page.items.map((row) => row.email.id).sort()).toEqual([
      "search-incoming",
      "search-sent-only",
    ]);
    expect(page.items.find((row) => row.email.id === "search-incoming")?.email.body).toBe(
      "Incoming reply",
    );
    // A sent email nobody has answered is in the list, but never counts as unread.
    expect(
      (await read({ query: "outboundUniqueNeedle", unreadOnly: true })).items.map(
        (row) => row.email.id,
      ),
    ).not.toContain("search-sent-only");
  });
  it("splits threads by who wrote last: the person (needs a reply) or us (awaiting one)", async () => {
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [
        message("state-ours", {
          providerThreadId: "state-a",
          direction: "sent",
          body: "stateNeedle",
        }),
        message("state-theirs", {
          providerThreadId: "state-a",
          body: "stateNeedle",
          date: "2026-10-02T00:00:00Z",
        }),
        message("state-reply", {
          providerThreadId: "state-b",
          body: "stateNeedle",
          date: "2026-10-01T00:00:00Z",
        }),
        message("state-answered", {
          providerThreadId: "state-b",
          direction: "sent",
          body: "stateNeedle",
          date: "2026-10-03T00:00:00Z",
        }),
        message("state-unanswered", { direction: "sent", body: "stateNeedle" }),
      ],
    });
    const ids = async (state: "needs_reply" | "awaiting") =>
      (await read({ query: "stateNeedle", state })).items.map((row) => row.email.id).sort();
    expect(await ids("needs_reply")).toEqual(["state-theirs"]);
    // Threads list their latest incoming message; a sent-only thread lists its sent email.
    expect(await ids("awaiting")).toEqual(["state-reply", "state-unanswered"]);
  });
  it("filters threads by what the mail service says about their person, and lists people not yet emailed as queued", async () => {
    const owner = { spaceId: actor.spaceId, userId: actor.userId };
    const server = await prisma.mcpServer.create({
      data: { ...owner, slug: "outreach-tabs", name: "Mail", transport: "streamable_http", endpoint: "https://mail.example.test/mcp" },
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      observedAt: new Date(),
      emails: [
        message("tab-keen", { providerThreadId: "tab-a", sender: "Keen Person <keen@example.test>", body: "tabNeedle" }),
        message("tab-keen-ours", { providerThreadId: "tab-a", direction: "sent", recipients: ["keen@example.test"], body: "tabNeedle", date: "2026-10-02T00:00:00Z" }),
        message("tab-later", { providerThreadId: "tab-b", direction: "sent", recipients: ["later@example.test"], body: "tabNeedle" }),
        message("tab-other", { providerThreadId: "tab-c", sender: "other@example.test", body: "tabNeedle" }),
      ],
    });
    const person = (email: string, status: string, interest: number | null, nextAt: Date | null = null) =>
      ({ ...owner, mcpServerId: server.id, campaignId: "tabs", email, roleId, status, interest, nextAt, observedAt: new Date() });
    await prisma.recruitingOutreachPerson.createMany({
      data: [
        person("keen@example.test", "replied", 1),
        person("later@example.test", "sent", null, new Date(Date.now() + 86_400_000)),
        person("other@example.test", "replied", -1),
        person("queued@example.test", "waiting", null, new Date("2030-01-01T09:00:00Z")),
      ],
    });
    const ids = async (state: "scheduled" | "interested") =>
      (await read({ query: "tabNeedle", state })).items.map((row) => row.email.id).sort();
    expect(await ids("interested")).toEqual(["tab-keen"]);
    expect(await ids("scheduled")).toEqual(["tab-later"]);
    const scheduled = await read({ state: "scheduled" });
    expect(scheduled.queued).toEqual([
      { roleId, email: "queued@example.test", nextAt: "2030-01-01T09:00:00.000Z" },
    ]);
    expect((await read({ state: "interested" })).queued).toBeUndefined();
    expect((await read({ state: "scheduled" }, actors[1]!)).queued).toEqual([]);
  });
  it("never returns another owner or space, and rolls back a projection whose authorization was revoked", async () => {
    expect((await read({}, actors[1]!)).items).toEqual([]);
    expect((await read({}, { ...actor, spaceId: actors[1]!.spaceId })).items).toEqual([]);
    await expect(
      projectRecruitingInboxMessages(
        prisma,
        actor,
        { roleId, emails: [message("revoked")], observedAt: new Date() },
        async () => {
          throw new Error("revoked");
        },
      ),
    ).rejects.toThrow("revoked");
    expect((await read({ query: "Subject revoked" })).items).toEqual([]);
  });
  it("treats an owned role with nothing to backfill, and no role at all, as a complete index", async () => {
    const other = actors[1]!;
    // A new recruiter's role has no imported history or CRM mail: nothing is still loading.
    expect((await readGlobalRecruitingInboxSummary(prisma, other)).coverage).toMatchObject({
      importsComplete: true,
      crmComplete: true,
      providerComplete: false,
    });
    await prisma.recruitingRole.update({
      where: { id: other.userId },
      data: { archivedAt: new Date() },
    });
    try {
      const empty = await read({}, other);
      expect(empty.items).toEqual([]);
      expect(empty.coverage).toMatchObject({
        importsComplete: true,
        crmComplete: true,
        providerComplete: false,
      });
      expect((await readGlobalRecruitingInboxSummary(prisma, other)).coverage).toMatchObject({
        importsComplete: true,
        crmComplete: true,
      });
      expect(
        await prisma.recruitingInboxInitialization.findUnique({
          where: { userId_spaceId: { userId: other.userId, spaceId: other.spaceId } },
        }),
      ).toBeNull();
    } finally {
      await prisma.recruitingRole.update({
        where: { id: other.userId },
        data: { archivedAt: null },
      });
    }
  });
  it("backfills bounded import receipts and applies the latest exact correction across pages", async () => {
    await prisma.run.create({
      data: {
        id: roleId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        threadId: roleId,
        botId: roleId,
        status: "completed",
        trigger: "tool_background",
        initialRecruitingRoleRevisionId: roleId,
      },
    });
    for (const [index, emails] of [
      Array.from({ length: 501 }, (_, i) => message(`import-${i}`, { body: `Original ${i}` })),
      [
        message("import-0", {
          body: "Corrected original",
          attachments: [
            { id: "corrected-file", name: "correct.pdf", mimeType: "application/pdf", size: 1 },
          ],
        }),
      ],
    ].entries()) {
      await prisma.externalEffect.create({
        data: {
          id: `receipt-${index}-${suffix}`,
          spaceId: actor.spaceId,
          runId: roleId,
          kind: "recruiting_history_import",
          status: "completed",
          idempotencyKey: `receipt-${index}-${suffix}`,
          createdAt: new Date(`2026-10-0${index + 5}T00:00:00Z`),
          request: { roleId },
          result: {
            version: 1,
            roleId,
            sourceSha256: "a".repeat(64),
            importedAt: "2026-10-01T00:00:00Z",
            emails,
            events: [],
            contacts: [],
          },
        },
      });
    }
    expect((await read()).coverage.importsComplete).toBe(false);
    expect(await indexRecruitingInboxBatch(prisma, actor)).toMatchObject({
      importsComplete: false,
    });
    const during = await read({ limit: 10 });
    expect(during.nextCursor).not.toBeNull();
    expect(during.coverage.importsComplete).toBe(false);
    expect(await indexRecruitingInboxBatch(prisma, actor)).toMatchObject({ importsComplete: true });
    const complete = await read({ query: "Corrected original" });
    expect(complete.coverage.importsComplete).toBe(true);
    expect(complete.items).toHaveLength(1);
    expect(complete.items[0]?.email.imported).toBe(true);
    expect(complete.items[0]?.email.attachments?.[0]?.id).toBe("corrected-file");
    const first = await read({ limit: 10 });
    const second = await read({ limit: 10, cursor: first.nextCursor! });
    expect(new Set([...first.items, ...second.items].map((row) => row.key)).size).toBe(20);
  });
  async function savedInboxProfile(caseId: string) {
    const run = await prisma.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: roleId,
        threadId: roleId,
        trigger: "user",
        status: "completed",
      },
    });
    const candidateKey = `linkedin:/in/synthetic-inbox-${caseId}`;
    const effectId = `candidate-page-${caseId}-${suffix}`;
    const artifactId = `candidate-artifact-${caseId}-${suffix}`;
    await prisma.artifact.create({
      data: {
        id: artifactId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        name: "Synthetic Reviewer rows",
        mimeType: "application/json",
        size: 1,
        hash: "b".repeat(64),
        storageKey: artifactId,
      },
    });
    await prisma.externalEffect.create({
      data: {
        id: effectId,
        spaceId: actor.spaceId,
        runId: run.id,
        kind: "recruiting_research",
        status: "completed",
        idempotencyKey: effectId,
        request: { operation: "save_grades" },
      },
    });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId,
        roleId,
        roleRevisionId: roleId,
        artifactId,
        artifactHash: "b".repeat(64),
        observedAt: new Date("2026-10-07T00:00:00Z"),
        rowCount: 1,
      },
    });
    // A retired Reviewer may have filled these columns before the original search was indexed.
    await prisma.recruitingCandidate.create({
      data: {
        roleId,
        candidateKey,
        shortlisted: true,
        shortlistedAt: new Date("2026-10-07T00:00:00Z"),
        grade: "Uncertain",
        gradedPageId: effectId,
      },
    });
    await prisma.recruitingCandidateOccurrence.create({
      data: {
        pageId: effectId,
        rowIndex: 0,
        roleId,
        candidateKey,
        name: "Exact Saved Person",
        title: "Platform Engineer",
        location: "Remote",
        linkedinUrl: `https://www.linkedin.com/in/synthetic-inbox-${caseId}`,
        issues: [],
        matchFields: { match_tier: "Uncertain", match_score: 12 },
      },
    });
    for (const owner of actors)
      await prisma.recruitingSavedProfile.create({
        data: {
          spaceId: owner.spaceId,
          ownerUserId: owner.userId,
          personKey: candidateKey,
          provider: "Synthetic saved profile",
          sourceEffectId: effectId,
          fetchedAt: new Date("2026-10-07T00:00:00Z"),
          profile: {
            headline: owner === actor ? "Saved headline" : "PRIVATE FOREIGN PROFILE",
            profileImageUrl:
              owner === actor
                ? "https://assets.example.test/owned-avatar.png"
                : "https://assets.example.test/foreign-avatar.png",
            experience: [
              {
                company_name: owner === actor ? "Owned Company" : "Foreign Company",
                company_url: null,
                company_linkedin_url: null,
                company_industry: null,
                company_size: null,
                is_current: null,
                company_logo_url: null,
                title: "Platform Engineer",
                location: null,
                start_date: null,
                end_date: null,
                description: null,
              },
            ],
            education: [],
          },
        },
      });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [message(`exact-profile-${caseId}`, { candidateKey })],
      observedAt: new Date("2026-10-08T00:00:00Z"),
    });
    const query = `Subject exact-profile-${caseId}`;
    const nativeGrade = {
      match_tier: "Strong",
      match_score: 92,
      why_recommended: "The provider confirmed platform experience.",
    };
    const nativeId = `terminal-${caseId}-${suffix}`;
    const savedId = `discovery-${caseId}-${suffix}`;
    const providerRunId = `agent_run_${caseId}_${suffix}`;
    const nativePerson = {
      name: "Exact Saved Person",
      linkedin_url: `https://www.linkedin.com/in/synthetic-inbox-${caseId}`,
      ...nativeGrade,
    };
    async function saveDiscovery() {
      const terminal = {
        id: providerRunId,
        status: "completed",
        request: { input: { instructions: "Find platform engineers." } },
        output: { structured: { people: [nativePerson] } },
      };
      const bytes = JSON.stringify(terminal);
      const sourceFile = await prisma.artifact.create({
        data: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          name: "Synthetic Exa original",
          mimeType: "application/json",
          size: Buffer.byteLength(bytes),
          hash: createHash("sha256").update(bytes).digest("hex"),
          storageKey: savedId,
        },
      });
      const server = await prisma.mcpServer.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          name: "Synthetic people search",
          slug: `exa-${caseId}`,
          transport: "streamable_http",
          endpoint: "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa",
        },
      });
      const origin = await prisma.externalEffect.create({
        data: {
          id: nativeId,
          spaceId: actor.spaceId,
          runId: run.id,
          kind: "mcp__exa__agent_run",
          status: "completed",
          idempotencyKey: nativeId,
          request: [
            "__rakazoCatalogTool",
            "direct",
            {
              route: {
                connectorId: "mcp",
                resourceId: server.id,
                resourceRevision: server.revision,
                toolName: "agent_run",
              },
              args: { runId: providerRunId },
            },
          ],
          result: {
            content: [{ type: "text", text: bytes }],
            recruitingSearchBinding: { roleId, runId: providerRunId, candidateKeys: [] },
          },
        },
      });
      expect(origin.recruitingExaSource).toBe(true);
      await prisma.externalEffect.create({
        data: {
          id: savedId,
          spaceId: actor.spaceId,
          runId: run.id,
          kind: "recruiting_research",
          status: "completed",
          idempotencyKey: savedId,
          request: { operation: "save_search", expectedRoleRevision: 1 },
        },
      });
      await prisma.recruitingCandidatePage.create({
        data: {
          effectId: savedId,
          roleId,
          roleRevisionId: roleId,
          artifactId: sourceFile.id,
          artifactHash: sourceFile.hash,
          observedAt: new Date("2026-10-08T00:00:00Z"),
          rowCount: 1,
        },
      });
      await prisma.recruitingCandidateOccurrence.create({
        data: {
          roleId,
          candidateKey,
          pageId: savedId,
          profileSourceEffectId: nativeId,
          rowIndex: 0,
          name: nativePerson.name,
          title: "Platform Engineer",
          location: "Remote",
          linkedinUrl: nativePerson.linkedin_url,
          reason: nativeGrade.why_recommended,
          issues: [],
          matchFields: nativeGrade,
        },
      });
    }
    return { candidateKey, nativeId, savedId, query, nativeGrade, saveDiscovery };
  }
  it("maps the native Exa discovery grade and exact owned profile, keeping an old Reviewer grade unscored", async () => {
    const { query, candidateKey, savedId, nativeId, nativeGrade, saveDiscovery } =
      await savedInboxProfile("origin");
    expect((await read({ query })).items[0]?.person?.sourced?.ranking).toMatchObject({
      source: "none",
      grade: null,
      score: null,
      sourceEffectId: null,
    });
    await saveDiscovery();
    const page = GlobalRecruitingInboxOutputSchema.parse(await read({ query }));
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.person).toMatchObject({
      key: `sourced:${candidateKey}`,
      name: "Exact Saved Person",
      title: "Platform Engineer",
      location: "Remote",
      shortlisted: true,
      sourced: {
        candidateKey,
        savedProfile: {
          personKey: candidateKey,
          headline: "Saved headline",
          profileImageUrl: "https://assets.example.test/owned-avatar.png",
          experience: [{ company_name: "Owned Company" }],
        },
        ranking: {
          source: "exa",
          state: "current",
          grade: "Strong",
          score: 92,
          roleRevisionId: roleId,
          sourceEffectId: savedId,
          providerEffectId: nativeId,
          reason: nativeGrade.why_recommended,
        },
      },
    });
    expect(JSON.stringify(page)).not.toContain("PRIVATE FOREIGN PROFILE");
    expect((await read({ query }, actors[1]!)).items).toEqual([]);
  });
  it("names every sourced person on a page from one ranking read per role", async () => {
    const first = await savedInboxProfile("batch-one");
    const second = await savedInboxProfile("batch-two");
    // Count the role's candidate-index reads inside the request's own transaction.
    let indexReads = 0;
    const counted = new Proxy(prisma, {
      get(target, property, receiver) {
        if (property !== "$transaction") return Reflect.get(target, property, receiver);
        return (run: (tx: unknown) => unknown, options?: unknown) =>
          target.$transaction(
            (tx) =>
              run(
                new Proxy(tx, {
                  get(inner, name, innerReceiver) {
                    const value = Reflect.get(inner, name, innerReceiver);
                    if (name !== "$queryRaw") return value;
                    return (query: { sql?: string }, ...rest: unknown[]) => {
                      if (query.sql?.includes('FROM base WHERE "candidateKey"')) indexReads++;
                      return (value as (...args: unknown[]) => unknown).call(inner, query, ...rest);
                    };
                  },
                }),
              ) as never,
            options as never,
          );
      },
    });
    const page = await readGlobalRecruitingInbox(counted, actor, { limit: 50, query: "Subject exact-profile-batch" });
    expect(page.items.map((row) => row.person?.sourced?.candidateKey).sort()).toEqual(
      [first.candidateKey, second.candidateKey].sort(),
    );
    expect(indexReads).toBe(1);
  });
  it("keeps a person's first grade after the role's requirements change", async () => {
    const { query, savedId, nativeId, saveDiscovery } = await savedInboxProfile("revision");
    await saveDiscovery();
    const message = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: roleId,
        role: "user",
        blocks: [{ kind: "text", text: "This role now requires Go." }],
      }),
    );
    const sourceRef = {
      id: "new-language",
      kind: "recruiter_verified",
      anchor: { kind: "message", messageId: message.id, locator: "role requirements" },
      readState: "read",
      readAt: message.createdAt.toISOString(),
      quote: "This role now requires Go.",
    };
    const revision = `${roleId}-revision-2`;
    await prisma.recruitingRoleRevision.create({
      data: {
        id: revision,
        roleId,
        revision: 2,
        sourceRefs: [sourceRef],
        criteria: [
          {
            id: "language",
            priority: "hard",
            expression: { kind: "atom", id: "go", statement: "Requires Go." },
            sourceRefs: [sourceRef],
            definitionQuestions: [],
          },
        ],
        preferences: [],
        definitionQuestions: [],
      },
    });
    await prisma.recruitingRole.update({
      where: { id: roleId },
      data: { currentRevisionId: revision, revision: 2 },
    });
    expect((await read({ query })).items[0]?.person?.sourced?.ranking).toMatchObject({
      source: "exa",
      grade: "Strong",
      score: 92,
      state: "current",
      roleRevisionId: roleId,
      sourceEffectId: savedId,
      providerEffectId: nativeId,
    });
  });

  it("indexes 24,000 saved messages off-request while reads remain read-only and page immediately", async () => {
    const before = await prisma.recruitingInboxMessage.count({
      where: { userId: actor.userId, spaceId: actor.spaceId },
    });
    const receiptId = `large-receipt-${suffix}`;
    await prisma.externalEffect.create({
      data: {
        id: receiptId,
        spaceId: actor.spaceId,
        runId: roleId,
        kind: "recruiting_history_import",
        status: "completed",
        idempotencyKey: receiptId,
        request: { roleId },
        result: {
          version: 1,
          roleId,
          sourceSha256: "c".repeat(64),
          importedAt: "2026-10-09T00:00:00Z",
          emails: Array.from({ length: 24_000 }, (_, i) =>
            message(`volume-${String(i).padStart(5, "0")}`),
          ),
          events: [],
          contacts: [],
        },
      },
    });
    const writesBefore = await prisma.recruitingInboxIndexProgress.findUnique({
      where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
    });
    await read({ limit: 1 });
    await readGlobalRecruitingInboxSummary(prisma, actor);
    expect(
      await prisma.recruitingInboxMessage.count({
        where: { userId: actor.userId, spaceId: actor.spaceId },
      }),
    ).toBe(before);
    expect(
      await prisma.recruitingInboxIndexProgress.findUnique({
        where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
      }),
    ).toEqual(writesBefore);
    expect(
      await prisma.recruitingInboxInitialization.findUnique({
        where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
      }),
    ).toBeNull();
    let chunks = 0;
    do {
      const coverage = await indexRecruitingInboxBatch(prisma, actor);
      chunks++;
      if (chunks === 1) {
        const page = await read({ query: "Subject volume", limit: 50 });
        expect(page.items).toHaveLength(50);
        expect(page.nextCursor).not.toBeNull();
        expect(page.coverage.importsComplete).toBe(false);
      }
      if (coverage.importsComplete && coverage.crmComplete) break;
    } while (chunks < 100);
    expect(chunks).toBe(48);
    expect(
      await prisma.recruitingInboxMessage.count({
        where: { userId: actor.userId, spaceId: actor.spaceId, receiptId },
      }),
    ).toBe(24_000);
    const firstPageStarted = performance.now();
    const first = await read({ query: "Subject volume", limit: 50 });
    const firstPageMs = performance.now() - firstPageStarted;
    expect(firstPageMs).toBeLessThan(5_000);
    const second = await read({ query: "Subject volume", limit: 50, cursor: first.nextCursor! });
    expect(new Set([...first.items, ...second.items].map((row) => row.key)).size).toBe(100);
    // A numbered page reads only its rows and carries the full count of matching threads.
    expect(first.total).toBe(24_000);
    expect(second.total).toBeNull();
    const jumped = await read({ query: "Subject volume", limit: 50, offset: 50 });
    expect(jumped.items.map((row) => row.key)).toEqual(second.items.map((row) => row.key));
    expect(jumped.total).toBe(24_000);
    const last = await read({ query: "Subject volume", limit: 50, offset: 23_990 });
    expect(last.items).toHaveLength(10);
    expect(last.nextCursor).toBeNull();
    expect(first.coverage.importsComplete).toBe(true);
    expect(
      await prisma.recruitingInboxInitialization.findUnique({
        where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
      }),
    ).toBeNull();
  }, 120_000);
  async function createSecondRole(aliasRole: string) {
    await prisma.bot.create({
      data: {
        id: aliasRole,
        userId: actor.userId,
        spaceId: actor.spaceId,
        name: "Synthetic alias role",
        color: "blue",
      },
    });
    await prisma.thread.create({
      data: { id: aliasRole, userId: actor.userId, spaceId: actor.spaceId, botId: aliasRole },
    });
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRole.create({
        data: {
          id: aliasRole,
          userId: actor.userId,
          spaceId: actor.spaceId,
          sourceThreadId: aliasRole,
          title: "Same mail, second owned role",
          revision: 1,
          currentRevisionId: aliasRole,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: aliasRole,
          roleId: aliasRole,
          revision: 1,
          sourceRefs: [],
          criteria: [],
          preferences: [],
          definitionQuestions: [],
        },
      });
      await tx.thread.update({
        where: { id: aliasRole },
        data: { activeRecruitingRoleId: aliasRole },
      });
    });
  }
  it("counts only stored incoming after the fixed baseline and shares read cursors across role aliases", async () => {
    const now = new Date();
    await prisma.recruitingInboxInitialization.upsert({
      where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
      create: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        initializedAt: new Date(now.getTime() - 60_000),
      },
      update: { initializedAt: new Date(now.getTime() - 60_000) },
    });
    const incoming = message("fresh", { date: new Date(now.getTime() - 1000).toISOString() });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [incoming, message("sent", { direction: "sent", date: now.toISOString() })],
      observedAt: now,
    });
    const aliasRole = `${roleId}-alias`;
    await createSecondRole(aliasRole);
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: aliasRole,
      emails: [incoming],
      observedAt: now,
    });
    const aliases = await read({ query: "Subject fresh", unreadOnly: true });
    expect(aliases.items.map((row) => row.roleId).sort()).toEqual([roleId, aliasRole].sort());
    expect(new Set(aliases.items.map((row) => row.key)).size).toBe(1);
    expect(aliases.unread.count).toBe(1);
    await markRecruitingInbox(prisma, actor, {
      thread: {
        sourceId: "source",
        organizationId: null,
        mailbox: "host@example.test",
        threadId: "fresh",
      },
      observedIncomingAt: incoming.date!,
      unread: false,
    });
    expect((await read()).unread.count).toBe(0);
    expect((await read({ query: "Subject fresh", unreadOnly: true })).items).toEqual([]);
    expect((await read({ query: "Subject fresh", roleId: aliasRole })).items).toHaveLength(1);
    expect((await read({ query: "Subject fresh" }, actors[1]!)).items).toEqual([]);
    expect((await read()).coverage.providerComplete).toBe(false);
    expect(
      inboxThreadKey({
        sourceId: "source",
        organizationId: null,
        mailbox: "host@example.test",
        threadId: "fresh",
      }),
    ).toBe(
      (
        await prisma.recruitingInboxCursor.findFirst({
          where: { userId: actor.userId, spaceId: actor.spaceId },
        })
      )?.threadKey,
    );
  });
  it("searches 30000 saved messages without provider reads", async () => {
    const scaleActor = actors[1]!;
    const scaleRoleId = scaleActor.userId;
    const prefix = `search-scale-${suffix}-`;
    const email = JSON.stringify(message("scale", { body: "Synthetic saved body. ".repeat(30) }));
    try {
      await prisma.$executeRaw`INSERT INTO recruiting_inbox_messages
        (id,user_id,space_id,role_id,origin_key,dedupe_key,thread_key,source_id,source_kind,observed_at,message_at,direction,search_text,email)
        SELECT ${prefix}||n,${scaleActor.userId},${scaleActor.spaceId},${scaleRoleId},${prefix}||n,${prefix}||n,
          ${prefix}||n,'source','observed',now(),'2026-10-01'::timestamp,'received',
          CASE WHEN n=29999 THEN 'Synthetic-Person saved reply' ELSE 'Synthetic saved reply '||n END,
          ${email}::jsonb || jsonb_build_object('id',${prefix}||n,'providerMessageId',${prefix}||n,'providerThreadId',${prefix}||n)
        FROM generate_series(1,30000) n`;
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        const found = await readGlobalRecruitingInbox(prisma, scaleActor, {
          query: "Synthetic-Person",
          limit: 8,
        });
        samples.push(performance.now() - start);
        expect(found.items).toHaveLength(1);
        expect(found.items[0]?.email.id).toBe(`${prefix}29999`);
      }
      process.stdout.write(
        `Synthetic saved mail search milliseconds: ${samples.map((value) => Math.round(value)).join(", ")}\n`,
      );
      expect([...samples].sort((a, b) => a - b)[1]).toBeLessThan(1000);
      expect(Math.max(...samples)).toBeLessThan(1500);
      const widespread = await readGlobalRecruitingInbox(prisma, scaleActor, {
        query: "Synthetic saved reply",
        limit: 8,
      });
      expect(widespread.items).toHaveLength(8);
      expect(widespread.total).toBe(29999);
    } finally {
      await prisma.recruitingInboxMessage.deleteMany({
        where: {
          userId: scaleActor.userId,
          spaceId: scaleActor.spaceId,
          id: { startsWith: prefix },
        },
      });
    }
  }, 30000);
  it("opens the exact owned original email beyond both the first thread page and the first message page", async () => {
    const query = "Original anchor lookup fixture";
    const original = message("display-original-anchor", {
      providerMessageId: "original-provider-anchor",
      providerThreadId: "old-anchor-thread",
      subject: query,
      body: "Exact full original body",
      date: "2025-01-01T00:00:00Z",
    });
    const newerThreads = Array.from({ length: 51 }, (_, index) =>
      message(`anchor-new-thread-${index}`, { subject: query, date: "2026-10-20T00:00:00Z" }),
    );
    const newerMessages = Array.from({ length: 51 }, (_, index) =>
      message(`anchor-new-message-${index}`, {
        subject: query,
        providerThreadId: "old-anchor-thread",
        date: "2026-10-19T00:00:00Z",
      }),
    );
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [original, ...newerThreads, ...newerMessages],
      observedAt: new Date("2026-10-21T00:00:00Z"),
    });
    const key = inboxThreadKey({
      sourceId: "source",
      organizationId: null,
      mailbox: "host@example.test",
      threadId: "old-anchor-thread",
    });
    const first = await read({ query, roleId });
    expect(first.items).toHaveLength(50);
    expect(first.items.some((row) => row.key === key)).toBe(false);
    const defaultThread = await read({ thread: { roleId, key } });
    expect(defaultThread.items).toHaveLength(50);
    expect(
      defaultThread.items.some((row) => row.email.providerMessageId === original.providerMessageId),
    ).toBe(false);
    const exact = await read({ thread: { roleId, key, emailId: original.providerMessageId! } });
    expect(exact.items).toHaveLength(1);
    expect(exact.items[0]?.email).toMatchObject({
      id: original.id,
      providerMessageId: original.providerMessageId,
      body: original.body,
      snippet: false,
    });
    expect(exact.nextCursor).toBeNull();
    expect(
      (await read({ thread: { roleId, key, emailId: original.providerMessageId! } }, actors[1]!))
        .items,
    ).toEqual([]);
    expect(
      (
        await read({
          thread: { roleId: actors[1]!.userId, key, emailId: original.providerMessageId! },
        })
      ).items,
    ).toEqual([]);
    expect(
      (
        await read({
          thread: {
            roleId,
            key: inboxThreadKey({
              sourceId: "other-source",
              organizationId: null,
              mailbox: "host@example.test",
              threadId: "old-anchor-thread",
            }),
            emailId: original.providerMessageId!,
          },
        })
      ).items,
    ).toEqual([]);
    expect((await read({ thread: { roleId, key, emailId: original.id } })).items).toEqual([]);
  });
  it("lists mail a conversation sent outside a role under that conversation, for its owner only", async () => {
    // A one-off email from the main chat and its answer appeared on no page.
    const chat = `chat-${suffix}`;
    await prisma.chatGroup.create({
      data: { id: chat, userId: actor.userId, spaceId: actor.spaceId, name: "Kruit" },
    });
    await prisma.thread.create({
      data: { id: chat, userId: actor.userId, spaceId: actor.spaceId, groupId: chat },
    });
    const sent = message("chat-sent", {
      direction: "sent",
      sender: "host@example.test",
      recipients: ["ada@example.test"],
      providerThreadId: "chat-thread",
      date: "2026-11-20T10:00:00Z",
    });
    const reply = message("chat-reply", {
      sender: "ada@example.test",
      providerThreadId: "chat-thread",
      date: "2026-11-20T11:00:00Z",
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      conversationId: chat,
      emails: [sent, reply],
      observedAt: new Date("2026-11-20T12:00:00Z"),
    });
    // Another user cannot store mail under this conversation.
    await expect(
      projectRecruitingInboxMessages(prisma, actors[1]!, {
        conversationId: chat,
        emails: [message("intruder")],
        observedAt: new Date(),
      }),
    ).rejects.toThrow();
    const page = GlobalRecruitingInboxOutputSchema.parse(await read({ roleId: chat }));
    expect(page.conversations).toEqual([
      { id: chat, title: "Kruit", threadId: chat, groupId: chat },
    ]);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ roleId: chat, person: null });
    expect(page.items[0]!.email.id).toBe("chat-reply");
    const thread = await read({ thread: { roleId: chat, key: page.items[0]!.key } });
    expect(thread.items.map((item) => item.email.id).toSorted()).toEqual([
      "chat-reply",
      "chat-sent",
    ]);
    expect((await read({ roleId: chat }, actors[1]!)).items).toEqual([]);
    expect((await read({}, actors[1]!)).conversations).toEqual([]);
  });
  it("reads a role's rows stored before conversations could own mail", async () => {
    // Rows written by earlier code carry a role and no conversation column value.
    const email = message("legacy-row", { subject: "Legacy subject" });
    await prisma.$executeRaw`INSERT INTO recruiting_inbox_messages
      (id,user_id,space_id,role_id,origin_key,dedupe_key,source_id,source_kind,observed_at,message_at,direction,search_text,email)
      VALUES (${`legacy-${suffix}`},${actor.userId},${actor.spaceId},${roleId},'["source",null,"legacy-row"]',${`legacy-dedupe-${suffix}`},'source','observed',now(),now(),'received','Legacy subject',${JSON.stringify(email)}::jsonb)`;
    const page = await read({ roleId, query: "Legacy subject" });
    expect(page.items.map((item) => [item.roleId, item.email.id])).toEqual([
      [roleId, "legacy-row"],
    ]);
  });

  it("names observed mail by the role's person at the correspondent's address", async () => {
    // Prod 12-13: a reply from a person the recruiter added by email was listed under the address.
    await prisma.recruitingCandidate.create({
      data: { roleId, candidateKey: `contact:sam-${suffix}@example.test`, contactName: "Sam Park", contactEmail: `sam-${suffix}@example.test` },
    });
    const email = message("addressed-reply", { subject: "Addressed reply", sender: `sam-${suffix}@example.test` });
    await prisma.$executeRaw`INSERT INTO recruiting_inbox_messages
      (id,user_id,space_id,role_id,origin_key,dedupe_key,source_id,source_kind,observed_at,message_at,direction,search_text,email)
      VALUES (${`addressed-${suffix}`},${actor.userId},${actor.spaceId},${roleId},'["source",null,"addressed-reply"]',${`addressed-dedupe-${suffix}`},'source','observed',now(),now(),'received','Addressed reply',${JSON.stringify(email)}::jsonb)`;
    const page = await read({ roleId, query: "Addressed reply" });
    expect(page.items.map((item) => item.person?.name ?? null)).toEqual(["Sam Park"]);
  });

  describe("Today and remind me if no reply", () => {
    const day = 86_400_000;
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const threadKey = (thread: string) =>
      inboxThreadKey({ sourceId: "source", organizationId: null, mailbox: "host@example.test", threadId: thread });
    const sent = (id: string, thread: string, date: string, to = "Casey <casey@example.test>") =>
      message(id, { providerThreadId: thread, direction: "sent", sender: "host@example.test", recipients: [to], date });
    const received = (id: string, thread: string, date: string, from = "Casey <casey@example.test>") =>
      message(id, { providerThreadId: thread, direction: "received", sender: from, date });
    const store = (emails: RecruitingCorrespondence["emails"]) =>
      projectRecruitingInboxMessages(prisma, actor, { roleId, emails, observedAt: new Date() });
    const reminder = (id: string) => prisma.recruitingReminder.findUniqueOrThrow({ where: { id } });
    const zone = "America/Chicago";

    it("waits on the thread: a newer send restarts the weekdays, a replayed old message changes nothing, a reply ends it", async () => {
      await prisma.recruitingInboxInitialization.upsert({
        where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
        create: { userId: actor.userId, spaceId: actor.spaceId, initializedAt: new Date(Date.now() - 30 * day) },
        update: { initializedAt: new Date(Date.now() - 30 * day) },
      });
      const first = ago(4 * day);
      await store([received("nr-old", "nr-1", ago(5 * day)), sent("nr-s1", "nr-1", first)]);
      const key = threadKey("nr-1");
      const created = await createRecruitingReminder(prisma, actor, {
        roleId,
        title: "Follow up with Casey if no reply",
        noReply: { threadKey: key, waitBusinessDays: 3, timeZone: zone },
      });
      expect(created.noReply).toMatchObject({ threadKey: key, contactEmail: "casey@example.test", sentAt: first });
      expect(created.dueAt).toBe(noReplyDueAt(new Date(first), 3, zone).toISOString());
      const again = await createRecruitingReminder(prisma, actor, {
        roleId,
        title: "Follow up with Casey if no reply",
        noReply: { threadKey: key, waitBusinessDays: 5, timeZone: zone },
      });
      expect(again.id).toBe(created.id);
      // An older message seen again (or late) is not a reply to our email.
      await store([received("nr-old", "nr-1", ago(5 * day))]);
      expect((await reminder(created.id)).status).toBe("open");
      const second = ago(day);
      await store([sent("nr-s2", "nr-1", second)]);
      const moved = await reminder(created.id);
      expect(moved.sentAt?.toISOString()).toBe(second);
      expect(moved.dueAt.toISOString()).toBe(noReplyDueAt(new Date(second), 5, zone).toISOString());
      await store([received("nr-r1", "nr-1", ago(60_000))]);
      expect(await reminder(created.id)).toMatchObject({ status: "dismissed", outcome: "replied" });
      await expect(
        createRecruitingReminder(prisma, actor, {
          roleId,
          title: "x",
          noReply: { threadKey: key, waitBusinessDays: 3, timeZone: zone },
        }),
      ).rejects.toThrow("already replied");
    });

    it("handles the same reply in Today and Emails until a newer one arrives", async () => {
      const key = threadKey("nr-1");
      const inbox = async () =>
        (await read({ roleId, state: "needs_reply" })).items
          .filter((item) => item.key === key)
          .map((item) => item.email.id);
      const replies = async () =>
        (await readRecruitingToday(prisma, actor)).now.filter(
          (item): item is Extract<typeof item, { kind: "reply" }> =>
            item.kind === "reply" && item.threadKey === key,
        );
      const [reply] = await replies();
      expect(reply).toMatchObject({ roleId, providerMessageId: "nr-r1", from: "Casey <casey@example.test>" });
      expect(await inbox()).toEqual(["nr-r1"]);
      await markRecruitingThreadHandled(prisma, actor, { threadKey: key, throughIncomingAt: reply!.at });
      expect(await replies()).toEqual([]);
      expect(await inbox()).toEqual([]);
      const thread = { roleId, key };
      expect((await read({ thread, state: "needs_reply" })).items).toEqual([]);
      expect((await read({ thread, state: "awaiting" })).items).toEqual([]);
      expect((await read({ thread, unreadOnly: true })).items[0]?.email.id).toBe("nr-r1");
      await store([received("nr-r2", "nr-1", ago(1_000))]);
      await markRecruitingThreadHandled(prisma, actor, { threadKey: key, throughIncomingAt: reply!.at });
      expect(await replies()).toHaveLength(1);
      expect(await inbox()).toEqual(["nr-r2"]);
      // The other owner never sees it.
      expect((await readRecruitingToday(prisma, actors[1]!)).now).toEqual([]);
    });

    it("makes a bounce due now and ends the wait on an opt-out", async () => {
      await store([
        sent("nr-b", "nr-bounce", ago(day), "bounce@example.test"),
        sent("nr-o", "nr-optout", ago(day), "Opt <optout@example.test>"),
      ]);
      const wait = (thread: string) =>
        createRecruitingReminder(prisma, actor, {
          roleId,
          title: thread,
          noReply: { threadKey: threadKey(thread), waitBusinessDays: 3, timeZone: zone },
        });
      const bounce = await wait("nr-bounce");
      const optOut = await wait("nr-optout");
      await applyOutreachStatusToReminders(prisma, { userId: actor.userId, spaceId: actor.spaceId, roleId }, [
        { email: "BOUNCE@example.test", status: "bounced" },
        { email: "optout@example.test", status: "unsubscribed" },
        { email: "someone@example.test", status: "sent" },
      ]);
      expect(await reminder(optOut.id)).toMatchObject({ status: "dismissed", outcome: "opted_out" });
      const bounced = await reminder(bounce.id);
      expect(bounced).toMatchObject({ status: "open", outcome: "bounced" });
      expect(bounced.dueAt.getTime()).toBeLessThanOrEqual(Date.now());
      const today = await readRecruitingToday(prisma, actor);
      expect(today.unavailable).toEqual([]);
      expect(today.now.find((item) => item.kind === "reminder" && item.reminder.id === bounce.id)).toBeTruthy();
      expect(today.later.some((item) => item.reminder.id === optOut.id)).toBe(false);
    });

    it("counts each waiting card once and distinguishes answering a question in chat from replying to the candidate", async () => {
      await prisma.recruitingInboxInitialization.upsert({
        where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
        create: { userId: actor.userId, spaceId: actor.spaceId, initializedAt: new Date(Date.now() - day) },
        update: { initializedAt: new Date(Date.now() - day) },
      });
      const key = threadKey("casey-pay");
      const incoming = { ...received("pay-in", "casey-pay", ago(60_000)), body: "What is the pay range?" };
      await store([incoming]);
      const replies = async () => (await readRecruitingToday(prisma, actor)).now.filter(
        (item) => item.kind === "reply" && item.threadKey === key,
      );
      expect(await replies()).toMatchObject([{ roleId, providerMessageId: incoming.id }]);
      const thread = { roleId, key };
      expect((await read({ thread })).items.map((item) => item.email.body)).toEqual([incoming.body]);
      const group = await prisma.chatGroup.create({
        data: { id: `today-${suffix}`, spaceId: actor.spaceId, userId: actor.userId, name: "Payments role" },
      });
      await prisma.thread.update({ where: { id: actor.userId }, data: { groupId: group.id, botId: null } });
      const run = await prisma.run.create({
        data: { spaceId: actor.spaceId, botId: actor.userId, threadId: actor.userId, userId: actor.userId, status: "waiting_input", trigger: "user" },
      });
      await prisma.message.create({
        data: {
          threadId: actor.userId,
          seq: 9_001,
          role: "bot",
          runId: run.id,
          blocks: [{ kind: "ask", status: "pending", approvalEffectId: "effect", text: "Send first email to Casey\nBody" }],
        },
      });
      const cards = async () =>
        (await readRecruitingToday(prisma, actor)).now.filter((item) => item.kind === "card");
      expect(await cards()).toEqual([
        expect.objectContaining({ card: "approval", groupId: group.id, roleId, title: "Send first email to Casey" }),
      ]);
      const question = await prisma.message.create({
        data: {
          threadId: actor.userId,
          seq: 9_002,
          botId: actor.userId,
          role: "bot",
          runId: run.id,
          blocks: [{
            kind: "ask", status: "pending", heldOpen: true, toolCallId: randomUUID(),
            text: "Reply to Casey's question about pay?",
            actions: [{ id: "choice-1", label: "Share the range" }, { id: "choice-2", label: "Wait" }],
          }],
        },
      });
      expect(await cards()).toHaveLength(2);
      await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
      // The approval card's wait ended with its turn; the question the agent left open stays.
      expect(await cards()).toEqual([
        expect.objectContaining({ card: "question", messageId: question.id, title: "Reply to Casey's question about pay?" }),
      ]);
      expect(await heldOpenQuestions(prisma, actor.userId)).toMatchObject([{ id: question.id }]);
      expect((await readRecruitingToday(prisma, actors[1]!)).now).toEqual([]);
      expect((await read({ thread }, actors[1]!)).items).toEqual([]);
      const answer = "The range is $90k to $110k.";
      const typed = await prisma.message.create({
        data: { threadId: actor.userId, seq: 9_003, role: "user", blocks: [{ kind: "text", text: answer }] },
      });
      await answerHeldOpenQuestions(prisma, { spaceId: actor.spaceId, threadId: actor.userId }, {
        messageId: typed.id, cardIds: [question.id],
      });
      expect(await heldOpenQuestions(prisma, actor.userId)).toEqual([]);
      expect(await prisma.message.findUniqueOrThrow({ where: { id: question.id } })).toMatchObject({
        blocks: [{ status: "answered", answeredInChat: true, answer }],
      });
      expect(await cards()).toEqual([]);
      expect(await replies()).toHaveLength(1);
      expect((await read({ thread, state: "needs_reply" })).items).toHaveLength(1);

      // Only an observed outbound message changes who wrote last.
      await store([{ ...sent("pay-out", "casey-pay", ago(1_000)), body: answer }]);
      await store([incoming]); // Replaying the original must not reopen the reply.
      expect(await replies()).toEqual([]);
      expect((await read({ thread, state: "needs_reply" })).items).toEqual([]);
      expect((await read({ thread, state: "awaiting" })).items.map((item) => item.email.body))
        .toEqual([answer, incoming.body]);
      await prisma.thread.update({ where: { id: actor.userId }, data: { groupId: null, botId: actor.userId } });
    });

    it("lists an approved send that failed until a later success or Done, and starred people without a next step", async () => {
      const group = await prisma.chatGroup.create({
        data: { id: `today-failed-${suffix}`, spaceId: actor.spaceId, userId: actor.userId, name: "Payments role" },
      });
      await prisma.thread.update({ where: { id: actor.userId }, data: { groupId: group.id, botId: null, activeRecruitingRoleId: roleId } });
      const run = await prisma.run.create({
        data: { spaceId: actor.spaceId, botId: actor.userId, threadId: actor.userId, userId: actor.userId, status: "completed", trigger: "user" },
      });
      const effect = (key: string, status: string, createdAt: Date) =>
        prisma.externalEffect.create({
          data: { spaceId: actor.spaceId, runId: run.id, kind: "mcp__mail__activate_campaign", idempotencyKey: `${key}-${suffix}`, status, request: {}, createdAt },
        });
      const card = (effectId: string, seq: number, text: string) =>
        prisma.message.create({
          data: { threadId: actor.userId, seq, role: "bot", runId: run.id, blocks: [{ kind: "ask", status: "answered", approvalEffectId: effectId, text }] },
        });
      const failed = await effect("send-a", "failed", new Date(Date.now() - 60_000));
      const unknown = await effect("send-b", "uncertain", new Date(Date.now() - 50_000));
      await card(failed.id, 9_101, "Send first email to Kai\nBody");
      await card(unknown.id, 9_102, "Send first email to Ana");
      const sends = async () =>
        (await readRecruitingToday(prisma, actor)).now.filter((item) => item.kind === "failed_send");
      // An unknown outcome is not a failure.
      expect(await sends()).toEqual([
        expect.objectContaining({ effectId: failed.id, groupId: group.id, roleId, title: "Send first email to Kai" }),
      ]);
      // A later success of the same kind in that conversation supersedes it.
      const retried = await effect("send-c", "completed", new Date());
      expect(await sends()).toEqual([]);
      await prisma.externalEffect.delete({ where: { id: retried.id } });
      expect(await sends()).toHaveLength(1);
      // Another owner cannot clear it; the owner's Done does.
      await expect(clearRecruitingFailedSend(prisma, actors[1]!, failed.id)).rejects.toThrow();
      await clearRecruitingFailedSend(prisma, actor, failed.id);
      expect(await sends()).toEqual([]);

      await prisma.recruitingCandidate.create({
        data: { roleId, candidateKey: `linkedin:/in/sky-${suffix}`, sourcingName: "Sky Lee" },
      });
      await setRecruitingCandidateFocus(prisma, actor, {
        candidateKey: `sourced:linkedin:/in/sky-${suffix}`,
        scope: "role",
        roleId,
        starred: true,
        reason: "Strong systems work",
      });
      const starred = async () => (await readRecruitingToday(prisma, actor)).starredWithoutNextStep;
      expect(await starred()).toEqual([
        expect.objectContaining({ name: "Sky Lee", roleId, groupId: group.id, reason: "Strong systems work" }),
      ]);
      await createRecruitingReminder(prisma, actor, {
        title: "Call Sky",
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
        roleId,
        candidateKey: `sourced:linkedin:/in/sky-${suffix}`,
      });
      expect(await starred()).toEqual([]);
      await prisma.thread.update({ where: { id: actor.userId }, data: { groupId: null, botId: actor.userId } });
    });

    it("pages through equal-time replies in a busy role even when an earlier reply is handled", async () => {
      const busy = `${roleId}-busy`;
      await createSecondRole(busy);
      const initializedAt = new Date(Date.now() - day);
      await prisma.recruitingInboxInitialization.upsert({
        where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
        create: { userId: actor.userId, spaceId: actor.spaceId, initializedAt },
        update: { initializedAt },
      });
      const at = ago(60_000);
      const emails = Array.from({ length: 51 }, (_, i) => received(`busy-${i}`, `busy-thread-${i}`, at));
      await projectRecruitingInboxMessages(prisma, actor, { roleId: busy, emails, observedAt: new Date() });
      await store([received("other-role", "other-thread", ago(1_000))]);
      await createRecruitingReminder(prisma, actor, { roleId: busy, title: "Review busy role", dueAt: at });
      const first = await readRecruitingToday(prisma, actor, { roleId: busy });
      expect(first.now.some(item => item.kind === "reminder")).toBe(true);
      const replies = first.now.filter(item => item.kind === "reply");
      expect(replies).toHaveLength(50);
      expect(first.nextReplyCursor).toBeTruthy();
      await markRecruitingThreadHandled(prisma, actor, {
        threadKey: replies[0]!.threadKey, throughIncomingAt: at,
      });
      const input = { roleId: busy, replyCursor: first.nextReplyCursor! };
      const last = await readRecruitingToday(prisma, actor, input);
      expect(last.now).toMatchObject([{ kind: "reply", roleId: busy }]);
      expect(last.nextReplyCursor).toBeNull();
      expect([...replies, ...last.now].flatMap(item => item.kind === "reply" ? [item.providerMessageId] : []).sort())
        .toEqual(emails.map(email => email.id).sort());
      expect((await readRecruitingToday(prisma, actors[1]!, input)).now).toEqual([]);
    });

    it("selects a project before limiting replies and keeps the original private to its owner", async () => {
      const selected = `${roleId}-selected`;
      await createSecondRole(selected);
      const initializedAt = new Date(Date.now() - day);
      await prisma.recruitingInboxInitialization.upsert({
        where: { userId_spaceId: { userId: actor.userId, spaceId: actor.spaceId } },
        create: { userId: actor.userId, spaceId: actor.spaceId, initializedAt },
        update: { initializedAt },
      });
      await store(Array.from({ length: 50 }, (_, i) =>
        received(`backlog-${i}`, `older-${i}`, ago(600_000 - i * 1000)),
      ));
      const last = received("reply-51", "selected-thread", ago(10_000));
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId: selected, emails: [last], observedAt: new Date(),
      });
      const account = await readRecruitingToday(prisma, actor);
      const replies = account.now.filter(item => item.kind === "reply");
      expect(replies).toHaveLength(50);
      expect(replies.some(item => item.roleId === selected)).toBe(false);
      expect(account.nextReplyCursor).toBeTruthy();
      let replyCursor = account.nextReplyCursor;
      const seen = new Set(replies.map(item => JSON.stringify([item.roleId, item.threadKey])));
      while (replyCursor) {
        const page = await readRecruitingToday(prisma, actor, { replyCursor });
        expect(page.unavailable).toEqual([]);
        expect(page.now.length).toBeLessThanOrEqual(50);
        for (const item of page.now) {
          if (item.kind !== "reply") throw new Error("Only replies should continue");
          const key = JSON.stringify([item.roleId, item.threadKey]);
          expect(seen.has(key)).toBe(false);
          seen.add(key);
        }
        replyCursor = page.nextReplyCursor;
      }
      expect(seen.has(JSON.stringify([selected, threadKey("selected-thread")]))).toBe(true);
      const scoped = () => readRecruitingToday(prisma, actor, { roleId: selected });
      const result = await scoped();
      expect(result.unavailable).toEqual([]);
      expect(result.now).toMatchObject([{
        kind: "reply", roleId: selected, providerMessageId: last.id, threadKey: threadKey("selected-thread"),
      }]);
      expect(result.nextReplyCursor).toBeNull();
      expect((await readRecruitingToday(prisma, actors[1]!, { roleId: selected })).now).toEqual([]);
      await markRecruitingThreadHandled(prisma, actor, {
        threadKey: threadKey("selected-thread"), throughIncomingAt: last.date!,
      });
      expect((await scoped()).now).toEqual([]);
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId: selected, emails: [received("reply-52", "selected-thread", ago(1_000))], observedAt: new Date(),
      });
      expect((await scoped()).now).toMatchObject([{ providerMessageId: "reply-52" }]);
      await store([sent("alias-reply", "selected-thread", ago(100))]);
      expect((await scoped()).now).toEqual([]);
    });
  });
});
