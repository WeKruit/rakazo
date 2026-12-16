import { createHash } from "node:crypto";
import type {
  Actor,
  RecruitingSchedulingPlan,
  RecruitingSchedulingPlanInput,
  RecruitingSchedulingPrepareInput,
} from "@rakazo/contracts";
import {
  eventMeetingLink,
  ExternalMeetingSchema,
  isGoogleMeetUrl,
  isMeetingLinkUrl,
  RecruitingCrmImportArgsSchema,
  RecruitingSchedulingPlanInputSchema,
  RecruitingSchedulingPlanSchema,
  RecruitingSchedulingSlotSchema,
} from "@rakazo/contracts";
import {
  GMAIL_MCP_ENDPOINT,
  INSTANTLY_MCP_ENDPOINT,
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  parseRecruitingCrmImportReceipt,
  recruitingMailSourceRead,
} from "@rakazo/core";
import { mcpObject, stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "./client.js";
import type { RoleFence } from "./recruiting-role-fences.js";
import { fenceThreadRole } from "./recruiting-role-fences.js";
import { Prisma } from "./client.js";
import { getRecruitingWorkspace } from "./recruiting.js";
import { roleCampaignBinding, roleCampaignKey } from "./role-campaigns.js";
import { confirmInterviewClock } from "./scheduling-clock.js";
import { assertSpaceMembership, IsolationError } from "./scope.js";
import { reviewedCandidateAddresses } from "./recruiting-gmail-contact-addresses.js";

type Tx = Prisma.TransactionClient;
type Owner = Pick<Actor, "spaceId" | "userId">;
const KIND = "recruiting_scheduling_plan";
const LIMIT = 100;
const obj = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
function call(request: unknown) {
  const direct = boundDirectApprovalDetails(request, "__rakazoCatalogTool");
  const catalog = catalogApprovalDetails(request, "__rakazoCatalogTool");
  const route = direct?.route ?? catalog?.route;
  const args = obj(direct?.args ?? catalog?.args.arguments);
  if (
    !route ||
    route.connectorId !== "mcp" ||
    typeof route.resourceId !== "string" ||
    typeof route.resourceRevision !== "number" ||
    !args
  )
    throw new IsolationError();
  return {
    route: { ...route, resourceId: route.resourceId, resourceRevision: route.resourceRevision },
    args,
  };
}
/** Use the same receipt for immediate readback and the saved confirmation check. */
export function schedulingReceipt(result: unknown) {
  const envelope = obj(result);
  const body = envelope && mcpObject(envelope);
  const value = obj(body?.result) ?? body;
  if (!value || [envelope, body, value].some(row =>
    row?.error || row?.isError || row?.uncertain || row?.status === "error")) return undefined;
  return value;
}
function successful(effect: { status: string; result: unknown }) {
  const value = effect.status === "completed" && schedulingReceipt(effect.result);
  if (!value) throw new IsolationError();
  return value;
}
async function scope(prisma: PrismaClient, actor: Actor, threadId: string) {
  await assertSpaceMembership(prisma, actor);
  const workspace = await getRecruitingWorkspace(prisma, actor, { threadId });
  // A booking belongs to a saved role; this conversation has none (play schedule-interview,
  // b323fcb6: the bare "Resource not found" led Kruit to ask the recruiter to "link a role").
  if (!workspace)
    throw new IsolationError(
      "No role is saved in this conversation, so no plan can be prepared here.",
    );
  return workspace;
}
async function lockScope(
  tx: Tx,
  actor: Actor,
  input: { threadId: string; roleId: string; expectedRoleRevision: number },
) {
  await assertSpaceMembership(tx, actor);
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM threads WHERE id=${input.threadId} AND "spaceId"=${actor.spaceId} AND "userId"=${actor.userId} FOR NO KEY UPDATE`,
  );
  const thread = await tx.thread.findFirst({
    where: {
      id: input.threadId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      activeRecruitingRoleId: input.roleId,
    },
  });
  const role = await tx.recruitingRole.findFirst({
    where: {
      id: input.roleId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      revision: input.expectedRoleRevision,
      archivedAt: null,
    },
  });
  if (!thread) throw new IsolationError();
  if (!role)
    throw new IsolationError(`The role is not at revision ${input.expectedRoleRevision}, or is archived.`);
}
async function effect(tx: Tx, actor: Actor, threadId: string, id: string) {
  const row = await tx.externalEffect.findFirst({
    where: {
      id,
      spaceId: actor.spaceId,
      run: { spaceId: actor.spaceId, userId: actor.userId, threadId },
    },
    include: { run: true },
  });
  if (!row) throw new IsolationError(`No tool result ${id} exists in this conversation.`);
  return row;
}
/** The bot holds these tools on this exact, enabled source of its owner. */
async function grantSource(
  tx: Tx,
  actor: Owner,
  source: { resourceId: string; resourceRevision: number },
  botId: string,
  tools: readonly string[],
) {
  const server = await tx.mcpServer.findFirst({
    where: {
      id: source.resourceId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      enabled: true,
      revision: source.resourceRevision,
    },
  });
  const assignment = await tx.botMcpServer.findFirst({
    where: {
      serverId: source.resourceId,
      botId,
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
  });
  const allowed = assignment?.allowedTools;
  // Local Instantly tools ride the official server's get_email + list_emails grant, as the
  // executor authorizes them.
  const required = tools.flatMap((tool) =>
    tool.startsWith("native_instantly_") ? ["get_email", "list_emails"] : [tool],
  );
  if (
    !server ||
    !assignment ||
    (!assignment.allowAllTools &&
      (!Array.isArray(allowed) || !required.every((tool) => allowed.includes(tool))))
  )
    throw new IsolationError();
}
async function grant(tx: Tx, actor: Owner, row: Awaited<ReturnType<typeof effect>>) {
  const native = call(row.request);
  await grantSource(tx, actor, native.route, row.run.botId, [native.route.toolName]);
  return native;
}
/** The tools a plan's own Google Calendar must grant the bot that books it. */
const CALENDAR_TOOLS = ["create_event", "get_event"] as const;
/**
 * The free times a Google Calendar suggest_time read returned, as plan slots. Only a read for one
 * interview length counts: its slots are that length.
 */
function slots(row: Awaited<ReturnType<typeof effect>>) {
  const { route, args } = call(row.request);
  if (route.toolName !== "suggest_time" || typeof args.durationMinutes !== "number") return [];
  const body = successful(row);
  const times = Array.isArray(body.timeSlots) ? body.timeSlots : [];
  return times.flatMap((value) => {
    const start = obj(obj(value)?.start)?.dateTime;
    const end = obj(obj(value)?.end)?.dateTime;
    if (typeof start !== "string" || typeof end !== "string") return [];
    const parsed = RecruitingSchedulingSlotSchema.safeParse({
      provider: "google_calendar",
      sourceId: route.resourceId,
      sourceRevision: route.resourceRevision,
      availabilityEffectId: row.id,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      lengthInMinutes: (Date.parse(end) - Date.parse(start)) / 60_000,
    });
    return parsed.success && parsed.data.lengthInMinutes === args.durationMinutes
      ? [parsed.data]
      : [];
  });
}
async function importedCandidate(
  tx: Tx,
  actor: Actor,
  input: RecruitingSchedulingPlanInput,
  workspace: Awaited<ReturnType<typeof scope>>,
) {
  const target = workspace.crmTarget?.target;
  if (!target || !input.candidate.candidateKey) return null;
  const imports = await tx.recruitingCrmImport.findMany({
    where: {
      occurrence: { roleId: input.roleId, candidateKey: input.candidate.candidateKey },
      effect: { spaceId: actor.spaceId, run: { spaceId: actor.spaceId, userId: actor.userId } },
    },
    include: { effect: { include: { run: true } }, occurrence: true },
    take: LIMIT + 1,
  });
  if (imports.length > LIMIT) throw new IsolationError();
  const ids = new Set<string>();
  for (const imported of imports) {
    try {
      const native = await grant(tx, actor, imported.effect);
      const args = RecruitingCrmImportArgsSchema.parse(native.args);
      if (args.p_linkedin_url !== imported.occurrence.linkedinUrl) continue;
      const receipt = parseRecruitingCrmImportReceipt(imported.effect, target, args);
      if (receipt) ids.add(receipt.candidate_id);
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
    }
  }
  if (ids.size !== 1) return null;
  return [...ids][0]!;
}
/** A full Gmail read is evidence for one message. Its role and mailbox come from the
 * stored inbound correspondence, which is assigned by intake or the recruiter's role choice. */
async function gmailOriginal(
  tx: Pick<Tx, "mcpServer" | "recruitingInboxMessage">,
  actor: Actor,
  roleId: string,
  mail: Awaited<ReturnType<typeof effect>>,
  messageId: string,
) {
  const { route, args } = call(mail.request);
  if (route.toolName !== "get_thread" && route.toolName !== "get_message") return null;
  const body = successful(mail);
  const isThread = route.toolName === "get_thread";
  if (
    (isThread ? args.threadId : args.messageId) !== body.id ||
    (!isThread && body.id !== messageId) ||
    (args.messageFormat !== undefined &&
      !["MESSAGE_FORMAT_UNSPECIFIED", "FULL_CONTENT", "PLAIN_TEXT"].includes(
        String(args.messageFormat),
      ))
  )
    return null;
  const messages = isThread && Array.isArray(body.messages) ? body.messages.map(obj) : [body];
  const matches = messages.filter((row) => row?.id === messageId);
  const row = matches[0];
  const threadId = isThread ? body.id : row?.threadId;
  if (
    matches.length !== 1 ||
    !row ||
    typeof threadId !== "string" ||
    !threadId ||
    (row.threadId !== undefined && row.threadId !== threadId) ||
    (typeof row.plaintextBody !== "string" && typeof row.htmlBody !== "string") ||
    typeof row.sender !== "string" ||
    !Array.isArray(row.toRecipients)
  )
    return null;
  const source = await tx.mcpServer.findFirst({
    where: {
      id: route.resourceId,
      revision: route.resourceRevision,
      userId: actor.userId,
      spaceId: actor.spaceId,
      enabled: true,
      endpoint: GMAIL_MCP_ENDPOINT,
    },
    select: { name: true },
  });
  if (!source) return null;
  const address = (value: string) =>
    (value.match(/^[^<>]*<([^<>]+)>$/)?.[1] ?? value).trim().toLowerCase();
  const sender = address(row.sender);
  const owners = await tx.recruitingInboxMessage.findMany({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      sourceId: route.resourceId,
      direction: "received",
      sourceKind: "observed",
      organizationId: null,
      AND: [
        { email: { path: ["providerMessageId"], equals: messageId } },
        { email: { path: ["providerThreadId"], equals: threadId } },
      ],
    },
    select: { roleId: true, email: true },
  });
  const local = owners.filter((entry) => entry.roleId === roleId);
  if (!local.length || owners.some((entry) => entry.roleId && entry.roleId !== roleId)) return null;
  const stored = obj(local[0]!.email);
  const mailbox = stored?.eaccount;
  const storedSender = typeof stored?.sender === "string" ? address(stored.sender) : null;
  if (
    typeof mailbox !== "string" ||
    !mailbox ||
    sender !== storedSender ||
    sender === mailbox.toLowerCase() ||
    !row.toRecipients.some(
      (recipient) => typeof recipient === "string" && address(recipient) === mailbox.toLowerCase(),
    )
  )
    return null;
  return {
    id: messageId,
    thread_id: threadId,
    eaccount: mailbox,
    from_address_email: sender,
    subject: row.subject,
    timestamp_email: row.date,
    body: { text: row.plaintextBody, html: row.htmlBody },
    candidateKey: stored?.candidateKey,
    sourceName: source.name,
  };
}
async function verify(
  tx: Tx,
  actor: Actor,
  input: RecruitingSchedulingPlanInput,
  workspace: Awaited<ReturnType<typeof scope>>,
  runId: string,
  retained?: Pick<RecruitingSchedulingPlan, "mailRead" | "mailSourceId" | "mailSourceRevision">,
) {
  await lockScope(tx, actor, input);
  if (
    workspace.role.id !== input.roleId ||
    (input.originalEmail &&
      (input.originalEmail.roleId !== input.roleId ||
        input.originalEmail.threadId !== input.threadId))
  )
    throw new IsolationError();
  if (workspace.role.revision !== input.expectedRoleRevision)
    throw new IsolationError(
      `The role is at revision ${workspace.role.revision}; this plan names revision ${input.expectedRoleRevision}.`,
    );
  // The recruiter's confirmation on the booking card is the check on the time; the calendar is
  // the one the run's bot may book on.
  const run = await tx.run.findFirst({
    where: {
      id: runId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      threadId: input.threadId,
    },
  });
  if (!run) throw new IsolationError();
  if (run.initialRecruitingRoleRevisionId !== workspace.role.currentRevisionId)
    throw new IsolationError("The role's requirements changed after this turn started.");
  await grantSource(
    tx,
    actor,
    {
      resourceId: input.calendar.sourceId,
      resourceRevision: input.calendar.sourceRevision,
    },
    run.botId,
    CALENDAR_TOOLS,
  );
  // A person the recruiter named only by address never wrote: the booking card shows their
  // address, and the recruiter's confirmation there is the check.
  const original = input.originalEmail;
  if (!original)
    return {
      run,
      originalEmail: null,
      mailSourceRevision: null,
      mailSourceId: null,
      mailRead: null,
    };
  const saved = retained?.mailRead ?? original.savedRead;
  let mail: Awaited<ReturnType<typeof effect>>;
  if (saved) mail = await effect(tx, actor, input.threadId, saved.effectId);
  else {
    const target = workspace.crmTarget?.target;
    if (!original.crm || !target || original.sourceId !== target.mcpServerId)
      throw new IsolationError("Read the original email before preparing a scheduling plan");
    const rows = await tx.externalEffect.findMany({
      where: {
        spaceId: actor.spaceId,
        run: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          threadId: input.threadId,
          initialRecruitingRoleRevisionId: workspace.role.currentRevisionId,
        },
      },
      include: { run: true },
      orderBy: { createdAt: "desc" },
      take: LIMIT + 1,
    });
    if (rows.length > LIMIT) throw new IsolationError("Original email proof search is incomplete");
    const matches: typeof rows = [];
    const seen = new Set<string>();
    for (const row of rows) {
      try {
        const candidate = call(row.request);
        if (
          !["get_email", "native_instantly_get_email"].includes(candidate.route.toolName) ||
          candidate.args.id !== original.providerMessageId ||
          seen.has(candidate.route.resourceId)
        )
          continue;
        seen.add(candidate.route.resourceId);
        await grant(tx, actor, row);
        const value = successful(row);
        if (
          value.id === original.providerMessageId &&
          value.thread_id === original.providerThreadId &&
          value.eaccount === original.eaccount &&
          value.from_address_email === input.candidate.email &&
          value.campaign_id === original.campaignId
        )
          matches.push(row);
      } catch (error) {
        if (!(error instanceof IsolationError)) throw error;
      }
    }
    if (matches.length !== 1)
      throw new IsolationError("The original email needs one exact authorized native read");
    mail = matches[0]!;
  }
  if (mail.run.initialRecruitingRoleRevisionId !== workspace.role.currentRevisionId)
    throw new IsolationError("The saved read of the original email was made before the role's requirements last changed.");
  const native = await grant(tx, actor, mail);
  if (native.route.toolName === "get_thread" || native.route.toolName === "get_message") {
    const email = await gmailOriginal(tx, actor, input.roleId, mail, original.providerMessageId);
    const key = input.candidate.candidateKey;
    if (
      !email ||
      !saved ||
      mail.runId !== saved.linkedRunId ||
      mail.run.sourceMessageId !== saved.messageId ||
      original.crm ||
      original.campaignId ||
      original.sourceId !== native.route.resourceId ||
      original.providerThreadId !== email.thread_id ||
      (original.eaccount && original.eaccount !== email.eaccount) ||
      input.candidate.email.toLowerCase() !== email.from_address_email
    )
      throw new IsolationError(
        "The Gmail original does not match this role, mailbox and candidate.",
      );
    if (
      key && key !== email.candidateKey &&
      key !== `email:${email.from_address_email}` && key !== email.from_address_email
    ) {
      const reviewed = email.candidateKey ? [] : await reviewedCandidateAddresses(
        tx, actor, input.roleId, [email.from_address_email],
        { sourceId: original.sourceId, providerThreadId: email.thread_id, eaccount: email.eaccount },
      );
      if (!reviewed.some((binding) =>
        !binding.ambiguous && binding.candidateKey === key &&
        binding.sourceId === original.sourceId &&
        binding.threadId === email.thread_id && binding.mailbox === email.eaccount
      ))
        throw new IsolationError("The selected candidate is not verified on this Gmail conversation.");
    }
    // The agent booking now must still be allowed to read this exact original.
    await grantSource(tx, actor, native.route, run.botId, [native.route.toolName]);
    return {
      run,
      mailProvider: "gmail",
      originalEmail: {
        ...original,
        emailId: `${native.route.resourceId}:${email.id}`,
        eaccount: email.eaccount,
        sender: email.from_address_email,
        subject: typeof email.subject === "string" ? email.subject : "",
        date:
          typeof email.timestamp_email === "string" &&
          Number.isFinite(Date.parse(email.timestamp_email))
            ? new Date(email.timestamp_email).toISOString()
            : null,
        sourceName: email.sourceName,
        snippet: false,
      },
      mailSourceId: native.route.resourceId,
      mailSourceRevision: native.route.resourceRevision,
      mailRead: { effectId: mail.id, linkedRunId: mail.runId, messageId: mail.run.sourceMessageId },
    };
  }
  if (
    !["get_email", "native_instantly_get_email"].includes(native.route.toolName) ||
    native.args.id !== original.providerMessageId ||
    (saved && (mail.runId !== saved.linkedRunId || mail.run.sourceMessageId !== saved.messageId)) ||
    (!original.crm && native.route.resourceId !== original.sourceId)
  )
    throw new IsolationError(
      `The saved read is ${native.route.toolName} of message ${String(native.args.id)} on source ${native.route.resourceId}; ` +
        `the plan names message ${original.providerMessageId} on source ${original.sourceId}.`,
    );
  const email = successful(mail);
  if (
    email.id !== original.providerMessageId ||
    typeof email.thread_id !== "string" ||
    email.thread_id !== original.providerThreadId ||
    typeof email.eaccount !== "string" ||
    email.eaccount !== original.eaccount ||
    input.candidate.email !== email.from_address_email ||
    (email.campaign_id ?? null) !== (original.campaignId ?? null)
  ) {
    const differs = [
      email.id !== original.providerMessageId && "message id",
      email.thread_id !== original.providerThreadId && "thread id",
      email.eaccount !== original.eaccount && "mailbox (eaccount)",
      input.candidate.email !== email.from_address_email && `sender (the email is from ${String(email.from_address_email)})`,
      (email.campaign_id ?? null) !== (original.campaignId ?? null) && "campaign id",
    ].filter(Boolean);
    throw new IsolationError(`The plan's original email differs from the saved read in: ${differs.join(", ")}.`);
  }
  const crm = original.crm;
  if (crm) {
    const target = workspace.crmTarget?.target;
    if (
      !target ||
      original.sourceId !== target.mcpServerId ||
      target.organizationId !== crm.organizationId ||
      target.crmRoleId !== crm.crmRoleId ||
      target.serverRevision !== crm.serverRevision ||
      (crm.candidateId !== input.candidate.candidateKey &&
        crm.candidateId !== (await importedCandidate(tx, actor, input, workspace)))
    )
      throw new IsolationError();
    const contact = await tx.recruitingCrmContact.findFirst({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        mcpServerId: target.mcpServerId,
        organizationId: target.organizationId,
        crmCandidateId: crm.candidateId,
        email: input.candidate.email,
        archivedAt: null,
        roles: {
          some: {
            archivedAt: null,
            role: {
              crmRoleId: target.crmRoleId,
              organizationId: target.organizationId,
              mcpServerId: target.mcpServerId,
              archivedAt: null,
            },
          },
        },
      },
    });
    if (!contact) throw new IsolationError();
    if (!original.savedRead) {
      const message = await tx.recruitingCrmMessage.findFirst({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          mcpServerId: target.mcpServerId,
          organizationId: target.organizationId,
          crmRoleId: target.crmRoleId,
          crmCandidateId: crm.candidateId,
          crmMessageId: original.providerMessageId,
          threadId: original.providerThreadId,
        },
      });
      if (!message)
        throw new IsolationError("The selected original email is not saved for this CRM role");
    }
  } else {
    let key = input.candidate.candidateKey;
    if (key) {
      const candidate = await tx.recruitingCandidate.findUnique({
        where: { roleId_candidateKey: { roleId: input.roleId, candidateKey: key } },
      });
      // "sourced:email:<address>" is how correspondence names a person who reached the role by
      // email (candidate-mail-materials); for that address it is the same person as no key.
      if (!candidate && key.toLowerCase() === `sourced:email:${input.candidate.email.toLowerCase()}`)
        key = undefined;
      else if (!candidate)
        throw new IsolationError(`No person with candidateKey ${key} is saved in this role.`);
    }
    if (key !== input.candidate.email.toLowerCase()) {
      const id = key ? await importedCandidate(tx, actor, input, workspace) : null;
      const target = workspace.crmTarget?.target;
      if (!id || !target) {
        // Native campaign lead persistence already records exact candidate_key -> lead/email.
        // Reuse that identity; a free-form email or LinkedIn similarity is never a join.
        const binding = await tx.recruitingRoleCampaign.findUnique({
          where: { key: roleCampaignKey(native.route.resourceId, input.roleId) },
        });
        const value = binding ? obj(roleCampaignBinding(binding)) : null;
        // A person the recruiter gave by address is the role campaign's lead for that address.
        const lead = obj(
          obj(value?.leads)?.[key ?? `email:${input.candidate.email.toLowerCase()}`],
        );
        if (
          !binding ||
          binding.spaceId !== actor.spaceId ||
          binding.userId !== actor.userId ||
          typeof value?.campaignId !== "string" ||
          value.campaignId !== email.campaign_id ||
          typeof lead?.leadId !== "string" ||
          lead.email !== input.candidate.email ||
          // The provider's `lead` is the lead's address and `lead_id` its id.
          (email.lead_id != null && email.lead_id !== lead.leadId) ||
          (typeof email.lead === "string" &&
            email.lead.toLowerCase() !== String(lead.email).toLowerCase()) ||
          (typeof value.eaccount === "string" && value.eaccount !== email.eaccount)
        )
          throw new IsolationError("An exact saved campaign/contact identity is required");
      } else {
        const contact = await tx.recruitingCrmContact.findFirst({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            mcpServerId: target.mcpServerId,
            organizationId: target.organizationId,
            crmCandidateId: id,
            email: input.candidate.email,
            archivedAt: null,
            roles: {
              some: {
                archivedAt: null,
                role: {
                  mcpServerId: target.mcpServerId,
                  organizationId: target.organizationId,
                  crmRoleId: target.crmRoleId,
                  archivedAt: null,
                },
              },
            },
          },
        });
        if (!contact) throw new IsolationError();
      }
    }
  }
  const displaySource = await tx.mcpServer.findFirst({
    where: {
      id: original.sourceId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      enabled: true,
    },
  });
  if (!displaySource) throw new IsolationError(`The mailbox ${original.sourceId} is not connected or is disabled.`);
  const originalEmail = {
    ...original,
    subject: typeof email.subject === "string" ? email.subject : "",
    sender: typeof email.from_address_email === "string" ? email.from_address_email : null,
    date:
      typeof email.timestamp_email === "string" &&
      Number.isFinite(Date.parse(email.timestamp_email))
        ? new Date(email.timestamp_email).toISOString()
        : null,
    sourceName: displaySource.name,
  };
  return {
    run,
    originalEmail,
    mailSourceRevision: native.route.resourceRevision,
    mailSourceId: native.route.resourceId,
    mailRead: { effectId: mail.id, linkedRunId: mail.runId, messageId: mail.run.sourceMessageId },
  };
}
function projection(row: {
  id: string;
  request: unknown;
  result: unknown;
  createdAt: Date;
}): RecruitingSchedulingPlan {
  const links = obj(row.result);
  return RecruitingSchedulingPlanSchema.parse({
    ...RecruitingSchedulingPlanInputSchema.parse(obj(row.request)?.input),
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    roleTitle: obj(row.request)?.roleTitle,
    ...(obj(row.request)?.clockChoice ? { clockChoice: obj(row.request)?.clockChoice } : {}),
    mailSourceRevision: obj(row.request)?.mailSourceRevision,
    mailSourceId: obj(row.request)?.mailSourceId,
    mailRead: obj(row.request)?.mailRead,
    bookingStatus: null,
    confirmationStatus: null,
    bookingEffectId: links?.bookingEffectId ?? null,
    confirmationEffectId: links?.confirmationEffectId ?? null,
  });
}
/** Whether a confirmed cancellation of this exact booking completed after it was made. */
async function cancelled(
  tx: Tx,
  actor: Actor,
  plan: RecruitingSchedulingPlan,
  after: Date,
  uid: string,
) {
  const rows = await tx.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      status: "completed",
      createdAt: { gte: after },
      kind: { endsWith: "delete_event" },
      run: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        threadId: plan.threadId,
      },
    },
    include: { run: true },
    take: LIMIT,
  });
  for (const row of rows) {
    try {
      const native = call(row.request);
      if (
        native.route.toolName === "delete_event" &&
        native.route.resourceId === plan.calendar.sourceId &&
        native.args.eventId === uid
      ) {
        successful(row);
        return true;
      }
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
    }
  }
  return false;
}
async function outcome(tx: Tx, actor: Actor, plan: RecruitingSchedulingPlan, links: unknown) {
  let booked: { uid: string; at: Date; cancelled?: boolean } | undefined;
  const status = async (id: string | null) => {
    if (!id) return null;
    const row = await effect(tx, actor, plan.threadId, id);
    await grant(tx, actor, row);
    const key = id === plan.bookingEffectId ? "bookingRequestHash" : "confirmationRequestHash";
    if (
      obj(links)?.[key] !== createHash("sha256").update(stableJsonValue(row.request)).digest("hex")
    )
      throw new IsolationError("The bound operation request changed");
    const uncertain = row.status === "uncertain" || Boolean(obj(row.result)?.uncertain);
    if (uncertain && id === plan.bookingEffectId) {
      // An unknown booking outcome is settled by the calendar itself: a later read of the plan's
      // calendar that shows its event means it was booked.
      const event = await calendarShows(tx, actor, plan, row);
      if (!event) return "uncertain" as const;
      booked = event;
      return "completed" as const;
    }
    if (uncertain) return "uncertain" as const;
    if (row.status === "failed") return "failed" as const;
    if (row.status !== "completed") return "pending" as const;
    try {
      const body = successful(row);
      if (id === plan.bookingEffectId) {
        const uid = bookingEventId(plan, body);
        if (!uid) return "uncertain" as const;
        booked = { uid, at: row.updatedAt };
        if (plan.addGoogleMeetUrl || plan.externalMeeting) {
          // Keep the original event identity until a separate read verifies the guests and link.
          const read = await calendarShows(tx, actor, plan, row, booked.uid);
          if (!read) return "pending" as const;
          if (read.status === "uncertain") return read.status;
          booked.cancelled = read.status === "cancelled";
        }
        return "completed" as const;
      }
      const { route, args } = call(row.request);
      if (route.toolName === "send_message") {
        return gmailSchedulingConfirmation(plan, args) &&
          body.sent === true &&
          body.from === plan.originalEmail?.eaccount &&
          body.to === plan.candidate.email &&
          body.threadId === args.replyThreadId &&
          body.subject === args.subject &&
          typeof body.messageId === "string" &&
          body.messageId &&
          body.messageId !== plan.originalEmail?.providerMessageId
          ? ("completed" as const)
          : ("uncertain" as const);
      }
      const content = obj(args.body);
      const recorded = (value: Record<string, unknown>) =>
        plan.originalEmail !== null &&
        typeof value.id === "string" &&
        value.id !== plan.originalEmail.providerMessageId &&
        value.thread_id === plan.originalEmail.providerThreadId &&
        value.reply_to_uuid === plan.originalEmail.providerMessageId &&
        value.eaccount === plan.originalEmail.eaccount &&
        value.from_address_email === plan.originalEmail.eaccount &&
        value.to_address_email_list === plan.candidate.email &&
        value.ue_type === 3 &&
        typeof value.timestamp_email === "string" &&
        Number.isFinite(Date.parse(value.timestamp_email)) &&
        value.subject === args.subject &&
        value.body_fallback_reason == null &&
        !value.cc_address_email_list &&
        !value.bcc_address_email_list &&
        (content?.text === undefined || obj(value.body)?.text === content.text) &&
        (content?.html === undefined || obj(value.body)?.html === content.html);
      if (recorded(body)) return "completed" as const;
      if (typeof body.id !== "string") return "uncertain" as const;
      const reads = await tx.externalEffect.findMany({
        where: {
          spaceId: actor.spaceId,
          createdAt: { gte: row.updatedAt },
          run: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            threadId: plan.threadId,
            initialRecruitingRoleRevision: {
              roleId: plan.roleId,
              revision: plan.expectedRoleRevision,
            },
          },
        },
        include: { run: true },
        orderBy: { createdAt: "desc" },
        take: LIMIT + 1,
      });
      if (reads.length > LIMIT) return "uncertain" as const;
      for (const read of reads) {
        let parsed: ReturnType<typeof call>;
        try {
          parsed = call(read.request);
        } catch (error) {
          if (error instanceof IsolationError) continue;
          throw error;
        }
        if (
          !["get_email", "native_instantly_get_email"].includes(parsed.route.toolName) ||
          parsed.route.resourceId !== plan.mailSourceId ||
          parsed.route.resourceRevision !== plan.mailSourceRevision ||
          parsed.args.id !== body.id
        )
          continue;
        await grant(tx, actor, read);
        const observed = successful(read);
        return observed.id === body.id && recorded(observed)
          ? ("completed" as const)
          : ("uncertain" as const);
      }
      return "uncertain" as const;
    } catch {
      if (id === plan.bookingEffectId && plan.externalMeeting) return "uncertain" as const;
      return "failed" as const;
    }
  };
  const booking = await status(plan.bookingEffectId);
  return {
    ...plan,
    ...(booked ? { bookingEventId: booked.uid } : {}),
    bookingStatus:
      booked && (booked.cancelled || (await cancelled(tx, actor, plan, booked.at, booked.uid)))
        ? ("cancelled" as const)
        : booking,
    confirmationStatus: await status(plan.confirmationEffectId),
  };
}
/** Gmail's approved confirmation goes to the candidate only, in the selected provider thread. */
export function gmailSchedulingConfirmation(
  plan: RecruitingSchedulingPlan,
  args: Record<string, unknown>,
) {
  return Boolean(
    plan.originalEmail?.providerThreadId &&
    args.replyThreadId === plan.originalEmail.providerThreadId &&
    Array.isArray(args.to) &&
    args.to.length === 1 &&
    args.to[0] === plan.candidate.email &&
    typeof args.subject === "string" &&
    typeof args.body === "string" &&
    args.body.trim() &&
    Object.keys(args).every((key) => ["to", "replyThreadId", "subject", "body"].includes(key)),
  );
}
/**
 * The create_event arguments a reviewed Google Calendar plan allows: the plan's own slot, with the
 * candidate, the interviewer and each requested guest, with notifications requested for all.
 */
