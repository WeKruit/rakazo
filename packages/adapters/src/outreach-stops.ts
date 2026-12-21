import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient, RoleCampaignBinding } from "@rakazo/db";
import { IsolationError, listRoleCampaigns, Prisma, saveRoleCampaign } from "@rakazo/db"
import { cancelStoppedMailApprovals, candidateMailDispatchLock } from "@rakazo/domain/mail"
import { isRoleCrmDecisionKey, readRoleCrmDecisionPeople } from "@rakazo/domain/candidates";
import { z } from "zod";
import { oneAtATime } from "./one-at-a-time.js";
import { roleContactAddressRows } from "./recruiting/candidates/candidate-contact-address.js";
import { linkedinPersonKey } from "./recruiting/candidates/profiles.js";
import { lookedUpContactEmails } from "./recruiting/search/looked-up-contacts.js";
import { providerAnswer } from "./platform-tool-text.js";

/**
 * Who an outside send must not reach, read from records, never from words: a person the recruiter
 * asked never to contact again (kept for this account by address), and a role's people on hold or
 * passed. Every send path (campaign and own-mailbox) checks the same facts before its card and
 * again before it sends.
 */
export type OutreachStop = "do_not_contact" | "role_contact_stopped" | "on_hold" | "passed";

const KIND = "outreach_contact_stop";
const address = (email: string) => email.trim().toLowerCase();
const stopKey = (actor: Pick<AdapterContext, "spaceId" | "userId">, email: string, roleId?: string) =>
  "outreach-contact-stop:" + JSON.stringify([actor.spaceId, actor.userId, address(email), ...(roleId ? [roleId] : [])]);

