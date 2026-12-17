import { createHash } from "node:crypto";
import type { AdapterContext, JobPublisher } from "@rakazo/adapter-kit";
import { mailboxOrderJob } from "@rakazo/adapter-kit";
import {
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  GMAIL_MCP_ENDPOINT,
  userConnectionAt,
} from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  accountPlan,
  claimPoolMailbox,
  IsolationError,
  planRoom,
  releasePoolMailbox,
  Prisma as Sql,
} from "@rakazo/db";
import { z } from "zod";
import type { InstantlyRest } from "./instantly-native-writes.js";
import {
  freeAddressFromPool,
  freeAddressRequest,
  orderedAccounts,
  paidMailboxesHeld,
  requestFreeAddress,
} from "./mailbox-orders.js";
import { toolOperation } from "./turn-report.js";

const DisplayName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\r\n<>]+$/);
const Prefix = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
export const EnsureSenderInput = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("read") }),
  z.strictObject({
    operation: z.literal("propose"),
    display_name: DisplayName,
    address_prefix: Prefix.optional(),
    existing_email: z.email().optional(),
  }),
  z.strictObject({
    operation: z.literal("confirm"),
    display_name: DisplayName,
    email: z.email(),
    mode: z.enum(["create", "attach"]).optional(),
  }),
  z.strictObject({ operation: z.literal("select"), email: z.email() }),
]);

type Sender = {
  email: string;
  displayName: string;
  domain: string;
  emailProvider?: number;
  attached?: boolean;
  default?: boolean;
};
/** A call that reads this account's sending email. */
export function isSenderRead(name: string, args: Record<string, unknown>): boolean {
  return /ensure_sender$/.test(name) && toolOperation(args) === "read";
}

export function noSelfSetup(ownEmail: boolean) {
  return ownEmail
    ? "No outreach mailbox: this account sends from the recruiter's own Gmail."
    : "No sending email yet. The account's free sending address is requested on Home (Get set up), in Settings, Usage, or with recruiting_sending_address claim.";
}

/**
 * One route, decided by what is connected (the maintainer's rule, 11-29): an account with an
 * outreach mailbox (assigned or confirmed) sends through it; any other sends from the recruiter's
 * own connected email, while a recruiter's mailbox is a connection users make (USER_CONNECTIONS).
 */
export async function ownMailboxSendingAllowed(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox" | "sendingMailboxAssignment">,
  context: Pick<AdapterContext, "userId" | "spaceId">,
): Promise<boolean> {
  if (!userConnectionAt(GMAIL_MCP_ENDPOINT)) return false;
  return !(await hasOutreachMailbox(prisma, context));
}

async function hasOutreachMailbox(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox" | "sendingMailboxAssignment">,
  context: Pick<AdapterContext, "userId" | "spaceId">,
) {
  const assigned = await prisma.sendingMailboxAssignment.findMany({
    where: { userId: context.userId },
    select: { email: true },
    take: 1,
  });
  // A mailbox we assigned by hand is this account's sender even before a run adopts it.
  if (assigned.length) return true;
  return (await confirmedSendingMailboxes(prisma, context)).length > 0;
}
/**
 * The route this account's emails to candidates go out by, from its records alone: the
 * outreach mailbox once one is assigned or confirmed, else the recruiter's own Gmail, as
 * ensure_sender read's sendsFrom says; undefined where the recruiter may still set up an address.
 */
export async function accountSendRoute(
  prisma: Pick<
    PrismaClient,
    "recruitingSendingMailbox" | "sendingMailboxAssignment" | "deploymentSettings"
  >,
  context: Pick<AdapterContext, "userId" | "spaceId">,
): Promise<"outreach_mailbox" | "own_gmail" | undefined> {
  if (!(await ownMailboxSendingAllowed(prisma, context)))
    return userConnectionAt(GMAIL_MCP_ENDPOINT) || (await hasOutreachMailbox(prisma, context))
      ? "outreach_mailbox"
      : undefined;
  const settings = await prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { senderSelfSetup: true },
  });
  return settings?.senderSelfSetup === true ? undefined : "own_gmail";
}
const key = (email: string) => `instantly-sender-mailbox:${email.trim().toLowerCase()}`;

/**
 * Whether another account's receipt already holds this address. Row-level security hides other
 * accounts' receipts from the restricted role, so a definer function answers it (plan step 11c).
 */
async function heldElsewhere(
  db: Pick<PrismaClient, "$queryRaw">,
  email: string,
  context: Pick<AdapterContext, "userId" | "spaceId">,
) {
  const [row] = await db.$queryRaw<{ held: boolean }[]>(
    Sql.sql`SELECT "rakazo_effect_key_held_elsewhere"(${key(email)}, ${context.userId}, ${context.spaceId}) AS "held"`,
  );
  return row?.held === true;
}
/** The sender row that holds this address, whichever account it belongs to. */
const recordedSender = (db: Pick<PrismaClient, "recruitingSendingMailbox">, email: string) =>
  db.recruitingSendingMailbox.findFirst({
    where: { email: email.trim().toLowerCase() },
    select: { userId: true, spaceId: true, mcpServerId: true },
  });