export function googleEventArguments(plan: RecruitingSchedulingPlan) {
  return {
    summary: `${plan.candidate.name} / ${plan.interviewer.name}: ${plan.roleTitle}`,
    ...(plan.invitationBody && { description: plan.invitationBody }),
    ...(plan.addGoogleMeetUrl && { addGoogleMeetUrl: true }),
    startTime: plan.calendar.start,
    endTime: plan.calendar.end,
    timeZone: plan.interviewer.timeZone,
    attendees: [
      { email: plan.candidate.email, displayName: plan.candidate.name },
      ...(plan.interviewerIsOrganizer
        ? []
        : [{ email: plan.interviewer.email, displayName: plan.interviewer.name }]),
      ...(plan.requests?.guests ?? []).map((email) => ({ email })),
    ],
    notificationLevel: "ALL",
  };
}
/** Only the link created after approval may be added to the reviewed invitation. */
export function googleEventWithMeetingLink(args: Record<string, unknown>, link: string) {
  const body =
    typeof args.description === "string" && args.description ? `${args.description}\n\n` : "";
  return { ...args, location: link, description: `${body}Meeting link: ${link}` };
}

/** The link sent to Google belongs to the original booking, independent of later preferences. */
function bookingLink(booking: { result: unknown }) {
  const link = obj(booking.result)?.bookedMeetingLink;
  return typeof link === "string" ? link : undefined;
}

