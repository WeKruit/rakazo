import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConnectorProvider, sessionDriveJob } from "@rakazo/adapter-kit";
import type { RecruitingCorrespondence } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { sendRequestHash } from "./send-confirmation.js";
import { createDb, createRoleCampaign, createThreadMessageInTransaction, roleCampaignKey } from "@rakazo/db"
import { acquireSessionLease, answerRunInput, markSessionInputDelivered, pauseRunForInput, pendingSessionInputs, releaseSessionLease, submitConversationInput } from "@rakazo/domain/conversations"
import { buildRecruitingContactPeople } from "@rakazo/domain/candidates"
import { prepareNativeRecruitingCandidateDecision, readRoleDecisionPeople, recruitingGlobalGroupId, setRecruitingCandidateShortlist } from "@rakazo/domain/roles"
import { projectRecruitingInboxMessages, readRoleActivity, readRoleMailContactAliases, readRoleMailWork } from "@rakazo/domain/mail"
import { roleRequestFacts, setRoleSearchTarget } from "@rakazo/domain/search";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  readRoleMailEvidence,
  readRoleReplyApprovalEvidence,
} from "@rakazo/agent/runtime/role-mail-evidence";
import { createSendConfirmation } from "@rakazo/agent/tools/confirmation";
import { createEffectLedger } from "@rakazo/domain/approvals";
import { feedbackTool } from "@rakazo/agent/tools/recruiting/feedback";
import { recordTools } from "@rakazo/agent/tools/recruiting/records";
import { readActorArtifact } from "./artifact-read.js";
import { LocalArtifactStore } from "./artifacts.js";
import {
  admitCandidateArrival,
  reconcileSavedCandidateReplies,
  roleCandidateMailHistory,
  roleMayReadCandidateMail,
} from "./candidate-mail-arrival.js";
import { readCandidateMailMaterials } from "./candidate-mail-materials.js";
import { matchingCandidateMailRoles, readableCandidateMail } from "./candidate-mail-role-matches.js";
import { offerAccountMailboxCheckins, scanCandidateMailboxes } from "./candidate-mail-scan.js";
import { gmailReceivedFiles } from "./gmail-received-files.js";
import { readableGmailIds } from "./gmail-role-mail.js";
import { runInstantlyWrite } from "./instantly-native-writes.js";
import { createJobReconciler } from "./job-reconciler.js";
import { receiveInstantlyPush } from "./mail-push.js";
import { McpConnector } from "./mcp-connector.js";
import { outreachStops, roleAddressBook, stopContact } from "./outreach-stops.js";
import { executeCandidateContact, reconcileRemovedOutreach } from "./recruiting/candidates/candidate-contact.js";
import { readCandidateRecords } from "./recruiting/candidates/candidate-record.js";
import { executeRecruitingCandidatesTool } from "./recruiting/candidates/candidates-tool.js";
import { listRecruitingAccountContacts } from "./recruiting/roles/account.js";
import { startRecruitingCheckin } from "./recruiting-checkin.js";
import { storeSentRecruitingEmail } from "./recruiting-sent-mail.js";
import * as correspondence from "./recruiting-reads.js";
import { candidateMailCardRefusal, requireStandaloneCorrespondence } from "./send-cards.js";
import { mcpFetch, TEST_NETWORK } from "./testing/mcp-connector-fixture.js";

/** Contacts reads the account's read model; in production the job queue rebuilds it. */
async function listBuilt(
  prisma: Parameters<typeof buildRecruitingContactPeople>[0],
  actor: Parameters<typeof buildRecruitingContactPeople>[1],
  input: Parameters<typeof listRecruitingAccountContacts>[2],
) {
  await buildRecruitingContactPeople(prisma, actor);
  return listRecruitingAccountContacts(prisma, actor, input);
}

