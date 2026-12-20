import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AdapterContext, ConnectorProvider } from "@rakazo/adapter-kit";
import type { Actor, CandidateContactInput, CandidateContactOutput } from "@rakazo/contracts";
import { CandidateContactInputSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db"
import { getRecruitingWorkspaceRoleId, readRoleDecisionPeople } from "@rakazo/domain/roles";
import {
  liftContactStop,
  outreachStops,
  recordContactStop,
  roleAddressBook,
} from "../../outreach-stops.js";
import type { RecruitingThreadTarget } from "../../recruiting-reads.js";

/**
 * The candidate page's "don't contact again" control: an internal record, so no card (P17). It
 * runs the agent's own stop (pause_campaign with an address, or allow_again) on this
 * conversation's mail connection for every address the role's records hold for the person; with
 * no mail connection no campaign can hold them, so the stop record is the whole stop. Only a
 * person of this conversation's role, read by key, never a typed address.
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
  const mail = await deps.prisma.botMcpServer.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      botId: { in: botIds },
      server: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        enabled: true,
        endpoint: "https://mcp.instantly.ai/mcp",
        transport: "streamable_http" as const,
      },
    },
    orderBy: { botId: "asc" },
    include: { server: true },
  });
  const context: AdapterContext = {
    reauthorize: guard,
    operationId: randomUUID(),
    traceId: randomUUID(),
    userId: actor.userId,
    spaceId: actor.spaceId,
    botId: mail?.botId ?? run.botId,
    runId: run.id,
    signal: deps.signal ?? AbortSignal.timeout(30_000),
  };
  for (const email of addresses) {
    await guard();
    if (!mail) {
      if (input.action === "stop") await recordContactStop(deps.prisma, context, email, null);
      else await liftContactStop(deps.prisma, context, email);
      continue;
    }
    for await (const event of deps.connectors.execute(
      {
        tool: "native_instantly_pause_campaign",
        route: {
          connectorId: "mcp",
          resourceId: mail.server.id,
          resourceRevision: mail.server.revision,
          toolName: "native_instantly_pause_campaign",
        },
        executionId: randomUUID(),
        args: { email, scope: "account", ...(input.action === "allow_again" ? { allow_again: true } : {}) },
      },
      context,
    ))
      if (event.type === "error") throw new Error("Could not change who is contacted");
  }
  await guard();
  return read();
}
