import type {
  JobPublisher,
  NotificationProvider,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import {
  messagingDeliverJob,
  recruitingCandidateProfilesJob,
  routineWakeupJob,
  sessionDriveJob,
} from "@rakazo/adapter-kit";
import type { Pool, PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { Prisma } from "@rakazo/db"
import { archiveIdleTestRoles } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import type { PoolClient } from "pg";
import { reconcileApprovalVerifications } from "./approval-verification.js";
import { offerAccountMailboxCheckins } from "./candidate-mail-scan.js";
import { CHILD_JOB_WINDOW_MS, returnChildJobs } from "./child-jobs.js";
import { scheduleComputerControlExpiry } from "./computer-control.js";
import { checkOperatorAlerts, OPERATOR_ALERT_INTERVAL_MS } from "./operations/operator-alerts.js";
import { fillClientCompanies } from "./recruiting/roles/client-company-fill.js";
import { queueOpeningAddresses } from "./open-sending-address.js";
import { askEndedInterviewOutcomes } from "./recruiting/scheduling/interview-ended.js";
import { wakeUpcomingInterviews } from "./recruiting/scheduling/interview-upcoming.js";
import { reconcileLongSearchEmails } from "./recruiting/search/long-search-notice.js";
import { rearmRecruitingAgentRunWaits } from "./recruiting-agent-run-wait.js";
import { REPLY_SAFETY_NET_MINUTES, sweepRecruitingCheckins } from "./recruiting-checkin.js";
import { reconcileRecruitingQuestions } from "./recruiting-question-nudge.js";
import { reconcileStuckWork } from "./stuck-work.js";
import { InMemoryJobQueue } from "./wakeup.js";

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 100;
// After one full sweep per process, profile intents are discovered from recent saves only;
// older unprojected saves are swept again when the process restarts.
const PROFILE_RECENT_MS = 60 * 60_000;
const ROUTINE_LOOKAHEAD_MS = 60_000;
const CONTROL_LOOKAHEAD_MS = 60_000;
/** Searches still running at the provider get their follow-up re-armed this often. */
const SEARCH_WAIT_REARM_MS = 2 * 60_000;
/** How often ended interviews without an outcome are looked for (one notice each, interview-ended.ts). */
const INTERVIEW_ENDED_CHECK_MS = 2 * 60_000;
/** How often the reply safety net's interval is looked up. */
const REPLY_SAFETY_NET_CHECK_MS = 5 * 60_000;
/** Test roles under WeKruit idle seven days are archived once a day (user card 12-19). */
const TEST_ROLE_ARCHIVE_CHECK_MS = 24 * 60 * 60_000;
/**
 * How often client companies due a lookup are looked up (client-company-fill.ts); their page shows
 * them as being looked up meanwhile.
 */
const CLIENT_COMPANY_FILL_MS = 60_000;
/** A child job's end is first left to its run's own hook; the sweep picks up one it missed. */
const CHILD_JOB_HOOK_GRACE_MS = 2 * 60_000;
// Two keys give Rakazo's lock a namespace without relying on a hash that might collide
// with an application using the one-key advisory-lock API.
const RECONCILIATION_LOCK_NAMESPACE = 1_380_019_075;
const RECONCILIATION_LOCK_ID = 1;
/** A leader touches its lock session every tick (30 s); one silent this long is gone. */
const STALE_LEADER_SECONDS = 5 * 60;

type Cursor = { at: Date; id: string };
type ControlCursor = { at: Date | null; id: string };

export interface ReconciliationLeadership {
  tryAcquire(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * Holds a session advisory lock for the lifetime of the elected reconciler. Followers
 * retry on every reconciliation interval, so a disconnected or stopped leader is
 * replaced without coordinating through application state.
 */
export function createPostgresReconciliationLeadership(
  pool: Pick<Pool, "connect">,
  options: { lockId?: number; staleLeaderSeconds?: number } = {},
): ReconciliationLeadership {
  const lockId = options.lockId ?? RECONCILIATION_LOCK_ID;
  const staleLeaderSeconds = options.staleLeaderSeconds ?? STALE_LEADER_SECONDS;
  let leaderClient: PoolClient | undefined;
  let leaderErrorListener: (() => void) | undefined;

  const loseClient = (client: PoolClient) => {
    if (leaderClient !== client) return;
    leaderClient = undefined;
    leaderErrorListener = undefined;
    client.release(true);
  };

  return {
    async tryAcquire() {
      if (leaderClient) {
        // Each tick touches the lock's session, so followers can tell a live leader from one
        // whose worker died without closing its connection.
        const client = leaderClient;
        try {
          await client.query("SELECT 1");
          return true;
        } catch {
          loseClient(client);
        }
      }

      const candidate = await pool.connect();
      try {
        const result = await candidate.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired",
          [RECONCILIATION_LOCK_NAMESPACE, lockId],
        );
        if (!result.rows[0]?.acquired) {
          // A worker that vanished (a replaced container) can leave its session open and keep
          // the lock, so no one reconciles until the connection times out (20 minutes on staging,
          // 2026-11-14). A holder whose session has been idle far past the tick is ended here.
          await candidate.query(
            `SELECT pg_terminate_backend(a.pid) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
             WHERE l.locktype = 'advisory' AND l.granted AND l.classid = $1::integer::oid
               AND l.objid = $2::integer::oid AND l.objsubid = 2 AND a.state = 'idle'
               AND a.state_change < now() - make_interval(secs => $3)`,
            [RECONCILIATION_LOCK_NAMESPACE, lockId, staleLeaderSeconds],
          );
          candidate.release();
          return false;
        }

        leaderClient = candidate;
        leaderErrorListener = () => loseClient(candidate);
        candidate.once("error", leaderErrorListener);
        return true;
      } catch (error) {
        candidate.release(true);
        throw error;
      }
    },

    async release() {
      const client = leaderClient;
      if (!client) return;
      leaderClient = undefined;
      if (leaderErrorListener) client.removeListener("error", leaderErrorListener);
      leaderErrorListener = undefined;

      let destroy = false;
      try {
        const result = await client.query<{ released: boolean }>(
          "SELECT pg_advisory_unlock($1::integer, $2::integer) AS released",
          [RECONCILIATION_LOCK_NAMESPACE, lockId],
        );
        destroy = result.rows[0]?.released !== true;
      } catch {
        // Never return a connection with an uncertain session lock to the pool.
        destroy = true;
      } finally {
        client.release(destroy);
      }
    },
  };
}

export function createJobReconciler(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    events?: ThreadEvents;
    notifications?: NotificationProvider;
    /** Emails the recruiter once when a card has waited on them (recruiting-question-nudge). */
    email?: TransactionalEmailProvider;
    webOrigin?: string;
    leadership?: ReconciliationLeadership;
    reconcileComputerUpdates?: () => Promise<void>;
    reconcileCloudAgents?: () => Promise<void>;
    /** Operator alerts (operations/operator-alerts.ts): the job queue's pool and the public origin. */
    alerts?: { jobs?: Pick<Pool, "query">; apiUrl?: string };
  },
  options: { intervalMs?: number; batchSize?: number } = {},
) {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  let timer: ReturnType<typeof setInterval> | undefined;
  let reconciling: Promise<void> | undefined;
  let stuckCursor: Cursor | undefined;
  let questionCursor: Cursor | undefined;
  let routineCursor: Cursor | undefined;
  let controlCursor: ControlCursor | undefined;
  let profileCursor: Cursor | undefined;
  let profileSweptAt: Date | undefined;
  let controlScanDeadline: Date | undefined;
  let searchWaitsArmedAt = 0;
  let checkinsOfferedAt = 0;
  let safetyNetCheckedAt = 0;
  let interviewsCheckedAt = 0;
  let testRolesCheckedAt = 0;
  let clientCompaniesFilledAt = 0;
  // Alerts run on their own timer, beside the pass: a hung probe must not delay recovery work,
  // and a pass that never ends must still be reported.
  let alertTimer: ReturnType<typeof setInterval> | undefined;
  let alerting: Promise<void> | undefined;
  let passStartedAt: Date | undefined;
  // Set on stop: an in-flight pass ends at its next step instead of querying a closing pool.
  let stopped = false;

  const reconcileOnce = async () => {
    if (reconciling) return reconciling;
    passStartedAt = new Date();
    reconciling = (async () => {
      if (deps.leadership && !(await deps.leadership.tryAcquire())) return;

      const auxiliary = await Promise.allSettled(
        [deps.reconcileCloudAgents, deps.reconcileComputerUpdates].map(async (reconcile) =>
          reconcile?.(),
        ),
      );
      for (const result of auxiliary) {
        if (result.status === "rejected")
          getLogger().error("auxiliary reconciliation", result.reason);
      }

      if (stopped) return;
      // Without Graphile the trigger only records pending people. A running build holds
      // its deleted rows until commit; skip those rather than queue another whole build.
      if (deps.jobs instanceof InMemoryJobQueue) {
        try {
          const accounts = await deps.prisma.$queryRaw<{ userId: string; spaceId: string }[]>(Prisma.sql`
            SELECT user_id AS "userId", space_id AS "spaceId"
            FROM recruiting_contact_people_pending
            WHERE to_regnamespace('graphile_worker') IS NULL
              AND id IN (SELECT min(id) FROM recruiting_contact_people_pending GROUP BY user_id, space_id)
            ORDER BY id LIMIT ${batchSize} FOR KEY SHARE SKIP LOCKED
          `);
          await Promise.all(accounts.map((payload) => deps.jobs.enqueue({
            name: "recruiting_contacts.build",
            payload,
            replaceKey: `recruiting_contacts.build:${payload.userId}:${payload.spaceId}`,
            keepExisting: true,
          })));
        } catch (error) {
          getLogger().error("recruiting contacts reconciliation", error);
        }
      }
      if (stopped) return;
      const now = new Date();
      await reconcileApprovalVerifications(deps.prisma, deps.jobs, now, batchSize).catch(
        (error) => {
          getLogger().error("approved send verification reconciliation", error);
        },
      );
      try {
        // Newly marked save receipts are the durable intent. Never load raw profile facts here.
        const pages = await deps.prisma.$queryRaw<
          { id: string; createdAt: Date; pageEffectId: string }[]
        >(Prisma.sql`
          SELECT saving.id, saving."createdAt", page."effectId" AS "pageEffectId"
          FROM external_effects saving
          JOIN recruiting_candidate_pages page ON page."effectId"=saving.result->>'sourceEffectId'
          WHERE saving.kind='recruiting_research' AND saving.status='completed'
            AND saving.result->>'profileFactsVersion'='1'
            AND NOT EXISTS (SELECT 1 FROM external_effects done
              WHERE done.kind='recruiting_profile_projection' AND done.status='completed'
                AND done."idempotencyKey"='recruiting-profile-project:'||page."effectId"||':'||page."artifactHash")
            ${profileCursor ? Prisma.sql`AND (saving."createdAt",saving.id)>(${profileCursor.at},${profileCursor.id})` : Prisma.empty}
            ${profileSweptAt ? Prisma.sql`AND saving."createdAt">${new Date(profileSweptAt.getTime() - PROFILE_RECENT_MS)}` : Prisma.empty}
          ORDER BY saving."createdAt",saving.id LIMIT ${batchSize}
        `);
        await Promise.all(
          pages.map((page) => deps.jobs.enqueue(recruitingCandidateProfilesJob(page.pageEffectId))),
        );
        const last = pages.at(-1);
        profileCursor =
          pages.length === batchSize && last ? { at: last.createdAt, id: last.id } : undefined;
        if (!profileCursor) profileSweptAt = now;
      } catch (error) {
        getLogger().error("recruiting profile reconciliation", error);
      }
      if (stopped) return;
      try {
        questionCursor = await reconcileRecruitingQuestions({
          ...deps,
          now,
          batchSize,
          cursor: questionCursor,
        });
      } catch (error) {
        getLogger().error("recruiting question reconciliation", error);
      }
      if (stopped) return;
      try {
        await reconcileLongSearchEmails({ ...deps, now, batchSize });
      } catch (error) {
        getLogger().error("long search email reconciliation", error);
      }
      if (stopped) return;
      if (now.getTime() - searchWaitsArmedAt >= SEARCH_WAIT_REARM_MS) {
        searchWaitsArmedAt = now.getTime();
        try {
          await rearmRecruitingAgentRunWaits(deps, now, batchSize);
        } catch (error) {
          getLogger().error("search follow-up re-arm", error);
        }
      }
      if (stopped) return;
      // Candidates' replies arrive as mail-service notices (mail-push.ts) that start the reply
      // check-ins. Reading every mailbox is only the safety net for a notice that never came, at
      // the deployment's interval: the mail service's read allowance is shared by its workspace.
      if (now.getTime() - safetyNetCheckedAt >= REPLY_SAFETY_NET_CHECK_MS) {
        safetyNetCheckedAt = now.getTime();
        try {
          const settings = await deps.prisma.deploymentSettings.findUnique({
            where: { id: "default" },
            select: { replySafetyNetMinutes: true },
          });
          const minutes = settings ? settings.replySafetyNetMinutes : REPLY_SAFETY_NET_MINUTES;
          if (minutes && now.getTime() - checkinsOfferedAt >= minutes * 60_000) {
            checkinsOfferedAt = now.getTime();
            await Promise.all([
              sweepRecruitingCheckins({ prisma: deps.prisma, jobs: deps.jobs, now, batchSize }),
              offerAccountMailboxCheckins(deps.prisma, deps.jobs),
            ]);
          }
        } catch (error) {
          getLogger().error("reply check-in sweep", error);
        }
      }
      if (stopped) return;
      if (now.getTime() - testRolesCheckedAt >= TEST_ROLE_ARCHIVE_CHECK_MS) {
        testRolesCheckedAt = now.getTime();
        try {
          const swept = await archiveIdleTestRoles(deps.prisma, now);
          if (swept.archived.length || swept.failed.length)
            getLogger().info("idle test roles archived", swept);
        } catch (error) {
          getLogger().error("idle test role archive", error);
        }
      }
      if (stopped) return;
      if (now.getTime() - clientCompaniesFilledAt >= CLIENT_COMPANY_FILL_MS) {
        clientCompaniesFilledAt = now.getTime();
        try {
          await fillClientCompanies({ prisma: deps.prisma }, undefined, now);
        } catch (error) {
          getLogger().error("client company fill", error);
        }
        try {
          await queueOpeningAddresses(deps.prisma, deps.jobs);
        } catch (error) {
          getLogger().error("opening sending addresses", error);
        }
      }
      if (stopped) return;
      if (deps.events && now.getTime() - interviewsCheckedAt >= INTERVIEW_ENDED_CHECK_MS) {
        interviewsCheckedAt = now.getTime();
        try {
          await askEndedInterviewOutcomes({ prisma: deps.prisma, events: deps.events, now });
        } catch (error) {
          getLogger().error("ended interview notices", error);
        }
        try {
          await wakeUpcomingInterviews({ prisma: deps.prisma, events: deps.events, now });
        } catch (error) {
          getLogger().error("upcoming interview notices", error);
        }
      }
      if (stopped) return;
      try {
        stuckCursor = await reconcileStuckWork({
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          notifications: deps.notifications,
          now,
          batchSize,
          cursor: stuckCursor,
        });
      } catch (error) {
        getLogger().error("stuck work reconciliation", error);
      }
      if (stopped) return;
      controlScanDeadline ??= new Date(now.getTime() + CONTROL_LOOKAHEAD_MS);
      const routineCursorFilter = routineCursor
        ? {
            OR: [
              { nextRunAt: { gt: routineCursor.at } },
              { nextRunAt: routineCursor.at, id: { gt: routineCursor.id } },
            ],
          }
        : undefined;
      const controlCursorFilter = controlCursor
        ? controlCursor.at
          ? {
              OR: [
                { controlLeaseExpiresAt: { gt: controlCursor.at } },
                {
                  controlLeaseExpiresAt: controlCursor.at,
                  id: { gt: controlCursor.id },
                },
                { controlLeaseExpiresAt: null },
              ],
            }
          : { controlLeaseExpiresAt: null, id: { gt: controlCursor.id } }
        : undefined;
      const [routines, controls, dueOutbound, unmirroredMessagingRuns] = await Promise.all([
        deps.prisma.routine.findMany({
          where: {
            AND: [
              {
                active: true,
                nextRunAt: { lte: new Date(now.getTime() + ROUTINE_LOOKAHEAD_MS) },
              },
              ...(routineCursorFilter ? [routineCursorFilter] : []),
            ],
          },
          orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
          take: batchSize,
          select: { id: true, nextRunAt: true },
        }),
        deps.prisma.computer.findMany({
          where: {
            AND: [
              { controlLeaseId: { not: null } },
              {
                OR: [
                  { controlLeaseExpiresAt: null },
                  {
                    controlLeaseExpiresAt: {
                      lte: controlScanDeadline,
                    },
                  },
                ],
              },
              ...(controlCursorFilter ? [controlCursorFilter] : []),
            ],
          },
          orderBy: [{ controlLeaseExpiresAt: "asc" }, { id: "asc" }],
          take: batchSize,
          select: {
            id: true,
            controlBotId: true,
            controlLeaseId: true,
            controlLeaseExpiresAt: true,
          },
        }),
        deps.prisma.messagingOutbound.findFirst({
          where: {
            status: "pending",
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
          },
          select: { id: true },
        }),
        deps.prisma.run.findMany({
          where: { trigger: "messaging", status: "completed", messagingMirroredAt: null },
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: batchSize,
          select: { id: true },
        }),
      ]);

      const events = deps.events;
      if (events) {
        // A child job's end is returned by the hook after its run (child-jobs.ts); a job whose
        // hook never ran (its worker died) is handed to the same return path here, once.
        const open = await deps.prisma.childJob.findMany({
          where: {
            endedAt: null,
            createdAt: {
              gte: new Date(now.getTime() - CHILD_JOB_WINDOW_MS),
              lte: new Date(now.getTime() - CHILD_JOB_HOOK_GRACE_MS),
            },
          },
          distinct: ["childThreadId"],
          orderBy: [{ childThreadId: "asc" }],
          take: batchSize,
          select: { childThreadId: true },
        });
        await Promise.all(
          open.map((job) =>
            returnChildJobs(
              { prisma: deps.prisma, jobs: deps.jobs, events },
              job.childThreadId,
            ).catch((error) => getLogger().error("child job return reconciliation", error)),
          ),
        );
      }

      if (stopped) return;
      try {
        // A session with no live owner and input it has not taken, or a run it was in the middle
        // of (its owner died), is driven again; the new owner resumes the run from storage.
        const sessions = await sessionsWithoutOwner(deps.prisma, now, batchSize);
        await Promise.all(sessions.map((id) => deps.jobs.enqueue(sessionDriveJob(id))));
      } catch (error) {
        getLogger().error("session lease reconciliation", error);
      }

      // The sweep only makes sure each job exists: a queued or failed one keeps its retry state.
      await Promise.all([
        ...routines.flatMap((routine) =>
          routine.nextRunAt
            ? [
                deps.jobs.enqueue({
                  ...routineWakeupJob(routine.id, routine.nextRunAt),
                  keepExisting: true,
                }),
              ]
            : [],
        ),
        ...controls.flatMap((computer) =>
          computer.controlLeaseId
            ? [
                scheduleComputerControlExpiry(
                  deps.jobs,
                  computer.id,
                  computer.controlLeaseId,
                  computer.controlLeaseExpiresAt ?? now,
                ),
              ]
            : [],
        ),
        ...(dueOutbound
          ? [deps.jobs.enqueue({ ...messagingDeliverJob(), keepExisting: true })]
          : []),
        ...unmirroredMessagingRuns.map((run) =>
          deps.jobs.enqueue({ ...messagingDeliverJob(run.id), keepExisting: true }),
        ),
      ]);

      const lastRoutine = routines.at(-1);
      routineCursor =
        routines.length === batchSize && lastRoutine?.nextRunAt
          ? { at: lastRoutine.nextRunAt, id: lastRoutine.id }
          : undefined;
      const lastControl = controls.at(-1);
      controlCursor =
        controls.length === batchSize && lastControl
          ? { at: lastControl.controlLeaseExpiresAt, id: lastControl.id }
          : undefined;
      if (!controlCursor) controlScanDeadline = undefined;
    })().finally(() => {
      reconciling = undefined;
      passStartedAt = undefined;
    });
    return reconciling;
  };
  const alertOnce = () => {
    const alerts = deps.alerts;
    if (!alerts || alerting || stopped) return;
    alerting = (async () => {
      if (deps.leadership && !(await deps.leadership.tryAcquire())) return;
      await checkOperatorAlerts({
        ...alerts,
        prisma: deps.prisma,
        email: deps.email,
        now: new Date(),
        passStartedAt,
      });
    })()
      .catch((error) => getLogger().error("operator alerts", error))
      .finally(() => {
        alerting = undefined;
      });
  };
  const reconcileSafely = () => {
    void reconcileOnce().catch((error) =>
      getLogger().error("background job reconciliation", error),
    );
  };

  return {
    reconcileOnce,
    start() {
      if (timer) return;
      stopped = false;
      reconcileSafely();
      timer = setInterval(reconcileSafely, intervalMs);
      timer.unref?.();
      if (deps.alerts) {
        alertTimer = setInterval(alertOnce, OPERATOR_ALERT_INTERVAL_MS);
        alertTimer.unref?.();
      }
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (alertTimer) clearInterval(alertTimer);
      alertTimer = undefined;
      await reconciling?.catch(() => undefined);
      await alerting;
      await deps.leadership?.release();
    },
  };
}

/**
 * Sessions whose lease has lapsed (or was never taken) that still have undelivered input or a
 * projected run that never ended: its owner died, and the next owner resumes it from storage.
 */
export async function sessionsWithoutOwner(
  prisma: Pick<PrismaClient, "$queryRaw">,
  now: Date,
  limit: number,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT s.id FROM conversation_sessions s
    WHERE (s."leaseExpiresAt" IS NULL OR s."leaseExpiresAt" <= ${now})
      AND (
        EXISTS (SELECT 1 FROM session_inputs i
          WHERE i."sessionId" = s.id AND i."deliveredAt" IS NULL)
        OR EXISTS (SELECT 1 FROM runs r
          WHERE r."threadId" = s."threadId" AND r."botId" = s."botId"
            AND r.status = 'running')
      )
    ORDER BY s."leaseExpiresAt" ASC NULLS FIRST, s.id
    LIMIT ${limit}
  `);
  return rows.map((row) => row.id);
}
