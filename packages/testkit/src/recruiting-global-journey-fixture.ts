import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { AdapterContext } from "@rakazo/adapter-kit";
import { EncryptedSecretStore, LocalArtifactStore } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { createRoleCampaign, roleCampaignKey } from "@rakazo/db"
import { bindRecruitingSchedulingOperation, createRecruitingSchedulingPlan, googleEventArguments } from "@rakazo/domain/interviews";
import type { JourneyBlock, JourneyFrame } from "./journey-model.js";

/** Deterministic provider data only. The browser still uses real auth, RPC, persistence and tools. */
export class RecruitingGlobalJourneyFixture {
  private prisma!: PrismaClient;
  private readonly observedAt = new Date().toISOString();
  private readonly campaigns = new Map<
    string,
    {
      id: string;
      name: string;
      email: string;
      person: string;
      leadId: string;
      bookingUid: string;
      start: string;
      end: string;
    }
  >();
  readonly records: Array<{ kind: string; operation: string }> = [];
  constructor(
    private readonly dataDir: string,
    private readonly encryptionKey: string,
  ) {}
  campaignFor(email: string) {
    return [...this.campaigns.values()].find((campaign) => campaign.email === email);
  }
  bind(prisma: PrismaClient) {
    this.prisma = prisma;
  }
  async modelResponse(messages: JourneyFrame[], nativeSessionId: string): Promise<JourneyBlock> {
    const native = await this.prisma.sessionValue.findFirstOrThrow({
      where: {
        namespace: "claude-agent-sdk",
        key: "nativeSessionId",
        value: { equals: nativeSessionId },
      },
      select: { session: { select: { threadId: true, botId: true } } },
    });
    const current = await this.prisma.run.findFirst({
      where: { ...native.session, status: "running" },
      orderBy: { startedAt: "desc" },
      select: { id: true, sourceMessageId: true },
    });
    // A cold native peer can request its first token before the worker opens its Run.
    // The authenticated role-local recruiter source is copied before SendMessage dispatch.
    const sourceMessageId =
      current?.sourceMessageId ??
      (
        await this.prisma.message.findFirst({
          where: { threadId: native.session.threadId, role: "user" },
          orderBy: { seq: "desc" },
          select: { id: true },
        })
      )?.id;
    if (!sourceMessageId) return { type: "text", text: "Ready for recruiting." };
    const results = messages.flatMap((frame) =>
      Array.isArray(frame.content)
        ? frame.content.filter((block) => block.type === "tool_result")
        : [],
    );
    let requested: JourneyBlock | undefined;
    const executeTool = async (
      name: string,
      input: Record<string, unknown>,
      executionId: string,
    ) => {
      const id = `toolu_${createHash("sha256").update(executionId).digest("hex").slice(0, 24)}`;
      const result = results.find((block) => block.tool_use_id === id);
      if (!result) {
        requested = {
          type: "tool_use",
          name: name === "SendMessage" ? name : `mcp__recruiting__${name}`,
          input,
          id,
        };
        throw new Error("The SDK must execute this tool");
      }
      const raw = Array.isArray(result.content)
        ? result.content.map((b) => b.text ?? "").join("")
        : result.content;
      if (result.is_error) throw Error(`Fixture native tool ${name} failed: ${String(raw)}`);
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    };
    try {
      return {
        type: "text",
        text: await this.answer({
          runId: current?.id,
          threadId: native.session.threadId,
          sourceMessageId,
          messages,
          executeTool,
        }),
      };
    } catch (error) {
      if (requested) return requested;
      throw error;
    }
  }

