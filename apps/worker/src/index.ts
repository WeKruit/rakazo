import type { JobPublisher, JobWorkerHost } from "@rakazo/adapter-kit";
import { recruitingCompaniesReadJob } from "@rakazo/adapter-kit";
import type { RemoteConnectorDependencies } from "@rakazo/adapters";
import {
  ComposioConnector,
  createExaPageReader,
  fileLinkKey,
  IntegrationProviderSettings,
  JudgeSettings,
} from "@rakazo/adapters";
import { bindSessionRunner, SESSION_HOST_TIMING } from "@rakazo/agent";
import { hostedStagingConfig } from "@rakazo/core";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { createWorkerDrain } from "./drain.js";
import { startWorkerHealth } from "./health.js";
import { startStagingWorker } from "./release-staging.js";
import { createWorkerSecretStore } from "./secret-store.js";

if (process.env.RAKAZO_RELEASE_PROFILE !== "staging") loadRootEnv();

import {
  afterSessionRun,
  artifactStorageOptionsFromEnv,
  assertHomeStorageConfiguration,
  ChatSdkMessagingSurface,
  CodexCatalogCache,
  createAgentHomeStore,
  createArtifactStore,
  createBackgroundJobHandlers,
  createCloudAgentConnection,
  createConnectorStack,
  createDeploymentEmbedder,
  createJobReconciler,
  createMessagingContextLoader,
  createPostgresReconciliationLeadership,
  createRunExecutor,
  createRunSandbox,
  createRunSecretWriter,
  createTicketChangeNotifier,
  createWebProvider,
  databaseCapacityBackoffMs,
  ExpoPushProvider,
  firstPartyMcpUrl,
  GraphileJobPublisher,
  GraphileJobWorkerHost,
  InMemoryJobQueue,
  InstalledConnectorProvider,
  isComposioEnabled,
  isMessagingSurfaceEnabled,
  isPipedreamEnabled,
  McpConnector,
  McpOAuthBroker,
  messagingEnvFromProcess,
  messagingPlatformsFromEnv,
  PiCompletionRuntime,
  PipedreamConnector,
  PostgresRealtimeFanout,
  pipedreamConfigFromEnv,
  prewarmToolDiscovery,
  reconcileCloudAgents,
  reconcileComputerUpdates,
  resolveDeploymentModel,
  resolveSandboxProvider,
  ScriptedAgentRuntime,
  SmtpEmailProvider,
  sandboxProviderOptionsFromEnv,
  startJobQueueReporter,
  withSecretPersistence,
} from "@rakazo/adapters";
import {
  createAuth,
  createFirstPartyAccessToken,
  firstPartySessionConfigFromEnv,
  oidcConfigFromEnv,
} from "@rakazo/auth";
import { resolveAuthSecret, resolveEncryptionKey, resolveSupervisorToken } from "@rakazo/core";
import { closePoolSessions, createActorDb, createBoardEvents, createDb, createPool, isDatabaseUnreachable, parsePositiveInteger, pooledActorUrl, pushSessionExpiresAt } from "@rakazo/db"
import { backfillRecruitingCrews } from "@rakazo/domain/roles"
import { createThreadEvents, embedRecentMessages } from "@rakazo/domain/conversations";
import { SERVICE_NAMES } from "@rakazo/logging";
import { createRootLogger } from "@rakazo/logging/axiom";
import { MarkdownMemoryStore } from "@rakazo/memory";

// Recent messages get meaning vectors for history search; about US$0.10 a day at most.
const EMBED_INTERVAL_MS = 60_000;
const EMBED_LATE_TEXT_MS = 24 * 60 * 60_000;
const EMBED_MAX_TOKENS_PER_DAY = 5_000_000;

/**
 * One stop timeline inside the 25 s ServiceRuntime gives before SIGKILL (infra/modal): owned
 * sessions quiesce for up to 20 s; then graphile aborts each running job's signal, and a second
 * later fails the jobs still running back to the queue (forcefulShutdown). Only after that are
 * the listener and the pools closed, so those last writes still have their connections.
 */
