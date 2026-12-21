import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AdapterContext, ConnectorProvider } from "@rakazo/adapter-kit";
import type { Actor, RecruitingSequenceInput, RecruitingSequenceOutput } from "@rakazo/contracts";
import { RecruitingSequenceInputSchema, RecruitingSequenceOutputSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db"
import { getRecruitingWorkspace } from "@rakazo/domain/roles"
import { rememberRecruitingSequenceObservation } from "@rakazo/domain/outreach";
import { senderNames } from "@rakazo/agent/tools/card-sender-names";
import { campaignFieldRefusal } from "./campaign-send-card.js";
import { confirmedRecipients } from "./campaign-send-record.js";
import { describeCampaignActivation, queuedEmailPreview } from "./instantly-native-writes.js";
import type { RecruitingThreadTarget } from "./recruiting-reads.js";
import { getRecruitingRoleCampaign } from "./recruiting-reads.js";

/** The mail service's status for a lead whose email bounced. */
const BOUNCED = -1;
/** The mail service's status for a campaign that has not started sending. */
const DRAFT = 0;

/**
 * Web drafts share native REST authorization. This closed operation set cannot activate or send,
 * except send_now: people already confirmed on a send card and waiting in the campaign go now,
 * confirmed by the recruiter's press on the page's dialog that listed them.
 */
export async function executeRecruitingSequence(
  deps: {
    prisma: PrismaClient;
    connectors: Pick<ConnectorProvider, "execute">;
    signal?: AbortSignal;
    reauthorize: () => Promise<RecruitingThreadTarget>;
    stillAuthorized: () => Promise<boolean>;
    deferSequenceObservation?: (work: () => Promise<void>) => void;
  },
  actor: Actor,
  target: RecruitingThreadTarget,
  value: RecruitingSequenceInput,
): Promise<RecruitingSequenceOutput> {
  const input = RecruitingSequenceInputSchema.parse(value);
  const workspace = await getRecruitingWorkspace(deps.prisma, actor, { threadId: target.threadId });
  if (workspace?.role.id !== input.roleId) throw new IsolationError();
  const botIds = target.kind === "group" ? target.memberBotIds : [target.botId];
  const assignmentWhere = {
    userId: actor.userId,
    spaceId: actor.spaceId,
    ...(input.serverId ? { serverId: input.serverId } : {}),
    botId: { in: botIds },
    server: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      enabled: true,
      endpoint: "https://mcp.instantly.ai/mcp",
      transport: "streamable_http" as const,
    },
  };
  const assignment = await deps.prisma.botMcpServer.findFirst({
    where: assignmentWhere,
    orderBy: { botId: "asc" },
    include: { server: true },
  });
  if (!assignment) throw new IsolationError();
  const guard = async () => {
    if (!(await deps.stillAuthorized()) || !isDeepStrictEqual(await deps.reauthorize(), target))
      throw new IsolationError();
    const current = await deps.prisma.botMcpServer.findFirst({
      where: { ...assignmentWhere, botId: assignment.botId },
      include: { server: true },
    });
    const role = await getRecruitingWorkspace(deps.prisma, actor, { threadId: target.threadId });
    if (
      !current ||
      !isDeepStrictEqual(current, assignment) ||
      role?.role.id !== input.roleId ||
      !isDeepStrictEqual(role.crmTarget, workspace.crmTarget)
    )
      throw new IsolationError();
  };
  const run =
    input.operation === "create" || input.operation === "save" || input.operation === "send_now"
      ? await deps.prisma.run.findFirst({
          where: {
            threadId: target.threadId,
            botId: assignment.botId,
            userId: actor.userId,
            spaceId: actor.spaceId,
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        })
      : null;
  let shownSenders = (shown: RecruitingSequenceOutput): Partial<RecruitingSequenceOutput> => ({
    mailboxes: [],
    ...(shown.campaign ? { campaign: { ...shown.campaign, eaccount: null } } : {}),
  });
  let observedRead: { roleId: string; campaignId: string; observedAt: string } | undefined;
  const remember = (raw: unknown) => {
    const result = RecruitingSequenceOutputSchema.parse(raw);
    if (
      result.campaign &&
      observedRead?.roleId === input.roleId &&
      observedRead.campaignId === result.campaign.id
    ) {
      const snapshot = {
        botId: assignment.botId,
        roleId: input.roleId,
        threadId: target.threadId,
        serverId: assignment.server.id,
        sourceRevision: assignment.server.revision,
        observedAt: observedRead.observedAt,
        campaign: { ...result.campaign, stopOnReply: result.campaign.stopOnReply ?? null },
      };
      deps.deferSequenceObservation?.(async () => {
        await guard();
        await rememberRecruitingSequenceObservation(deps.prisma, actor, snapshot);
      });
    }
    return {
      ...result,
      ...shownSenders(result),
      sourceRevision: assignment.server.revision,
      ...(observedRead ? { observedAt: observedRead.observedAt } : {}),
    };
  };
  const context: AdapterContext = {
    reauthorize: guard,
    recruitingCampaignSourceRevision: assignment.server.revision,
    onRecruitingCampaignRead: (read) => {
      observedRead = read;
    },
    operationId: randomUUID(),
    traceId: randomUUID(),
    userId: actor.userId,
    spaceId: actor.spaceId,
    botId: assignment.botId,
    ...(run ? { runId: run.id } : {}),
    signal: deps.signal ?? AbortSignal.timeout(30_000),
  };
  const call = async (
    tool:
      | "get_campaign"
      | "get_role_draft"
      | "ensure_role_campaign"
      | "change_role_emails"
      | "pause_campaign"
      | "activate_campaign"
      | "list_leads"
      | "update_lead_interest",
    args: Record<string, unknown>,
  ) => {
    await guard();
    observedRead = undefined;
    let result: unknown;
    for await (const event of deps.connectors.execute(
      {
        tool: `native_instantly_${tool}`,
        route: {
          connectorId: "mcp",
          resourceId: assignment.server.id,
          resourceRevision: assignment.server.revision,
          toolName: `native_instantly_${tool}`,
        },
        executionId: randomUUID(),
        args,
      },
      context,
    )) {
      if (event.type === "error") throw new Error("Could not save this sequence");
      if (event.type === "result")
        result = (event.data as { structuredContent?: { result?: unknown } })?.structuredContent
          ?.result;
    }
    await guard();
    return result;
  };
  if (input.operation === "response") {
    const source = await getRecruitingRoleCampaign(deps, actor, target, {
      campaignId: input.campaignId,
      serverId: input.serverId,
    });
    await guard();
    if (
      source.status !== "ready" ||
      source.serverId !== input.serverId ||
      source.campaign?.id !== input.campaignId
    )
      throw new IsolationError();
    const readMember = async () => {
      const result = (await call("list_leads", {
        campaign_id: input.campaignId,
        email: input.email,
        limit: 2,
      })) as {
        items?: Array<{ email?: string; campaign?: string; lt_interest_status?: number | null }>;
      };
      const matches =
        result?.items?.filter(
          (lead) =>
            lead.email?.toLowerCase() === input.email.toLowerCase() &&
            lead.campaign === input.campaignId,
        ) ?? [];
      if (matches.length !== 1) throw new IsolationError();
      return matches[0]!;
    };
    await readMember();
    const interest = input.response === "none" ? null : input.response === "interested" ? 1 : -1;
    await call("update_lead_interest", {
      lead_email: input.email,
      campaign_id: input.campaignId,
      interest_value: interest,
    });
    const observed = await readMember();
    return RecruitingSequenceOutputSchema.parse({
      roleId: input.roleId,
      roleTitle: workspace.role.title,
      mailboxes: [],
      campaign: null,
      response: {
        email: input.email,
        interest,
        state: observed.lt_interest_status === interest ? "saved" : "pending",
      },
    });
  }
  if (input.operation === "pause") {
    const current = RecruitingSequenceOutputSchema.parse(
      await call("get_role_draft", { role_id: input.roleId, campaign_id: input.campaignId }),
    );
    if (current.campaign?.id !== input.campaignId) throw new IsolationError();
    await call("pause_campaign", { campaign_id: input.campaignId });
  }
  if (input.operation === "preview_send_now" || input.operation === "send_now") {
    const source = await getRecruitingRoleCampaign(deps, actor, target, {
      serverId: input.serverId,
      campaignId: input.campaignId,
    });
    await guard();
    if (
      source.status !== "ready" ||
      source.serverId !== input.serverId ||
      source.campaign?.id !== input.campaignId
    )
      throw new IsolationError();
    const lower = (email: string) => email.trim().toLowerCase();
    const queued = source.leads
      .filter((lead) => !lead.contactedAt && lead.status !== BOUNCED)
      .map((lead) => lower(lead.email));
    if (
      source.nextLeadCursor ||
      source.leadsComplete === false ||
      source.leads.some((lead) => lead.contactedAt === undefined)
    )
      throw new Error("The whole queue could not be read.");
    const confirmed = await confirmedRecipients(deps.prisma, actor, input.campaignId);
    const unconfirmed = queued.filter((email) => !confirmed.has(email));
    if (unconfirmed.length)
      throw new Error(
        `Nothing was sent: no send card confirmed ${unconfirmed.join(", ")} for this campaign.`,
      );
    if (input.operation === "preview_send_now") {
      const display = await describeCampaignActivation(
        async (tool, args) =>
          (await call(
            tool === "native_instantly_get_campaign" ? "get_campaign" : "list_leads",
            args,
          )) as Record<string, unknown> | undefined,
        input.campaignId,
        null,
        null,
        undefined,
        true,
      );
      const refusal = campaignFieldRefusal(display);
      if (refusal) throw new Error(refusal);
      const preview = queuedEmailPreview(input.campaignId, display);
      const emails = new Set(preview.emails.map((row) => lower(row.email)));
      if (emails.size !== queued.length || queued.some((email) => !emails.has(email)))
        throw new Error("The queue changed while reading the emails.");
      return RecruitingSequenceOutputSchema.parse({
        roleId: input.roleId,
        roleTitle: workspace.role.title,
        campaign: null,
        mailboxes: [],
        sendNowPreview: preview,
      });
    }
    if (!run) throw new IsolationError();
    const shown = new Set(input.recipients.map(lower));
    if (queued.length !== shown.size || queued.some((email) => !shown.has(email)))
      throw new Error("Nothing was sent: the people waiting are not the ones the page showed.");
    context.sendNowRevision = input.expectedRevision;
    // One press, one send-now: the same press arriving again changes nothing.
    const idempotencyKey = `instantly-send-now:${actor.spaceId}:${input.campaignId}:${input.clientNonce}`;
    const pressed = await deps.prisma.externalEffect.findUnique({ where: { idempotencyKey } });
    if (pressed && pressed.spaceId !== actor.spaceId) throw new IsolationError();
    if (pressed && pressed.status !== "completed")
      throw new Error("This press did not complete. Review the queue again.");
    if (!pressed) {
      await deps.prisma.externalEffect.create({
        data: {
          spaceId: actor.spaceId,
          runId: run.id,
          kind: "instantly_send_now",
          status: "executing",
          idempotencyKey,
          request: {
            serverId: input.serverId,
            campaignId: input.campaignId,
            recipients: queued,
            expectedRevision: input.expectedRevision,
            confirmedOn: "page",
          },
        },
      });
      try {
        const sent = await call("activate_campaign", {
          campaign_id: input.campaignId,
          send_now: true,
        });
        await deps.prisma.externalEffect.update({
          where: { idempotencyKey },
          data: { status: "completed", result: (sent ?? {}) as Prisma.InputJsonValue },
        });
      } catch (error) {
        await deps.prisma.externalEffect.update({
          where: { idempotencyKey },
          data: { status: "failed" },
        });
        throw error;
      }
    }
  }
  // The page saves the role's one set of emails through the agent's own writes: the role's emails
  // before sending (ensure_role_campaign), and a change once sending, which the recruiter confirmed
  // on the page (change_role_emails; the press stands in for its card).
  if (input.operation === "create" || input.operation === "save") {
    const current = RecruitingSequenceOutputSchema.parse(
      await call("get_role_draft", { role_id: input.roleId }),
    );
    const campaign = current.campaign;
    if (input.operation === "save") {
      if (campaign?.id !== input.campaignId) throw new IsolationError();
      if (campaign.revision !== input.expectedRevision)
        throw new Error("These emails changed since you opened them. Open them again.");
    } else if (campaign) throw new Error("This role already has its emails. Open them to edit.");
    const steps = input.draft.steps;
    if (campaign && campaign.status !== DRAFT) {
      if (input.operation !== "save" || !input.confirmChange)
        throw new Error("Confirm the change before it goes to people not yet reached.");
      await call("change_role_emails", { role_id: input.roleId, steps });
    } else
      await call("ensure_role_campaign", {
        role_id: input.roleId,
        steps,
        // A saved role keeps its mailbox and sending hours; the page edits only its emails.
        ...(campaign
          ? {}
          : {
              eaccount: input.draft.eaccount,
              timezone: input.draft.timezone,
              send_hours: input.draft.send_hours,
            }),
      });
  }
  const result = await call("get_role_draft", { role_id: input.roleId });
  // The page shows each sending address as its sender name, never the address (maintainer
  // decision 2026-12-18), the same names the agent and the send cards see.
  const names = await senderNames(deps.prisma, actor);
  shownSenders = (shown) => ({
    mailboxes: [...new Set(shown.mailboxes.flatMap((address) => names?.nameOf(address) ?? []))],
    ...(shown.campaign
      ? {
          campaign: { ...shown.campaign, eaccount: names?.nameOf(shown.campaign.eaccount) ?? null },
        }
      : {}),
  });
  return remember({
    ...(result as object),
    roleBrief: workspace.revision?.brief ?? null,
  });
}