  private async answer(request: {
    runId?: string;
    threadId: string;
    sourceMessageId: string;
    messages: JourneyFrame[];
    executeTool: (
      name: string,
      input: Record<string, unknown>,
      executionId: string,
    ) => Promise<unknown>;
  }): Promise<string> {
    const sourceMessageId = request.sourceMessageId;
    const currentMessage = await this.prisma.message.findUniqueOrThrow({
      where: { id: sourceMessageId },
    });
    const text = Array.isArray(currentMessage.blocks)
      ? currentMessage.blocks
          .flatMap((block) =>
            block &&
            typeof block === "object" &&
            !Array.isArray(block) &&
            block.kind === "text" &&
            typeof block.text === "string"
              ? [block.text]
              : [],
          )
          .join("\n")
      : "";
    const recruiterInputArrived = request.messages.some(
      (frame) =>
        frame.role === "user" &&
        (typeof frame.content === "string"
          ? frame.content.includes(text)
          : frame.content.some((block) => block.type === "text" && block.text?.includes(text))),
    );
    if (!text || !recruiterInputArrived)
      throw new Error("The original recruiter input did not reach the native model.");
    const question = /what interviews are coming up|who is shortlisted|how many replied/i.exec(
      text,
    )?.[0];
    if (question) {
      const operation = question.startsWith("what")
        ? "interviews"
        : question.startsWith("who")
          ? "shortlist"
          : "replies";
      const executionId = `${sourceMessageId}:overview`;
      const output = (await request.executeTool(
        "recruiting_candidates",
        { operation },
        executionId,
      )) as {
        roles: Array<{ id: string; title: string }>;
        items: Array<{
          roleId: string;
          correspondence?: {
            events: Array<{ kind?: string; title: string; start: string }>;
            emails: Array<{ sender: string }>;
          };
          candidates?: { items: Array<{ name: string }> };
        }>;
        counts?: { messages: number; people: number };
      };
      if (!output) throw new Error("The native account tool produced no data");
      const lines = output.items.flatMap((item) => {
        const role = output.roles.find((role) => role.id === item.roleId)?.title;
        if (operation === "interviews")
          return (
            item.correspondence?.events
              .filter((event) => event.kind !== "availability" && event.title)
              .map((event) => `${role}: ${event.title}`) ?? []
          );
        if (operation === "shortlist")
          return item.candidates?.items.map((person) => `${role}: ${person.name}`) ?? [];
        return item.correspondence?.emails.map((email) => `${role}: ${email.sender}`) ?? [];
      });
      const answer = `${operation === "replies" ? `${output.counts?.messages ?? 0} replies from ${output.counts?.people ?? 0} people.\n\n` : ""}${lines.join("\n\n")}`;
      this.records.push({ kind: "tool", operation });
      return answer;
    }
    const title =
      currentMessage.role === "user" ? /Fixture (Engineer|Designer)/.exec(text)?.[0] : undefined;
    if (!title) {
      return "Ready for recruiting.";
    }
    const thread = await this.prisma.thread.findUniqueOrThrow({ where: { id: request.threadId } });
    if (thread.groupId?.startsWith("recruiting-global-")) {
      const role = (await request.executeTool(
        "new_role",
        { title },
        `${sourceMessageId}:new-role`,
      )) as { address: string; ready: boolean };
      if (!role.ready) throw new Error("The new fixture role was not reachable");
      const delivered = (await request.executeTool(
        "SendMessage",
        {
          to: role.address,
          message: "Save the recruiter’s job description in this role.",
          summary: "Save the role brief",
        },
        `${sourceMessageId}:handoff`,
      )) as { success: boolean; msg_id?: string };
      if (!delivered.success || !delivered.msg_id)
        throw new Error("The native role handoff was not delivered.");
      return `Opened ${title}.`;
    }
    if (!thread.activeRecruitingRoleId) throw new Error("Ordinary chat did not create a role");
    const current = await this.prisma.recruitingRole.findUniqueOrThrow({
      where: { id: thread.activeRecruitingRoleId },
    });
    if (current.title !== title) {
      const result = await request.executeTool!(
        "recruiting_role",
        {
          operation: "update",
          roleId: current.id,
          expectedRevision: current.revision,
          title,
          intent: { basis: "direct", quote: text },
        },
        `${sourceMessageId}:title`,
      );
      if (result && typeof result === "object" && "error" in result)
        throw new Error(JSON.stringify(result));
    }
    const revision = await this.prisma.recruitingRole.findUniqueOrThrow({
      where: { id: thread.activeRecruitingRoleId },
    });
    const brief = await request.executeTool!(
      "recruiting_role",
      {
        operation: "update",
        roleId: revision.id,
        expectedRevision: revision.revision,
        brief: {
          fields: [
            {
              key: "Experience",
              value: "Five years of experience",
              origin: "user_instruction",
              state: "known",
              sourceRefIds: [],
            },
          ],
          questions: [],
          rules: [],
          searchFilters: [],
        },
        intent: { basis: "direct", quote: text },
      },
      `${sourceMessageId}:brief`,
    );
    if (brief && typeof brief === "object" && "error" in brief)
      throw new Error(JSON.stringify(brief));
    const runId =
      request.runId ??
      (
        await this.prisma.run.findFirstOrThrow({
          where: { threadId: thread.id, sourceMessageId },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        })
      ).id;
    await this.seed(runId, thread.activeRecruitingRoleId, title);
    return `Saved ${title} records for Morgan ${title.endsWith("Engineer") ? "Reed" : "Lane"}.`;
  }

