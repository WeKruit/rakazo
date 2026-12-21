import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-agent-core";
import { GMAIL_MCP_ENDPOINT } from "@rakazo/core";
import { createDb, createThreadMessageInTransaction } from "@rakazo/db"
import { answerRunInput } from "@rakazo/domain/conversations";
import { expect, it } from "vitest";
import { fileTools } from "@rakazo/agent/tools/builtin/files";
import { memoryTools } from "@rakazo/agent/tools/builtin/memory";
import { createSendConfirmation } from "@rakazo/agent/tools/confirmation";
import { connectorDefinitions } from "@rakazo/agent/tools/connector/catalog";
import type {
  ActionToolDefinition,
  SendToolDefinition,
  ToolCall,
} from "@rakazo/agent/tools/contract";
import { createEffectLedger, effectKey } from "@rakazo/agent/tools/effects";
import { buildToolSet } from "@rakazo/agent/runtime/pi-tool-set";
import { LocalArtifactStore } from "./artifacts.js";
import { McpConnector } from "./mcp-connector.js";
import { renderRoleDocumentPdf } from "./recruiting/roles/role-document-pdf.js";
import { copyRecruiterMessageToRole, openRoleGroup } from "./recruiting/roles/role-start.js";
import { gmailSendersInThreads, gmailSends } from "./recruiting-checkin-mail.js";
import { attachWorkspaceFileToThread } from "./thread-artifacts.js";

