import type { ConnectorProvider, JobPublisher } from "@rakazo/adapter-kit";
import { emailLookupWaitJob } from "@rakazo/adapter-kit";
import type { RunTrigger } from "@rakazo/contracts";
import { boundDirectApprovalDetails } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { lookupSummary } from "./recruiting/candidates/contact-lookup.js";
import type { FindEmailsResult } from "./recruiting/candidates/contact-lookup.js";
import { linkedinPersonKey } from "./recruiting/candidates/profiles.js";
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
  roleId?: string;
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

export function lookupResult(stored: unknown): FindEmailsResult | undefined {
  const content = (stored as { structuredContent?: FindEmailsResult } | null)?.structuredContent;
  return Array.isArray(content?.people) ? content : undefined;
}

export function lookupPending(result: unknown): boolean {
  return (
    lookupResult(result)?.people.some((person) =>
      person.lookups?.some((attempt) => attempt.outcome === "pending"),
    ) ?? false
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
    connector?: Pick<ConnectorProvider, "execute">;
  },
  payload: Payload,
  now = Date.now(),
): Promise<void> {
  const skipped = (reason: string) =>
    getLogger().info("email_lookup.wait.skipped", { effectId: payload.effectId, reason });
  const expired = now - Date.parse(payload.since) > MAX_WAIT_MS;
  const later = () =>
    deps.jobs.enqueue(emailLookupWaitJob(payload, new Date(now + EMAIL_LOOKUP_POLL_MS)));
  const thread = await deps.prisma.thread.findFirst({
    where: {
      id: payload.threadId,
      userId: payload.userId,
      spaceId: payload.spaceId,
      activeRecruitingRoleId: payload.roleId,
    },
    select: { id: true, spaceId: true, userId: true, botId: true, groupId: true },
  });
  if (!thread || !(await memberOf(deps.prisma, thread, payload.botId)))
    return skipped("origin left the account");
  const effect = await deps.prisma.externalEffect.findFirst({
    where: {
      id: payload.effectId,
      spaceId: payload.spaceId,
      run: { userId: payload.userId, spaceId: payload.spaceId, threadId: thread.id },
    },
    select: { status: true, result: true, request: true, runId: true },
  });
  if (!effect) return skipped("no stored lookup");
  if (!expired && (effect.status === "intended" || effect.status === "executing")) return later();
  let result: unknown = effect.result;
  const stored = lookupResult(result);
  // A completed effect is a durable receipt, including the ids of jobs still running.
  // Only completed receipts project into the shared, account-scoped lookup cache.
  if (!expired && effect.status === "completed" && stored && lookupPending(result)) {
    const bound = boundDirectApprovalDetails(effect.request, "__rakazoCatalogTool");
    if (bound?.route.connectorId !== "mcp" || bound.route.toolName !== "native_find_emails")
      return skipped("not a lookup receipt");
    const jobs = new Map<string, string>();
    const pending = stored.people.flatMap((person) => {
      const job = person.lookups.find((attempt) => attempt.outcome === "pending")?.job;
      const key = linkedinPersonKey(person.linkedin_url);
      if (!job || !key) return [];
      jobs.set(key, job);
      return [{ name: person.name, linkedin_url: person.linkedin_url }];
    });
    if (!pending.length || !deps.connector) return later();
    const want =
      bound.args.want === "personal" || bound.args.want === "work" ? bound.args.want : undefined;
    let read: FindEmailsResult | undefined;
    for await (const event of deps.connector.execute(
      {
        tool: bound.route.toolName,
        route: bound.route,
        executionId: payload.effectId,
        args: { people: pending, want },
      },
      {
        operationId: payload.effectId,
        traceId: payload.effectId,
        runId: effect.runId,
        spaceId: payload.spaceId,
        userId: payload.userId,
        botId: payload.botId,
        contactLookupJobs: jobs,
        signal: AbortSignal.timeout(45_000),
      },
    )) {
      if (event.type === "result") read = lookupResult(event.data);
    }
    if (!read) return later();
    const finished = new Map(
      read.people
        .filter((person) =>
          person.lookups.some(
            (attempt) =>
              attempt.source === 1 &&
              attempt.outcome !== "pending" &&
              attempt.outcome !== "skipped",
          ),
        )
        .map((person) => [linkedinPersonKey(person.linkedin_url), person]),
    );
    if (!finished.size) return later();
    const people = stored.people.map((person) => {
      const next = finished.get(linkedinPersonKey(person.linkedin_url));
      if (!next || !person.lookups.some((attempt) => attempt.outcome === "pending")) return person;
      return {
        ...person,
        emails: [
          ...next.emails,
          ...person.emails.filter((email) => !next.emails.some((e) => e.address === email.address)),
        ],
        lookups: [
          ...person.lookups.filter((attempt) => attempt.outcome !== "pending"),
          ...next.lookups,
        ],
      };
    });
    const { paid_lookups, over_monthly_limit, monthly_lookups, not_looked_up, next_step } =
      stored.summary;
    const summary = {
      ...lookupSummary(people, want, paid_lookups),
      over_monthly_limit,
      monthly_lookups,
      not_looked_up,
      next_step,
    };
    result = { ...(effect.result as object), structuredContent: { ...stored, people, summary } };
    const updated = await deps.prisma.externalEffect.updateMany({
      where: {
        id: payload.effectId,
        spaceId: payload.spaceId,
        status: "completed",
        result: { equals: effect.result as Prisma.InputJsonValue },
      },
      data: { result: result as Prisma.InputJsonValue },
    });
    if (!updated.count || summary.still_looking) return later();
  }
  const unclear = effect.status !== "completed" || lookupPending(result);
  const text = unclear ? emailLookupUnclearPrompt() : emailLookupResultPrompt(result);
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
