import { accountSpend, seesOperatorSpend } from "@rakazo/domain/billing";
import type { ExecutorDeps } from "@rakazo/adapters/modules/executor";
import { RECRUITING_CLAUDE_MODEL } from "@rakazo/adapters/modules/deployment-model";
import { driveClaudeRecruitingSession } from "./claude-driver.js";
import { sessionOwner } from "./stage-model-gateway.js";
import { createSessionRunner } from "../../tools/_kit/runner.js";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { ensureRecruitingGrants } from "@rakazo/domain/roles";
import { createSessionDriver, driveAsSessionAccount, type DriveSession, type SessionDriverDeps } from "./session-driver.js";
import { loadSessionConfig } from "./session-load.js";

/** API and worker use the same recruiting runner and the same tools for deferred approvals. */
export function bindSessionRunner(deps: {
  executor: { sessionLoadDeps: ExecutorDeps };
  realtime: Pick<RealtimeFanout, "subscribe">;
  workerId: string;
  projection: SessionDriverDeps["projection"];
  afterRun?: SessionDriverDeps["afterRun"];
  /**
   * The restricted, row-level-secured client (`createActorDb`) with the stores built on it (plan
   * steps 11b and 11c). When given, the session's load, storage, lease, projection, memory and
   * every tool read and write through it as the session's own account. Provisioning uses the
   * worker's client before discovery, scoped to the persisted session owner.
   */
  actor?: Pick<ExecutorDeps, "prisma" | "events" | "memory">;
}): DriveSession {
  const sessionLoadDeps = deps.actor
    ? { ...deps.executor.sessionLoadDeps, ...deps.actor }
    : deps.executor.sessionLoadDeps;
  const readAccountSpend = (userId: string, now?: Date) =>
    accountSpend(deps.executor.sessionLoadDeps.prisma, userId, now);
  const runner = createSessionRunner(sessionLoadDeps, readAccountSpend);
  const { prisma, secrets, ...load } = sessionLoadDeps;
  const drive = createSessionDriver(
    {
      prisma,
      realtime: deps.realtime,
      workerId: deps.workerId,
      dataDir: sessionLoadDeps.dataDir,
      load: {
        ...load,
        isAccountOperator: (userId) =>
          seesOperatorSpend(deps.executor.sessionLoadDeps.prisma, userId),
        readAccountSpend,
        readSessionOwner: (userId) => sessionOwner(deps.executor.sessionLoadDeps.prisma, userId),
      },
      projection: deps.actor ? { ...deps.projection, events: deps.actor.events } : deps.projection,
      runner,
      ...(deps.afterRun ? { afterRun: deps.afterRun } : {}),
      ...(secrets ? { secrets } : {}),
    },
    (scope, bot) =>
      ensureRecruitingGrants(deps.executor.sessionLoadDeps.prisma, scope, deps.projection.jobs, bot),
    {
      drive: driveClaudeRecruitingSession,
      async approvalContext(session, key) {
        const config = await loadSessionConfig(
          { ...session.load, prisma: session.prisma, runner: session.runner, trigger: () => "user" },
          key,
          RECRUITING_CLAUDE_MODEL,
        );
        return { config, scope: await config.toolContext() };
      },
    },
  );
  return deps.actor ? driveAsSessionAccount(deps.executor.sessionLoadDeps.prisma, drive) : drive;
}
