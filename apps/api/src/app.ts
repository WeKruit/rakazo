import { randomUUID } from "node:crypto";
import { ORPCError, onError, ValidationError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type {
  AgentContextStrategy,
  AgentRuntime,
  BillingProvider,
  JobPublisher,
  ManagedConnectorProvider,
  MessagingSurface,
  RealtimeFanout,
  SandboxProvider,
  TransactionalEmailProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import type {
  ComposioProvider,
  ConnectorRegistry,
  DestinationEmulator,
  RemoteConnectorDependencies,
} from "@rakazo/adapters";
import {
  afterSessionRun,
  applyMessagingOutboundStatus,
  assertHomeStorageConfiguration,
  bindSessionRunner,
  ChatSdkMessagingSurface,
  CodexCatalogCache,
  ComposioConnector,
  createAgentHomeStore,
  createArtifactStore,
  createBackgroundJobHandlers,
  createCloudAgentConnection,
  createConnectorStack,
  createExaPageReader,
  createJobReconciler,
  createMessagingContextLoader,
  createMessagingTeamChatSender,
  createRunExecutor,
  createRunSandbox,
  createRunSecretWriter,
  createSecretStore,
  createTicketChangeNotifier,
  createWebProvider,
  DurablePiOAuthLogins,
  deletePushToken,
  destroyBot,
  EmailEmulator,
  ExpoPushProvider,
  endSessionPushToken,
  fileLinkKey,
  GraphileJobPublisher,
  InMemoryJobQueue,
  InMemoryRealtimeFanout,
  InstalledConnectorProvider,
  IntegrationProviderSettings,
  isComposioEnabled,
  isMessagingSurfaceEnabled,
  isPipedreamEnabled,
  JudgeSettings,
  McpConnector,
  McpOAuthBroker,
  messagingPlatformsFromEnv,
  PiCompletionRuntime,
  PipedreamConnector,
  PostgresRealtimeFanout,
  pipedreamConfigFromEnv,
  reconcileCloudAgents,
  reconcileComputerUpdates,
  ScriptedAgentRuntime,
  SmtpEmailProvider,
  StripeBillingProvider,
  sandboxProviderOptionsFromEnv,
  stripeBillingConfigsFromEnv,
  toTeamChatInbound,
  withSecretPersistence,
} from "@rakazo/adapters";
import {
  createAuth,
  createFirstPartyAccessToken,
  isBlockedAuthPath,
  loopbackTwinOrigins,
  resolveSignupPolicy,
  withoutBrowserToken,
} from "@rakazo/auth";
import type { Actor, AuthCapabilities } from "@rakazo/contracts";
import {
  CREATING_RPC_PER_MINUTE,
  isCreatingRpcPath,
  RateWindow,
  signupAllowlistBootUpdate,
  signupPolicyFromEnv,
} from "@rakazo/core";
import type { Pool, PrismaClient } from "@rakazo/db";
import {
  closePoolSessions,
  createActorDb,
  createBoardEvents,
  createDb,
  createPool,
  createSpaceForMember,
  createThreadEvents,
  deleteRecruitingRoles,
  ensureRecruitingWorkspace,
  IsolationError,
  parsePositiveInteger,
  provisionMessagingIdentity,
  pushSessionExpiresAt,
  RECRUITING_PRESET_SOURCE,
  recruitingPresetId,
  requireMembership,
  SESSION_RELEASE_MS,
} from "@rakazo/db";
import type { Logger } from "@rakazo/logging";
import {
  ANSWERING,
  createServiceLogger,
  enforceStatementBudget,
  enrichLogContext,
  getLogger,
  installLogger,
  installReadRules,
  SERVICE_NAMES,
  statementCount,
  statementTallyId,
} from "@rakazo/logging";
import { requestLogging } from "@rakazo/logging/hono";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { createPoolQuery } from "./admin-pool-query.js";
import { createBillingService } from "./billing.js";
import { mountBillingRoutes } from "./billing-webhook.js";
import type { AppEnv } from "./env.js";
import { loadEnv } from "./env.js";
import { mountFileLinks } from "./file-links.js";
import { healthRoutes } from "./health.js";
import { mountLocalSettings } from "./local-settings.js";
import { mountMailPush } from "./mail-push-webhook.js";
import { createMailboxBillingService } from "./mailbox-billing.js";
import {
  createMessagingInboundHandler,
  teamChatSenderCanWakeMessageRoutines,
  wakeMessageRoutines,
} from "./messaging-inbound.js";
import { mountMessagingWebhookRoutes } from "./messaging-webhook.js";
import { readRules } from "./read-budgets.js";
import { startRecruitingCrmAutoSync } from "./recruiting-crm-autosync.js";
import { mountApiRequestBodyLimits } from "./request-body-limit.js";
import { createOwnProfile, createProductIdentityStatus, createRouter } from "./router.js";
import { mountScreenTarget } from "./screen-proxy.js";
import { mountSignupWaitlist } from "./signup-waitlist.js";
import { isDeferredReservationLost, TeamChatBridge } from "./team-chat-bridge.js";
import {
  PendingTeamChatInbound,
  prefersTeamChatSurface,
  settleWithTimeout,
  TEAM_CHAT_STARTUP_SHUTDOWN_MS,
} from "./team-chat-startup.js";
import { mountVoiceHttpRoutes } from "./voice.js";
import { mountWebhookHttpRoutes } from "./webhook.js";

/**
 * Native clients always send the app scheme, including in Expo Go, so no
 * exp:// origin is trusted: it would accept any Expo host as a redirect target.
 * The loopback entries are the Expo web dev server.
 */
export const MOBILE_AUTH_ORIGINS = [
  "rakazo://",
  "http://localhost:8081",
  "http://127.0.0.1:8081",
  "http://localhost:19006",
  "http://127.0.0.1:19006",
];

export interface AppHandles {
  app: Hono;
  prisma: PrismaClient;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
  connector: DestinationEmulator;
  composio?: ComposioProvider;
  connectors: ConnectorRegistry;
  messaging?: MessagingSurface;
  email?: TransactionalEmailProvider;
  executor: ReturnType<typeof createRunExecutor>;
  judgeSettings: JudgeSettings;
  runtime: AgentRuntime;
  awaitIdle?: () => Promise<void>;
  backgroundFailures?: () => Array<{ name: string; count: number }>;
  stop: () => Promise<void>;
}

export async function createApp(
  overrides: Partial<AppEnv> & {
    prisma?: PrismaClient;
    realtime?: RealtimeFanout;
    sandbox?: SandboxProvider;
    composio?: ComposioProvider;
    pipedream?: ManagedConnectorProvider;
    messaging?: MessagingSurface;
    email?: TransactionalEmailProvider;
    billing?: BillingProvider;
    /** Mailbox sales through a test provider, with the price it sells. */
    mailboxBilling?: { provider: BillingProvider; priceId: string };
    remoteConnectors?: RemoteConnectorDependencies;
    web?: WebProvider;
    logger?: Logger;
    runtime?: AgentRuntime;
    contextStrategy?: AgentContextStrategy;
  } = {},
): Promise<AppHandles> {
  const {
    prisma: prismaOverride,
    realtime: realtimeOverride,
    sandbox: sandboxOverride,
    composio: composioOverride,
    pipedream: pipedreamOverride,
    messaging: messagingOverride,
    email: emailOverride,
    billing: billingOverride,
    mailboxBilling: mailboxBillingOverride,
    remoteConnectors,
    web: webOverride,
    logger: loggerOverride,
    runtime: runtimeOverride,
    contextStrategy,
    ...envOverrides
  } = overrides;
  const env = { ...loadEnv(process.env), ...envOverrides };
  const logger = loggerOverride ?? createServiceLogger({ service: SERVICE_NAMES.api });
  installLogger(logger);
  installReadRules(readRules(process.env.RAKAZO_ENFORCE_READ_RULES === "1"));
  const created = prismaOverride
    ? { prisma: prismaOverride, pool: undefined }
    : createDb(env.databaseUrl, {
        poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 4),
        applicationName: "rakazo-api",
      });
  let { prisma } = created;
  const realtime =
    realtimeOverride ??
    (created.pool
      ? new PostgresRealtimeFanout({
          connectionString: env.realtimeDatabaseUrl,
          publisher: created.pool,
        })
      : new InMemoryRealtimeFanout());
  const secrets = createSecretStore(env.encryptionKey, process.env, realtime);
  await secrets.start();
  if (secrets.describe().capabilities.degraded)
    logger.warn("Secret storage degraded; encrypted credentials remain available");
  prisma = withSecretPersistence(prisma, secrets);
  const events = createThreadEvents(prisma, realtime, {
    runSecretWriter: createRunSecretWriter(secrets),
    // The publisher is made below; sessions are only woken once requests arrive.
    jobs: { enqueue: (job) => jobs.enqueue(job) },
  });
  const ticketBoardEnabled = env.ticketBoardEnabled;
  const boardEvents = createBoardEvents(realtime);
  const environmentSignupPolicy = signupPolicyFromEnv(env);
  const deploymentSettings = await prisma.deploymentSettings.upsert({
    where: { id: "default" },
    create: {
      id: "default",
      signupsEnabled: environmentSignupPolicy.enabled,
      signupAllowlist: environmentSignupPolicy.allowlist.join(","),
      signupPolicyInitialized: true,
    },
    update: {},
  });
  if (!deploymentSettings.signupPolicyInitialized) {
    // Older versions created this row with schema defaults even though auth
    // still enforced the environment policy. Copy that effective policy once
    // so upgrades preserve behavior. Later starts reapply a non-empty
    // SIGNUP_ALLOWLIST; a blank value leaves the stored list alone.
    await prisma.deploymentSettings.updateMany({
      where: { id: "default", signupPolicyInitialized: false },
      data: {
        signupsEnabled: environmentSignupPolicy.enabled,
        signupAllowlist: environmentSignupPolicy.allowlist.join(","),
        signupPolicyInitialized: true,
      },
    });
  } else {
    const signupAllowlist = signupAllowlistBootUpdate(
      deploymentSettings.signupAllowlist,
      env.signupAllowlist,
      true,
    );
    if (signupAllowlist !== null) {
      await prisma.deploymentSettings.update({
        where: { id: "default" },
        data: { signupAllowlist },
      });
      logger.info("applied SIGNUP_ALLOWLIST from the environment");
    }
  }

  const jobKind = env.wakeupDriver;
  const inMemoryJobs = jobKind === "memory" ? new InMemoryJobQueue() : undefined;
  // prismaOverride skips createDb, so there is no shared pool. The previous
  // GraphileJobPublisher(databaseUrl) path opened its own connections; keep a
  // bounded pool for that override path instead of passing undefined.
  let ownedJobPool: Pool | undefined;
  if (!inMemoryJobs && !created.pool) {
    ownedJobPool = createPool(env.databaseUrl, {
      poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 4),
      applicationName: "rakazo-api-jobs",
    });
  }
  const jobPool = created.pool ?? ownedJobPool;
  const jobs = inMemoryJobs
    ? inMemoryJobs
    : new GraphileJobPublisher(
        jobPool ??
          (() => {
            throw new Error("Graphile job publisher requires a PostgreSQL pool");
          })(),
      );
  const ticketChanges = createTicketChangeNotifier({
    boardEvents,
    jobs,
    prisma,
    ticketBoardEnabled,
  });
  const sandbox: SandboxProvider =
    sandboxOverride ??
    createRunSandbox(env.sandboxProvider, {
      ...sandboxProviderOptionsFromEnv(),
      supervisorUrl: env.sandboxSupervisorUrl,
      supervisorToken: env.sandboxSupervisorToken,
      e2bApiKey: env.e2bApiKey,
      daytonaApiKey: env.daytonaApiKey,
      daytonaApiUrl: env.daytonaApiUrl,
      daytonaTarget: env.daytonaTarget,
      boxApiKey: env.boxApiKey,
      boxApiUrl: env.boxApiUrl,
      dataDir: env.dataDir,
      prisma,
    });
  const mcpOAuth = new McpOAuthBroker(
    prisma,
    secrets,
    remoteConnectors,
    env.mcpAllowPrivateEndpoint,
  );
  const oauthLogins = new DurablePiOAuthLogins(prisma, secrets, realtime);
  await assertHomeStorageConfiguration(prisma, env.artifactStorage);
  const home = createAgentHomeStore(env.dataDir, env.artifactStorage, prisma);
  const artifacts = createArtifactStore(env.dataDir, env.artifactStorage);
  const memory = new MarkdownMemoryStore(prisma);
  const firstPartyOidc = env.oidc;
  let firstPartyToken: ReturnType<typeof createFirstPartyAccessToken> | undefined;
  const sequenceObservationWrites = new Set<Promise<void>>();
  const deferSequenceObservation = (work: () => Promise<void>) => {
    const pending = Promise.resolve()
      .then(work)
      .catch((error) => {
        getLogger().warn("recruiting.sequence_observation_failed", {
          error: error instanceof Error ? error.name : "Unknown error",
        });
      })
      .finally(() => sequenceObservationWrites.delete(pending));
    sequenceObservationWrites.add(pending);
  };
  const judgeSettings = new JudgeSettings(prisma, secrets);
  const mcp = new McpConnector(
    prisma,
    secrets,
    {
      artifacts,
      judge: judgeSettings,
      deferSequenceObservation,
      webOrigin: env.webOrigin,
      apiUrl: env.apiUrl,
      jobs,
      stdioEnabled: env.mcpStdioEnabled,
      allowedCommands: env.mcpStdioAllowedCommands,
      network: remoteConnectors,
      events,
      allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
      firstParty:
        env.firstPartyMcpUrl && firstPartyOidc
          ? {
              endpoint: env.firstPartyMcpUrl,
              // Created on first use: the native auth instance is built after the connectors.
              accessToken: (context, rejectedToken) => {
                firstPartyToken ??= createFirstPartyAccessToken({
                  prisma,
                  auth,
                  oidc: firstPartyOidc,
                  session: env.firstPartySession,
                });
                return firstPartyToken(context, rejectedToken);
              },
            }
          : undefined,
    },
    mcpOAuth,
  );
  const pipedreamConfig = pipedreamConfigFromEnv(env);
  const pipedream =
    pipedreamOverride ??
    (isPipedreamEnabled(pipedreamConfig) ? new PipedreamConnector(pipedreamConfig) : undefined);
  // This process registers the inbound sink (messaging.onInbound below),
  // so it's the one that must hold Telegram's live getUpdates connection —
  // see messagingPlatformsFromEnv's docstring for why a second poller
  // elsewhere (e.g. the worker) would actively break this.
  const messagingPlatforms = messagingPlatformsFromEnv(env, { pollInboundMessages: true });
  const messaging =
    messagingOverride ??
    (isMessagingSurfaceEnabled(messagingPlatforms, {
      deploymentModelConfigured: env.deploymentModelConfigured,
      openSignup: env.messagingOpenSignup,
    })
      ? new ChatSdkMessagingSurface(messagingPlatforms)
      : undefined);
  const localEmailEmulator =
    !emailOverride && !env.smtpUrl && env.emailEmulator
      ? new EmailEmulator((message) => {
          getLogger().info("email emulator captured message", {
            "email.subject": message.subject,
          });
        })
      : undefined;
  if (localEmailEmulator && !isLoopbackHost(env.apiHost)) {
    throw new Error("EMAIL_EMULATOR requires API_HOST to be a loopback host");
  }
  const email: TransactionalEmailProvider | undefined =
    emailOverride ??
    (env.smtpUrl
      ? new SmtpEmailProvider({ url: env.smtpUrl, from: env.emailFrom ?? "" })
      : localEmailEmulator);
  const stripeBilling = stripeBillingConfigsFromEnv(env);
  const billingProvider: BillingProvider | undefined =
    billingOverride ??
    (stripeBilling.seats ? new StripeBillingProvider(stripeBilling.seats) : undefined);
  const billing = billingProvider
    ? createBillingService({ prisma, provider: billingProvider, webOrigin: env.webOrigin })
    : undefined;
  const mailboxBillingProvider: BillingProvider | undefined =
    mailboxBillingOverride?.provider ??
    (stripeBilling.mailboxes ? new StripeBillingProvider(stripeBilling.mailboxes) : undefined);
  const mailboxPriceId = mailboxBillingOverride?.priceId ?? stripeBilling.mailboxes?.priceId;
  const mailboxBilling =
    mailboxBillingProvider && mailboxPriceId
      ? createMailboxBillingService({
          prisma,
          provider: mailboxBillingProvider,
          priceId: mailboxPriceId,
          ...(stripeBilling.mailboxes?.setupPriceId
            ? { setupPriceId: stripeBilling.mailboxes.setupPriceId }
            : {}),
          jobs: { enqueue: (job) => jobs.enqueue(job) },
          webOrigin: env.webOrigin,
        })
      : undefined;
  const installed = new InstalledConnectorProvider(
    prisma,
    secrets,
    remoteConnectors,
    env.mcpAllowPrivateEndpoint,
  );
  const integrationSettings = new IntegrationProviderSettings(prisma, secrets, env.encryptionKey, {
    composio:
      composioOverride ??
      (isComposioEnabled(env.composioApiKey)
        ? new ComposioConnector(env.composioApiKey)
        : undefined),
    pipedream,
  });
  const stack = createConnectorStack(false, composioOverride, [
    installed,
    ...integrationSettings
      .providers()
      .filter((provider) => !composioOverride || provider.describe().id !== "composio"),
    mcp,
  ]);
  const connector = stack.destination;
  await connector.start();
  integrationSettings.warmDirectories();
  const runtime =
    runtimeOverride ??
    (env.agentRuntime === "scripted" ? new ScriptedAgentRuntime() : new PiCompletionRuntime());
  const notifications = new ExpoPushProvider(prisma, (sessionId) =>
    pushSessionExpiresAt(prisma, sessionId),
  );
  const auth = createAuth(prisma, {
    signupWaitlist: env.signupWaitlist,
    passwordAuth: env.passwordAuth,
    oidc: env.oidc,
    google: env.google,
    secret: env.authSecret,
    baseURL: env.authUrl,
    webOrigin: env.webOrigin,
    signupsEnabled: env.signupsEnabled,
    signupAllowlist: env.signupAllowlist,
    email,
    ensureUserSpace: async (user, spaceId) => {
      const installed = await prisma.capabilityInstall.findFirst({
        where: {
          id: recruitingPresetId({ userId: user.id, spaceId }),
          userId: user.id,
          spaceId,
          kind: "plugin",
          source: RECRUITING_PRESET_SOURCE,
        },
        select: { id: true },
      });
      if (installed) return;
      await ensureRecruitingWorkspace(
        prisma,
        {
          userId: user.id,
          spaceId,
          email: user.email,
          isDeploymentOwner: false,
        },
        { sandboxKind: env.sandboxProvider, firstPartyMcpUrl: env.firstPartyMcpUrl },
      );
    },
    onEmailError: (error) => getLogger().error("transactional email delivery failed", error),
    extraOrigins: MOBILE_AUTH_ORIGINS,
    beforeDeleteUser: async (userId) => {
      // First, so a provider failure aborts deletion before anything is destroyed.
      await billing?.cancelForDeletedUser(userId);
      // Every role, including one started outside a conversation this deletes, goes first.
      await prisma.$transaction((tx) => deleteRecruitingRoles(tx, { userId }));
      const bots = await prisma.bot.findMany({
        where: { userId },
        select: { id: true, userId: true, spaceId: true, name: true, archivedAt: true },
      });
      await Promise.all(
        bots.map((bot) =>
          destroyBot(
            { prisma, events, sandbox, home, jobs, artifacts, dataDir: env.dataDir },
            bot,
            {
              operationId: `account-delete:${userId}`,
              traceId: `account-delete:${userId}`,
              spaceId: bot.spaceId,
              userId,
              botId: bot.id,
              signal: new AbortController().signal,
            },
            { deleteMemories: true },
          ),
        ),
      );
      await deletePushToken(prisma, userId).catch((error) =>
        getLogger().error("push token removal failed", error),
      );
    },
    // The session change already happened, so a token update failure must not fail sign-out.
    afterDeleteSession: async (session) => {
      await endSessionPushToken(prisma, session.userId, session.id).catch((error) =>
        getLogger().error("push token removal failed", error),
      );
    },
    afterReplaceSession: async (previous, session) => {
      await endSessionPushToken(prisma, session.userId, previous.id, session.id).catch((error) =>
        getLogger().error("push token session update failed", error),
      );
    },
  });
  // One provider instance so emulator launches and polls share the same Map.
  const cloudAgent = createCloudAgentConnection({
    CLOUD_AGENT_PROVIDER: env.cloudAgentProvider,
    CURSOR_API_KEY: env.cursorApiKey,
    CLOUD_AGENT_SPACE_ID: env.cloudAgentSpaceId,
  });
  const shutdown = new AbortController();
  // One cache serves models.list, selection validation, and run-time model
  // resolution alike, so a list call warms the run path in this process.
  const codexCatalog = new CodexCatalogCache();
  const executor = createRunExecutor({
    judge: judgeSettings,
    contextStrategy,
    prisma,
    runtime,
    codexCatalog,
    replySuggestions: true,
    sandbox,
    memory,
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
      env.deploymentModelKey ?? "",
      env.composioApiKey ?? "",
      env.cursorApiKey ?? "",
      process.env.TYPESAFE_API_KEY ?? "",
    ].filter(Boolean),
    secretStore: secrets,
    secretHttp: remoteConnectors,
    mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
    deploymentModelKey: env.deploymentModelKey,
    deploymentModelConfigured: env.deploymentModelConfigured,
    dataDir: env.dataDir,
    notifications,
    email,
    webOrigin: env.webOrigin,
    fileLinks: { key: fileLinkKey(env.encryptionKey), origin: env.webOrigin },
    jobs,
    events,
    onTicketChange: ticketChanges,
    ticketBoardEnabled,
    messaging: messaging ? createMessagingContextLoader(prisma) : undefined,
    web: webOverride ?? createWebProvider(),
    profileReader: createExaPageReader(),
    cloudAgent,
  });

  // Auth, webhooks and background work retain their explicit privileged client; the session
  // tools this process runs use the restricted one, like the worker's.
  // The protected RPC client has no privileged fallback when actor context is missing.
  const actorDb = env.actorDatabaseUrl
    ? createActorDb(env.actorDatabaseUrl, {
        poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 4),
        applicationName: "rakazo-api-actor",
      })
    : undefined;
  const actorPrisma = actorDb ? withSecretPersistence(actorDb.prisma, secrets) : prisma;
  if (actorDb) await actorDb.prisma.$connect();
  const actorEvents = actorDb
    ? createThreadEvents(actorPrisma, realtime, {
        runSecretWriter: createRunSecretWriter(secrets),
        // The publisher is made below; sessions are only woken once requests arrive.
        jobs: { enqueue: (job) => jobs.enqueue(job) },
      })
    : events;
  const actorMemory = actorDb ? new MarkdownMemoryStore(actorPrisma) : memory;
  const jobHandlers = createBackgroundJobHandlers({
    executor,
    prisma,
    sandbox,
    home,
    jobs,
    events,
    workerId: "api",
    runtime,
    secretStore: secrets,
    judge: judgeSettings,
    deploymentModelKey: env.deploymentModelKey,
    deploymentModelConfigured: env.deploymentModelConfigured,
    messaging,
    cloudAgent,
    connector: stack.connector,
    artifacts,
    shutdownSignal: shutdown.signal,
    driveSession: bindSessionRunner({
      executor,
      realtime,
      workerId: "api",
      projection: { events, jobs, notifications },
      afterRun: (runId) => afterSessionRun({ prisma, events, jobs, messaging }, runId),
      ...(actorDb
        ? {
            actor: { prisma: actorPrisma, events: actorEvents, memory: actorMemory },
          }
        : {}),
    }),
    sessionHostSignal: shutdown.signal,
  });
  if (inMemoryJobs) {
    await inMemoryJobs.start(jobHandlers);
  }
  const reconciler = inMemoryJobs
    ? createJobReconciler({
        prisma,
        jobs,
        events,
        notifications,
        reconcileCloudAgents: () => reconcileCloudAgents({ prisma, jobs, cloudAgent }),
        reconcileComputerUpdates: () => reconcileComputerUpdates({ prisma, jobs }),
      })
    : undefined;
  reconciler?.start();
  startRecruitingCrmAutoSync({
    prisma,
    connectors: stack.connector,
    firstPartyMcpUrl: env.firstPartyMcpUrl,
    signal: shutdown.signal,
  });

  const router = createRouter({
    poolQuery:
      env.agentRuntime !== "scripted" && env.deploymentModelConfigured
        ? createPoolQuery({
            provider: env.defaultProvider,
            id: env.defaultModel,
            apiKey: env.deploymentModelKey,
          })
        : undefined,
    deferSequenceObservation,
    cloudAgent,
    codexCatalog,
    prisma: actorPrisma,
    ownProfile: createOwnProfile(prisma),
    productIdentityStatus: createProductIdentityStatus(prisma, env),
    createSpaceForMember: (input) => createSpaceForMember(prisma, input),
    deploymentOwnerPrisma: prisma,
    events: actorEvents,
    ticketChanges,
    boardEvents,
    auth,
    jobs,
    sandbox,
    memory: actorMemory,
    home,
    secrets,
    oauthLogins,
    integrationSettings,
    judgeSettings,
    mcpOAuth,
    composio: stack.composio,
    connectors: stack.connector,
    remoteConnectors,
    artifacts,
    dataDir: env.dataDir,
    billing,
    mailboxBilling,
    messaging: {
      enabled: Boolean(messaging),
      providers: messaging?.platforms().map((platform) => platform.provider) ?? [],
      openSignup: env.messagingOpenSignup,
    },
    env: {
      ticketBoardEnabled,
      agentRuntime: env.agentRuntime,
      defaultProvider: env.defaultProvider,
      defaultModel: env.defaultModel,
      deploymentModelConfigured: env.deploymentModelConfigured,
      recruitingModelConfigured: env.recruitingModelConfigured,
      deploymentModelHostCredentials: env.deploymentModelHostCredentials,
      webOrigin: env.webOrigin,
      privacyPolicyUrl: env.privacyPolicyUrl,
      screenProxySecret: env.screenProxySecret,
      sandboxProvider: env.sandboxProvider,
      gitSha: env.gitSha,
      updaterUrl: env.updaterUrl,
      updaterToken: env.updaterToken,
      imageTag: env.imageTag,
      integrationsCatalogUrl: env.integrationsCatalogUrl,
      mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
      faultInjection: env.faultInjection,
      firstPartyMcpUrl: env.firstPartyMcpUrl,
      firstPartySession: env.firstPartySession,
      oidc: env.oidc ? { issuer: env.oidc.issuer, clientId: env.oidc.clientId } : undefined,
      signupsEnabled: env.signupsEnabled,
      signupAllowlist: env.signupAllowlist,
    },
  });
  const rpc = new RPCHandler(router, {
    clientInterceptors: [
      async ({ path, input, next }) => {
        const procedure = path.join(".");
        enrichLogContext({ "rpc.procedure": procedure, [ANSWERING]: true });
        // The role a recruiting read was asked about, so a not-found answer can be traced.
        const roleId = (input as { roleId?: unknown } | undefined)?.roleId;
        if (typeof roleId === "string") enrichLogContext({ "recruiting.role_id": roleId });
        const started = performance.now();
        try {
          const output = await next();
          const request = statementTallyId();
          if (request) enforceStatementBudget(procedure, statementCount(request));
          return output;
        } catch (error) {
          throw notFoundForIsolation(error);
        } finally {
          enrichLogContext({
            "rpc.handler.duration_ms": Math.round(performance.now() - started),
            [ANSWERING]: false,
          });
        }
      },
      onError((error, { path }) => logUnexpectedRpcError(error, path)),
    ],
  });
  const app = new Hono();
  app.use("*", requestLogging(logger));
  app.use(
    "*",
    cors({
      origin: (origin) => {
        if (!origin) return env.webOrigin;
        return isTrustedOrigin(origin, env) ? origin : "";
      },
      credentials: true,
    }),
  );
  // Session and account replies must never be stored by a client or an HTTP cache.
  for (const path of ["/api/auth/*", "/rpc/*"]) {
    app.use(path, async (c, next) => {
      await next();
      c.header("cache-control", "no-store");
    });
  }
  // Public and hit on every cold page; the support address changes rarely.
  let supportEmailCache: { value: string | null; expiresAt: number } | undefined;
  async function supportEmail() {
    if (supportEmailCache && supportEmailCache.expiresAt > Date.now())
      return supportEmailCache.value;
    const settings = await prisma.deploymentSettings
      .findUnique({ where: { id: "default" }, select: { supportEmail: true } })
      .catch(() => null);
    const value = settings?.supportEmail ?? null;
    supportEmailCache = { value, expiresAt: Date.now() + 60_000 };
    return value;
  }
  app.get("/api/auth/capabilities", async (c) => {
    return c.json({
      sso: env.oidc
        ? {
            name: env.oidc.name,
            availability: auth.ssoAvailability() ?? "checking",
            ...(env.oidc.domains ? { domains: env.oidc.domains } : {}),
          }
        : null,
      passwordAuth: env.passwordAuth !== false,
      google: Boolean(env.google),
      ...(env.signupWaitlist ? { signupWaitlist: true } : {}),
      passwordReset: env.passwordAuth !== false && Boolean(email),
      resetUrl:
        env.passwordAuth !== false && email ? new URL("/reset-password", env.webOrigin).href : null,
      billing: Boolean(billing),
      supportEmail: await supportEmail(),
    } satisfies AuthCapabilities);
  });
  if (localEmailEmulator && env.nodeEnv === "development") {
    app.get(
      "/api/dev/emails",
      () =>
        new Response(JSON.stringify(localEmailEmulator.sent), {
          headers: { "cache-control": "no-store", "content-type": "application/json" },
        }),
    );
  }
  mountApiRequestBodyLimits(app);
  if (env.signupWaitlist)
    mountSignupWaitlist(app, {
      prisma,
      email,
      webOrigin: env.webOrigin,
      open: async () => (await resolveSignupPolicy(prisma, env)).enabled,
      session: async (request) =>
        (await auth.api.getSession({ headers: sessionHeaders(request) }))?.user.id,
    });
  mountScreenTarget(app, prisma, env.screenProxySecret);
  mountFileLinks(app, prisma, artifacts, fileLinkKey(env.encryptionKey));
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    const path = new URL(c.req.url).pathname.replace("/api/auth", "");
    if (isBlockedAuthPath(path)) {
      return c.json({ error: "Not available in version 1" }, 404);
    }
    return withoutBrowserToken(c.req.raw, await auth.handler(emptyAuthBodyAsJson(c.req.raw)));
  });
  mountLocalSettings(app, { token: env.desktopStackToken, prisma, rpc });
  const requestSession = async (request: Request, recordAuthTiming = false) => {
    const sessionStarted = performance.now();
    const session = await auth.api.getSession({ headers: sessionHeaders(request) }).finally(() => {
      if (recordAuthTiming) {
        enrichLogContext({
          "rpc.auth.session.duration_ms": Math.round(performance.now() - sessionStarted),
        });
      }
    });
    if (!session?.user) return null;
    const actor = await actorFromMembership(
      requireMembership(prisma, session.user.id, request.headers.get("x-rakazo-space-id")),
    );
    return actor && { actor, sessionId: session.session.id };
  };
  const sessionActor = async (request: Request) => (await requestSession(request))?.actor ?? null;
  const creatingRpcWindow = new RateWindow(CREATING_RPC_PER_MINUTE, 60_000);
  app.use("/rpc/*", async (c, next) => {
    const authStarted = performance.now();
    if (created.pool) {
      enrichLogContext({
        "rpc.auth.pool.start.waiting": created.pool.waitingCount,
        "rpc.auth.pool.start.total": created.pool.totalCount,
        "rpc.auth.pool.start.idle": created.pool.idleCount,
      });
    }
    const session = await requestSession(c.req.raw, true).finally(() => {
      enrichLogContext({ "rpc.auth.duration_ms": Math.round(performance.now() - authStarted) });
      if (created.pool) {
        enrichLogContext({
          "rpc.auth.pool.end.waiting": created.pool.waitingCount,
          "rpc.auth.pool.end.total": created.pool.totalCount,
          "rpc.auth.pool.end.idle": created.pool.idleCount,
        });
      }
    });
    const actor = session?.actor ?? null;
    if (actor) {
      enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
      if (isCreatingRpcPath(c.req.path) && !creatingRpcWindow.take(actor.userId)) {
        getLogger().warn("rate_limit.rpc", { path: c.req.path });
        return c.json({ error: "Too many requests. Wait a minute and try again." }, 429);
      }
    }
    const { matched, response } = await rpc.handle(c.req.raw, {
      prefix: "/rpc",
      context: {
        actor,
        sessionId: session?.sessionId,
        signal: c.req.raw.signal,
        // Same user in the same space, so leaving the space also ends a stream.
        // A database failure rejects this check; only a missing membership is unauthorized.
        // A long read checks this before each step; checks within a second share one lookup, and
        // the sign-in above counts as the first.
        stillAuthorized: recentlyChecked(
          async () => {
            const current = await sessionActor(c.req.raw);
            return Boolean(
              actor && current?.userId === actor.userId && current.spaceId === actor.spaceId,
            );
          },
          undefined,
          undefined,
          Boolean(actor),
        ),
      },
    });
    if (matched) return c.newResponse(response.body, response);
    await next();
  });
  mountVoiceHttpRoutes(app, { prisma, secrets }, async (c) => {
    const actor = await sessionActor(c.req.raw);
    if (actor) enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
    return actor;
  });
  mountWebhookHttpRoutes(app, { prisma, secrets, events, jobs });
  mountMailPush(app, {
    prisma,
    jobs,
    oauth: mcpOAuth,
    apiUrl: env.apiUrl,
    remote: remoteConnectors,
    signal: shutdown.signal,
  });
  const webhookProvider = billingProvider ?? mailboxBillingProvider;
  if (webhookProvider) {
    mountBillingRoutes(app, {
      billing,
      mailboxes: mailboxBilling,
      provider: webhookProvider,
      webOrigin: env.webOrigin,
      authenticate: sessionActor,
    });
  }
  // Shared with stop so a shutdown during retry delays does not restart polling.
  let messagingStopped = false;
  let clearMessagingRetryDelay: (() => void) | undefined;
  let messagingInitTask: Promise<void> | undefined;
  let clearTeamChatRetryDelay: (() => void) | undefined;
  let teamChatInitTask: Promise<void> | undefined;
  // Messaging webhooks only exist when the surface is enabled.
  let teamChatBridge: TeamChatBridge | undefined;
  /** Constructed even before start() succeeds so stop() can cancel in-flight startup. */
  let teamChatBridgeInstance: TeamChatBridge | undefined;
  const pendingTeamChatInbound = new PendingTeamChatInbound();
  if (messaging) {
    const inboundDeps = {
      prisma,
      events,
      jobs,
      provision: (request, policyEnv) => provisionMessagingIdentity(prisma, request, policyEnv),
      openSignup: env.messagingOpenSignup,
      signupPolicy: {
        signupsEnabled: env.signupsEnabled,
        signupAllowlist: env.signupAllowlist,
      },
      typing: (threadId) => {
        // Keep conversation addresses out of trace ids — those reach logs
        // and telemetry, a different trust boundary than the database.
        const operationId = `messaging.typing:${randomUUID()}`;
        return messaging.sendTyping(threadId, {
          operationId,
          traceId: operationId,
          spaceId: "",
          userId: "",
          // Cosmetic side call: the wait is bounded so a stalled vendor
          // response never holds our callback chain (the Chat SDK adapter
          // API cannot cancel the underlying request itself).
          signal: AbortSignal.timeout(2000),
        });
      },
    } satisfies Parameters<typeof createMessagingInboundHandler>[0];
    const inbound = createMessagingInboundHandler(inboundDeps);
    const handleTeamChatInbound = async (
      bridge: TeamChatBridge,
      event: Parameters<typeof wakeMessageRoutines>[2],
    ) => {
      const mapped = toTeamChatInbound(event);
      if (!mapped) {
        await inbound(event);
        return;
      }
      const canWake = await teamChatSenderCanWakeMessageRoutines(inboundDeps, event);
      if (!canWake) {
        await bridge.receive(mapped);
        return;
      }

      // Persist a non-reconcilable row until routine routing owns or releases
      // the message, so the timer cannot start a second TeamChat run.
      const target = await bridge.receive(mapped, { queueAgent: false });
      if (!target.deferred) return;
      const leaseHeartbeat = await bridge.startDeferredReservationHeartbeat(
        target.externalMessageId,
      );
      let woken = false;
      bridge.markRoutineWakeInFlight(target.externalMessageId);
      try {
        const wakePromise = wakeMessageRoutines(inboundDeps, target, event, {
          // Must match TeamChatBridge ExternalConversation / recovery provider.
          deliveryProvider: bridge.providerId,
          externalMessageId: target.externalMessageId,
        });
        try {
          woken = await Promise.race([wakePromise, leaseHeartbeat.lost]);
        } catch (error) {
          if (isDeferredReservationLost(error)) {
            // Lease loss must not start a fallback agent beside an in-flight
            // wake: re-hold exclusive ownership while awaiting that wake, then
            // resolve from its settled result.
            let hold: { stop: () => void } | undefined;
            try {
              hold = await bridge.startDeferredReservationHeartbeat(target.externalMessageId);
            } catch {
              // Row already left deferred; wake CAS / resolve decide the winner.
            }
            try {
              try {
                woken = await wakePromise;
              } catch (wakeError) {
                const released = await bridge.resolveDeferredMessage(
                  target.externalMessageId,
                  "agent",
                  mapped.kind,
                );
                if (!released) {
                  throw new Error("Team chat deferred message ownership conflict", {
                    cause: wakeError,
                  });
                }
                await bridge.reconcileOnce();
                getLogger().error(
                  "team chat routine wake failed after deferred lease loss",
                  wakeError,
                );
                return;
              }
            } finally {
              hold?.stop();
            }
          } else {
            await bridge.resolveDeferredMessage(target.externalMessageId, "agent", mapped.kind);
            await bridge.reconcileOnce();
            throw error;
          }
        }
        const resolved = await bridge.resolveDeferredMessage(
          target.externalMessageId,
          woken ? "routine" : "agent",
          mapped.kind,
        );
        if (!resolved) {
          throw new Error("Team chat deferred message ownership conflict");
        }
        if (!woken) await bridge.reconcileOnce();
      } finally {
        bridge.clearRoutineWakeInFlight(target.externalMessageId);
        leaseHeartbeat.stop();
      }
    };
    const flushPendingTeamChatInbound = (bridge: TeamChatBridge) => {
      pendingTeamChatInbound.flush((event) => handleTeamChatInbound(bridge, event));
    };
    if (env.teamChatBotId) {
      const bridge = new TeamChatBridge({
        prisma,
        events,
        jobs,
        send: createMessagingTeamChatSender(messaging),
        providerId: "slack",
        botId: env.teamChatBotId,
      });
      teamChatBridgeInstance = bridge;
      try {
        await bridge.start();
        teamChatBridge = bridge;
      } catch (error) {
        getLogger().error("team chat bridge failed to start; retrying", error);
        teamChatInitTask = (async () => {
          let delayMs = 2_000;
          while (!messagingStopped) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delayMs);
              clearTeamChatRetryDelay = () => {
                clearTimeout(timer);
                clearTeamChatRetryDelay = undefined;
                resolve();
              };
            });
            clearTeamChatRetryDelay = undefined;
            if (messagingStopped) return;
            try {
              await bridge.start();
              if (messagingStopped) {
                await bridge.stop();
                return;
              }
              teamChatBridge = bridge;
              flushPendingTeamChatInbound(bridge);
              return;
            } catch (retryError) {
              if (
                retryError instanceof Error &&
                retryError.message === "Team chat bridge start cancelled"
              ) {
                return;
              }
              getLogger().error("team chat bridge failed to start; retrying", retryError);
              delayMs = Math.min(delayMs * 5, 30_000);
            }
          }
        })();
      }
    }
    messaging.onInbound(async (event) => {
      if (event.type !== "message") {
        await applyMessagingOutboundStatus(prisma, event);
        return;
      }
      if (prefersTeamChatSurface(event, env.teamChatBotId)) {
        const bridge = teamChatBridge;
        if (bridge) {
          await handleTeamChatInbound(bridge, event);
          return;
        }
        // Bridge is still starting (or retrying). Do not fall through to the
        // personal-line inbound path — that bypasses externalMessage ownership
        // and can wake routines for unlinked TeamChat senders.
        if (teamChatInitTask) {
          const pending = pendingTeamChatInbound.enqueue(event);
          if (!pending) {
            throw new Error("Team chat inbound buffer is full");
          }
          await pending;
          return;
        }
        throw new Error("Team chat bridge is unavailable");
      }
      await inbound(event);
    });
    mountMessagingWebhookRoutes(app, { messaging });
    // Start polling-mode adapters (e.g. Telegram with no public webhook URL
    // registered) immediately rather than waiting for the first webhook
    // POST or outbound send to lazily trigger it. This is the process that
    // owns the inbound sink registered just above, so it must be the one
    // holding the live connection — a second poller elsewhere (e.g. the
    // worker) would only fight this one for Telegram's single getUpdates
    // slot without ever seeing the messages itself.
    // Bounded retries cover transient Telegram startup failures; polling-only
    // bots otherwise stay dark until an unrelated outbound send re-inits.
    messagingInitTask = (async () => {
      const delayMs = [0, 2_000, 10_000];
      for (let attempt = 0; attempt < delayMs.length; attempt += 1) {
        if (messagingStopped) return;
        if (delayMs[attempt]! > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs[attempt]);
            clearMessagingRetryDelay = () => {
              clearTimeout(timer);
              clearMessagingRetryDelay = undefined;
              resolve();
            };
          });
          clearMessagingRetryDelay = undefined;
        }
        if (messagingStopped) return;
        try {
          await messaging.initialize?.();
          return;
        } catch (error) {
          getLogger().error(
            attempt === delayMs.length - 1
              ? "messaging surface initialize failed"
              : "messaging surface initialize failed; retrying",
            error,
          );
        }
      }
    })();
  }

  app.route(
    "/",
    healthRoutes(
      () => ({
        runtime: env.agentRuntime,
        sandbox: env.sandboxProvider,
        composio: Boolean(stack.composio),
        pipedream: Boolean(pipedream),
        messaging: Boolean(messaging),
        email: email?.describe().id ?? null,
        billing: billingProvider?.describe().id ?? null,
        jobs: jobKind,
        realtime: realtime.describe().id,
        secrets: secrets.describe(),
        degraded: secrets.describe().capabilities.degraded ?? false,
        revision: env.gitSha ?? null,
      }),
      () => prisma.$queryRaw`SELECT 1`,
    ),
  );

  return {
    app,
    prisma,
    judgeSettings,
    jobs,
    sandbox,
    connector,
    composio: stack.composio,
    connectors: stack.connector,
    messaging,
    email,
    executor,
    runtime,
    awaitIdle: inMemoryJobs ? () => inMemoryJobs.awaitIdle() : undefined,
    backgroundFailures: inMemoryJobs ? () => inMemoryJobs.failureCounts() : undefined,
    stop: async () => {
      // Abort in-flight run setup boot waits before draining jobs so stop() cannot sit
      // on waitForComputerReady for the full boot-wait window during shared Postgres journeys.
      auth.disposeOidcDiscovery();
      shutdown.abort();
      // The drain below can outlast the kill deadline; say goodbye to the pooler first.
      const pools = [created.pool, actorDb?.pool].filter((pool) => pool !== undefined);
      if (pools.length)
        setTimeout(() => {
          void realtime.close();
          for (const pool of pools) void closePoolSessions(pool);
        }, SESSION_RELEASE_MS).unref();
      await oauthLogins.abortAll();
      messagingStopped = true;
      clearMessagingRetryDelay?.();
      clearTeamChatRetryDelay?.();
      pendingTeamChatInbound.reject(new Error("Team chat bridge stopped before startup"));
      // Cancel in-flight start() before awaiting the retry task so stop() cannot
      // sit on DB/reconcile work that bridge.start() is still running.
      await settleWithTimeout(
        teamChatBridgeInstance ? teamChatBridgeInstance.stop().catch(() => undefined) : undefined,
        TEAM_CHAT_STARTUP_SHUTDOWN_MS,
      );
      await messagingInitTask?.catch(() => undefined);
      await settleWithTimeout(teamChatInitTask, TEAM_CHAT_STARTUP_SHUTDOWN_MS);
      await messaging?.shutdown?.();
      await teamChatBridge?.stop();
      await email?.drain?.();
      await reconciler?.stop();
      await Promise.all([...sequenceObservationWrites]);
      await jobs.close();
      await secrets.close();
      await realtime.close();
      await connector.stop();
      await mcp.close();
      await actorDb?.prisma.$disconnect().catch(() => undefined);
      await actorDb?.pool.end().catch(() => undefined);
      await prisma.$disconnect().catch(() => undefined);
      await created.pool?.end().catch(() => undefined);
      await ownedJobPool?.end().catch(() => undefined);
      await logger.flush({ timeoutMs: 2_000 });
    },
  };
}