/** A sparse create response still pins the independent read to this particular event. */
function bookingEventId(plan: RecruitingSchedulingPlan, event: Record<string, unknown>) {
  if (!plan.externalMeeting && !matchesInvitation(plan, event)) return undefined;
  return typeof event.id === "string" && event.id.trim() ? event.id : undefined;
}

/** Keep the offline test calendar's synthetic room out of the public link reader. */
function hasGoogleMeeting(event: Record<string, unknown>) {
  if (isGoogleMeetUrl(eventMeetingLink(event))) return true;
  if (process.env.NODE_ENV !== "test" || typeof event.conferenceUrl !== "string") return false;
  const room = URL.parse(event.conferenceUrl);
  return !!room && !room.username && !room.password &&
    room.origin === "https://meet.example.test" && room.pathname !== "/";
}

type BookingMatch = { forConfirmation?: true; bookedMeetingLink?: string };

/** The saved event must cover the exact reviewed guests. Calendar may also include its organizer. */
export function googleEventMatches(
  plan: RecruitingSchedulingPlan,
  event: Record<string, unknown>,
  options?: BookingMatch,
) {
  if (plan.addGoogleMeetUrl && !hasGoogleMeeting(event)) return false;
  return matchesInvitation(plan, event, options);
}

/** Only the missing link is transient. A changed invitation needs review, not another attempt. */
export function googleMeetPending(plan: RecruitingSchedulingPlan, event: Record<string, unknown>) {
  return plan.addGoogleMeetUrl && !eventMeetingLink(event) && !hasGoogleMeeting(event) &&
    matchesInvitation(plan, event, { forConfirmation: true });
}

