import type {
  AgentHomeStore,
  ArtifactStore,
  JobPublisher,
  MemoryStore,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import type {
  CloudAgentConnection,
  CodexLiveCatalog,
  CompanySiteResolver,
  ComposioProvider,
  ConnectorRegistry,
  DurablePiOAuthLogins,
  FaviconResolver,
  IntegrationProviderSettings,
  JudgeSettings,
  McpOAuthBroker,
  PiOAuthLogins,
  RemoteConnectorDependencies,
  TicketChangeNotifier,
} from "@rakazo/adapters";
import type { Auth, FirstPartySessionConfig, OidcConfig } from "@rakazo/auth";
import type { BoardEvents, PrismaClient } from "@rakazo/db";
import type { ThreadEvents, createSpaceForMember } from "@rakazo/domain/conversations";
import type { BillingService } from "./billing.js";
import type { MailboxBillingService } from "./mailbox-billing.js";
import type { createPoolQuery } from "./admin-pool-query.js";
import type { Actor } from "@rakazo/contracts";

export type OwnProfile = {
  read: (actor: Actor) => Promise<{ name: string; avatarStyle: string | null }>;
  setAvatar: (actor: Actor, avatarStyle: string) => Promise<{ name: string; avatarStyle: string | null }>;
  setName: (actor: Actor, name: string) => Promise<{ name: string; avatarStyle: string | null }>;
};

/** Authentication owns the profile table; callers can only act on their authenticated identity. */
export function createOwnProfile(prisma: Pick<PrismaClient, "user">): OwnProfile {
  const select = { name: true, avatarStyle: true } as const;
  return {
    read: (actor: Actor) => prisma.user.findUniqueOrThrow({ where: { id: actor.userId }, select }),
    setAvatar: (actor: Actor, avatarStyle: string) =>
      prisma.user.update({ where: { id: actor.userId }, data: { avatarStyle }, select }),
    setName: (actor: Actor, name: string) =>
      prisma.user.update({ where: { id: actor.userId }, data: { name }, select }),
  };
}

export interface RouterDeps {
  poolQuery?: ReturnType<typeof createPoolQuery>;
  /** Product mail (verification, password reset, waitlist approval); absent when none is set up. */
  transactionalEmail?: TransactionalEmailProvider;
  productIdentityStatus: (actor: Actor) => Promise<"connected" | "reconnect">;
  ownProfile?: OwnProfile;
  cloudAgent?: CloudAgentConnection | null;
  prisma: PrismaClient;
  /**
   * The privileged client, only for the deployment owner's actions on other accounts (creating an
   * account, assigning or removing its sending mailbox), each after the owner check. Row-level
   * security keeps those accounts' rows from the owner's own restricted client.
   */
  deploymentOwnerPrisma?: PrismaClient;
  /** Narrow system capability for membership-checked creation across source/target Spaces. */
  createSpaceForMember?: (
    input: Parameters<typeof createSpaceForMember>[1],
  ) => ReturnType<typeof createSpaceForMember>;
  events: ThreadEvents;
  boardEvents: BoardEvents;
  ticketChanges: TicketChangeNotifier;
  auth: Auth;
  jobs: JobPublisher;
  /** Tracked derived-cache writes; never delay a verified provider response. */
  deferSequenceObservation?: (work: () => Promise<void>) => void;
  sandbox: SandboxProvider;
  memory: MemoryStore;
  home: AgentHomeStore;
  secrets: SecretStore;
  oauthLogins: PiOAuthLogins | DurablePiOAuthLogins;
  /** Live Codex catalog seam; defaults to the shared per-process cache. */
  codexCatalog?: CodexLiveCatalog;
  /** Site icons for links; defaults to the per-process cache that fetches them. */
  favicons?: FaviconResolver;
  /** Organization websites found from their names, for logos; defaults to a per-process cache. */
  companySites?: CompanySiteResolver;
  /**
   * Detached refresh for a stored credential whose bearer expired — the live
   * catalog path calls it instead of refreshing inline. Defaults to the
   * runtime's locked `kickModelCredentialRefresh`; injectable for tests so a
   * catalog read never reaches the real OAuth refresh endpoint.
   */
  refreshExpiredModelCredential?: (
    scope: { userId: string; spaceId: string },
    secretId: string,
    provider: string,
  ) => void;
  integrationSettings?: IntegrationProviderSettings;
  judgeSettings?: JudgeSettings;
  composio?: ComposioProvider;
  mcpOAuth?: McpOAuthBroker;
  connectors: ConnectorRegistry;
  remoteConnectors?: RemoteConnectorDependencies;
  artifacts: ArtifactStore;
  dataDir: string;
  /** Present when the external messaging surface is enabled. */
  messaging?: { enabled: boolean; providers: string[]; openSignup: boolean };
  /** Present only when the deployment bills; self-hosted installs leave it unset. */
  billing?: BillingService;
  /** Present only when the deployment sells extra sending mailboxes. */
  mailboxBilling?: MailboxBillingService;
  env: {
    ticketBoardEnabled?: boolean;
    agentRuntime: string;
    defaultProvider: string;
    defaultModel: string;
    deploymentModelConfigured?: boolean;
    recruitingModelConfigured?: boolean;
    deploymentModelHostCredentials?: boolean;
    webOrigin: string;
    privacyPolicyUrl?: string;
    screenProxySecret: string;
    sandboxProvider: string;
    gitSha?: string;
    updaterUrl?: string;
    updaterToken?: string;
    imageTag?: string;
    integrationsCatalogUrl?: string;
    mcpAllowPrivateEndpoint?: boolean;
    faultInjection?: boolean;
    firstPartyMcpUrl?: string;
    firstPartySession?: FirstPartySessionConfig;
    oidc?: Pick<OidcConfig, "issuer" | "clientId">;
    signupsEnabled?: string;
    signupAllowlist?: string;
  };
}