/** Records that this person is never contacted again from this account; sends nothing. */
export async function recordContactStop(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "spaceId" | "userId" | "runId">,
  email: string,
  campaignId: string | null,
  roleId?: string,
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(candidateMailDispatchLock(context))}, 0))::text`;
    return saveLockedContactStop(tx, context, email, campaignId, roleId);
  });
}

// Both callers already own the account dispatch lock. The provider path commits this
// write before removing queued leads so an unavailable mailbox cannot undo the stop.
async function saveLockedContactStop(
  tx: Prisma.TransactionClient,
  context: Pick<AdapterContext, "spaceId" | "userId" | "runId">,
  email: string, campaignId: string | null, roleId?: string,
) {
  if (!context.runId) throw new IsolationError("A run is required to record a stop");
  const idempotencyKey = stopKey(context, email, roleId);
  const runId = context.runId;
  const previous = await tx.externalEffect.findUnique({ where: { idempotencyKey }, select: { status: true } });
  const result = { email: address(email), stoppedAt: new Date().toISOString(), campaignId };
  const stop = await tx.externalEffect.upsert({
    where: { idempotencyKey },
    create: { spaceId: context.spaceId, runId, kind: KIND, idempotencyKey, status: "completed",
      request: { email: address(email), ...(roleId ? { roleId } : {}) }, result },
    update: previous?.status === "completed" ? {} : { status: "completed", runId, result },
    select: { id: true, result: true },
  });
  const cancelledApprovalIds = await cancelStoppedMailApprovals(tx, { ...context, roleId: roleId ?? null }, address(email), stop.id);
  return { stopReceiptId: stop.id, stoppedAt: (stop.result as typeof result).stoppedAt, cancelledApprovalIds };
}

/** Lifts a stop the recruiter takes back; the record stays, marked lifted. */
export async function liftContactStop(
  prisma: Pick<PrismaClient, "externalEffect">,
  context: Pick<AdapterContext, "spaceId" | "userId">,
  email: string,
  roleId?: string,
) {
  const existing = await prisma.externalEffect.findUnique({
    where: { idempotencyKey: stopKey(context, email, roleId) },
  });
  if (existing?.spaceId !== context.spaceId || existing.kind !== KIND) return false;
  if (existing.status !== "completed") return false;
  await prisma.externalEffect.update({ where: { id: existing.id }, data: { status: "revoked" } });
  return true;
}

/**
 * The people of a planned send who must not get it, by lowercased address. `roleId` adds that
 * role's people on hold or passed, matched by the addresses the role's records hold for them.
 */
export async function outreachStops(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "spaceId" | "userId">,
  roleId: string | null,
  emails: readonly string[],
): Promise<Map<string, OutreachStop>> {
  const wanted = [...new Set(emails.map(address))];
  const stops = new Map<string, OutreachStop>();
  if (!wanted.length) return stops;
  // One unique record per address: a send names few people.
  const stopped = await Promise.all(
    wanted.map((email) =>
      prisma.externalEffect.findUnique({
        where: { idempotencyKey: stopKey(context, email) },
      }),
    ),
  );
  wanted.forEach((email, index) => {
    const row = stopped[index];
    if (row?.spaceId === context.spaceId && row.kind === KIND && row.status === "completed")
      stops.set(email, "do_not_contact");
  });
  if (!roleId) return stops;
  await Promise.all(wanted.map(async (email) => {
    if (stops.has(email)) return;
    const row = await prisma.externalEffect.findUnique({ where: { idempotencyKey: stopKey(context, email, roleId) } });
    if (row?.spaceId === context.spaceId && row.kind === KIND && row.status === "completed")
      stops.set(email, "role_contact_stopped");
  }));
  const decided = await prisma.recruitingCandidate.findMany({
    where: {
      roleId,
      role: { spaceId: context.spaceId, userId: context.userId },
      consideration: { not: Prisma.DbNull },
    },
    select: {
      candidateKey: true,
      contactEmail: true,
      consideration: true,
      occurrences: { select: { linkedinUrl: true } },
    },
  });
  const held = decided.flatMap((candidate) => {
    const operation = (candidate.consideration as { operation?: unknown } | null)?.operation;
    return operation === "hold" || operation === "pass" ? [{ ...candidate, operation }] : [];
  });
  if (!held.length) return stops;
  const addressesOf = await roleAddressBook(
    prisma,
    context,
    roleId,
    held.map((person) => person.candidateKey),
  );
  for (const candidate of held)
    for (const email of addressesOf(candidate))
      if (wanted.includes(email) && !stops.has(email))
        stops.set(email, candidate.operation === "hold" ? "on_hold" : "passed");
  return stops;
}

/**
 * The role’s registered address, campaign records and saved lookups. A contact can be
 * removed before its first campaign or delivery creates a separate address binding.
 */
export async function roleAddressBook(
  prisma: PrismaClient,
  context: Pick<AdapterContext, "spaceId" | "userId">,
  roleId: string,
  candidateKeys: readonly string[] = [],
) {
  const bindings = await listRoleCampaigns(prisma, { spaceId: context.spaceId, roleId });
  const byKey = new Map<string, string[]>();
  for (const { binding: bound } of bindings) {
    const binding = bound as {
      leads?: Record<string, { email?: unknown }>;
      staged?: Record<string, { email?: unknown }>;
    } | null;
    for (const [key, lead] of [
      ...Object.entries(binding?.leads ?? {}),
      ...Object.entries(binding?.staged ?? {}),
    ])
      if (typeof lead?.email === "string")
        byKey.set(key, [...(byKey.get(key) ?? []), address(lead.email)]);
  }
  const crmKeys = candidateKeys.filter(isRoleCrmDecisionKey);
  if (crmKeys.length) {
    const people = await prisma.$transaction((tx) =>
      readRoleCrmDecisionPeople(
        tx,
        { ...context, email: "", isDeploymentOwner: false },
        roleId,
        crmKeys,
      ),
    );
    for (const person of people)
      if (person.email) byKey.set(person.requestedKey, [address(person.email)]);
  }
  for (const item of await roleContactAddressRows(prisma, context, roleId, candidateKeys)) {
    if (!item.shared)
      byKey.set(item.candidateKey, [...(byKey.get(item.candidateKey) ?? []), item.address]);
  }
  const found = await lookedUpContactEmails(prisma, context);
  return (candidate: {
    candidateKey: string;
    contactEmail?: string | null;
    occurrences: { linkedinUrl: string | null }[];
  }) => {
    const keys = [
      candidate.candidateKey,
      ...candidate.occurrences.map((occurrence) => linkedinPersonKey(occurrence.linkedinUrl)),
    ].filter((key): key is string => Boolean(key));
    return [
      ...new Set([
        ...(candidate.contactEmail ? [address(candidate.contactEmail)] : []),
        ...(z.email().safeParse(candidate.candidateKey).success
          ? [address(candidate.candidateKey)]
          : []),
        ...(byKey.get(candidate.candidateKey) ?? []),
        ...keys.flatMap((key) => (found.get(key) ?? []).map((email) => address(email.address))),
      ]),
    ];
  };
}

/** Who must not be emailed and why, in place of a card or a send. */
export function outreachStopRefusal(
  stops: Map<string, OutreachStop>,
  afterApproval = false,
): string {
  const why: Record<OutreachStop, string> = {
    do_not_contact: "the recruiter asked that they never be contacted again",
    role_contact_stopped: "outreach to this address is stopped for this role",
    on_hold: "they are on hold for this role",
    passed: "they were passed on for this role",
  };
  // Each stop is the recruiter's own earlier decision; a newer one replaces it (recruiting_feedback
  // for hold or pass, pause_campaign allow_again for a stopped address).
  return `${afterApproval ? "Nothing was sent" : "Nothing was sent and no card was shown"}: ${[...stops].map(([email, stop]) => `${email} (${why[stop]})`).join("; ")}. These are the recruiter's own earlier decisions; a newer decision replaces them: recruiting_feedback changes a hold or pass, and pause_campaign with allow_again lifts a stopped address.`;
}