function matchesInvitation(
  plan: RecruitingSchedulingPlan,
  event: Record<string, unknown>,
  options?: BookingMatch,
) {
  const invitation = googleEventArguments(plan);
  if (plan.externalMeeting) {
    const link = options?.bookedMeetingLink;
    if (!isMeetingLinkUrl(link) || isGoogleMeetUrl(link)) return false;
    const expected = googleEventWithMeetingLink(invitation, link);
    if (
      eventMeetingLink(event) !== link ||
      event.location !== expected.location ||
      event.description !== expected.description
    ) return false;
  } else if (plan.invitationBody && event.description !== plan.invitationBody) return false;
  if (!Array.isArray(event.attendees) || event.attendeesOmitted === true) return false;
  const requested = new Set(invitation.attendees.map(({ email }) => email.toLowerCase()));
  const observed = new Set<string>();
  const organizer = obj(event.organizer)?.email;
  if (
    plan.interviewerIsOrganizer &&
    (typeof organizer !== "string" ||
      organizer.toLowerCase() !== plan.interviewer.email.toLowerCase())
  )
    return false;
  for (const row of event.attendees) {
    const attendee = obj(row);
    if (typeof attendee?.email !== "string") return false;
    const email = attendee.email.toLowerCase();
    if (requested.has(email)) {
      if (options?.forConfirmation && attendee.responseStatus === "declined") return false;
      observed.add(email);
      continue;
    }
    if (
      attendee.organizer !== true &&
      !(typeof organizer === "string" && email === organizer.toLowerCase())
    )
      return false;
  }
  return (
    typeof event.id === "string" &&
    event.id.trim().length > 0 &&
    event.status !== "cancelled" &&
    Date.parse(String(obj(event.start)?.dateTime)) === Date.parse(plan.calendar.start) &&
    Date.parse(String(obj(event.end)?.dateTime)) === Date.parse(plan.calendar.end) &&
    observed.size === requested.size
  );
}
/**
 * A later read of the plan's own calendar. Once creation supplied the event UID,
 * only the newest read of that particular event counts.
 */
