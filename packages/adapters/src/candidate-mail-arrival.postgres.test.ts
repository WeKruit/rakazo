import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConnectorProvider, sessionDriveJob } from "@rakazo/adapter-kit";
import type { RecruitingCorrespondence } from "@rakazo/contracts";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import {
  acquireSessionLease,
  answerRunInput,
  buildRecruitingContactPeople,
  candidateMailChoices,
  createDb,
  createRoleCampaign,
  createThreadMessageInTransaction,
  markSessionInputDelivered,
  pauseRunForInput,
  pendingSessionInputs,
  prepareNativeRecruitingCandidateDecision,
  previousCandidateMailChoices,
  projectRecruitingInboxMessages,
  readRoleActivity,
  readRoleDecisionPeople,
  readRoleMailContactAliases,
  readRoleMailWork,
  recruitingGlobalGroupId,
  releaseSessionLease,
  roleRequestFacts,
  selectCandidateMailRole,
  setRecruitingCandidateShortlist,
  setRoleSearchTarget,
  submitConversationInput,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  readRoleMailEvidence,
  readRoleReplyApprovalEvidence,
} from "./agent-session/role-mail-evidence.js";
import { cardTools } from "./agent-session/tools/builtin/cards.js";
import { createSendConfirmation } from "./agent-session/tools/confirmation.js";
import { createEffectLedger } from "./agent-session/tools/effects.js";
import { feedbackTool } from "./agent-session/tools/recruiting/feedback.js";
import { recordTools } from "./agent-session/tools/recruiting/records.js";
import { readActorArtifact } from "./artifact-read.js";
import { LocalArtifactStore } from "./artifacts.js";
import {
  admitCandidateArrival,
  reconcileSavedCandidateReplies,
  roleCandidateMailHistory,
  roleMayReadCandidateMail,
} from "./candidate-mail-arrival.js";
import { resolveCandidateMailInboxId } from "./candidate-mail-choice-read.js";
import { readCandidateMailMaterials } from "./candidate-mail-materials.js";
import { matchingCandidateMailRoles, readableCandidateMail } from "./candidate-mail-role-matches.js";
import { offerAccountMailboxCheckins, scanCandidateMailboxes } from "./candidate-mail-scan.js";
import { gmailReceivedFiles } from "./gmail-received-files.js";
import { readableGmailIds } from "./gmail-role-mail.js";
import { runInstantlyWrite } from "./instantly-native-writes.js";
import { createJobReconciler } from "./job-reconciler.js";
import { receiveInstantlyPush } from "./mail-push.js";
import { McpConnector } from "./mcp-connector.js";
import { outreachStops, stopContact } from "./outreach-stops.js";
import { executeCandidateContact } from "./recruiting/candidates/candidate-contact.js";
import { readCandidateRecords } from "./recruiting/candidates/candidate-record.js";
import { executeRecruitingCandidatesTool } from "./recruiting/candidates/candidates-tool.js";
import { listRecruitingAccountContacts } from "./recruiting/roles/account.js";
import { startRecruitingCheckin } from "./recruiting-checkin.js";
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
    await prisma.message.create({data:{threadId:platform,runId:run.id,botId:bot,seq:1001,role:"bot",blocks:[{kind:"ask",status:"pending",approvalEffectId:effect.id}]}});
    expect(await read()).toMatchObject([{recipient:address,state:"approval"}]);
    expect(await readRoleMailWork(prisma,actor,analytics,analytics)).toEqual([]);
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
  it("holds a fresh subject in Kruit when only another role knows the sender", async () => {
    const address = randomUUID() + "@example.test";
    const previous = email(address, "Security opening", "sent");
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: platform, emails: [previous], observedAt: new Date(),
    });
    const incoming = { ...email(address, "Another opening", "received"), body: "I'd like to discuss your Infrastructure opening." };
    await ingest(incoming);
    const rows = await prisma.recruitingInboxMessage.findMany({
      where: { ...scope, email: { path: ["providerMessageId"], equals: incoming.providerMessageId } },
      select: { threadId: true, roleId: true },
    });
    expect(rows).toEqual([{ threadId: main, roleId: null }]);
    expect(await roleMayReadCandidateMail(prisma, actor, platform, incoming)).toBe(false);
    const key = { ...scope, botId: bot, threadId: main };
    const review = await prisma.sessionInput.findFirstOrThrow({ where: {
      session: key, payload: { path: ["checkinReplyIds"], array_contains: [incoming.providerMessageId] },
    } });
    const { inboxId } = (review.payload as { candidateMailChoice: { inboxId: string } }).candidateMailChoice;
    const run = await prisma.run.create({ data: { ...key, status: "running", trigger: "user" } });
    expect(review.operationId).not.toBe(run.id);
    const tool = cardTools({ deps, operation: async () => ({ run }) } as never)
      .find((t) => t.name === "route_candidate_mail")!;
    const route = (roleId: string, sourceQuote: string) => tool.run!({ inboxId, roleId, sourceQuote }, {} as never);
    await expect(route(randomUUID(), "Infrastructure opening")).rejects.toThrow(/unavailable/);
    await expect(route(analytics, "absent from the original")).rejects.toThrow(/quote/);
    const first = await route(analytics, "Infrastructure opening");
    const replay = await route(analytics, "Infrastructure opening");
    expect(replay).toEqual(first);
    const filed = await prisma.recruitingInboxMessage.findFirstOrThrow({ where: {
      ...scope, roleId: analytics, sourceId: incoming.sourceId,
      email: { path: ["providerMessageId"], equals: incoming.providerMessageId },
    } });
    expect(first).toMatchObject({ content: [{ text: expect.stringContaining(filed.id) }] });
    expect(first).toMatchObject({ content: [{ text: expect.stringContaining(incoming.providerMessageId!) }] });
    await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
    expect(await roleMayReadCandidateMail(prisma, actor, analytics, incoming)).toBe(true);
    expect(await roleMayReadCandidateMail(prisma, actor, platform, incoming)).toBe(false);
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
    const inputs = await prisma.sessionInput.findMany({
      where: { session: { threadId: platform } },
    });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.payload).toMatchObject({
      checkinReplyIds: [inbound.providerMessageId],
      text: expect.stringContaining(inbound.body),
    });
    await ingest(inbound);
    expect(
      await prisma.sessionInput.count({
        where: { session: { threadId: platform } },
      }),
    ).toBe(1);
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
    expect(newThreadRoles.map(r => r.id).sort()).toEqual([platform, analytics, approvalRole].sort());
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
  ) {
    const threadId = roleId;
    const effects = createEffectLedger(prisma);
    const services = { effects, confirmation: createSendConfirmation({ prisma, effects }) };
    const text = `${operation} this person for this role.`;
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
    let removed = false;
    const rest = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (method === "POST" && path === "/leads/list") return { items: !removed && (body as { campaign: string }).campaign === campaignId ? [{ id: "provider-lead", email: address }] : [] };
      if (method === "DELETE" && path === "/leads/provider-lead") { removed = true; return {}; }
      throw new Error("Unexpected provider operation");
    });
    const provider: Pick<ConnectorProvider, "execute"> = { async *execute(call, context) {
      expect(call.tool).toBe("native_instantly_pause_campaign");
      const result = await stopContact(prisma, rest, context, source, { email: address, ...call.args });
      yield { type: "result", data: result };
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
    expect(await change("stop")).toMatchObject({ stoppedAddresses: [address], stopped: true });
    expect(removed).toBe(true);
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
      await expect(decide(`crm:${person.id}`, "pass", 1)).resolves.toMatchObject({
        status: "recorded",
      });
      expect(await gate()).toMatch(/passed/i);
      await addSourcedProfile(analytics, "linkedin:" + decisionProfile, decisionAddress);
      await expect(decide("linkedin:" + decisionProfile, "resume", 2)).resolves.toMatchObject({
        status: "recorded",
      });
      expect(await gate()).toBeUndefined();
      const marked = await setRecruitingCandidateShortlist(prisma, actor, {
        threadId: analytics,
        roleId: analytics,
        candidateKey: crmKey,
        expectedRevision: 3,
        shortlisted: true,
      });
      expect(marked).toMatchObject({ candidateKey: savedKey, revision: 4, shortlisted: true });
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
      expect(alone).toEqual(roleId === platform ? [true, false] : [false, false]);
      for (const order of [letters, [...letters].reverse()]) {
        const batch = await readableCandidateMail(prisma, actor, roleId, order);
        expect(letters.map((m) => batch.has(m))).toEqual(alone);
      }
    }
  });
  it("keeps a forwarded message in Kruit when the same address belongs to two roles", async () => {
    await projectRecruitingInboxMessages(prisma, actor, {
      roleId: analytics,
      emails: [email(contact, "Other role", "sent")],
      observedAt: new Date(),
    });
    const inbound = email(contact, "Fwd: checking in", "received");
    await ingest(inbound);
    const inputs = await prisma.sessionInput.findMany({ where: { session: { threadId: main }, payload: { path: ["checkinReplyIds"], array_contains: [inbound.providerMessageId] } } });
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
    expect(new Set(roles.map((r) => r.id))).toEqual(new Set([platform, analytics, approvalRole]));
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
    expect(await prisma.sessionInput.count({ where: { session: { threadId: analytics }, payload: { path: ["checkinReplyIds"], array_contains: [inbound.providerMessageId] } } })).toBe(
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
    // The role is unresolved because this independently writing person has history in both jobs.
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
        session: { threadId: main },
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
        const sweep = () => startRecruitingCheckin(background, { threadId: platform });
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
      await startRecruitingCheckin(background, { threadId: platform });
      await ingest(incoming);
      const rows = await prisma.recruitingInboxMessage.findMany({
        where: {
          ...scope,
          sourceId: source,
          email: { path: ["providerMessageId"], equals: incoming.providerMessageId },
        },
      });
      expect(rows.map((row) => row.roleId)).toEqual([null]);
      expect(rows[0]!.threadId).toBe(main);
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

});