const own = (context: AdapterContext) => ({ userId: context.userId, spaceId: context.spaceId });
const receiptScope = (context: AdapterContext) => ({
  spaceId: context.spaceId,
  run: own(context),
  kind: "instantly_sender_account",
});
const sender = (value: unknown): Sender | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Partial<Sender>;
  return typeof row.email === "string" &&
    typeof row.displayName === "string" &&
    typeof row.domain === "string" &&
    (row.attached === true || typeof row.emailProvider === "number")
    ? (row as Sender)
    : undefined;
};
const is404 = (error: unknown) =>
  error instanceof Error && "status" in error && error.status === 404;

const stored = (row: Prisma.RecruitingSendingMailboxGetPayload<object>): Sender => ({
  email: row.email,
  displayName: row.displayName,
  domain: row.domain,
  ...(row.attached ? { attached: true } : {}),
  ...(row.emailProvider !== null ? { emailProvider: row.emailProvider } : {}),
});

/**
 * The setup receipt completed: the address is this account's sender. The receipt stays as the
 * guard against ordering the address twice; this row is what readers use.
 */
async function recordSender(
  db: Pick<PrismaClient, "recruitingSendingMailbox">,
  receipt: { id: string; createdAt: Date },
  context: Pick<AdapterContext, "userId" | "spaceId">,
  serverId: string,
  value: Sender,
) {
  await db.recruitingSendingMailbox.upsert({
    where: { id: receipt.id },
    create: {
      id: receipt.id,
      email: value.email,
      spaceId: context.spaceId,
      userId: context.userId,
      mcpServerId: serverId,
      displayName: value.displayName,
      domain: value.domain,
      attached: value.attached === true,
      emailProvider: value.emailProvider ?? null,
      createdAt: receipt.createdAt,
    },
    update: {},
  });
}

/** Marks the setup receipt completed and records the sender, together. */
async function completeSender(
  prisma: PrismaClient,
  receipt: { id: string; createdAt: Date },
  context: Pick<AdapterContext, "userId" | "spaceId">,
  serverId: string,
  value: Sender,
) {
  await prisma.$transaction(async (tx) => {
    const done = await tx.externalEffect.updateMany({
      where: { id: receipt.id, status: { in: ["executing", "unknown"] } },
      data: { status: "completed" },
    });
    if (done.count) await recordSender(tx, receipt, context, serverId, value);
  });
}

export async function confirmedSendingMailbox(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  context: Pick<AdapterContext, "userId" | "spaceId">,
  email: string,
) {
  const row = await prisma.recruitingSendingMailbox.findFirst({
    where: {
      email: { equals: email.trim(), mode: "insensitive" },
      userId: context.userId,
      spaceId: context.spaceId,
    },
  });
  return row ? stored(row) : undefined;
}