  private async seed(runId: string, roleId: string, title: string) {
    const role = await this.prisma.recruitingRole.findUniqueOrThrow({ where: { id: roleId } });
    if (await this.prisma.recruitingCandidate.count({ where: { roleId } })) return;
    const run = await this.prisma.run.findUniqueOrThrow({ where: { id: runId } });
    const scope = { spaceId: run.spaceId, userId: run.userId };
    const context: AdapterContext = {
      ...scope,
      botId: run.botId,
      runId: run.id,
      operationId: "fixture-provider-data",
      traceId: "fixture-provider-data",
      signal: new AbortController().signal,
    };
    const person = title.endsWith("Engineer") ? "Morgan Reed" : "Morgan Lane";
    const email = title.endsWith("Engineer")
      ? "morgan.reed@example.test"
      : "morgan.lane@example.test";
    const candidateKey = `linkedin:${title.endsWith("Engineer") ? "morgan-reed" : "morgan-lane"}`;
    const start = Date.now() + 2 * 24 * 60 * 60 * 1000;
    const campaign = {
      id: randomUUID(),
      name: `${title} sequence`,
      email,
      person,
      leadId: randomUUID(),
      bookingUid: `booking-${roleId}`,
      start: new Date(start).toISOString(),
      end: new Date(start + 30 * 60 * 1000).toISOString(),
    };
    this.campaigns.set(campaign.id, campaign);
    const crew = await this.prisma.bot.findMany({ where: { ...scope, archivedAt: null } });
    const servers: Record<string, string> = {};
    for (const [slug, endpoint, tools] of [
      [
        "journey-mail",
        "https://mcp.instantly.ai/mcp",
        ["get_email", "list_emails", "get_campaign", "list_leads", "get_campaign_analytics"],
      ],
      [
        "journey-calendar",
        "https://calendarmcp.googleapis.com/mcp/v1",
        ["list_events", "get_event", "suggest_time", "create_event"],
      ],
    ] as const) {
      let server = await this.prisma.mcpServer.findFirst({
        where: { ...scope, endpoint, enabled: true, transport: "streamable_http" },
      });
      if (!server) {
        const secret = await new EncryptedSecretStore(this.encryptionKey).put(
          JSON.stringify({ secret: "offline-fixture-key" }),
          context,
        );
        const row = await this.prisma.secret.create({
          data: { id: secret.id, ...scope, kind: "api_key", ciphertext: secret.ciphertext },
        });
        server = await this.prisma.mcpServer.create({
          data: {
            ...scope,
            slug,
            name: slug,
            endpoint,
            transport: "streamable_http",
            secretId: row.id,
          },
        });
      }
      servers[slug] = server.id;
      await this.prisma.botMcpServer.createMany({
        data: crew.map((bot) => ({
          ...scope,
          botId: bot.id,
          serverId: server!.id,
          allowedTools: [...tools],
          allowAllTools: false,
        })),
        skipDuplicates: true,
      });
    }
    const effect = await this.prisma.externalEffect.create({
      data: {
        spaceId: run.spaceId,
        runId: run.id,
        kind: "recruiting_research",
        idempotencyKey: `journey-people:${roleId}`,
        status: "completed",
        request: { operation: "save_search", expectedRoleRevision: role.revision },
        result: { provider: "offline-fixture" },
      },
    });
    const bytes = Buffer.from(
      JSON.stringify({
        kind: "people_search",
        version: 1,
        rows: [
          {
            row: {
              name: person,
              title: "Senior professional",
              company: "Example Labs",
              linkedin_url: `https://www.linkedin.com/in/${candidateKey.split(":")[1]}`,
              email,
              match_score: "88",
            },
          },
        ],
      }),
    );
    const stored = await new LocalArtifactStore(this.dataDir).put(
      { name: "people.json", mimeType: "application/json", bytes },
      context,
    );
    const hash = createHash("sha256").update(bytes).digest("hex");
    const artifact = await this.prisma.artifact.create({
      data: {
        ...scope,
        botId: run.botId,
        runId: run.id,
        name: "people.json",
        mimeType: "application/json",
        size: bytes.length,
        hash,
        storageKey: stored.id,
        clientNonce: `recruiting-people-search:${effect.id}`,
      },
    });
    await this.prisma.externalEffect.update({
      where: { id: effect.id },
      data: {
        result: {
          roleId,
          roleRevisionId: role.currentRevisionId,
          outputArtifact: { artifactId: artifact.id, sha256: hash },
        },
      },
    });
    await this.prisma.recruitingCandidatePage.create({
      data: {
        effectId: effect.id,
        roleId,
        roleRevisionId: role.currentRevisionId!,
        artifactId: artifact.id,
        artifactHash: hash,
        observedAt: new Date(),
        rowCount: 1,
      },
    });
    await this.prisma.recruitingCandidate.create({
      data: { roleId, candidateKey, shortlisted: true, shortlistedAt: new Date(), revision: 1 },
    });
    await this.prisma.recruitingCandidateOccurrence.create({
      data: {
        pageId: effect.id,
        rowIndex: 0,
        roleId,
        candidateKey,
        name: person,
        title: "Senior professional",
        company: "Example Labs",
        linkedinUrl: `https://www.linkedin.com/in/${candidateKey.split(":")[1]}`,
        issues: [],
        matchFields: { match_score: "88" },
      },
    });
    await createRoleCampaign(
      this.prisma,
      {
        key: roleCampaignKey(servers["journey-mail"]!, roleId),
        spaceId: run.spaceId,
        userId: run.userId,
        roleId,
        mcpServerId: servers["journey-mail"]!,
        runId: run.id,
        link: "own",
      },
      {
        campaignId: campaign.id,
        campaignName: campaign.name,
        eaccount: "recruiter@example.test",
        leads: { [candidateKey]: { leadId: campaign.leadId, email } },
      },
    );
    await this.prisma.recruitingReminder.create({
      data: {
        spaceId: run.spaceId,
        ownerUserId: run.userId,
        roleId,
        candidateKey,
        title: `Follow up with ${person}`,
        dueAt: new Date(Date.now() + 86400000),
        createdByBotId: run.botId,
      },
    });
    const feedback = {
      target: "round",
      operation: "scope",
      roleId,
      expectedRoleRevision: role.revision,
      summary: "Client approved the interview shortlist.",
      intent: { basis: "direct", quote: "Client approved the interview shortlist." },
      sourceRefs: [],
    };
    const source = {
      id: "client-feedback",
      kind: "original_material",
      anchor: { kind: "message", messageId: run.sourceMessageId!, locator: "blocks[0].text" },
      readState: "read",
      readAt: new Date().toISOString(),
      quote: "Client approved the interview shortlist.",
    };
    await this.prisma.externalEffect.create({
      data: {
        spaceId: run.spaceId,
        runId: run.id,
        kind: "recruiting_feedback",
        idempotencyKey: `journey-feedback:${roleId}`,
        status: "completed",
        request: feedback,
        result: {
          status: "recorded",
          workspace: { revision: { id: role.currentRevisionId } },
          feedback,
          source,
        },
      },
    });
    // The provider's booking receipt is fixture data; no invitation is sent by the test.
    await this.prisma.run.update({
      where: { id: run.id },
      data: { initialRecruitingRoleRevisionId: role.currentRevisionId },
    });
    const nativeRequest = (sourceId: string, toolName: string, args: object) => [
      "__rakazoCatalogTool",
      "direct",
      { route: { connectorId: "mcp", resourceId: sourceId, resourceRevision: 1, toolName }, args },
    ];
    const mail = await this.prisma.externalEffect.create({
      data: {
        spaceId: run.spaceId,
        runId: run.id,
        kind: "get_email",
        idempotencyKey: `journey-mail:${roleId}`,
        status: "completed",
        request: nativeRequest(servers["journey-mail"]!, "get_email", { id: campaign.leadId }),
        result: { structuredContent: this.email(campaign) },
      },
    });
    const available = await this.prisma.externalEffect.create({
      data: {
        spaceId: run.spaceId,
        runId: run.id,
        kind: "suggest_time",
        idempotencyKey: `journey-availability:${roleId}`,
        status: "completed",
        request: nativeRequest(servers["journey-calendar"]!, "suggest_time", {
          attendeeEmails: ["recruiter@example.test"],
          startTime: campaign.start,
          endTime: campaign.end,
          durationMinutes: 30,
        }),
        result: {
          structuredContent: {
            timeSlots: [{ start: { dateTime: campaign.start }, end: { dateTime: campaign.end } }],
          },
        },
      },
    });
    const plan = await createRecruitingSchedulingPlan(
      this.prisma,
      { ...scope, email: "fixture@example.test", isDeploymentOwner: false },
      {
        threadId: run.threadId,
        roleId,
        expectedRoleRevision: role.revision,
        originalEmail: {
          threadId: run.threadId,
          roleId,
          emailId: campaign.leadId,
          sourceId: servers["journey-mail"]!,
          providerMessageId: campaign.leadId,
          providerThreadId: `thread-${campaign.leadId}`,
          campaignId: campaign.id,
          eaccount: "recruiter@example.test",
          savedRead: { effectId: mail.id, linkedRunId: run.id, messageId: run.sourceMessageId! },
          sourceName: "journey-mail",
          sender: email,
          subject: "Interested in the interview",
          date: new Date().toISOString(),
          snippet: false,
        },
        candidate: { candidateKey, name: person, email, timeZone: "America/Chicago" },
        interviewer: {
          name: "Recruiter",
          email: "recruiter@example.test",
          timeZone: "America/Chicago",
        },
        calendar: {
          provider: "google_calendar",
          sourceId: servers["journey-calendar"]!,
          sourceRevision: 1,
          availabilityEffectId: available.id,
          start: campaign.start,
          end: campaign.end,
          lengthInMinutes: 30,
        },
      },
    );
    const booking = this.event(campaign);
    const bookingEffect = await this.prisma.externalEffect.create({
      data: {
        spaceId: run.spaceId,
        runId: run.id,
        kind: "connector",
        idempotencyKey: `journey-booking:${roleId}`,
        status: "intended",
        request: nativeRequest(
          servers["journey-calendar"]!,
          "create_event",
          googleEventArguments(plan),
        ),
        result: { structuredContent: booking },
      },
    });
    await bindRecruitingSchedulingOperation(
      this.prisma,
      { ...scope, email: "fixture@example.test", isDeploymentOwner: false },
      { threadId: run.threadId, planId: plan.id, operation: "book", effectId: bookingEffect.id },
    );
    await this.prisma.externalEffect.update({
      where: { id: bookingEffect.id },
      data: { status: "completed", result: { structuredContent: booking } },
    });
    await this.prisma.routine.create({
      data: {
        ...scope,
        botId: run.botId,
        threadId: run.threadId,
        name: `${title} follow up`,
        prompt: "Read upcoming interviews and report changes.",
        crons: [],
        active: false,
        notify: false,
      },
    });
    this.records.push({ kind: "role", operation: title });
  }