// The Gmail recovery cases exercise the optional mailbox path. Production currently
// lists only calendar as a user connection. The scanner reads that list at import time.
vi.mock("@rakazo/core", () =>
  import("./testing/gmail-user-connection.js").then((m) => m.coreWithGmail()),
);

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
    analytics = randomUUID(),
    approvalRole = randomUUID();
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
    for (const roleId of [platform, analytics, approvalRole]) {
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
  it("reads an unindexed reply from the candidate's original Gmail thread, preserving scope and replay", async () => {
    const gmail = randomUUID();
    const person = "candidate-live-history@example.test";
    await prisma.mcpServer.create({ data: { ...scope, id: gmail, name: "Live Gmail", slug: gmail, endpoint: GMAIL_MCP_ENDPOINT, transport: "streamable_http" } });
    await prisma.botMcpServer.create({ data: { ...scope, serverId: gmail, botId: bot, allowAllTools: true } });
    const original = { ...email(person, "Original outreach", "sent"), sourceId: gmail };
    await projectRecruitingInboxMessages(prisma, actor, { roleId: platform, emails: [original], observedAt: new Date() });
    const inbound = randomUUID(), threadId = original.providerThreadId;
    const messages = [
      { id: original.providerMessageId, threadId, sender, toRecipients: [person], subject: original.subject, plaintextBody: original.body, date: original.date, labelIds: ["SENT"] },
      { id: inbound, threadId, sender: person, toRecipients: [sender], subject: "My question", plaintextBody: "Can you share the salary range?", date: new Date().toISOString(), labelIds: ["INBOX"] },
    ];
    let nextPageToken: string | undefined;
    const connector: Pick<ConnectorProvider, "execute"> = {
      async *execute(call) {
        if (call.route?.resourceId === gmail && call.route.toolName === "get_thread") {
          expect(call.args.threadId).toBe(threadId);
          yield { type: "result", data: { structuredContent: { id: threadId, messages, nextPageToken } } };
          return;
        }
        yield { type: "error", message: "No other connected original" };
      },
    };
    const run = await prisma.run.create({ data: { ...scope, threadId: platform, botId: bot, trigger: "user", status: "running" } });
    try {
      const read = () => executeRecruitingCandidatesTool(
        { prisma, artifacts: {} as never, connector },
        { actor, runId: run.id, threadId: platform, botId: bot },
        { operation: "mail_history", email: person },
        { ...scope, botId: bot, runId: run.id, operationId: run.id, traceId: run.id, signal: new AbortController().signal },
      );
      for (let i = 0; i < 2; i++) expect(await read()).toMatchObject({
        coverage: { gmail: { status: "checked_threads", threads: 1 } },
        messages: expect.arrayContaining([expect.objectContaining({ providerMessageId: inbound, body: "Can you share the salary range?" })]),
      });
      nextPageToken = "source-did-not-return-entire-thread";
      expect(await read()).toMatchObject({ coverage: { gmail: { status: "read_incomplete" } } });
      expect(await prisma.recruitingInboxMessage.count({ where: { sourceId: gmail, roleId: platform, direction: "received" } })).toBe(1);
      expect((await roleCandidateMailHistory(prisma, actor, analytics, person)).messages).toEqual([]);
    } finally {
      await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
      await prisma.mcpServer.delete({ where: { id: gmail } });
    }
  });

  it("shows the selected draft and each actual approval recipient only inside their role", async () => {
    const run = await prisma.run.create({data:{...scope,threadId:platform,botId:bot,trigger:"user",status:"completed"}});
    await prisma.message.create({data:{threadId:platform,seq:1000,role:"user",blocks:[{
      kind:"text",text:"Draft an introduction",recruitingContext:{contact:{name:"Test Person",reference:"person1",intent:"email_draft"}}
    }]}});
    const address="selected@example.test";
    await prisma.mcpServer.create({data:{...scope,name:"Gmail",slug:"my-mail",endpoint:GMAIL_MCP_ENDPOINT,transport:"streamable_http"}});
    const request={emails:[{to:[address],subject:"Introduction"}],candidateBindings:{[address]:{candidateKey:"person1"}}};
    const effect=await prisma.externalEffect.create({data:{spaceId:id,runId:run.id,kind:"mcp__my-mail__send_message",idempotencyKey:randomUUID(),status:"intended",request,result:{gmailSend:true}}});
    const read=()=>readRoleMailWork(prisma,actor,platform,platform);
    expect(await read()).toMatchObject([{recipient:"Test Person",state:"requested"}]);
    const card = await prisma.$transaction((tx) => createThreadMessageInTransaction(tx, {
      threadId: platform, runId: run.id, botId: bot, role: "bot",
      blocks: [{
        kind: "ask", text: "Send the introduction?", status: "pending",
        approvalEffectId: effect.id, approvalEvidenceHash: sendRequestHash(request),
        actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Discard" }],
      }],
    }));
    expect(await read()).toMatchObject([{recipient:address,state:"approval"}]);
    expect(await readRoleMailWork(prisma,actor,analytics,analytics)).toEqual([]);
    expect(await answerRunInput(prisma, {
      spaceId: id, threadId: platform, runId: run.id, messageId: card.id,
      answeredByUserId: actor.userId, answer: "allow",
    })).toBe(true);
    expect(await read()).toMatchObject([{ recipient: address, state: "approved" }]);
    await prisma.externalEffect.update({where:{id:effect.id},data:{status:"completed",result:{emails:[{to:address,status:"sent",result:{structuredContent:{to:address,sent:true,messageId:"abc"}}}]}}});
    expect(await read()).toMatchObject([{recipient:address,state:"sent"}]);
    const campaignId=randomUUID(), other="other@example.test";
    await createRoleCampaign(prisma,{...scope,roleId:platform,key:randomUUID(),mcpServerId:source,link:"own"},{campaignId,staged:{other:{email:other}},drafts:{[other]:{subject:"Second intro"}}});
    expect((await read()).find(row=>row.recipient===other)?.state).toBe("draft");
    const activation=await prisma.externalEffect.create({data:{spaceId:id,runId:run.id,idempotencyKey:randomUUID(),kind:"instantly__instantly__activate_campaign",status:"completed",
      request:{recipients:[other]},result:{structuredContent:{source:"local_native_instantly_rest",result:{
        campaignId,recipients:[other],activated:true,emailed:[],emailedAt:{},notEmailedYet:[other]}}}}});
    await prisma.message.create({data:{threadId:platform,runId:run.id,botId:bot,seq:1002,role:"bot",blocks:[{kind:"ask",status:"answered",answer:"allow",approvalEffectId:activation.id}]}});
    expect((await read()).find(row=>row.recipient===other)?.state).toBe("queued");
    await prisma.externalEffect.create({data:{spaceId:id,runId:run.id,idempotencyKey:randomUUID(),kind:"instantly__instantly__get_campaign",status:"completed",
      request:[null,null,{route:{resourceId:source}}],result:{structuredContent:{source:"local_native_instantly_rest",result:{
        id:campaignId,emailed:[other],emailedAt:{[other]:new Date(activation.createdAt.getTime()+1000).toISOString()}}}}}});
    expect((await read()).find(row=>row.recipient===other)?.state).toBe("contacted");
  });
  it("files a fresh subject in the role that corresponded with the sender, never in Kruit", async () => {
    const address = randomUUID() + "@example.test";
    // Both roles wrote to this person; the later letter came from Analytics.
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform, emails: [{ ...email(address, "Security opening", "sent"), date: "2026-01-01T00:00:00Z" }],
      observedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: analytics, emails: [{ ...email(address, "Analytics opening", "sent"), date: "2026-02-01T00:00:00Z" }],
      observedAt: new Date("2026-02-01T00:00:00Z"),
    });
    const incoming = { ...email(address, "Another opening", "received"), body: "I'd like to discuss your Infrastructure opening." };
    await ingest(incoming);
    const rows = await prisma.recruitingInboxMessage.findMany({
      where: { ...scope, email: { path: ["providerMessageId"], equals: incoming.providerMessageId } },
      select: { roleId: true },
    });
    expect(rows).toEqual([{ roleId: analytics }]);
    expect(await prisma.sessionInput.count({ where: {
      session: { threadId: main }, payload: { path: ["checkinReplyIds"], array_contains: [incoming.providerMessageId] },
    } })).toBe(0);
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, incoming)).toBe(true);
    expect(await roleMayReadCandidateMail(prisma, actor, platform, incoming)).toBe(false);
  });
  it("files a reply the mail service tagged to an older role's thread in the role that wrote last", async () => {
    // Instantly guesses a reply's campaign and thread when one person is a lead in several of the
    // account's campaigns on the same mailbox (help.instantly.ai/en/articles/8797578). Stage 12-18:
    // a reply to Analytics' 20:25 letter came back tagged with Platform's 11:15 campaign and thread.
    const address = randomUUID() + "@example.test";
    const platformCampaign = randomUUID(), analyticsCampaign = randomUUID();
    const older = { ...email(address, "Security opening", "sent"), campaignId: platformCampaign, date: "2026-03-01T11:15:00Z" };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform, emails: [older], observedAt: new Date("2026-03-01T11:15:00Z"),
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: analytics,
      emails: [{ ...email(address, "Analytics opening", "sent"), campaignId: analyticsCampaign, date: "2026-03-01T20:25:51Z" }],
      observedAt: new Date("2026-03-01T20:25:51Z"),
    });
    const incoming = {
      ...email(address, "Re: Analytics opening", "received"),
      campaignId: platformCampaign,
      providerThreadId: older.providerThreadId,
      date: "2026-03-01T20:26:05Z",
    };
    await ingest(incoming);
    const rows = await prisma.recruitingInboxMessage.findMany({
      where: { ...scope, email: { path: ["providerMessageId"], equals: incoming.providerMessageId } },
      select: { roleId: true },
    });
    expect(rows).toEqual([{ roleId: analytics }]);
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, incoming)).toBe(true);
    expect(await roleMayReadCandidateMail(prisma, actor, platform, incoming)).toBe(false);
  });
  it("files a reply tagged with another account's campaign in the role that wrote to them", async () => {
    // Stage 12-18 a82368c0: the reply to this account's only letter came back tagged with a
    // campaign from an earlier, deleted test account on the same mailbox, and was dropped.
    const address = randomUUID() + "@example.test";
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: approvalRole,
      emails: [{ ...email(address, "Data opening", "sent"), campaignId: randomUUID(), date: "2026-04-01T21:25:27Z" }],
      observedAt: new Date("2026-04-01T21:25:27Z"),
    });
    const incoming = {
      ...email(address, "Re: Data opening", "received"),
      campaignId: randomUUID(),
      date: "2026-04-01T21:25:38Z",
    };
    expect(await roleMayReadCandidateMail(prisma, actor, approvalRole, incoming)).toBe(true);
  });
  it("delivers a new subject in full to the one role and replays the same notification once across workers", async () => {
    await prisma.recruitingRole.updateMany({ where: { id: { in: [analytics, approvalRole] } }, data: { archivedAt: new Date() } });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [email(contact, "First outreach", "sent")],
      observedAt: new Date(),
    });
    const inbound = email(contact, "A different subject", "received");
    await Promise.all([ingest(inbound), ingest(inbound)]);
    const where = { session: { threadId: platform }, trigger: "recruiting_checkin" };
    const inputs = await prisma.sessionInput.findMany({ where });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.payload).toMatchObject({
      checkinReplyIds: [inbound.providerMessageId],
      text: expect.stringContaining(inbound.body),
    });
    await ingest(inbound);
    expect(await prisma.sessionInput.count({ where })).toBe(1);
    await prisma.recruitingRole.updateMany({ where: { id: { in: [analytics, approvalRole] } }, data: { archivedAt: null } });
  });
  it("files distinct same-name parts once across delivery, interrupted filing and concurrent new runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mail-parts-"));
    const artifacts = new LocalArtifactStore(dir);
    const groupId = (await prisma.thread.findUniqueOrThrow({ where: { id: platform } })).groupId!;
    const address = randomUUID() + "@example.test";
    const candidateKey = "email:" + address;
    const campaignId = randomUUID();
    const sent = { ...email(address, "Invitation", "sent"), campaignId };
    const incoming = {
      ...email(address, "Materials", "received"),
      campaignId,
      body: "My files and contact @work.",
      providerThreadId: sent.providerThreadId,
    };
    await createRoleCampaign(
      prisma,
      {
        ...scope,
        key: randomUUID(),
        roleId: platform,
        mcpServerId: source,
        link: "own",
      },
      {
        campaignId,
        leads: { [candidateKey]: { email: address, leadId: randomUUID() } },
      },
    );
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [sent],
      observedAt: new Date(),
    });
    await ingest(incoming);
    await ingest(incoming);
    const makeRun = () =>
      prisma.run.create({
        data: {
          ...scope,
          botId: bot,
          threadId: platform,
          trigger: "user",
          status: "completed",
        },
      });
    const [first, next] = await Promise.all([makeRun(), makeRun()]);
    const effects = createEffectLedger(prisma);
    const inputScope = {
      ...scope,
      roleId: platform,
      threadId: platform,
      botId: bot,
      sessionId: id,
      hideVendors: true,
    };
    const tool = recordTools({ prisma, artifacts, events: {} as never }, new Set()).find(
      (tool) => tool.name === "recruiting_notes",
    )!;
    const remembered = new Map<string, string>();
    let interruptAfterCommit: string | undefined;
    const run = (args: Record<string, unknown>, runId: string, invocationId = randomUUID()) =>
      tool.run(args, {
        scope: inputScope,
        operationId: runId,
        invocationId,
        signal: new AbortController().signal,
        services: {
          effects,
          confirmation: createSendConfirmation({ prisma, effects }),
        },
        progress: vi.fn(),
        memo: {
          getMemo: async () => remembered.get(invocationId),
          setMemo: async (_name, value) => {
            if (interruptAfterCommit === invocationId) {
              interruptAfterCommit = undefined;
              throw Error("worker stopped after filing");
            }
            if (typeof value === "string") remembered.set(invocationId, value);
          },
        },
      });
    const bytes = [Buffer.from("%PDF-1 First"), Buffer.from("%PDF-1 Second")];
    const fetchFiles = (runId: string) =>
      gmailReceivedFiles(
        async () =>
          Response.json({
            id: incoming.providerMessageId,
            threadId: incoming.providerThreadId,
            labelIds: ["INBOX"],
            payload: {
              headers: [{ name: "From", value: address }],
              parts: bytes.map((body, index) => ({
                filename: "materials.pdf",
                partId: String(index),
                mimeType: "application/pdf",
                body: { size: body.length, data: body.toString("base64url") },
              })),
            },
          }),
        { prisma, artifacts },
        { ...scope, botId: bot, groupId, sourceId: source, runId },
        {
          message: incoming.providerMessageId!,
          thread: incoming.providerThreadId!,
          sender: address,
        },
        new AbortController().signal,
        async () => {},
      );
    try {
      const [files, replay] = await Promise.all([fetchFiles(first.id), fetchFiles(next.id)]);
      expect(replay).toEqual(files);
      expect(files).toHaveLength(2);
      expect(files[0]!.id).not.toBe(files[1]!.id);
      const base = {
        operation: "archive_material",
        sourceId: source,
        providerMessageId: incoming.providerMessageId,
        ownerEmail: address,
      };
      const commands = files.map((f) => ({
        ...base,
        category: "other",
        source: { kind: "attachment", artifactId: f.id },
      }));
      const receipts = () =>
        prisma.externalEffect.count({
          where: {
            spaceId: id,
            kind: "recruiting_mail_material",
            status: "completed",
            result: {
              path: ["providerMessageId"],
              equals: incoming.providerMessageId!,
            },
          },
        });
      // This is the durable state if the worker stops after claiming the old call.
      const invocation = randomUUID();
      await effects.claim({
        scope: inputScope,
        runId: first.id,
        kind: "recruiting_mail_material",
        idempotencyKey: JSON.stringify(["pi-tool", "main", invocation]),
        request: commands[0]!,
      });
      interruptAfterCommit = invocation;
      await expect(run(commands[0]!, first.id, invocation)).rejects.toThrow(
        "worker stopped after filing",
      );
      expect(await receipts()).toBe(1);
      const saved = await run(commands[0]!, first.id, invocation);
      expect(await run(commands[0]!, first.id, invocation)).toEqual(saved);
      await Promise.all(
        commands.flatMap((command) => [run(command, first.id), run(command, next.id)]),
      );
      expect(await receipts()).toBe(2);
      const pendingId = randomUUID();
      const pending = await effects.claim({
        scope: inputScope,
        runId: first.id,
        kind: "recruiting_mail_material",
        idempotencyKey: JSON.stringify(["pi-tool", "main", pendingId]),
        request: commands[0]!,
      });
      expect(await run(commands[0]!, first.id, pendingId)).toEqual(saved);
      remembered.clear();
      expect(await run(commands[0]!, first.id, pendingId)).toEqual(saved);
      expect(
        await prisma.externalEffect.findUniqueOrThrow({ where: { id: pending.effectId } }),
      ).toMatchObject({ status: "completed" });
      expect(await receipts()).toBe(2);
      const duplicateId = randomUUID();
      expect(await run(commands[0]!, next.id, duplicateId)).toEqual(saved);
      await expect(run(commands[1]!, next.id, duplicateId)).rejects.toThrow();
      const read = () =>
        readCandidateMailMaterials(prisma, actor, {
          roleId: platform,
          candidateKeys: ["sourced:" + candidateKey],
        });
      expect((await read()).items).toHaveLength(2);
      for (const [index, file] of files.entries())
        expect(
          Buffer.from(
            (
              await readActorArtifact({ prisma, artifacts }, actor, {
                artifactId: file.id,
              })
            ).bytes,
          ),
        ).toEqual(bytes[index]);
      const contact = {
        ...base,
        category: "contact",
        source: { kind: "text", text: "@work" },
      };
      const currentChannel = async () =>
        (await read()).items.find((entry) => entry.category === "contact")?.channel;
      const firstPreference = { ...contact, channel: "work chat", preferredContact: true };
      const previousCall = randomUUID();
      await run(firstPreference, first.id);
      await run(firstPreference, next.id, previousCall);
      await run({ ...firstPreference, channel: "team chat" }, next.id);
      await run(firstPreference, next.id, previousCall);
      expect(await currentChannel()).toBe("team chat");
      await run(firstPreference, next.id);
      expect(await currentChannel()).toBe("work chat");
      expect(await receipts()).toBe(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("displays and searches an account contact by its native verified email without admitting another role or an unverified address", async () => {
    const profile = "directory-" + id,
      key = "linkedin:/in/" + profile;
    const address = "directory-" + id + "@candidate.example.test";
    const unverified = "unverified-" + id + "@candidate.example.test";
    await prisma.recruitingCandidate.create({ data: { roleId: platform, candidateKey: key } });
    const server = await prisma.mcpServer.create({
      data: {
        ...scope,
        name: "test enrich",
        slug: "test-enrich",
        transport: "streamable_http",
        endpoint: "https://mcp.fullenrich.com/mcp",
      },
    });
    const run = await prisma.run.create({
      data: { ...scope, botId: bot, threadId: platform, trigger: "user", status: "completed" },
    });
    const requestId = await prisma.$transaction(async (tx) => {
      const human = await createThreadMessageInTransaction(tx, {
        threadId: platform,
        role: "user",
        blocks: [{ kind: "text", text: "Find ten people for this role." }],
      });
      await setRoleSearchTarget(tx, { ...scope, roleId: platform }, human, { asked: 10 });
      return human.id;
    });
    const typed = `email:${address}`,
      campaignId = randomUUID();
    await createRoleCampaign(
      prisma,
      { ...scope, key: randomUUID(), roleId: platform, mcpServerId: source, link: "own" },
      { campaignId, leads: { [typed]: { email: address, leadId: randomUUID() } } },
    );
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [{ ...email(address, "Confirmed manual first send", "sent"), campaignId }],
      observedAt: new Date(),
    });

    const outgoing = await prisma.recruitingInboxMessage.findFirstOrThrow({ where: { roleId: platform, searchText: { contains: address } } });
    const incoming = {
      ...email(address, "My resume", "received"),
      originalProviderMessageId: (outgoing.email as { providerMessageId: string }).providerMessageId,
      campaignId,
      body: "Here is my resume https://example.test/candidate-resume.",
    };
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [incoming],
      observedAt: new Date(),
    });
    const effects = createEffectLedger(prisma);
    const notes = recordTools({ prisma, events: {} as never }, new Set()).find(
      (tool) => tool.name === "recruiting_notes",
    )!;
    const archived = await notes.run(
      {
        operation: "archive_material",
        category: "resume",
        source: { kind: "url", url: "https://example.test/candidate-resume" },
        sourceId: source,
        providerMessageId: incoming.providerMessageId,
        ownerEmail: address,
        currentResume: true,
      },
      {
        scope: {
          ...scope,
          threadId: platform,
          roleId: platform,
          botId: bot,
          sessionId: id,
          hideVendors: true,
        },
        operationId: run.id,
        invocationId: randomUUID(),
        signal: new AbortController().signal,
        services: { effects, confirmation: createSendConfirmation({ prisma, effects }) },
        progress: vi.fn(),
        memo: { getMemo: async () => undefined, setMemo: async () => undefined },
      },
    );
    const materials = (person: string, roleId = platform) =>
      readCandidateMailMaterials(prisma, actor, {
        roleId,
        candidateKeys: [`sourced:${person}`],
      }).then((receipt) => receipt.items);
    expect(archived).toMatchObject({
      candidateKey: `sourced:${typed}`,
      source: { kind: "url", url: "https://example.test/candidate-resume" },
    });
    expect(await materials(typed)).toContainEqual(archived);
    expect(await materials(key)).toEqual([]);
    const progress = () =>
      roleRequestFacts(prisma, actor, [platform]).then((facts) => facts.get(platform)!.progress);
    const before = await progress();
    expect(before).toMatchObject({ requestId, target: 10, counted: 0, remaining: 10 });
    const receipt = await prisma.externalEffect.create({
      data: {
        spaceId: id,
        runId: run.id,
        kind: "mcp__test-enrich__native_find_emails",
        status: "completed",
        idempotencyKey: randomUUID(),
        request: [
          "__rakazoCatalogTool",
          "direct",
          {
            route: {
              connectorId: "mcp",
              resourceId: server.id,
              resourceRevision: server.revision,
              toolName: "native_find_emails",
            },
            args: { people: [] },
          },
        ],
        result: {
          structuredContent: {
            people: [
              {
                linkedin_url: "https://www.linkedin.com/in/" + profile,
                emails: [
                  { address: unverified, type: "work", status: "UNKNOWN" },
                  { address, type: "work", status: "DELIVERABLE" },
                ],
              },
            ],
          },
        },
      },
    });
    const find = (query: string, roleId = platform) =>
      listBuilt(prisma, actor, {
        filters: { roleIds: [roleId], query },
        limit: 1,
      });
    expect((await find(address.toUpperCase())).items).toMatchObject([
      { personKey: key, email: address },
    ]);
    expect((await find(unverified)).total).toBe(0);
    expect((await find(address, analytics)).total).toBe(0);
    expect(
      (
        await listBuilt(prisma, actor, {
          filters: { roleIds: [platform] },
          limit: 50,
        })
      ).items.find((row) => row.personKey === key)?.email,
    ).toBe(address);
    expect(
      (
        await readCandidateRecords(prisma, actor, {
          roleId: analytics,
          threadId: analytics,
          emails: [address],
        })
      ).get(address)?.candidateKey,
    ).toBeNull();
    const record = (
      await readCandidateRecords(prisma, actor, {
        roleId: platform,
        threadId: platform,
        emails: [address],
      })
    ).get(address);
    expect(record?.candidateKey).toBe(key);
    expect((await find(address)).total).toBe(1);
    expect(
      await prisma
        .$transaction((tx) => readRoleMailContactAliases(tx, actor, platform, [`sourced:${typed}`]))
        .then((mapping) => mapping.get(`sourced:${typed}`)),
    ).toContain(`sourced:${key}`);
    const rolePage = await (await import("./recruiting-reads.js")).getRecruitingRoleCandidates(
      { prisma } as never,
      actor,
      { threadId: platform } as never,
      { threadId: platform, query: address },
    );
    expect(rolePage.items.map((x) => x.key)).toEqual([`sourced:${key}`]);
    expect(await materials(key)).toContainEqual(archived);
    expect(await materials(key, analytics)).toEqual([]);
    expect(await progress()).toEqual(before);
    const otherProfile = "distinct-" + id,
      otherKey = "linkedin:/in/" + otherProfile;
    await prisma.recruitingCandidate.create({ data: { roleId: platform, candidateKey: otherKey } });
    await prisma.externalEffect.create({
      data: {
        spaceId: id,
        runId: run.id,
        kind: receipt.kind,
        status: "completed",
        idempotencyKey: randomUUID(),
        request: receipt.request!,
        result: {
          structuredContent: {
            people: [
              {
                linkedin_url: "https://www.linkedin.com/in/" + otherProfile,
                emails: [{ address, type: "work", status: "DELIVERABLE" }],
              },
            ],
          },
        },
      },
    });
    expect(await materials(key)).toEqual([]);
    expect(await materials(otherKey)).toEqual([]);
    expect(await materials(typed)).toEqual([]);
    expect(
      (
        await readCandidateRecords(prisma, actor, {
          roleId: platform,
          threadId: platform,
          emails: [address],
        })
      ).get(address),
    ).toMatchObject({ candidateKey: null, identityAmbiguous: true });
    expect(await progress()).toEqual(before);
  });
  it("reads one registered address per person and resolves shared addresses by the original role thread", async () => {
    const contactEmail = "Adam.ylol@wekruit.com";
    const key = "contact:" + contactEmail.toLowerCase();
    await prisma.recruitingCandidate.createMany({
      data: [platform, analytics].map((roleId) => ({
        roleId, candidateKey: key, contactEmail, contactName: "Adam.ylol",
      })),
    });
    const page = await correspondence.getRecruitingRoleCandidates(
      { prisma } as never, actor, { threadId: platform } as never,
      { threadId: platform, query: contactEmail },
    );
    expect(page.items.map((person) => [person.key, person.email?.toLowerCase()])).toEqual([
      ["sourced:" + key, contactEmail.toLowerCase()],
    ]);
    const record = await readCandidateRecords(prisma, actor, {
      roleId: platform, threadId: platform, emails: [contactEmail],
    });
    expect(record.get(contactEmail.toLowerCase())?.candidateKey).toBe(key);
    const first = email(contactEmail, "Invitation", "sent");
    const incoming = email(contactEmail, "Re: Invitation", "received");
    const newThreadRoles = await matchingCandidateMailRoles(prisma, actor, incoming);
    // Candidate mail goes to exactly one role, never to Kruit (user rule 2026-12-13 16:39).
    expect(newThreadRoles).toHaveLength(1);
    expect([platform, analytics, approvalRole]).toContain(newThreadRoles[0]!.id);
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform, observedAt: new Date(), emails: [first],
    });
    const inOriginal = await matchingCandidateMailRoles(prisma, actor, {
      ...incoming, providerThreadId: first.providerThreadId,
    });
    expect(inOriginal.map(r => r.id)).toEqual([platform]);
  });

  async function addSourcedProfile(roleId: string, personKey: string, address: string) {
    const run = await prisma.run.create({
      data: { ...scope, botId: bot, threadId: roleId, trigger: "user", status: "completed" },
    });
    const artifact = await prisma.artifact.create({
      data: {
        ...scope,
        name: "Saved source row",
        mimeType: "application/json",
        size: 3,
        hash: "a".repeat(64),
        storageKey: randomUUID(),
      },
    });

    const effect = await prisma.externalEffect.create({
      data: {
        spaceId: actor.spaceId,
        runId: run.id,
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
        rowCount: 1,
      },
    });
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey: personKey } });
    await prisma.recruitingCandidateOccurrence.create({
      data: {
        roleId,
        candidateKey: personKey,
        pageId: effect.id,
        rowIndex: 0,
        email: address,
        name: "Synthetic saved person",
        linkedinUrl: personKey.startsWith("linkedin:")
          ? "https://www.linkedin.com" + personKey.slice("linkedin:".length)
          : null,
        issues: [],
      },
    });
  }
  it("presents an email registration and one matching sourced profile as one person before sending", async () => {
    const address = `source-alias-${id}@example.test`;
    const registration = `contact:${address}`;
    const sourceKey = `source-row:${id}:0`;
    await prisma.recruitingCandidate.create({
      data: { roleId: platform, candidateKey: registration, contactEmail: address.toUpperCase(), contactName: "Synthetic saved person" },
    });
    await addSourcedProfile(platform, sourceKey, address);
    const page = () => correspondence.getRecruitingRoleCandidates(
      { prisma } as never, actor, { threadId: platform } as never, { threadId: platform, query: address },
    );
    const record = () => readCandidateRecords(prisma, actor, {
      roleId: platform, threadId: platform, emails: [address],
    }).then((records) => records.get(address));
    expect(await page()).toMatchObject({ total: 1, items: [{ key: `sourced:${sourceKey}` }] });
    expect(await record()).toMatchObject({ candidateKey: sourceKey, mail: { sent: 0, received: 0 } });
    const decisions = await prisma.$transaction((tx) =>
      readRoleDecisionPeople(tx, actor, platform, [registration, sourceKey]),
    );
    expect(decisions.map((row) => row.stateKey)).toEqual([sourceKey, sourceKey]);
    await prisma.recruitingCandidate.update({
      where: { roleId_candidateKey: { roleId: platform, candidateKey: registration } },
      data: { revision: 1, shortlisted: true, shortlistedAt: new Date(), verdict: { fit: "good_example" } },
    });
    expect(await record()).toMatchObject({ candidateKey: sourceKey, verdict: "good_example" });
    expect(await page()).toMatchObject({ total: 1, items: [{ key: `sourced:${sourceKey}`, shortlisted: true }] });
    expect((await listBuilt(prisma, actor, {
      filters: { query: address, roleIds: [platform] }, limit: 10,
    })).items.map((item) => item.personKey)).toEqual([sourceKey]);
    await addSourcedProfile(platform, `source-row:${id}:1`, address);
    expect((await page()).total).toBe(3);
    expect(await record()).toMatchObject({ candidateKey: null, identityAmbiguous: true });
  });

  async function decideMember(
    roleId: string,
    candidateKey: string,
    displayName: string,
    operation: "hold" | "pass" | "resume",
    expectedRevision: number,
    connector?: Pick<ConnectorProvider, "execute">,
    removeFromRole = false,
  ) {
    const threadId = roleId;
    const effects = createEffectLedger(prisma);
    const services = { effects, confirmation: createSendConfirmation({ prisma, effects }) };
    const text = removeFromRole ? "Remove this person from this role." : `${operation} this person for this role.`;
    const msg = await prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text }],
      }),
    );
    const run = await prisma.run.create({
      data: {
        ...scope,
        threadId,
        botId: bot,
        sourceMessageId: msg.id,
        status: "running",
        trigger: "user",
      },
    });
    const input = {
      roleId,
      expectedRoleRevision: 1,
      operation,
      ...(removeFromRole ? { removeFromRole } : {}),
      target: "candidate" as const,
      candidateKeys: [candidateKey],
      candidateRevisions: [{ candidateKey, expectedRevision }],
      intent: { basis: "direct", quote: text },
      summary: text,
      sourceRefs: [],
    };
    try {
      if (!connector) {
        const preview = await prepareNativeRecruitingCandidateDecision(
          prisma,
          actor,
          { runId: run.id, threadId, botId: bot, sourceMessageId: msg.id },
          input,
        );
        expect(preview.candidateNames).toEqual([displayName]);
        if (expectedRevision === 0)
          expect(await prisma.recruitingCandidate.count({ where: { roleId, candidateKey } })).toBe(
            0,
          );
      }
      return await feedbackTool({ prisma, connector, events: {} as never }).run(input, {
        scope: { ...scope, threadId, botId: bot, sessionId: run.id, roleId, hideVendors: true },
        operationId: run.id,
        invocationId: randomUUID(),
        services,
        signal: new AbortController().signal,
        progress: vi.fn(),
        memo: { getMemo: async () => undefined, setMemo: async () => {} },
      });
    } finally {
      await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
    }
  }

  it("holds and resumes a contact proven by the role's first invitation, then bookmarks that same person", async () => {
    const address = `decision-${id}@example.test`;
    const candidateKey = "email:" + address,
      campaignId = randomUUID();
    const roleId = platform,
      threadId = platform;
    await createRoleCampaign(
      prisma,
      { ...scope, roleId, key: randomUUID(), mcpServerId: source, link: "own" },
      {
        campaignId,
        leads: { [candidateKey]: { email: address, leadId: randomUUID() } },
      },
    );
    const bookmark = (role: string, expectedRevision: number) =>
      setRecruitingCandidateShortlist(prisma, actor, {
        threadId: role,
        roleId: role,
        candidateKey,
        expectedRevision,
        shortlisted: true,
      });
    await expect(bookmark(roleId, 0)).rejects.toThrow();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [{ ...email(address, "First invitation", "sent"), campaignId }],
      observedAt: new Date(),
    });
    await expect(bookmark(analytics, 0)).rejects.toThrow();
    const decide = (operation: "hold" | "pass" | "resume", revision: number) =>
      decideMember(roleId, candidateKey, address, operation, revision);
    const blocked = async (role: string) =>
      (await outreachStops(prisma, actor, role, [address])).get(address);
    await expect(decide("hold", 0)).resolves.toMatchObject({ status: "recorded" });
    expect(await blocked(roleId)).toBe("on_hold");
    const sendRefusal = () =>
      candidateMailCardRefusal(prisma, { ...scope, roleId }, [address], new Date());
    expect(await sendRefusal()).toMatch(/on hold/i);
    expect(await blocked(analytics)).toBeUndefined();
    expect(
      (await readCandidateRecords(prisma, actor, { roleId, threadId, emails: [address] })).get(
        address,
      )?.decision?.operation,
    ).toBe("hold");
    await expect(decide("pass", 0)).rejects.toThrow();
    await expect(decide("pass", 1)).resolves.toMatchObject({ status: "recorded" });
    expect(await blocked(roleId)).toBe("passed");
    await expect(decide("resume", 2)).resolves.toMatchObject({ status: "recorded" });
    expect(await blocked(roleId)).toBeUndefined();
    expect(await sendRefusal()).toBeUndefined();
    expect(await bookmark(roleId, 3)).toMatchObject({
      candidateKey,
      revision: 4,
      shortlisted: true,
    });
    expect(
      await prisma.recruitingCandidateOccurrence.count({ where: { roleId, candidateKey } }),
    ).toBe(0);
  });
  it("opens a recruiter-named contact only after its own lead and actual sent mail, keeping the role and materials key", async () => {
    const address = `named-${id}@example.test`;
    const candidateKey = `email:${address}`;
    const roleId = platform,
      threadId = roleId,
      campaignId = randomUUID();
    await createRoleCampaign(
      prisma,
      { ...scope, key: randomUUID(), roleId, mcpServerId: source, link: "own" },
      {
        campaignId,
        eaccount: sender,
        leads: { [candidateKey]: { email: address, leadId: randomUUID() } },
      },
    );
    const record = async (forRole: string) =>
      (
        await readCandidateRecords(prisma, actor, {
          roleId: forRole,
          threadId: forRole,
          emails: [address],
        })
      ).get(address);
    expect((await record(roleId))?.candidateKey).toBeNull();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId,
      emails: [{ ...email(address, "First invitation", "sent"), campaignId }],
      observedAt: new Date(),
    });
    expect(await record(roleId)).toMatchObject({ candidateKey, mail: { sent: 1, received: 0 } });
    expect((await record(analytics))?.candidateKey).toBeNull();
    const contacts = await listBuilt(prisma, actor, {
      filters: { query: address, roleIds: [roleId] },
      limit: 10,
    });
    expect(contacts.items).toHaveLength(1);
    expect(contacts.items[0]).toMatchObject({
      personKey: candidateKey,
      email: address,
      roles: [expect.objectContaining({ id: roleId, candidateKey })],
    });
    const { getRecruitingRoleCandidates } = await import("./recruiting-reads.js");
    const list = () =>
      getRecruitingRoleCandidates({ prisma } as never, actor, { threadId } as never, {
        threadId,
        query: address,
      });
    const only = await list();
    expect(only.items).toHaveLength(1);
    expect(only.items[0]).toMatchObject({
      key: `sourced:${candidateKey}`,
      email: address,
      sourced: { origin: "recruiter_outreach", rank: null, score: null },
      crm: null,
    });
    expect(
      await prisma.recruitingCandidateOccurrence.count({ where: { roleId, candidateKey } }),
    ).toBe(0);
    const alias = (key: string, forRole = roleId) =>
      prisma
        .$transaction((tx) => readRoleMailContactAliases(tx, actor, forRole, [key]))
        .then((map) => map.get(key));
    const original = `sourced:${candidateKey}`;
    const bookmark = (expectedRevision: number, shortlisted: boolean) =>
      setRecruitingCandidateShortlist(prisma, actor, {
        threadId,
        roleId,
        candidateKey,
        expectedRevision,
        shortlisted,
      });
    expect(await bookmark(0, true)).toMatchObject({ candidateKey, revision: 1, shortlisted: true });
    expect(await alias(original)).toEqual([original]);
    expect(await alias(original, analytics)).toBeUndefined();
    await expect(decideMember(roleId, candidateKey, address, "hold", 1)).resolves.toMatchObject({
      status: "recorded",
    });
    const gate = () =>
      candidateMailCardRefusal(prisma, { ...scope, roleId }, [address], new Date());
    expect(await gate()).toMatch(/on hold/i);
    const canonical = `linkedin:/in/named-${id}`;
    const addProfile = (key: string) => addSourcedProfile(roleId, key, address);
    await addProfile(canonical);
    await expect(bookmark(2, false)).rejects.toThrow();
    expect((await list()).items).toMatchObject([
      { key: `sourced:${canonical}`, shortlisted: true },
    ]);
    expect(await record(roleId)).toMatchObject({
      candidateKey: canonical,
      decision: { operation: "hold" },
    });
    await expect(
      decideMember(roleId, canonical, "Synthetic saved person", "resume", 2),
    ).resolves.toMatchObject({ status: "recorded" });
    expect(await gate()).toBeUndefined();
    expect(
      await setRecruitingCandidateShortlist(prisma, actor, {
        threadId,
        roleId,
        candidateKey: canonical,
        expectedRevision: 3,
        shortlisted: false,
      }),
    ).toMatchObject({ candidateKey: canonical, revision: 4, shortlisted: false });
    expect(await alias(original)).toEqual([original, `sourced:${canonical}`]);
    expect(await alias(`sourced:${canonical}`)).toEqual([original, `sourced:${canonical}`]);
    expect((await list()).items.map((row) => row.key)).toEqual([`sourced:${canonical}`]);
    expect(
      (
        await listBuilt(prisma, actor, {
          filters: { query: address, roleIds: [roleId] },
          limit: 10,
        })
      ).items.map((row) => row.personKey),
    ).toEqual([canonical]);
    await addProfile("linkedin:/in/other-named-" + id);
    expect(await record(roleId)).toMatchObject({ candidateKey: null, identityAmbiguous: true });
    expect(await alias(original)).toBeUndefined();
    expect(await alias(`sourced:${canonical}`)).toBeUndefined();
  });
  it("rechecks a role removal before clearing a queued lead, including replay after a missed response", async () => {
    const roleId = approvalRole, candidateKey = "profile:" + id, effectId = randomUUID(), messageId = randomUUID();
    const runId = randomUUID();
    const context = {
      ...scope, operationId: runId, traceId: runId, runId, botId: bot, signal: new AbortController().signal,
    };
    const receipt = { effectId, sourceMessageId: messageId, queued: [{ candidateKey, email: contact }] };
    const where = { roleId_candidateKey: { roleId, candidateKey } };
    await prisma.recruitingCandidate.create({
      data: {
        roleId, candidateKey, removedAt: new Date(),
        consideration: { operation: "pass", source: {
          actor: scope, messageId, threadId: roleId, createdAt: new Date().toISOString(), seq: 1, quote: "Remove them",
        } },
      },
    });
    const bindingId = randomUUID(), second = randomUUID(), campaignId = randomUUID();
    await createRoleCampaign(prisma, { ...scope, roleId, key: bindingId, mcpServerId: source, link: "own" }, {
      campaignId, leads: {
        [candidateKey]: { email: contact, leadId: id },
        other: { email: "other@example.test", leadId: "other-id" },
      },
    });
    await prisma.mcpServer.create({ data: {
      ...scope, id: second, name: "mail", slug: second, transport: "streamable_http", endpoint: "https://mcp.instantly.ai/mcp",
    } });
    await prisma.botMcpServer.create({ data: { ...scope, botId: bot, serverId: second, allowAllTools: true } });
    await createRoleCampaign(prisma, { ...scope, roleId, key: second, mcpServerId: second, link: "own" }, {
      campaignId: randomUUID(),
    });
    const calls: unknown[] = [];
    let acknowledged = false;
    const connector: Pick<ConnectorProvider, "execute"> = {
      async *execute(call, ctx) {
        await ctx.reauthorize!();
        calls.push([call.route?.resourceId, call.route?.toolName, call.args, ctx.removedFromRole]);
        if (call.route?.resourceId === source)
          await prisma.recruitingRoleCampaign.updateMany({ where: { roleId, key: bindingId }, data: { state: {} } });
        if (call.route?.resourceId === second && !acknowledged) yield { type: "error", message: "no receipt" };
        else yield { type: "result", data: { structuredContent: { result: { stopped: true, email: contact, roleId } } } };
      },
    };
    const reconcile = () => reconcileRemovedOutreach({ prisma, connector }, actor, context, roleId, [candidateKey], receipt);
    try {
      const deletes: string[] = [];
      await expect(stopContact(prisma, async (method, path, body) => {
        if (method === "DELETE") deletes.push(path);
        return { items: (body as { campaign?: string })?.campaign === campaignId
          ? [{ id, email: contact }, { id: "other-id", email: contact }] : [] };
      }, { ...context, reauthorize: async () => {}, removedFromRole: { effectId, candidateKeys: [candidateKey] } },
      source, { email: contact }, undefined, roleId)).rejects.toThrow("Another candidate owns this queued lead");
      expect(deletes).toEqual([]);
      // Looking up the old address alone hides the same lead after a provider-side edit.
      await expect(stopContact(prisma, async (method, path, body) => {
        if (method === "DELETE") deletes.push(path);
        const page = body as { campaign?: string; contacts?: string[]; starting_after?: string };
        if (page?.campaign !== campaignId || page.contacts) return { items: [] };
        return page.starting_after
          ? { items: [{ id, email: "changed@example.test", campaign: campaignId }] }
          : { items: [{ id: "other-id", email: "other@example.test" }], next_starting_after: "next" };
      }, { ...context, reauthorize: async () => {}, removedFromRole: { effectId, candidateKeys: [candidateKey] } },
      source, { email: contact }, undefined, roleId)).rejects.toThrow("The queued lead changed address");
      expect(deletes).toEqual([]);
      expect(await prisma.recruitingRoleCampaign.findUnique({ where: { key: bindingId } }))
        .toMatchObject({ state: { leads: { [candidateKey]: { leadId: id, email: contact } } } });
      expect(await reconcile()).toMatchObject({ unverified: [candidateKey] });
      // The first connection no longer has the email. The second still needs it on replay.
      expect(calls).toHaveLength(2);
      // A later contact edit is not authority to remove a new recipient on replay.
      await prisma.recruitingCandidate.update({ where, data: { contactEmail: "later@example.test" } });
      calls.length = 0;
      acknowledged = true;
      expect(await reconcile()).toMatchObject({ unverified: [], verified: [candidateKey] });
      expect(calls).toHaveLength(2);
      expect(calls).toContainEqual([second, "native_instantly_pause_campaign",
        { scope: "role", role_id: roleId, email: contact }, { effectId, candidateKeys: [candidateKey] }]);
      await prisma.recruitingCandidate.update({ where, data: { removedAt: null } });
      expect(await reconcile()).toMatchObject({ unverified: [candidateKey] });
      expect(calls).toHaveLength(2);
    } finally {
      await prisma.recruitingCandidate.delete({ where });
      await prisma.recruitingRoleCampaign.deleteMany({ where: { roleId, key: bindingId } });
      await prisma.mcpServer.delete({ where: { id: second } });
    }
  });

  it("finishes a removal's queue after a later hold, never after resume and a new removal", async () => {
    const roleId = approvalRole, candidateKey = "profile:held-" + id, effectId = randomUUID();
    const [removed, held, again] = [randomUUID(), randomUUID(), randomUUID()];
    const runId = randomUUID();
    const context = {
      ...scope, operationId: runId, traceId: runId, runId, botId: bot, signal: new AbortController().signal,
    };
    const email = "held-" + id + "@example.test";
    const receipt = { effectId, sourceMessageId: removed, queued: [{ candidateKey, email }] };
    const where = { roleId_candidateKey: { roleId, candidateKey } };
    const decision = (operation: "hold" | "pass", messageId: string, removalMessageIds: string[]) => ({
      operation, removalMessageIds, source: {
        actor: scope, messageId, threadId: roleId, createdAt: new Date().toISOString(), seq: 1, quote: operation,
      },
    });
    // The decision state setCandidateDecisionInTransaction writes for a hold after a removal.
    await prisma.recruitingCandidate.create({
      data: { roleId, candidateKey, removedAt: new Date(), revision: 2, consideration: decision("hold", held, [removed]) },
    });
    const bindingId = randomUUID();
    await createRoleCampaign(prisma, { ...scope, roleId, key: bindingId, mcpServerId: source, link: "own" }, {
      campaignId: randomUUID(), leads: { [candidateKey]: { email, leadId: "held-lead" } },
    });
    const calls: unknown[] = [];
    const connector: Pick<ConnectorProvider, "execute"> = {
      async *execute(call, ctx) {
        await ctx.reauthorize!();
        calls.push(call.args);
        yield { type: "result", data: { structuredContent: { result: { stopped: true, email, roleId } } } };
      },
    };
    const reconcile = () => reconcileRemovedOutreach({ prisma, connector }, actor, context, roleId, [candidateKey], receipt);
    try {
      expect(await reconcile()).toMatchObject({ status: "verified", verified: [candidateKey] });
      expect(calls).toEqual([{ scope: "role", role_id: roleId, email }]);
      // Resume ends the episode. A later removal carries only its own message.
      await prisma.recruitingCandidate.update({
        where, data: { revision: 4, consideration: decision("pass", again, [again]) },
      });
      calls.length = 0;
      expect(await reconcile()).toMatchObject({ status: "unverified", unverified: [candidateKey] });
      expect(calls).toEqual([]);
    } finally {
      await prisma.recruitingCandidate.delete({ where });
      await prisma.recruitingRoleCampaign.deleteMany({ where: { roleId, key: bindingId } });
    }
  });

  it("keeps a contacted role member and their dated send after removal, and reenables only their account email", async () => {
    const address = `optout-${id}@example.test`, key = "email:" + address, campaignId = randomUUID();
    const run = await prisma.run.create({
      data: { ...scope, threadId: platform, botId: bot, trigger: "user", status: "completed" },
    });
    await createRoleCampaign(prisma, { ...scope, roleId: platform, key: randomUUID(), mcpServerId: source, link: "own" }, {
      campaignId, leads: { [key]: { email: address, leadId: "provider-lead" } },
      drafts: { [address]: { subject: "Your invitation", body: "Hello" } },
    });
    const target = { kind: "bot" as const, botId: bot, threadId: platform };
    const retained = () => readCandidateRecords(prisma, actor, { roleId: platform, threadId: platform, emails: [address] })
      .then(result => result.get(address));
    const sentAt = new Date().toISOString();
    const second = randomUUID(), otherCampaign = randomUUID();
    const queued = new Map<string, string>([[campaignId, "provider-lead"], [otherCampaign, "second-lead"]]);
    const calls: string[] = [];
    const rest = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (method === "POST" && path === "/leads/list") {
        const lead = queued.get((body as { campaign: string }).campaign);
        return { items: lead ? [{ id: lead, email: address }] : [] };
      }
      for (const [campaign, lead] of queued)
        if (method === "DELETE" && path === `/leads/${lead}`) { queued.delete(campaign); return {}; }
      throw new Error("Unexpected provider operation");
    });
    const provider: Pick<ConnectorProvider, "execute"> = { async *execute(call, context) {
      expect(call.tool).toBe("native_instantly_pause_campaign");
      const server = call.route!.resourceId!;
      calls.push(server);
      const result = await stopContact(prisma, rest, context, server, { email: address, ...call.args });
      yield { type: "result", data: { structuredContent: { result } } };
    } };
    const change = (action: "read" | "stop" | "allow_again", candidateKey = key) => executeCandidateContact({
      prisma, connectors: provider, reauthorize: async () => target, stillAuthorized: async () => true,
    }, actor, target, { roleId: platform, candidateKey, action });
    await expect(change("read")).rejects.toThrow();
    await prisma.externalEffect.create({ data: { spaceId: id, runId: run.id, status: "completed",
      kind: "instantly__instantly__activate_campaign", idempotencyKey: randomUUID(), request: {recipients:[address]},
      result: { structuredContent: { source: "local_native_instantly_rest", result: {
        delivery: "sent", campaignId, recipients: [address], emailed: [address], emailedAt: { [address]: sentAt },
      } } } } });
    expect(await change("read")).toMatchObject({ addresses: [address], stoppedAddresses: [], stopped: false });
    await prisma.mcpServer.create({ data: {
      ...scope, id: second, name: "mail", slug: second, transport: "streamable_http", endpoint: "https://mcp.instantly.ai/mcp",
    } });
    try {
      await prisma.botMcpServer.create({ data: {
        ...scope, botId: bot, serverId: second, allowAllTools: false, allowedTools: ["get_email", "list_emails"],
      } });
      await createRoleCampaign(prisma, { ...scope, roleId: analytics, key: randomUUID(), mcpServerId: second, link: "own" }, {
        campaignId: otherCampaign, leads: { [key]: { email: address, leadId: "second-lead" } },
      });
      expect(await change("stop")).toMatchObject({ stoppedAddresses: [address], stopped: true });
      expect(queued.size).toBe(0);
      expect(calls.sort()).toEqual([source, second].sort());
      await prisma.mcpServer.update({ where: { id: second }, data: { enabled: false } });
      calls.length = 0;
      expect(await change("stop")).toMatchObject({ stoppedAddresses: [address], stopped: false });
      expect(calls).toEqual([source]);
    } finally {
      await prisma.mcpServer.delete({ where: { id: second } });
    }
    expect(await retained()).toMatchObject({ candidateKey: key });
    expect((await outreachStops(prisma, scope, analytics, [address])).get(address)).toBe("do_not_contact");
    expect(await candidateMailCardRefusal(prisma, { ...scope, roleId: analytics }, [address], new Date())).toMatch(/never be contacted again/);
    expect((await outreachStops(prisma, { ...scope, userId: "different-recruiter" }, null, [address])).size).toBe(0);
    const providerCalls = rest.mock.calls.length;
    expect(await change("allow_again")).toMatchObject({ stoppedAddresses: [], stopped: false });
    expect(rest.mock.calls).toHaveLength(providerCalls);
    expect(await retained()).toMatchObject({ candidateKey: key });
    const directory = await listBuilt(prisma, actor, { filters: { query:address, contacted:true, roleIds:[platform] } });
    expect(directory.items).toMatchObject([{personKey:key, email:address, lastContactedAt:sentAt}]);
    expect(await prisma.recruitingCandidate.count({where:{roleId:platform,candidateKey:key}})).toBe(0);
    await expect(change("stop", "email:unproven@example.test")).rejects.toThrow();
  });
  it("reads the dated campaign read receipt when first activation was queued and the inbox has not been indexed", async () => {
    const address = "queued-" + id + "@example.test",
      key = "email:" + address,
      campaignId = randomUUID();
    const run = await prisma.run.create({
      data: { ...scope, threadId: platform, botId: bot, trigger: "user", status: "completed" },
    });
    const binding = await createRoleCampaign(
      prisma,
      { ...scope, roleId: platform, key: randomUUID(), mcpServerId: source, link: "own" },
      { campaignId, leads: { [key]: { email: address, leadId: randomUUID() } } },
    );
    const record = () =>
      readCandidateRecords(prisma, actor, {
        roleId: platform,
        threadId: platform,
        emails: [address],
      }).then((records) => records.get(address));
    const save = (kind: string, result: Record<string, unknown>) =>
      prisma.externalEffect.create({
        data: {
          kind,
          spaceId: id,
          runId: run.id,
          status: "completed",
          idempotencyKey: randomUUID(),
          request: kind.endsWith("get_campaign")
            ? [
                "__rakazoCatalogTool",
                "direct",
                {
                  route: {
                    connectorId: "mcp",
                    resourceId: source,
                    resourceRevision: 1,
                    toolName: "native_instantly_get_campaign",
                  },
                  args: { campaign_id: campaignId },
                },
              ]
            : { recipients: [address] },
          result: {
            structuredContent: { source: "local_native_instantly_rest", result: result as never },
          },
        },
      });
    await save("instantly__instantly__activate_campaign", {
      campaignId,
      emailed: [],
      emailedAt: {},
    });
    const observed = { emailed: [address], emailedAt: { [address]: new Date().toISOString() } };
    await save("instantly__instantly__get_campaign", { id: randomUUID(), ...observed });
    expect((await record())?.candidateKey).toBeNull();
    await save("instantly__instantly__get_campaign", { id: campaignId, ...observed });
    expect((await record())?.candidateKey).toBe(key);
    // Removing this lead cannot undo the actual send or the original activation's addressed recipient.
    await prisma.recruitingRoleCampaign.update({ where: { id: binding.id }, data: { state: { leads: {} } } });
    expect((await record())?.candidateKey).toBe(key);
    const contacts = await listBuilt(prisma, actor, {
      filters: { query: address, contacted: true, roleIds: [platform] },
    });
    expect(contacts.items).toMatchObject([
      { personKey: key, email: address, lastContactedAt: observed.emailedAt[address] },
    ]);
  });
  it("links a verified role campaign email to a saved candidate without CRM and counts only exact participants", async () => {
    const key = "linkedin:/in/native-record-" + id,
      mail = "record-" + id + "@candidate.example.test";
    await prisma.recruitingCandidate.create({
      data: { roleId: platform, candidateKey: key, verdict: { fit: "good_example" } },
    });
    await createRoleCampaign(
      prisma,
      { ...scope, key: "record-" + id, roleId: platform, mcpServerId: source, link: "sequence" },
      { campaignId: "record-" + id, leads: { [key]: { email: mail, leadId: "native-lead" } } },
    );
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      observedAt: new Date(),
      emails: [
        email(mail, "First", "sent"),
        email(mail, "Reply", "received"),
        email("other-" + mail, "Different person", "received"),
      ],
    });
    const read = (roleId: string) =>
      readCandidateRecords(prisma, actor, { roleId, threadId: roleId, emails: [mail] }).then(
        (rows) => rows.get(mail),
      );
    expect(await read(platform)).toMatchObject({
      candidateKey: key,
      verdict: "good_example",
      crm: null,
      mail: { sent: 1, received: 1 },
    });
    expect(await read(analytics)).toMatchObject({
      candidateKey: null,
      verdict: null,
      crm: null,
      mail: { sent: 0, received: 0 },
    });
    const second = "linkedin:/in/ambiguous-record-" + id;
    await prisma.recruitingCandidate.create({
      data: { roleId: platform, candidateKey: second, verdict: { fit: "not_fit" } },
    });
    await createRoleCampaign(
      prisma,
      {
        ...scope,
        key: "other-record-" + id,
        roleId: platform,
        mcpServerId: source,
        link: "sequence",
      },
      {
        campaignId: "other-record-" + id,
        leads: { [second]: { email: mail, leadId: "second-native-lead" } },
      },
    );
    expect(await read(platform)).toMatchObject({
      candidateKey: null,
      verdict: null,
      identityAmbiguous: true,
      mail: { sent: 1, received: 1 },
    });
  });
  it("saves an announced sent email by reading only that email, never listing the campaign", async () => {
    const campaignId = randomUUID();
    const to = "sent-by-id-" + id + "@candidate.example.test";
    const key = "linkedin:/in/sent-by-id-" + id;
    await createRoleCampaign(
      prisma,
      { ...scope, key: roleCampaignKey(source, platform), roleId: platform, mcpServerId: source, link: "sequence" },
      { campaignId, leads: { [key]: { email: to, leadId: "sent-by-id-lead" } } },
    );
    const emailId = randomUUID();
    const date = new Date().toISOString();
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const connector: Pick<ConnectorProvider, "execute"> = {
      async *execute(call) {
        calls.push({ tool: call.tool, args: call.args as Record<string, unknown> });
        yield {
          type: "result",
          data: {
            structuredContent: {
              source: "local_native_instantly_rest",
              result: {
                id: emailId,
                thread_id: randomUUID(),
                timestamp_created: date,
                timestamp_email: date,
                message_id: "<sent-by-id@example.test>",
                subject: "Intro",
                body: { text: "Hello" },
                from_address_email: sender,
                to_address_email_list: to,
                eaccount: sender,
                campaign_id: campaignId,
                organization_id: id,
                ue_type: 1,
              },
            },
          },
        } as never;
      },
    };
    const jobs = { enqueue: async () => undefined } as never;
    // The deployment's own mail key connects the platform mailbox.
    vi.stubEnv("INSTANTLY_API_KEY", "local-only");
    try {
      await storeSentRecruitingEmail({ prisma, jobs, connector }, { threadId: platform, campaignId, emailId });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(calls).toEqual([{ tool: "native_instantly_get_email", args: { id: emailId } }]);
    expect(
      await prisma.recruitingInboxMessage.count({
        where: { roleId: platform, direction: "sent", email: { path: ["providerMessageId"], equals: emailId } },
      }),
    ).toBe(1);
  });
  it("saves an announced sent email from the notice's own copy without any mail read", async () => {
    const campaignId = randomUUID();
    const to = "sent-by-notice-" + id + "@candidate.example.test";
    const key = "linkedin:/in/sent-by-notice-" + id;
    // A second campaign of the same role (the role's first one is bound by the test above).
    await createRoleCampaign(
      prisma,
      { ...scope, key: `${roleCampaignKey(source, platform)}:campaign:${campaignId}`, roleId: platform, mcpServerId: source, link: "sequence" },
      { campaignId, leads: { [key]: { email: to, leadId: "sent-by-notice-lead" } } },
    );
    const emailId = randomUUID();
    const calls: string[] = [];
    const connector: Pick<ConnectorProvider, "execute"> = {
      // biome-ignore lint/correctness/useYield: a read here is the failure this test guards.
      async *execute(call) {
        calls.push(call.tool);
        throw new Error("Could not reach the mail service");
      },
    };
    const jobs = { enqueue: async () => undefined } as never;
    // The recruiter approved this send; the mail service sends it later.
    const run = await prisma.run.create({ data: { ...scope, threadId: platform, botId: bot, trigger: "user", status: "completed" } });
    const approval = await prisma.externalEffect.create({ data: { spaceId: id, runId: run.id, idempotencyKey: randomUUID(),
      kind: "instantly__instantly__activate_campaign", status: "completed", request: { recipients: [to] },
      result: { structuredContent: { result: { campaignId, recipients: [to], activated: true } } } } });
    notify.mockClear();
    vi.stubEnv("INSTANTLY_API_KEY", "local-only");
    try {
      for (const _ of [1, 2]) await storeSentRecruitingEmail(
        { prisma, jobs, connector, events: { wakeSessions: notify } },
        {
          threadId: platform,
          campaignId,
          emailId,
          email: {
            workspace: id,
            eaccount: sender,
            to,
            subject: "Intro",
            html: "<p>Hello from the notice</p>",
            sentAt: new Date().toISOString(),
          },
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(calls).toEqual([]);
    const saved = await prisma.recruitingInboxMessage.findMany({
      where: { roleId: platform, direction: "sent", email: { path: ["providerMessageId"], equals: emailId } },
      select: { email: true },
    });
    expect(saved).toHaveLength(1);
    expect(saved[0]!.email).toMatchObject({ subject: "Intro", body: "Hello from the notice", recipients: [to] });
    // The first email of the approved send to leave tells the role's conversation, once.
    const told = await prisma.sessionInput.findMany({ where: { session: { threadId: platform }, payload: { path: ["wakeKey"], equals: "sent-mail:" + approval.id } }, select: { payload: true } });
    expect(told).toHaveLength(1);
    expect((told[0]!.payload as { text: string }).text).toContain(to);
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it("tells the role's conversation once when every recipient of an approved send has been sent", async () => {
    const campaignId = randomUUID();
    const people = ["a", "b"].map((p) => ({ to: `all-${p}-${id}@candidate.example.test`, key: `linkedin:/in/all-${p}-${id}` }));
    await createRoleCampaign(
      prisma,
      { ...scope, key: `${roleCampaignKey(source, platform)}:campaign:${campaignId}`, roleId: platform, mcpServerId: source, link: "sequence" },
      { campaignId, leads: Object.fromEntries(people.map((p, i) => [p.key, { email: p.to, leadId: `all-lead-${i}` }])) },
    );
    const run = await prisma.run.create({ data: { ...scope, threadId: platform, botId: bot, trigger: "user", status: "completed" } });
    const recipients = people.map((p) => p.to);
    const approval = await prisma.externalEffect.create({ data: { spaceId: id, runId: run.id, idempotencyKey: randomUUID(),
      kind: "instantly__instantly__activate_campaign", status: "completed", request: { recipients },
      result: { structuredContent: { result: { campaignId, recipients, activated: true } } } } });
    const connector: Pick<ConnectorProvider, "execute"> = {
      // biome-ignore lint/correctness/useYield: the notice carries each email.
      async *execute() { throw new Error("no read expected"); },
    };
    const jobs = { enqueue: async () => undefined } as never;
    const allKey = { session: { threadId: platform }, payload: { path: ["wakeKey"], equals: `sent-mail:${approval.id}:all` } };
    vi.stubEnv("INSTANTLY_API_KEY", "local-only");
    try {
      for (const [i, person] of [people[0]!, people[1]!, people[1]!].entries()) {
        await storeSentRecruitingEmail({ prisma, jobs, connector, events: { wakeSessions: notify } }, {
          threadId: platform, campaignId, emailId: `all-${id}-${Math.min(i, 1)}`,
          email: { workspace: id, eaccount: sender, to: person.to, subject: "Intro", html: "<p>Hi</p>", sentAt: new Date().toISOString() },
        });
        // One of the two has left: nothing yet says every email went.
        if (i === 0) expect(await prisma.sessionInput.count({ where: allKey })).toBe(0);
      }
    } finally {
      vi.unstubAllEnvs();
    }
    const told = await prisma.sessionInput.findMany({ where: allKey, select: { payload: true } });
    expect(told).toHaveLength(1);
    expect((told[0]!.payload as { text: string }).text).toContain("2 of 2");
  });
  it("recognizes only unique identities in the role's attached CRM and keeps different people sharing an address separate", async () => {
    const address = "crm-" + id + "@candidate.example.test",
      profile = "crm-" + id;
    const target = {
      mcpServerId: source,
      serverRevision: 1,
      organizationId: randomUUID(),
      crmRoleId: randomUUID(),
      crmClientId: randomUUID(),
      clientLabel: "client",
      roleLabel: "role",
    };
    const crmRole = await prisma.recruitingCrmRole.create({
      data: {
        ...scope,
        mcpServerId: source,
        organizationId: target.organizationId,
        crmRoleId: target.crmRoleId,
        clientId: target.crmClientId,
        clientLabel: "client",
        roleLabel: "role",
        syncedAt: new Date(),
      },
    });
    const attachment = {
      roleId: analytics,
      ...scope,
      mcpServerId: source,
      serverRevision: 1,
      organizationId: target.organizationId,
      crmRoleId: target.crmRoleId,
      sourceMaterial: "test",
      target,
      observedAt: new Date(),
    };
    const makeCrm = async (email = address) => {
      const person = await prisma.recruitingCrmContact.create({
        data: {
          ...scope,
          organizationId: target.organizationId,
          mcpServerId: source,
          crmCandidateId: randomUUID(),
          name: "Contact",
          email,
          contactStatus: "active",
          outreachStatus: "",
          clientLabel: "client",
          roleLabel: "role",
          syncedAt: new Date(),
        },
      });
      await prisma.recruitingCrmRoleContact.create({
        data: { roleId: crmRole.id, contactId: person.id, syncedAt: new Date() },
      });
      return person;
    };
    const read = (roleId = analytics) =>
      readCandidateRecords(prisma, actor, { roleId, threadId: roleId, emails: [address] }).then(
        (rows) => rows.get(address),
      );
    const first = await makeCrm();
    await prisma.recruitingCrmWorkspaceAttachment.create({ data: attachment });
    try {
      expect(await read()).toMatchObject({
        candidateKey: null,
        crm: { candidateId: first.crmCandidateId },
      });
      expect(await read(platform)).toMatchObject({ candidateKey: null, crm: null });
      const decisionAddress = `decision-${randomUUID()}@candidate.example.test`;
      const crmKey = randomUUID();
      const name = "Decision contact";
      const decisionProfile = `/in/decision-${id}`;
      const calls: string[] = [];
      const connector: Pick<ConnectorProvider, "execute"> = {
        async *execute(call) {
          expect(call.tool).toBe("list_crm_candidates");
          expect(call.args.p_org).toBe(target.organizationId);
          const presence = call.args.p_view === "presence";
          expect(call.args.p_role).toBe(presence ? target.crmRoleId : target.roleLabel);
          calls.push(presence ? "presence" : "roster");
          const data = presence
            ? { version: 2, candidate_ids: [crmKey], role_candidate_ids: [crmKey] }
            : {
                total: 1,
                rows: [
                  {
                    candidate_id: crmKey,
                    full_name: name,
                    email: decisionAddress,
                    phone: null,
                    linkedin_url: "https://www.linkedin.com" + decisionProfile,
                    location: null,
                    headline: null,
                    stage: "Contacted",
                    contact_status: "found",
                    outreach_status: "replied",
                    role_spec_id: target.crmRoleId,
                    client_label: target.clientLabel,
                    role_label: target.roleLabel,
                  },
                ],
              };
          yield { type: "result", data: { structuredContent: { data } } };
        },
      };
      expect(await prisma.recruitingCrmContact.count({ where: { crmCandidateId: crmKey } })).toBe(
        0,
      );
      await expect(decideMember(platform, crmKey, name, "hold", 0)).rejects.toThrow();
      await expect(
        decideMember(analytics, crmKey, name, "hold", 0, connector),
      ).resolves.toMatchObject({ status: "recorded" });
      expect(calls).toEqual(["roster", "presence"]);
      const person = await prisma.recruitingCrmContact.findFirstOrThrow({
        where: { ...scope, crmCandidateId: crmKey },
      });
      const savedKey = `crm-contact:${person.id}`;
      const decide = (key: string, op: "hold" | "pass" | "resume", revision: number) =>
        decideMember(analytics, key, person.name, op, revision);
      const gate = () =>
        candidateMailCardRefusal(
          prisma,
          { ...scope, roleId: analytics },
          [decisionAddress],
          new Date(),
        );
      expect(await gate()).toMatch(/on hold/i);
      await expect(decide(`crm:${crmKey}`, "resume", 0)).rejects.toThrow();
      const old = `old-${id}@example.test`, key = randomUUID();
      const approvedAt = new Date();
      const oldCard = () => candidateMailCardRefusal(prisma, { ...scope, roleId: analytics }, [old], approvedAt);
      await createRoleCampaign(prisma, { ...scope, roleId: analytics, key, mcpServerId: source, link: "own" },
        { campaignId: randomUUID(), leads: { [savedKey]: { email: old, leadId: randomUUID() } } });
      try {
        expect(await oldCard()).toMatch(/on hold/i);
        const attempted: unknown[] = [];
        const unavailable: Pick<ConnectorProvider, "execute"> = {
          async *execute(call) {
            attempted.push(call.args.email);
            yield { type: "error", message: "Removal failed" };
          },
        };
        await expect(decideMember(analytics, `crm:${person.id}`, person.name, "pass", 1, unavailable, true))
          .resolves.toMatchObject({ status: "recorded", outreach: { status: "unverified" } });
        expect(attempted).toEqual(expect.arrayContaining([old, decisionAddress]));
        expect(await gate()).toMatch(/passed/i);
        const book = await roleAddressBook(prisma, actor, analytics, [savedKey]);
        expect(book({ candidateKey: savedKey, occurrences: [] })).toEqual([decisionAddress]);
        expect(await oldCard()).toMatch(/passed/i);
      } finally {
        await prisma.recruitingRoleCampaign.deleteMany({ where: { roleId: analytics, key } });
      }
      expect(await oldCard()).toMatch(/passed/i);
      await expect(decide(savedKey, "pass", 2)).resolves.toMatchObject({ status: "recorded" });
      expect(await oldCard()).toMatch(/passed/i);
      await expect(decide(savedKey, "hold", 3)).resolves.toMatchObject({ status: "recorded" });
      expect(await gate()).toMatch(/on hold/i);
      expect(await oldCard()).toMatch(/on hold/i);
      await addSourcedProfile(analytics, "linkedin:" + decisionProfile, decisionAddress);
      await expect(decide("linkedin:" + decisionProfile, "resume", 4)).resolves.toMatchObject({
        status: "recorded",
      });
      expect(await gate()).toBeUndefined();
      expect(await oldCard()).toBeUndefined();
      const marked = await setRecruitingCandidateShortlist(prisma, actor, {
        threadId: analytics,
        roleId: analytics,
        candidateKey: crmKey,
        expectedRevision: 5,
        shortlisted: true,
      });
      expect(marked).toMatchObject({ candidateKey: savedKey, revision: 6, shortlisted: true });
      expect(await prisma.recruitingCrmContact.findUnique({ where: { id: person.id } })).toEqual(
        person,
      );
      const named = "email:" + address;
      const campaignId = randomUUID();
      await createRoleCampaign(
        prisma,
        { ...scope, key: randomUUID(), roleId: analytics, mcpServerId: source, link: "own" },
        { campaignId, leads: { [named]: { email: address, leadId: randomUUID() } } },
      );
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId: analytics,
        emails: [{ ...email(address, "First invitation", "sent"), campaignId }],
        observedAt: new Date(),
      });
      const aliases = () =>
        prisma
          .$transaction((tx) =>
            readRoleMailContactAliases(tx, actor, analytics, [`sourced:${named}`]),
          )
          .then((rows) => rows.get(`sourced:${named}`));
      expect(await aliases()).toEqual([`sourced:${named}`, `crm:${first.crmCandidateId}`]);
      expect(await read()).toMatchObject({
        candidateKey: named,
        crm: { candidateId: first.crmCandidateId },
      });
      const directory = () =>
        listBuilt(prisma, actor, {
          filters: { query: address, roleIds: [analytics] },
          limit: 10,
        });
      expect((await directory()).items.map((row) => row.personKey)).toEqual([named]);
      const candidateKey = "linkedin:/in/" + profile;
      await prisma.recruitingCandidate.create({ data: { roleId: analytics, candidateKey } });
      await createRoleCampaign(
        prisma,
        { ...scope, key: "crm-" + id, roleId: analytics, mcpServerId: source, link: "sequence" },
        {
          campaignId: "crm-" + id,
          leads: { [candidateKey]: { email: address, leadId: "confirmed" } },
        },
      );
      expect(await read()).toMatchObject({
        candidateKey: null,
        crm: null,
        identityAmbiguous: true,
      });
      expect(await aliases()).toBeUndefined();
      await prisma.recruitingCrmContact.update({
        where: { id: first.id },
        data: { linkedinUrl: "https://www.linkedin.com/in/" + profile },
      });
      expect(await read()).toMatchObject({
        candidateKey,
        crm: { candidateId: first.crmCandidateId },
      });
      expect(await aliases()).toEqual([
        `sourced:${named}`,
        `sourced:${candidateKey}`,
        `crm:${first.crmCandidateId}`,
      ]);
      expect((await directory()).items.map((row) => row.personKey)).toEqual([candidateKey]);
      await makeCrm();
      expect(await aliases()).toBeUndefined();
      expect(await read()).toMatchObject({
        candidateKey: null,
        crm: null,
        identityAmbiguous: true,
      });
    } finally {
      await prisma.recruitingCrmWorkspaceAttachment.delete({ where: { roleId: analytics } });
    }
  });
  it("gives an account-chat approval question the latest independent original and excludes other roles", async () => {
    const address = "recent-approval@example.test";
    const own = email(address, "Confirmed the new time", "received");
    const other = email(address, "Other role private update", "received");
    await projectRecruitingInboxMessages(prisma, actor, { conversationId: main, emails: [own], observedAt: new Date() });
    await projectRecruitingInboxMessages(prisma, actor, { roleId: platform, emails: [other], observedAt: new Date() });
    const key = { ...scope, botId: bot, threadId: main };
    const view = await readRoleMailEvidence(prisma, key);
    expect(view?.messages.map(row => row.providerMessageId)).toContain(own.providerMessageId);
    expect(view?.messages.map(row => row.providerMessageId)).not.toContain(other.providerMessageId);
    expect(await readRoleMailEvidence(prisma, { ...key, botId: randomUUID() })).toBeNull();
  });
  it("binds a personal interview to the guest’s actual correspondence and keeps role mail in its role", async () => {
    const guest = "travel-guest@interview.example.test";
    const inbound = email(guest, "Available for the callback", "received");
    const check = (threadId: string, userId = actor.userId) =>
      requireStandaloneCorrespondence(prisma, { ...actor, userId }, threadId, [guest]);
    await expect(check(main)).rejects.toThrow();
    await projectRecruitingInboxMessages(prisma, actor, {
      conversationId: main, emails: [inbound], observedAt: new Date(),
    });
    await expect(check(main)).resolves.toBeUndefined();
    await expect(check(platform)).rejects.toThrow();
    await expect(check(main, randomUUID())).rejects.toThrow();
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform, emails: [inbound], observedAt: new Date(),
    });
    await expect(check(main)).rejects.toThrow();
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
    const sent = await prisma.recruitingInboxMessage.findFirstOrThrow({ where: { roleId: platform, searchText: { contains: contact } } });
    await ingest({ ...email(contact, "A new subject", "received"), originalProviderMessageId: (sent.email as { providerMessageId: string }).providerMessageId });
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
    // The owning agent can finish this original while its run continues with other work.
    const reviewed = await prisma.recruitingInboxMessage.findFirstOrThrow({
      where: { ...scope, roleId: platform, direction: "received", email: { path: ["sender"], equals: contact } },
    });
    const original = reviewed.email as { providerMessageId: string };
    const reviewer = await prisma.run.create({
      data: { ...scope, threadId: platform, botId: bot, trigger: "user", status: "running" },
    });
    await prisma.externalEffect.create({ data: {
      spaceId: scope.spaceId, runId: reviewer.id, kind: "recruiting_mail_disposition",
      idempotencyKey: JSON.stringify(["recruiting_mail_disposition", reviewed.id]),
      status: "completed", request: {}, result: { sourceId: reviewed.sourceId,
        providerMessageId: original.providerMessageId, outcome: "no_new_material", materialReceiptIds: [] },
    } });
    expect(await candidateMailCardRefusal(prisma, other, [contact], before)).toBeUndefined();
    expect(await consider(contact, before)).toMatch(/recipient sent another message/);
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
  it("a scheduled Kruit Gmail check-in indexes a new reply before its first agent read and wakes the conversation once", async () => {
    const gmail = randomUUID();
    await prisma.mcpServer.create({
      data: {
        ...scope,
        id: gmail,
        name: "Gmail",
        slug: "gmail-" + gmail,
        transport: "streamable_http",
        endpoint: GMAIL_MCP_ENDPOINT,
      },
    });
    await prisma.botMcpServer.create({
      data: { ...scope, botId: bot, serverId: gmail, allowAllTools: true },
    });
    const now = Date.now();
    const outbound = {
      ...email(contact, "Recruiter introduction", "sent"),
      sourceId: gmail,
      sourceName: "Gmail",
    };
    await projectRecruitingInboxMessages(prisma, actor, {
      conversationId: main,
      emails: [outbound],
      observedAt: new Date(now),
    });
    const knownThread = outbound.providerThreadId!;
    const unrelatedThread = randomUUID();
    const received = randomUUID();
    const privateId = randomUUID();
    const original = (
      id: string,
      threadId: string,
      from: string,
      to: string,
      plaintextBody: string,
    ) => ({
      id,
      threadId,
      sender: from,
      toRecipients: [to],
      subject: "Re: Interview",
      plaintextBody,
      date: new Date(now).toISOString(),
      labelIds: [from === sender ? "SENT" : "INBOX"],
    });
    const threads = new Map([
      [
        knownThread,
        [
          original(outbound.providerMessageId, knownThread, sender, contact, outbound.body),
          original(received, knownThread, contact, sender, "Yes, I am interested."),
          original(
            randomUUID(),
            knownThread,
            contact,
            "unrelated-mailbox@example.test",
            "Private same-thread original",
          ),
        ],
      ],
      [
        unrelatedThread,
        [original(privateId, unrelatedThread, "stranger@example.test", sender, "Private mail")],
      ],
    ]);
    const api = {
      failNext: false,
      initializations: 0,
      tools: ["get_thread", "search_threads"].map((name) => ({
        name,
        inputSchema: { type: "object" },
      })),
      callResult: { content: [] as never[], structuredContent: {} as Record<string, unknown> },
    };
    const transport = mcpFetch(api, GMAIL_MCP_ENDPOINT);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        const rpc = await request.clone().json();
        if (rpc.method === "tools/call") {
          const cmd = rpc.params;
          const threadId = cmd.arguments.threadId;
          const result =
            cmd.name === "search_threads"
              ? { threads: [{ id: knownThread }, { id: unrelatedThread }] }
              : { id: threadId, messages: threads.get(threadId) };
          api.callResult = { content: [], structuredContent: result };
        }
      }
      return transport(request);
    });
    const provider = new McpConnector(prisma, {} as never, { network: TEST_NETWORK });
    const connector: Pick<ConnectorProvider, "execute"> = {
      async *execute(call, context) {
        if (
          call.route?.resourceId === gmail &&
          ["search_threads", "get_thread"].includes(call.tool)
        ) {
          yield* provider.execute(call, context);
        } else if (call.route?.resourceId === gmail) {
          yield { type: "result", data: { threadId: knownThread, messages: [] } };
        } else {
          yield { type: "result", data: { structuredContent: { page: { items: [] } } } };
        }
      },
    };
    try {
      const run = (time: number) =>
        startRecruitingCheckin(
          {
            prisma,
            events: { wakeSessions: notify },
            jobs: { enqueue: vi.fn() } as never,
            connector,
          },
          { threadId: main },
          time,
        );
      await run(now + 1_000);
      await run(now + 2_000);
      const arrivals = await prisma.recruitingInboxMessage.findMany({
        where: { ...scope, sourceId: gmail, direction: "received" },
        select: { threadId: true, roleId: true, email: true },
      });
      expect(arrivals).toEqual([
        {
          threadId: main,
          roleId: null,
          email: expect.objectContaining({
            providerMessageId: received,
            body: "Yes, I am interested.",
          }),
        },
      ]);
      const wakes = await prisma.sessionInput.findMany({
        where: {
          session: { ...scope, threadId: main },
          payload: { path: ["checkinReplyIds"], array_contains: [received] },
        },
      });
      expect(wakes).toHaveLength(1);
      expect(JSON.stringify(wakes[0]!.payload)).not.toMatch(
        /Private mail|Private same-thread original/,
      );
    } finally {
      await provider.close();
      vi.unstubAllGlobals();
      await prisma.sessionInput.deleteMany({
        where: { session: { ...scope, threadId: main }, payload: { path: ["checkinReplyIds"], array_contains: [received] } },
      });
      await prisma.recruitingInboxMessage.deleteMany({ where: { ...scope, sourceId: gmail } });
      await prisma.mcpServer.delete({ where: { id: gmail } });
    }
  });

  it("authorizes an original sent in Kruit and its reply, preserving the message boundary in a mixed-role Gmail thread", async () => {
    const recipient = randomUUID() + "@example.test";
    const initial = email(recipient, "One original", "sent");
    const reply = {
      ...email(recipient, "Reply", "received"),
      providerThreadId: initial.providerThreadId,
    };
    const options = {
      ...scope,
      sourceId: source,
      roleId: null,
      conversationId: main,
      mailbox: sender,
    };
    await projectRecruitingInboxMessages(prisma, actor, {
      conversationId: main,
      emails: [initial, reply],
      observedAt: new Date(),
    });
    // Older full-content reads omitted the mailbox but retained its verified thread key.
    await prisma.$executeRaw`UPDATE recruiting_inbox_messages SET email=email-'eaccount'
      WHERE space_id=${scope.spaceId} AND user_id=${scope.userId} AND source_id=${source}
      AND email->>'providerThreadId'=${initial.providerThreadId}`;
    const ids = [initial.providerMessageId, reply.providerMessageId];
    expect(await readableGmailIds(prisma, options, "providerMessageId", ids)).toEqual(new Set(ids));
    expect(
      await readableGmailIds(prisma, options, "providerThreadId", [initial.providerThreadId!]),
    ).toEqual(new Set([initial.providerThreadId]));
    for (const changed of [
      { userId: randomUUID() },
      { sourceId: randomUUID() },
      { conversationId: platform },
      { mailbox: "other@example.test" },
    ])
      expect(
        await readableGmailIds(prisma, { ...options, ...changed }, "providerMessageId", ids),
      ).toEqual(new Set());
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [reply],
      observedAt: new Date(),
    });
    expect(await readableGmailIds(prisma, options, "providerMessageId", ids)).toEqual(
      new Set([initial.providerMessageId]),
    );
    expect(
      await readableGmailIds(prisma, options, "providerThreadId", [initial.providerThreadId!]),
    ).toEqual(new Set());
  });

  it("keeps each original's role visibility when a sibling thread matches a refreshed sent preview", async () => {
    const recipient = randomUUID() + "@example.test";
    const now = Date.now();
    const observe = (roleId: string, emails: ReturnType<typeof email>[], offset: number) =>
      projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        emails,
        observedAt: new Date(now + offset),
      });
    const earlier = email("initial@example.test", "Platform outreach", "sent");
    await observe(platform, [earlier], 0);
    // A later preview fills the recipients. The projection retains the full original's search text.
    await observe(platform, [{ ...earlier, recipients: [recipient], snippet: true }], 1);
    await observe(analytics, [email(recipient, "Analytics outreach", "sent")], 2);
    const forwarded = {
      ...email(recipient, "Fwd: Platform follow-up", "received"),
      providerThreadId: earlier.providerThreadId,
    };
    const separate = email(recipient, "A separate application", "received");
    await observe(platform, [forwarded], 3);
    await observe(analytics, [forwarded, separate], 4);
    const letters = [forwarded, separate];
    for (const roleId of [platform, analytics]) {
      const alone = await Promise.all(
        letters.map((m) => roleMayReadCandidateMail(prisma, actor, roleId, m)),
      );
      // The separate letter belongs to the role that corresponded with the sender last.
      expect(alone).toEqual(roleId === platform ? [true, false] : [false, true]);
      for (const order of [letters, [...letters].reverse()]) {
        const batch = await readableCandidateMail(prisma, actor, roleId, order);
        expect(letters.map((m) => batch.has(m))).toEqual(alone);
      }
    }
  });
  it("queues isolated work from a campaign-free provider notice and resumes the saved page after a worker abort", async () => {
    const queued: string[] = [];
    const jobs = {
      enqueue: async (j: { payload: unknown }) => {
        queued.push((j.payload as { threadId: string }).threadId);
      },
    };
    await prisma.recruitingSendingMailbox.update({ where: { email: sender }, data: { mcpServerId: null } });
    try {
      expect(await offerAccountMailboxCheckins(prisma, jobs, [scope])).toBe(0);
    } finally {
      await prisma.recruitingSendingMailbox.update({ where: { email: sender }, data: { mcpServerId: source } });
    }
    expect(await offerAccountMailboxCheckins(prisma, jobs, [scope])).toBe(1);
    expect(
      await receiveInstantlyPush(
        { prisma, jobs },
        { event_type: "reply_received", email_account: sender },
      ),
    ).toBe(1);
    expect(queued).toEqual([main, main]);
    const date = new Date();
    // This independently writing person has history in both jobs; one role takes the letter.
    const returning = "both-roles-page-resume@example.test";
    for (const roleId of [platform, analytics])
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId, emails: [email(returning, "Earlier outreach", "sent")], observedAt: date,
      });
    const inbound = email(returning, "Outside a campaign", "received");
    const row = {
      id: inbound.providerMessageId,
      thread_id: inbound.providerThreadId,
      timestamp_created: date.toISOString(),
      timestamp_email: date.toISOString(),
      subject: inbound.subject,
      body: { text: inbound.body },
      from_address_email: returning,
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
        session: { threadId: { in: [platform, analytics] } },
        payload: { path: ["checkinReplyIds"], array_contains: [inbound.providerMessageId] },
      },
    });
    expect(arrivals).toHaveLength(1);
  });
  it("delivers an already stored original once to its role when the provider sweep missed it", async () => {
    const sent = email("returning@example.test", "Interview details", "sent");
    const incoming = { ...email("returning@example.test", "Re: Interview details", "received"),
      providerThreadId: sent.providerThreadId };
    const auto = { ...incoming, providerMessageId: randomUUID(), automaticReply: true as const };
    auto.id = source + ":" + auto.providerMessageId;
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform, emails: [sent, incoming, auto], observedAt: new Date(),
    });
    // Older managed groups still have the original onboarding identity for their Main bot.
    await prisma.bot.update({ where: { id: bot }, data: { name: "Main", spawnKey: "onboarding" } });
    try {
      for (let i = 0; i < 2; i++) {
        await reconcileSavedCandidateReplies(deps, actor, main, new Date(Date.now() - 60_000));
      }
      const wakes = (messageId: string) => prisma.sessionInput.findMany({ where: {
        session: { thread: { activeRecruitingRoleId: platform } },
        payload: { path: ["checkinReplyIds"], array_contains: [messageId] },
      } });
      expect(await wakes(incoming.providerMessageId!)).toHaveLength(1);
      expect(await wakes(auto.providerMessageId)).toHaveLength(0);
    } finally {
      await prisma.bot.update({ where: { id: bot }, data: { name: "Kruit", spawnKey: "recruiting:" + id + ":main" } });
    }
  });
  it("advances an independent mailbox when a different mailbox fails in the same sweep", async () => {
    const other = `healthy-${id}@sender.example.test`;
    await prisma.recruitingSendingMailbox.create({ data: {
      ...scope, id: randomUUID(), mcpServerId: source, email: other,
      domain: "sender.example.test", displayName: "Second", createdAt: new Date(),
    } });
    const now = Date.now();
    const connector = {
      async *execute(call: { args: Record<string, unknown> }) {
        if (call.args.eaccount === sender) throw Error("One mailbox unavailable");
        yield { type: "result", data: { structuredContent: { page: { items: [] } } } };
      },
    } as never;
    try {
      await expect(scanCandidateMailboxes({ ...deps, connector }, actor, main, [bot], now))
        .rejects.toThrow("One mailbox unavailable");
      const cursor = await prisma.recruitingInboxIndexProgress.findFirstOrThrow({
        where: scope, select: { mailboxCursors: true },
      });
      expect(cursor.mailboxCursors).toMatchObject({ [JSON.stringify([source, other])]: {
        through: new Date(now).toISOString(),
      } });
    } finally {
      await prisma.recruitingSendingMailbox.delete({ where: { email: other } });
    }
  });
  it("queues the least caught-up mailbox's read first, so a sweep cut short rotates instead of starving one", async () => {
    const other = `behind-${id}@sender.example.test`;
    await prisma.recruitingSendingMailbox.create({ data: {
      ...scope, id: randomUUID(), mcpServerId: source, email: other,
      domain: "sender.example.test", displayName: "Behind", createdAt: new Date(),
    } });
    const [saved] = await prisma.$queryRaw<{ cursors: unknown }[]>`SELECT mailbox_cursors AS cursors
      FROM recruiting_inbox_index_progress WHERE user_id=${scope.userId} AND space_id=${scope.spaceId}`;
    const now = Date.now();
    const firstRead = async (behind: string, ahead: string) => {
      const cursors = JSON.stringify({
        [JSON.stringify([source, ahead])]: { through: new Date(now - 60_000).toISOString() },
        [JSON.stringify([source, behind])]: { through: new Date(now - 3_600_000).toISOString() },
      });
      await prisma.$executeRaw`INSERT INTO recruiting_inbox_index_progress(user_id,space_id,mailbox_cursors)
        VALUES(${scope.userId},${scope.spaceId},${cursors}::jsonb)
        ON CONFLICT(user_id,space_id) DO UPDATE SET mailbox_cursors=EXCLUDED.mailbox_cursors`;
      const order: unknown[] = [];
      let reading = 0;
      const connector = {
        async *execute(call: { tool: string; args: Record<string, unknown> }) {
          if (call.tool === "native_instantly_list_mailbox_emails") {
            // One read at a time, so the order is the order the provider allowance serves.
            order.push(reading++ ? "concurrent" : call.args.eaccount);
            await new Promise((resolve) => setTimeout(resolve, 20));
            reading--;
          }
          yield { type: "result", data: { structuredContent: { page: { items: [] } } } };
        },
      } as never;
      await scanCandidateMailboxes({ ...deps, connector }, actor, main, [bot], now);
      return order.slice(0, 2);
    };
    try {
      expect(await firstRead(other, sender)).toEqual([other, sender]);
      expect(await firstRead(sender, other)).toEqual([sender, other]);
    } finally {
      await prisma.recruitingSendingMailbox.delete({ where: { email: other } });
      await prisma.$executeRaw`UPDATE recruiting_inbox_index_progress
        SET mailbox_cursors=${saved ? JSON.stringify(saved.cursors) : null}::jsonb
        WHERE user_id=${scope.userId} AND space_id=${scope.spaceId}`;
    }
  });

  it("recovers the Gmail role input and unfinished first page after the worker stops before enqueue", async () => {
    const gmail = randomUUID();
    const to = "recruiter@example.test";
    const candidate = "casey@example.test";
    const now = new Date();
    const credential = await prisma.secret.create({ data: { ...scope, kind: "oauth", ciphertext: "fixture" } });
    await prisma.mcpServer.create({
      data: {
        ...scope,
        id: gmail,
        secretId: credential.id,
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
      providerThreadId: "new-thread",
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
    const nextMail = {
      ...incoming,
      id: "later-" + id,
      plaintextBody: "More on this role.",
    };
    const connector = {
      async *execute(call: { tool: string; args: Record<string, unknown> }) {
        if (call.tool === "native_instantly_list_mailbox_emails") {
          yield { type: "result", data: { structuredContent: { page: { items: [] } } } };
          return;
        }
        if (call.tool === "search_threads") {
          const after = Number(/after:(\d+)/.exec(String(call.args.query))?.[1]);
          const threads = after * 1000 <= now.getTime() ? [{ id: "new-thread" }] : [];
          yield {
            type: "result",
            data: { structuredContent: { threads } },
          };
          return;
        }
        if (call.tool === "get_thread") {
          yield {
            type: "result",
            data: {
              structuredContent: {
                id: "new-thread",
                messages: [incoming, nextMail],
              },
            },
          };
          return;
        }
        throw Error("Unexpected read");
      },
    } as never;
    const interrupted = {
      wakeSessions: vi.fn(async () => {
        throw Error("stopped before enqueue");
      }),
    };
    await expect(
      scanCandidateMailboxes(
        { prisma, connector, events: interrupted },
        actor,
        main,
        [bot],
        now.getTime(),
      ),
    ).rejects.toThrow("stopped before enqueue");
    const restarted = createDb(url!);
    try {
      const first = await restarted.prisma.sessionInput.findFirstOrThrow({
        where: {
          session: scope,
          payload: {
            path: ["checkinReplyIds"],
            array_contains: [incoming.id],
          },
        },
      });
      expect(first.deliveredAt).toBeNull();
      const jobs = {
        enqueue: vi.fn(async () => {}),
        cancel: vi.fn(),
        close: vi.fn(),
      };
      await createJobReconciler({
        prisma: restarted.prisma,
        jobs,
      }).reconcileOnce();
      expect(jobs.enqueue).toHaveBeenCalledWith(sessionDriveJob(first.sessionId));
      const lease = await acquireSessionLease(restarted.prisma, first.sessionId, randomUUID());
      expect(lease?.threadId).toBe(platform);
      expect(await pendingSessionInputs(restarted.prisma, first.sessionId)).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: first.id })]),
      );
      expect(
        await markSessionInputDelivered(restarted.prisma, lease!, first.id, {
          piEntryId: randomUUID(),
        }),
      ).toBe(true);
      await releaseSessionLease(restarted.prisma, lease!);
      // The unprocessed letter is older than a new mailbox's default 24-hour search.
      const afterDowntime = now.getTime() + 3 * 24 * 60 * 60_000;
      await scanCandidateMailboxes(
        { prisma: restarted.prisma, connector, events: deps.events },
        actor,
        main,
        [bot],
        afterDowntime,
      );
      for (const message of [incoming, nextMail]) {
        const rows = await restarted.prisma.recruitingInboxMessage.findMany({
          where: {
            ...scope,
            sourceId: gmail,
            email: { path: ["providerMessageId"], equals: message.id },
          },
          select: { roleId: true },
        });
        expect(rows).toEqual([{ roleId: platform }]);
        const inputs = await restarted.prisma.sessionInput.findMany({
          where: {
            session: scope,
            payload: {
              path: ["checkinReplyIds"],
              array_contains: [message.id],
            },
          },
          select: {
            deliveredAt: true,
            session: { select: { threadId: true } },
          },
        });
        expect(inputs).toEqual([
          {
            session: { threadId: platform },
            deliveredAt: message === incoming ? expect.any(Date) : null,
          },
        ]);
      }
    } finally {
      await restarted.prisma.$disconnect();
      await restarted.pool.end();
    }
    const wake = await prisma.sessionInput.findMany({
      where: {
        session: { threadId: platform },
        payload: { path: ["checkinReplyIds"], array_contains: [incoming.id] },
      },
    });
    expect(wake).toHaveLength(1);
    expect(wake[0]!.payload).toMatchObject({ text: expect.stringContaining(body) });
    expect(wake[0]!.payload).toMatchObject({ text: expect.stringContaining("Resume.pdf") });
    const originalRead = { provider: "gmail", tool: "get_message", arguments: { messageId: incoming.id } };
    expect(wake[0]!.payload).toMatchObject({
      text: expect.stringContaining(JSON.stringify(originalRead)),
    });
    const stored = await roleCandidateMailHistory(prisma, actor, platform, candidate);
    expect(stored.messages.find((mail) => mail.providerMessageId === incoming.id)).toMatchObject({
      sourceId: gmail,
      sourceRead: originalRead,
    });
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
        where: {
          ...scope,
          sourceId: gmail,
          roleId: platform,
          direction: "received",
          email: { path: ["providerMessageId"], equals: incoming.id },
        },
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
      originalProviderMessageId: earlier.providerMessageId,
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
  it("keeps a delayed campaign reply on its role when the sender was contacted more recently elsewhere", async () => {
    const address = randomUUID() + "@example.test";
    const campaignId = randomUUID();
    const campaign = await createRoleCampaign(
      prisma,
      { ...scope, key: randomUUID(), roleId: platform, mcpServerId: source, link: "history" },
      { campaignId, eaccount: sender },
    );
    for (const [roleId, date] of [[platform, "2026-11-01"], [analytics, "2026-12-01"]] as const)
      await projectRecruitingInboxMessages(prisma, actor, {
        roleId,
        emails: [{ ...email(address, "Invitation", "sent"), date: new Date(date).toISOString() }],
        observedAt: new Date(date),
      });
    // No cached sent thread matches this original. Only the campaign binds it to Platform.
    const reply = () => ({
      ...email(address, "Interview", "received"),
      campaignId,
      body: "Thursday works.",
    });
    const arrival = reply();
    const foreign = { ...reply(), campaignId: randomUUID() };
    const wakes = (mail: ReturnType<typeof email>) =>
      prisma.sessionInput.findMany({
        where: {
          session: { ...scope },
          payload: { path: ["checkinReplyIds"], array_contains: [mail.providerMessageId] },
        },
        select: { session: { select: { threadId: true } } },
      });
    await ingest(foreign);
    expect(await wakes(foreign)).toEqual([]);
    await Promise.all([ingest(arrival), ingest(arrival)]);
    expect(await wakes(arrival)).toEqual([{ session: { threadId: platform } }]);
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, arrival)).toBe(false);

    // The provider can file a later message under the newest campaign. Preserve the actual thread.
    const second = await createRoleCampaign(
      prisma,
      { ...scope, key: randomUUID(), roleId: analytics, mcpServerId: source, link: "own" },
      { campaignId: randomUUID(), eaccount: sender },
    );
    const moved = {
      ...reply(), campaignId: second.campaignId, providerThreadId: arrival.providerThreadId,
    };
    await ingest(moved);
    expect(await wakes(moved)).toEqual([{ session: { threadId: platform } }]);

    // The campaign row survives its role's deletion. A later reply cannot migrate to Analytics.
    await prisma.recruitingRoleCampaign.update({ where: { id: campaign.id }, data: { roleId: null } });
    const late = reply();
    await ingest(late);
    expect(await wakes(late)).toEqual([]);
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, late)).toBe(false);
  });
  it("dispatches the same complete original once in either sweep/push order and keeps colliding provider IDs in different mailboxes separate", async () => {
    const otherSource = await prisma.mcpServer.create({
      data: {
        ...scope,
        name: "Second mailbox",
        slug: "other-mail",
        transport: "streamable_http",
        endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      },
    });
    const mailboxRead = vi.spyOn(correspondence, "getRecruitingCorrespondence");
    const background = {
      ...deps,
      jobs: { enqueue: vi.fn(), cancel: vi.fn(), close: vi.fn() },
      connector: { execute: vi.fn() },
    };
    // This conversation's Gmail sends cannot be read here; that read is left to the job's retry.
    const checkin = () =>
      startRecruitingCheckin(background, { threadId: platform }).catch((error: unknown) => {
        if (!String(error).includes("Check-in read failed: gmail")) throw error;
      });
    try {
      for (const first of ["sweep", "push"] as const) {
        const count = async (threadId: string) =>
          (await readRoleActivity(prisma, actor, { threadId, since: new Date(0) }))[0]!.since!
            .repliesReceived;
        const before = await count(platform);
        const otherRoleBefore = await count(analytics);
        const address = `case-${randomUUID()}@example.test`;
        const out = email(address, "First invitation", "sent");
        const incoming = {
          ...email(address, "Re: invitation", "received"),
          providerThreadId: out.providerThreadId,
          body: "I have a question. " + "Example. ".repeat(95) + "End of original.",
        };
        const second = {
          ...incoming,
          sourceId: otherSource.id,
          id: `${otherSource.id}:${incoming.providerMessageId}`,
          body: "Thank you.",
        };
        const outgoing = [
          out,
          { ...out, sourceId: otherSource.id, id: `${otherSource.id}:${out.providerMessageId}` },
        ];
        await projectRecruitingInboxMessages(prisma, actor, {
          roleId: platform,
          emails: outgoing,
          observedAt: new Date(),
        });
        const page = {
          roleId: platform,
          status: "ready" as const,
          checkedAt: new Date().toISOString(),
          connectionChanged: false,
          connections: [],
          events: [],
          contacts: [],
          partial: false,
          nextCursor: null,
        };
        let wrongDetail = first === "sweep";
        mailboxRead.mockImplementation(async (...args) => {
          if (args[6]?.message) {
            expect(args[6].message).toMatchObject({
              sourceId: source,
              providerMessageId: incoming.providerMessageId,
            });
            return { ...page, emails: [wrongDetail ? second : incoming] };
          }
          return {
            ...page,
            emails: [
              ...outgoing,
              { ...incoming, snippet: true, body: incoming.body.slice(0, 30) },
              second,
            ],
          };
        });
        const sweep = checkin;
        const push = () =>
          Promise.all([
            ingest(incoming),
            admitCandidateArrival(deps, actor, main, otherSource.id, second),
          ]);
        if (first === "sweep") {
          await sweep();
          const partial = await prisma.sessionInput.findMany({
            where: {
              session: { threadId: platform },
              payload: { path: ["checkinReplyIds"], array_contains: [incoming.providerMessageId] },
            },
          });
          expect(partial).toHaveLength(1);
          expect(await count(platform)).toBe(before + 1);
          expect(partial[0]?.payload).toMatchObject({ text: expect.stringContaining(second.body) });
          wrongDetail = false;
          await sweep();
        } else await push();
        const inspect = async () => {
          const inputs = await prisma.sessionInput.findMany({
            where: {
              session: { threadId: platform },
              payload: { path: ["checkinReplyIds"], array_contains: [incoming.providerMessageId] },
            },
          });
          expect(inputs).toHaveLength(2);
          for (const original of [incoming, second]) {
            const row = inputs.find((input) =>
              JSON.stringify(input.payload).includes(original.sourceId!),
            );
            expect(row?.payload).toMatchObject({
              wakeKey: expect.stringMatching(/^inbound-mail:/),
              text: expect.stringContaining(original.body),
            });
          }
        };
        await inspect();
        await Promise.all([sweep(), push()]);
        await inspect();
        expect(await count(platform)).toBe(before + 2);
        expect(await count(analytics)).toBe(otherRoleBefore);
      }
      const shared = `shared-${randomUUID()}@example.test`;
      const incoming = email(shared, "A private question on a new thread", "received");
      for (const roleId of [platform, analytics]) {
        await projectRecruitingInboxMessages(prisma, actor, {
          roleId,
          emails: [email(shared, "Prior conversation", "sent")],
          observedAt: new Date(),
        });
      }
      mailboxRead.mockResolvedValue({
        roleId: platform,
        status: "ready",
        checkedAt: new Date().toISOString(),
        connectionChanged: false,
        connections: [],
        emails: [incoming],
        events: [],
        contacts: [],
        partial: false,
        nextCursor: null,
      });
      await checkin();
      await ingest(incoming);
      const rows = await prisma.recruitingInboxMessage.findMany({
        where: {
          ...scope,
          sourceId: source,
          email: { path: ["providerMessageId"], equals: incoming.providerMessageId },
        },
      });
      expect(rows).toHaveLength(1);
      expect([platform, analytics]).toContain(rows[0]!.roleId);
    } finally {
      mailboxRead.mockRestore();
    }
  });

  it("reads arrived originals while their notifications are queued, only in the recipient role", async () => {
    const first = `queued-a-${id}@example.test`,
      second = `queued-b-${id}@example.test`,
      privateAddress = `queued-other-${id}@example.test`;
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform,
      emails: [
        { ...email(first, "First invitation", "sent"), providerThreadId: "queued-first" },
        { ...email(second, "Second invitation", "sent"), providerThreadId: "queued-second" },
      ],
      observedAt: new Date(),
    });
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: analytics,
      emails: [email(privateAddress, "Other opening", "sent")],
      observedAt: new Date(),
    });
    const payMail = { ...email(first, "Pay question", "received"), providerThreadId: "queued-first" };
    await ingest({
      ...payMail,
      body: "Could you confirm the base range?",
    });
    const forwarded = {
      ...email(second, "Interview format", "received"),
      providerThreadId: "queued-second",
      originalProviderMessageId: randomUUID(),
      receivedFiles: [{ name: "portfolio.txt" }],
    };
    await ingest(forwarded);
    await ingest({
      ...email(privateAddress, "Other question", "received"),
      body: "Only visible in the other role.",
    });
    await ingest({
      ...email(first, "New question", "received"),
      providerThreadId: payMail.providerThreadId,
      body: "Does this include a bonus?",
    });
    const key = { ...scope, botId: bot, threadId: platform };
    const evidence = await readRoleMailEvidence(prisma, key);
    expect(evidence?.receivedMessagesInViewBySender).toMatchObject({ [first]: 2, [second]: 1 });
    const original = await prisma.recruitingInboxMessage.findFirstOrThrow({
      where: {
        roleId: platform,
        sourceId: source,
        email: { path: ["providerMessageId"], equals: payMail.providerMessageId! },
      },
    });
    const reply = await readRoleReplyApprovalEvidence(prisma, key, {
      sourceId: source,
      emailId: payMail.providerMessageId,
      threadId: payMail.providerThreadId,
      inboxKey: original.threadKey,
      roleId: platform,
      sender: first,
      subject: payMail.subject,
    });
    expect(reply?.roleInbox.scope).toBe("original correspondence for this reply approval");
    expect(reply?.roleInbox.receivedMessagesInViewBySender).toEqual({ [first]: 2 });
    expect(JSON.stringify(reply)).not.toContain(second);
    expect(evidence?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: first,
          direction: "received",
          text: "Could you confirm the base range?",
          textIsExcerpt: false,
        }),
        expect.objectContaining({
          from: second, direction: "received", text: forwarded.body, textIsExcerpt: false,
          originalProviderMessageId: forwarded.originalProviderMessageId,
          providerThreadId: forwarded.providerThreadId, receivedFiles: forwarded.receivedFiles,
        }),
      ]),
    );
    expect(JSON.stringify(evidence)).not.toContain(privateAddress);
    expect(
      JSON.stringify(await readRoleMailEvidence(prisma, key, { includeText: false })),
    ).not.toContain("Could you confirm");
    expect(await readRoleMailEvidence(prisma, { ...key, botId: randomUUID() })).toBeNull();
    expect(await readRoleMailEvidence(prisma, { ...key, userId: randomUUID() })).toBeNull();
  });
  it("restores the role's original human request and submitted answers after a mail approval", async () => {
    const put = (threadId: string, seq: number, role: string, text: string, cardAnswer = false) =>
      prisma.message.create({
        data: {
          threadId,
          seq,
          role,
          blocks: [{ kind: "text", text, ...(cardAnswer ? { cardAnswer } : {}) }],
        },
      });
    await put(approvalRole, 0, "user", "Base salary is capped at $220k.");
    for (let i = 1; i < 15; i++) await put(approvalRole, i, "user", "Review update " + i);
    await put(approvalRole, 15, "bot", "Invented answer from an interrupted attempt.");
    await put(approvalRole, 16, "user", "The rotation is one week in eight.", true);
    const question = await put(approvalRole, 17, "user", "Who has replied?");
    await prisma.message.create({
      data: {
        threadId: approvalRole,
        seq: 18,
        role: "bot",
        replyToMessageId: question.id,
        clientNonce: "approval-question:test:input",
        blocks: [{ kind: "text", text: "Here are the original replies." }],
      },
    });
    await put(analytics, 9000, "user", "Only the other role has this visa exception.", true);
    const key = { ...scope, botId: bot, threadId: approvalRole };
    const evidence = await readRoleReplyApprovalEvidence(prisma, key, null);
    const history = evidence?.recruiterHistory;
    expect(history?.earlierMessagesOmitted).toBe(true);
    expect(history?.messages[0]).toMatchObject({
      kind: "recruiter message",
      text: "Base salary is capped at $220k.",
    });
    expect(history?.messages.at(-1)).toMatchObject({
      text: "Who has replied?",
      alreadyAnsweredInChat: true,
    });
    expect(history?.messages.at(-2)).toMatchObject({
      kind: "submitted card answer",
      text: "The rotation is one week in eight.",
      textIsExcerpt: false,
    });
    expect(JSON.stringify(evidence)).not.toMatch(/Invented answer|visa exception/);
    expect(
      await readRoleReplyApprovalEvidence(prisma, { ...key, botId: randomUUID() }, null),
    ).toBeNull();
    expect(await readRoleMailEvidence(prisma, key)).not.toHaveProperty("recruiterHistory");
  });
  it("expires the stopped person's original card, advances its queued sibling, and preserves the other role", async () => {
    const adam = "selective-adam@example.test";
    const noah = "selective-noah@example.test";
    const setup = async (roleId: string) => prisma.run.create({
      data: { ...scope, threadId: roleId, botId: bot, trigger: "user", status: "completed" },
    });
    const [infra, security] = await Promise.all([setup(platform), setup(analytics)]);
    async function approval(run: typeof infra, to: string, queued = false) {
      const approval = await prisma.externalEffect.create({ data: { spaceId: id, runId: run.id,
        kind: "mcp__gmail__send_message", idempotencyKey: randomUUID(), status: "intended",
        request: { emails: [{ to: [to], body: "Interested?" }] }, result: { gmailSend: true } } });
      const blocks = [{ kind: "ask" as const, text: "Send?", status: "pending" as const,
        actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Discard" }],
        approvalEffectId: approval.id, toolCallId: randomUUID() }];
      if (queued) await prisma.externalEffect.update({ where: { id: approval.id }, data: {
        result: { queuedApproval: { blocks, evidence: { gmailSend: true } } },
      } });
      else await prisma.$transaction(tx => createThreadMessageInTransaction(tx, {
        threadId: run.threadId, role: "bot", runId: run.id, botId: bot, blocks,
      }));
      return approval.id;
    }
    const inspect = async (effectId: string) => prisma.message.findFirstOrThrow({
      where: { blocks: { array_contains: [{ approvalEffectId: effectId }] } },
    });
    const original = await approval(infra, adam), other = await approval(security, adam), next = await approval(infra, noah, true);
    await prisma.externalEffect.update({ where: { id: original }, data: { request: {
      emails: [{ to: [adam], body: "Interested?" }],
      candidateBindings: { [adam]: { roleId: platform, candidateKey: "profile:" + original, name: "Adam", sourceId: original } },
    } } });
    const key = randomUUID();
    await createRoleCampaign(prisma, { ...scope, roleId: platform, key, mcpServerId: source, link: "own" },
      { campaignId: randomUUID() });
    let reads = 0;
    try {
      const stop = (candidateKey: string) => stopContact(prisma, async () => { reads++; return { items: [] }; }, {
        ...scope, botId: bot, runId: infra.id, operationId: randomUUID(), traceId: randomUUID(),
        signal: new AbortController().signal, reauthorize: async () => {},
        removedFromRole: { effectId: randomUUID(), candidateKeys: [candidateKey] },
      }, source, { email: adam }, undefined, platform);
      await expect(stop("profile:" + next)).rejects.toThrow("Another candidate");
      expect(reads).toBe(0);
      expect((await prisma.externalEffect.findUniqueOrThrow({ where: { id: original } })).status).toBe("intended");
      expect((await inspect(original)).blocks).toEqual([expect.objectContaining({ status: "pending" })]);
    } finally {
      await prisma.recruitingRoleCampaign.deleteMany({ where: { roleId: platform, key } });
    }
    const request = () => runInstantlyWrite(prisma, async () => ({ items: [] }),
      { ...scope, botId: bot, runId: infra.id, signal: new AbortController().signal, traceId: randomUUID(), operationId: randomUUID() }, source,
      "native_instantly_pause_campaign", { scope: "role", email: adam });
    const parseReceipt = z.object({ stopReceiptId: z.string(), stoppedAt: z.string(), cancelledApprovalIds: z.array(z.string()) });
    const results = (await Promise.all([request(), request()])).map(value => parseReceipt.parse(value));
    expect(results.flatMap(row => row.cancelledApprovalIds)).toEqual([original]);
    const receipt = results[0]!;
    expect(results[1]).toMatchObject({ stopReceiptId: receipt.stopReceiptId, stoppedAt: receipt.stoppedAt });
    for (const [effect, status] of [[original,"expired"],[other,"pending"],[next,"pending"]] as const)
      expect((await inspect(effect)).blocks).toEqual([expect.objectContaining({ approvalEffectId: effect, status })]);
    expect(await answerRunInput(prisma,{ spaceId:id, threadId:platform, runId:infra.id, messageId:(await inspect(original)).id,
      answeredByUserId:id, answer:"allow" })).toBe(false);
    const restored = await prisma.sessionInput.findMany({ where: { session: { threadId: platform },
      payload: { path: ["effectId"], equals: original } } });
    expect(restored).toHaveLength(1);
    expect(restored[0]!.payload).toMatchObject({ approved: false, runId: infra.id, stopReceiptId: receipt.stopReceiptId });
  });
  it("keeps shortlist decisions when adding a saved lead alone or staging a batch for delivery", async () => {
    const roleId = analytics, campaignId = randomUUID();
    const run = await prisma.run.create({
      data: { ...scope, threadId: roleId, botId: bot, trigger: "user", status: "running" },
    });
    const people = ["existing", "new", "selected"].map(name => ({
      candidate_key: "contact:" + name + "@example.test", email: name + "@example.test",
    }));
    await prisma.recruitingCandidate.createMany({
      data: people.map(({ candidate_key, email }, i) => ({
        roleId, candidateKey: candidate_key, contactEmail: email, contactName: email, shortlisted: i === 2,
      })),
    });
    await createRoleCampaign(prisma, {
      ...scope, roleId, key: roleCampaignKey(source, roleId), mcpServerId: source, link: "sequence",
    }, { campaignId, leads: {} });
    const decisions = () => prisma.recruitingCandidate.findMany({
      where: { roleId, candidateKey: { in: people.map(p => p.candidate_key) } },
      select: { candidateKey: true, shortlisted: true, revision: true }, orderBy: { candidateKey: "asc" },
    });
    const before = await decisions();
    const add = (candidates: typeof people) => runInstantlyWrite(prisma, async (method, path) => {
      if (method === "POST" && path === "/leads/list") return { items: [{ id: "existing", email: people[0]!.email }] };
      if (method === "GET" && path === `/campaigns/${campaignId}`) return { status: 1 };
      throw new Error("Unexpected provider operation");
    }, { ...scope, botId: bot, runId: run.id, signal: new AbortController().signal, traceId: randomUUID(), operationId: randomUUID() },
    source, "native_instantly_add_shortlist_leads", { role_id: roleId, candidates });
    expect(await add(people.slice(0, 1))).toMatchObject({ alreadyInCampaign: [people[0]!.candidate_key] });
    expect.soft(await decisions()).toEqual(before);
    expect(await add(people.slice(1))).toMatchObject({ readyToSend: people.slice(1).map(p => p.candidate_key) });
    expect(await decisions()).toEqual(before);
  });

});
