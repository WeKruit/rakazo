import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import type { RoleFence } from "@rakazo/domain/roles";
import { listRecruitingSchedulingPlans } from "@rakazo/domain/interviews";

export async function accountMcpServers(prisma: PrismaClient, actor: Actor) {
  return await prisma.mcpServer.findMany({
    where: { userId: actor.userId, spaceId: actor.spaceId },
    select: {
      id: true,
      name: true,
      endpoint: true,
      transport: true,
      secretId: true,
      enabled: true,
      revision: true,
      assignments: {
        where: { userId: actor.userId, spaceId: actor.spaceId },
        select: { botId: true, allowAllTools: true, allowedTools: true },
      },
    },
  });
}

/**
 * The account's services and their sign-in state, read once for every role of one account read
 * (Home, the account pages) instead of once per role. Scoped to one request: a later request
 * reads them again, so a changed connection shows on the next read.
 */
export type AccountCorrespondenceReads = {
  servers?: ReturnType<typeof accountMcpServers>;
  signIn: Map<string, Promise<"none" | "connected" | "reconnect">>;
  /** Each conversation's interview plans, read once though the role page and its calendar both need them. */
  plans: Map<string, ReturnType<typeof listRecruitingSchedulingPlans>>;
  /** Set by an account read over many roles: their end-of-read fences, checked once at its end. */
  fences?: RoleFence[];
};

export function accountCorrespondenceReads(): AccountCorrespondenceReads {
  return { signIn: new Map(), plans: new Map() };
}

export function accountSchedulingPlans(
  shared: AccountCorrespondenceReads,
  prisma: PrismaClient,
  actor: Actor,
  input: Parameters<typeof listRecruitingSchedulingPlans>[2],
) {
  let plans = shared.plans.get(input.threadId);
  if (!plans) {
    plans = listRecruitingSchedulingPlans(prisma, actor, {
      ...input,
      ...(shared.fences ? { fences: shared.fences } : {}),
    });
    plans.catch(() => undefined);
    shared.plans.set(input.threadId, plans);
  }
  return plans;
}
