import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { Pool, PrismaClient } from "@rakazo/db";
import { accountSpend } from "@rakazo/domain/billing";
import { getLogger } from "@rakazo/logging";
import { readJobQueue } from "../wakeup.js";

/**
 * Operator alerts, checked by the elected job reconciler. Each rule is a symptom read from the
 * database or the public site (Google SRE "Monitoring Distributed Systems": page on symptoms,
 * keep it simple). State follows Prometheus/Alertmanager: a condition is pending until it has held
 * for `holdMs` (Prometheus `for`, which also keeps a brief blip from mailing), then firing,
 * re-sent every `REPEAT_MS` (Alertmanager `repeat_interval`), and a resolved notice is sent when it
 * clears (`send_resolved`). The state row lives in Postgres so a new leader does not re-send what
 * the last one sent, and it only moves after the email was accepted, so a failed send is retried.
 *
 * The thresholds are starting values for launch; change them here when a week of data says so.
 */
export const OPERATOR_ALERT_INTERVAL_MS = 60_000;
const REPEAT_MS = 4 * 60 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const RESTART_WINDOW_MS = 15 * 60_000;
const LONG_QUERY_SECONDS = 120;
const CONNECTION_SHARE = 0.8;
/**
 * A write that waits this long on another transaction's row lock is already failing a recruiter's
 * action (12-12: a 280 s Contacts build made send writes wait until their 120 s cancel).
 */
const LOCK_WAIT_MS = 30_000;
/** A transaction left open this long holds its locks and snapshot for nothing (12-07 purge). */
const IDLE_TRANSACTION_MS = 60_000;
/** A background job other than a conversation drive that runs this long is stuck or pathological. */
const JOB_RUN_MS = 5 * 60_000;
const JOB_FAILED_WINDOW_MS = 15 * 60_000;
const JOB_WAIT_SECONDS = 10 * 60;
const FAILED_RUN_WINDOW_MS = 15 * 60_000;
const FAILED_RUN_MIN = 3;
const FAILED_RUN_SHARE = 0.25;
const SPENDERS_WINDOW_MS = 24 * 60 * 60_000;
const SPENDERS_MAX = 50;
const MINUTE = 60_000;
const MAILBOX_ORDER_WINDOW_MS = 3 * 24 * 60 * 60_000;
const MAILBOX_ORDER_STUCK_MS = 30 * MINUTE;
const PASS_STALL_MS = 10 * MINUTE;
/** Warn while the pool holds fewer than this many new accounts' worth of sending addresses. */
const POOL_LOW_ACCOUNTS = 3;
/** A check still running after this counts as failed for this pass, so the next pass starts. */
const CHECK_TIMEOUT_MS = 45_000;

type Deps = {
  prisma: PrismaClient;
  /** The Graphile job queue's pool; absent when jobs run in memory. */
  jobs?: Pick<Pool, "query">;
  email?: TransactionalEmailProvider;
  /** The public origin; `/ready` there is what a customer's browser reaches. */
  apiUrl?: string;
  now: Date;
  /** When the job reconciler's current pass began; undefined between passes. */
  passStartedAt?: Date;
  fetch?: typeof fetch;
};

type Rule = {
  key: string;
  title: string;
  holdMs: number;
  /** An event (a restart) clears on its own and needs no resolved notice. */
  sendResolved: boolean;
  /** Mail again at once when the summary changes (a new account joins a list). */
  sendOnChange?: boolean;
  /** A costly check runs this often instead of every pass; between runs its state stays. */
  everyMs?: number;
  /** A summary while the condition holds, null when it does not. */
  check(deps: Deps): Promise<string | null>;
};

