import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AdapterContext, ConnectorProvider } from "@rakazo/adapter-kit";
import type { Actor, CandidateContactInput, CandidateContactOutput } from "@rakazo/contracts";
import { CandidateContactInputSchema } from "@rakazo/contracts";
import { INSTANTLY_MCP_ENDPOINT } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db"
import { candidateConsideration, getRecruitingWorkspaceRoleId, readRoleDecisionPeople, type RoleRemovalReceipt } from "@rakazo/domain/roles";
import {
  liftContactStop,
  outreachStops,
  recordContactStop,
  roleAddressBook,
} from "../../outreach-stops.js";
import type { RecruitingThreadTarget } from "../../recruiting-reads.js";

/**
 * The candidate page's "don't contact again" control: an internal record, so no card (P17). It
 * stops each role-verified address across the account's mail connections. Lifting the account
 * record is a single operation and does not put anyone back in a campaign.
 */
export async function executeCandidateContact(
  deps: {
    prisma: PrismaClient;
    connectors: Pick<ConnectorProvider, "execute">;
    signal?: AbortSignal;
    reauthorize: () => Promise<RecruitingThreadTarget>;
    stillAuthorized: () => Promise<boolean>;
  },
  actor: Actor,
  target: RecruitingThreadTarget,
  value: CandidateContactInput,
): Promise<CandidateContactOutput> {
  const input = CandidateContactInputSchema.parse(value);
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
  const candidate = await deps.prisma.$transaction(async (tx) => {
    const [member] = await readRoleDecisionPeople(tx, actor, input.roleId, [input.candidateKey]);
    if (!member) throw new IsolationError();
    const saved = await tx.recruitingCandidate.findFirst({
      where: { roleId: input.roleId, candidateKey: member.candidateKey },
      select: { contactEmail: true, occurrences: { select: { linkedinUrl: true } } },
    });
    return { ...member, contactEmail: saved?.contactEmail, occurrences: saved?.occurrences ?? [] };
  });
  const byKey = await roleAddressBook(deps.prisma, actor, input.roleId, [candidate.requestedKey, candidate.candidateKey]);
  // An email key is admitted above only from the selected role's verified original delivery.
  const addresses = [...new Set([
    ...(candidate.contactEmail ? [candidate.contactEmail.trim().toLowerCase()] : []),
    ...(candidate.candidateKey.startsWith("email:") ? [candidate.candidateKey.slice(6)] : []),
    ...byKey(candidate), ...byKey({ ...candidate, candidateKey: candidate.requestedKey }),
  ])];
  const read = async () => {
    const stops = await outreachStops(deps.prisma, actor, input.roleId, addresses);
    const stoppedAddresses = addresses.filter(email => stops.get(email) === "do_not_contact");
    const roleStoppedAddresses = addresses.filter(email => stops.has(email) && stops.get(email) !== "do_not_contact");
    return {
      candidateKey: input.candidateKey,
      addresses,
      stoppedAddresses,
      ...(roleStoppedAddresses.length ? { roleStoppedAddresses } : {}),
      stopped: addresses.length > 0 && stoppedAddresses.length === addresses.length,
    };
  };
  if (input.action === "read" || !addresses.length) return read();
  const botIds = target.kind === "group" ? target.memberBotIds : [target.botId];
  const run = await deps.prisma.run.findFirst({
    where: {
      threadId: target.threadId,
      botId: { in: botIds },
      userId: actor.userId,
      spaceId: actor.spaceId,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, botId: true },
  });
  if (!run) throw new IsolationError();
  const owner = { userId: actor.userId, spaceId: actor.spaceId };
  const official = { endpoint: INSTANTLY_MCP_ENDPOINT, transport: "streamable_http" };
  // A campaign can outlive its assignment. Never use another conversation's bot to reach it.
  const servers = await deps.prisma.mcpServer.findMany({
    where: { ...owner, OR: [official, { recruitingRoleCampaigns: { some: owner } }] },
    select: {
      id: true, revision: true,
      assignments: {
        where: { ...owner, botId: { in: botIds }, server: { ...official, enabled: true } },
        orderBy: { botId: "asc" }, select: { botId: true, allowAllTools: true, allowedTools: true },
      },
    },
  });
  const mail = servers.flatMap(({ id, revision, assignments }) => {
    const grant = assignments.find(({ allowAllTools, allowedTools }) => allowAllTools ||
      (Array.isArray(allowedTools) && ["get_email", "list_emails"].every(tool => allowedTools.includes(tool))));
    return grant ? [{ id, revision, botId: grant.botId }] : [];
  });
  const context: AdapterContext = {
    reauthorize: guard,
    operationId: randomUUID(),
    traceId: randomUUID(),
    ...owner,
    botId: run.botId,
    runId: run.id,
    signal: deps.signal ?? AbortSignal.timeout(30_000),
  };
  const lift = input.action === "allow_again";
  if (lift && !mail.length && servers.some(server => server.assignments.length)) throw new IsolationError();
  let confirmed = lift || mail.length === servers.length;
  for (const email of addresses) {
    if (lift && !mail.length) {
      await guard();
      await liftContactStop(deps.prisma, context, email);
      continue;
    }
    let recorded = false;
    for (const server of lift ? mail.slice(0, 1) : mail) {
      await guard();
      let stopped = false;
      try {
        for await (const event of deps.connectors.execute({
          tool: "native_instantly_pause_campaign",
          route: {
            connectorId: "mcp", resourceId: server.id, resourceRevision: server.revision,
            toolName: "native_instantly_pause_campaign",
          },
          executionId: randomUUID(),
          args: { email, scope: "account", ...(lift ? { allow_again: true } : {}) },
        }, { ...context, botId: server.botId })) {
          if (event.type === "error") throw new Error("Could not change who is contacted");
          if (event.type !== "result") continue;
          const result = (event.data as { structuredContent?: { result?: Record<string, unknown> } })?.structuredContent?.result;
          stopped = result?.stopped === true && result.email === email && result.contactScope === "person_across_account";
        }
      } catch (error) {
        context.signal.throwIfAborted();
        if (lift || error instanceof IsolationError) throw error;
        stopped = false;
      }
      if (stopped) recorded = true;
      else if (!lift) confirmed = false;
    }
    // A connector can fail before reaching the local stop. Its receipt is idempotent per address.
    if (!lift && !recorded) {
      await guard();
      await recordContactStop(deps.prisma, context, email, null);
    }
  }
  await guard();
  const state = await read();
  return { ...state, stopped: state.stopped && confirmed };
}

