import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AdapterContext, ConnectorProvider } from "@rakazo/adapter-kit";
import type {
  Actor,
  CandidateEmailLookupInput,
  CandidateEmailLookupOutput,
} from "@rakazo/contracts";
import { CandidateEmailLookupInputSchema } from "@rakazo/contracts";
import { boundDirectApprovalRequest } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { accountSpend, getRecruitingWorkspaceRoleId, IsolationError } from "@rakazo/db";
import { FULLENRICH_MCP } from "../../platform-mcp-credential.js";
import type { RecruitingThreadTarget } from "../../recruiting-reads.js";
import type { FindEmailsResult } from "./contact-lookup.js";
import { linkedinPersonKey } from "./profiles.js";

const TOOL = "native_find_emails";

/**
 * The candidate page's Find email, for one person or the people ticked in the role's table. It
 * runs the agent's own lookup (find_emails) on this conversation's contact-lookup connection and
 * stores its receipt the way the agent's call is stored, under the conversation's latest run, so
 * the role's Contacts, the person's contact block, reuse and spend read it like any other lookup.
 * Only people of this conversation's role, read by key; the server reads their LinkedIn links.
 */
export async function executeCandidateEmailLookup(
  deps: {
    prisma: PrismaClient;
    connectors: Pick<ConnectorProvider, "execute">;
    reauthorize: () => Promise<RecruitingThreadTarget>;
    stillAuthorized: () => Promise<boolean>;
  },
  actor: Actor,
  target: RecruitingThreadTarget,
  value: CandidateEmailLookupInput,
): Promise<CandidateEmailLookupOutput> {
  const input = CandidateEmailLookupInputSchema.parse(value);
  const guard = async () => {
    if (
      !(await deps.stillAuthorized()) ||
      !isDeepStrictEqual(await deps.reauthorize(), target) ||
      (await getRecruitingWorkspaceRoleId(deps.prisma, actor, { threadId: target.threadId })) !==
        input.roleId
    )
      throw new IsolationError();
  };
  await guard();
  const saved = await deps.prisma.recruitingCandidate.findMany({
    where: {
      roleId: input.roleId,
      candidateKey: { in: [...new Set(input.candidateKeys)] },
      role: { spaceId: actor.spaceId, userId: actor.userId },
    },
    select: {
      candidateKey: true,
      shortlisted: true,
      contactName: true,
      sourcingName: true,
      occurrences: { select: { name: true, company: true, linkedinUrl: true } },
    },
  });
  const people = saved.map((candidate) => {
    const row = candidate.occurrences.find((occurrence) =>
      linkedinPersonKey(occurrence.linkedinUrl ?? ""),
    );
    return {
      candidateKey: candidate.candidateKey,
      shortlisted: candidate.shortlisted,
      name:
        candidate.sourcingName?.trim() ||
        candidate.contactName?.trim() ||
        row?.name?.trim() ||
        "Unknown",
      linkedinUrl: row?.linkedinUrl ?? null,
      company: row?.company?.trim() || undefined,
    };
  });
  // Lookups are for shortlisted people only; find_emails holds the same rule for every caller.
  const lookable = people.filter((person) => person.linkedinUrl && person.shortlisted);
  if (!lookable.length) return answer(people, undefined);

  const botIds = target.kind === "group" ? target.memberBotIds : [target.botId];
  const assignments = await deps.prisma.botMcpServer.findMany({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      botId: { in: botIds },
      server: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        enabled: true,
        endpoint: FULLENRICH_MCP,
        transport: "streamable_http" as const,
      },
    },
    orderBy: { botId: "asc" },
    include: { server: true },
  });
  const lookup = assignments.find(
    (assignment) =>
      assignment.allowAllTools ||
      (Array.isArray(assignment.allowedTools) && assignment.allowedTools.includes("enrich_bulk")),
  );
  if (!lookup) throw new Error("This role has no contact lookup connected.");
  const run = await deps.prisma.run.findFirst({
    where: {
      threadId: target.threadId,
      botId: { in: botIds },
      userId: actor.userId,
      spaceId: actor.spaceId,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!run) throw new IsolationError();

  const route = {
    connectorId: "mcp",
    resourceId: lookup.server.id,
    resourceRevision: lookup.server.revision,
    toolName: TOOL,
  };
  const args = {
    people: lookable.map((person) => ({
      name: person.name,
      linkedin_url: person.linkedinUrl!,
      ...(person.company ? { company: person.company } : {}),
    })),
  };
  // One press, one lookup: the same press arriving again reads what it stored.
  const idempotencyKey = JSON.stringify(["page-find-emails", actor.spaceId, input.clientNonce]);
  const pressed = await deps.prisma.externalEffect.findUnique({ where: { idempotencyKey } });
  if (pressed && pressed.spaceId !== actor.spaceId) throw new IsolationError();
  if (pressed?.status === "completed") return answer(people, lookupResult(pressed.result));
  if (pressed) throw new Error("This lookup is still running.");
  // The same monthly limit that stops the agent's paid work stops this one.
  if ((await accountSpend(deps.prisma, actor.userId))?.reached)
    throw new Error("This account reached its monthly spending limit.");
  const effect = await deps.prisma.externalEffect.create({
    data: {
      spaceId: actor.spaceId,
      runId: run.id,
      kind: `mcp__${lookup.server.slug}__find_emails`,
      idempotencyKey,
      status: "intended",
      request: boundDirectApprovalRequest(
        route,
        args,
        "__rakazoCatalogTool",
      ) as Prisma.InputJsonValue,
    },
  });
  const context: AdapterContext = {
    reauthorize: guard,
    operationId: randomUUID(),
    traceId: randomUUID(),
    userId: actor.userId,
    spaceId: actor.spaceId,
    botId: lookup.botId,
    runId: run.id,
    // The lookup finishes and is stored even when the page that asked has gone.
    signal: AbortSignal.timeout(6 * 60_000),
  };
  let result: unknown;
  let failure: string | undefined;
  for await (const event of deps.connectors.execute(
    { tool: TOOL, route, executionId: randomUUID(), args },
    context,
  )) {
    if (event.type === "result") result = event.data;
    if (event.type === "error") failure = event.message;
  }
  await deps.prisma.externalEffect.update({
    where: { id: effect.id },
    data: failure
      ? { status: "failed", result: { error: failure } }
      : { status: "completed", result: (result ?? null) as Prisma.InputJsonValue },
  });
  if (failure) throw new Error("The email lookup did not finish. Nothing new was found.");
  return answer(people, lookupResult(result));
}

function lookupResult(stored: unknown): FindEmailsResult | undefined {
  const content = (stored as { structuredContent?: unknown } | null)?.structuredContent;
  return content &&
    typeof content === "object" &&
    Array.isArray((content as FindEmailsResult).people)
    ? (content as FindEmailsResult)
    : undefined;
}

function answer(
  people: { candidateKey: string; linkedinUrl: string | null }[],
  result: FindEmailsResult | undefined,
): CandidateEmailLookupOutput {
  const byKey = new Map(
    (result?.people ?? []).map((person) => [linkedinPersonKey(person.linkedin_url), person]),
  );
  return {
    people: people.map((person) => {
      const found = person.linkedinUrl
        ? byKey.get(linkedinPersonKey(person.linkedinUrl))
        : undefined;
      const emails = (found?.emails ?? []).map((email) => ({
        address: email.address,
        type: email.type,
        status: email.status,
        ...(email.origin === "profile" ? { origin: email.origin } : {}),
      }));
      return {
        candidateKey: person.candidateKey,
        emails,
        outcome: !person.linkedinUrl
          ? "no_profile"
          : !found
            ? "not_shortlisted"
            : emails.length
              ? "found"
              : found?.lookups.some((attempt) => attempt.outcome === "pending")
                ? "still_looking"
                : "none_found",
      };
    }),
    paidLookups: result?.summary.paid_lookups ?? 0,
  };
}