const JOB_SHUTDOWN = {
  abortAfterMs: SESSION_HOST_TIMING.quiesceMs,
  forceAfterMs: SESSION_HOST_TIMING.quiesceMs + 1_000,
};

const staging = hostedStagingConfig(process.env);
const logger = createRootLogger(
  SERVICE_NAMES.worker,
  staging ? { NODE_ENV: "production" } : process.env,
);
// performance.now() is ms since process start, so this includes node + import time.
logger.info("boot.phase", {
  phase: "imports.done",
  "boot.elapsed_ms": Math.round(performance.now()),
});

export async function startWorker(remoteConnectors?: RemoteConnectorDependencies) {
  if (staging) {
    const stop = await startStagingWorker(staging);
    process.once("SIGTERM", () => void stop());
    process.once("SIGINT", () => void stop());
    logger.info("restricted staging worker ready");
    return;
  }
  const artifactStorage = artifactStorageOptionsFromEnv(process.env);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const shutdown = new AbortController();
  // Aborted by the drain: each owned agent session lets its live turn finish, then releases.
  const sessionHosts = new AbortController();
  // Prisma and job publishing hold a connection only per query or transaction, so DATABASE_URL
  // may be a transaction-mode pooler. graphile's runner (LISTEN, prepared statements) and the
  // reconciler's lock keep a session for the process lifetime, so they use the session URL,
  // REALTIME_DATABASE_URL, when it is a separate connection.
  const created = createDb(databaseUrl, {
    poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 8),
    applicationName: "rakazo-worker",
  });
  const { pool } = created;
  let { prisma } = created;
  const sessionUrl = process.env.REALTIME_DATABASE_URL ?? databaseUrl;
  // LISTEN, the lock, and two for fetching and completing jobs.
  const sessionPool =
    sessionUrl === databaseUrl
      ? pool
      : createPool(sessionUrl, {
          poolMax: 4,
          applicationName: "rakazo-worker-session",
        });
  const realtime = new PostgresRealtimeFanout({
    connectionString: sessionUrl,
    publisher: pool,
  });
  const secrets = await createWorkerSecretStore(process.env, realtime);
  if (secrets.describe().capabilities.degraded)
    logger.warn("Secret storage degraded; encrypted credentials remain available");
  prisma = withSecretPersistence(prisma, secrets);
  // Sessions run on the restricted, row-level-secured role as their own account (plan steps 11b
  // and 11c); the job queue, background work and start-up provisioning keep the worker's client.
  const actorDatabaseUrl = process.env.ACTOR_DATABASE_URL?.trim() || undefined;
  if (
    actorDatabaseUrl &&
    process.env.NODE_ENV === "production" &&
    !pooledActorUrl(actorDatabaseUrl)
  )
    throw new Error(
      "ACTOR_DATABASE_URL must use the transaction pooler on port 6543, or a session with named_statements=1, in production",
    );
  const actorDb = actorDatabaseUrl
    ? createActorDb(actorDatabaseUrl, {
        poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 8),
        applicationName: "rakazo-worker-actor",
      })
    : undefined;
  if (actorDb) await actorDb.prisma.$connect();
  const actorPrisma = actorDb ? withSecretPersistence(actorDb.prisma, secrets) : undefined;
  const events = createThreadEvents(prisma, realtime, {
    runSecretWriter: createRunSecretWriter(secrets),
    // The publisher is made below; sessions are only woken once jobs run.
    jobs: { enqueue: (job) => jobs.enqueue(job) },
  });
  const ticketBoardEnabled = process.env.TICKET_BOARD_ENABLED === "true";
  const boardEvents = createBoardEvents(realtime);
  const dataDir = process.env.DATA_DIR ?? "./data";
  const runtime =
    process.env.AGENT_RUNTIME === "scripted"
      ? new ScriptedAgentRuntime()
      : new PiCompletionRuntime();
  // Same resolver the API uses, so both processes agree on provider, model and key.
  const { key: deploymentModelKey, configured: deploymentModelConfigured } =
    resolveDeploymentModel();
  const embedder = createDeploymentEmbedder();
  const sandboxProvider = resolveSandboxProvider(process.env);
  const sandbox = createRunSandbox(sandboxProvider, {
    ...sandboxProviderOptionsFromEnv(process.env),
    supervisorUrl: process.env.SANDBOX_SUPERVISOR_URL ?? "http://127.0.0.1:7091",
    supervisorToken: sandboxProvider === "docker" ? resolveSupervisorToken(process.env) : undefined,
    dataDir,
    prisma,
  });
  const allowPrivateEndpoint = process.env.MCP_ALLOW_PRIVATE_ENDPOINT === "true";
  const trustedMcpEndpoint = firstPartyMcpUrl(process.env.FIRST_PARTY_MCP_URL);
  const firstPartyOidc = trustedMcpEndpoint ? oidcConfigFromEnv(process.env) : undefined;
  if (trustedMcpEndpoint && !firstPartyOidc)
    throw new Error("FIRST_PARTY_MCP_URL requires OIDC configuration");
  const firstPartyAuth =
    trustedMcpEndpoint && firstPartyOidc
      ? createAuth(prisma, {
          oidc: firstPartyOidc,
          passwordAuth: process.env.AUTH_PASSWORD_ENABLED !== "false",
          secret: resolveAuthSecret(process.env),
          baseURL: process.env.BETTER_AUTH_URL ?? process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173",
          webOrigin: process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173",
          signupsEnabled: process.env.SIGNUPS_ENABLED,
          signupAllowlist: process.env.SIGNUP_ALLOWLIST,
        })
      : undefined;
  const mcpOAuth = new McpOAuthBroker(prisma, secrets, remoteConnectors, allowPrivateEndpoint);
  const artifacts = createArtifactStore(dataDir, artifactStorage);
  const judge = new JudgeSettings(prisma, secrets);
  const mcp = new McpConnector(
    prisma,
    secrets,
    {
      artifacts,
      judge,
      webOrigin: process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173",
      apiUrl: process.env.API_URL,
      // The queue is made below; a refused send's mailbox wait is queued only once jobs run.
      jobs: { enqueue: (job) => jobs.enqueue(job) },
      stdioEnabled: process.env.MCP_STDIO_ENABLED === "true",
      allowedCommands: (process.env.MCP_STDIO_ALLOWED_COMMANDS ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
      events,
      network: remoteConnectors,
      allowPrivateEndpoint,
      firstParty:
        trustedMcpEndpoint && firstPartyOidc && firstPartyAuth
          ? {
              endpoint: trustedMcpEndpoint,
              accessToken: createFirstPartyAccessToken({
                prisma,
                auth: firstPartyAuth,
                oidc: firstPartyOidc,
                session: firstPartySessionConfigFromEnv(process.env, firstPartyOidc),
              }),
            }
          : undefined,
    },
    mcpOAuth,
  );
  const pipedreamConfig = pipedreamConfigFromEnv({
    pipedreamClientId: process.env.PIPEDREAM_CLIENT_ID,
    pipedreamClientSecret: process.env.PIPEDREAM_CLIENT_SECRET,
    pipedreamProjectId: process.env.PIPEDREAM_PROJECT_ID,
    pipedreamEnvironment: process.env.PIPEDREAM_ENVIRONMENT,
    encryptionKey: resolveEncryptionKey(process.env),
  });
  const pipedream = isPipedreamEnabled(pipedreamConfig)
    ? new PipedreamConnector(pipedreamConfig)
    : undefined;
  // pollInboundMessages stays false (the default) here: this process
  // only ever sends outbound (messaging.deliver jobs). It must never poll
  // Telegram — that would steal the single getUpdates slot away from the
  // API process, which is the one with the inbound sink actually wired up.
  const messagingPlatforms = messagingPlatformsFromEnv(messagingEnvFromProcess(process.env));
  const messaging = isMessagingSurfaceEnabled(messagingPlatforms, {
    deploymentModelConfigured,
    openSignup: process.env.MESSAGING_OPEN_SIGNUP === "true",
  })
    ? new ChatSdkMessagingSurface(messagingPlatforms)
    : undefined;
  const integrationSettings = new IntegrationProviderSettings(
    prisma,
    secrets,
    resolveEncryptionKey(process.env),
    {
      composio: isComposioEnabled(process.env.COMPOSIO_API_KEY)
        ? new ComposioConnector(process.env.COMPOSIO_API_KEY)
        : undefined,
      pipedream,
    },
  );
  const stack = createConnectorStack(false, undefined, [
    new InstalledConnectorProvider(prisma, secrets, {}, allowPrivateEndpoint),
    ...integrationSettings.providers(),
    mcp,
  ]);
  const connector = stack.destination;
  await connector.start();
  integrationSettings.warmDirectories();
  void prewarmToolDiscovery(prisma, stack.connector, shutdown.signal).catch((error) =>
    logger.warn("discovery.prewarm failed", { error: String(error) }),
  );
  await assertHomeStorageConfiguration(prisma, artifactStorage);
  const home = createAgentHomeStore(dataDir, artifactStorage, prisma);
  const workerConcurrency = parsePositiveInteger(process.env.GRAPHILE_WORKER_CONCURRENCY, 4);
  const inMemoryJobs = process.env.WAKEUP_DRIVER === "memory" ? new InMemoryJobQueue() : undefined;
  const jobs: JobPublisher = inMemoryJobs ?? new GraphileJobPublisher(pool);
  if (!inMemoryJobs) startJobQueueReporter(pool, workerConcurrency, shutdown.signal);
  const ticketChanges = createTicketChangeNotifier({
    boardEvents,
    jobs,
    prisma,
    ticketBoardEnabled,
  });
  // One worker runs jobs at a time, also while a rolling deploy overlaps two containers: the job
  // host waits for this session lock and the reconciler runs under the same one. The reconciler
  // keeps it alive on its tick; the job host releases it after its jobs have stopped.
  const leadership = createPostgresReconciliationLeadership(sessionPool);
  const jobHost: JobWorkerHost =
    inMemoryJobs ??
    new GraphileJobWorkerHost(sessionPool, {
      concurrency: workerConcurrency,
      noHandleSignals: true,
      leader: leadership,
      shutdown: JOB_SHUTDOWN,
    });
  // One provider instance so emulator launches and polls share the same Map.
  const cloudAgent = createCloudAgentConnection();
  // Shared with the reconciler so a stuck wait uses the same push path as a finish notice.
  const notifications = new ExpoPushProvider(prisma, (sessionId) =>
    pushSessionExpiresAt(prisma, sessionId),
  );
  // Account email from the same settings the API uses, for "email me when this finishes".
  const email = process.env.SMTP_URL
    ? new SmtpEmailProvider({ url: process.env.SMTP_URL, from: process.env.EMAIL_FROM ?? "" })
    : undefined;
  const executor = createRunExecutor({
    prisma,
    runtime,
    // Live per-account Codex catalog; never refreshes or writes credentials.
    codexCatalog: new CodexCatalogCache(),
    replySuggestions: true,
    sandbox,
    memory: new MarkdownMemoryStore(prisma),
    home,
    artifacts,
    connector: stack.connector,
    connectors: stack.connector,
    listConnectedPluginSlugs: async (userId) => {
      const provider = await integrationSettings.resolve("composio");
      if (!provider) return [];
      return provider.listConnectedExternalIds({
        userId,
        spaceId: "",
        operationId: "connections.sync",
        traceId: "connections.sync",
        signal: AbortSignal.timeout(15_000),
      });
    },
    secrets: [
      deploymentModelKey ?? "",
      process.env.COMPOSIO_API_KEY ?? "",
      process.env.CURSOR_API_KEY ?? "",
      process.env.TYPESAFE_API_KEY ?? "",
    ].filter(Boolean),
    secretStore: secrets,
    mcpAllowPrivateEndpoint: process.env.MCP_ALLOW_PRIVATE_ENDPOINT === "true",
    deploymentModelKey,
    deploymentModelConfigured,
    dataDir,
    notifications,
    email,
    webOrigin: process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173",
    fileLinks: {
      key: fileLinkKey(resolveEncryptionKey(process.env)),
      origin: process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173",
    },
    jobs,
    events,
    onTicketChange: ticketChanges,
    ticketBoardEnabled,
    messaging: messaging ? createMessagingContextLoader(prisma) : undefined,
    web: createWebProvider(),
    embedder,
    judge,
    profileReader: createExaPageReader(),
    cloudAgent,
  });

  const jobHandlers = createBackgroundJobHandlers({
    executor,
    prisma,
    sandbox,
    home,
    jobs,
    events,
    workerId: process.pid.toString(),
    runtime,
    secretStore: secrets,
    judge,
    email,
    deploymentModelKey,
    deploymentModelConfigured,
    messaging,
    notifications,
    cloudAgent,
    connector: stack.connector,
    artifacts,
    shutdownSignal: shutdown.signal,
    driveSession: bindSessionRunner({
      executor,
      realtime,
      workerId: process.pid.toString(),
      projection: { events, jobs, notifications },
      afterRun: (runId) => afterSessionRun({ prisma, events, jobs, messaging }, runId),
      ...(actorPrisma
        ? {
            actor: {
              prisma: actorPrisma,
              events: createThreadEvents(actorPrisma, realtime, {
                runSecretWriter: createRunSecretWriter(secrets),
                jobs: { enqueue: (job) => jobs.enqueue(job) },
              }),
              memory: new MarkdownMemoryStore(actorPrisma),
            },
          }
        : {}),
    }),
    sessionHostSignal: sessionHosts.signal,
  });
  // graphile-worker run() connects through the shared pool. createPool already
  // retries connect() on 53300 a finite number of times. Keep retrying start
  // until Postgres has capacity: exhausting then returning from main().catch
  // left a live process that held connections but never ran jobs or registered
  // signal handlers, even after capacity returned. Do not exit(1) here; that
  // crash-loops into the same saturated Postgres. GraphileJobWorkerHost also
  // observes runner.promise after start and restarts with the same backoff if
  // the runner dies later on 53300 (unhandledRejection still swallows that
  // code so we do not Docker crash-loop on transient completeJob failures).
  for (let attempt = 0; ; attempt += 1) {
    try {
      await jobHost.start(jobHandlers);
      break;
    } catch (error) {
      if (!isDatabaseUnreachable(error)) throw error;
      logger.error("worker job host start waiting on database capacity", error);
      await new Promise((resolve) => setTimeout(resolve, databaseCapacityBackoffMs(attempt)));
    }
  }
  const reconciler = createJobReconciler({
    prisma,
    jobs,
    events,
    notifications,
    email,
    webOrigin: process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173",
    // Reconciles only while leading; release stays with the job host, after its jobs stop.
    leadership: { tryAcquire: () => leadership.tryAcquire(), release: async () => {} },
    alerts: { jobs: inMemoryJobs ? undefined : pool, apiUrl: process.env.API_URL },
    reconcileCloudAgents: () => reconcileCloudAgents({ prisma, jobs, cloudAgent }),
    reconcileComputerUpdates: () => reconcileComputerUpdates({ prisma, jobs }),
  });
  reconciler.start();
  if (embedder) {
    let embedding = false;
    // After one full sweep a pass reads only messages since it, less a day for a bot reply
    // whose text lands after it was created: a message with no text is never embedded, so a full
    // sweep each minute re-read every recent message.
    let sweptAt: Date | undefined;
    setInterval(() => {
      if (embedding || shutdown.signal.aborted) return;
      embedding = true;
      const startedAt = new Date();
      void embedRecentMessages(prisma, embedder, {
        maxTokensPerDay: EMBED_MAX_TOKENS_PER_DAY,
        since: sweptAt && new Date(sweptAt.getTime() - EMBED_LATE_TEXT_MS),
        signal: shutdown.signal,
        onError: (error) => logger.warn("history.embed failed", { reason: String(error) }),
      })
        .then((result) => {
          if (result.swept) sweptAt = startedAt;
          if (result.embedded) logger.info("history.embed", result);
        })
        .catch((error) => logger.warn("history.embed failed", { reason: String(error) }))
        .finally(() => {
          embedding = false;
        });
    }, EMBED_INTERVAL_MS).unref();
  }

  const drain = createWorkerDrain({
    stopJobs: () => jobHost.stop(),
    stopReconciler: () => reconciler.stop(),
    quiesceSessions: () => sessionHosts.abort(),
  });
  const health = process.env.WORKER_HEALTH_PORT
    ? await startWorkerHealth(
        drain.state,
        parsePositiveInteger(process.env.WORKER_HEALTH_PORT, 8001),
        "0.0.0.0",
      )
    : undefined;

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    shutdown.abort();
    try {
      await health?.close();
      // Bounded by JOB_SHUTDOWN: graphile fails what is still running at its deadline.
      await drain.begin();
      await jobs.close();
      await secrets.close();
      await connector.stop();
      await mcp.close();
      firstPartyAuth?.disposeOidcDiscovery();
    } finally {
      await realtime.close().catch(() => undefined);
      // End every session, checked out or not, so none dies with the container still counted
      // against the pooler.
      await closePoolSessions(pool);
      if (sessionPool !== pool) {
        await closePoolSessions(sessionPool);
        await sessionPool.end().catch(() => undefined);
      }
      await prisma.$disconnect().catch(() => undefined);
      await pool.end().catch(() => undefined);
      if (actorDb) {
        await actorDb.prisma.$disconnect().catch(() => undefined);
        await actorDb.pool.end().catch(() => undefined);
      }
      await logger.flush({ timeoutMs: 2_000 });
    }
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  // graphile-worker fires completeJob() without awaiting it. When pool.connect()
  // then hits Postgres 53300, that rejection is unhandled. Exiting here is the
  // crash loop: Docker restarts the process before Postgres has reaped the old
  // backends, so the next boot cannot connect either. Stay up on that rejection
  // only — do not resume after uncaughtException (Node leaves the process in an
  // undefined state).
  process.on("uncaughtException", (error) => {
    logger.error("uncaughtException", error);
    void stop().finally(() => process.exit(1));
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandledRejection", reason);
    // A database that is full or briefly unreachable heals on its own; exiting would stop every
    // running turn with it.
    if (isDatabaseUnreachable(reason)) return;
    void stop().finally(() => process.exit(1));
  });

  logger.info("boot.phase", { phase: "ready", "boot.elapsed_ms": Math.round(performance.now()) });
  logger.info("worker ready", { degraded: secrets.describe().capabilities.degraded ?? false });
  // Every account with a recruiting crew gets the current defaults on each release, not only
  // when the person signs in.
  void backfillRecruitingCrews(
    prisma,
    { sandboxKind: sandboxProvider, firstPartyMcpUrl: trustedMcpEndpoint, jobs, signal: shutdown.signal },
    (error) => logger.error("recruiting crew backfill", error),
  )
    .then((accounts) => logger.info("recruiting crew backfill done", { accounts }))
    .catch((error) => logger.error("recruiting crew backfill", error));
  // Organizations a release added (a backfill, a pool sync) are read without waiting for the next
  // people save; the job reads only unread ones and keeps an already queued run.
  void jobs.enqueue(recruitingCompaniesReadJob()).catch((error) => logger.error("company reads", error));
}

if (import.meta.main)
  startWorker().catch(async (error) => {
    if (staging) logger.error("restricted staging worker startup failed");
    else logger.error("worker startup failed", error);
    await logger.flush({ timeoutMs: 2_000 });
    // jobHost.start retries 53300 without bound above, so a saturated Postgres at
    // that step does not reach here. Other startup failures still exit.
    process.exit(1);
  });
