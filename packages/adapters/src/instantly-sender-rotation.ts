import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { claimPoolMailboxForSend } from "@rakazo/domain/accounts";
import type { InstantlyRest } from "./instantly-native-writes.js";
import {
  adoptAssignedSenders,
  confirmedSendingMailboxes,
  sendingMailboxState,
  sendingToday,
} from "./instantly-senders.js";

/**
 * Every address this account may send from right now: confirmed for the account, active at the
 * mail service and still carrying the account's display name. A send spreads over all of them, the
 * way the mail service rotates a campaign's mailboxes (Instantly `email_list`), so volume grows
 * with the account's addresses instead of stopping at one address's daily limit.
 */
export async function readyAccountSenders(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  rest: InstantlyRest,
  context: Pick<AdapterContext, "userId" | "spaceId">,
) {
  const ready: string[] = [];
  for (const sender of await confirmedSendingMailboxes(prisma, context)) {
    const state = await sendingMailboxState(rest, sender.email);
    if (state.usable && "displayName" in state && state.displayName === sender.displayName)
      ready.push(sender.email);
  }
  return ready;
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  a.every((email) => b.some((other) => other.toLowerCase() === email.toLowerCase()));

/**
 * Puts all of the account's ready addresses on the campaign. Returns the campaign as the mail
 * service now holds it; with no ready address the campaign is left as it is, so the caller's own
 * checks report why nothing can be sent.
 */
export async function spreadOverAccountSenders(
  prisma: Pick<PrismaClient, "recruitingSendingMailbox">,
  rest: InstantlyRest,
  context: Pick<AdapterContext, "userId" | "spaceId">,
  campaign: Record<string, unknown>,
) {
  const ready = await readyAccountSenders(prisma, rest, context);
  const current = Array.isArray(campaign.email_list)
    ? campaign.email_list.filter((email): email is string => typeof email === "string")
    : [];
  if (!ready.length || sameSet(ready, current)) return campaign;
  const id = String(campaign.id);
  await rest("PATCH", `/campaigns/${id}`, { email_list: ready });
  return rest("GET", `/campaigns/${id}`);
}

/** Pool addresses one send may take at most, so a runaway request cannot empty the pool. */
const MOST_ADDED_PER_SEND = 10;

/**
 * When the account's addresses have less room left today than this send's people, the account
 * takes more of the product's ready addresses, one at a time, under its sender name, and the send
 * spreads over them: one address at its daily limit never holds a recruiter's send back
 * (maintainer 2026-12-20 07:50). With no room known or the pool empty, the send goes as it is and
 * the provider sends the rest when the limit resets. Returns the campaign with its sendingToday.
 */
export async function addSendersForToday(
  prisma: PrismaClient,
  rest: InstantlyRest,
  context: AdapterContext,
  serverId: string,
  campaign: Record<string, unknown> & { sendingToday?: Awaited<ReturnType<typeof sendingToday>> },
  people: number,
) {
  const name = (await confirmedSendingMailboxes(prisma, context))[0]?.displayName;
  for (let added = 0; added < MOST_ADDED_PER_SEND; added++) {
    const today = campaign.sendingToday;
    if (!name || !today || today.left >= people) return campaign;
    const claimed = await claimPoolMailboxForSend(prisma, context.userId);
    if (!claimed) return campaign;
    await prisma.sendingMailboxAssignment.updateMany({
      where: { email: claimed.email, userId: context.userId },
      data: { displayName: name },
    });
    await adoptAssignedSenders(prisma, rest, context, serverId);
    const spread = await spreadOverAccountSenders(prisma, rest, context, campaign);
    campaign = { ...spread, sendingToday: await sendingToday(rest, spread.email_list) };
  }
  return campaign;
}
