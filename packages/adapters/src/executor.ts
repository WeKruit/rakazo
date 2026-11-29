import type {
  AgentContextStrategy,
  AgentHomeStore,
  AgentRuntime,
  ArtifactStore,
  AutoReviewProvider,
  BrowserProvider,
  ConnectorProvider,
  JobPublisher,
  ManagedConnectorProvider,
  MemoryStore,
  NotificationProvider,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY, routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
  RecruitingResearchToolInputSchema,
} from "@rakazo/contracts";
import { isOneShotRoutineCrons, nextRoutineWakeAt, shortQuestion } from "@rakazo/core";
import {
  isToolEffectIdempotencyKey,
  legacyScopedToolEffectIdempotencyKey,
  stableJsonValue,
} from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient, TextEmbedder, ThreadEvents } from "@rakazo/db";
import { RecruitingSourceCheckError } from "@rakazo/db";
import { submitRoutineInput } from "./agent-session/routine-input.js";
import { resolveBotModel, resolveConnectedModelFor } from "./agent-session/session-models.js";
import { expandRoutineSkills } from "./agent-skills.js";
import type { CloudAgentConnection } from "./cloud-agent-factory.js";
import { editDistance } from "./edit-distance.js";
import type { TextJudge } from "./judge.js";
import type { PageReader } from "./keyless-http-web.js";
import type { MemoryProviderResolver } from "./memory-provider-factory.js";
import type { CodexLiveCatalog } from "./pi-codex-catalog.js";
import type { RemoteTransportDependencies } from "./remote-mcp.js";
import { isExactNoResponse, NO_RESPONSE, stripNoResponseReply } from "./silent-reply.js";
import { listAgentSkillRecords } from "./skill-tools.js";
import type { TicketChangeNotifier } from "./ticket-changes.js";

