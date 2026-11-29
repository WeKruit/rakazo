import type {
  AdapterContext,
  ArtifactStore,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { ReplyLanguage } from "@rakazo/core";
import { screenLanguage } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { PageReader } from "../../../keyless-http-web.js";
import { recruiterScreenLanguage } from "../../../recruiter-language.js";
import type { checkUnjudgedPeople } from "../../../recruiting-criteria-check.js";
import type { RunProjectionDeps } from "../../run-projection.js";
import type { ToolCall } from "../contract.js";

// What a recruiting tool reads about its call, from records only: the run row (Pi's operation),
// the thread and the message the run took in. These replace the executor closure's `run`,
// `thread`, `recruitingSourceMessageId`, `currentTurnMessage` and `turnLanguage` (executor.ts
// applyToolNow), so any worker can run any call (all state is in Postgres).

/**
 * The worker-level services the recruiting catalog calls: the existing domain modules' own
 * dependencies, filled once by the composition root. No per-session state.
 */
export interface RecruitingToolDeps {
  prisma: PrismaClient;
  artifacts?: ArtifactStore;
  connector?: Pick<ConnectorProvider, "execute" | "resolveCall">;
  events: RunProjectionDeps["events"];
  /** Schedules the follow-up of a people search still working when its call returns. */
  jobs?: Pick<JobPublisher, "enqueue">;
  /** The judge (P3): for people saved before a role's requirements existed, and re-checks. */
  judge?: Parameters<typeof checkUnjudgedPeople>[0];
  profileReader?: PageReader;
  /** Web app origin, for links to a role's Results. */
  webOrigin?: string;
  /**
   * The adapter context of a call (its connected accounts), built by the runner host from the
   * same records the executor used. Without it a call gets the ids and Pi's abort signal only.
   */
  adapterContext?(call: ToolCall): Promise<AdapterContext>;
}

export interface RecruitingTurn {
  run: {
    id: string;
    spaceId: string;
    userId: string;
    threadId: string;
    botId: string;
    trigger: string;
    sourceMessageId: string | null;
  };
  thread: { id: string; groupId: string | null; activeRecruitingRoleId: string | null };
  actor: { spaceId: string; userId: string; email: string; isDeploymentOwner: boolean };
  /** The person's message the run took in, when it is one. */
  turnMessage?: {
    id: string;
    role: string;
    botId: string | null;
    runId: string | null;
    blocks: MessageBlock[];
  };
  context: AdapterContext;
  /** Kruit's account-wide conversation above the role teams. */
  accountWide: boolean;
}

/** The call's run, thread and source message, each scoped by the call's own ids. */
export async function loadTurn(deps: RecruitingToolDeps, call: ToolCall): Promise<RecruitingTurn> {
  const { scope } = call;
  const [run, thread] = await Promise.all([
    deps.prisma.run.findFirst({
      where: {
        id: call.operationId,
        spaceId: scope.spaceId,
        userId: scope.userId,
        threadId: scope.threadId,
        botId: scope.botId,
      },
      select: {
        id: true,
        spaceId: true,
        userId: true,
        threadId: true,
        botId: true,
        trigger: true,
        sourceMessageId: true,
      },
    }),
    deps.prisma.thread.findFirst({
      where: { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId },
      select: { id: true, groupId: true, activeRecruitingRoleId: true },
    }),
  ]);
  if (!run || !thread) throw new Error("This call's run or conversation is not in this account.");
  const source = run.sourceMessageId
    ? await deps.prisma.message.findFirst({
        where: { id: run.sourceMessageId, threadId: thread.id },
        select: { id: true, role: true, botId: true, runId: true, blocks: true },
      })
    : null;
  const accountWide = thread.groupId?.startsWith("recruiting-global-") === true;
  const context: AdapterContext = deps.adapterContext
    ? await deps.adapterContext(call)
    : {
        operationId: run.id,
        traceId: run.id,
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        runId: run.id,
        accountWideConversation: accountWide,
        signal: call.signal,
      };
  return {
    run,
    thread,
    actor: { spaceId: run.spaceId, userId: run.userId, email: "", isDeploymentOwner: false },
    ...(source?.role === "user"
      ? { turnMessage: { ...source, blocks: source.blocks as MessageBlock[] } }
      : {}),
    context,
    accountWide,
  };
}

/** The language of the recruiter's screen, which words the product writes itself follow. */
export async function turnLanguage(
  deps: RecruitingToolDeps,
  turn: RecruitingTurn,
): Promise<ReplyLanguage> {
  const screen = screenLanguage(
    (turn.turnMessage?.blocks ?? []).flatMap((block) =>
      block.kind === "text" && block.uiLocale ? [block.uiLocale] : [],
    )[0],
  );
  return (
    screen ??
    (await recruiterScreenLanguage(deps.prisma, {
      spaceId: turn.run.spaceId,
      userId: turn.run.userId,
    }).catch(() => undefined)) ??
    "en"
  );
}

/** The first text of the person's message the run took in. */
export function turnText(turn: RecruitingTurn): string | undefined {
  return (turn.turnMessage?.blocks ?? []).flatMap((block) =>
    block.kind === "text" && block.text.trim() ? [block.text] : [],
  )[0];
}