export async function confirmedSendingMailboxes(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  context: Pick<AdapterContext, "userId" | "spaceId">,
) {
  const rows = await prisma.recruitingSendingMailbox.findMany({
    where: { userId: context.userId, spaceId: context.spaceId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map(stored);
}

export async function defaultSendingMailbox(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  context: Pick<AdapterContext, "userId" | "spaceId">,
) {
  const senders = await confirmedSendingMailboxes(prisma, context);
  const selected = await prisma.recruitingSendingMailbox.findFirst({
    where: { userId: context.userId, spaceId: context.spaceId, defaultAt: { not: null } },
    orderBy: { defaultAt: "desc" },
    select: { email: true },
  });
  return senders.find((row) => row.email === selected?.email)?.email ?? senders[0]?.email ?? null;
}

/** Provisioning and warmup are distinct: active warmup is ongoing, never a promised ready date. */
export async function sendingMailboxState(rest: InstantlyRest, email: string) {
  let account: Record<string, unknown>;
  try {
    account = await rest("GET", `/accounts/${encodeURIComponent(email)}`);
  } catch (error) {
    if (is404(error))
      return { state: "provisioning", usable: false, warmup: "unknown", readyAt: null };
    throw error;
  }
  if (typeof account.email !== "string" || account.email.toLowerCase() !== email.toLowerCase())
    throw new IsolationError();
  return {
    displayName: [account.first_name, account.last_name]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" "),
    state:
      account.setup_pending === true
        ? "provisioning"
        : account.status === 1 && account.setup_pending === false
          ? "active"
          : "unavailable",
    usable: account.status === 1 && account.setup_pending === false,
    warmup:
      account.warmup_status === 1
        ? "active"
        : account.warmup_status === 0
          ? "paused"
          : "unavailable",
    warmupStartedAt:
      typeof account.timestamp_warmup_start === "string" ? account.timestamp_warmup_start : null,
    warmupScore: typeof account.stat_warmup_score === "number" ? account.stat_warmup_score : null,
    readyAt: null,
  };
}

export async function requireSendingMailboxReady(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  rest: InstantlyRest,
  context: AdapterContext,
  email: string,
) {
  const mine = await confirmedSendingMailbox(prisma, context, email);
  if (!mine) throw new IsolationError("Confirm this account's sending address before sending.");
  const state = await sendingMailboxState(rest, email);
  if (!state.usable)
    throw new SendingMailboxError(
      "sender_not_ready",
      `Nothing was sent: the sending address ${email} is not active yet (${state.state}). The draft is saved and can still be read and edited; this conversation is told once when the address is active.`,
      email,
    );
  if (!("displayName" in state) || state.displayName !== mine.displayName)
    throw new SendingMailboxError(
      "sender_changed",
      "The sending display name changed. Review this account's sender before sending.",
    );
  return state;
}

/** A confirmed sending mailbox that cannot send as it stands. */
export class SendingMailboxError extends Error {
  constructor(
    readonly code: "sender_not_ready" | "sender_changed",
    message: string,
    /** The mailbox that is not active yet. */
    readonly email?: string,
  ) {
    super(message);
  }
}

function orderBody(value: Sender, simulation: boolean) {
  const prefix = value.email.split("@")[0]!;
  return {
    items: [
      {
        domain: value.domain,
        email_provider: value.emailProvider,
        accounts: [{ email_address_prefix: prefix, first_name: value.displayName, last_name: "" }],
      },
    ],
    order_type: "extra_accounts",
    simulation,
  };
}
async function validateOrder(rest: InstantlyRest, value: Sender) {
  const report = await rest("POST", "/dfy-email-account-orders", orderBody(value, true));
  if (report.order_is_valid !== true || report.simulation !== true || report.order_placed === true)
    throw new Error("That sending address cannot be set up on the current sending domain.");
}

async function requireSenderApproval(
  prisma: PrismaClient,
  context: AdapterContext,
  serverId: string,
  args: unknown,
) {
  if (!context.runId || !context.botId || !context.senderConfirmationEffectId)
    throw new IsolationError("Confirm this sending address on its native approval card first.");
  const [effect, source] = await Promise.all([
    prisma.externalEffect.findUnique({
      where: { id: context.senderConfirmationEffectId },
      include: { run: { select: { userId: true, spaceId: true, botId: true, threadId: true } } },
    }),
    prisma.mcpServer.findFirst({
      where: { id: serverId, ...own(context), enabled: true },
      select: { revision: true },
    }),
  ]);
  if (
    !effect ||
    !source ||
    effect.status !== "executing" ||
    effect.runId !== context.runId ||
    effect.spaceId !== context.spaceId ||
    effect.run.userId !== context.userId ||
    effect.run.spaceId !== context.spaceId ||
    effect.run.botId !== context.botId
  )
    throw new IsolationError();
  const direct = boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool");
  const catalog = catalogApprovalDetails(effect.request, "__rakazoCatalogTool");
  const route = direct?.route ?? catalog?.route;
  const savedArgs = direct?.args ?? catalog?.args.arguments;
  if (
    route?.connectorId !== "mcp" ||
    route.resourceId !== serverId ||
    route.resourceRevision !== source.revision ||
    route.toolName !== "native_instantly_ensure_sender" ||
    stableJsonValue(savedArgs) !== stableJsonValue(args)
  )
    throw new IsolationError();
  const requestHash = createHash("sha256").update(stableJsonValue(effect.request)).digest("hex");
  const proofs = await prisma.event.findMany({
    where: {
      spaceId: context.spaceId,
      threadId: effect.run.threadId,
      // The human answered in the originating run. The native SDK resumes the same effect in a new run.
      botId: effect.run.botId,
      type: "effect.approval.answered",
      payload: { path: ["effectId"], equals: effect.id },
    },
    select: { payload: true },
  });
  if (
    !proofs.some(
      ({ payload }) =>
        payload &&
        typeof payload === "object" &&
        !Array.isArray(payload) &&
        payload.effectId === effect.id &&
        payload.answer === "allow" &&
        payload.answeredByUserId === context.userId &&
        payload.requestHash === requestHash,
    )
  )
    throw new IsolationError("The sending-address setup was not confirmed.");
  return { effectId: effect.id, requestHash };
}

export async function senderApprovalDisplay(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  context: AdapterContext,
  args: unknown,
) {
  const input = EnsureSenderInput.parse(args);
  if (input.operation === "confirm")
    return { email: input.email, displayName: input.display_name, select: input.mode === "attach" };
  if (input.operation !== "select") return undefined;
  const value = (await confirmedSendingMailboxes(prisma, context)).find(
    (row) => row.email === input.email.toLowerCase(),
  );
  if (!value) throw new IsolationError();
  return { email: value.email, displayName: value.displayName, select: true };
}

async function ownedLegacySender(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  email: string,
  displayName: string,
): Promise<Sender> {
  if (await heldElsewhere(prisma, email, context))
    throw new IsolationError("That sending address belongs to another account.");
  // Other accounts' campaigns are invisible to the restricted role; the definer function sees all.
  const [proof] = await prisma.$queryRaw<{ owned: boolean; foreign: boolean }[]>(Sql.sql`
    SELECT "owned", "foreign" FROM "rakazo_sender_campaign_ownership"(${email}, ${context.userId}, ${context.spaceId}, ${serverId})
  `);
  if (!proof?.owned || proof.foreign)
    throw new IsolationError(
      "This address is not exclusively owned by this account. Its display name was not changed.",
    );
  const account = await rest("GET", `/accounts/${encodeURIComponent(email)}`);
  if (typeof account.email !== "string" || account.email.toLowerCase() !== email)
    throw new IsolationError();
  const current = [account.first_name, account.last_name]
    .filter((part) => typeof part === "string" && part.trim())
    .join(" ");
  return {
    email,
    displayName: displayName || current,
    domain: email.split("@")[1]!,
    attached: true,
  };
}

/**
 * An account on a plan with no sending address yet takes the product's ready mailboxes up to its
 * plan's own allowance, when the recruiter asks for them with the name to send under
 * (onboarding.claimAddress; docs/superpowers/plans/2026-12-13-free-sending-address.md). Addresses
 * it pays for come from their own order (mailbox-orders.ts), never the pool. The deployment owner
 * and operator accounts (no plan limits) keep the mailboxes assigned to them, and an account whose
 * own campaigns already send from a mailbox keeps that one (adoptLegacySender). Returns the
 * addresses taken.
 */
export async function claimPlanPoolMailboxes(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "userId" | "spaceId">,
  options: { onlyAfterRequest?: boolean } = {},
): Promise<string[]> {
  if (await hasOutreachMailbox(prisma, context)) return [];
  const legacy = await prisma.recruitingRoleCampaign.findFirst({
    where: { userId: context.userId, eaccount: { not: null } },
    select: { id: true },
  });
  if (legacy) return [];
  const plan = await accountPlan(prisma, context.userId);
  if (!plan) return [];
  if (options.onlyAfterRequest && !(await freeAddressRequest(prisma, context.userId))) return [];
  const allowance = plan.limits.mailboxes - plan.purchasedMailboxes;
  const taken: string[] = [];
  // Each claim is atomic and stops at the allowance, so a parallel request never passes it.
  for (let i = 0; i < allowance; i++) {
    const claimed = await claimPoolMailbox(prisma, context.userId, allowance);
    if (!claimed) break;
    taken.push(claimed.email);
  }
  return taken;
}

/**
 * The address this account's candidate emails go out from: its chosen sender once a run adopted
 * one, else the first mailbox assigned to it (from the pool or by the deployment owner).
 */
export async function accountSendingAddress(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox" | "sendingMailboxAssignment">,
  context: Pick<AdapterContext, "userId" | "spaceId">,
) {
  const confirmed = await defaultSendingMailbox(prisma, context);
  if (confirmed) return confirmed;
  const assigned = await prisma.sendingMailboxAssignment.findFirst({
    where: { userId: context.userId },
    orderBy: [{ createdAt: "asc" }, { email: "asc" }],
    select: { email: true },
  });
  return assigned?.email ?? null;
}

/** Why an account cannot ask for its free sending address. */
export class FreeAddressRefused extends Error {
  constructor(
    readonly reason: "no_plan" | "has_address",
    message: string,
  ) {
    super(message);
  }
}

/**
 * The account's one free sending address, asked for with the name candidates see on it: from the
 * Home setup and Usage pages (onboarding.claimAddress) and from chat (recruiting_sending_address),
 * one write either way. A second call returns the first request. Ready pool mailboxes first, up to
 * the plan's allowance; else one is ordered on our domain (docs/superpowers/plans/
 * 2026-12-13-free-sending-address.md).
 */
export async function claimFreeSendingAddress(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue"> },
  context: Pick<AdapterContext, "userId" | "spaceId">,
  names: { firstName: string; lastName: string },
) {
  const { prisma } = deps;
  const existing = await freeAddressRequest(prisma, context.userId);
  if (existing) return existing;
  if (!(await accountPlan(prisma, context.userId)))
    throw new FreeAddressRefused("no_plan", "This account's sending is set up by us.");
  if (await accountSendingAddress(prisma, context))
    throw new FreeAddressRefused("has_address", "This account already has a sending address.");
  if (!(await requestFreeAddress(prisma, context.userId, names)))
    return (await freeAddressRequest(prisma, context.userId))!;
  // The confirmed name is the one candidates see on every address and in the signature.
  const name = [names.firstName, names.lastName].filter(Boolean).join(" ");
  await prisma.user.update({ where: { id: context.userId }, data: { name } });
  const [first] = await claimPlanPoolMailboxes(prisma, context);
  if (first) await freeAddressFromPool(prisma, context.userId, first);
  else await deps.jobs.enqueue(mailboxOrderJob(context.userId));
  return (await freeAddressRequest(prisma, context.userId))!;
}

/**
 * The mailboxes the deployment owner assigned to this account become its senders on the account's
 * next mail call, each recorded as the same native receipt, unless another account already holds
 * it. Returns the assigned addresses this account now holds, including one a parallel call of
 * this account recorded first (stop-after-approve 11-21: the call that lost that race got none,
 * so its save was refused as another account's mailbox).
 */
export async function adoptAssignedSenders(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
) {
  if (!context.runId) return [];
  // An address given back as unusable is replaced once the recruiter has asked for addresses.
  await claimPlanPoolMailboxes(prisma, context, { onlyAfterRequest: true });
  const assignments = await prisma.sendingMailboxAssignment.findMany({
    where: { userId: context.userId },
    orderBy: [{ createdAt: "asc" }, { email: "asc" }],
    select: { email: true, displayName: true, pooledAt: true },
  });
  const adopted: string[] = [];
  for (const assignment of assignments) {
    const email = assignment.email.trim().toLowerCase();
    const held = await heldBy(prisma, email);
    if (held) {
      if (held === "this") adopted.push(email);
      // A pool mailbox another account already sends from goes back out of the pool.
      else if (assignment.pooledAt) await releasePoolMailbox(prisma, context.userId, email);
      continue;
    }
    let account: Record<string, unknown>;
    try {
      account = await rest("GET", `/accounts/${encodeURIComponent(email)}`);
    } catch (error) {
      if (!is404(error)) throw error;
      // A pool mailbox the mail service does not have leaves the account, so its next call
      // takes another.
      if (assignment.pooledAt) await releasePoolMailbox(prisma, context.userId, email);
      continue;
    }
    if (typeof account.email !== "string" || account.email.toLowerCase() !== email)
      throw new IsolationError();
    const current = [account.first_name, account.last_name]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" ");
    const value: Sender = {
      email,
      displayName: assignment.displayName.trim() || current,
      domain: email.split("@")[1]!,
      attached: true,
    };
    const runId = context.runId;
    const recorded = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["sending-identity", context.userId, context.spaceId])}, 0))`;
      const now = await heldBy(tx, email);
      if (now) return now;
      const receipt = await tx.externalEffect.create({
        data: {
          spaceId: context.spaceId,
          runId,
          kind: "instantly_sender_account",
          status: "completed",
          idempotencyKey: key(email),
          request: { serverId, adopted: "owner_assignment" },
          result: value as unknown as Prisma.InputJsonValue,
        },
      });
      await recordSender(tx, receipt, context, serverId, value);
      return "new" as const;
    });
    if (recorded !== "other") adopted.push(email);
    if (recorded !== "new") continue;
    if (value.displayName !== current) await refreshMailbox(rest, email, value.displayName);
  }
  return adopted;

  /** Whether a sender record or a receipt already holds this mailbox, and for which account. */
  async function heldBy(
    db: Pick<PrismaClient, "externalEffect" | "$queryRaw" | "recruitingSendingMailbox">,
    email: string,
  ) {
    // The sender row is what readers use, and it can outlive its setup receipt (stage 12-17).
    const row = await recordedSender(db, email);
    if (row)
      return row.userId === context.userId &&
        row.spaceId === context.spaceId &&
        (row.mcpServerId ?? serverId) === serverId
        ? ("this" as const)
        : ("other" as const);
    const receipt = await db.externalEffect.findUnique({
      where: { idempotencyKey: key(email) },
      include: { run: { select: { userId: true, spaceId: true } } },
    });
    if (!receipt) return (await heldElsewhere(db, email, context)) ? ("other" as const) : undefined;
    return receipt.spaceId === context.spaceId &&
      receipt.status === "completed" &&
      (receipt.request as { serverId?: unknown } | null)?.serverId === serverId &&
      receipt.run.userId === context.userId &&
      receipt.run.spaceId === context.spaceId
      ? ("this" as const)
      : ("other" as const);
  }
}

/**
 * An account whose own campaigns already sent from a mailbox no other account used keeps it as
 * its sender: the same exclusive proof as an attach, recorded once, with no new name and no card.
 */
export async function adoptLegacySender(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
) {
  if (!context.runId) return null;
  const [assigned] = await adoptAssignedSenders(prisma, rest, context, serverId);
  if (assigned) return assigned;
  if ((await confirmedSendingMailboxes(prisma, context)).length) return null;
  const [last] = await prisma.$queryRaw<{ email: string }[]>(Sql.sql`
    SELECT lower(eaccount) AS "email" FROM recruiting_role_campaigns
    WHERE "spaceId"=${context.spaceId} AND "userId"=${context.userId}
      AND "mcpServerId"=${serverId} AND eaccount LIKE '%@%'
    ORDER BY "updatedAt" DESC LIMIT 1
  `);
  if (!last) return null;
  let value: Sender;
  try {
    // An empty name keeps the mailbox's current sender name.
    value = await ownedLegacySender(prisma, rest, context, serverId, last.email, "");
  } catch (error) {
    if (error instanceof IsolationError || is404(error)) return null;
    throw error;
  }
  const runId = context.runId;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["sending-identity", context.userId, context.spaceId])}, 0))`;
    if (
      (await recordedSender(tx, value.email)) ||
      (await tx.externalEffect.findUnique({ where: { idempotencyKey: key(value.email) } })) ||
      (await heldElsewhere(tx, value.email, context))
    )
      return null;
    const receipt = await tx.externalEffect.create({
      data: {
        spaceId: context.spaceId,
        runId,
        kind: "instantly_sender_account",
        status: "completed",
        idempotencyKey: key(value.email),
        request: { serverId, adopted: "role_campaign" },
        result: value as unknown as Prisma.InputJsonValue,
      },
    });
    await recordSender(tx, receipt, context, serverId, value);
    return value.email;
  });
}

