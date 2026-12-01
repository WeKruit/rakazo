import { randomUUID } from "node:crypto";
import type { RecruitingCorrespondence } from "@rakazo/contracts";
import {
  answerRunInput,
  candidateMailChoices,
  createDb,
  createThreadMessageInTransaction,
  pauseRunForInput,
  previousCandidateMailChoices,
  projectRecruitingInboxMessages,
  recruitingGlobalGroupId,
  selectCandidateMailRole,
  submitConversationInput,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cardTools } from "./agent-session/tools/builtin/cards.js";
import {
  admitCandidateArrival,
  roleCandidateMailHistory,
  roleMayReadCandidateMail,
} from "./candidate-mail-arrival.js";
import { resolveCandidateMailInboxId } from "./candidate-mail-choice-read.js";
import { offerAccountMailboxCheckins, scanCandidateMailboxes } from "./candidate-mail-scan.js";
import { readableGmailIds } from "./gmail-role-mail.js";
import { receiveInstantlyPush } from "./mail-push.js";
import { candidateMailCardRefusal } from "./send-cards.js";

const url = process.env.INBOX_TEST_DATABASE_URL;
(url ? describe.sequential : describe.skip)("candidate mail arrives with no open chat", () => {
  const { prisma, pool } = createDb(url!);
  const id = randomUUID();
  const actor = { userId: id, spaceId: id, email: id + "@example.test", isDeploymentOwner: false };
  const scope = { userId: id, spaceId: id };
  const sender = id + "@sender.example.test";
  const contact = "riley@example.test";
  const source = randomUUID();
  const bot = randomUUID();
  const main = randomUUID();
  const global = recruitingGlobalGroupId(actor);
  const platform = randomUUID(),
    analytics = randomUUID();
  const notify = vi.fn(async (_ids: string[]) => undefined);
  const deps = { prisma, events: { wakeSessions: notify } };
  const email = (
    address: string,
    subject: string,
    direction: "sent" | "received",
  ): RecruitingCorrespondence["emails"][number] => {
    const uuid = randomUUID();
    return {
      id: source + ":" + uuid,
      sourceId: source,
      sourceName: "Test mailbox",
      providerMessageId: uuid,
      providerThreadId: randomUUID(),
      eaccount: sender,
      campaignId: null,
      direction,
      savedRead: null,
      sender: direction === "sent" ? sender : address,
      recipients: [direction === "sent" ? address : sender],
      subject,
      body: "First line\n" + "Full contents. ".repeat(60) + "\nLast line.",
      snippet: false,
      date: new Date().toISOString(),
      url: null,
    };
  };
  const ingest = (row: ReturnType<typeof email>) =>
    admitCandidateArrival(deps, actor, main, source, row);
  beforeAll(async () => {
    if (new URL(url!).hostname !== "127.0.0.1") throw Error("Use local Postgres only");
    await prisma.user.create({ data: { id, name: "Test", email: actor.email } });
    await prisma.organization.create({
      data: { id, slug: id, name: "Test", createdAt: new Date() },
    });
    await prisma.space.create({ data: { id, organizationId: id, name: "Test" } });
    await prisma.bot.create({
      data: {
        ...scope,
        id: bot,
        name: "Kruit",
        color: "blue",
        spawnKey: "recruiting:" + id + ":main",
      },
    });
    await prisma.chatGroup.create({ data: { ...scope, id: global, name: "Kruit" } });
    await prisma.chatGroupMember.create({ data: { groupId: global, botId: bot } });
    await prisma.thread.create({ data: { ...scope, id: main, groupId: global } });
    await prisma.mcpServer.create({
      data: {
        ...scope,
        id: source,
        name: "mail",
        slug: "mail",
        transport: "streamable_http",
        endpoint: "https://mcp.instantly.ai/mcp",
      },
    });
    await prisma.botMcpServer.create({
      data: { ...scope, botId: bot, serverId: source, allowAllTools: true },
    });
    await prisma.recruitingSendingMailbox.create({
      data: {
        ...scope,
        id: randomUUID(),
        mcpServerId: source,
        email: sender,
        domain: "example.test",
        displayName: "Test",
        createdAt: new Date(),
      },
    });
    for (const roleId of [platform, analytics]) {
      const group = await prisma.chatGroup.create({ data: { ...scope, name: roleId } });
      await prisma.chatGroupMember.create({ data: { groupId: group.id, botId: bot } });
      await prisma.thread.create({ data: { ...scope, id: roleId, groupId: group.id } });
      await prisma.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: {
            ...scope,
            id: roleId,
            title: roleId,
            sourceThreadId: roleId,
            currentRevisionId: roleId,
            revision: 1,
          },
        });
        await tx.recruitingRoleRevision.create({
          data: {
            id: roleId,
            roleId,
            revision: 1,
            sourceRefs: [],
            criteria: [],
            preferences: [],
            definitionQuestions: [],
          },
        });
        await tx.thread.update({ where: { id: roleId }, data: { activeRecruitingRoleId: roleId } });
      });
    }
  });
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
    await pool.end();
  });
  it("delivers a new subject in full to the one role and replays the same notification once across workers", async () => {
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [email(contact, "First outreach", "sent")],
      observedAt: new Date(),
    });
    const inbound = email(contact, "A different subject", "received");
    await Promise.all([ingest(inbound), ingest(inbound)]);
    const inputs = await prisma.sessionInput.findMany({
      where: { session: { threadId: platform } },
    });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.payload).toMatchObject({
      checkinReplyIds: [inbound.providerMessageId],
      text: expect.stringContaining(inbound.body),
    });
    await ingest(inbound);
    expect(await prisma.sessionInput.count({ where: { session: { threadId: platform } } })).toBe(1);
  });
  it("requires a fresh approval only for a later inbound from the same recipient on this role", async () => {
    // An explicit sender/role puts this input on a single lane. Other roles should
    // keep their existing card while the receiving lane works through its input.
    const contact = "second@approval.example.test";
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [email(contact, "Earlier outreach for this opening", "sent")],
      observedAt: new Date(),
    });
    await ingest(email(contact, "A new subject", "received"));
    const other = { ...scope, roleId: analytics };
    const before = new Date(Date.now() - 60_000);
    const after = new Date(Date.now() + 60_000);
    const consider = (email: string, opened: Date) =>
      candidateMailCardRefusal(prisma, { ...scope, roleId: platform }, [email], opened);
    expect(await consider(contact, before)).toMatch(/recipient sent another message/);
    expect(await consider(contact, after)).toBeUndefined();
    expect(await candidateMailCardRefusal(prisma, other, [contact], before)).toMatch(
      /awaiting review/,
    );
    expect(await candidateMailCardRefusal(prisma, other, [contact], after)).toMatch(
      /awaiting review/,
    );
    expect(await consider("unrelated@example.test", before)).toBeUndefined();
    expect(
      await candidateMailCardRefusal(
        prisma,
        { ...scope, userId: randomUUID(), roleId: null },
        [contact],
        before,
      ),
    ).toBeUndefined();
  });
  it("keeps a forwarded message in Kruit when the same address belongs to two roles", async () => {
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: analytics,
      emails: [email(contact, "Other role", "sent")],
      observedAt: new Date(),
    });
    const inbound = email(contact, "Fwd: checking in", "received");
    await ingest(inbound);
    const inputs = await prisma.sessionInput.findMany({ where: { session: { threadId: main } } });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.payload).toMatchObject({
      text: expect.stringContaining(inbound.body),
      checkinReplyIds: [inbound.providerMessageId],
    });
    expect(
      await prisma.recruitingInboxMessage.count({
        where: {
          ...scope,
          sourceId: source,
          roleId: { not: null },
          email: { path: ["providerMessageId"], equals: inbound.providerMessageId },
        },
      }),
    ).toBe(0);
    const { candidateMailChoice } = inputs[0]!.payload as unknown as {
      candidateMailChoice: { inboxId: string };
    };
    const key = { ...scope, botId: bot, threadId: main };
    const { roles } = await candidateMailChoices(prisma, key, candidateMailChoice.inboxId);
    expect(new Set(roles.map((r) => r.id))).toEqual(new Set([platform, analytics]));
    const run = await prisma.run.create({
      data: { ...key, status: "running", trigger: "recruiting_checkin" },
    });
    const askTool = cardTools({
      deps: {
        prisma,
        events: {
          pauseRunForInput: (input: Parameters<typeof pauseRunForInput>[1]) =>
            pauseRunForInput(prisma, input),
        },
      },
      operation: async () => ({
        run,
        bot: { id: bot, name: "Kruit" },
        thread: { id: main, groupId: global },
        secrets: { values: [] },
        computer: { flush: async () => undefined },
      }),
    } as never).find((t) => t.name === "ask_user")!;
    if (!askTool.run) throw Error("Missing ask_user");
    const attachment = {
      kind: "file" as const,
      artifactId: randomUUID(),
      mimeType: "text/plain",
      size: 20,
      name: "reply-notes.txt",
    };
    const original = await prisma.$transaction(async (tx) => {
      const row = await createThreadMessageInTransaction(tx, {
        threadId: main,
        role: "user",
        blocks: [{ kind: "text", text: "Use the attached notes." }, attachment],
      });
      await submitConversationInput(tx, key, {
        kind: "message",
        trigger: "user",
        messageId: row.id,
        payload: { text: "Use the attached notes." },
      });
      return row;
    });
    const followUp = await prisma.$transaction(async (tx) => {
      const row = await createThreadMessageInTransaction(tx, {
        threadId: main,
        role: "user",
        blocks: [{ kind: "text", text: "Ask only for what Riley has not supplied." }],
        replyToMessageId: original.id,
      });
      await submitConversationInput(tx, key, {
        kind: "message",
        trigger: "user",
        messageId: row.id,
        payload: { text: "Ask only for what Riley has not supplied." },
      });
      return row;
    });
    const unrelated = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: platform,
        role: "user",
        blocks: [{ kind: "text", text: "Another role" }],
      }),
    );
    const external = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: main,
        role: "user",
        blocks: [{ kind: "text", text: "Imported mail is not a recruiter instruction" }],
      }),
    );
    for (const source of [unrelated.id, external.id]) {
      await expect(
        candidateMailChoices(prisma, key, candidateMailChoice.inboxId, source),
      ).rejects.toThrow();
    }
    const args = {
      question: "Which role?",
      candidateMailInboxId: candidateMailChoice.inboxId,
      sourceMessageId: followUp.id,
    };
    const prepared = askTool.prepareArguments?.(args) ?? args;
    expect(prepared).toEqual(args);
    await askTool.run(prepared, { toolCallId: "candidate-email-choice" } as never);
    const ask = await prisma.message.findFirstOrThrow({ where: { runId: run.id, role: "bot" } });
    expect(ask.replyToMessageId).toBe(followUp.id);
    expect(ask.blocks).toMatchObject([
      {
        kind: "ask",
        candidateMailInboxId: candidateMailChoice.inboxId,
        actions: roles.map((r) => ({ id: r.id, label: r.title })),
        detail: expect.stringContaining("reply-notes.txt"),
      },
    ]);
    expect(
      await answerRunInput(prisma, {
        spaceId: id,
        threadId: main,
        messageId: ask.id,
        runId: run.id,
        answeredByUserId: randomUUID(),
        answer: platform,
      }),
    ).toBe(false);
    expect(
      await answerRunInput(prisma, {
        spaceId: id,
        threadId: main,
        messageId: ask.id,
        runId: run.id,
        answeredByUserId: id,
        answer: platform,
      }),
    ).toBe(true);
    const assigned = await prisma.recruitingInboxMessage.findMany({
      where: {
        ...scope,
        sourceId: source,
        roleId: { not: null },
        email: { path: ["providerMessageId"], equals: inbound.providerMessageId },
      },
    });
    expect(assigned.map((r) => r.roleId)).toEqual([platform]);
    // An ordinary choice about a separate message can pause another role's older
    // card during review. Choosing a role alone does not invalidate that card.
    expect(
      await candidateMailCardRefusal(
        prisma,
        { ...scope, roleId: analytics },
        [contact],
        new Date(0),
      ),
    ).toMatch(/awaiting review/);
    const roleInput = await prisma.sessionInput.findMany({
      where: {
        session: { threadId: platform },
        payload: { path: ["checkinReplyIds"], array_contains: [inbound.providerMessageId] },
      },
    });
    expect(roleInput).toHaveLength(1);
    const copied = await prisma.message.findFirstOrThrow({
      where: { id: roleInput[0]!.messageId!, threadId: platform },
    });
    expect(copied.blocks).toEqual([
      { kind: "text", text: "Use the attached notes." },
      attachment,
      { kind: "text", text: "Ask only for what Riley has not supplied." },
    ]);
    expect(
      await prisma.message.count({
        where: {
          threadId: analytics,
          blocks: { array_contains: [{ artifactId: attachment.artifactId }] },
        },
      }),
    ).toBe(0);
    expect(roleInput[0]!.payload).toMatchObject({ text: expect.stringContaining(inbound.body) });
    expect(await prisma.sessionInput.count({ where: { session: { threadId: analytics } } })).toBe(
      0,
    );
    const history = await roleCandidateMailHistory(prisma, actor, platform, contact);
    expect(history.messages.map((m) => m.subject).sort()).toEqual(
      ["First outreach", "A different subject", "Fwd: checking in"].sort(),
    );
    expect(
      history.messages.find((m) => m.providerMessageId === inbound.providerMessageId)?.body,
    ).toEqual(inbound.body);
    const otherHistory = await roleCandidateMailHistory(prisma, actor, analytics, contact);
    expect(otherHistory.messages.map((m) => m.subject)).toEqual(["Other role"]);

    await ingest(inbound);
    expect(
      await prisma.sessionInput.count({
        where: {
          session: { threadId: platform },
          payload: { path: ["checkinReplyIds"], array_contains: [inbound.providerMessageId] },
        },
      }),
    ).toBe(1);
    await prisma.run.update({
      where: { id: run.id },
      data: { status: "completed", completedAt: new Date() },
    });
  });
  it("withholds an incorrectly campaign-labelled new thread in both roles until the recruiter identifies it", async () => {
    const campaignId = randomUUID();
    await prisma.recruitingRoleCampaign.create({
      data: {
        ...scope,
        id: randomUUID(),
        roleId: analytics,
        mcpServerId: source,
        key: "test:" + campaignId,
        state: {},
        link: "test:" + campaignId,
        campaignId,
        eaccount: sender,
      },
    });
    const inbound = { ...email(contact, "Another role", "received"), campaignId };
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, inbound)).toBe(false);
    expect(await roleMayReadCandidateMail(prisma, actor, platform, inbound)).toBe(false);
    await ingest(inbound);
    const pending = await prisma.sessionInput.findFirstOrThrow({
      where: {
        session: { threadId: main },
        payload: { path: ["checkinReplyIds"], array_contains: [inbound.providerMessageId] },
      },
    });
    expect(pending.payload).toMatchObject({
      candidateMailChoice: {
        roles: expect.arrayContaining([
          { id: platform, title: platform },
          { id: analytics, title: analytics },
        ]),
      },
    });
    expect(
      await prisma.recruitingInboxMessage.count({
        where: {
          ...scope,
          roleId: { not: null },
          email: { path: ["providerMessageId"], equals: inbound.providerMessageId },
        },
      }),
    ).toBe(0);
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: analytics,
      emails: [inbound],
      observedAt: new Date(),
    });
    const wrong = await roleCandidateMailHistory(prisma, actor, analytics, contact);
    expect(wrong.messages.map((m) => m.providerMessageId)).not.toContain(inbound.providerMessageId);
    const key = { ...scope, threadId: main, botId: bot };
    const { inboxId } = (pending.payload as { candidateMailChoice: { inboxId: string } })
      .candidateMailChoice;
    await prisma.$transaction((tx) => selectCandidateMailRole(tx, key, inboxId, platform));
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, inbound)).toBe(false);
    expect(await roleMayReadCandidateMail(prisma, actor, platform, inbound)).toBe(true);
    await expect(
      prisma.$transaction((tx) => selectCandidateMailRole(tx, key, inboxId, analytics)),
    ).rejects.toThrow("already assigned");
  });
  it("queues isolated work from a campaign-free provider notice and resumes the saved page after a worker abort", async () => {
    const queued: string[] = [];
    const jobs = {
      enqueue: async (j: { payload: unknown }) => {
        queued.push((j.payload as { threadId: string }).threadId);
      },
    };
    expect(await offerAccountMailboxCheckins(prisma, jobs, [scope])).toBe(1);
    expect(
      await receiveInstantlyPush(
        { prisma, jobs },
        { event_type: "reply_received", email_account: sender },
      ),
    ).toBe(1);
    expect(queued).toEqual([main, main]);
    const date = new Date();
    const inbound = email(contact, "Outside a campaign", "received");
    const row = {
      id: inbound.providerMessageId,
      thread_id: inbound.providerThreadId,
      timestamp_created: date.toISOString(),
      timestamp_email: date.toISOString(),
      subject: inbound.subject,
      body: { text: inbound.body },
      from_address_email: contact,
      to_address_email_list: sender,
      eaccount: sender,
      campaign_id: null,
      organization_id: id,
      message_id: "<test@example.test>",
      ue_type: 2,
    };
    const calls: unknown[] = [];
    let stop = true;
    const connector = {
      async *execute(call: { args: Record<string, unknown> }) {
        calls.push(call.args.starting_after);
        if (call.args.starting_after && stop) throw Error("worker interrupted");
        yield {
          type: "result",
          data: {
            structuredContent: {
              page: call.args.starting_after
                ? { items: [] }
                : { items: [row], next_starting_after: "page2" },
            },
          },
        };
      },
    } as never;
    const scan = () =>
      scanCandidateMailboxes({ ...deps, connector }, actor, main, [bot], date.getTime());
    await expect(scan()).rejects.toThrow("worker interrupted");
    stop = false;
    await scan();
    expect(calls).toEqual([undefined, "page2", "page2"]);
    const arrivals = await prisma.sessionInput.findMany({
      where: {
        session: { threadId: main },
        payload: { path: ["checkinReplyIds"], array_contains: [inbound.providerMessageId] },
      },
    });
    expect(arrivals).toHaveLength(1);
  });
  it("reads a fresh Gmail thread through the connected account, ignores unrelated mail, and persists the full forward", async () => {
    const gmail = randomUUID();
    const to = "recruiter@example.test";
    const candidate = "casey@example.test";
    const now = new Date();
    await prisma.mcpServer.create({
      data: {
        ...scope,
        id: gmail,
        name: "Gmail",
        slug: "gmail",
        transport: "streamable_http",
        endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      },
    });
    await prisma.botMcpServer.create({
      data: { ...scope, botId: bot, serverId: gmail, allowAllTools: true },
    });
    const previous = {
      ...email(candidate, "Earlier Gmail conversation", "sent"),
      sourceId: gmail,
      eaccount: to,
    };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [previous],
      observedAt: now,
    });
    const body =
      "Forwarding from my other thread.\n" +
      "First message content. ".repeat(50) +
      "\nMy final question is about sponsorship.";
    const incoming = {
      id: "gmail-message-" + id,
      sender: candidate,
      toRecipients: [to],
      subject: "Fwd: role",
      plaintextBody: body,
      attachments: [{ filename: "Resume.pdf", mimeType: "application/pdf" }],
      date: now.toISOString(),
      labelIds: ["INBOX"],
    };
    const connector = {
      async *execute(call: { tool: string; args: Record<string, unknown> }) {
        if (call.tool === "native_instantly_list_mailbox_emails") {
          yield { type: "result", data: { structuredContent: { page: { items: [] } } } };
          return;
        }
        if (call.tool === "search_threads") {
          yield {
            type: "result",
            data: { structuredContent: { threads: [{ id: "new-thread" }] } },
          };
          return;
        }
        if (call.tool === "get_thread") {
          yield {
            type: "result",
            data: { structuredContent: { id: "new-thread", messages: [incoming] } },
          };
          return;
        }
        throw Error("Unexpected read");
      },
    } as never;
    await scanCandidateMailboxes({ ...deps, connector }, actor, main, [bot], now.getTime());
    const wake = await prisma.sessionInput.findMany({
      where: {
        session: { threadId: platform },
        payload: { path: ["checkinReplyIds"], array_contains: [incoming.id] },
      },
    });
    expect(wake).toHaveLength(1);
    expect(wake[0]!.payload).toMatchObject({ text: expect.stringContaining(body) });
    expect(wake[0]!.payload).toMatchObject({ text: expect.stringContaining("Resume.pdf") });
    for (const key of ["providerThreadId", "providerMessageId"] as const) {
      const item = key === "providerThreadId" ? "new-thread" : incoming.id;
      expect(
        await readableGmailIds(prisma, { ...scope, roleId: platform, sourceId: gmail }, key, [
          item,
        ]),
      ).toEqual(new Set([item]));
      expect(
        await readableGmailIds(
          prisma,
          { ...scope, roleId: platform, sourceId: gmail, mailbox: to },
          key,
          [item],
        ),
      ).toEqual(new Set([item]));
      expect(
        await readableGmailIds(
          prisma,
          { ...scope, roleId: platform, sourceId: gmail, mailbox: "new-owner@example.test" },
          key,
          [item],
        ),
      ).toEqual(new Set());
      expect(
        await readableGmailIds(prisma, { ...scope, roleId: analytics, sourceId: gmail }, key, [
          item,
        ]),
      ).toEqual(new Set());
    }

    expect(
      await prisma.recruitingInboxMessage.findFirst({
        where: { ...scope, sourceId: gmail, roleId: platform, direction: "received" },
      }),
    ).toMatchObject({
      email: { providerThreadId: "new-thread", providerMessageId: incoming.id, body },
    });
  });
  it("does not wake any role on foreign mail or an unrelated mailbox contact", async () => {
    const counts = () => prisma.sessionInput.count({ where: { session: { spaceId: id } } });
    const before = await counts();
    await ingest(email("unknown@example.test", "Private", "received"));
    await ingest({
      ...email(contact, "Wrong mailbox", "received"),
      eaccount: "another@example.test",
    });
    expect(await counts()).toBe(before);
  });
  it("admits the first reply immediately after an operator assigns a platform mailbox", async () => {
    const sourceId = randomUUID(),
      assigned = "assigned-" + id + "@example.test",
      person = "new-" + id + "@example.test";
    await prisma.mcpServer.create({
      data: {
        ...scope,
        id: sourceId,
        name: "Platform mail",
        slug: "instantly",
        transport: "streamable_http",
        endpoint: "https://mcp.instantly.ai/mcp",
      },
    });
    await prisma.botMcpServer.create({
      data: {
        ...scope,
        botId: bot,
        serverId: sourceId,
        allowAllTools: false,
        allowedTools: ["get_email", "list_emails"],
      },
    });
    await prisma.sendingMailboxAssignment.create({
      data: { email: assigned, userId: id, assignedByUserId: id, displayName: "Morgan Reed" },
    });
    expect(await prisma.recruitingSendingMailbox.count({ where: { mcpServerId: sourceId } })).toBe(
      0,
    );
    const earlier = {
      ...email(person, "Prior campaign outreach", "sent"),
      sourceId,
      eaccount: assigned,
      sender: assigned,
    };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [earlier],
      observedAt: new Date(),
    });
    const arrived = {
      ...email(person, "Fresh first reply", "received"),
      sourceId,
      eaccount: assigned,
      recipients: [assigned],
    };
    const jobs = { enqueue: vi.fn(async () => undefined) };
    expect(
      await receiveInstantlyPush(
        { prisma, jobs },
        { event_type: "reply_received", email_account: assigned },
      ),
    ).toBe(1);
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { threadId: main } }),
    );
    await admitCandidateArrival(deps, actor, main, sourceId, arrived);
    expect(
      await prisma.sessionInput.count({
        where: {
          session: { threadId: platform },
          payload: { path: ["checkinReplyIds"], array_contains: [arrived.providerMessageId] },
        },
      }),
    ).toBe(1);
    const attempted = { ...arrived, providerMessageId: randomUUID(), sourceId: source };
    await admitCandidateArrival(deps, actor, main, source, attempted);
    expect(
      await prisma.sessionInput.count({
        where: {
          session: { userId: id },
          payload: { path: ["checkinReplyIds"], array_contains: [attempted.providerMessageId] },
        },
      }),
    ).toBe(0);
  });
  it("shares a previously unknown sender only after a human chooses the role of the actual recruiting-mailbox read", async () => {
    const key = { ...scope, threadId: main, botId: bot };
    const row = email("new-address@candidate.example.test", "New sender", "received");
    await ingest(row);
    const original = await prisma.$transaction(async (tx) => {
      const m = await createThreadMessageInTransaction(tx, {
        threadId: main,
        role: "user",
        blocks: [{ kind: "text", text: "Which candidate and role does this email belong to?" }],
      });
      await submitConversationInput(tx, key, {
        kind: "message",
        trigger: "user",
        messageId: m.id,
        payload: { text: "Choose a role" },
      });
      return m;
    });
    const run = await prisma.run.create({
      data: { ...key, status: "completed", trigger: "user", sourceMessageId: original.id },
    });
    const provider = {
      id: row.providerMessageId!,
      timestamp_created: row.date!,
      timestamp_email: row.date!,
      message_id: "<original@example.test>",
      subject: row.subject!,
      from_address_email: row.sender!,
      to_address_email_list: sender,
      body: { text: row.body },
      organization_id: randomUUID(),
      ue_type: 2,
      eaccount: sender,
      thread_id: row.providerThreadId!,
    };
    const request = [
      "__rakazoCatalogTool",
      "direct",
      {
        args: { eaccount: sender },
        route: {
          connectorId: "mcp",
          resourceId: source,
          resourceRevision: 1,
          toolName: "native_instantly_list_mailbox_emails",
        },
      },
    ];
    const result = {
      structuredContent: {
        source: "local_native_instantly_rest",
        coverage: { scope: "mailbox", account: sender },
        page: { items: [provider] },
      },
    };
    const mail = () => resolveCandidateMailInboxId(prisma, run, provider.id);
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId: id,
        runId: run.id,
        idempotencyKey: randomUUID(),
        kind: "instantly__instantly__list_mailbox_emails",
        status: "failed",
        request,
        result,
      },
    });
    await expect(mail()).rejects.toThrow();
    await prisma.externalEffect.update({ where: { id: effect.id }, data: { status: "completed" } });
    await expect(
      resolveCandidateMailInboxId(prisma, { ...run, threadId: analytics }, provider.id),
    ).rejects.toThrow();
    await expect(
      resolveCandidateMailInboxId(prisma, { ...run, userId: randomUUID() }, provider.id),
    ).rejects.toThrow();
    await expect(resolveCandidateMailInboxId(prisma, run, randomUUID())).rejects.toThrow();
    const originalRequest = request[2] as {
      args: { eaccount: string };
      route: {
        connectorId: string;
        resourceId: string;
        resourceRevision: number;
        toolName: string;
      };
    };
    await prisma.externalEffect.update({
      where: { id: effect.id },
      data: {
        request: [
          "__rakazoCatalogTool",
          "direct",
          {
            ...originalRequest,
            route: { ...originalRequest.route, toolName: "gmail_list_messages" },
          },
        ],
      },
    });
    await expect(mail()).rejects.toThrow();
    await prisma.externalEffect.update({ where: { id: effect.id }, data: { request } });
    const inboxId = await mail();
    await expect(
      resolveCandidateMailInboxId(prisma, { ...run, trigger: "recruiting_checkin" }, inboxId),
    ).rejects.toThrow();
    const wakes = () =>
      prisma.sessionInput.findMany({
        where: {
          session: scope,
          payload: { path: ["checkinReplyIds"], array_contains: [provider.id] },
        },
        select: { session: { select: { threadId: true } } },
      });
    expect(await wakes()).toEqual([]);
    const choice = await candidateMailChoices(prisma, key, inboxId, original.id);
    expect(choice.roles.map((r) => r.id)).toEqual(expect.arrayContaining([platform, analytics]));
    await prisma.$transaction((tx) =>
      selectCandidateMailRole(tx, key, inboxId, analytics, original.id),
    );
    expect(await wakes()).toEqual([{ session: { threadId: analytics } }]);
    expect(
      (await roleCandidateMailHistory(prisma, actor, analytics, row.sender!)).messages.map(
        (m) => m.providerMessageId,
      ),
    ).toEqual([provider.id]);
    expect((await roleCandidateMailHistory(prisma, actor, platform, row.sender!)).messages).toEqual(
      [],
    );
    await expect(
      prisma.$transaction((tx) => selectCandidateMailRole(tx, key, inboxId, platform, original.id)),
    ).rejects.toThrow("already assigned");
  });
  it("binds a correction to an earlier human role choice only for the same sender and source", async () => {
    const person = "new-role-choice@example.test";
    const key = { ...scope, botId: bot, threadId: main };
    for (const roleId of [platform, analytics]) {
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        emails: [email(person, "Opening", "sent")],
        observedAt: new Date(),
      });
    }
    const arrival = async (subject: string) => {
      const mail = email(person, subject, "received");
      await ingest(mail);
      const wake = await prisma.sessionInput.findFirstOrThrow({
        where: {
          session: { ...scope, threadId: main },
          payload: { path: ["checkinReplyIds"], array_contains: [mail.providerMessageId] },
        },
      });
      const payload = wake.payload as { candidateMailChoice: { inboxId: string }; text: string };
      return { inboxId: payload.candidateMailChoice.inboxId, text: payload.text, mail };
    };
    const ask = async (
      inboxId: string,
      supersedesCandidateMailInboxId?: string,
      sourceMessageId?: string,
    ) => {
      const run = await prisma.run.create({
        data: { ...key, status: "running", trigger: "recruiting_checkin" },
      });
      const tool = cardTools({
        deps: {
          prisma,
          events: {
            pauseRunForInput: (input: Parameters<typeof pauseRunForInput>[1]) =>
              pauseRunForInput(prisma, input),
          },
        },
        operation: async () => ({
          run,
          bot: { id: bot, name: "Kruit" },
          thread: { id: main, groupId: global },
          secrets: { values: [] },
          computer: { flush: async () => undefined },
        }),
      } as never).find((definition) => definition.name === "ask_user")!;
      const args = {
        question: "Which position does this message concern?",
        candidateMailInboxId: inboxId,
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(supersedesCandidateMailInboxId ? { supersedesCandidateMailInboxId } : {}),
      };
      await tool.run!(tool.prepareArguments?.(args) ?? args, { toolCallId: randomUUID() } as never);
      const card = await prisma.message.findFirstOrThrow({ where: { runId: run.id, role: "bot" } });
      return { run, card };
    };
    const privateMail = email(person, "Private Platform details", "received");
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [privateMail],
      observedAt: new Date(),
    });
    const first = await arrival("First note about the opening");
    const attachment = {
      kind: "file" as const,
      artifactId: randomUUID(),
      name: "role-switch-notes.txt",
      mimeType: "text/plain",
      size: 52,
    };
    const humanSource = async (text: string, withFile: boolean, replyToMessageId?: string) =>
      prisma.$transaction(async (tx) => {
        const row = await createThreadMessageInTransaction(tx, {
          threadId: main,
          role: "user",
          replyToMessageId,
          blocks: [{ kind: "text", text }, ...(withFile ? [attachment] : [])],
        });
        await submitConversationInput(tx, key, {
          kind: "message",
          trigger: "user",
          messageId: row.id,
          payload: { text },
        });
        return row.id;
      });
    const instruction = "Read the attached instructions and ask only for missing items.";
    const originalId = await humanSource(instruction, true);
    const signature = "Sign Morgan Reed.";
    const followUpId = await humanSource(signature, false, originalId);
    const prior = await ask(first.inboxId, undefined, followUpId);
    const second = await arrival("I meant Analytics");
    const link = (current: string, old: string) =>
      candidateMailChoices(prisma, key, current, null, old);
    await expect(link(second.inboxId, first.inboxId)).rejects.toThrow(/earlier role choice/);
    expect(
      await answerRunInput(prisma, {
        spaceId: id,
        threadId: main,
        messageId: prior.card.id,
        runId: prior.run.id,
        answeredByUserId: id,
        answer: platform,
      }),
    ).toBe(true);
    await prisma.run.update({
      where: { id: prior.run.id },
      data: { status: "completed", completedAt: new Date() },
    });
    const latest = await arrival("Correction about the position");
    expect(latest.text).toContain(first.inboxId);
    expect(latest.text).toContain("First note about the opening");
    expect((await candidateMailChoices(prisma, key, latest.inboxId)).supersedes).toBeUndefined();
    expect((await link(latest.inboxId, first.inboxId)).supersedes).toMatchObject({
      inboxId: first.inboxId,
      subject: "First note about the opening",
    });
    await expect(link(first.inboxId, first.inboxId)).rejects.toThrow(/earlier role choice/);
    await expect(
      candidateMailChoices(
        prisma,
        { ...key, userId: randomUUID() },
        latest.inboxId,
        null,
        first.inboxId,
      ),
    ).rejects.toThrow();
    const privateInOldThread = {
      ...email(person, "In the earlier Platform thread", "received"),
      providerThreadId: first.mail.providerThreadId,
    };
    await ingest(privateInOldThread);
    const inherited = await link(latest.inboxId, first.inboxId);
    expect(inherited.request).toMatchObject({
      id: followUpId,
      blocks: [{ kind: "text", text: instruction }, attachment, { kind: "text", text: signature }],
    });
    const update = "For Analytics, sign Casey instead.";
    const updateId = await humanSource(update, false, originalId);
    const correction = await ask(latest.inboxId, first.inboxId, updateId);
    expect(correction.card.replyToMessageId).toBe(updateId);
    const detail = (correction.card.blocks as { detail: string }[])[0]!.detail;
    for (const expected of [instruction, attachment.name, signature, update])
      expect(detail).toContain(expected);
    expect(detail.indexOf(signature)).toBeLessThan(detail.indexOf(update));
    expect(detail).toContain("take precedence");
    expect(detail.split(attachment.name)).toHaveLength(2);
    expect(correction.card.blocks).toMatchObject([
      {
        kind: "ask",
        status: "pending",
        candidateMailInboxId: latest.inboxId,
        supersedesCandidateMailInboxId: first.inboxId,
        detail: expect.stringContaining("First note about the opening"),
      },
    ]);
    expect(correction.card.blocks).toMatchObject([
      { detail: expect.stringContaining("Correction about the position") },
    ]);
    expect(
      await answerRunInput(prisma, {
        spaceId: id,
        threadId: main,
        messageId: correction.card.id,
        runId: correction.run.id,
        answeredByUserId: id,
        answer: analytics,
      }),
    ).toBe(true);
    const answered = await prisma.message.findUniqueOrThrow({ where: { id: correction.card.id } });
    expect(answered.blocks).toMatchObject([
      { status: "answered", answer: analytics, supersedesCandidateMailInboxId: first.inboxId },
    ]);
    const receivedBy = async (roleId: string) =>
      (await roleCandidateMailHistory(prisma, actor, roleId, person)).messages
        .filter((message) => message.direction === "received")
        .map((message) => message.providerMessageId);
    expect(new Set(await receivedBy(analytics))).toEqual(
      new Set([first.mail.providerMessageId, latest.mail.providerMessageId]),
    );
    expect(await receivedBy(platform)).toContain(privateMail.providerMessageId);
    const correctingWake = await prisma.sessionInput.findFirstOrThrow({
      where: {
        session: { ...scope, threadId: analytics },
        payload: { path: ["checkinReplyIds"], array_contains: [latest.mail.providerMessageId] },
      },
    });
    expect(correctingWake.payload).toMatchObject({
      checkinReplyIds: [latest.mail.providerMessageId, first.mail.providerMessageId],
      text: expect.stringContaining(first.mail.subject),
    });
    const copied = await prisma.message.findFirstOrThrow({
      where: { id: correctingWake.messageId!, role: "user", threadId: analytics },
    });
    expect(copied.blocks).toEqual([
      { kind: "text", text: instruction },
      attachment,
      { kind: "text", text: signature },
      { kind: "text", text: update },
    ]);
    const wakeText = (correctingWake.payload as { text: string }).text;
    expect(wakeText).toContain(attachment.artifactId);
    expect(wakeText.indexOf(signature)).toBeLessThan(wakeText.indexOf(update));
    expect(wakeText).toContain("take precedence");
    expect(wakeText).not.toContain(privateMail.subject);
    const later = {
      ...email(person, "Re: First note about the opening", "received"),
      providerThreadId: first.mail.providerThreadId,
    };
    await ingest(later);
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, privateInOldThread)).toBe(
      false,
    );
    expect(await roleMayReadCandidateMail(prisma, actor, platform, privateInOldThread)).toBe(true);
    expect(await receivedBy(analytics)).toContain(later.providerMessageId);
    expect(await receivedBy(platform)).not.toContain(later.providerMessageId);
    const wakesFor = (providerId: string) =>
      prisma.sessionInput.findMany({
        where: {
          session: scope,
          trigger: "recruiting_checkin",
          payload: { path: ["checkinReplyIds"], array_contains: [providerId] },
        },
        select: { session: { select: { threadId: true } } },
      });
    expect((await wakesFor(later.providerMessageId)).map((i) => i.session.threadId)).toEqual([
      analytics,
    ]);
    const count = (await wakesFor(first.mail.providerMessageId)).length;
    await ingest(first.mail);
    expect(await wakesFor(first.mail.providerMessageId)).toHaveLength(count);
    await expect(link(first.inboxId, latest.inboxId)).rejects.toThrow(/earlier role choice/);
    for (const changed of [{ sender: "jules@example.test" }, { sourceId: randomUUID() }]) {
      const mail = { ...email(person, "Later subject", "received"), ...changed };
      await projectRecruitingInboxMessages(prisma, actor, {
        conversationId: main,
        emails: [mail],
        observedAt: new Date(),
      });
      const current = await prisma.recruitingInboxMessage.findFirstOrThrow({
        where: {
          ...scope,
          threadId: main,
          sourceId: mail.sourceId,
          email: { path: ["providerMessageId"], equals: mail.providerMessageId },
        },
      });
      expect(await previousCandidateMailChoices(prisma, key, current.id, first.inboxId)).toEqual(
        [],
      );
    }
  });
});