export function isTrustedOrigin(
  origin: string,
  env: Pick<AppEnv, "webOrigin" | "apiUrl" | "authUrl">,
) {
  if (!origin) return true;
  if (origin.startsWith("rakazo://")) return true;
  const allowed = new Set(
    [env.webOrigin, env.apiUrl, env.authUrl, ...MOBILE_AUTH_ORIGINS].flatMap(originVariants),
  );
  return allowed.has(origin);
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function originVariants(origin: string): string[] {
  if (!origin || origin === "rakazo://") return [];
  const variants = [origin, ...loopbackTwinOrigins(origin)];
  try {
    const url = new URL(origin);
    if (url.protocol === "http:" || url.protocol === "https:") {
      variants.push(url.origin);
    }
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      const v6 = new URL(origin);
      v6.hostname = "[::1]";
      variants.push(v6.origin);
    }
  } catch {
    return variants;
  }
  return variants;
}

/**
 * No membership is no actor, which the RPC layer answers as 401. A database
 * failure, including the deployment-settings lookup, must stay a server error
 * so a blip does not look like a rejected session.
 */
export async function actorFromMembership(membership: Promise<Actor>): Promise<Actor | null> {
  try {
    return await membership;
  } catch (error) {
    if (error instanceof IsolationError) return null;
    throw error;
  }
}