/** A confirmed sender is an existing native receipt, never authority to activate a campaign. */
export async function ensureSendingIdentity(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  raw: unknown,
) {
  const input = EnsureSenderInput.parse(raw);
  await context.reauthorize?.();
  const settings = await prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { senderSelfSetup: true },
  });
  // Mailboxes are added for an account by us; a recruiter sets one up only where the deployment allows it.
  const selfSetup = settings?.senderSelfSetup === true;
  await adoptAssignedSenders(prisma, rest, context, serverId);
  // The account's plan sets how many sending addresses it may hold (null: no limit).
  const plan = await accountPlan(prisma, context.userId);
  const limit = plan?.limits.mailboxes ?? null;
  const limitFacts = limit === null ? {} : { mailboxLimit: limit };
  const mine = await confirmedSendingMailboxes(prisma, context);
  if (input.operation === "read") {
    const pending = await prisma.externalEffect.findMany({
      where: { ...receiptScope(context), status: { in: ["executing", "unknown"] } },
      select: { id: true, status: true, result: true, createdAt: true },
    });
    if (pending.length) {
      const observed = await orderedAccounts(rest);
      for (const row of pending) {
        const value = sender(row.result);
        if (
          value &&
          row.status === "unknown" &&
          observed.some(
            (account) => account.email === value.email && account.displayName === value.displayName,
          )
        )
          await completeSender(prisma, row, context, serverId, value);
      }
    }
    const current = await confirmedSendingMailboxes(prisma, context);
    return {
      senders: await Promise.all(
        current.map(async ({ email, displayName }) => ({
          email,
          ...(await refreshMailbox(rest, email, displayName)),
        })),
      ),
      pending: pending.flatMap((row) => {
        const value = sender(row.result);
        return value && !current.some((item) => item.email === value.email)
          ? [
              {
                email: value.email,
                displayName: value.displayName,
                state: "setup_pending",
                readyAt: null,
              },
            ]
          : [];
      }),
      defaultMailbox: await defaultSendingMailbox(prisma, context),
      ...limitFacts,
      selfSetup,
      // The one route this account's emails go out by, from what is connected.
      ...(current.length
        ? { sendsFrom: "outreach_mailbox" }
        : // missingSender asks the executor to tell support once that this account needs a mailbox.
          !selfSetup && !pending.length
          ? (await ownMailboxSendingAllowed(prisma, context))
            ? { sendsFrom: "own_gmail" }
            : { sendsFrom: "none", missingSender: true }
          : {}),
    };
  }
  if (input.operation === "select") {
    const selected = mine.find((row) => row.email === input.email.toLowerCase());
    if (!selected) throw new IsolationError();
    await requireSenderApproval(prisma, context, serverId, raw);
    await prisma.recruitingSendingMailbox.updateMany({
      where: { email: selected.email, userId: context.userId, spaceId: context.spaceId },
      data: { defaultAt: new Date() },
    });
    return { email: selected.email, displayName: selected.displayName, default: true };
  }
  if (input.operation === "propose" && input.existing_email) {
    const value = await ownedLegacySender(
      prisma,
      rest,
      context,
      serverId,
      input.existing_email.toLowerCase(),
      input.display_name,
    );
    return {
      state: "needs_confirmation",
      mode: "attach",
      email: value.email,
      displayName: value.displayName,
      ...limitFacts,
    };
  }
  if (input.operation === "propose") {
    // Another address comes from the product's pool while the plan allows; taking one is internal
    // (no purchase, no outside send), so it needs no approval card.
    // Paid addresses come from their own orders: the pool fills only the plan's own allowance.
    const poolLimit =
      limit === null || !plan
        ? limit
        : limit - plan.purchasedMailboxes + (await paidMailboxesHeld(prisma, context.userId));
    const pooled = await claimPoolMailbox(prisma, context.userId, poolLimit);
    if (!pooled && limit !== null && planRoom(plan, "mailboxes") === 0)
      return {
        state: "limit_reached",
        mailboxLimit: limit,
        message: `This account can have up to ${limit} sending addresses.`,
      };
    if (pooled) {
      await prisma.sendingMailboxAssignment.updateMany({
        where: { email: pooled.email, userId: context.userId },
        data: { displayName: input.display_name },
      });
      await adoptAssignedSenders(prisma, rest, context, serverId);
      const added = await confirmedSendingMailbox(prisma, context, pooled.email);
      if (added)
        return {
          state: "added",
          email: added.email,
          displayName: added.displayName,
          ...limitFacts,
        };
    }
  }
  if (!selfSetup && !(input.operation === "confirm" && input.mode === "attach"))
    throw new Error(noSelfSetup(await ownMailboxSendingAllowed(prisma, context)));
  const accounts =
    input.operation === "confirm" && input.mode === "attach" ? [] : await orderedAccounts(rest);
  if (input.operation === "propose") {
    const domains = [...new Set(accounts.map((row) => row.domain))].sort();
    const domain = domains.find((name) => {
      const rows = accounts.filter((row) => row.domain === name);
      return (
        rows.length < 5 &&
        [1, 2].includes(rows[0]!.emailProvider) &&
        rows.every((row) => row.emailProvider === rows[0]!.emailProvider)
      );
    });
    if (!domain)
      throw new Error(
        "No existing sending domain has room for another address, and no new domain was purchased; the product fixes this, nothing is needed from the recruiter.",
      );
    const used = await prisma.externalEffect.count({
      where: { ...receiptScope(context), status: { in: ["executing", "unknown", "completed"] } },
    });
    if (limit !== null && used >= limit)
      return {
        state: "limit_reached",
        mailboxLimit: limit,
        message: `This account can have up to ${limit} sending addresses.`,
      };
    const suffix = createHash("sha256")
      .update(JSON.stringify([context.userId, context.spaceId]))
      .digest("hex")
      .slice(0, 8);
    const company =
      input.display_name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ".")
        .replace(/^\.+|\.+$/g, "")
        .slice(0, 35) || "recruiting";
    const prefix = input.address_prefix ?? `${company}.${suffix}${used ? `.${used + 1}` : ""}`;
    const email = z.email().parse(`${prefix}@${domain}`);
    if (accounts.some((row) => row.email === email))
      throw new Error("That address is already in use. Choose a different address.");
    const value = {
      email,
      displayName: input.display_name,
      domain,
      emailProvider: accounts.find((row) => row.domain === domain)!.emailProvider,
    };
    await validateOrder(rest, value);
    return {
      state: "needs_confirmation",
      mode: "create",
      email,
      displayName: input.display_name,
      ...limitFacts,
    };
  }
  const email = input.email.toLowerCase();
  const domain = email.split("@")[1]!;
  const domainAccounts = accounts.filter((row) => row.domain === domain);
  if (
    input.mode !== "attach" &&
    (!domainAccounts.length ||
      ![1, 2].includes(domainAccounts[0]!.emailProvider) ||
      domainAccounts.some((row) => row.emailProvider !== domainAccounts[0]!.emailProvider))
  )
    throw new IsolationError("Choose an address on an existing product sending domain.");
  const value: Sender =
    input.mode === "attach"
      ? await ownedLegacySender(prisma, rest, context, serverId, email, input.display_name)
      : {
          email,
          displayName: input.display_name,
          domain,
          emailProvider: domainAccounts[0]!.emailProvider,
        };
  const confirmation = await requireSenderApproval(prisma, context, serverId, raw);
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["sending-identity", context.userId, context.spaceId])}, 0))`;
    const existing = await tx.externalEffect.findUnique({
      where: { idempotencyKey: key(email) },
      include: { run: { select: { userId: true, spaceId: true } } },
    });
    if (!existing && (await heldElsewhere(tx, email, context))) throw new IsolationError();
    if (existing) {
      if (
        existing.run.userId !== context.userId ||
        existing.spaceId !== context.spaceId ||
        existing.run.spaceId !== context.spaceId
      )
        throw new IsolationError();
      const recorded = sender(existing.result);
      if (!recorded || recorded.displayName !== value.displayName || recorded.email !== email)
        throw new IsolationError();
      if (existing.status === "failed") {
        const used = await tx.externalEffect.count({
          where: {
            ...receiptScope(context),
            status: { in: ["executing", "unknown", "completed"] },
          },
        });
        if (limit !== null && used >= limit)
          throw new Error(`This account can have up to ${limit} sending addresses.`);
        await tx.externalEffect.update({
          where: { id: existing.id },
          data: { status: "executing" },
        });
        return { created: true, effect: existing };
      }
      return { created: false, effect: existing };
    }
    if (!context.runId) throw new IsolationError();
    const used = await tx.externalEffect.count({
      where: { ...receiptScope(context), status: { in: ["executing", "unknown", "completed"] } },
    });
    if (limit !== null && used >= limit)
      throw new Error(`This account can have up to ${limit} sending addresses.`);
    const effect = await tx.externalEffect.create({
      data: {
        spaceId: context.spaceId,
        runId: context.runId,
        kind: "instantly_sender_account",
        status: "executing",
        idempotencyKey: key(email),
        request: { serverId, confirmation },
        result: value as unknown as Prisma.InputJsonValue,
      },
    });
    return { created: true, effect };
  });
  if (!outcome.created) {
    if (outcome.effect.status !== "completed")
      return { state: "setup_pending", email, displayName: value.displayName, readyAt: null };
    return { email, ...(await refreshMailbox(rest, email, value.displayName)) };
  }
  try {
    if (value.attached) {
      await context.reauthorize?.();
      const state = await refreshMailbox(rest, email, value.displayName);
      await context.reauthorize?.();
      await completeSender(prisma, outcome.effect, context, serverId, value);
      return { email, ...state };
    }
    if (accounts.some((row) => row.email === email))
      throw new Error("That address is already in use. Choose a different address.");
    await validateOrder(rest, value);
    await context.reauthorize?.();
    await prisma.externalEffect.update({
      where: { id: outcome.effect.id },
      data: { status: "unknown" },
    });
    let ordered: Record<string, unknown>;
    try {
      ordered = await rest("POST", "/dfy-email-account-orders", orderBody(value, false));
    } catch (error) {
      if (
        error instanceof Error &&
        "status" in error &&
        typeof error.status === "number" &&
        [400, 401, 402, 403, 404, 409, 422, 429].includes(error.status)
      )
        await prisma.externalEffect.updateMany({
          where: { id: outcome.effect.id, status: "unknown" },
          data: { status: "failed" },
        });
      throw error;
    }
    if (
      ordered.order_placed === false ||
      (ordered.order_is_valid === false && ordered.order_placed !== true)
    ) {
      await prisma.externalEffect.updateMany({
        where: { id: outcome.effect.id, status: "unknown" },
        data: { status: "failed" },
      });
    }
    if (ordered.order_placed !== true || ordered.order_is_valid !== true)
      throw new Error(
        "The sending-address setup was not confirmed. Check its saved status before trying again.",
      );
    await context.reauthorize?.();
    await completeSender(prisma, outcome.effect, context, serverId, value);
    return { email, ...(await refreshMailbox(rest, email, value.displayName)) };
  } catch (error) {
    await prisma.externalEffect.updateMany({
      where: { id: outcome.effect.id, status: "executing" },
      data: { status: "failed" },
    });
    // A provider order can have succeeded before a lost response. Retain its claim; never POST twice.
    throw error;
  }
}

async function refreshMailbox(rest: InstantlyRest, email: string, displayName: string) {
  let state = await sendingMailboxState(rest, email);
  if (state.usable && (!("displayName" in state) || state.displayName !== displayName)) {
    await rest("PATCH", `/accounts/${encodeURIComponent(email)}`, {
      first_name: displayName,
      last_name: "",
    });
    state = await sendingMailboxState(rest, email);
    if (!("displayName" in state) || state.displayName !== displayName)
      throw new Error("The sending display name has not been saved yet. Sending must wait.");
  }
  if (state.usable && state.warmup === "paused") {
    await rest("POST", "/accounts/warmup/enable", { emails: [email], include_all_emails: false });
    return { ...state, displayName, warmup: "starting" };
  }
  return { ...state, displayName };
}

/** What a campaign's mailboxes have left of their daily sending limits on the provider's day. */
export type SendingToday = { limit: number; sent: number; left: number; resetsAt: string };

/**
 * The provider stops a mailbox at its daily limit and counts the day in UTC, so people queued
 * after it is used up wait for the next day however the campaign is set. Null when it cannot tell.
 */
export async function sendingToday(
  rest: InstantlyRest,
  mailboxes: unknown,
  now = new Date(),
): Promise<SendingToday | null> {
  const wanted = new Set(
    (Array.isArray(mailboxes) ? mailboxes : []).flatMap((email) =>
      typeof email === "string" ? [email.toLowerCase()] : [],
    ),
  );
  if (!wanted.size) return null;
  const day = now.toISOString().slice(0, 10);
  const listed = (value: Record<string, unknown>) =>
    Array.isArray(value.items) ? (value.items as Record<string, unknown>[]) : [];
  try {
    const [accounts, daily] = await Promise.all([
      rest("GET", "/accounts?limit=100"),
      rest("GET", `/accounts/analytics/daily?start_date=${day}&end_date=${day}`),
    ]);
    let limit = 0;
    const found = new Set<string>();
    for (const account of listed(accounts)) {
      const email = typeof account.email === "string" ? account.email.toLowerCase() : "";
      if (!wanted.has(email)) continue;
      if (typeof account.daily_limit !== "number" || account.daily_limit <= 0) return null;
      limit += account.daily_limit;
      found.add(email);
    }
    if (found.size !== wanted.size) return null;
    let sent = 0;
    for (const row of listed(daily))
      if (
        row.date === day &&
        typeof row.email_account === "string" &&
        wanted.has(row.email_account.toLowerCase())
      )
        sent += Number(row.sent) || 0;
    const next = new Date(`${day}T00:00:00.000Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    return { limit, sent, left: Math.max(0, limit - sent), resetsAt: next.toISOString() };
  } catch {
    // Knowing the limit improves the estimate; it never holds a send back.
    return null;
  }
}
