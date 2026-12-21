import {
  MessageBlock,
  RecruitingCandidatesToolInputSchema,
  RecruitingCandidateSubsetResultSchema,
  roleChatPath,
} from "@rakazo/contracts";
import { isAutomationRunTrigger } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { RecruiterListItem } from "@rakazo/adapters/modules/recruiting/candidates/candidates-tool";
import {
  executeRecruitingCandidatesTool,
  peopleToShow,
} from "@rakazo/adapters/modules/recruiting/candidates/candidates-tool";
import {
  personLinkBlocks,
  roleLinkBlocks,
  rolePageBlocks,
  rolePagesOpened,
} from "@rakazo/adapters/modules/recruiting/roles/role-links";
import { requestCounts } from "@rakazo/adapters/modules/recruiting/search/round-check";
import { recruitingRoundListText } from "@rakazo/adapters/modules/turn-end-guard";
import { attachWorkspaceFileToThread } from "@rakazo/adapters/modules/thread-artifacts";
import { publishMessage } from "../../runtime/run-projection.js";
import { isUniqueViolation } from "../builtin/define.js";
import type { ActionToolDefinition, ToolCall, ToolOutput } from "../../../tools/_kit/contract.js";
import { accountCandidates, tool } from "../../../tools/recruiting_candidates/index.js";
import { recruitingToolText } from "./definition.js";
import { recruitingToolError } from "../../../tools/errors.js";
import type { RecruitingToolDeps, RecruitingTurn } from "./turn.js";
import { loadTurn, turnLanguage } from "./turn.js";

/** People Kruit lists from a role when the recruiter named no number (executor.ts). */
const SHOWN_ROLE_PEOPLE = 10;
/** Runs whose listing state is kept; a run lists from one worker, so this bounds memory only. */
const LISTING_RUNS = 500;

/**
 * What one run already listed in Kruit's chat: a later page never lists those people again, and
 * pages keep the first page's order. The executor kept these in its run closure; here they are a
 * lookup by the run's operation id.
 */
interface RunListing {
  listed: Set<string>;
  sort?: string;
}

