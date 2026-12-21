import type {
  AgentHomeStore,
  AgentRuntime,
  ArtifactStore,
  BackgroundJobHandlers,
  ConnectorProvider,
  JobPublisher,
  MessagingSurface,
  NotificationProvider,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import { mailboxOrderJob, messagingDeliverJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { buildRecruitingContactPeople } from "@rakazo/domain/candidates"
import { pendingSessionInputs } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import { sendRunNotification } from "@rakazo/agent/runtime/run-projection";
import { cutoverToSessions } from "@rakazo/agent/runtime/session-cutover";
import { readNewCompanies } from "./recruiting/candidates/company-reads.js";
import type { DriveSession } from "@rakazo/agent/runtime/session-driver";
import { returnChildJob } from "./child-jobs.js";
import type { CloudAgentConnection } from "./cloud-agent-factory.js";
import { pollCloudAgent } from "./cloud-agent-poll.js";
import { expireComputerControl } from "./computer-control.js";
import { scheduleComputerSleep, sleepComputerIfIdle } from "./computer-idle.js";
import { performComputerUpdate } from "./computer-update.js";
import { warmBotDiscovery } from "./discovery-prewarm.js";
import type { createRunExecutor } from "./executor.js";
import { instantlyRest } from "./instantly-native-writes.js";
import { fulfilMailboxOrders } from "./mailbox-orders.js";
import {
  deliverMessagingOutbound,
  mirrorMessagingOutbound,
} from "./messaging/messaging-delivery.js";
import { closePollAndWake } from "./poll-close.js";
import { projectRecruitingCandidateProfiles } from "./recruiting/candidates/profiles.js";
import type { TextJudge } from "./recruiting/judge/judge.js";
import type { LanguageService } from "./recruiting/judge/language-evidence.js";
import { gradeSuppliedPeople } from "./recruiting/candidates/supplied-people.js";
import { rejudgeSavedPeople } from "./recruiting/candidates/rejudge-saved.js";
import { flagUserMessage } from "./user-message-flag.js";
import { flagMissingCompanyInfo } from "./recruiting/roles/missing-company-info.js";
import { runQuickPeopleSearch } from "./recruiting/search/quick-search.js";
import { readPeopleSearchEvents } from "@rakazo/providers/exa";
import { waitForRecruitingAgentRun } from "./recruiting-agent-run-wait.js";
import { startRecruitingCheckin } from "./recruiting-checkin.js";
import { projectRecruitingInboxJob } from "./recruiting-reads.js";
import { storeSentRecruitingEmail } from "./recruiting-sent-mail.js";
import {
  pauseRoutineAfterRepeatedFailures,
  skipRoutineWithoutNewActivity,
} from "./routine-precondition.js";
import { syncOutreachPeople } from "./outreach-people-sync.js";
import { waitForEmailLookup } from "./email-lookup-wait.js";
import { waitForSendingMailbox } from "./sending-mailbox-wait.js";
import { refreshRoleInterviews } from "./recruiting/scheduling/interview-refresh.js";
import { stageDeliveryRestricted } from "./stage-delivery.js";
import { expireTaughtSkillTeaching } from "./teaching-session.js";

/**
 * Run triggers with no conversation behind them. A handoff (bot_message) or research result is
 * part of a conversation someone is following, so it is not limited here.
 */

/**
 * After a session run's terminal row is written: a routine whose last five runs all failed stops
 * firing, a child job the run ended returns to the agent that gave it, and the run's bot messages
 * are mirrored to the messaging outbox.
 */
export async function afterSessionRun(
  deps: {
    prisma: PrismaClient;
    events: ThreadEvents;
    jobs: JobPublisher;
    messaging?: MessagingSurface;
  },
  runId: string,
): Promise<void> {
  await pauseRoutineAfterRepeatedFailures(deps, runId).catch((error) => {
    getLogger().error("routine failure pause error", error);
  });
  // A child job whose conversation this run ended returns its result, or shows its card.
  await returnChildJob(deps, runId).catch((error) => {
    getLogger().error("child job return error", error);
  });
  if (!deps.messaging) return;
  const messaging = {
    prisma: deps.prisma,
    messaging: deps.messaging,
    events: deps.events,
    jobs: deps.jobs,
  };
  await mirrorMessagingOutbound(messaging, runId);
  await deps.jobs.enqueue(messagingDeliverJob()).catch(async (error) => {
    getLogger().error("messaging.deliver enqueue error", error);
    await deliverMessagingOutbound(
      messaging,
      { runId: undefined },
      {
        operationId: "messaging.deliver:drain",
        traceId: "messaging.deliver:drain",
        spaceId: "",
        userId: "",
        signal: new AbortController().signal,
      },
    );
  });
}

export function createBackgroundJobHandlers(deps: {
  executor: ReturnType<typeof createRunExecutor>;
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  events: ThreadEvents;
  workerId: string;
  runtime: AgentRuntime;
  secretStore: SecretStore;
  shutdownSignal: AbortSignal;
  deploymentModelKey?: string;
  deploymentModelConfigured?: boolean;
  messaging?: MessagingSurface;
  notifications?: NotificationProvider;
  cloudAgent?: CloudAgentConnection | null;
  /** The native MCP connector; without it research tasks are not polled in the background. */
  connector?: ConnectorProvider;
  /** Saved files; a reply's attachments read in the background are kept here. */
  artifacts?: ArtifactStore;
  judge?: LanguageService & { resolve(): Promise<TextJudge | undefined> };
  /** The deployment's own mail; the team hears of a flagged message through it. */
  email?: TransactionalEmailProvider;
  /** Owns one session until it is idle (plan Task 4 `runSessionHost`, deps bound). */
  driveSession: DriveSession;
  /** Aborted when the worker drains: each owned session quiesces and releases its lease. */
  sessionHostSignal: AbortSignal;
}): BackgroundJobHandlers {
  return {
    "messaging.deliver": async ({ runId }, signal) => {
      if (!deps.messaging) return;
      await deliverMessagingOutbound(
        { prisma: deps.prisma, messaging: deps.messaging, events: deps.events, jobs: deps.jobs },
        { runId },
        {
          operationId: `messaging.deliver:${runId ?? "drain"}`,
          traceId: `messaging.deliver:${runId ?? "drain"}`,
          spaceId: "",
          userId: "",
          signal,
        },
      );
    },
    "routine.wakeup": async (payload) => {
      // A routine with a `precondition:` line wakes the model only when something changed.
      if (await skipRoutineWithoutNewActivity(deps, payload)) return;
      await deps.executor.wakeRoutine(payload.routineId, payload.scheduledFor);
    },
    "computer.update": async ({ updateId }) => {
      await performComputerUpdate(deps, updateId);
    },
    "computer.sleep": async (payload) => {
      await sleepComputerIfIdle(deps, payload.computerId);
    },
    "computer.control-expire": async (payload) => {
      if (await expireComputerControl(deps, payload.computerId, payload.leaseId)) {
        scheduleComputerSleep(deps.jobs, payload.computerId);
      }
    },
    "skill.teaching-expire": async (payload) => {
      await expireTaughtSkillTeaching(deps, payload.skillId);
    },
    "cloud_agent.poll": async (payload) => {
      await pollCloudAgent(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          cloudAgent: deps.cloudAgent,
        },
        payload,
      );
    },
    "recruiting_inbox.project": async (payload) => {
      await projectRecruitingInboxJob({ prisma: deps.prisma, events: deps.events }, payload);
    },
    "recruiting_inbox.sent": async (payload) => {
      await storeSentRecruitingEmail(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          connector: deps.connector,
          artifacts: deps.artifacts,
          events: deps.events,
        },
        payload,
      );
    },
    "recruiting_interviews.refresh": async (payload) => {
      await refreshRoleInterviews(
        { prisma: deps.prisma, jobs: deps.jobs, connector: deps.connector },
        payload,
      );
    },
    "recruiting_contacts.build": async (payload) => {
      // Background reads take the account's scope only, like the check-in and mail jobs.
      await buildRecruitingContactPeople(deps.prisma, { ...payload, email: "", isDeploymentOwner: false });
    },
    "recruiting_profile.project": async (payload) => {
      await projectRecruitingCandidateProfiles(
        { prisma: deps.prisma, events: deps.events, artifacts: deps.artifacts, judge: deps.judge },
        payload,
      );
    },
    "recruiting_companies.read": async () => {
      await readNewCompanies({ prisma: deps.prisma, jobs: deps.jobs });
    },
    "recruiting_quick_search.run": async (payload) => {
      if (!deps.artifacts) return;
      await runQuickPeopleSearch(
        {
          prisma: deps.prisma,
          artifacts: deps.artifacts,
          jobs: deps.jobs,
          events: deps.events,
          judge: deps.judge,
        },
        payload,
      );
    },
    "recruiting_recheck.rejudge": async (payload, signal) => {
      if (!deps.artifacts) return;
      await rejudgeSavedPeople(
        {
          signal,
          prisma: deps.prisma,
          artifacts: deps.artifacts,
          jobs: deps.jobs,
          events: deps.events,
          judge: deps.judge,
        },
        payload,
      );
    },
    "recruiting_supplied_people.grade": async (payload) => {
      if (!deps.artifacts) return;
      await gradeSuppliedPeople(
        {
          prisma: deps.prisma,
          artifacts: deps.artifacts,
          jobs: deps.jobs,
          events: deps.events,
          judge: deps.judge,
        },
        payload,
      );
    },
    "recruiting_agent_run.wait": async (payload) => {
      await waitForRecruitingAgentRun(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          artifacts: deps.artifacts,
          readEvents: readPeopleSearchEvents,
          notify: (id, seq) => deps.events.notify(id, seq),
          pace: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        },
        payload,
      );
    },
    "email_lookup.wait": async (payload) => {
      await waitForEmailLookup(
        { prisma: deps.prisma, jobs: deps.jobs, events: deps.events, connector: deps.connector },
        payload,
      );
    },
    "sending_mailbox.wait": async (payload) => {
      await waitForSendingMailbox(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          ...(deps.connector ? { connector: deps.connector } : {}),
        },
        payload,
      );
    },
    "recruiting_outreach.sync": async (payload) => {
      await syncOutreachPeople(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          ...(deps.connector ? { connector: deps.connector } : {}),
        },
        payload,
      );
    },
    "mailbox.order": async (payload) => {
      const key = process.env.INSTANTLY_API_KEY?.trim();
      if (!key) throw new Error("The outreach mail service is not configured.");
      const settings = await deps.prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: { mailboxOrdersLive: true, ownSendingDomains: true },
      });
      const retryAt = await fulfilMailboxOrders(
        {
          prisma: deps.prisma,
          // Each call gets its own time limit: a late order must not be cut off by earlier calls.
          rest: (method, path, body) =>
            instantlyRest(fetch, key, AbortSignal.timeout(60_000))(method, path, body),
          simulate: stageDeliveryRestricted() || !settings?.mailboxOrdersLive,
          ownDomains: settings?.ownSendingDomains ?? [],
        },
        payload.userId,
      );
      if (retryAt) await deps.jobs.enqueue(mailboxOrderJob(payload.userId, retryAt));
    },
    "session.drive": async (payload) => {
      // The session lease is the one guard that a session runs in one place (Workloop's per-session
      // lease, PRD §1.11). Another worker's lease: that owner hears the notify. An input that came
      // in while this worker was releasing an idle session is driven here, so none waits for the
      // reconciler. A deploy drain aborts the signal.
      const signal = deps.sessionHostSignal;
      if (payload.approvalEffectId) {
        await deps.driveSession(payload.sessionId, signal, payload.approvalEffectId);
        return;
      }
      for (;;) {
        const outcome = await deps.driveSession(payload.sessionId, signal);
        // Which drive took a session and how it ended: a session left mid-turn by a restart was
        // never driven again for 23 minutes (stage round AG 12-10) and no log said why.
        getLogger().info("session.drive.outcome", { sessionId: payload.sessionId, outcome });
        if (
          outcome !== "released" ||
          signal.aborted ||
          !(await pendingSessionInputs(deps.prisma, payload.sessionId)).length
        )
          break;
      }
    },
    "session.cutover": async () => {
      await cutoverToSessions({ prisma: deps.prisma, events: deps.events });
    },
    "notification.retry": async (payload) => {
      if (!deps.notifications) return;
      const run = await deps.prisma.run.findUnique({
        where: { id: payload.runId },
        select: { id: true, spaceId: true, userId: true, botId: true, threadId: true },
      });
      // The message must belong to the run's own conversation; anything else is dropped.
      if (!run || run.threadId !== payload.message.threadId) return;
      // Throwing hands the retry back to the queue's backoff.
      await sendRunNotification(deps.notifications, run, payload.message);
    },
    "discovery.warm": async (payload) => {
      if (deps.connector) await warmBotDiscovery(deps.prisma, deps.connector, payload.botId);
    },
    "poll.close": async (payload) => {
      await closePollAndWake({ prisma: deps.prisma, events: deps.events }, payload);
    },
    // Retired: checks already queued before the upgrade finish without pushing the agent.
    "thread.reply_check": async () => {},
    "user_message.flag": async (payload) => {
      await flagUserMessage(
        { prisma: deps.prisma, judge: deps.judge, email: deps.email },
        payload.messageId,
      );
    },
    "admin_flag.missing_company_info": async (payload) => {
      await flagMissingCompanyInfo({ prisma: deps.prisma, email: deps.email }, payload);
    },
    "recruiting_checkin.start": async (payload) => {
      await startRecruitingCheckin(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          connector: deps.connector,
          artifacts: deps.artifacts,
        },
        payload,
      );
    },
  };
}