/** The saved form of a LinkedIn candidate key ("linkedin:/in/<profile>") from a key or link. */
export function savedCandidateKeyForm(key: string): string {
  let text = key.trim();
  try {
    text = decodeURIComponent(text);
  } catch {}
  const profile = text
    .replace(/^linkedin:/i, "")
    .replace(/^https?:\/\/([a-z]+\.)?linkedin\.com/i, "")
    .replace(/^\/?in\//i, "")
    .replace(/[/?#].*$/, "")
    .toLowerCase();
  return profile ? `linkedin:/in/${profile}` : key;
}

/** A key's last segment when it carries a digit: profile ids end in one ("1a2b3c4d", "2042"). */
function candidateKeyTail(key: string): string | undefined {
  const tail = key.split(/[-/]/).pop() ?? "";
  return tail.length >= 4 && /\d/.test(tail) ? tail : undefined;
}

/**
 * A key cut short ("linkedin:/in/jane-d" for "linkedin:/in/jane-d-12ab" or "linkedin:/in/jane-doe")
 * or rewritten from the name ("jonathan-doe-1a2b3c4d" for "jon-doe-1a2b3c4d") names the one saved
 * key that continues it, preferring a continuation after "-", or else ends in the same profile id.
 * An ambiguous, unknown or very short key stays as given.
 */
function continuedCandidateKey(key: string, savedKeys: readonly string[]): string {
  const one = (matches: readonly string[]) => (matches.length === 1 ? matches[0] : undefined);
  const tail = candidateKeyTail(key);
  return (
    one(savedKeys.filter((saved) => saved.startsWith(`${key}-`))) ??
    (key.replace(/^linkedin:\/in\//, "").length >= 6
      ? one(savedKeys.filter((saved) => saved.startsWith(key)))
      : undefined) ??
    (tail ? one(savedKeys.filter((saved) => saved !== key && saved.endsWith(tail))) : undefined) ??
    key
  );
}

/**
 * The saved keys a model's candidate keys name on a role: a profile link, a key cut short or
 * spelled from the person's name still names the one saved person; anything else stays as given.
 */
export async function savedRoleCandidateKeys(
  prisma: PrismaClient,
  roleId: string,
  given: readonly unknown[],
): Promise<unknown[]> {
  const keys = given.map((key) => (typeof key === "string" ? savedCandidateKeyForm(key) : key));
  const saved = new Set(
    (
      await prisma.recruitingCandidate.findMany({
        where: {
          roleId: roleId,
          candidateKey: {
            in: [...given, ...keys].filter((key): key is string => typeof key === "string"),
          },
        },
        select: { candidateKey: true },
      })
    ).map((row) => row.candidateKey),
  );
  // A key cut short or rewritten names the one saved person on this role it points to.
  const cut = keys.filter(
    (key, index): key is string =>
      typeof key === "string" && !saved.has(key) && !saved.has(String(given[index])),
  );
  const continued = cut.length
    ? await prisma.recruitingCandidate.findMany({
        where: {
          roleId: roleId,
          OR: cut.flatMap((key) => {
            const tail = candidateKeyTail(key);
            return [
              { candidateKey: { startsWith: key } },
              ...(tail ? [{ candidateKey: { endsWith: tail } }] : []),
            ];
          }),
        },
        select: { candidateKey: true },
      })
    : [];
  const continuedKeys = continued.map((row) => row.candidateKey);
  const mapped = given.map((key, index) =>
    typeof key !== "string" || saved.has(key)
      ? key
      : saved.has(String(keys[index]))
        ? keys[index]
        : continuedCandidateKey(String(keys[index]), continuedKeys),
  );
  // A key spelled from the person's name ("zimu-gong" for "zim-gong") names the one
  // saved person on this role with that name.
  const unmatched = mapped.filter(
    (key): key is string =>
      typeof key === "string" && !saved.has(key) && !continuedKeys.includes(key),
  );
  const named = unmatched.length
    ? await prisma.recruitingCandidateOccurrence.findMany({
        where: { roleId: roleId, name: { not: null } },
        select: { name: true, candidateKey: true },
        distinct: ["candidateKey"],
      })
    : [];
  return mapped.map((key) => {
    if (typeof key !== "string" || !unmatched.includes(key)) return key;
    const byName = namedCandidateKey(key, named);
    return byName !== key ? byName : nearCandidateKey(key, named);
  });
}
/** How a failed feedback save opens, so the agent never reports it as recorded. */
const FEEDBACK_NOT_SAVED = "Not recorded: nothing was saved.";

/**
 * What the agent is told when a feedback save is refused. A check that says what to change
 * (a source reference) is passed on, so the next call can fix it.
 */
export function feedbackSaveRefused(error: Error): string {
  const fix =
    error instanceof RecruitingSourceCheckError
      ? error.message
      : "roleId must be the conversation's current role, candidateKeys saved people on it, and sourceRefs only references this conversation's tools returned (or none).";
  return `${FEEDBACK_NOT_SAVED} ${fix}`;
}

/** Round feedback words that mean the round's direction, not its acceptance. */
const ROUND_DIRECTION_OPERATIONS = new Set([
  "review",
  "feedback",
  "comment",
  "revise",
  "direction",
  "adjust",
  "note",
]);

/** Words a model uses for a recruiter's verdict on people, read as the saved fit. */
const FEEDBACK_FITS: Record<string, "good_example" | "not_fit"> = {
  good_example: "good_example",
  good: "good_example",
  fit: "good_example",
  good_fit: "good_example",
  like: "good_example",
  liked: "good_example",
  approve: "good_example",
  approved: "good_example",
  positive: "good_example",
  not_fit: "not_fit",
  not_a_fit: "not_fit",
  bad: "not_fit",
  bad_fit: "not_fit",
  reject: "not_fit",
  rejected: "not_fit",
  dislike: "not_fit",
  negative: "not_fit",
  no_fit: "not_fit",
};

function feedbackFit(value: unknown): "good_example" | "not_fit" | undefined {
  if (typeof value !== "string") return undefined;
  return FEEDBACK_FITS[
    value
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_")
  ];
}

/**
 * The role a recruiting_feedback call is about: the conversation's own role, or in Kruit's
 * conversation the recruiter's role it names. Branch fd5e4705 (st4): from the main chat, three
 * turned-down people ("这三个别再给了") were refused six times for a missing role revision and
 * summary, because only a role's own conversation had them filled, so Results showed no marks.
 */
export async function recruitingFeedbackRole(
  prisma: { recruitingRole: Pick<PrismaClient["recruitingRole"], "findFirst"> },
  input: {
    activeRoleId: string | null | undefined;
    spaceId: string;
    userId: string;
    args: Record<string, unknown>;
  },
): Promise<string | undefined> {
  if (input.activeRoleId) return input.activeRoleId;
  if (typeof input.args.roleId !== "string" || !input.args.roleId.trim()) return undefined;
  // Filling is a convenience: when the role can't be read, the call goes on as written.
  const role = await Promise.resolve()
    .then(() =>
      prisma.recruitingRole.findFirst({
        where: { id: input.args.roleId as string, spaceId: input.spaceId, userId: input.userId },
        select: { id: true },
      }),
    )
    .catch(() => null);
  return role?.id;
}

/**
 * Fills the recruiting_feedback fields the server knows for the conversation's role (role,
 * revision, an empty source list, a summary from the quote), reads a round's "review" as its
 * direction and resolves the people named by key, link or name. When a named person is not saved
 * on the role, the error lists the latest round's people with their keys.
 */
export async function filledRecruitingFeedbackArgs(
  prisma: Pick<PrismaClient, "recruitingRole" | "recruitingCalibrationRound"> & {
    recruitingCandidate: Pick<PrismaClient["recruitingCandidate"], "findMany">;
    recruitingCandidateOccurrence: Pick<PrismaClient["recruitingCandidateOccurrence"], "findMany">;
  },
  roleId: string,
  args: Record<string, unknown>,
): Promise<{ args: Record<string, unknown>; error?: string }> {
  const filled: Record<string, unknown> = { ...args };
  // Only a preference has expectedRevision; on role, round or candidate feedback it is the role's
  // revision misnamed. fosp x5 11-20 (1ae3a9c3): three identical calls refused for it, no marks.
  if (filled.target !== "preference" && "expectedRevision" in filled) {
    if (typeof filled.expectedRoleRevision !== "number")
      filled.expectedRoleRevision = filled.expectedRevision;
    delete filled.expectedRevision;
  }
  if (typeof filled.roleId !== "string" || !filled.roleId.trim()) filled.roleId = roleId;
  if (typeof filled.expectedRoleRevision !== "number" && filled.roleId === roleId) {
    const role = await prisma.recruitingRole.findUnique({
      where: { id: roleId },
      select: { revision: true },
    });
    if (role) filled.expectedRoleRevision = role.revision;
  }
  if (!Array.isArray(filled.sourceRefs)) filled.sourceRefs = [];
  const intent = filled.intent as { quote?: unknown } | undefined;
  if (
    (typeof filled.summary !== "string" || !filled.summary.trim()) &&
    typeof intent?.quote === "string"
  )
    filled.summary = intent.quote;
  if (
    filled.target === "round" &&
    typeof filled.operation === "string" &&
    ROUND_DIRECTION_OPERATIONS.has(filled.operation.trim().toLowerCase())
  )
    filled.operation = "scope";
  if (filled.target !== "candidate") return { args: filled };
  const fit = feedbackFit(filled.fit) ?? feedbackFit(filled.operation);
  if (fit) {
    filled.fit = fit;
    if (feedbackFit(filled.operation)) filled.operation = "review";
  }
  const given = Array.isArray(filled.candidateKeys) ? filled.candidateKeys : [];
  const keys = given.length
    ? await savedRoleCandidateKeys(prisma as PrismaClient, roleId, given)
    : [];
  const strings = keys.filter((key): key is string => typeof key === "string");
  const saved = new Set(
    strings.length
      ? (
          await prisma.recruitingCandidate.findMany({
            where: { roleId, candidateKey: { in: strings } },
            select: { candidateKey: true },
          })
        ).map((row) => row.candidateKey)
      : [],
  );
  const unknown = given.filter((_, index) => !saved.has(keys[index] as string));
  if (keys.length && !unknown.length)
    return { args: { ...filled, candidateKeys: [...new Set(strings)] } };
  const round = await prisma.recruitingCalibrationRound.findFirst({
    where: { roleId },
    orderBy: { round: "desc" },
    select: { candidateKeys: true },
  });
  const names = round
    ? new Map(
        (
          await prisma.recruitingCandidateOccurrence.findMany({
            where: {
              roleId,
              candidateKey: { in: round.candidateKeys },
              name: { not: null },
            },
            select: { name: true, candidateKey: true },
            distinct: ["candidateKey"],
          })
        ).map((row) => [row.candidateKey, row.name]),
      )
    : new Map<string, string | null>();
  const people = (round?.candidateKeys ?? []).map((key) => `${names.get(key) ?? "?"} = ${key}`);
  return {
    args: filled,
    error: [
      FEEDBACK_NOT_SAVED,
      unknown.length
        ? `No saved person on this role matches ${unknown.map((key) => JSON.stringify(key)).join(", ")}.`
        : "candidateKeys must name at least one person.",
      people.length ? `People in the latest round: ${people.join("; ")}.` : "",
      'Use the keys of the people the recruiter named, or for feedback about the round as a whole use target "round" with operation "scope".',
    ]
      .filter(Boolean)
      .join(" "),
  };
}

/** A name as a profile slug: "Zimu Gong" → "zimu-gong". */
function nameSlug(name: string) {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
}

/**
 * A key the model spelled from the person's name ("linkedin:/in/zimu-gong-2042") names the one
 * saved person on the role whose name gives that slug; an ambiguous or unknown key stays as given.
 */
function namedCandidateKey(
  key: string,
  rows: readonly { name: string | null; candidateKey: string }[],
): string {
  // A plain name ("Jane Doe") reads as its slug too.
  const slug = nameSlug((key.split("/").pop() ?? "").replace(/-[^-]*\d[^-]*$/, ""));
  if (!slug.includes("-")) return key;
  const named = (exact: boolean) =>
    new Set(
      rows
        .filter((row) => {
          const name = row.name ? nameSlug(row.name) : "";
          // A made-up suffix after the full name ("kevin-williams-placeholder") still names them.
          return name.includes("-") && (exact ? slug === name : slug.startsWith(`${name}-`));
        })
        .map((row) => row.candidateKey),
    );
  const matches = named(true).size ? named(true) : named(false);
  return matches.size === 1 ? ([...matches][0] as string) : key;
}

type SchemaNode = {
  shape?: Record<string, { value?: unknown }>;
  options?: SchemaNode[];
};
/** recruiting_research operations whose strict schema takes the role revision; others refuse it. */
export const REVISIONED_RESEARCH_OPERATIONS: ReadonlySet<string> = new Set(
  (function operations(node: SchemaNode): string[] {
    if (node.options) return node.options.flatMap(operations);
    const shape = node.shape ?? {};
    const operation = shape.operation?.value;
    return "expectedRoleRevision" in shape && typeof operation === "string" ? [operation] : [];
  })(RecruitingResearchToolInputSchema as unknown as SchemaNode),
);

/** A key or name with only its letters and digits: "ang el o-Jones" reads as "angelojones". */
function compactName(text: string): string {
  return text
    .replace(/^linkedin:\/in\//i, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * A key mistyped with stray spaces, case or hyphens, or a letter or two off ("ang el o-jones",
 * "andrew-gastaldi" for Andrea J Gastaldi), names the one saved person whose key or name it
 * matches; when it could be more than one person, it stays as given and is refused.
 */
function nearCandidateKey(
  key: string,
  rows: readonly { name: string | null; candidateKey: string }[],
): string {
  const slug = key.replace(/^linkedin:\/in\//i, "");
  const given = new Set(
    [slug, slug.replace(/-[^-]*\d[^-]*$/, "")].map(compactName).filter((form) => form.length >= 6),
  );
  if (!given.size) return key;
  const forms = (row: { name: string | null; candidateKey: string }) => {
    const saved = row.candidateKey.replace(/^linkedin:\/in\//, "");
    return [saved, saved.replace(/-[^-]*\d[^-]*$/, ""), row.name ?? ""]
      .map(compactName)
      .filter(Boolean);
  };
  const within = (distance: number) =>
    new Set(
      rows
        .filter((row) =>
          forms(row).some((form) =>
            [...given].some((typed) =>
              distance
                ? typed.length >= 8 && editDistance(typed, form) <= distance
                : typed === form,
            ),
          ),
        )
        .map((row) => row.candidateKey),
    );
  const exact = within(0);
  const matches = exact.size ? exact : within(2);
  return matches.size === 1 ? ([...matches][0] as string) : key;
}

/** A question card holds 240 characters: leading context sentences go first, the question stays. */
export { shortQuestion };

/** Model-facing: a research save the server refused, never a reason to ask for the JD again. */
export const RESEARCH_SAVE_REFUSED =
  "Not saved: the server refused this save just now. The JD, its file and the people your searches found are still available.";

/** Avoid an expensive remote workspace export when a turn never touched the computer. */
export function createRunWorkspaceCheckpoint(checkpoint: () => Promise<unknown>) {
  let dirty = false;
  return {
    /** A flush would export the workspace; the final reply should not wait behind it. */
    get pending() {
      return dirty;
    },
    markDirty() {
      dirty = true;
    },
    async flush() {
      if (!dirty) return false;
      dirty = false;
      try {
        await checkpoint();
        return true;
      } catch (error) {
        dirty = true;
        throw error;
      }
    },
  };
}

export interface ExecutorDeps {
  contextStrategy?: AgentContextStrategy;
  prisma: PrismaClient;
  events: ThreadEvents;
  runtime: AgentRuntime;
  sandbox: SandboxProvider;
  memory: MemoryStore;
  memoryProviders: MemoryProviderResolver;
  home: AgentHomeStore;
  artifacts?: ArtifactStore;
  connector?: ConnectorProvider;
  connectors?: { managed(id: string): ManagedConnectorProvider | undefined };
  secrets: string[];
  secretStore: SecretStore;
  deploymentModelKey?: string;
  /** The deployment default model can run; see resolveDeploymentModel. */
  deploymentModelConfigured?: boolean;
  dataDir?: string;
  notifications?: NotificationProvider;
  /** Account email; when present, agents can offer to email the recruiter when long work ends. */
  email?: TransactionalEmailProvider;
  /** Web app origin for links in those emails. */
  webOrigin?: string;
  jobs: JobPublisher;
  /** Publishes board-change signals and wakes ticket owners; absent disables both. */
  onTicketChange?: TicketChangeNotifier;
  ticketBoardEnabled?: boolean;
  /** Messaging surface; absent means zero identity queries and no chat prompts. */
  messaging?: { hasIdentity(botId: string): Promise<boolean> };
  listConnectedPluginSlugs?: (userId: string) => Promise<string[]>;
  /** Builtin web_search / web_fetch. Defaults to keyless HTTP when omitted. */
  web?: WebProvider;
  /** Meaning vectors for history search when no words match; absent keeps word search only. */
  embedder?: TextEmbedder | null;
  /** Optional yes/no judge the server asks about replies; absent means the wording rules decide. */
  judge?: { resolve(): Promise<TextJudge | undefined> };
  /** Reads a person's full profile page before the first pick; absent keeps the search's own text. */
  profileReader?: PageReader;
  /** Page browser (DOM refs) on the bot computer. Defaults to the sandbox live browser when supported. */
  browser?: BrowserProvider;
  secretHttp?: RemoteTransportDependencies;
  /** Allow RFC1918 / Docker-network MCP URLs when the deployment owner enabled the escape. */
  mcpAllowPrivateEndpoint?: boolean;
  /** Remote cloud coding agents. Null/omit means tools stay uninjected. */
  cloudAgent?: CloudAgentConnection | null;
  /** Optional Auto Review verifier. When omitted, the factory selects from env (llm | jev | scripted). */
  autoReview?: AutoReviewProvider;
  /** Suggest the user's next message after each reply (one extra small model call). */
  replySuggestions?: boolean;
  /**
   * Live Codex model catalog; when present, a statically excluded Codex model
   * can still run for the OAuth account whose backend lists it.
   */
  codexCatalog?: CodexLiveCatalog;
}

export async function deferFutureRoutine(
  jobs: JobPublisher,
  routineId: string,
  scheduledAt: Date,
): Promise<boolean> {
  if (scheduledAt.getTime() <= Date.now() + 1_000) return false;
  await jobs.enqueue(routineWakeupJob(routineId, scheduledAt));
  return true;
}

export function createRunExecutor(deps: ExecutorDeps) {
  const contextStrategy = deps.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY;
  const resolveConnectedModel = (
    scope: { userId: string; spaceId: string },
    provider: string,
    modelId: string,
    registerSecrets?: (values: string[]) => void,
  ) => resolveConnectedModelFor(deps, scope, provider, modelId, registerSecrets);
  return {
    resolveConnectedModel,
    contextStrategy,
    /** What a session's configuration is loaded with: this executor's own dependencies. */
    sessionLoadDeps: deps,
    resolveModel(scope: { userId: string; spaceId: string; botId?: string }) {
      return resolveBotModel(deps, scope);
    },

    async wakeRoutine(routineId: string, scheduledFor: string) {
      const scheduledAt = new Date(scheduledFor);
      if (!Number.isFinite(scheduledAt.getTime())) return;
      const routine = await deps.prisma.routine.findUnique({
        where: { id: routineId },
      });
      if (!routine?.active || routine.nextRunAt?.getTime() !== scheduledAt.getTime()) return;
      if (await deferFutureRoutine(deps.jobs, routineId, scheduledAt)) return;
      const bot = await deps.prisma.bot.findUnique({
        where: { id: routine.botId },
        include: { thread: true },
      });
      if (bot?.archivedAt) {
        // Archiving pauses a bot's routines; re-pause one that slipped back to active.
        await deps.prisma.routine.updateMany({
          where: { id: routine.id, active: true },
          data: { active: false, nextRunAt: null },
        });
        return;
      }
      if (!bot?.thread) return;
      const targetThread = routine.threadId
        ? await deps.prisma.thread.findFirst({
            where: {
              id: routine.threadId,
              spaceId: routine.spaceId,
              OR: [
                { botId: bot.id },
                {
                  group: {
                    archivedAt: null,
                    members: { some: { botId: bot.id } },
                  },
                },
              ],
            },
            select: { id: true },
          })
        : null;
      if (routine.threadId && !targetThread) {
        // A saved destination is part of the routine; losing it must not redirect the run.
        await deps.prisma.routine.updateMany({
          where: { id: routine.id, active: true, nextRunAt: scheduledAt },
          data: { active: false, nextRunAt: null },
        });
        return;
      }
      const thread = targetThread ?? bot.thread;
      // A schedule with no valid parseable cron among its crons (e.g. a
      // legacy row accepted before cron validation was added) fires the
      // already-due run once, then nextRunAt stays null and the routine
      // pauses rather than crash-looping the wakeup job.
      const nextRunAt = nextRoutineWakeAt(
        routine,
        new Date(Math.max(Date.now(), scheduledAt.getTime())),
      );
      // Event-only routines have no next wake but stay armed for their events.
      const keepsActive = Boolean(nextRunAt) || routine.crons.length === 0;
      const skillRecords = await listAgentSkillRecords(deps.prisma, {
        spaceId: routine.spaceId,
        userId: routine.userId,
      });
      const claimed = await deps.prisma.$transaction(async (tx) => {
        const updated = await tx.routine.updateMany({
          where: {
            id: routine.id,
            active: true,
            nextRunAt: scheduledAt,
            bot: { archivedAt: null },
          },
          data: {
            lastRunAt: new Date(),
            nextRunAt,
            ...(keepsActive ? {} : { active: false }),
          },
        });
        if (updated.count !== 1) return null;
        // The claim locks the row, so prompt and model are the values committed when it fired.
        const currentRoutine = await tx.routine.findUnique({
          where: { id: routine.id },
          select: {
            prompt: true,
            modelProvider: true,
            modelId: true,
            thinkingLevel: true,
          },
        });
        if (!currentRoutine) return null;
        return submitRoutineInput(tx, {
          routineId: routine.id,
          spaceId: routine.spaceId,
          userId: routine.userId,
          threadId: thread.id,
          botId: bot.id,
          prompt: expandRoutineSkills(currentRoutine.prompt, skillRecords),
          model: currentRoutine,
        });
      });
      if (!claimed) return;
      // The input is durable; a lost wake is repaired by the session sweep.
      await deps.events.wakeSessions([claimed.sessionId]);
      try {
        await deps.events.append({
          spaceId: routine.spaceId,
          threadId: thread.id,
          botId: bot.id,
          type: "routine.fired",
          payload: { routineId: routine.id, scheduledFor },
        });
      } catch {
        // Best effort: the input is already queued.
      }
      if (isOneShotRoutineCrons(routine.crons)) {
        try {
          await deps.jobs.cancel(routineJobKey(routine.id));
        } catch {
          // Best effort: the input is already queued.
        }
      } else if (nextRunAt) {
        await deps.jobs.enqueue(routineWakeupJob(routine.id, nextRunAt));
      }
    },
  };
}

type UpdateBotPatch = {
  name?: string;
  title?: string;
  description?: string;
  color?: string;
  notifyOnFinish?: boolean;
};

function hasUpdateBotAvatarArgs(args: Record<string, unknown>): boolean {
  return (
    args.color !== undefined || args.artifact_id !== undefined || args.use_attached_image === true
  );
}

export function parseUpdateBotPatch(
  args: Record<string, unknown>,
): { error: string } | { patch: UpdateBotPatch } {
  const patch: UpdateBotPatch = {};
  if (args.name !== undefined) patch.name = String(args.name);
  if (args.title !== undefined) patch.title = String(args.title);
  if (args.description !== undefined) patch.description = String(args.description);
  const notifyRaw = args.notifyOnFinish !== undefined ? args.notifyOnFinish : args.notify_on_finish;
  if (notifyRaw !== undefined) {
    if (typeof notifyRaw !== "boolean") {
      return { error: "notifyOnFinish must be true or false." };
    }
    patch.notifyOnFinish = notifyRaw;
  }
  if (Object.keys(patch).length === 0 && !hasUpdateBotAvatarArgs(args)) {
    return {
      error:
        "Provide at least one of name, title, description, notifyOnFinish, color, artifact_id, or use_attached_image.",
    };
  }
  if (patch.name !== undefined) {
    const nextName = patch.name.trim();
    if (!nextName) return { error: "name cannot be empty." };
    if (nextName.length > BOT_NAME_MAX_LENGTH) {
      return {
        error: `name must be at most ${BOT_NAME_MAX_LENGTH} characters.`,
      };
    }
    patch.name = nextName;
  }
  if (patch.title !== undefined) {
    const nextTitle = patch.title.trim();
    if (nextTitle.length > BOT_TITLE_MAX_LENGTH) {
      return {
        error: `title must be at most ${BOT_TITLE_MAX_LENGTH} characters.`,
      };
    }
    patch.title = nextTitle;
  }
  if (patch.description !== undefined) {
    const nextDescription = patch.description.trim();
    if (nextDescription.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return {
        error: `description must be at most ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      };
    }
    patch.description = nextDescription;
  }
  return { patch };
}

export { isExactNoResponse, NO_RESPONSE, stripNoResponseReply };

/** Decode only the exact backend Pi namespace shape, never an arbitrary provider ID. */
export function legacyPiToolCallId(executionId: string): string | undefined {
  try {
    const value: unknown = JSON.parse(executionId);
    if (
      Array.isArray(value) &&
      value.length === 3 &&
      value[0] === "pi-tool" &&
      typeof value[1] === "string" &&
      value[1].length > 0 &&
      typeof value[2] === "string" &&
      value[2].length > 0
    )
      return value[2];
  } catch {
    // Other runtimes keep their existing opaque execution IDs.
  }
  return undefined;
}

export async function recordEffect(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; threadId: string; botId: string },
  kind: string,
  idempotencyKey: string,
  request: unknown,
  legacyIdempotencyKey?: string,
  consumedIds?: Set<string>,
  skipLegacyReconciliation = false,
) {
  const existing = await deps.prisma.externalEffect.findUnique({
    where: { idempotencyKey },
  });
  if (existing && (existing.runId !== run.id || existing.spaceId !== run.spaceId)) {
    throw new Error("Stored tool execution does not belong to this run.");
  }
  if (existing) {
    consumedIds?.add(existing.id);
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      type: "effect.reconciled",
      runId: run.id,
      payload: { executionId: idempotencyKey, kind },
    });
    return { duplicate: true, effect: existing };
  }

  // Pre-fix rows used bare provider ids or scoped keys that included the
  // ephemeral model tool-call id. Same-id unique lookup still works; a restart
  // with a new id finds the row by run, tool, and request instead.
  let expectedRequest: string | undefined;
  try {
    expectedRequest = skipLegacyReconciliation ? undefined : stableJsonValue(request);
  } catch {
    expectedRequest = undefined;
  }
  const rawPiId =
    !skipLegacyReconciliation && legacyIdempotencyKey && legacyPiToolCallId(legacyIdempotencyKey);
  if (rawPiId) {
    const oldPi = await deps.prisma.externalEffect.findUnique({
      where: { idempotencyKey: rawPiId },
    });
    if (oldPi?.runId === run.id && oldPi.spaceId === run.spaceId) {
      // A bare Pi call id does not say which agent owned it. Its outcome is uncertain.
      throw uncertainEffectError(kind);
    }
  }
  if (legacyIdempotencyKey && legacyIdempotencyKey !== idempotencyKey && expectedRequest) {
    const scopedLegacy =
      request && typeof request === "object" && !Array.isArray(request)
        ? legacyScopedToolEffectIdempotencyKey(
            run.id,
            kind,
            legacyIdempotencyKey,
            request as Record<string, unknown>,
          )
        : undefined;
    for (const candidate of [scopedLegacy, legacyIdempotencyKey]) {
      if (!candidate || candidate === idempotencyKey) continue;
      const sameIdLegacy = await deps.prisma.externalEffect.findUnique({
        where: { idempotencyKey: candidate },
      });
      if (
        sameIdLegacy &&
        !consumedIds?.has(sameIdLegacy.id) &&
        sameIdLegacy.runId === run.id &&
        sameIdLegacy.spaceId === run.spaceId &&
        sameIdLegacy.kind === kind &&
        stableJsonValue(sameIdLegacy.request) === expectedRequest
      ) {
        consumedIds?.add(sameIdLegacy.id);
        await deps.events.append({
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          type: "effect.reconciled",
          runId: run.id,
          payload: { executionId: candidate, kind, legacy: true },
        });
        return { duplicate: true, effect: sameIdLegacy };
      }
    }
  }

  const prior = await deps.prisma.externalEffect.findMany({
    where: { runId: run.id, spaceId: run.spaceId, kind },
    orderBy: { createdAt: "asc" },
  });
  const legacy =
    expectedRequest === undefined
      ? undefined
      : prior.find((candidate) => {
          if (consumedIds?.has(candidate.id)) return false;
          if (candidate.idempotencyKey === idempotencyKey) return false;
          if (
            candidate.runId !== run.id ||
            candidate.spaceId !== run.spaceId ||
            candidate.kind !== kind
          )
            return false;
          try {
            if (stableJsonValue(candidate.request) !== expectedRequest) return false;
          } catch {
            return false;
          }
          // Live later occurrences use a new modern key; do not steal an earlier modern row.
          return !isToolEffectIdempotencyKey(candidate.idempotencyKey, run.id, kind);
        });
  if (legacy) {
    consumedIds?.add(legacy.id);
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      type: "effect.reconciled",
      runId: run.id,
      payload: { executionId: legacy.idempotencyKey, kind, legacy: true },
    });
    return { duplicate: true, effect: legacy };
  }

  const effect = await deps.prisma.externalEffect.create({
    data: {
      spaceId: run.spaceId,
      runId: run.id,
      kind,
      idempotencyKey,
      status: "intended",
      request: request as never,
    },
  });
  consumedIds?.add(effect.id);
  return { duplicate: false, effect };
}

function uncertainEffectError(toolName: string): Error {
  return new Error(
    `tool ${toolName} has an earlier execution with an uncertain outcome; it may already have completed, so verify the destination before retrying`,
  );
}

/** Names a teammate in shared history; falls back to the id when the bot is gone. */
/** The earliest message by someone else after this bot's own latest message in the thread. */
export function firstUnseenMessageId(
  messages: readonly {
    id: string;
    seq: number;
    role: string;
    botId: string | null;
  }[],
  botId: string,
): string | undefined {
  let lastOwn = -1;
  for (const m of messages)
    if (m.role === "bot" && m.botId === botId) lastOwn = Math.max(lastOwn, m.seq);
  if (lastOwn < 0) return undefined;
  let first: { id: string; seq: number } | undefined;
  for (const m of messages) {
    if (m.seq <= lastOwn || (m.role === "bot" && m.botId === botId) || m.role === "system")
      continue;
    if (!first || m.seq < first.seq) first = m;
  }
  return first?.id;
}

export function teammateLabel(
  botId: string | null | undefined,
  names: ReadonlyMap<string, string>,
): string {
  const name = botId ? names.get(botId)?.trim() : undefined;
  return name ? `${name.replace(/[[\]\n]/g, " ")} (id: ${botId})` : `${botId}`;
}