export const OPERATOR_ALERT_RULES: readonly Rule[] = [
  {
    key: "site_not_ready",
    title: "the site is not answering",
    // A recreate deploy answers 5xx for a few minutes (12-07: about 4); longer is an outage.
    holdMs: 6 * MINUTE,
    sendResolved: true,
    async check(deps) {
      if (!deps.apiUrl) return null;
      let url: string;
      try {
        url = new URL("/ready", deps.apiUrl).href;
      } catch {
        return `API_URL is not a valid URL, so the site cannot be checked.`;
      }
      try {
        const response = await (deps.fetch ?? fetch)(url, {
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        return response.ok ? null : `${url} answered ${response.status}.`;
      } catch {
        return `${url} did not answer within ${PROBE_TIMEOUT_MS / 1000} s.`;
      }
    },
  },
  {
    key: "database_restarted",
    title: "the database restarted",
    holdMs: 0,
    sendResolved: false,
    async check(deps) {
      const [row] = await deps.prisma.$queryRaw<{ started: Date }[]>`
        SELECT pg_postmaster_start_time() AS started`;
      if (!row || deps.now.getTime() - row.started.getTime() > RESTART_WINDOW_MS) return null;
      return `The database server started at ${row.started.toISOString()}; open connections were dropped.`;
    },
  },
  {
    key: "database_connections",
    title: "database connections are nearly used up",
    holdMs: 5 * MINUTE,
    sendResolved: true,
    async check(deps) {
      const [row] = await deps.prisma.$queryRaw<{ used: number; max: number }[]>`
        SELECT count(*)::int AS used, current_setting('max_connections')::int AS max
        FROM pg_stat_activity WHERE backend_type = 'client backend'`;
      if (!row || row.used < row.max * CONNECTION_SHARE) return null;
      return `${row.used} of ${row.max} database connections are in use.`;
    },
  },
  {
    key: "long_queries",
    title: "database queries are running too long",
    holdMs: 3 * MINUTE,
    sendResolved: true,
    async check(deps) {
      // Without pg_read_all_stats another role's rows have no query_start, so this sees the
      // product's own role, which runs every product query.
      const [row] = await deps.prisma.$queryRaw<{ count: number; longest: number | null }[]>`
        SELECT count(*)::int AS count,
          max(extract(epoch FROM now() - query_start))::int AS longest
        FROM pg_stat_activity
        WHERE state = 'active' AND datname = current_database() AND pid <> pg_backend_pid()
          AND backend_type = 'client backend'
          AND now() - query_start > make_interval(secs => ${LONG_QUERY_SECONDS})`;
      if (!row?.count) return null;
      return `${row.count} queries have run over ${LONG_QUERY_SECONDS} s (longest ${row.longest} s).`;
    },
  },
  {
    key: "lock_waits",
    title: "database writes are waiting on locks",
    holdMs: 0,
    sendResolved: true,
    async check(deps) {
      // pg_locks.waitstart (PostgreSQL 14+) dates each wait; the holder's statement text is the
      // product's own SQL with bind parameters, never customer data.
      const since = new Date(deps.now.getTime() - LOCK_WAIT_MS);
      const [row] = await deps.prisma.$queryRaw<
        { count: number; longest: number | null; holder: string | null }[]
      >`
        SELECT count(*)::int AS count,
          max(extract(epoch FROM now() - l.waitstart))::int AS longest,
          (array_agg(left(regexp_replace(h.query, '\s+', ' ', 'g'), 120) ORDER BY l.waitstart))[1] AS holder
        FROM pg_locks l
        JOIN pg_stat_activity w ON w.pid = l.pid
        LEFT JOIN pg_stat_activity h ON h.pid = (pg_blocking_pids(l.pid))[1]
        WHERE NOT l.granted AND l.waitstart < ${since} AND w.datname = current_database()`;
      if (!row?.count) return null;
      return `${row.count} ${row.count === 1 ? "statement has" : "statements have"} waited up to ${row.longest} s on a lock held by: ${row.holder ?? "(not visible)"}`;
    },
  },
  {
    key: "idle_transactions",
    title: "database transactions are left open",
    holdMs: 0,
    sendResolved: true,
    async check(deps) {
      const since = new Date(deps.now.getTime() - IDLE_TRANSACTION_MS);
      const [row] = await deps.prisma.$queryRaw<{ count: number; longest: number | null }[]>`
        SELECT count(*)::int AS count,
          max(extract(epoch FROM now() - xact_start))::int AS longest
        FROM pg_stat_activity
        WHERE state IN ('idle in transaction', 'idle in transaction (aborted)')
          AND datname = current_database() AND pid <> pg_backend_pid() AND state_change < ${since}`;
      if (!row?.count) return null;
      return `${row.count} ${row.count === 1 ? "transaction has" : "transactions have"} stayed open without a statement for over ${IDLE_TRANSACTION_MS / 1000} s (oldest began ${row.longest} s ago).`;
    },
  },
  {
    key: "jobs_running_long",
    title: "background jobs are running too long",
    holdMs: 0,
    sendResolved: true,
    async check(deps) {
      if (!deps.jobs) return null;
      const since = new Date(deps.now.getTime() - JOB_RUN_MS);
      const { rows } = await deps.jobs.query<{ task: string; count: number; longest: number }>(
        `select t.identifier as task, count(*)::int as count,
           max(extract(epoch from now() - j.locked_at))::int as longest
         from graphile_worker._private_jobs j
         join graphile_worker._private_tasks t on t.id = j.task_id
         where j.locked_at < $1 and t.identifier <> 'session.drive'
         group by 1 order by 3 desc`,
        [since],
      );
      if (!rows.length) return null;
      return rows.map((row) => `${row.task}: ${row.count} running, longest ${row.longest} s`).join("; ");
    },
  },
  {
    key: "jobs_failing",
    title: "background jobs failed every attempt",
    holdMs: 0,
    sendResolved: true,
    sendOnChange: true,
    async check(deps) {
      if (!deps.jobs) return null;
      const since = new Date(deps.now.getTime() - JOB_FAILED_WINDOW_MS);
      const { rows } = await deps.jobs.query<{ task: string; count: number; error: string }>(
        `select t.identifier as task, count(*)::int as count,
           left(min(substring(j.last_error from '\\S[^\\n]*')), 120) as error
         from graphile_worker._private_jobs j
         join graphile_worker._private_tasks t on t.id = j.task_id
         where j.attempts >= j.max_attempts and j.last_error is not null and j.updated_at >= $1
         group by 1 order by 2 desc`,
        [since],
      );
      if (!rows.length) return null;
      return rows.map((row) => `${row.task}: ${row.count} (${row.error})`).join("; ");
    },
  },
  {
    key: "reconciler_stalled",
    title: "background recovery has stopped",
    holdMs: 0,
    sendResolved: true,
    async check(deps) {
      if (!deps.passStartedAt) return null;
      const ran = deps.now.getTime() - deps.passStartedAt.getTime();
      if (ran < PASS_STALL_MS) return null;
      return `The job reconciler's pass started ${Math.round(ran / MINUTE)} min ago and has not finished, so stuck runs, routines and outbound sends are not being picked up.`;
    },
  },
  {
    key: "jobs_waiting",
    title: "background jobs are waiting",
    holdMs: 3 * MINUTE,
    sendResolved: true,
    async check(deps) {
      if (!deps.jobs) return null;
      const queue = await readJobQueue(deps.jobs);
      if (queue.oldestReadySeconds < JOB_WAIT_SECONDS) return null;
      return `${queue.ready} jobs are ready but not started; the oldest has waited ${Math.round(queue.oldestReadySeconds / 60)} min (${queue.running} running).`;
    },
  },
  {
    key: "runs_failing",
    title: "agent runs are failing",
    holdMs: 5 * MINUTE,
    sendResolved: true,
    async check(deps) {
      const since = new Date(deps.now.getTime() - FAILED_RUN_WINDOW_MS);
      // updatedAt narrows by the (status, updatedAt) index; completedAt drops old runs that a
      // later write (a mirror stamp) touched.
      const [row] = await deps.prisma.$queryRaw<{ failed: number; finished: number }[]>`
        SELECT count(*) FILTER (WHERE status = 'failed')::int AS failed,
          count(*)::int AS finished
        FROM runs WHERE status IN ('failed', 'completed') AND "updatedAt" >= ${since}
          AND "completedAt" >= ${since}`;
      if (!row || row.failed < FAILED_RUN_MIN || row.failed < row.finished * FAILED_RUN_SHARE)
        return null;
      return `${row.failed} of ${row.finished} agent runs that ended in the last ${FAILED_RUN_WINDOW_MS / MINUTE} min failed.`;
    },
  },
  {
    key: "accounts_at_spend_cap",
    title: "accounts reached their monthly spend cap",
    holdMs: 0,
    sendResolved: false,
    sendOnChange: true,
    // One spend read per active account takes about half a second on staging.
    everyMs: 15 * MINUTE,
    async check(deps) {
      const since = new Date(deps.now.getTime() - SPENDERS_WINDOW_MS);
      // Accounts that ran agent work in the last day; the runs index on (status, updatedAt) serves it.
      const spenders = await deps.prisma.$queryRaw<{ userId: string }[]>`
        SELECT DISTINCT "userId" FROM runs
        WHERE status IN ('completed', 'failed') AND "updatedAt" >= ${since}
        LIMIT ${SPENDERS_MAX}`;
      const capped: string[] = [];
      for (const { userId } of spenders) {
        if ((await accountSpend(deps.prisma, userId, deps.now))?.reached) capped.push(userId);
      }
      if (capped.length === 0) return null;
      const users = await deps.prisma.user.findMany({
        where: { id: { in: capped } },
        select: { email: true },
      });
      return `Paid work is refused for: ${users
        .map((user) => user.email)
        .sort()
        .join(", ")}.`;
    },
  },
  {
    key: "people_search_refused",
    title: "the people search refused to start searches",
    holdMs: 0,
    sendResolved: true,
    sendOnChange: true,
    everyMs: 15 * MINUTE,
    async check(deps) {
      // The search service refused with 402 (its limit on our account); recruiters cannot lift it,
      // so open requests wait on the operator.
      const since = new Date(deps.now.getTime() - SPENDERS_WINDOW_MS);
      const rows = await deps.prisma.recruitingSearchRequest.findMany({
        where: { providerRefusal: { not: null }, stoppedAt: null, createdAt: { gte: since } },
        select: { providerRefusal: true },
        take: 50,
      });
      if (rows.length === 0) return null;
      const reasons = [...new Set(rows.map((row) => row.providerRefusal))].sort();
      return `${rows.length} open people-search requests refused in the last day: ${reasons.join("; ")}.`;
    },
  },
  {
    key: "mailbox_orders",
    title: "mailbox orders need the operator",
    holdMs: 0,
    sendResolved: false,
    sendOnChange: true,
    everyMs: 15 * MINUTE,
    async check(deps) {
      // A failed order was paid for but not placed or not delivered; a pending or ordering one has
      // waited too long; a released one is no longer paid for and its domain is still billed by
      // the mail service until it is cancelled there. A simulated free address is a recruiter
      // waiting for an address that real orders being off did not place.
      const since = new Date(deps.now.getTime() - MAILBOX_ORDER_WINDOW_MS);
      const stuck = new Date(deps.now.getTime() - MAILBOX_ORDER_STUCK_MS);
      const rows = await deps.prisma.accountMailboxOrder.findMany({
        where: {
          OR: [
            { status: "failed" },
            { status: "released", domain: { not: null }, updatedAt: { gte: since } },
            { status: { in: ["pending", "ordering"] }, updatedAt: { lt: stuck } },
            { status: "simulated", pack: 0, updatedAt: { gte: since } },
          ],
        },
        select: { status: true, domain: true, email: true },
        orderBy: { updatedAt: "asc" },
        take: 50,
      });
      if (rows.length === 0) return null;
      return `Mailbox orders: ${rows
        .map((row) => `${row.status} ${row.email ?? row.domain ?? "(no domain)"}`)
        .join(", ")}.`;
    },
  },
  {
    key: "mailbox_pool_low",
    title: "sending addresses are running out for new accounts",
    holdMs: 0,
    sendResolved: true,
    everyMs: 15 * MINUTE,
    async check(deps) {
      // Each new account takes the free plan's number of pool addresses when it asks for one;
      // an empty pool leaves a new recruiter unable to email anyone.
      const [free, plan] = await Promise.all([
        deps.prisma.sendingMailboxAssignment.count({
          where: { userId: null, pooledAt: { not: null } },
        }),
        deps.prisma.accountPlan.findUnique({ where: { id: "free" }, select: { mailboxLimit: true } }),
      ]);
      const perAccount = plan?.mailboxLimit ?? 0;
      if (perAccount <= 0 || free >= POOL_LOW_ACCOUNTS * perAccount) return null;
      return `${free} free sending addresses left in the pool, enough for ${Math.floor(free / perAccount)} more new accounts (each takes ${perAccount}). Add more with deployment.addPoolMailboxes (docs/deploy/README.md).`;
    },
  },
];

export type AlertState = {
  summary: string;
  pendingSince: Date;
  firingSince: Date | null;
  lastSentAt: Date | null;
};

export type AlertStep = {
  /** The state to keep, or null to remove it. */
  next: AlertState | null;
  send: "firing" | "repeat" | "resolved" | null;
};

/** One rule's transition for this pass; pure so the state machine is tested on its own. */
export function stepAlert(
  rule: Pick<Rule, "holdMs" | "sendResolved" | "sendOnChange">,
  state: AlertState | null,
  summary: string | null,
  now: Date,
): AlertStep {
  if (summary === null) {
    const resolved = Boolean(state?.firingSince) && rule.sendResolved;
    return { next: null, send: resolved ? "resolved" : null };
  }
  const pendingSince = state?.pendingSince ?? now;
  if (state?.firingSince) {
    const due =
      !state.lastSentAt ||
      now.getTime() - state.lastSentAt.getTime() >= REPEAT_MS ||
      (rule.sendOnChange === true && summary !== state.summary);
    return {
      next: { ...state, summary, lastSentAt: due ? now : state.lastSentAt },
      send: due ? "repeat" : null,
    };
  }
  if (now.getTime() - pendingSince.getTime() >= rule.holdMs)
    return {
      next: { summary, pendingSince, firingSince: now, lastSentAt: now },
      send: "firing",
    };
  return { next: { summary, pendingSince, firingSince: null, lastSentAt: null }, send: null };
}

function siteLabel(apiUrl: string | undefined) {
  try {
    return apiUrl ? new URL(apiUrl).host : "rakazo";
  } catch {
    return "rakazo";
  }
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("check timed out")), CHECK_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** When each costly rule last ran in this process (only the elected leader runs them). */
const lastRunAt = new Map<string, number>();

function due(rule: Rule, now: Date) {
  if (!rule.everyMs) return true;
  const last = lastRunAt.get(rule.key);
  if (last !== undefined && now.getTime() - last < rule.everyMs) return false;
  lastRunAt.set(rule.key, now.getTime());
  return true;
}

/** Checks every due rule once, keeps their state, and emails the operator on each transition. */
export async function checkOperatorAlerts(deps: Deps): Promise<void> {
  const rules = OPERATOR_ALERT_RULES.filter((rule) => due(rule, deps.now));
  const [settings, states, summaries] = await Promise.all([
    deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { operatorAlertEmail: true },
    }),
    deps.prisma.operatorAlert.findMany(),
    Promise.allSettled(rules.map((rule) => withTimeout(rule.check(deps)))),
  ]);
  const byKey = new Map(states.map((state) => [state.key, state]));
  const site = siteLabel(deps.apiUrl);
  for (const [index, rule] of rules.entries()) {
    const result = summaries[index];
    if (!result || result.status === "rejected") {
      // A check that cannot run keeps the alert where it was rather than resolving it.
      getLogger().error("operator alert check", { key: rule.key, error: String(result?.reason) });
      continue;
    }
    const summary = result.value;
    const state = byKey.get(rule.key) ?? null;
    const step = stepAlert(rule, state, summary, deps.now);
    if (step.send) {
      // The log names the rule only: a summary can hold customer addresses.
      getLogger().warn("operator alert", { key: rule.key, send: step.send });
      if (settings?.operatorAlertEmail && deps.email) {
        const text =
          step.send === "resolved"
            ? `Resolved: ${rule.title}. It was firing since ${state?.firingSince?.toISOString()}.`
            : `${summary}\n\nFiring since ${step.next?.firingSince?.toISOString()}; this repeats every ${REPEAT_MS / 3_600_000} h while it holds.`;
        try {
          await deps.email.send({
            to: settings.operatorAlertEmail,
            subject: `[${site}] ${step.send === "resolved" ? "Resolved" : "Alert"}: ${rule.title}`,
            text,
          });
        } catch (error) {
          // Leave the state as it was so the next pass sends it again.
          getLogger().error("operator alert email", { key: rule.key, error: String(error) });
          continue;
        }
      }
    }
    if (step.next)
      await deps.prisma.operatorAlert.upsert({
        where: { key: rule.key },
        create: { key: rule.key, ...step.next },
        update: step.next,
      });
    else if (state) await deps.prisma.operatorAlert.delete({ where: { key: rule.key } });
  }
}
