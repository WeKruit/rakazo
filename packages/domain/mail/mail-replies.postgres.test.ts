import { createHash, randomUUID } from "node:crypto";
import type { Actor, MailReply } from "@rakazo/contracts";
import { inboxThreadKey, MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import { boundDirectApprovalRequest, GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Prisma, type PrismaClient } from "../../db/src/client.js";
import { answerRunInput } from "../conversations/events.js";
import {
  confirmedSendRecipients,
  earlierConfirmedSends,
  findSameMailReply,
  otherCampaignsThatEmailed,
  projectMailReplyCards,
  publishMailReplyCard,
  recruitingSendReceipts,
  roleRepliesCampaignMailbox,
  settleMailReply,
} from "./mail-replies.js";
import { createThreadMessage } from "../../db/src/messages.js";
import { provisionMessagingIdentity } from "../conversations/messaging.js";
import { openRecruitingRoleInTransaction } from "../roles/recruiting.js";
import { submitConversationInput } from "../conversations/session-inputs.js";
import { recruitingGlobalGroupId } from "../roles/recruiting-bootstrap.js";
import { projectRecruitingInboxMessages, readGlobalRecruitingInbox } from "./recruiting-global-inbox.js";
import { readGmailOriginals, recordRoleGmailOriginal } from "./recruiting-gmail-original.js";
import { createRoleCampaign, roleCampaignKey } from "../../db/src/role-campaigns.js";

const url = process.env.DATABASE_URL;
const pg = process.env.VERIFY_DATABASE === "1" && url ? describe.sequential : describe.skip;
pg("one persisted editable mail approval (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  const address = `+1666${Math.floor(Math.random() * 9000000 + 1000000)}`;
  beforeAll(async () => {
    const db = createDb(url!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    identity = await provisionMessagingIdentity(
      prisma,
      { provider: "sendblue", address },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
  });
  afterAll(async () => {
    try {
      if (identity) {
        await prisma.messagingIdentity.deleteMany({ where: { provider: "sendblue", address } });
        await prisma.organization.deleteMany({ where: { id: identity.spaceId } });
        await prisma.user.deleteMany({ where: { id: identity.userId } });
      }
    } finally {
      await close?.();
    }
  });
  /** Another agent in the same conversation, with its own live run and card. */
  async function secondAgent() {
    const bot = await prisma.bot.create({
      data: { spaceId: identity.spaceId, userId: identity.userId, name: "Second", color: "blue" },
    });
    return bot.id;
  }
  async function fixture(keepRuns = false, botId = identity.botId, emailId = "anchor", threadId = identity.threadId) {
    const { userId, spaceId } = identity;
    // One live run per agent and conversation: this agent's earlier card run has ended (kept:
    // it completed when the next run started). Otherwise every earlier card is cancelled.
    await prisma.run.updateMany({
      where: {
        threadId,
        ...(keepRuns ? { botId } : {}),
        status: { in: ["waiting_input", "queued", "running"] },
      },
      data: { status: keepRuns ? "completed" : "cancelled" },
    });
    const run = await prisma.run.create({
      data: {
        userId,
        spaceId,
        threadId,
        botId,
        status: "waiting_input",
        trigger: "user",
      },
    });
    const draft: MailReply = {
      from: "sender@example.test",
      to: ["candidate@example.test"],
      cc: [],
      bcc: [],
      subject: "Re: Original",
      body: "Original draft",
      inReplyTo: {
        sourceId: "mail",
        emailId,
        threadId: "mail-thread",
        subject: "Original",
        sender: "candidate@example.test",
      },
      status: "needs_approval",
      sentAt: null,
    };
    const request = boundDirectApprovalRequest(
      { connectorId: "mcp", resourceId: "mail", resourceRevision: 1, toolName: "reply_to_email" },
      {
        reply_to_uuid: emailId,
        eaccount: draft.from,
        to: draft.to[0],
        subject: draft.subject,
        body_text: draft.body,
        skip_validation: false,
      },
      "__rakazoCatalogTool",
    );
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: run.id,
        kind: "mcp__mail__reply_to_email",
        idempotencyKey: randomUUID(),
        status: "intended",
        request: request as Prisma.InputJsonValue,
        result: { mailReplyApproval: draft },
      },
    });
    const message = await createThreadMessage(prisma, {
      threadId,
      runId: run.id,
      botId,
      role: "bot",
      blocks: [
        {
          kind: "ask",
          text: "Reply",
          approvalEffectId: effect.id,
          mailReply: draft,
          status: "pending",
          actions: [
            { id: "allow", label: "Send" },
            { id: "deny", label: "Discard" },
          ],
        },
      ],
    });
    const actor: Actor = { userId, spaceId, email: "owner@example.test", isDeploymentOwner: false };
    return {
      effect,
      draft,
      message,
      run,
      actor,
      input: { spaceId, threadId, runId: run.id, messageId: message.id, answeredByUserId: userId },
    };
  }
  it("keeps a published candidate reply actionable before the native session parks", async () => {
    const f = await fixture(false, identity.botId, "early-reply");
    await prisma.run.update({
      where: { id: f.run.id },
      data: { status: "running" },
    });
    const shown = await projectMailReplyCards(prisma, f.actor, [
      {
        id: f.message.id,
        runId: f.run.id,
        blocks: MessageBlockSchema.array().parse(f.message.blocks),
      },
    ]);
    expect(shown[0]?.blocks[0]).toMatchObject({
      mailReply: { canAnswer: true },
    });
    expect(
      await answerRunInput(prisma, {
        ...f.input,
        answer: {
          action: "send",
          body: "Approved before the SDK parks",
          cc: [],
        },
      }),
    ).toBe(true);
  });
  it("concurrently accepts Send once, preserves the identity, and publishes its terminal receipt on the original card", async () => {
    const f = await fixture();
    const answer = {
      action: "send" as const,
      body: "The exact edited sentence",
      cc: ["copy@example.test"],
    };
    const results = await Promise.all([
      answerRunInput(prisma, { ...f.input, answer }),
      answerRunInput(prisma, { ...f.input, answer }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const approved = await prisma.externalEffect.findUniqueOrThrow({ where: { id: f.effect.id } });
    expect(approved).toMatchObject({
      id: f.effect.id,
      status: "approved",
      result: { mailReplyApproval: { body: answer.body, cc: answer.cc, status: "sending" } },
    });
    expect(approved.request).toMatchObject([
      "__rakazoCatalogTool",
      "direct",
      {
        args: {
          body_text: answer.body,
          cc_address_email_list: "copy@example.test",
          reply_to_uuid: "anchor",
          eaccount: "sender@example.test",
          to: "candidate@example.test",
        },
      },
    ]);
    expect(await prisma.externalEffect.count({ where: { runId: f.run.id } })).toBe(1);
    expect(
      await prisma.event.count({ where: { runId: f.run.id, type: "effect.approval.answered" } }),
    ).toBe(1);
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: { status: "completed", result: { message: "provider" } },
    });
    expect(await settleMailReply(prisma, f.actor, f.effect.id, f.draft, (args, result) => {
      expect(args).toMatchObject({ body_text: answer.body });
      expect(result).toEqual({ message: "provider" });
      return { status: "sent_recorded", receipt: { emailId: "outgoing" } };
    })).toMatchObject({ state: { status: "sent", body: answer.body }, uncertain: false });
    const event = await publishMailReplyCard(prisma, f.actor, f.effect.id);
    expect(event?.type).toBe("thread.message.updated");
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: f.message.id } });
    const blocks = MessageBlockSchema.array().parse(stored.blocks);
    expect(blocks[0]).toMatchObject({
      approvalEffectId: f.effect.id,
      mailReply: { status: "sent", body: answer.body, cc: answer.cc, sentAt: expect.any(String) },
    });
    const projected = await projectMailReplyCards(prisma, f.actor, [
      { id: stored.id, runId: stored.runId!, blocks },
    ]);
    expect(projected[0]?.blocks[0]).toMatchObject({
      mailReply: { status: "sent", canAnswer: false },
    });
    expect(await prisma.message.count({ where: { runId: f.run.id } })).toBe(1);
  });
  it("keeps an unverified reply uncertain and scoped to its owner", async () => {
    const f = await fixture(false, identity.botId, randomUUID());
    const where = { id: f.effect.id };
    const providerResult = { content: [] };
    await prisma.externalEffect.update({ where, data: { status: "completed", result: providerResult } });
    const settle = (userId: string) => settleMailReply(prisma, { ...f.actor, userId }, f.effect.id,
      f.draft, () => ({ status: "unknown" }));
    expect(await settle(randomUUID())).toBeUndefined();
    expect(await settle(f.actor.userId)).toMatchObject({
      state: { status: "unknown", error: "delivery_unconfirmed" }, uncertain: true,
    });
    expect(await prisma.externalEffect.findUniqueOrThrow({ where })).toMatchObject({
      status: "uncertain", result: { providerResult },
    });
  });
  it("projects a continued send only onto the original card whose approval the recruiter answered", async () => {
    const f = await fixture(false, identity.botId, randomUUID());
    expect(
      await answerRunInput(prisma, {
        ...f.input,
        answer: { action: "send", body: "Yes, please send your CV.", cc: [] },
      }),
    ).toBe(true);
    const original = await prisma.message.findUniqueOrThrow({ where: { id: f.message.id } });
    const blocks = MessageBlockSchema.array().parse(original.blocks);
    await prisma.run.update({ where: { id: f.run.id }, data: { status: "completed" } });
    const continued = await prisma.run.create({
      data: {
        spaceId: f.actor.spaceId,
        userId: f.actor.userId,
        threadId: f.run.threadId,
        botId: f.run.botId,
        status: "completed",
        trigger: "user",
      },
    });
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: { runId: continued.id, status: "failed", result: { error: "send_failed" } },
    });
    const other = { id: randomUUID(), runId: f.run.id, blocks };
    const [shown, unrelated] = await projectMailReplyCards(prisma, f.actor, [
      { id: original.id, runId: f.run.id, blocks },
      other,
    ]);
    expect(shown?.blocks[0]).toMatchObject({ mailReply: { status: "failed", canAnswer: false } });
    expect(unrelated?.blocks).toEqual(blocks);
    expect(
      await publishMailReplyCard(prisma, { ...f.actor, userId: randomUUID() }, f.effect.id),
    ).toBeNull();
    const update = await publishMailReplyCard(prisma, f.actor, f.effect.id);
    expect(update).toMatchObject({ runId: f.run.id, payload: { messageId: original.id } });
    expect(
      (await prisma.message.findUniqueOrThrow({ where: { id: original.id } })).blocks,
    ).toMatchObject([{ mailReply: { status: "failed", canAnswer: false } }]);
  });
  it.each(["valid", "stale-hash", "foreign-owner"])(
    "atomically rebinds only the owned unchanged scheduling plan: %s",
    async (mode) => {
      const f = await fixture();
      const hash = (value: unknown) =>
        createHash("sha256").update(stableJsonValue(value)).digest("hex");
      const previousHash = hash(f.effect.request);
      const foreignAddress = `+1555${Math.floor(Math.random() * 9000000 + 1000000)}`;
      const foreign =
        mode === "foreign-owner"
          ? await provisionMessagingIdentity(
              prisma,
              { provider: "sendblue", address: foreignAddress },
              { signupsEnabled: undefined, signupAllowlist: undefined },
            )
          : undefined;
      try {
        const foreignRun = foreign
          ? await prisma.run.create({
              data: {
                userId: foreign.userId,
                spaceId: foreign.spaceId,
                threadId: foreign.threadId,
                botId: foreign.botId,
                trigger: "user",
                status: "completed",
              },
            })
          : undefined;
        const plan = await prisma.externalEffect.create({
          data: {
            spaceId: foreign?.spaceId ?? identity.spaceId,
            runId: foreignRun?.id ?? f.run.id,
            kind: "recruiting_scheduling_plan",
            idempotencyKey: randomUUID(),
            status: "draft",
            request: {
              mailSourceId: "mail",
              mailSourceRevision: 1,
              input: { originalEmail: { providerMessageId: "anchor" } },
            },
            result: {
              confirmationEffectId: f.effect.id,
              bookingEffectId: "booking-proof",
              confirmationRequestHash: mode === "stale-hash" ? "0".repeat(64) : previousHash,
              untouched: "preserve",
            },
          },
        });
        const evidence = {
          kind: "recruiting_scheduling",
          version: 1,
          planId: plan.id,
          operation: "confirm",
          requestHash: previousHash,
          planHash: "a".repeat(64),
          bookingEffectId: "booking-proof",
        };
        await prisma.externalEffect.update({
          where: { id: f.effect.id },
          data: {
            result: {
              mailReplyApproval: (f.effect.result as Prisma.JsonObject).mailReplyApproval!,
              schedulingApprovalEvidence: evidence,
            },
          },
        });
        const blocks = MessageBlockSchema.array().parse(f.message.blocks);
        if (blocks[0]?.kind !== "ask") throw new Error("Missing ask");
        blocks[0].approvalEvidenceHash = hash(evidence);
        await prisma.message.update({ where: { id: f.message.id }, data: { blocks } });
        const answer = {
          action: "send" as const,
          body: `Edited scheduling confirmation (${mode})`,
          cc: ["copy@example.test"],
        };
        if (mode === "valid") {
          expect(await answerRunInput(prisma, { ...f.input, answer })).toBe(true);
          const approved = await prisma.externalEffect.findUniqueOrThrow({
            where: { id: f.effect.id },
          });
          expect(
            (await prisma.externalEffect.findUniqueOrThrow({ where: { id: plan.id } })).result,
          ).toMatchObject({
            confirmationEffectId: f.effect.id,
            bookingEffectId: "booking-proof",
            confirmationRequestHash: hash(approved.request),
            untouched: "preserve",
          });
          expect(hash(approved.request)).not.toBe(previousHash);
        } else {
          await expect(answerRunInput(prisma, { ...f.input, answer })).rejects.toThrow(
            "The bound scheduling confirmation changed",
          );
          const unchanged = await prisma.externalEffect.findUniqueOrThrow({
            where: { id: f.effect.id },
          });
          expect(unchanged.status).toBe("intended");
          expect(hash(unchanged.request)).toBe(previousHash);
          expect((await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).status).toBe(
            "waiting_input",
          );
          expect(
            (await prisma.message.findUniqueOrThrow({ where: { id: f.message.id } })).blocks,
          ).toMatchObject([{ status: "pending", mailReply: { body: "Original draft" } }]);
          expect(
            (await prisma.externalEffect.findUniqueOrThrow({ where: { id: plan.id } })).result,
          ).toEqual(plan.result);
        }
      } finally {
        if (foreign) {
          await prisma.messagingIdentity.deleteMany({
            where: { provider: "sendblue", address: foreignAddress },
          });
          await prisma.organization.deleteMany({ where: { id: foreign.spaceId } });
          await prisma.user.deleteMany({ where: { id: foreign.userId } });
        }
      }
    },
  );
  it("Discard persists on the same message without an approved effect or a send job", async () => {
    const f = await fixture();
    expect(await answerRunInput(prisma, { ...f.input, answer: "deny" })).toBe(true);
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: f.effect.id } })).status,
    ).toBe("denied");
    expect(
      await prisma.externalEffect.count({ where: { runId: f.run.id, status: "approved" } }),
    ).toBe(0);
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: f.message.id } });
    expect(stored.blocks).toMatchObject([
      { mailReply: { status: "discarded", body: "Original draft" } },
    ]);
  });

  it("keeps a discarded reply closed for autonomous retries and allows a later recruiter request", async () => {
    const f = await fixture(false, identity.botId, "anchor-discarded");
    const block = MessageBlockSchema.array().parse(f.message.blocks)[0];
    if (block?.kind !== "ask" || !block.mailReply) throw new Error("missing original approval");
    const draft = block.mailReply;
    expect(await answerRunInput(prisma, { ...f.input, answer: "deny" })).toBe(true);
    const decision = await prisma.sessionInput.findFirstOrThrow({
      where: { kind: "cardAnswer", payload: { path: ["effectId"], equals: f.effect.id } },
    });
    expect(decision.payload).toMatchObject({ approved: false, cancellationShownOnCard: true });
    const check = () =>
      prisma.$transaction((tx) =>
        findSameMailReply(tx, {
          spaceId: identity.spaceId,
          threadId: identity.threadId,
          effectId: "",
          draft,
          match: "email",
          requestRunId: f.run.id,
        }),
      );
    await expect(check()).resolves.toEqual({ effectId: f.effect.id, status: "discarded" });
    const source = await createThreadMessage(prisma, {
      threadId: identity.threadId,
      role: "user",
      blocks: [
        { kind: "text", text: "I changed my mind. Please draft a new reply to this candidate." },
      ],
    });
    await prisma.run.update({ where: { id: f.run.id }, data: { sourceMessageId: source.id } });
    await expect(check()).resolves.toBeUndefined();
  });
  it("keeps a rejection newer than the original request when Kruit forwards it late", async () => {
    const { userId, spaceId, threadId } = identity;
    const group = await prisma.chatGroup.create({
      data: { id: recruitingGlobalGroupId(identity), userId, spaceId, name: "Kruit" },
    });
    const home = await prisma.thread.create({ data: { groupId: group.id, userId, spaceId } });
    const humanMessage = (thread: string, nonce?: string) =>
      createThreadMessage(prisma, {
        threadId: thread,
        role: "user",
        clientNonce: nonce,
        blocks: [{ kind: "text", text: "Please draft the requested reply for Alex." }],
      });
    const before = await humanMessage(home.id);
    const f = await fixture(false, identity.botId, "anchor-delayed-handoff");
    const block = MessageBlockSchema.array().parse(f.message.blocks)[0];
    if (block?.kind !== "ask" || !block.mailReply) throw new Error("Missing Alex approval");
    const draft = block.mailReply;
    expect(await answerRunInput(prisma, { ...f.input, answer: "deny" })).toBe(true);
    const reopen = async (original: string) => {
      const copy = await humanMessage(threadId, "start-role:sdk-source:" + original);
      const run = await prisma.run.create({
        data: {
          userId,
          spaceId,
          threadId,
          botId: identity.botId,
          status: "completed",
          trigger: "user",
          sourceMessageId: copy.id,
        },
      });
      return prisma.$transaction((tx) =>
        findSameMailReply(tx, {
          spaceId,
          threadId,
          effectId: "",
          draft,
          match: "email",
          requestRunId: run.id,
        }),
      );
    };
    await expect(reopen(before.id)).resolves.toEqual({
      effectId: f.effect.id,
      status: "discarded",
    });
    const after = await humanMessage(home.id);
    await expect(reopen(after.id)).resolves.toBeUndefined();
  });

  it("shows one card per email: a second identical draft in the conversation finds the first", async () => {
    const first = await fixture();
    const second = await fixture(true, await secondAgent());
    const draft = MessageBlockSchema.array().parse(second.message.blocks)[0];
    if (draft?.kind !== "ask" || !draft.mailReply) throw new Error("no draft");
    const same = (body: string) =>
      prisma.$transaction((tx) =>
        findSameMailReply(tx, {
          spaceId: identity.spaceId,
          threadId: identity.threadId,
          effectId: second.effect.id,
          draft: { ...draft.mailReply!, body },
        }),
      );
    expect(await same("Original draft")).toEqual({
      effectId: first.effect.id,
      status: "needs_approval",
    });
    expect(await same("A different sentence")).toBeUndefined();
    // A card whose run ended can no longer be answered, so it does not hold the email.
    await prisma.run.update({ where: { id: first.run.id }, data: { status: "cancelled" } });
    expect(await same("Original draft")).toBeUndefined();
  });
  it("sends one email once: a second card for a sent reply cannot send it again", async () => {
    // Its own candidate email: earlier tests in this conversation answered "anchor".
    const first = await fixture(false, identity.botId, "anchor-once");
    const second = await fixture(true, identity.botId, "anchor-once");
    const answer = { action: "send" as const, body: "Sent once", cc: [] };
    expect(await answerRunInput(prisma, { ...first.input, answer })).toBeTruthy();
    await prisma.externalEffect.update({
      where: { id: first.effect.id },
      data: { status: "completed", result: { status: "sent_recorded" } },
    });
    expect(await answerRunInput(prisma, { ...second.input, answer })).toBe(false);
    expect(
      await prisma.externalEffect.findUniqueOrThrow({ where: { id: second.effect.id } }),
    ).toMatchObject({ status: "intended" });
    // A candidate's email gets one reply: a different text to the same email cannot send either.
    expect(
      await answerRunInput(prisma, { ...second.input, answer: { ...answer, body: "Another" } }),
    ).toBe(false);
  });
  it("finds people this account already sent a confirmed first email to from another campaign", async () => {
    const earlier = await fixture(true);
    await prisma.externalEffect.update({
      where: { id: earlier.effect.id },
      data: {
        kind: "mcp__mail__native_instantly_activate_campaign",
        status: "completed",
        result: {
          structuredContent: {
            result: {
              activated: true,
              campaignId: "campaign-a",
              recipients: ["Noah@Example.test"],
            },
          },
        },
      },
    });
    const found = await earlierConfirmedSends(prisma, identity.spaceId, "campaign-b", [
      "noah@example.test",
      "ada@example.test",
    ]);
    expect([...found.keys()]).toEqual(["noah@example.test"]);
    // A role whose campaign emailed Noah finds the other campaign his reply may be filed under,
    // never its own, never for someone else, and never another user's.
    const owner = { spaceId: identity.spaceId, userId: identity.userId };
    expect(
      await otherCampaignsThatEmailed(prisma, owner, ["campaign-b"], [" NOAH@example.test"], 10),
    ).toEqual(["campaign-a"]);
    expect(
      await otherCampaignsThatEmailed(prisma, owner, ["campaign-a"], ["noah@example.test"], 10),
    ).toEqual([]);
    expect(
      await otherCampaignsThatEmailed(prisma, owner, ["campaign-b"], ["ada@example.test"], 10),
    ).toEqual([]);
    expect(
      await otherCampaignsThatEmailed(
        prisma,
        { ...owner, userId: "someone-else" },
        ["campaign-b"],
        ["noah@example.test"],
        10,
      ),
    ).toEqual([]);
    // Which of these people a confirmed send of this user from these campaigns emailed.
    expect([
      ...(await confirmedSendRecipients(
        prisma,
        owner,
        ["campaign-a"],
        ["noah@example.test", "ada@example.test"],
      )),
    ]).toEqual(["noah@example.test"]);
    expect(
      (await confirmedSendRecipients(prisma, owner, ["campaign-b"], ["noah@example.test"])).size,
    ).toBe(0);
    expect(
      (
        await confirmedSendRecipients(
          prisma,
          { ...owner, userId: "someone-else" },
          ["campaign-a"],
          ["noah@example.test"],
        )
      ).size,
    ).toBe(0);
    // A reply in another campaign this user created is the role's when the role emailed the sender.
    const tag = `${Date.now()}`;
    const server = await prisma.mcpServer.create({
      data: {
        id: `mail-${tag}`,
        spaceId: identity.spaceId,
        userId: identity.userId,
        slug: `mail-${tag}`,
        name: "mail",
        transport: "streamable_http",
      },
    });
    const roleX = await prisma.$transaction(async (tx) => {
      const role = await tx.recruitingRole.create({
        data: {
          spaceId: identity.spaceId,
          userId: identity.userId,
          sourceThreadId: identity.threadId,
          title: "Role X",
          revision: 1,
          currentRevisionId: `role-x-${tag}`,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: role.currentRevisionId,
          roleId: role.id,
          revision: 1,
          sourceRefs: [],
          criteria: [],
          preferences: [],
          definitionQuestions: [],
        },
      });
      return role;
    });
    await createRoleCampaign(
      prisma,
      {
        key: roleCampaignKey(server.id, roleX.id),
        spaceId: identity.spaceId,
        userId: identity.userId,
        roleId: roleX.id,
        mcpServerId: server.id,
        runId: earlier.effect.runId,
        link: "own",
      },
      { campaignId: "campaign-a", leads: {} },
    );
    // A role-less one-off campaign from before role campaigns had their own table.
    await prisma.externalEffect.create({
      data: {
        spaceId: identity.spaceId,
        runId: earlier.effect.runId,
        kind: "instantly_role_campaign",
        idempotencyKey: `instantly-direct-campaign:${server.id}:campaign-c`,
        status: "completed",
        request: { serverId: server.id, direct: true },
        result: { campaignId: "campaign-c", eaccount: "Me@Example.test" },
      },
    });
    const reply = {
      serverId: server.id,
      roleId: roleX.id,
      threadId: identity.threadId,
      campaignId: "campaign-c",
      senders: ["Noah@example.test"],
    };
    expect(await roleRepliesCampaignMailbox(prisma, owner, reply)).toBe("me@example.test");
    expect(
      await roleRepliesCampaignMailbox(prisma, owner, { ...reply, senders: ["ada@example.test"] }),
    ).toBeNull();
    expect(
      await roleRepliesCampaignMailbox(prisma, owner, { ...reply, roleId: "another-role" }),
    ).toBeNull();
    expect(
      await roleRepliesCampaignMailbox(prisma, { ...owner, userId: "someone-else" }, reply),
    ).toBeNull();
    // The same campaign sending its own people again is not a second first email.
    expect(
      (await earlierConfirmedSends(prisma, identity.spaceId, "campaign-a", ["noah@example.test"]))
        .size,
    ).toBe(0);
    // A send the mail service refused left no receipt, though its result names the people.
    await prisma.externalEffect.update({
      where: { id: earlier.effect.id },
      data: {
        result: {
          error: "refused",
          structuredContent: {
            result: { campaignId: "campaign-a", recipients: ["noah@example.test"] },
          },
        },
      },
    });
    expect(
      (await earlierConfirmedSends(prisma, identity.spaceId, "campaign-b", ["noah@example.test"]))
        .size,
    ).toBe(0);
  });
  it("joins an original human decision to its edited provider receipt after the effect moves to the answering run", async () => {
    const f = await fixture(false, identity.botId, randomUUID());
    const { threadId, userId, spaceId } = identity;
    await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, { threadId, title: "Receipt verification" }),
    );
    const finalBody = "Please send only your preferred contact.";
    expect(
      await answerRunInput(prisma, {
        ...f.input,
        answer: { action: "send", body: finalBody, cc: [] },
      }),
    ).toBeTruthy();
    const completed = await prisma.run.create({
      data: {
        userId,
        spaceId,
        threadId,
        botId: identity.botId,
        status: "completed",
        trigger: "user",
      },
    });
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: {
        runId: completed.id,
        status: "completed",
        result: { status: "sent_recorded" },
      },
    });
    const withdrawn = await fixture(false, identity.botId, randomUUID());
    const correction = await createThreadMessage(prisma, {
      threadId,
      role: "user",
      blocks: [{ kind: "text", text: "Only ask for a phone number." }],
    });
    await prisma.externalEffect.update({
      where: { id: withdrawn.effect.id },
      data: {
        status: "failed",
        result: { dispatched: false, cardConfirmation: { closed: true, messageId: correction.id } },
      },
    });
    const denied = await fixture(false, identity.botId, randomUUID());
    await prisma.externalEffect.update({
      where: { id: denied.effect.id },
      data: { status: "denied" },
    });
    const filter = { recipient: "CANDIDATE@example.test" };
    for (const scope of [
      { userId, spaceId },
      { userId, spaceId, threadId },
    ]) {
      const result = await recruitingSendReceipts(prisma, scope, filter);
      const role = result.receipts.find((r) => r.effectId === denied.effect.id)!.roleId;
      expect(await recruitingSendReceipts(prisma, scope, { ...filter, roleId: `role-${role}` })).toEqual(result);
      expect(result.receipts.find((r) => r.effectId === withdrawn.effect.id)).toMatchObject({
        approved: null,
        closedByRecruiterMessageId: correction.id,
        dispatched: false,
        provider: null,
      });
      expect(result.receipts.find((r) => r.effectId === denied.effect.id)).toMatchObject({
        replyStatus: "discarded",
        dispatched: false,
        provider: null,
      });
      expect(result.receipts.find((r) => r.effectId === f.effect.id)).toMatchObject({
        approved: true,
        closedByRecruiterMessageId: null,
        cardDraft: { body: finalBody },
        provider: { status: "sent", body: finalBody },
      });
    }
    const exact = await recruitingSendReceipts(
      prisma,
      { userId, spaceId, threadId },
      { effectId: f.effect.id },
    );
    expect(exact.receipts).toEqual([
      expect.objectContaining({
        effectId: f.effect.id,
        cardMessageId: f.input.messageId,
        approved: true,
        dispatched: true,
        replyStatus: "sent",
      }),
    ]);
    expect(
      (
        await recruitingSendReceipts(
          prisma,
          { userId: "other", spaceId, threadId },
          { effectId: f.effect.id },
        )
      ).receipts,
    ).toEqual([]);
    expect(
      (await recruitingSendReceipts(prisma, { userId, spaceId, threadId: "other-role" }, filter))
        .receipts,
    ).toEqual([]);
    expect(
      (await recruitingSendReceipts(prisma, { userId: "another", spaceId }, filter)).receipts,
    ).toEqual([]);
  });
  function sentOriginal(
    source: {id: string; name: string},
    mail: {messageId: string; threadId: string; from: string; to: string; subject: string; sentAt: string},
    body: string,
  ) {
    return {
      id: `${source.id}:${mail.messageId}`, sourceId: source.id, sourceName: source.name,
      providerMessageId: mail.messageId, providerThreadId: mail.threadId, sender: mail.from,
      eaccount: mail.from, recipients: [mail.to], subject: mail.subject, body, date: mail.sentAt,
      direction: "sent" as const, snippet: false, savedRead: null, url: null,
    };
  }
  it("keeps test-send confirmation, denial and provider acknowledgment separate from candidate delivery", async () => {
    const { threadId, userId, spaceId } = identity;
    const owner = { userId, spaceId };
    const f = await fixture(false, identity.botId, randomUUID());
    const { role } = await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, { threadId, title: "Preview receipts" }),
    );
    const to = ["preview@example.test", "second-preview@example.test"];
    const from = "sender@example.test";
    const email = { step: 1, subject: "[Test] Hello", html: "<p>Hi Sam</p>" };
    const emails = [email, { ...email, step: 2, html: "<p>Follow up</p>" }, { ...email, step: 3, html: "<p>Last</p>" }];
    const request = { role_id: role.id, to, test: { from, emails } };
    const kind = "instantly__team-mail__send_test_email";
    const card = async (record: typeof f, args: Prisma.InputJsonValue = request) => {
      await prisma.message.update({ where: { id: record.message.id }, data: { blocks: [{
        kind: "ask", text: "Send test?", approvalEffectId: record.effect.id, toolCallId: "test",
        reviewedEmails: emails.map(({ step, subject, html }) => ({ from, to, step, subject, body: html })),
        status: "pending", actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Cancel" }],
      }] } });
      await prisma.externalEffect.update({ where: { id: record.effect.id }, data: { kind, request: args, result: {} } });
    };
    await card(f);
    const read = async (recipient: string, scope: typeof owner & { threadId?: string } = owner, roleId = role.id) =>
      (await recruitingSendReceipts(prisma, scope, { roleId, recipient })).receipts;
    const recipient = to[1]!.toUpperCase();
    expect(await read(recipient)).toMatchObject([{
      effectId: f.effect.id, kind: "test", approved: null, testStatus: "awaiting_confirmation", provider: null,
    }]);
    expect(await answerRunInput(prisma, { ...f.input, answer: "allow" })).toBeTruthy();
    expect(await read(recipient)).toMatchObject([{
      approved: true, testStatus: "confirmed_pending", effectStatus: "approved", provider: null,
    }]);
    const sent = ["Hi Sam", "Follow up", "Last"].map((body, i) => ({ step: i + 1, subject: email.subject, body }));
    const receipt = { from, to, sent };
    const structuredContent = { source: "local_native_instantly_rest", result: receipt };
    const finish = (result: Prisma.InputJsonValue, status = "completed") =>
      prisma.externalEffect.update({ where: { id: f.effect.id }, data: { status, result } });
    for (const result of [
      {}, { structuredContent: { ...structuredContent, source: "unrelated" } },
      { structuredContent: { ...structuredContent, result: { ...receipt, sent: [] } } },
      { structuredContent: { ...structuredContent, result: { ...receipt, from: "wrong@example.test" } } },
      { structuredContent: { ...structuredContent, result: { ...receipt, sent: [{ ...sent[0], body: "Other" }] } } },
      { structuredContent, isError: true },
      { structuredContent, dispatched: false },
    ]) {
      await finish(result);
      expect(await read(recipient)).toMatchObject([{ testStatus: "unknown", provider: null }]);
    }
    const mismatch = "other-preview@example.test";
    await finish({ structuredContent: { ...structuredContent, result: { ...receipt, to: [mismatch] } } });
    for (const address of [recipient, mismatch])
      expect(await read(address)).toMatchObject([{ testStatus: "unknown", provider: null }]);
    await finish({ structuredContent }, "failed");
    expect(await read(recipient)).toMatchObject([{ testStatus: "failed", provider: null }]);
    await finish({ structuredContent }, "uncertain");
    expect(await read(recipient)).toMatchObject([{ testStatus: "unknown", provider: null }]);
    const failed = { from, to, sent: sent.slice(0, 1), unknown: [], notSent: sent.slice(1) };
    const timeout = { ...failed, unknown: sent.slice(1, 2), notSent: sent.slice(2) };
    const failure = (result: Prisma.InputJsonValue, uncertain = false) => ({
      error: uncertain ? "Timeout" : "Rejected", ...(uncertain ? { uncertain: true } : {}),
      structuredContent: { ...structuredContent, result },
    });
    await finish(failure(failed), "failed");
    expect(await read(recipient)).toMatchObject([{ testStatus: "failed", provider: failed }]);
    await finish(failure(timeout, true), "uncertain");
    expect(await read(recipient, { ...owner, threadId })).toMatchObject([{ testStatus: "unknown", provider: timeout }]);
    expect(await confirmedSendRecipients(prisma, owner, ["preview"], to)).toEqual(new Set());
    for (const invalid of [
      failure(timeout), failure(failed, true), { ...failure(timeout, true), error: " " },
      failure({ ...timeout, unknown: sent.slice(1), notSent: [] }, true),
      failure({ ...timeout, notSent: [] }, true),
      failure({ ...timeout, unknown: timeout.sent }, true),
      failure({ ...timeout, unknown: timeout.notSent, notSent: timeout.unknown }, true),
      failure({ ...timeout, to: [mismatch] }, true),
      failure({ ...timeout, sent: [{ ...sent[0], body: "Other" }] }, true),
      { ...failure(timeout, true), structuredContent: { source: "other", result: timeout } },
    ]) {
      await finish(invalid, "uncertain");
      expect(await read(recipient)).toMatchObject([{ testStatus: "unknown", provider: null }]);
    }
    for (const invalid of [failure(timeout), failure({ ...failed, sent, notSent: [] }), failure(failed, true)]) {
      await finish(invalid, "failed");
      expect(await read(recipient)).toMatchObject([{ testStatus: "failed", provider: null }]);
    }
    await finish({ structuredContent });
    for (const scope of [owner, { ...owner, threadId }])
      expect(await read(recipient, scope)).toMatchObject([{
        roleId: role.id, kind: "test", approved: true, testStatus: "provider_acknowledged", provider: receipt,
      }]);
    expect(await confirmedSendRecipients(prisma, owner, ["preview"], to)).toEqual(new Set());
    expect(await read(mismatch)).toEqual([]);
    expect(await read(recipient, owner, randomUUID())).toEqual([]);
    expect(await read(recipient, { ...owner, threadId: randomUUID() })).toEqual([]);
    expect(await read(recipient, { ...owner, userId: randomUUID() })).toEqual([]);
    expect(await read(recipient, { ...owner, spaceId: randomUUID() })).toEqual([]);
    // A replacement request and result can match each other without matching the approved card.
    await prisma.externalEffect.update({ where: { id: f.effect.id }, data: {
      request: { ...request, to: [mismatch] },
      result: { structuredContent: { ...structuredContent, result: { ...receipt, to: [mismatch] } } },
    } });
    expect(await read(mismatch)).toMatchObject([{ testStatus: "unknown", provider: null }]);
    await finish(failure({ ...timeout, to: [mismatch] }, true), "uncertain");
    expect(await read(mismatch)).toMatchObject([{ testStatus: "unknown", provider: null }]);
    await prisma.externalEffect.update({ where: { id: f.effect.id }, data: {
      request: { ...request, role_id: randomUUID() },
    } });
    expect(await read(recipient)).toEqual([]);

    const denied = await fixture(false, identity.botId, randomUUID());
    await card(denied, { to, test: request.test });
    expect(await answerRunInput(prisma, { ...denied.input, answer: "deny" })).toBeTruthy();
    const decision = await prisma.sessionInput.findFirstOrThrow({
      where: { kind: "cardAnswer", payload: { path: ["effectId"], equals: denied.effect.id } },
    });
    expect(decision.payload).toMatchObject({ approved: false, cancellationShownOnCard: true });
    expect(await read(recipient)).toMatchObject([{
      effectId: denied.effect.id, approved: false, testStatus: "denied", provider: null,
    }]);
  });

  it("reads direct Gmail decisions and individual delivery receipts once from their original approved card", async () => {
    const f = await fixture(false, identity.botId, randomUUID());
    const { threadId, userId, spaceId } = identity;
    const { role } = await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, { threadId, title: "Direct send receipt" }),
    );
    const mailbox = "owner@example.test";
    const to = "first-direct@example.test";
    const second = "unconfirmed-direct@example.test";
    const email = { to: [to], subject: "Hello", body: "An introduction." };
    const other = { ...email, to: [second] };
    const request = { mailbox, emails: [email, other], notSent: [] };
    const server = await prisma.mcpServer.create({ data: {
      userId, spaceId, name: "Role mailbox", slug: `role-mail-${randomUUID()}`,
      endpoint: GMAIL_MCP_ENDPOINT, transport: "streamable_http",
    } });
    const kind = `mcp__${server.slug}__send_message`;
    await prisma.message.update({ where: { id: f.message.id }, data: { blocks: [{
      kind: "ask", text: "Send these emails?", approvalEffectId: f.effect.id, toolCallId: "direct",
      status: "pending", actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Discard" }],
    }] } });
    await prisma.externalEffect.update({ where: { id: f.effect.id }, data: {
      kind, request, result: { gmailSend: true },
    } });
    const read = (recipient: string, scope: { spaceId: string; userId: string; threadId?: string } = { userId, spaceId }) =>
      recruitingSendReceipts(prisma, scope, { roleId: role.id, recipient });
    expect((await read(to)).receipts).toMatchObject([{
      kind: "gmail", approved: null, emails: [{ to, status: "pending", provider: null }],
    }]);
    expect(await answerRunInput(prisma, { ...f.input, answer: "allow" })).toBeTruthy();
    const provider = {
      sent: true, from: mailbox, to, subject: email.subject, threadId: "gmail-thread",
      messageId: "gmail-message", sentAt: "2026-12-02T00:01:00Z",
    };
    await projectRecruitingInboxMessages(prisma, f.actor, {
      roleId: role.id, observedAt: new Date(),
      emails: [sentOriginal(server, provider, email.body)],
    });
    await prisma.externalEffect.create({ data: {
      spaceId, runId: f.run.id, kind, idempotencyKey: randomUUID(), status: "completed", request: email,
      result: { structuredContent: provider },
    } });
    await prisma.externalEffect.update({ where: { id: f.effect.id }, data: {
      status: "uncertain",
      result: { emails: [{ to, status: "sent", result: { structuredContent: provider } }, { to: second, status: "unknown" }] },
    } });
    for (const scope of [{ spaceId, userId }, { spaceId, userId, threadId }]) {
      expect((await read(to.toUpperCase(), scope)).receipts).toMatchObject([{
        kind: "gmail", effectId: f.effect.id, approved: true, emails: [{
          to, subject: email.subject, body: email.body, status: "sent", provider: { sourceId: server.id, messageId: provider.messageId, sentAt: provider.sentAt },
        }],
      }]);
    }
    expect((await read(second)).receipts).toMatchObject([{ emails: [{ to: second, status: "unknown", provider: null }] }]);
    expect((await read("absent@example.test")).receipts).toEqual([]);
    expect((await read(to, { spaceId, userId, threadId: "another-role" })).receipts).toEqual([]);
    expect((await read(to, { spaceId, userId: "another" })).receipts).toEqual([]);
    // A provider result for another recipient cannot verify the card’s intended delivery.
    await prisma.externalEffect.update({ where: { id: f.effect.id }, data: {
      result: { emails: [{ to, status: "sent", result: { structuredContent: { ...provider, to: second } } }] },
    } });
    expect((await read(to)).receipts).toMatchObject([{ emails: [{ to, status: "unknown", provider: null }] }]);
    await prisma.externalEffect.update({ where: { id: f.effect.id }, data: { kind: "mcp__calendar__create_event" } });
    expect((await read(to)).receipts).toEqual([]);
  });
  it("reads the approved Kruit Gmail batches and their original deliveries once, within the owning conversation", async () => {
    const { userId, spaceId, botId } = identity;
    const owner = { userId, spaceId };
    const groupId = recruitingGlobalGroupId(owner);
    await prisma.chatGroup.upsert({
      where: { id: groupId }, create: { id: groupId, ...owner, name: "Kruit" }, update: {},
    });
    const home = await prisma.thread.upsert({
      where: { groupId }, create: { groupId, ...owner }, update: {},
    });
    const server = await prisma.mcpServer.create({ data: {
      ...owner, name: "Recruiter Gmail", slug: `sender-${randomUUID()}`,
      endpoint: GMAIL_MCP_ENDPOINT, transport: "streamable_http",
    } });
    const mailbox = "hiring@example.test";
    const kind = `mcp__${server.slug}__send_message`;
    const recipients = Array.from({ length: 13 }, (_, i) => `global-${i}@example.test`);
    const effectIds: string[] = [];
    const expected = [];
    for (const batch of [recipients.slice(0, 10), recipients.slice(10)]) {
      const f = await fixture(false, botId, randomUUID(), home.id);
      const drafts = batch.map(to => ({ to: [to], subject: "Introduction", body: "Hello" }));
      await prisma.externalEffect.update({ where: { id: f.effect.id }, data: {
        kind, request: { mailbox, emails: drafts, notSent: [] }, result: { gmailSend: true },
      } });
      await prisma.message.update({ where: { id: f.message.id }, data: { blocks: [{
        kind: "ask", text: "Send?", status: "pending", approvalEffectId: f.effect.id,
        toolCallId: randomUUID(), actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Discard" }],
      }] } });
      expect(await answerRunInput(prisma, { ...f.input, answer: "allow" })).toBe(true);
      const outcomes = [];
      for (const draft of drafts) {
        const to = draft.to[0]!;
        const provider = { sent: true, to, from: mailbox, subject: draft.subject,
          threadId: randomUUID(), messageId: randomUUID(), sentAt: new Date().toISOString() };
        const result = { structuredContent: provider };
        outcomes.push({ to, status: "sent", result });
        expected.push({ to, sourceId: server.id, messageId: provider.messageId, threadId: provider.threadId });
        await prisma.externalEffect.create({ data: {
          spaceId, runId: f.run.id, kind, idempotencyKey: randomUUID(), status: "completed", request: draft, result,
        } });
        await projectRecruitingInboxMessages(prisma, f.actor, {
          conversationId: home.id, observedAt: new Date(),
          emails: [sentOriginal(server, provider, draft.body)],
        });
      }
      effectIds.push(f.effect.id);
      await prisma.externalEffect.update({ where: { id: f.effect.id }, data: {
        status: "completed", result: { emails: outcomes },
      } });
    }
    const read = (scope: { userId: string; spaceId: string; threadId?: string }, filter = {}) =>
      recruitingSendReceipts(prisma, scope, filter);
    for (const scope of [owner, { ...owner, threadId: home.id }]) {
      const { receipts } = await read(scope);
      const cards = receipts.filter(row => effectIds.includes(row.effectId));
      expect(cards.map(row => row.effectId).sort()).toEqual([...effectIds].sort());
      expect(cards).toMatchObject(Array.from({length: 2}, () => ({
        kind: "gmail", approved: true, role: null, roleId: null, threadId: home.id,
      })));
      const emails = cards.flatMap(row => row.kind === "gmail" ? row.emails : []);
      expect(emails).toHaveLength(13);
      for (const { to, ...original } of expected)
        expect(emails.find(email => email.to === to)).toMatchObject({ status: "sent", provider: original });
    }
    const first = expected[0]!;
    const { receipts } = await read({ ...owner, threadId: home.id }, { recipient: first.to });
    const card = receipts.find(row => row.kind === "gmail");
    const link = card?.kind === "gmail" && card.emails[0]?.provider?.inboxUrl;
    expect(link).toBeTruthy();
    const params = new URL(String(link), "https://product.example.test").searchParams;
    const anchor = { roleId: params.get("role")!, key: params.get("mailThread")!, emailId: params.get("mailMessage")! };
    expect(anchor).toEqual({
      roleId: home.id, key: inboxThreadKey({ sourceId: server.id, organizationId: null, mailbox, threadId: first.threadId }), emailId: first.messageId,
    });
    const open = (scope: typeof owner, thread: typeof anchor) =>
      readGlobalRecruitingInbox(prisma, { ...scope, email:"recruiter@example.test", isDeploymentOwner:false }, { thread, limit: 10 });
    expect((await open(owner, anchor)).items.map(row => row.email.providerMessageId)).toEqual([first.messageId]);
    for (const other of [{ ...anchor, roleId: identity.threadId }, { ...anchor, emailId: expected[1]!.messageId }]) {
      expect((await open(owner, other)).items).toEqual([]);
    }
    expect((await open({ ...owner, userId: randomUUID() }, anchor)).items).toEqual([]);
    const filter = { recipient: first.to };
    expect((await read(owner, filter)).receipts).toMatchObject([{kind: "gmail", emails: [{to: first.to}]}]);
    expect((await read(owner, {...filter, roleId: "another-role"})).receipts).toEqual([]);
    expect((await read({...owner, threadId: identity.threadId}, filter)).receipts).toEqual([]);
    expect((await read({...owner, userId: randomUUID()}, filter)).receipts).toEqual([]);
    await prisma.recruitingInboxMessage.updateMany({
      where: {threadId: home.id, email: {path: ["providerMessageId"], equals: first.messageId}},
      data: {threadId: identity.threadId},
    });
    expect((await read(owner, filter)).receipts).toMatchObject([{
      approved: true, emails: [{status: "unknown", provider: null}],
    }]);
    await prisma.event.deleteMany({ where: {
      threadId: home.id, type: "effect.approval.answered",
      payload: { path: ["effectId"], equals: effectIds[0]! },
    } });
    expect((await read(owner, { recipient: expected[1]!.to })).receipts).toMatchObject([{
      approved: null, emails: [{status: "unknown", provider: null}],
    }]);
  });
  it("reads the batch card, its human approval, and the provider outcome for each first-contact recipient", async () => {
    const f = await fixture(false, identity.botId, randomUUID());
    const { threadId, userId, spaceId } = identity;
    const { role } = await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, {
        threadId,
        title: "Batch receipt verification",
      }),
    );
    const recipients = Array.from({ length: 10 }, (_, index) => `batch-${index}@example.test`);
    const call = "toolu_batch_send";
    await prisma.message.update({
      where: { id: f.message.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Confirm first emails",
            detail: "10 first emails",
            toolCallId: call,
            approvalEffectId: f.effect.id,
            status: "pending",
            actions: [
              { id: "allow", label: "Send" },
              { id: "deny", label: "Cancel" },
            ],
          },
        ],
      },
    });
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: {
        kind: "instantly__instantly__activate_campaign",
        request: {},
        result: {
          instantlyActivationShown: { recipients: recipients.map((email) => ({ email })) },
        },
      },
    });
    const pending = await recruitingSendReceipts(
      prisma,
      { userId, spaceId },
      { recipient: recipients[2] },
    );
    expect(pending.receipts[0]).toMatchObject({
      effectId: f.effect.id,
      approved: null,
      provider: null,
    });
    const question = await createThreadMessage(prisma, {
      threadId,
      role: "user",
      blocks: [{ kind: "text", text: "How long does hiring take?" }],
    });
    const side = await prisma.$transaction((tx) =>
      submitConversationInput(
        tx,
        { spaceId, userId, threadId, botId: identity.botId },
        {
          kind: "message",
          trigger: "user",
          messageId: question.id,
          payload: { text: "How long does hiring take?" },
        },
      ),
    );
    const frame = randomUUID();
    await prisma.sessionInput.update({
      where: { id: side.inputId },
      data: { operationId: f.input.runId, piEntryId: frame, deliveredAt: new Date() },
    });
    await createThreadMessage(prisma, {
      threadId,
      role: "bot",
      botId: identity.botId,
      runId: f.input.runId,
      piEntryId: frame,
      replyToMessageId: question.id,
      clientNonce: `approval-question:${f.effect.id}:${side.inputId}`,
      blocks: [{ kind: "text", text: "About eight weeks." }],
    });
    expect(await answerRunInput(prisma, { ...f.input, answer: "allow" })).toBeTruthy();
    const provider = {
      campaignId: randomUUID(),
      recipients,
      delivery: "partially_sent",
      emailed: recipients.slice(0, 8),
      emailedAt: { [recipients[0]!]: "2026-12-01T16:19:35.416Z" },
      notEmailedYet: [recipients[8]!],
      unconfirmed: [recipients[9]!],
      sendingMailbox: ["sender@example.test"],
    };
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: {
        status: "completed",
        result: { structuredContent: { result: provider } },
      },
    });
    for (const scope of [
      { userId, spaceId },
      { userId, spaceId, threadId },
    ]) {
      const response = await recruitingSendReceipts(prisma, scope, {
        roleId: role.id,
        recipient: recipients[9]!.toUpperCase(),
      });
      expect(response.receipts).toHaveLength(1);
      expect(response.receipts[0]).toMatchObject({
        kind: "campaign",
        questionsWhilePending: [
          {
            messageId: question.id,
            question: "How long does hiring take?",
            askedAt: expect.any(String),
            answeredAt: expect.any(String),
          },
        ],
        effectId: f.effect.id,
        toolCallId: call,
        approved: true,
        decidedBy: "recruiter",
        campaignId: provider.campaignId,
        provider,
      });
    }
    expect(
      (
        await recruitingSendReceipts(
          prisma,
          { userId, spaceId },
          { recipient: "absent@example.test" },
        )
      ).receipts,
    ).toEqual([]);
    expect(
      (
        await recruitingSendReceipts(
          prisma,
          { userId, spaceId, threadId: "other" },
          { recipient: recipients[0] },
        )
      ).receipts,
    ).toEqual([]);
  });
  it("keeps a send made under the recruiter's don't-ask-again choice approved after the provider's result replaces the effect's", async () => {
    const f = await fixture(false, identity.botId, randomUUID());
    const { threadId, userId, spaceId } = identity;
    const { role } = await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, { threadId, title: "Standing send receipt" }),
    );
    const rule = await prisma.actionApprovalRule.create({
      data: { spaceId, createdByUserId: userId, effect: "always_allow", matchKind: "role_send", matchValue: `${threadId}:first_email` },
    });
    const recipient = "standing@example.test";
    await prisma.message.update({
      where: { id: f.message.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Sent without asking, as you chose for this role",
            toolCallId: "toolu_standing_send",
            approvalEffectId: f.effect.id,
            standingSend: "first_email",
            status: "answered",
            answer: "always",
            actions: [
              { id: "allow", label: "Send" },
              { id: "always", label: "Send, and don't ask again for this role" },
              { id: "deny", label: "Cancel" },
            ],
          },
        ],
      },
    });
    const provider = { campaignId: randomUUID(), recipients: [recipient], delivery: "queued" };
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: {
        kind: "instantly__instantly__activate_campaign",
        request: {},
        status: "completed",
        result: { structuredContent: { result: provider } },
      },
    });
    const { receipts } = await recruitingSendReceipts(prisma, { userId, spaceId }, { roleId: role.id, recipient });
    expect(receipts[0]).toMatchObject({
      effectId: f.effect.id,
      approved: true,
      decidedBy: "recruiter",
      standingApproval: { ruleId: rule.id },
    });
    await prisma.actionApprovalRule.delete({ where: { id: rule.id } });
  });
  it("opens only the exact original from a historical Gmail card in this role and mailbox", async () => {
    const f = await fixture(false, identity.botId, randomUUID());
    const { userId, spaceId, threadId } = identity;
    const { role } = await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, {
        threadId,
        title: "Gmail source check",
      }),
    );
    const roleId = role.id;
    const sourceId = `gmail-${randomUUID()}`;
    const revision = "provider-account-one";
    await prisma.connection.create({
      data: {
        id: sourceId,
        userId,
        spaceId,
        provider: "gmail",
        connectorId: "composio",
        providerRef: revision,
        displayName: "Gmail",
        status: "connected",
      },
    });
    const gmailThread = "provider-thread";
    const message = "same-provider-message";
    const from = "sender@example.test";
    const draft: MailReply = {
      from,
      to: ["candidate@example.test"],
      cc: [],
      bcc: [],
      subject: "Interview",
      body: "Reviewed draft",
      inReplyTo: {
        sourceId,
        emailId: message,
        threadId: gmailThread,
        subject: "Interview",
        sender: "candidate@example.test",
      },
      status: "needs_approval",
      sentAt: null,
    };
    const request = boundDirectApprovalRequest(
      {
        connectorId: "composio",
        resourceId: sourceId,
        resourceRevision: revision,
        toolName: "GMAIL_REPLY_TO_THREAD",
      },
      { thread_id: gmailThread },
      "__rakazoCatalogTool",
    );
    const card = { effectId: f.effect.id, request, draft };
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: {
        request: request as Prisma.InputJsonValue,
        result: { mailReplyApproval: draft } as Prisma.InputJsonValue,
      },
    });
    const email = {
      id: [sourceId, message].join(":"),
      sourceId,
      sourceName: "Gmail",
      providerMessageId: message,
      providerThreadId: gmailThread,
      eaccount: from,
      savedRead: null,
      direction: "received" as const,
      subject: "Interview",
      sender: "candidate@example.test",
      recipients: [from],
      body: "Tuesday after 3.",
      snippet: false,
      date: new Date().toISOString(),
      url: null,
    };
    const scope = { userId, spaceId, roleId, threadId };
    expect((await readGmailOriginals(prisma, f.actor, [card])).size).toBe(0);
    await expect(
      recordRoleGmailOriginal(prisma, { ...scope, threadId: "unrelated-thread" }, revision, email),
    ).rejects.toThrow();
    await expect(
      recordRoleGmailOriginal(prisma, scope, "different-connection", email),
    ).rejects.toThrow();
    await recordRoleGmailOriginal(prisma, scope, revision, email);
    // A later message shares the connector, mailbox, thread, and subject.
    const newer = "later-message-in-the-same-thread";
    await recordRoleGmailOriginal(prisma, scope, revision, {
      ...email,
      id: [sourceId, newer].join(":"),
      providerMessageId: newer,
      date: new Date(Date.now() + 1).toISOString(),
      body: "This is a different message.",
    });
    const otherThread = await prisma.thread.create({
      data: { userId, spaceId, botId: await secondAgent() },
    });
    const otherRole = await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, {
        threadId: otherThread.id,
        title: "Second Gmail role",
      }),
    );
    await expect(
      recordRoleGmailOriginal(
        prisma,
        { ...scope, roleId: otherRole.role.id, threadId: otherThread.id },
        revision,
        email,
      ),
    ).rejects.toThrow();
    await recordRoleGmailOriginal(prisma, scope, revision, {
      ...email,
      body: "Tue",
      snippet: true,
    });
    await expect(
      recordRoleGmailOriginal(
        prisma,
        { ...scope, roleId: otherRole.role.id, threadId: otherThread.id },
        revision,
        { ...email, id: "new-message", providerMessageId: "unindexed-incoming" },
      ),
    ).rejects.toThrow();
    const [projected] = await projectMailReplyCards(prisma, f.actor, [
      {
        id: f.message.id,
        runId: f.run.id,
        blocks: [
          MessageBlockSchema.parse({
            kind: "ask",
            status: "pending",
            text: "Review",
            approvalEffectId: f.effect.id,
            actions: [
              { id: "allow", label: "Send" },
              { id: "deny", label: "Discard" },
            ],
            mailReply: draft,
          }),
        ],
      },
    ]);
    const shown = projected?.blocks[0];
    expect(shown?.kind === "ask" && shown.mailReply?.inReplyTo).toMatchObject({
      roleId,
      emailId: message,
      inboxKey: JSON.stringify([sourceId, null, from, gmailThread]),
      receivedContent: { text: email.body, isSnippet: false },
    });
    const page = await readGlobalRecruitingInbox(prisma, f.actor, {
      limit: 50,
      thread: {
        roleId,
        key: JSON.stringify([sourceId, null, from, gmailThread]),
        emailId: message,
      },
    });
    expect(page.items.map((i) => i.email?.body)).toEqual([email.body]);
    for (const changed of [
      { ...draft, from: "another@example.test" },
      {
        ...draft,
        inReplyTo: { ...draft.inReplyTo, emailId: "different-message" },
      },
      { ...draft, inReplyTo: { ...draft.inReplyTo, roleId: "other-role" } },
      { ...draft, inReplyTo: { ...draft.inReplyTo, emailId: newer } },
    ])
      expect((await readGmailOriginals(prisma, f.actor, [{ ...card, draft: changed }])).size).toBe(
        0,
      );
    expect(
      (await readGmailOriginals(prisma, { ...f.actor, userId: "unrelated-user" }, [card])).size,
    ).toBe(0);
    await prisma.connection.update({
      where: { id: sourceId },
      data: { providerRef: "relinked-account" },
    });
    expect((await readGmailOriginals(prisma, f.actor, [card])).size).toBe(0);
  });
  it("publishes the exact sent message to the role inbox before the first mailbox refresh", async () => {
    const original = randomUUID();
    const f = await fixture(false, identity.botId, original);
    const { role } = await prisma.$transaction((tx) =>
      openRecruitingRoleInTransaction(tx, f.actor, {
        threadId: identity.threadId,
        title: "Sent mail",
      }),
    );
    const blocks = MessageBlockSchema.array().parse(f.message.blocks);
    const block = blocks[0];
    if (block?.kind !== "ask" || !block.mailReply)
      throw new Error("Expected reply card");
    const draft = block.mailReply;
    const key = inboxThreadKey({
      sourceId: draft.inReplyTo.sourceId,
      organizationId: null,
      mailbox: draft.from!,
      threadId: draft.inReplyTo.threadId!,
    });
    draft.inReplyTo.roleId = role.id;
    draft.inReplyTo.inboxKey = key;
    await prisma.message.update({
      where: { id: f.message.id },
      data: { blocks },
    });
    const emailId = randomUUID();
    await prisma.externalEffect.update({
      where: { id: f.effect.id },
      data: {
        status: "completed",
        result: {
          status: "sent_recorded",
          receipt: {
            emailId,
            threadId: draft.inReplyTo.threadId,
            replyToEmailId: original,
          },
        },
      },
    });
    const query = (id: string) =>
      readGlobalRecruitingInbox(prisma, f.actor, {
        thread: { roleId: role.id, key, emailId: id },
        limit: 1,
      });
    expect((await query(emailId)).items).toHaveLength(0);
    await Promise.all([
      publishMailReplyCard(prisma, f.actor, f.effect.id),
      publishMailReplyCard(prisma, f.actor, f.effect.id),
    ]);
    expect((await query(emailId)).items.map((row) => row.email)).toMatchObject([
      {
        providerMessageId: emailId,
        direction: "sent",
        recipients: draft.to,
        body: draft.body,
      },
    ]);
    expect((await query(original)).items).toHaveLength(0);
  });
});