/**
 * Some clients POST auth actions with an empty body (older phone sign-out, the web deletion code);
 * Better Auth rejects that before the endpoint runs.
 */
function emptyAuthBodyAsJson(request: Request) {
  if (
    request.method !== "POST" ||
    request.headers.get("content-length") !== "0" ||
    request.headers.has("transfer-encoding")
  ) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Request(request, { headers, body: "{}" });
}

function sessionHeaders(request: Request) {
  const headers = new Headers(request.headers);
  const authz = headers.get("authorization");
  if (authz?.toLowerCase().startsWith("bearer ") && !headers.get("cookie")) {
    headers.set("cookie", `better-auth.session_token=${authz.slice(7).trim()}`);
  }
  return headers;
}

/** A missing or not-owned record is "not found" for the caller, never a server error. */
/** Calls `check` at most once per `ms`; callers inside that window share its answer. */
export function recentlyChecked(
  check: () => Promise<boolean>,
  ms = 1_000,
  now: () => number = Date.now,
  /** The request was signed in just now: that lookup is the window's first check. */
  checkedNow = false,
): () => Promise<boolean> {
  let last: { at: number; result: Promise<boolean> } | undefined = checkedNow
    ? { at: now(), result: Promise.resolve(true) }
    : undefined;
  return () => {
    if (last && now() - last.at < ms) return last.result;
    const result = check();
    last = { at: now(), result };
    // A failed check is never reused: the next caller asks again.
    result.catch(() => {
      if (last?.result === result) last = undefined;
    });
    return result;
  };
}