it.skipIf(process.env.VERIFY_DATABASE !== "1" || !process.env.DATABASE_URL)(
  "reads the recruiter's original JD through handoff, previews the selected anonymous PDF and sends exactly its approved bytes",
  async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const p = db.prisma;
    const id = `role-pdf-${randomUUID()}`;
    const dir = await mkdtemp(join(tmpdir(), "role-pdf-acceptance-"));
    const artifacts = new LocalArtifactStore(dir);
    const account = { spaceId: id, userId: id };
    const events = { notify: async () => {} };
    try {
      await p.user.create({
        data: { id, name: "Synthetic recruiter", email: `${id}@test.invalid` },
      });
      await p.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } });
      await p.space.create({ data: { id, name: id, organizationId: id } });
      await p.member.create({
        data: { id, organizationId: id, userId: id, role: "member", createdAt: new Date() },
      });
      await p.spaceMember.create({
        data: { id, organizationId: id, ...account, createdAt: new Date() },
      });
      const bot = await p.bot.create({
        data: { ...account, name: "Main", color: "green", spawnKey: `recruiting:${id}:main` },
      });
      const helper = await p.bot.create({ data: { ...account, name: "Reviewer", color: "blue" } });
      const human = await p.thread.create({ data: { ...account, botId: bot.id } });
      const intake = await p.run.create({
        data: {
          ...account,
          botId: bot.id,
          threadId: human.id,
          trigger: "user",
          status: "completed",
        },
      });
      const uploaded = await attachWorkspaceFileToThread(
        { prisma: p, artifacts },
        {
          ...account,
          botId: bot.id,
          runId: intake.id,
          filePath: "Internal JD.pdf",
          operationId: intake.id,
          bytes: await renderRoleDocumentPdf(
            "Private Company Orion\nPlatform Engineer\nUS remote\nInternal client fee 28%",
          ),
        },
      );
      const source = await p.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: human.id,
          role: "user",
          blocks: [
            { kind: "text", text: "Produce an anonymous JD. Keep our fee private." },
            uploaded.block,
          ],
        }),
      );
      const opened = await openRoleGroup(p, {
        ...account,
        threadId: human.id,
        title: "Platform Engineer",
        askedMessageId: source.id,
        botIds: [bot.id, helper.id],
      });
      const thread = await p.thread.findUniqueOrThrow({ where: { id: opened.group!.thread!.id } });
      const handedOff = await copyRecruiterMessageToRole(
        { prisma: p, events },
        { spaceId: id, threadId: human.id, sourceMessageId: source.id },
        { threadId: thread.id, botId: bot.id, deliveryKey: source.id, askedMessageId: source.id },
      );
      expect(handedOff).toContain(uploaded.artifactId);
      const roleRun = await p.run.create({
        data: {
          ...account,
          botId: bot.id,
          threadId: thread.id,
          trigger: "user",
          status: "running",
        },
      });
      const ctx = {
        ...account,
        botId: bot.id,
        runId: roleRun.id,
        operationId: roleRun.id,
        traceId: roleRun.id,
        signal: new AbortController().signal,
      };
      const effects = createEffectLedger(p);
      const services = { effects, confirmation: createSendConfirmation({ prisma: p, effects }) };
      const call: ToolCall = {
        scope: {
          ...account,
          botId: bot.id,
          threadId: thread.id,
          sessionId: "acceptance",
          hideVendors: true,
          roleId: thread.activeRecruitingRoleId,
        },
        operationId: roleRun.id,
        invocationId: randomUUID(),
        signal: ctx.signal,
        services,
        progress: () => {},
        memo: {
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
      };
      const native = {
        deps: { prisma: p, artifacts, events },
        operation: async () => ({
          run: roleRun,
          thread,
          bot,
          context: ctx,
          historySearchBeforeSeq: 100,
          secrets: { values: [] },
        }),
      };
      const read = memoryTools(native as never).find(
        (t) => t.name === "artifact_read",
      ) as ActionToolDefinition;
      expect(await read.run({ artifactId: uploaded.artifactId }, call)).toMatchObject({
        text: expect.stringContaining("Private Company Orion"),
      });
      const selected = "Platform Engineer\nUS remote\nBuild developer infrastructure.";
      const draft = await p.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: thread.id,
          role: "bot",
          botId: bot.id,
          runId: roleRun.id,
          blocks: [
            {
              kind: "text",
              text: `Recruiter note: Orion fee 28%\n${selected}\nEnd of draft.`,
            },
          ],
        }),
      );
      const attach = fileTools(native as never).find(
        (t) => t.name === "attach_file",
      ) as ActionToolDefinition;
      const out = (await attach.run(
        {
          sourceMessageId: draft.id,
          path: "Platform Engineer.pdf",
          sourceFormat: "text",
          firstLine: "Platform Engineer",
          lastLine: "Build developer infrastructure.",
        },
        call,
      )) as { artifactId: string };
      const preview = (await read.run({ artifactId: out.artifactId }, call)) as { text: string };
      expect(preview.text.replace(/\s+/g, " ").trim()).toBe(selected.replace(/\n/g, " "));
      expect(preview.text).not.toMatch(/Orion|28%/);
      const pdf = await p.artifact.findUniqueOrThrow({ where: { id: out.artifactId } });
      const original = await artifacts.get(pdf.storageKey, ctx);
      const server = await p.mcpServer.create({
        data: {
          ...account,
          slug: "gmail",
          name: "Gmail",
          endpoint: GMAIL_MCP_ENDPOINT,
          transport: "streamable_http",
        },
      });
      await p.botMcpServer.create({
        data: {
          ...account,
          serverId: server.id,
          botId: bot.id,
          allowedTools: ["send_message"],
          allowAllTools: false,
        },
      });
      const posted: string[] = [];
      const connector = new McpConnector(
        p,
        {} as never,
        {
          artifacts,
          network: {
            resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
            fetch: async (request, init) => {
              const pathname = new URL(request instanceof Request ? request.url : String(request))
                .pathname;
              if (pathname.endsWith("/profile"))
                return Response.json({ emailAddress: "recruiter@example.test" });
              if (pathname.endsWith("/threads/facecafe"))
                return Response.json({ id:"facecafe",messages:[{
                  id:"nash-inbound",threadId:"facecafe",labelIds:["INBOX"],
                  payload:{headers:[{name:"Subject",value:"Re: Platform Engineer"},{name:"Message-ID",value:"<nash-inbound@example.test>"}]},
                }]});
              if (!pathname.endsWith("/messages/send") || init?.method !== "POST")
                throw new Error("Unexpected destination");
              posted.push(JSON.parse(String(init.body)).raw);
              return Response.json({ id: `message-${posted.length}`, threadId: "facecafe" });
            },
          },
        },
        {
          providerFor: async () => ({ tokens: async () => ({ access_token: "isolated-token" }) }),
        } as never,
      );
      const route = {
        connectorId: "mcp",
        resourceId: server.id,
        resourceRevision: server.revision,
        toolName: "send_message",
      };
      const tool = {
        name: "mcp__gmail__send_message",
        description: "Send",
        inputSchema: { type: "object" },
        route,
        readOnly: false,
      };
      const send = connectorDefinitions(
        { prisma: p, artifacts, effects, connector, context: async () => ctx },
        [tool],
        new Map([[server.id, GMAIL_MCP_ENDPOINT]]),
      )[0] as SendToolDefinition;
      const modelTools = buildToolSet([send], { services });
      await p.recruitingCandidate.createMany({
        data: ["candidate@example.test", "second@example.test", "wrong-person@example.test"].map(
          (contactEmail) => ({
            roleId: thread.activeRecruitingRoleId!,
            candidateKey: `contact:${contactEmail}`,
            contactEmail,
          }),
        ),
      });
      const prepare = async (to: string, replyThreadId?: string, attachPdf = !replyThreadId) => {
        const invocationId = randomUUID();
        const job = { ...call, invocationId };
        const input = {
          emails: [
            {
              to: [to],
              candidateKey: `contact:${to}`,
              recipientKind: "candidate",
              subject: "Platform Engineer",
              body: replyThreadId ? "Thanks for your interest. Would Tuesday afternoon work?" : "Please find the approved brief attached.",
              ...(replyThreadId ? { replyThreadId } : {}),
              ...(attachPdf ? { attachmentArtifactId: out.artifactId } : {}),
            },
          ],
        };
        const response = await modelTools.tools[0]!.execute(
          `call-${invocationId}`,
          input,
          () => {},
          call.scope,
          {
            invocationId,
            operationId: roleRun.id,
            turnId: "turn",
            getMemo: async () => undefined,
            setMemo: async () => {},
          },
          withAbortSignal(ctx.signal, BACKGROUND_CONTEXT),
        );
        expect(response.details).toMatchObject({ approval: "paused" });
        const row = await p.externalEffect.findFirstOrThrow({
          where: { idempotencyKey: effectKey(invocationId) },
        });
        expect(row.status).toBe("intended");
        const card = await p.message.findFirstOrThrow({
          where: {
            threadId: thread.id,
            runId: roleRun.id,
            blocks: { array_contains: [{ approvalEffectId: row.id }] },
          },
        });
        if (!replyThreadId) expect(JSON.stringify(card.blocks)).toContain("Platform Engineer.pdf (version 1");
        else expect(JSON.stringify(card.blocks)).toContain("In reply to: <nash-inbound@example.test>");
        if (!replyThreadId) expect(card.blocks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "file",
              mimeType: "application/pdf",
              artifactId: out.artifactId,
              name: pdf.name,
            }),
          ]),
        );
        expect(
          await answerRunInput(p, {
            spaceId: id,
            threadId: thread.id,
            runId: roleRun.id,
            messageId: card.id,
            answeredByUserId: id,
            answer: "allow",
          }),
        ).toBe(true);
        return { row, job };
      };
      await p.sendingMailboxAssignment.create({ data: {
        email: "outreach-" + id + "@example.test", userId: id, assignedByUserId: id,
      } });
      const first = await prepare("candidate@example.test");
      expect(posted).toEqual([]);
      const result = await send.dispatch(first.row.request as never, first.job, first.row.id);
      expect(result.result).toMatchObject({ emails: [{ status: "sent" }] });
      expect(posted).toHaveLength(1);
      const since = new Date(0);
      expect(await gmailSendersInThreads(p, new Map([[server.id, new Set(["facecafe"])]]), since, 10)).toContain(thread.id);
      expect(await gmailSendersInThreads(p, new Map([[server.id, new Set(["other-thread"])]]), since, 10)).not.toContain(thread.id);
      expect(await gmailSends(p, thread, [], since)).toEqual([expect.objectContaining({
        threadId:"facecafe", serverId:server.id, to:"candidate@example.test"
      })]);
      const mime = Buffer.from(posted[0]!, "base64url").toString("utf8");
      expect(mime).toContain(
        "Content-Disposition: attachment; filename*=UTF-8''Platform%20Engineer.pdf",
      );
      const encoded = mime.match(
        /Content-Disposition: attachment;[^\r]+\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/,
      );
      expect(encoded).toBeTruthy();
      expect(Buffer.from(encoded![1]!, "base64")).toEqual(Buffer.from(original));
      await send.dispatch(first.row.request as never, first.job, first.row.id);
      expect(posted).toHaveLength(1);
      const followUp = await prepare("candidate@example.test", "facecafe");
      expect((await send.dispatch(followUp.row.request as never,followUp.job,followUp.row.id)).result).toMatchObject({emails:[{status:"sent"}]});
      const followUpMime = Buffer.from(posted[1]!, "base64url").toString("utf8");
      expect(followUpMime).toContain("In-Reply-To: <nash-inbound@example.test>");
      expect(followUpMime).toContain("From: recruiter@example.test");
      expect(followUpMime).toContain("To: candidate@example.test");
      expect(followUpMime).not.toContain("Content-Disposition: attachment");
      for (const attachPdf of [false, true]) {
        await expect(prepare("wrong-person@example.test", "facecafe", attachPdf)).rejects.toThrow(
          "Nothing was sent and no card was shown",
        );
      }
      const second = await prepare("second@example.test");
      await writeFile(join(dir, "artifacts", id, pdf.storageKey), "changed after review");
      await expect(
        send.dispatch(second.row.request as never, second.job, second.row.id),
      ).rejects.toThrow();
      expect(posted).toHaveLength(2);
    } finally {
      await p.user.delete({ where: { id } }).catch(() => {});
      await p.organization.delete({ where: { id } }).catch(() => {});
      await p.$disconnect();
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);