/** A committed removal authorizes only this person's existing queue in this role.
 * The local write is already durable. Replays check what is still queued, even if the
 * previous call lost its response. A later decision supersedes this receipt. */
export async function reconcileRemovedOutreach(
  { prisma, connector }: { prisma: PrismaClient; connector?: Pick<ConnectorProvider, "execute"> },
  actor: Actor,
  context: AdapterContext,
  roleId: string,
  keys: string[],
  removal: RoleRemovalReceipt,
) {
  const verified: string[] = [];
  const unverified = new Set(keys);
  const pending = () => ({ status: "unverified", verified, unverified: [...unverified] });
  const owner = { userId: actor.userId, spaceId: actor.spaceId };
  const signal = context.signal;
  signal.throwIfAborted();
  try {
    const bindings = await prisma.recruitingRoleCampaign.findMany({
      where: { ...owner, roleId }, select: { mcpServerId: true }, distinct: ["mcpServerId"],
    });
    if (!bindings.length) return { status: "no_campaign", verified, unverified: [] };
    if (!connector || !context.botId) return pending();
    const servers = await prisma.botMcpServer.findMany({
      where: {
        ...owner, botId: context.botId, serverId: { in: bindings.map(row => row.mcpServerId) },
        server: { ...owner, enabled: true, endpoint: INSTANTLY_MCP_ENDPOINT, transport: "streamable_http" },
      },
      select: { server: { select: { id: true, revision: true } } },
    });
    const people = await prisma.$transaction(tx => readRoleDecisionPeople(tx, actor, roleId, keys));
    for (const person of people) {
      const check = async () => {
        signal.throwIfAborted();
        await context.reauthorize?.();
        const current = await prisma.recruitingCandidate.findUnique({
          where: { roleId_candidateKey: { roleId, candidateKey: person.stateKey } },
          select: { removedAt: true, consideration: true, revision: true },
        });
        const decision = current && candidateConsideration(actor, current.consideration);
        // A later hold or pass keeps the removal episode. Resume ends it and drops its message ids.
        const removals = decision?.removalMessageIds ?? (decision?.operation === "pass" ? [decision.source.messageId] : []);
        if (!current?.removedAt || current.revision !== person.revision || !removals.includes(removal.sourceMessageId))
          throw new IsolationError();
      };
      const candidateKeys = [...new Set([person.stateKey, person.candidateKey, person.requestedKey])];
      // A later address edit cannot expand the removal authorized by this decision.
      const addresses = new Set((removal.queued ?? [])
        .filter(lead => lead.candidateKey === person.stateKey)
        .map(lead => lead.email));
      if (!addresses.size) continue;
      let confirmed = servers.length === bindings.length;
      for (const { server } of servers) for (const email of addresses) {
        let stopped = false;
        try {
          await check();
          for await (const event of connector.execute({
            tool: "native_instantly_pause_campaign",
            route: {
              connectorId: "mcp", resourceId: server.id, resourceRevision: server.revision,
              toolName: "native_instantly_pause_campaign",
            },
            args: { scope: "role", role_id: roleId, email }, executionId: randomUUID(),
          }, { ...context, removedFromRole: { effectId: removal.effectId, candidateKeys }, reauthorize: check })) {
            if (event.type === "error") throw new Error("Unverified campaign removal");
            if (event.type !== "result") continue;
            const result = (event.data as { structuredContent?: { result?: Record<string, unknown> } })?.structuredContent?.result;
            stopped = result?.stopped === true && result.roleId === roleId && result.email === email;
          }
        } catch {
          signal.throwIfAborted();
          stopped = false;
        }
        if (!stopped) confirmed = false;
      }
      if (confirmed) {
        unverified.delete(person.requestedKey);
        verified.push(person.requestedKey);
      }
    }
  } catch {
    signal.throwIfAborted();
    return pending();
  }
  return unverified.size ? pending() : { status: "verified", verified, unverified: [] };
}