export function notFoundForIsolation(error: unknown): unknown {
  if (!(error instanceof IsolationError)) return error;
  getLogger().warn("rpc.not_found", { at: error.stack?.split("\n")[1]?.trim() });
  return new ORPCError("NOT_FOUND", { message: "Resource not found" });
}

/**
 * An ORPCError is a decision the router made (BAD_REQUEST, UNAUTHORIZED, ...) and reaches the
 * caller intact. Everything else is flattened into an opaque "Internal server error", so
 * unless it is logged here the only record of what actually broke is gone.
 *
 * The cause chain matters as much as the message: undici and most SDKs report a bare
 * "fetch failed" and keep the host and errno one level down.
 *
 * A handler result that fails its output schema also becomes a 500. Its issue paths and
 * messages are logged so the offending field can be found; the values are not, since they
 * are user data.
 */
export function logUnexpectedRpcError(error: unknown, path: readonly string[]): void {
  const where = `rpc ${path.join("/")} failed`;
  if (error instanceof ORPCError) {
    if (error.cause instanceof ValidationError && error.status >= 500) {
      getLogger().error(where, {
        reason: error.message,
        issues: error.cause.issues.slice(0, 20).map((issue) => {
          const path = (issue.path ?? [])
            .map((segment) => String(typeof segment === "object" ? segment.key : segment))
            .join(".");
          return `${path}: ${issue.message}`;
        }),
      });
    }
    return;
  }
  getLogger().error(where, error);
}
