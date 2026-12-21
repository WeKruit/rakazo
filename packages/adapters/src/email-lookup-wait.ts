import type { JobPublisher } from "@rakazo/adapter-kit";
import { emailLookupWaitJob } from "@rakazo/adapter-kit";
import type { RunTrigger } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { memberOf } from "./recruiting-agent-run-wait.js";

export const EMAIL_LOOKUP_POLL_MS = 60_000;
const MAX_WAIT_MS = 24 * 60 * 60_000;

type Payload = {
  threadId: string;
  botId: string;
  spaceId: string;
  userId: string;
  effectId: string;
  since: string;
};

/** A stored lookup that is still running. Does not start another lookup. */
export async function armEmailLookupWait(
  deps: { jobs: Pick<JobPublisher, "enqueue"> },
  payload: Omit<Payload, "since">,
  now = Date.now(),
): Promise<void> {
  await deps.jobs.enqueue(
    emailLookupWaitJob(
      { ...payload, since: new Date(now).toISOString() },
      new Date(now + EMAIL_LOOKUP_POLL_MS),
    ),
  );
}

export function emailLookupUnclearPrompt(): string {
  return "The email lookup has no confirmed result. A second send was not made, and the lookup was not started again.";
}

/** Facts from a stored lookup. No provider call and no send. */
export function emailLookupResultPrompt(result: unknown): string {
  const content = (result as { structuredContent?: { people?: unknown } } | null)
    ?.structuredContent;
  const people = Array.isArray(content?.people) ? content.people : [];
  if (!people.length)
    return "The email lookup finished with no people in its result. A second send was not made.";
  let found = 0;
  let pending = 0;
  let failed = 0;
  for (const person of people) {
    if (!person || typeof person !== "object") continue;
    const row = person as { emails?: unknown; lookups?: { outcome?: string }[] };
    const emails = Array.isArray(row.emails) ? row.emails.length : 0;
    if (emails) found += 1;
    else if (row.lookups?.some((item) => item.outcome === "pending")) pending += 1;
    else if (
      row.lookups?.length &&
      row.lookups.every((item) => item.outcome === "failed" || item.outcome === "skipped")
    )
      failed += 1;
  }
  const online =
    found === 0 && pending === 0 && failed === people.length
      ? " No email could be found online."
      : "";
  return `Email lookup result: ${found} with an address, ${pending} still running, ${people.length - found - pending} without.${online} A second send was not made.`;
}

export async function waitForEmailLookup(
  deps: {
    prisma: PrismaClient;
    jobs: Pick<JobPublisher, "enqueue">;
    events: Pick<ThreadEvents, "wakeSessions">;
  },
  payload: Payload,
  now = Date.now(),
): Promise<void> {
  const skipped = (reason: string) =>
    getLogger().info("email_lookup.wait.skipped", { effectId: payload.effectId, reason });
  if (now - Date.parse(payload.since) > MAX_WAIT_MS) return skipped("too old");
  const thread = await deps.prisma.thread.findFirst({
    where: { id: payload.threadId, userId: payload.userId, spaceId: payload.spaceId },
    select: { id: true, spaceId: true, userId: true, botId: true, groupId: true },
  });
  if (!thread || !(await memberOf(deps.prisma, thread, payload.botId)))
    return skipped("origin left the account");
  const effect = await deps.prisma.externalEffect.findFirst({
    where: {
      id: payload.effectId,
      spaceId: payload.spaceId,
      run: { userId: payload.userId, spaceId: payload.spaceId },
    },
    select: { status: true, result: true },
  });
  if (!effect) return skipped("no stored lookup");
  if (effect.status === "intended" || effect.status === "executing") {
    await deps.jobs.enqueue(emailLookupWaitJob(payload, new Date(now + EMAIL_LOOKUP_POLL_MS)));
    return;
  }
  const unclear = effect.status === "unknown" || effect.status === "failed";
  const text = unclear ? emailLookupUnclearPrompt() : emailLookupResultPrompt(effect.result);
  const sessionId = await deps.prisma.$transaction(async (tx) => {
    const submitted = await submitConversationWakeOnce(
      tx,
      {
        spaceId: thread.spaceId,
        userId: thread.userId,
        threadId: thread.id,
        botId: payload.botId,
      },
      {
        kind: "followUp",
        trigger: "tool_background" satisfies RunTrigger,
        payload: {
          text,
          internal: true,
          wakeKey: `email-lookup:${payload.effectId}:${effect.status}`,
        },
      },
    );
    return submitted?.sessionId ?? null;
  });
  if (!sessionId) return skipped("already told");
  await deps.events.wakeSessions([sessionId]);
}