async function calendarShows(
  tx: Tx,
  actor: Owner,
  plan: RecruitingSchedulingPlan,
  booking: { updatedAt: Date; result: unknown },
  eventId?: string,
): Promise<{ uid: string; at: Date; status?: "uncertain" | "cancelled" } | undefined> {
  const options = { bookedMeetingLink: bookingLink(booking) };
  const reads = await tx.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      status: "completed",
      createdAt: { gt: booking.updatedAt },
      OR: [{ kind: { endsWith: "get_event" } }, { kind: { endsWith: "list_events" } }],
      run: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        threadId: plan.threadId,
        initialRecruitingRoleRevision: {
          roleId: plan.roleId,
          revision: plan.expectedRoleRevision,
        },
      },
    },
    include: { run: true },
    // A lost creation reply leaves no UID. Pin the first matching event, never a later copy.
    orderBy: { createdAt: plan.externalMeeting && !eventId ? "asc" : "desc" },
    take: LIMIT,
  });
  for (const read of reads) {
    try {
      const native = call(read.request);
      if (
        !["get_event", "list_events"].includes(native.route.toolName) ||
        native.route.resourceId !== plan.calendar.sourceId ||
        native.route.resourceRevision !== plan.calendar.sourceRevision
      )
        continue;
      if (eventId && (native.route.toolName !== "get_event" || native.args.eventId !== eventId))
        continue;
      await grant(tx, actor, read);
      const body = successful(read);
      // Once creation returned a UID, an older matching read or a lookalike cannot replace it.
      if (eventId) {
        const observed = { uid: eventId, at: read.updatedAt };
        if (body.id !== eventId) return { ...observed, status: "uncertain" as const };
        if (body.status === "cancelled") return { ...observed, status: "cancelled" as const };
        if (googleEventMatches(plan, body, options)) return observed;
        if (googleMeetPending(plan, body)) return undefined;
        return { ...observed, status: "uncertain" as const };
      }
      if (native.route.toolName === "get_event" && native.args.eventId !== body.id) continue;
      const events = native.route.toolName === "get_event" ? [body] : body.events;
      const event = (Array.isArray(events) ? events : [])
        .map(obj)
        .find((value) => value && googleEventMatches(plan, value, options));
      if (event) return { uid: String(event.id), at: read.updatedAt };
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
    }
  }
  return undefined;
}
/** Only the original interview can change its meeting. An event with a copied link cannot. */
export async function readBookedMeeting(
  prisma: PrismaClient,
  actor: Owner,
  calendar: { sourceId: string; sourceRevision: number },
  eventId: string,
  link: string,
) {
  const scope = { spaceId: actor.spaceId, run: { spaceId: actor.spaceId, userId: actor.userId } };
  const receipts = await prisma.externalEffect.findMany({
    where: {
      ...scope,
      status: { in: ["completed", "uncertain"] },
      result: { path: ["bookedMeetingLink"], equals: link },
      request: { path: ["2", "route", "resourceId"], equals: calendar.sourceId },
    },
    select: { id: true, request: true, result: true, status: true, updatedAt: true },
  });
  for (const receipt of receipts) {
    const creation = boundDirectApprovalDetails(receipt.request, "__rakazoCatalogTool");
    if (
      creation?.route.connectorId !== "mcp" ||
      creation.route.toolName !== "create_event" ||
      creation.route.resourceRevision !== calendar.sourceRevision
    ) continue;
    const source = ExternalMeetingSchema.safeParse(obj(receipt.result)?.externalMeeting);
    if (!source.success) continue;
    if (receipt.status === "completed") {
      if (schedulingReceipt(receipt.result)?.id === eventId) return source.data;
      continue;
    }
    // Resolve a lost write response using the same plan and independent read as confirmation.
    const row = await prisma.externalEffect.findFirst({
      where: {
        ...scope, kind: KIND, result: { path: ["bookingEffectId"], equals: receipt.id },
      },
      select: { id: true, createdAt: true, request: true, result: true },
    });
    if (!row) continue;
    const plan = projection(row);
    if (!plan.externalMeeting || stableJsonValue(plan.externalMeeting) !== stableJsonValue(source.data))
      continue;
    const read = await calendarShows(prisma, actor, plan, receipt);
    if (read?.uid === eventId) return source.data;
  }
  return undefined;
}

/**
 * Saves a reviewed plan. The agent's plan belongs to the run that prepared it; the workbench's to
 * the run whose free-time read offered its time.
 */
export async function createRecruitingSchedulingPlan(
  prisma: PrismaClient,
  actor: Actor,
  raw: RecruitingSchedulingPlanInput,
  runId?: string,
  clockChoice?: RecruitingSchedulingPlan["clockChoice"],
) {
  const input = RecruitingSchedulingPlanInputSchema.parse(raw);
  // Gate 11-28, schedule-interview: the hiring manager was unknown and the card invited the
  // candidate as their own interviewer.
  const same = [input.interviewer.email, ...(input.requests?.guests ?? [])].find(
    (address) => address.toLowerCase() === input.candidate.email.toLowerCase(),
  );
  if (same)
    throw new IsolationError(
      `${same} is the candidate's own address, given again as the interviewer or a guest; nothing was prepared`,
    );
  const workspace = await scope(prisma, actor, input.threadId);
  return prisma.$transaction(async (tx) => {
    const offered = input.calendar.availabilityEffectId;
    const owner = runId ?? (offered && (await effect(tx, actor, input.threadId, offered)).runId);
    if (!owner) throw new IsolationError();
    const read = await verify(tx, actor, input, workspace, owner);
    const canonical = { ...input, originalEmail: read.originalEmail };
    // Rereading one Gmail message through get_thread or get_message still reviews one invitation.
    const identity =
      "mailProvider" in read && canonical.originalEmail
        ? {
            ...canonical,
            mailSourceRevision: read.mailSourceRevision,
            originalEmail: { ...canonical.originalEmail, savedRead: null },
          }
        : canonical;
    const key = `recruiting-scheduling:${actor.spaceId}:${actor.userId}:${createHash("sha256")
      .update(stableJsonValue(clockChoice ? { input: identity, clockChoice } : identity))
      .digest("hex")}`;
    const prior = await tx.externalEffect.findUnique({
      where: { idempotencyKey: key },
    });
    if (prior) return projection(prior);
    return projection(
      await tx.externalEffect.create({
        data: {
          spaceId: actor.spaceId,
          runId: read.run.id,
          kind: KIND,
          idempotencyKey: key,
          status: "draft",
          request: {
            input: canonical,
            roleTitle: workspace.role.title,
            ...(clockChoice ? { clockChoice } : {}),
            mailSourceRevision: read.mailSourceRevision,
            mailSourceId: read.mailSourceId,
            mailRead: read.mailRead,
          } as Prisma.InputJsonValue,
          result: { bookingEffectId: null, confirmationEffectId: null },
        },
      }),
    );
  });
}
/**
 * The agent's way to draft a plan: it names the candidate email it read and the time agreed, and
 * the saved mail read of this conversation supplies the exact references. The plan books on the
 * connected calendar given and is then verified exactly like one drafted from the workbench.
 */