/** recruiting_candidates: the executor's case (applyToolNow, `showGlobalRolePeople`), moved. */
export function candidatesTool(
  deps: RecruitingToolDeps,
  recheck?: (
    call: ToolCall,
    candidateKeys: string[],
    evidence?: string,
    preferencesOnly?: true,
  ) => Promise<ToolOutput>,
  accountWide = false,
): ActionToolDefinition {
  const definition = accountWide ? accountCandidates : tool;
  const name = definition.name;
  const listings = new Map<string, RunListing>();
  const listingOf = (operationId: string) => {
    let listing = listings.get(operationId);
    if (!listing) {
      listing = { listed: new Set() };
      listings.set(operationId, listing);
      if (listings.size > LISTING_RUNS) listings.delete(listings.keys().next().value as string);
    }
    return listing;
  };

  /** The open job this conversation gave a named role, as facts (Workloop job_list). */
  const openJob = async (turn: RecruitingTurn, roleId: string) => {
    const role = await deps.prisma.recruitingRole.findFirst({
      where: { id: roleId, spaceId: turn.run.spaceId, userId: turn.run.userId },
      select: { sourceThreadId: true },
    });
    const job = role
      ? await deps.prisma.childJob.findFirst({
          where: {
            parentThreadId: turn.thread.id,
            childThreadId: role.sourceThreadId,
            endedAt: null,
          },
          orderBy: { createdAt: "desc" },
          select: { id: true, status: true, createdAt: true },
        })
      : null;
    return job ? { id: job.id, status: job.status, startedAt: job.createdAt.toISOString() } : null;
  };

  // A plain list of one role's people in Kruit's conversation. A name or profile lookup finds one
  // person; it is not a list to show.
  const isGlobalList = (turn: RecruitingTurn, args: Record<string, unknown>) =>
    turn.accountWide &&
    args.operation === "list" &&
    typeof args.roleId === "string" &&
    args.query === undefined;

  // Kruit lists a role's people with the same lines a role team's round uses.
  const showRolePeople = async (
    turn: RecruitingTurn,
    listing: RunListing,
    args: Record<string, unknown>,
    result: unknown,
  ): Promise<object | undefined> => {
    const page = result as { items?: Array<{ candidateKey?: unknown }>; total?: unknown } | null;
    const items = page?.items;
    if (
      !isGlobalList(turn, args) ||
      typeof args.roleId !== "string" ||
      !items?.length ||
      // A delegated result waking Kruit is not the recruiter asking for people.
      turn.run.trigger === "bot_message"
    )
      return undefined;
    // The agent says when a page is for the recruiter.
    if (args.show !== true) return undefined;
    const role = await deps.prisma.recruitingRole.findFirst({
      where: { id: args.roleId, spaceId: turn.run.spaceId, userId: turn.run.userId },
      select: { title: true, sourceThreadId: true },
    });
    if (!role) return undefined;
    const size = typeof args.limit === "number" ? args.limit : SHOWN_ROLE_PEOPLE;
    const { shown, inRounds } = peopleToShow(items as Array<RecruiterListItem>, {
      size,
      listed: listing.listed,
    });
    const leftOut = inRounds
      ? {
          leftOutAsShownInRounds: `${inRounds} on this page were already shown in a round and are left out; everyone listed is new to the recruiter.`,
        }
      : {};
    if (!shown.length)
      return {
        ...leftOut,
        shownInChat: items.some(
          (item) => typeof item.candidateKey === "string" && listing.listed.has(item.candidateKey),
        )
          ? "Everyone left on this page is already listed in chat above in this reply."
          : "Nobody on this page is left to show: the recruiter already saw them in a round, turned them down, or they live too far.",
      };
    const first =
      typeof args.page === "number" && args.cursor === undefined
        ? (args.page - 1) * size + 1
        : undefined;
    const total = typeof page?.total === "number" ? page.total : undefined;
    // Where this page sits; no total of saved people: the one count is the people shown (P5).
    const range =
      first !== undefined
        ? ` · ${first}–${first + shown.length - 1}`
        : total !== undefined && total > shown.length
          ? ` · 1–${shown.length}`
          : "";
    const text = await recruitingRoundListText(deps.prisma, {
      chinese: (await turnLanguage(deps, turn)) === "zh",
      threadId: role.sourceThreadId,
      spaceId: turn.run.spaceId,
      roleId: args.roleId,
      candidateKeys: shown.flatMap((item) =>
        typeof item.candidateKey === "string" ? [item.candidateKey] : [],
      ),
      knownOnly: true,
      heading: `${role.title}${range}:`,
      firstNumber: first ?? 1,
    });
    if (!text) return undefined;
    await publishMessage(deps, turn.run, "bot", [{ kind: "text", text }]);
    for (const item of shown)
      if (typeof item.candidateKey === "string") listing.listed.add(item.candidateKey);
    const start = first ?? 1;
    return {
      ...(result as object),
      ...leftOut,
      ...(shown.length < size && total !== undefined && total > items.length
        ? {
            fewerThanAsked: `Only ${shown.length} of the ${size} asked for are listed; ${size - shown.length} more continue from this result's nextCursor.`,
          }
        : {}),
      shownInChat: `People ${start}–${start + shown.length - 1} are already listed in chat above, exactly as the role team lists them.`,
    };
  };

  return {
    name,
    ...recruitingToolText(definition),
    family: "recruiting",
    // A page shown to the recruiter is posted into the chat, so a crash never replays it.
    effect: "internal",
    async run(args, call) {
      try {
        if (!deps.artifacts) throw new Error("Recruiting candidates require artifact storage");
        const turn = await loadTurn(deps, call);
        const listing = listingOf(call.operationId);
        // Kruit reads and shows a role's people one page at a time, never the whole pool, and
        // pages keep one order.
        const globalList = isGlobalList(turn, args);
        // A brief read only for Kruit's own answer covers the whole role (one short line each).
        const pagedForRecruiter = globalList && !(args.brief === true && args.show !== true);
        const callArgs = {
          ...args,
          ...(pagedForRecruiter && (typeof args.limit !== "number" || args.limit > SHOWN_ROLE_PEOPLE)
            ? { limit: SHOWN_ROLE_PEOPLE }
            : {}),
          ...(globalList && args.sort === undefined && listing.sort ? { sort: listing.sort } : {}),
        };
        if (globalList && typeof callArgs.sort === "string") listing.sort = callArgs.sort;
        // Cards that open named people at a tab, or roles at a page, posted in this conversation
        // like role cards.
        if (args.operation === "open" || args.operation === "open_page") {
          const input = RecruitingCandidatesToolInputSchema.parse(args);
          if (input.operation !== "open" && input.operation !== "open_page")
            throw new Error("Unexpected operation");
          const pages =
            input.operation === "open_page"
              ? await rolePageBlocks(deps.prisma, turn.actor, input.items)
              : undefined;
          const cards =
            input.operation === "open"
              ? await personLinkBlocks(deps.prisma, turn.actor, input.items)
              : pages!;
          const nonce = `person-cards:${turn.run.id}:${call.invocationId}`;
          if (cards.length)
            try {
              await publishMessage(deps, turn.run, "bot", cards, undefined, nonce);
            } catch (error) {
              if (!isUniqueViolation(error)) throw error;
            }
          const shown = {
            shown: cards.length,
            notShown: input.items.length - cards.length,
            ...(pages ? { opened: rolePagesOpened(pages, deps.webOrigin) } : {}),
          };
          return { details: shown, content: [{ type: "text", text: JSON.stringify(shown) }] };
        }
        const result = await executeRecruitingCandidatesTool(
          {
            prisma: deps.prisma,
            artifacts: deps.artifacts,
            ...(deps.connector ? { connector: deps.connector } : {}),
            ...(deps.webOrigin ? { webOrigin: deps.webOrigin } : {}),
            ...(recheck
              ? {
                  recheck: (keys: string[], evidence?: string, preferencesOnly?: true) =>
                    recheck(call, keys, evidence, preferencesOnly),
                }
              : {}),
          },
          {
            actor: turn.actor,
            runId: call.operationId,
            threadId: turn.thread.id,
            botId: turn.run.botId,
          },
          callArgs,
          turn.context,
        );
        if (result && "operation" in result && result.operation === "latest_report" && "original" in result) {
          const found = result.original;
          if (found && turn.accountWide && turn.turnMessage && !isAutomationRunTrigger(turn.run.trigger)) {
            const { groupId, roleId, roleRevisionId } = found.references;
            const zh = (await turnLanguage(deps, turn)) === "zh";
            const originals = [
              ...(found.latestPublishedReport ? [{ messageId: found.latestPublishedReport.messageId,
                title: zh ? "岗位已发布的候选人分组" : "Published candidate report" }] : []),
              ...(found.latestRoleReply ? [{ messageId: found.latestRoleReply.messageId,
                title: zh ? "岗位的最新回复" : "Latest reply from the role" }] : []),
            ];
            if (originals.length) {
              const nonce = `role-report:${turn.run.id}:${roleId}:${roleRevisionId}:${originals.map((r) => r.messageId).join(":")}`;
              try {
                await publishMessage(deps, turn.run, "bot", originals.map((original) =>
                  ({ kind: "role_link", groupId, ...original })), undefined, nonce);
              } catch (error) {
                if (!isUniqueViolation(error) || !await deps.prisma.message.findFirst({
                  where: { threadId: turn.thread.id, runId: turn.run.id, clientNonce: nonce },
                  select: { id: true },
                })) throw error;
              }
            }
          }
          return result as ToolOutput;
        }
        // The Contacts page's Export, from chat: the same CSV, posted as a file in this chat.
        if (result && typeof result === "object" && "csv" in result && typeof result.csv === "string") {
          const { csv, fileName, ...exported } = result as { csv: string; fileName?: string } &
            Record<string, unknown>;
          const filePath = fileName ?? "contacts.csv";
          if (!deps.artifacts) throw new Error("Artifact storage unavailable.");
          const file = await attachWorkspaceFileToThread(
            { prisma: deps.prisma, artifacts: deps.artifacts },
            {
              spaceId: turn.run.spaceId,
              userId: turn.run.userId,
              botId: turn.run.botId,
              ...(turn.thread.groupId ? { groupId: turn.thread.groupId } : {}),
              runId: turn.run.id,
              filePath,
              bytes: new TextEncoder().encode(csv),
              operationId: call.invocationId,
            },
          );
          try {
            await publishMessage(deps, turn.run, "bot", [file.block], undefined,
              `contacts-export:${turn.run.id}:${call.invocationId}`);
          } catch (error) {
            if (!isUniqueViolation(error)) throw error;
          }
          return { ...exported, file: filePath, posted: true } as ToolOutput;
        }
        if (
          args.operation === "subset" &&
          args.show === true &&
          turn.turnMessage &&
          !isAutomationRunTrigger(turn.run.trigger)
        ) {
          const subset = RecruitingCandidateSubsetResultSchema.parse(result);
          const groupId =
            turn.thread.activeRecruitingRoleId === subset.roleId
              ? turn.thread.groupId
              : (await roleLinkBlocks(deps.prisma, turn.actor, [subset.roleId]))[0]?.groupId;
          const block = {
            kind: "candidate_subset" as const,
            result: subset,
            ...(groupId ? { groupId } : {}),
          };
          const clientNonce = `candidate-subset:${turn.run.id}:${call.invocationId}`;
          let saved = subset;
          let messageId: string | undefined;
          try {
            const posted = await publishMessage(deps, turn.run, "bot", [block], undefined, clientNonce);
            messageId = posted?.id;
          } catch (error) {
            if (!isUniqueViolation(error)) throw error;
            const original = await deps.prisma.message.findFirst({
              where: {
                threadId: turn.thread.id,
                clientNonce,
                runId: turn.run.id,
                role: "bot",
                botId: turn.run.botId,
              },
              select: { id: true, blocks: true },
            });
            const posted = MessageBlock.array().safeParse(original?.blocks);
            const previous =
              posted.success && posted.data.find((part) => part.kind === "candidate_subset");
            if (!previous || previous.result.roleId !== subset.roleId) throw error;
            saved = previous.result;
            messageId = original?.id;
          }
          if (!messageId || !turn.thread.groupId) return saved;
          const source = {
            surface: turn.thread.activeRecruitingRoleId === saved.roleId ? "role_chat" : "conversation",
            path: roleChatPath(turn.thread.groupId, messageId),
          };
          return {
            details: saved,
            content: [{ type: "text", text: JSON.stringify({ ...saved, source }) }],
          };
        }
        const shown = await showRolePeople(turn, listing, callArgs, result);
        if (shown) return shown as ToolOutput;
        // Asked about earlier roles, Kruit shows each one's card, which opens it in the drawer. A
        // card that could not be posted is said in the result, never a failed read.
        const roleCards =
          args.operation === "roles" &&
          Array.isArray(args.show) &&
          turn.accountWide &&
          turn.run.trigger !== "bot_message"
            ? await roleLinkBlocks(
                deps.prisma,
                { spaceId: turn.run.spaceId, userId: turn.run.userId },
                [...new Set(args.show.filter((id): id is string => typeof id === "string"))],
              )
                .then(async (links) => {
                  if (links.length) await publishMessage(deps, turn.run, "bot", links);
                  return {};
                })
                .catch((error) => {
                  getLogger().warn("recruiting.role_cards.not_posted", { error: String(error) });
                  return { roleCards: "not shown" };
                })
            : {};
        // Asked whether the next round is ready, Kruit sees what the team is doing right now.
        const progress =
          args.operation === "round" && typeof args.roleId === "string" && turn.accountWide
            ? await openJob(turn, args.roleId)
            : null;
        if (progress) return { ...(result as object), openJob: progress } as ToolOutput;
        // A list page carries the role's checked counts.
        const listedRoleId =
          args.operation === "list"
            ? typeof args.roleId === "string"
              ? args.roleId
              : turn.thread.activeRecruitingRoleId
            : null;
        const counts = listedRoleId
          ? await requestCounts(deps.prisma, {
              roleId: listedRoleId,
              userId: turn.run.userId,
              spaceId: turn.run.spaceId,
            }).catch(() => ({}))
          : {};
        // show posts a page only through showRolePeople above; anywhere else the flag posts nothing
        // (round AT solo: a role told the recruiter cards were posted after list with show:true).
        const notPosted =
          args.operation === "list" && args.show === true
            ? {
                posted:
                  "Nothing was posted: show posts an unfiltered page only in Kruit's conversation.",
              }
            : {};
        return { ...(result as object), ...counts, ...roleCards, ...notPosted } as ToolOutput;
      } catch (error) {
        throw recruitingToolError(name, call, args.operation, error);
      }
    },
  };
}