  readonly fetch =
    (fallback: typeof globalThis.fetch): typeof globalThis.fetch =>
    async (input, init) => {
      const url = urlFromPinnedFetch(input, init);
      if (url.hostname === "api.instantly.ai") {
        const body = parseBody(init?.body);
        const id = url.searchParams.get("id") ?? url.pathname.split("/").at(-1) ?? body.campaign;
        const campaign = this.campaigns.get(id ?? "") ?? [...this.campaigns.values()][0];
        this.records.push({ kind: "mail", operation: url.pathname });
        if (url.pathname.endsWith("analytics/overview"))
          return Response.json({
            emails_sent_count: 4,
            open_count_unique: 3,
            reply_count_unique: 1,
          });
        if (url.pathname.endsWith("leads/list"))
          return Response.json({
            items: campaign
              ? [
                  {
                    id: campaign.leadId,
                    email: campaign.email,
                    first_name: "Morgan",
                    last_name: campaign.person.split(" ")[1],
                    status: 1,
                  },
                ]
              : [],
          });
        if (url.pathname.includes("/emails")) {
          const campaignId =
            url.searchParams.get("campaign_id") ?? url.searchParams.get("campaign") ?? campaign?.id;
          const matched = this.campaigns.get(campaignId!);
          return Response.json({
            items: matched ? [this.email(matched)] : [],
          });
        }
        if (url.pathname.includes("/accounts")) {
          const sender = {
            email: "recruiter@example.test",
            first_name: "Morgan",
            last_name: "Reed",
            status: 1,
            setup_pending: false,
          };
          if (url.pathname.endsWith("/accounts")) return Response.json({ items: [sender] });
          return decodeURIComponent(url.pathname.split("/").at(-1)!) === sender.email
            ? Response.json(sender)
            : new Response(null, { status: 404 });
        }
        return Response.json(
          campaign
            ? {
                id: campaign.id,
                name: campaign.name,
                status: 1,
                stop_on_reply: true,
                email_list: ["recruiter@example.test"],
                sequences: [
                  {
                    steps: [
                      {
                        type: "email",
                        delay: 0,
                        variants: [{ subject: "Your next role", body: "Hello Morgan" }],
                      },
                    ],
                  },
                ],
              }
            : {},
        );
      }
      if (
        [
          "calendarmcp.googleapis.com",
          "mcp.instantly.ai",
          "mcp.exa.ai",
          "mcp.fullenrich.com",
        ].includes(url.hostname)
      ) {
        const body = parseBody(init?.body);
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: body.params?.protocolVersion ?? "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "offline-recruiting-provider", version: "1" },
            },
          });
        const tools =
          url.hostname === "calendarmcp.googleapis.com"
            ? ["list_events", "get_event", "suggest_time", "create_event"]
            : url.hostname === "mcp.instantly.ai"
              ? ["get_email", "list_emails"]
              : [];
        if (body.method === "tools/list")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: tools.map((name) => ({
                name,
                description: name,
                inputSchema: {
                  type: "object",
                  properties:
                    name === "list_emails"
                      ? {
                          campaign_id: { type: "string" },
                          limit: { type: "number" },
                          starting_after: { type: "string" },
                        }
                      : {},
                  additionalProperties: true,
                },
                annotations: { readOnlyHint: name !== "create_event" },
              })),
            },
          });
        if (url.hostname === "mcp.instantly.ai") {
          const name = body.params?.name;
          const args = body.params?.arguments ?? {};
          const campaign = [...this.campaigns.values()].find((row) =>
            name === "list_emails"
              ? row.id === args.campaign_id
              : row.leadId === (args.id ?? args.email_id),
          );
          if (!campaign || (name !== "get_email" && name !== "list_emails"))
            throw new Error("Unexpected offline mail request");
          this.records.push({ kind: "mail", operation: name });
          const result =
            name === "list_emails" ? { items: [this.email(campaign)] } : this.email(campaign);
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: result,
              content: [{ type: "text", text: JSON.stringify(result) }],
            },
          });
        }
        this.records.push({ kind: "calendar", operation: body.params?.name ?? "unknown" });
        const result = {
          events: [...this.campaigns.values()].map((campaign) => this.event(campaign)),
        };
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: result,
            content: [{ type: "text", text: JSON.stringify(result) }],
          },
        });
      }
      return fallback(input, init);
    };
  /** The interview's Google Calendar event, inviting the candidate and the recruiter. */
  private event(campaign: {
    email: string;
    person: string;
    bookingUid: string;
    start: string;
    end: string;
  }) {
    return {
      id: campaign.bookingUid,
      status: "confirmed",
      summary: `${campaign.person} interview`,
      start: { dateTime: campaign.start, timeZone: "America/Chicago" },
      end: { dateTime: campaign.end, timeZone: "America/Chicago" },
      attendees: [
        { email: campaign.email, displayName: campaign.person },
        { email: "recruiter@example.test" },
      ],
    };
  }
  private email(campaign: { id: string; email: string; person: string; leadId: string }) {
    return {
      id: campaign.leadId,
      timestamp_created: this.observedAt,
      timestamp_email: this.observedAt,
      message_id: `<${campaign.leadId}@example.test>`,
      subject: "Interested in the interview",
      from_address_email: campaign.email,
      to_address_email_list: "recruiter@example.test",
      body: { text: `Hi, this is ${campaign.person}. I would like to interview.` },
      organization_id: "11111111-1111-4111-8111-111111111111",
      campaign_id: campaign.id,
      lead: campaign.email,
      lead_id: campaign.leadId,
      eaccount: "recruiter@example.test",
      ue_type: 2,
      thread_id: `thread-${campaign.leadId}`,
    };
  }
}

function urlFromPinnedFetch(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
    const host = new Headers(init?.headers).get("host");
    if (host) url.host = host;
  }
  return url;
}

type FixtureRequest = {
  campaign?: string;
  id?: string | number;
  method?: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
};
function parseBody(body: RequestInit["body"] | undefined): FixtureRequest {
  if (body instanceof ArrayBuffer)
    return JSON.parse(new TextDecoder().decode(new Uint8Array(body)));
  if (body instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(body));
  return typeof body === "string" ? JSON.parse(body) : {};
}