export async function prepareRecruitingSchedulingPlan(
  prisma: PrismaClient,
  actor: Actor,
  input: RecruitingSchedulingPrepareInput & {
    threadId: string;
    runId: string;
    calendar: { sourceId: string; sourceRevision: number };
    /** How the video link is made, resolved from the recruiter's meeting tool and connections. */
    meeting?: Pick<
      RecruitingSchedulingPlanInput,
      "addGoogleMeetUrl" | "externalMeeting" | "meetingLinkFallback"
    >;
  },
) {
  const workspace = await scope(prisma, actor, input.threadId);
  let mail: Awaited<ReturnType<typeof effect>> | undefined;
  let gmail: Awaited<ReturnType<typeof gmailOriginal>> = null;
  if (input.emailId) {
    const rows = await prisma.externalEffect.findMany({
      where: {
        spaceId: actor.spaceId,
        status: "completed",
        run: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          threadId: input.threadId,
          initialRecruitingRoleRevisionId: workspace.role.currentRevisionId,
        },
      },
      include: { run: true },
      orderBy: { createdAt: "desc" },
      take: LIMIT,
    });
    const matches = new Map<
      string,
      { mail: (typeof rows)[number]; gmail: Awaited<ReturnType<typeof gmailOriginal>> }
    >();
    for (const row of rows) {
      if (!row.run.sourceMessageId && row.run.trigger !== "recruiting_checkin") continue;
      try {
        const native = call(row.request);
        if (input.mailSourceId && native.route.resourceId !== input.mailSourceId) continue;
        if (
          ["get_email", "native_instantly_get_email"].includes(native.route.toolName) &&
          native.args.id === input.emailId
        ) {
          successful(row);
          if (!matches.has(native.route.resourceId))
            matches.set(native.route.resourceId, { mail: row, gmail: null });
        } else if (
          ["get_thread", "get_message"].includes(native.route.toolName) &&
          !matches.has(native.route.resourceId)
        ) {
          const original = await gmailOriginal(
            prisma,
            actor,
            workspace.role.id,
            row,
            input.emailId,
          );
          if (original) matches.set(native.route.resourceId, { mail: row, gmail: original });
        }
      } catch (error) {
        if (!(error instanceof IsolationError)) throw error;
      }
    }
    if (matches.size > 1)
      throw new IsolationError(
        "This message ID was read in more than one mailbox. Select the original in the role inbox.",
      );
    const selected = matches.values().next().value;
    mail = selected?.mail;
    gmail = selected?.gmail ?? null;
  } else if (!input.candidate.email || input.mailSourceId) {
    throw new IsolationError(
      "Provide the original emailId with its mailSourceId, or candidate.email as supplied by the recruiter when there is no original.",
    );
  }
  if (!mail) {
    const originals = await prisma.$queryRaw<{
      sourceId: string;
      providerMessageId: string;
      endpoint: string | null;
    }[]>(Prisma.sql`
      SELECT i.source_id AS "sourceId", i.email->>'providerMessageId' AS "providerMessageId",
        CASE WHEN a."allowAllTools"
          OR (s.endpoint=${GMAIL_MCP_ENDPOINT} AND a."allowedTools" ? 'get_message')
          OR (s.endpoint=${INSTANTLY_MCP_ENDPOINT} AND a."allowedTools" ?& ARRAY['get_email','list_emails'])
          THEN s.endpoint END AS endpoint
      FROM recruiting_inbox_messages i
      JOIN runs n ON n.id=${input.runId} AND n."threadId"=${input.threadId}
        AND n."userId"=i.user_id AND n."spaceId"=i.space_id AND n."initialRecruitingRoleRevisionId"=${workspace.role.currentRevisionId}
      LEFT JOIN mcp_servers s ON s.id=i.source_id AND s."userId"=i.user_id AND s."spaceId"=i.space_id AND s.enabled
      LEFT JOIN bot_mcp_servers a ON a."serverId"=s.id AND a."botId"=n."botId" AND a."userId"=i.user_id AND a."spaceId"=i.space_id
      WHERE i.role_id=${workspace.role.id} AND i.user_id=${actor.userId} AND i.space_id=${actor.spaceId}
        AND i.source_kind='observed' AND i.direction='received' AND i.organization_id IS NULL
        AND NULLIF(i.email->>'providerMessageId','') IS NOT NULL
        AND ${input.emailId ? Prisma.sql`i.email->>'providerMessageId'=${input.emailId}` :
          Prisma.sql`lower(i.email->>'sender')=${input.candidate.email!.trim().toLowerCase()}`}
        ${input.mailSourceId ? Prisma.sql`AND i.source_id=${input.mailSourceId}` : Prisma.empty}
      ORDER BY i.message_at DESC NULLS LAST, i.id LIMIT 5`);
    if (originals.length || input.emailId) {
      const references = originals.flatMap(({ endpoint, sourceId, providerMessageId }) => {
        const sourceRead = recruitingMailSourceRead(endpoint, providerMessageId);
        return sourceRead ? [{ sourceId, providerMessageId, sourceRead }] : [];
      });
      throw new IsolationError(
        references.length
          ? `Read the agreed incoming message on its assigned mailbox, then prepare with its sourceId as mailSourceId and its providerMessageId as emailId. Available original references: ${JSON.stringify(references)}`
          : "No authorized read of the candidate's email is available in this conversation.",
      );
    }
  }
  const received = gmail ?? (mail && successful(mail));
  const body = obj(received?.body);
  let emailBody = typeof received?.body === "string" ? received.body : body?.text;
  if (
    !emailBody &&
    input.clockChoice?.source === "candidate_email" &&
    typeof body?.html === "string"
  )
    emailBody = (await import("@rakazo/core/node/html-text")).htmlToPlainText(body.html);
  const clockChoice = await confirmInterviewClock(prisma, {
    runId: input.runId,
    threadId: input.threadId,
    userId: actor.userId,
    spaceId: actor.spaceId,
    start: input.start,
    zone: input.startTimeZone ?? input.interviewer.timeZone,
    candidateEmail:
      input.candidate.email ??
      (typeof received?.from_address_email === "string" ? received.from_address_email : ""),
    ...(input.clockChoice ? { choice: input.clockChoice } : {}),
    ...(input.emailId && typeof emailBody === "string"
      ? { email: { id: input.emailId, text: emailBody } }
      : {}),
  });
  const start = Date.parse(input.start);
  const slot = {
    provider: "google_calendar" as const,
    sourceId: input.calendar.sourceId,
    sourceRevision: input.calendar.sourceRevision,
    start: new Date(start).toISOString(),
    end: new Date(start + input.lengthInMinutes * 60_000).toISOString(),
    lengthInMinutes: input.lengthInMinutes,
  };
  const { email: given, ...candidate } = input.candidate;
  const shared = {
    threadId: input.threadId,
    roleId: workspace.role.id,
    expectedRoleRevision: workspace.role.revision,
    interviewer: input.interviewer,
    ...(input.interviewerIsOrganizer && { interviewerIsOrganizer: true as const }),
    ...(input.invitationBody && { invitationBody: input.invitationBody }),
    ...(input.meeting?.addGoogleMeetUrl && { addGoogleMeetUrl: true as const }),
    ...(input.meeting?.externalMeeting && { externalMeeting: input.meeting.externalMeeting }),
    ...(input.meeting?.meetingLinkFallback && {
      meetingLinkFallback: input.meeting.meetingLinkFallback,
    }),
    calendar: slot,
    ...(input.guests?.length ? { requests: { guests: input.guests, notes: "" } } : {}),
  };
  if (!mail)
    return createRecruitingSchedulingPlan(
      prisma,
      actor,
      {
        ...shared,
        originalEmail: null,
        candidate: { ...candidate, email: given! },
      },
      input.runId,
      clockChoice,
    );
  const native = call(mail.request);
  const email: Record<string, unknown> = gmail ?? successful(mail);
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const sender = text(email.from_address_email);
  if (!sender) throw new IsolationError("The email has no sender");
  if (given && given.toLowerCase() !== sender.toLowerCase())
    throw new IsolationError(
      `That email was sent by ${sender}, not ${given}; nothing was prepared`,
    );
  return createRecruitingSchedulingPlan(
    prisma,
    actor,
    {
      ...shared,
      originalEmail: {
        threadId: input.threadId,
        roleId: workspace.role.id,
        emailId: `${native.route.resourceId}:${input.emailId}`,
        sourceId: native.route.resourceId,
        providerMessageId: input.emailId!,
        providerThreadId: text(email.thread_id),
        campaignId: text(email.campaign_id),
        eaccount: text(email.eaccount),
        savedRead: {
          messageId: mail.run.sourceMessageId,
          linkedRunId: mail.runId,
          effectId: mail.id,
        },
        sourceName: "",
        sender,
        subject: text(email.subject) ?? "",
        date: null,
        snippet: false,
      },
      candidate: { ...candidate, email: sender },
    },
    input.runId,
    clockChoice,
  );
}
/** The exact calendar read required both before showing the email and at its dispatch boundary. */
async function verifyBookingReadback(
  tx: Tx,
  actor: Actor,
  plan: RecruitingSchedulingPlan,
  storedResult: unknown,
  roleRevisionId: string | null,
) {
  if (!plan.bookingEffectId) throw new IsolationError();
  const booking = await effect(tx, actor, plan.threadId, plan.bookingEffectId);
  await grant(tx, actor, booking);
  if (
    obj(storedResult)?.bookingRequestHash !==
    createHash("sha256").update(stableJsonValue(booking.request)).digest("hex")
  )
    throw new IsolationError("The bound booking request changed");
  // A later calendar read can resolve an uncertain send, never a declined or failed one.
  if (booking.status !== "completed" && booking.status !== "uncertain") throw new IsolationError();
  const bookedMeetingLink = bookingLink(booking);
  let booked: { uid: string } | undefined;
  try {
    const uid = bookingEventId(plan, successful(booking));
    if (uid) booked = { uid };
  } catch (error) {
    if (!(error instanceof IsolationError)) throw error;
  }
  // A booking whose outcome was unknown counts once its calendar shows the event.
  booked ??= await calendarShows(tx, actor, plan, booking);
  if (!booked) throw new IsolationError();
  const uidArg = "eventId";
  // A read of A cannot authorize confirmation after A was changed elsewhere. The
  // provider UID belongs to this owner/source, not just the plan's current thread.
  const mutations = await tx.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      id: { not: booking.id },
      status: { in: ["executing", "uncertain", "completed", "failed"] },
      updatedAt: { gte: booking.updatedAt },
      run: { spaceId: actor.spaceId, userId: actor.userId },
      OR: [
        {
          AND: [
            {
              request: {
                path: ["2", "route", "resourceId"],
                equals: plan.calendar.sourceId,
              },
            },
            {
              request: {
                path: ["2", "route", "resourceRevision"],
                equals: plan.calendar.sourceRevision,
              },
            },
            { request: { path: ["2", "args", uidArg], equals: booked.uid } },
          ],
        },
        {
          AND: [
            {
              request: {
                path: ["3", "resourceId"],
                equals: plan.calendar.sourceId,
              },
            },
            {
              request: {
                path: ["3", "resourceRevision"],
                equals: plan.calendar.sourceRevision,
              },
            },
            {
              request: { path: ["2", "arguments", uidArg], equals: booked.uid },
            },
          ],
        },
      ],
    },
    orderBy: { updatedAt: "desc" },
    take: LIMIT + 1,
  });
  if (mutations.length > LIMIT) throw new IsolationError("Booking mutation history is incomplete");
  let observedAfter = booking.updatedAt;
  for (const mutation of mutations) {
    const parsed = call(mutation.request);
    if (
      parsed.route.resourceId !== plan.calendar.sourceId ||
      parsed.route.resourceRevision !== plan.calendar.sourceRevision ||
      parsed.args[uidArg] !== booked.uid ||
      !["update_event", "delete_event"].includes(parsed.route.toolName)
    )
      continue;
    const envelope = obj(mutation.result);
    const body = envelope && mcpObject(envelope);
    const unresolved = [envelope, body, obj(body?.result)].some(
      (value) => value?.uncertain === true,
    );
    if (mutation.status === "executing" || mutation.status === "uncertain" || unresolved)
      throw new IsolationError("An earlier change to this booking has an unknown outcome");
    if (mutation.updatedAt > observedAfter) observedAfter = mutation.updatedAt;
    let result: Record<string, unknown> | undefined;
    try {
      result = successful(mutation);
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
    }
    if (
      result &&
      (parsed.route.toolName === "delete_event" ||
        (typeof parsed.args.startTime === "string" &&
          Date.parse(parsed.args.startTime) !== Date.parse(plan.calendar.start)))
    )
      throw new IsolationError(
        "This immutable plan's original booking was cancelled or superseded",
      );
  }
  const reads = await tx.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      createdAt: { gt: observedAfter },
      run: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        threadId: plan.threadId,
        initialRecruitingRoleRevisionId: roleRevisionId,
      },
    },
    include: { run: true },
    orderBy: { createdAt: "desc" },
    take: LIMIT + 1,
  });
  if (reads.length > LIMIT) throw new IsolationError("Booking readback history is incomplete");
  let readback = false;
  for (const read of reads) {
    let parsed: ReturnType<typeof call>;
    try {
      parsed = call(read.request);
    } catch (error) {
      if (error instanceof IsolationError) continue;
      throw error;
    }
    if (
      parsed.route.toolName !== "get_event" ||
      parsed.route.resourceId !== plan.calendar.sourceId ||
      parsed.route.resourceRevision !== plan.calendar.sourceRevision ||
      parsed.args[uidArg] !== booked.uid
    )
      continue;
    await grant(tx, actor, read);
    const event = successful(read);
    readback = event.id === booked.uid &&
      googleEventMatches(plan, event, { forConfirmation: true, bookedMeetingLink });
    break;
  }
  if (!readback)
    throw new IsolationError(
      "Read the booked event with get_event after its last calendar change before sending a confirmation.",
    );
  return { verifiedEventId: booked.uid, bookedMeetingLink };
}
export async function loadVerifiedRecruitingSchedulingPlan(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string; planId: string; forConfirmation?: boolean },
) {
  return verifiedPlan(prisma, actor, input, await scope(prisma, actor, input.threadId));
}
function verifiedPlan(
  prisma: PrismaClient,
  actor: Actor,
  input: { threadId: string; planId: string; forConfirmation?: boolean },
  workspace: Awaited<ReturnType<typeof scope>>,
) {
  return prisma.$transaction(async (tx) => {
    const row = await effect(tx, actor, input.threadId, input.planId);
    if (row.kind !== KIND || row.status !== "draft") throw new IsolationError();
    const plan = projection(row);
    const verified = await verify(
      tx,
      actor,
      RecruitingSchedulingPlanInputSchema.parse(obj(row.request)?.input),
      workspace,
      row.runId,
      plan,
    );
    if (
      verified.mailSourceRevision !== plan.mailSourceRevision ||
      verified.mailSourceId !== plan.mailSourceId ||
      stableJsonValue(verified.originalEmail) !== stableJsonValue(plan.originalEmail)
    )
      throw new IsolationError();
    if (input.forConfirmation && !plan.confirmationEffectId)
      await verifyBookingReadback(tx, actor, plan, row.result, workspace.role.currentRevisionId);
    return outcome(tx, actor, plan, row.result);
  });
}
export async function listRecruitingSchedulingPlans(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    threadId: string;
    /** The workspace this same request just read for the thread, so it is not read again. */
    workspace?: Awaited<ReturnType<typeof getRecruitingWorkspace>>;
    /** An account read's deferred fences (see fenceThreadRole). */
    fences?: RoleFence[];
  },
) {
  if (input.workspace) await assertSpaceMembership(prisma, actor);
  const workspace = input.workspace ?? (await scope(prisma, actor, input.threadId));
  const run = { userId: actor.userId, spaceId: actor.spaceId, threadId: input.threadId };
  // A role's thread holds many other tool effects. Plans are read on their own so those never
  // crowd them out; slots come from the latest reads only, since older availability is stale.
  const [planRows, otherRows] = await Promise.all([
    prisma.externalEffect.findMany({
      // Plans saved for a calendar other than Google Calendar can no longer be booked.
      where: {
        spaceId: actor.spaceId,
        kind: KIND,
        run,
        request: {
          path: ["input", "calendar", "provider"],
          equals: "google_calendar",
        },
      },
      include: { run: true },
      orderBy: { createdAt: "desc" },
      take: LIMIT + 1,
    }),
    prisma.externalEffect.findMany({
      where: {
        spaceId: actor.spaceId,
        kind: { not: KIND },
        run: { ...run, initialRecruitingRoleRevisionId: workspace.role.currentRevisionId },
      },
      include: { run: true },
      orderBy: { createdAt: "desc" },
      take: LIMIT,
    }),
  ]);
  const plans: RecruitingSchedulingPlan[] = [];
  const available: Array<ReturnType<typeof slots>[number] & { observedAt: string }> = [];
  for (const row of [...planRows.slice(0, LIMIT), ...otherRows]) {
    try {
      if (row.kind === KIND)
        plans.push(
          // The list's workspace is re-checked below, so each plan need not load it again.
          await verifiedPlan(
            prisma,
            actor,
            { threadId: input.threadId, planId: row.id },
            workspace,
          ),
        );
      else if (row.run.initialRecruitingRoleRevisionId === workspace.role.currentRevisionId) {
        // Most of a role's effects are other tools; only an availability read with slots needs
        // its grant checked, so the rest never open a transaction.
        const found = slots(row);
        if (!found.length) continue;
        await prisma.$transaction((tx) => grant(tx, actor, row));
        available.push(
          ...found.map((slot) => ({ ...slot, observedAt: row.updatedAt.toISOString() })),
        );
      }
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
    }
  }
  // The plans hold only while the conversation still has the same role at the same revision.
  await fenceThreadRole(
    prisma,
    actor,
    { threadId: input.threadId, roleId: workspace.role.id, revision: workspace.role.revision },
    input.fences,
  );
  return { plans, slots: available, partial: planRows.length > LIMIT };
}
export async function bindRecruitingSchedulingOperation(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    threadId: string;
    planId: string;
    operation: "book" | "confirm";
    effectId: string;
  },
) {
  const workspace = await scope(prisma, actor, input.threadId);
  return prisma.$transaction(async (tx) => {
    await lockScope(tx, actor, {
      threadId: input.threadId,
      roleId: workspace.role.id,
      expectedRoleRevision: workspace.role.revision,
    });
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM external_effects WHERE id=${input.planId} FOR UPDATE`,
    );
    const row = await effect(tx, actor, input.threadId, input.planId);
    if (row.kind !== KIND) throw new IsolationError();
    const plan = projection(row);
    const verified = await verify(
      tx,
      actor,
      RecruitingSchedulingPlanInputSchema.parse(obj(row.request)?.input),
      workspace,
      row.runId,
      plan,
    );
    if (
      verified.mailSourceRevision !== plan.mailSourceRevision ||
      verified.mailSourceId !== plan.mailSourceId ||
      stableJsonValue(verified.originalEmail) !== stableJsonValue(plan.originalEmail)
    )
      throw new IsolationError();
    const operation = await effect(tx, actor, input.threadId, input.effectId);
    if (
      operation.run.initialRecruitingRoleRevisionId !== workspace.role.currentRevisionId ||
      !["intended", "approved", "executing", "completed", "uncertain", "failed"].includes(
        operation.status,
      )
    )
      throw new IsolationError();
    const native = await grant(tx, actor, operation);
    const key = input.operation === "book" ? "bookingEffectId" : "confirmationEffectId";
    const fingerprint = (value: RecruitingSchedulingPlan) =>
      stableJsonValue([
        value.threadId,
        value.roleId,
        value.originalEmail?.providerMessageId ?? null,
        value.mailSourceId,
        value.mailSourceRevision,
        value.candidate.email.toLowerCase(),
        value.calendar.sourceId,
        value.calendar.sourceRevision,
        Date.parse(value.calendar.start),
        Date.parse(value.calendar.end),
      ]);
    const siblings = await tx.externalEffect.findMany({
      where: {
        kind: KIND,
        spaceId: actor.spaceId,
        run: { spaceId: actor.spaceId, userId: actor.userId, threadId: input.threadId },
        AND: [
          {
            request: {
              path: ["input", "candidate", "email"],
              equals: plan.candidate.email,
            },
          },
          {
            request: {
              path: ["input", "calendar", "sourceId"],
              equals: plan.calendar.sourceId,
            },
          },
        ],
      },
      take: LIMIT + 1,
    });
    if (siblings.length > LIMIT)
      throw new IsolationError("Scheduling operation history is incomplete");
    for (const sibling of siblings) {
      const other = projection(sibling);
      const otherId = other[key];
      if (other.id === plan.id || fingerprint(other) !== fingerprint(plan) || !otherId) continue;
      const earlier = await tx.externalEffect.findFirst({
        where: { id: otherId, spaceId: actor.spaceId },
        select: { status: true, result: true },
      });
      // A failed link creation never contacted Calendar. A new Meet card still needs approval.
      if (
        input.operation === "book" &&
        other.externalMeeting &&
        plan.addGoogleMeetUrl &&
        earlier?.status === "failed" &&
        obj(earlier.result)?.meetingLinkUnavailable === true &&
        obj(earlier.result)?.sent === false
      ) continue;
      // A card nobody answered (or a declined one) never reached the calendar: the new card
      // replaces it, and the old card can no longer be approved.
      if (earlier?.status === "denied") continue;
      if (earlier?.status === "intended") {
        const replaced = await tx.externalEffect.updateMany({
          where: { id: otherId, spaceId: actor.spaceId, status: "intended" },
          data: { status: "denied", reviewReason: "Replaced by a newer approval card" },
        });
        if (replaced.count === 1) continue;
      }
      throw new IsolationError("This original email and interval already have an operation");
    }
    const inverse = await tx.externalEffect.findFirst({
      where: {
        kind: KIND,
        spaceId: actor.spaceId,
        id: { not: plan.id },
        run: { spaceId: actor.spaceId, userId: actor.userId, threadId: input.threadId },
        OR: [
          { result: { path: ["bookingEffectId"], equals: operation.id } },
          { result: { path: ["confirmationEffectId"], equals: operation.id } },
        ],
      },
    });
    if (inverse)
      throw new IsolationError("This operation already belongs to another scheduling plan");
    const requestHash = createHash("sha256")
      .update(stableJsonValue(operation.request))
      .digest("hex");
    const hashKey = input.operation === "book" ? "bookingRequestHash" : "confirmationRequestHash";
    if (plan[key] && obj(row.result)?.[hashKey] !== requestHash)
      throw new IsolationError("The bound operation request changed");

    if (!plan[key] && !["intended", "approved"].includes(operation.status))
      throw new IsolationError("Only a new reviewed operation may be linked");
    if (plan[key] && plan[key] !== operation.id)
      throw new IsolationError("This plan already has an operation");
    let verification: { verifiedEventId: string | null; bookedMeetingLink?: string } = {
      verifiedEventId: null,
    };
    if (input.operation === "book") {
      if (
        native.route.toolName !== "create_event" ||
        native.route.resourceId !== plan.calendar.sourceId ||
        native.route.resourceRevision !== plan.calendar.sourceRevision ||
        stableJsonValue(native.args) !== stableJsonValue(googleEventArguments(plan))
      )
        throw new IsolationError();
    } else {
      verification = await verifyBookingReadback(
        tx,
        actor,
        plan,
        row.result,
        workspace.role.currentRevisionId,
      );
      if (
        !plan.originalEmail ||
        native.route.resourceId !== plan.mailSourceId ||
        native.route.resourceRevision !== plan.mailSourceRevision
      )
        throw new IsolationError();
      const server = await tx.mcpServer.findUnique({
        where: { id: native.route.resourceId },
        select: { endpoint: true },
      });
      if (server?.endpoint === GMAIL_MCP_ENDPOINT) {
        if (
          native.route.toolName !== "send_message" ||
          !gmailSchedulingConfirmation(plan, native.args)
        )
          throw new IsolationError();
      } else if (
        !["reply_to_email", "native_instantly_reply_to_email"].includes(native.route.toolName) ||
        native.args.reply_to_uuid !== plan.originalEmail.providerMessageId ||
        native.args.eaccount !== plan.originalEmail.eaccount
      )
        throw new IsolationError();
    }
    const boundPlan = projection(
      await tx.externalEffect.update({
        where: { id: row.id },
        data: {
          result: {
            bookingRequestHash:
              typeof obj(row.result)?.bookingRequestHash === "string"
                ? String(obj(row.result)?.bookingRequestHash)
                : null,
            confirmationRequestHash:
              typeof obj(row.result)?.confirmationRequestHash === "string"
                ? String(obj(row.result)?.confirmationRequestHash)
                : null,
            [hashKey]: requestHash,
            bookingEffectId: plan.bookingEffectId,
            confirmationEffectId: plan.confirmationEffectId,
            [key]: operation.id,
          },
        },
      }),
    );
    return { ...boundPlan, ...verification };
  });
}