type Rest = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) => Promise<Record<string, unknown>>;
type Binding = {
  campaignId?: unknown;
  campaignName?: unknown;
  leads?: Record<string, { email?: unknown }>;
  staged?: Record<string, { email?: unknown }>;
};

/**
 * Stops one person: takes them out of every campaign of this account that holds them (and the
 * campaign named), so no follow-up reaches them, and records that they are not contacted again.
 * The mail service has no per-person pause (Lead.status is read-only), so taking the lead out of
 * the campaign is the stop. Emails already sent stay sent. Sends nothing.
 */
export async function stopContact(
  prisma: PrismaClient,
  rest: Rest,
  context: AdapterContext,
  serverId: string,
  input: { email: string; campaign_id?: string | undefined; allow_again?: boolean | undefined },
  ownedCampaigns?: ReadonlySet<string>,
  roleId?: string,
) {
  return oneAtATime(prisma, [candidateMailDispatchLock(context), ["instantly-send", context.spaceId, serverId]],
    () => stopContactUnderDispatchLock(prisma, rest, context, serverId, input, ownedCampaigns, roleId));
}

async function stopContactUnderDispatchLock(
  prisma: PrismaClient,
  rest: Rest,
  context: AdapterContext,
  serverId: string,
  input: { email: string; campaign_id?: string | undefined; allow_again?: boolean | undefined },
  ownedCampaigns?: ReadonlySet<string>,
  roleId?: string,
) {
  const email = address(input.email);
  if (input.allow_again) {
    const lifted = await liftContactStop(prisma, context, email, roleId);
    return {
      email,
      allowedAgain: lifted,
      state: lifted
        ? "The requested stop was lifted. Other contact restrictions still apply. Nobody was added back or emailed."
        : "This person had no stop recorded; nothing changed.",
    };
  }
  // Block new dispatches even when the provider cannot finish removing its queued leads.
  const allBindings = (
    await listRoleCampaigns(prisma, {
      spaceId: context.spaceId,
      userId: context.userId,
      mcpServerId: serverId,
    })
  ).map(({ row, binding }) => ({ id: row.id, roleId: row.roleId, result: binding }));
  const bindings = allBindings.filter((row) => !roleId || row.roleId === roleId);
  const holds = (entries: Binding["leads"]) =>
    Object.values(entries ?? {}).some(
      (lead) => typeof lead?.email === "string" && address(lead.email) === email,
    );
  const holding = bindings.filter(({ result }) => {
    const binding = result as Binding | null;
    return Boolean(binding && (holds(binding.leads) || holds(binding.staged)));
  });
  const campaigns = new Set<string>(roleId ? [] : ownedCampaigns);
  if (input.campaign_id && !roleId) campaigns.add(input.campaign_id);
  // Imported and independently edited campaigns can hold recipients absent from our lead cache.
  for (const { result } of bindings) {
    const id = (result as Binding).campaignId;
    if (typeof id === "string") campaigns.add(id);
  }
  if (roleId && input.campaign_id && !campaigns.has(input.campaign_id))
    throw new Error("The campaign does not belong to this role.");
  const receipt = await prisma.$transaction(tx => saveLockedContactStop(tx, context, email, input.campaign_id ?? null, roleId));
  if (roleId && allBindings.some(row => row.roleId !== roleId && campaigns.has((row.result as Binding).campaignId as string)))
    throw new Error("New sends are blocked for this role. An existing campaign is shared with another role; its queued follow-ups could not be stopped independently.");
  const stoppedIn: string[] = [];
  for (const campaignId of campaigns) {
    const listed = await rest("POST", "/leads/list", {
      campaign: campaignId,
      contacts: [email],
      limit: 100,
    });
    if (!Array.isArray(listed.items))
      throw new Error(
        `New sends are blocked; queued follow-ups could not be verified. Its answer: ${providerAnswer(listed)}`,
      );
    const leads = listed.items as {
      id?: unknown;
      email?: unknown;
    }[];
    for (const lead of leads) {
      if (typeof lead.email !== "string")
        throw new Error(
          `Could not verify the queued recipient. Its answer: ${providerAnswer(lead)}`,
        );
      if (address(lead.email) !== email) continue;
      if (typeof lead.id !== "string")
        throw new Error(
          `The queued recipient has no id to remove. Its answer: ${providerAnswer(lead)}`,
        );
      await rest("DELETE", `/leads/${lead.id}`);
      if (!stoppedIn.includes(campaignId)) stoppedIn.push(campaignId);
    }
    if (stoppedIn.includes(campaignId)) {
      const checked = await rest("POST", "/leads/list", { campaign: campaignId, contacts: [email], limit: 100 });
      if (!Array.isArray(checked.items) || checked.items.some(lead => typeof lead?.email !== "string" || address(lead.email) === email))
        throw new Error("New sends are blocked; removal from queued follow-ups has not been verified.");
    }
  }
  // Out of the role's records too, so a later add or send does not bring them back.
  const keep = (entries: Binding["leads"]) =>
    Object.fromEntries(
      Object.entries(entries ?? {}).filter(
        ([, lead]) => typeof lead?.email !== "string" || address(lead.email) !== email,
      ),
    );
  for (const { id, result } of holding) {
    const binding = result as RoleCampaignBinding & Binding;
    await saveRoleCampaign(prisma, id, {
      ...binding,
      leads: keep(binding.leads),
      ...(binding.staged ? { staged: keep(binding.staged) } : {}),
    });
  }
  return {
    email,
    ...receipt,
    stopped: true,
    contactScope: roleId ? "person_in_role" : "person_across_account",
    changesCandidateConsideration: false,
    stoppedInCampaigns: stoppedIn,
    ...(roleId ? { roleId } : {}),
    state: roleId ? `Stopped outreach to ${email} for this role. No queued follow-up for this address remains in its campaigns. Nothing was sent.` : `Recorded: ${email} is not contacted again from this account, and no follow-up goes to them${stoppedIn.length ? "" : " (no campaign of this account was emailing them)"}. Nothing was sent; emails already sent cannot be taken back.`,
  };
}
