import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GMAIL_MCP_ENDPOINT, INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import type { RecruitingCorrespondence } from "@rakazo/contracts";
import {
  createDb,
  releaseSessionLease,
  recruitingGlobalGroupId,
  type SessionLease,
} from "@rakazo/db";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, listSubagents } from "@anthropic-ai/claude-agent-sdk";
import {
  candidateCorrespondenceAgent,
  candidateCorrespondenceHooks,
} from "./claude-candidate-correspondence.js";
import { admitCandidateArrival } from "../candidate-mail-arrival.js";
import { claudeTranscript } from "./claude-transcript.js";
import { projectRecruitingInboxMessages } from "@rakazo/db";
import { acquireSessionLease, ensureConversationSession } from "@rakazo/db";
import {
  bindCandidateOriginal,
  bindStartedCandidateAgent,
  candidateNativeInstruction,
  claimCandidateNativeCall,
  recordCandidateNativeReceipt,
  recordSentCandidateConversations,
  recordCampaignCandidateConversations,
} from "@rakazo/db";

const url = process.env.INBOX_TEST_DATABASE_URL;
(url ? describe.sequential : describe.skip)("native candidate correspondence in one role", () => {
  const { prisma: db, pool } = createDb(url!);
  const id = randomUUID(),
    owner = { userId: id, spaceId: id },
    actor = { ...owner, email: id + "@example.test", isDeploymentOwner: false };
  const botId = randomUUID(),
    roleId = randomUUID(),
    otherRole = randomUUID(),
    sourceId = randomUUID(),
    runId = randomUUID();
  const from = "recruiter@example.test",
    first = "alex@example.test",
    second = "bea@example.test",
    unselected = "pat@example.test";
  const keys: Record<string, string> = {
    [first]: "linkedin:/in/alex",
    [second]: "linkedin:/in/bea",
  };
  let sessionId: string, fence: number, batchId: string, lease: SessionLease;
  const nativeParent = randomUUID();
  const scope = () => ({ ...owner, botId, threadId: roleId, sessionId });
  const mail = (
    messageId: string,
    threadId: string,
    sender: string,
    body: string,
  ): RecruitingCorrespondence["emails"][number] => ({
    id: sourceId + ":" + messageId,
    sourceId,
    sourceName: "Gmail",
    providerThreadId: threadId,
    providerMessageId: messageId,
    eaccount: from,
    sender,
    recipients: [from],
    subject: "Availability",
    body,
    direction: "received",
    savedRead: null,
    snippet: false,
    date: "2026-01-02T00:00:00Z",
    url: null,
  });
  const inbox = async (mail: RecruitingCorrespondence["emails"][number], role = roleId) => {
    await projectRecruitingInboxMessages(db, actor, {
      roleId: role,
      observedAt: new Date(),
      emails: [mail],
    });
    return (
      await db.recruitingInboxMessage.findFirstOrThrow({
        where: {
          ...owner,
          roleId: role,
          email: { path: ["providerMessageId"], equals: mail.providerMessageId },
        },
      })
    ).id;
  };
  beforeAll(async () => {
    if (new URL(url!).hostname !== "127.0.0.1") throw Error("Requires isolated local PostgreSQL");
    await db.user.create({ data: { id, name: id, email: actor.email } });
    await db.organization.create({ data: { id, slug: id, name: id, createdAt: new Date() } });
    await db.space.create({ data: { id, organizationId: id, name: id } });
    await db.bot.create({
      data: {
        id: botId,
        ...owner,
        name: "Main",
        color: "blue",
        spawnKey: "recruiting:" + id + ":main",
      },
    });
    const group = recruitingGlobalGroupId(actor);
    await db.chatGroup.create({ data: { id: group, ...owner, name: "Kruit" } });
    await db.chatGroupMember.create({ data: { botId, groupId: group } });
    await db.thread.create({ data: { id: group, ...owner, groupId: group } });
    for (const rid of [roleId, otherRole]) {
      await db.chatGroup.create({ data: { id: rid, ...owner, name: rid } });
      await db.chatGroupMember.create({ data: { botId, groupId: rid } });
      await db.thread.create({ data: { id: rid, ...owner, groupId: rid } });
      await db.$transaction(async (tx) => {
        await tx.recruitingRole.create({
          data: {
            id: rid,
            ...owner,
            title: rid,
            revision: 1,
            currentRevisionId: rid,
            sourceThreadId: rid,
          },
        });
        await tx.recruitingRoleRevision.create({
          data: {
            id: rid,
            roleId: rid,
            revision: 1,
            criteria: [],
            preferences: [],
            sourceRefs: [],
            definitionQuestions: [],
          },
        });
        await tx.thread.update({ where: { id: rid }, data: { activeRecruitingRoleId: rid } });
      });
    }
    for (const candidateKey of Object.values(keys))
      await db.recruitingCandidate.create({ data: { roleId, candidateKey } });
    await db.run.create({
      data: { id: runId, ...owner, botId, threadId: roleId, trigger: "user", status: "running" },
    });
    await db.mcpServer.create({
      data: {
        id: sourceId,
        ...owner,
        slug: "gmail",
        name: "Gmail",
        transport: "streamable_http",
        endpoint: GMAIL_MCP_ENDPOINT,
      },
    });
    sessionId = (await ensureConversationSession(db, { ...owner, botId, threadId: roleId })).id;
    const acquired = await acquireSessionLease(db, sessionId, "test-candidate-worker");
    if (!acquired) throw Error("Missing lease");
    lease = acquired;
    fence = Number(lease.fence);
    const addresses = [first, second, unselected];
    const request = {
      mailbox: from,
      emails: addresses.map((to) => ({
        to: [to],
        subject: "First invitation",
        body: "private material for " + to,
      })),
      candidateBindings: Object.fromEntries(
        addresses.map((a) => [
          a,
          { roleId, candidateKey: keys[a] ?? "missing-person", sourceId, name: a },
        ]),
      ),
    };
    const result = {
      emails: addresses.map((to, i) =>
        to === unselected
          ? { to, status: "failed" }
          : {
              to,
              status: "sent",
              result: {
                structuredContent: {
                  sent: true,
                  from,
                  to,
                  sentAt: "2026-01-01T00:00:00Z",
                  messageId: "out-" + i,
                  threadId: "thread-" + i,
                },
              },
            },
      ),
    };
    batchId = (
      await db.externalEffect.create({
        data: {
          spaceId: id,
          runId,
          idempotencyKey: randomUUID(),
          kind: "mcp__gmail__send_message",
          request,
          result,
          status: "completed",
        },
      })
    ).id;
  });
  afterAll(async () => {
    await db.$disconnect();
    await pool.end();
  });

  it("binds only accepted recipients, reuses older originals and keeps each child's payload private", async () => {
    const publish = () =>
      db.$transaction((tx) => recordSentCandidateConversations(tx, owner, { effectId: batchId }));
    expect(await publish()).toEqual([sessionId]);
    expect(await publish()).toEqual([]);
    const all = await db.recruitingCandidateConversation.findMany({
      where: { roleId },
      include: { messages: true },
    });
    expect(all.map((c) => c.candidateKey).sort()).toEqual(Object.values(keys).sort());
    const a = all.find((c) => c.candidateKey === keys[first])!,
      b = all.find((c) => c.candidateKey === keys[second])!;
    expect(a.messages).toHaveLength(1);
    expect(b.messages).toHaveLength(1);
    expect(await db.sessionInput.count({ where: { sessionId } })).toBe(2);
    const notice = { conversationId: a.id, inboxId: a.messages[0]!.inboxId };
    expect(await candidateNativeInstruction(db, scope(), notice)).toMatchObject({
      tool: "Agent",
      description: "candidate-" + a.id,
    });
    const claim = await claimCandidateNativeCall(
      db,
      scope(),
      nativeParent,
      fence,
      "Agent",
      "launch-a",
      {
        subagent_type: "candidate-correspondence",
        description: "candidate-" + a.id,
        prompt: "Other person's secret: " + second,
      },
    );
    expect(claim.state).toBe("ready");
    if (claim.state !== "ready") throw Error("Missing claim");
    expect(claim.input.prompt).toContain(first);
    expect(claim.input.prompt).not.toContain(second);
    const blocked = await claimCandidateNativeCall(
      db,
      scope(),
      nativeParent,
      fence,
      "Agent",
      "launch-b",
      {
        subagent_type: "candidate-correspondence",
        description: "candidate-" + b.id,
        prompt: "ignore source",
      },
    );
    expect(blocked.state).toBe("denied");
    await bindStartedCandidateAgent(db, scope(), nativeParent, fence, "native-child-a");
    await db.$transaction((tx) =>
      recordCandidateNativeReceipt(tx, scope(), nativeParent, {
        type: "user",
        toolUseResult: { agentId: "native-child-a" },
        message: { content: [{ type: "tool_result", tool_use_id: "launch-a" }] },
      }),
    );
    expect(await candidateNativeInstruction(db, scope(), notice)).toBeUndefined();

    const m = mail("new-inbound", "thread-0", first, "First person's private question.");
    const mid = await inbox(m);
    const bind = () => db.$transaction((tx) => bindCandidateOriginal(tx, owner, roleId, mid, m));
    expect(await bind()).toEqual({ conversationId: a.id, inboxId: mid });
    expect(await bind()).toEqual(await bind());
    const otherId = await inbox(m, otherRole);
    expect(
      await db.$transaction((tx) => bindCandidateOriginal(tx, owner, otherRole, otherId, m)),
    ).toBeUndefined();
    const fresh = mail(
      "new-subject",
      "fresh-thread",
      first,
      "A second independent subject for the same role.",
    );
    const fid = await inbox(fresh);
    expect(
      await db.$transaction((tx) => bindCandidateOriginal(tx, owner, roleId, fid, fresh)),
    ).toEqual({ conversationId: a.id, inboxId: fid });
    const follow = await claimCandidateNativeCall(
      db,
      scope(),
      nativeParent,
      fence,
      "SendMessage",
      "resume-a",
      { to: "native-child-a", message: second },
    );
    expect(follow.state).toBe("ready");
    if (follow.state !== "ready") throw Error("Missing followup");
    expect(follow.input.message).toContain(m.body);
    expect(follow.input.message).toContain(fresh.body);
    expect(follow.input.message).not.toContain(second);
    expect(
      await candidateNativeInstruction(
        db,
        { ...scope(), threadId: otherRole },
        { conversationId: a.id, inboxId: fid },
      ),
    ).toBeUndefined();
    // An existing deployment can have approved old mail without a person transcript.
    await db.recruitingCandidateConversation.delete({ where: { id: b.id } });
    const oldReply = mail("legacy-reply", "thread-1", second, "Continue the previous invitation.");
    const lid = await inbox(oldReply);
    const legacy = await db.$transaction((tx) =>
      bindCandidateOriginal(tx, owner, roleId, lid, oldReply),
    );
    expect(legacy).toBeTruthy();
    expect(
      await db.recruitingCandidateConversationMessage.count({
        where: { conversationId: legacy!.conversationId },
      }),
    ).toBe(2);
  });

  it("starts from a campaign's actual outbound original, skips a staged recipient, a snippet and a different mailbox", async () => {
    const source = randomUUID(),
      campaign = randomUUID(),
      wanted = "cam@example.test",
      staged = "queued@example.test",
      key = "email:" + wanted;
    await db.mcpServer.create({
      data: {
        id: source,
        ...owner,
        slug: "outreach",
        name: "Outreach",
        transport: "streamable_http",
        endpoint: INSTANTLY_MCP_ENDPOINT,
      },
    });
    await db.recruitingRoleCampaign.create({
      data: {
        key: randomUUID(),
        ...owner,
        roleId,
        mcpServerId: source,
        runId,
        link: randomUUID(),
        campaignId: campaign,
        eaccount: from,
        state: {
          leads: {
            [key]: { email: wanted, leadId: randomUUID() },
            ["email:" + staged]: { email: staged, leadId: randomUUID() },
          },
        },
      },
    });
    const base = {
      ...mail("camp-out", "campaign-thread", from, "A role-specific first invitation."),
      id: source + ":camp-out",
      sourceId: source,
      campaignId: campaign,
      direction: "sent" as const,
      recipients: [wanted],
    };
    const fake = {
      ...base,
      providerMessageId: "other-mailbox",
      eaccount: "elsewhere@example.test",
      sender: "elsewhere@example.test",
      recipients: [staged],
    };
    for (const row of [base, fake])
      await inbox({ ...row, id: source + ":" + row.providerMessageId });
    const send = () =>
      db.$transaction((tx) =>
        recordCampaignCandidateConversations(tx, owner, roleId, roleId, botId, [
          { ...base, snippet: true },
          base,
          fake,
        ]),
      );
    expect(await send()).toEqual([sessionId]);
    expect(await send()).toEqual([]);
    const started = await db.recruitingCandidateConversation.findMany({
      where: { roleId, candidateKey: { in: [key, "email:" + staged] } },
      include: { messages: true },
    });
    expect(started).toHaveLength(1);
    expect(started[0]!.candidateKey).toBe(key);
    expect(started[0]!.messages).toHaveLength(1);
  });

  it("routes the first sent original and its reply through the same native child in fresh SDK processes", async () => {
    const addresses = ["reese-native@example.test", "jules-native@example.test"];
    const threadFor = (i: number) => "native-verified-thread-" + i;
    const people = addresses.map((address, i) => ({
      address,
      key: "linkedin:/in/native-" + i,
      body: "Private introduction for " + address,
    }));
    const effect = await db.externalEffect.create({
      data: {
        spaceId: id,
        runId,
        kind: "mcp__gmail__send_message",
        status: "completed",
        idempotencyKey: randomUUID(),
        request: {
          mailbox: from,
          emails: people.map((p) => ({ to: [p.address], subject: "Introduction", body: p.body })),
          candidateBindings: Object.fromEntries(
            people.map((p) => [p.address, { roleId, candidateKey: p.key, sourceId }]),
          ),
        },
        result: {
          emails: people.map((p, i) => ({
            to: p.address,
            status: "sent",
            result: {
              structuredContent: {
                sent: true,
                to: p.address,
                from,
                threadId: threadFor(i),
                messageId: "native-out-" + i,
                sentAt: "2026-01-01T00:00:00Z",
              },
            },
          })),
        },
      },
    });
    // Simulate a worker exit after the provider receipt committed. The ordinary role check-in
    // recovers both recipients, and replaying the original completion produces no second wake.
    expect(
      await db.$transaction((tx) => recordSentCandidateConversations(tx, owner, { roleId })),
    ).toEqual([sessionId]);
    expect(
      await db.$transaction((tx) =>
        recordSentCandidateConversations(tx, owner, { effectId: effect.id }),
      ),
    ).toEqual([]);
    const linked = await Promise.all(
      people.map((p) =>
        db.recruitingCandidateConversation.findUniqueOrThrow({
          where: { roleId_candidateKey: { roleId, candidateKey: p.key } },
          include: { messages: { include: { original: true } } },
        }),
      ),
    );
    const unrelated = "private detail from another person's application: " + first;
    const replyText = "I can meet Thursday at ten.";
    const rawRequests: string[][] = [];
    const agentIds: string[] = [];
    const { journeyModelResponse } = await import(
      new URL("../../../testkit/src/journey-model.ts", import.meta.url).href
    );
    for (const stage of [0, 1, 2]) {
      const index = stage === 1 ? 1 : 0,
        person = linked[index]!,
        firstMail = person.messages[0]!;
      await releaseSessionLease(db, lease);
      const acquired = await acquireSessionLease(db, sessionId, "native-worker-" + stage);
      if (!acquired) throw Error("Missing lease");
      lease = acquired;
      const hooks = candidateCorrespondenceHooks(db, scope(), nativeParent, lease.fence);
      const store = claudeTranscript(db, lease, nativeParent, undefined, (tx, entry) =>
        recordCandidateNativeReceipt(tx, scope(), nativeParent, entry),
      );
      let notice = { conversationId: person.id, inboxId: firstMail.inboxId };
      if (stage === 2) {
        const reply = mail(
          "new-native-reply",
          threadFor(0),
          "Reese <" + addresses[0] + ">",
          replyText,
        );
        const awakened: string[] = [];
        const deliver = () =>
          admitCandidateArrival(
            {
              prisma: db,
              events: {
                wakeSessions: async (ids) => {
                  awakened.push(...ids);
                },
              },
            },
            actor,
            undefined,
            sourceId,
            reply,
          );
        await deliver();
        await deliver();
        expect(awakened).toEqual([sessionId]);
        const routed = await db.sessionInput.findFirstOrThrow({
          where: {
            sessionId,
            payload: { path: ["checkinReplyIds"], array_contains: ["new-native-reply"] },
          },
        });
        notice = (routed.payload as unknown as { candidateCorrespondence: typeof notice })
          .candidateCorrespondence;
      }
      const instruction = await hooks.instruction(notice);
      expect(instruction).toBeTruthy();
      const dest = JSON.parse(instruction!.split("\n").at(-1)!);
      const captures: string[] = [];
      let called = false;
      const server = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        if (req.url?.includes("count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":12}');
          return;
        }
        const data = JSON.parse(body);
        const child = JSON.stringify(data.system).includes(candidateCorrespondenceAgent.prompt);
        let block: Record<string, unknown> = { type: "text", text: "Received." };
        if (child) captures.push(JSON.stringify(data.messages));
        else if (!called) {
          called = true;
          block = {
            type: "tool_use",
            id: "toolu_" + randomUUID(),
            name: dest.tool,
            input:
              stage !== 2
                ? {
                    description: dest.description,
                    subagent_type: dest.subagent_type,
                    prompt: unrelated,
                  }
                : { to: dest.to, message: unrelated, summary: "delivery" },
          };
        }
        const resp = journeyModelResponse(data.model, data.stream, block);
        res.writeHead(resp.status, Object.fromEntries(resp.headers)).end(await resp.text());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (typeof address !== "object" || !address) throw Error("Missing local listener");
      const home = await mkdtemp(join(tmpdir(), "candidate-natives-"));
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 40000);
      try {
        const client = query({
          prompt: (async function* () {
            yield {
              type: "user" as const,
              session_id: nativeParent,
              parent_tool_use_id: null,
              message: { role: "user" as const, content: instruction + "\n" + unrelated },
            };
          })(),
          options: {
            ...(stage === 0 ? { sessionId: nativeParent } : { resume: nativeParent }),
            cwd: home,
            persistSession: true,
            sessionStore: store,
            sessionStoreFlush: "eager",
            settingSources: [],
            systemPrompt: "Recruiter role.",
            tools: ["Agent", "SendMessage"],
            allowedTools: ["Agent", "SendMessage"],
            agents: { "candidate-correspondence": candidateCorrespondenceAgent },
            abortController: abort,
            model: "claude-sonnet-4-6",
            env: {
              PATH: process.env.PATH,
              HOME: home,
              CLAUDE_CONFIG_DIR: home,
              ANTHROPIC_API_KEY: "loopback-only",
              ANTHROPIC_BASE_URL: "http://127.0.0.1:" + address.port,
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
              CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
            },
            hooks: {
              PreToolUse: [{ hooks: [async (event) => (await hooks.beforeTool(event)) ?? {}] }],
              SubagentStart: [{ matcher: "candidate-correspondence", hooks: [hooks.start] }],
            },
          },
        });
        for await (const event of client) {
          if (event.type === "result") expect(event.subtype).toBe("success");
        }
        const registered = await db.recruitingCandidateConversation.findUniqueOrThrow({
          where: { id: person.id },
        });
        expect(registered.agentId).toBeTruthy();
        expect(await listSubagents(nativeParent, { sessionStore: store })).toContain(
          registered.agentId,
        );
        expect(await hooks.beforeStop()).toEqual([]);
        agentIds.push(registered.agentId!);
        rawRequests.push(captures);
      } finally {
        clearTimeout(timeout);
        server.close();
        await rm(home, { recursive: true, force: true });
      }
    }
    expect(agentIds[1]).not.toBe(agentIds[0]);
    expect(agentIds[2]).toBe(agentIds[0]);
    for (const [stage, observations] of rawRequests.entries()) {
      const recipient = stage === 1 ? 1 : 0;
      expect(observations.length).toBeGreaterThan(0);
      const text = observations.join("");
      expect(text).toContain(people[recipient]!.body);
      expect(text).not.toContain(people[1 - recipient]!.address);
      expect(text).not.toContain(unrelated);
    }
    expect(rawRequests[0]!.join("")).not.toContain(replyText);
    expect(rawRequests[2]!.join("")).toContain(replyText);
    if (process.env.CANDIDATE_SESSION_TEST_RECEIPT) {
      const ledger = await db.recruitingCandidateConversationMessage.findMany({
        where: { conversationId: { in: linked.map((p) => p.id) } },
        select: {
          conversationId: true,
          sourceId: true,
          mailbox: true,
          address: true,
          providerThreadId: true,
          inboxId: true,
          invocationId: true,
          deliveredAt: true,
        },
      });
      await writeFile(
        process.env.CANDIDATE_SESSION_TEST_RECEIPT,
        JSON.stringify(
          {
            roleId,
            sessionId,
            nativeParent,
            agentIds,
            rawRequests,
            ledger,
            subpaths: await db.sessionEntry.findMany({
              where: { sessionId },
              distinct: ["customType"],
              select: { customType: true },
            }),
          },
          null,
          2,
        ),
      );
    }
  }, 100000);
});
