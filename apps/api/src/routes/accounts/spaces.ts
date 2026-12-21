// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { toComputerRef } from "@rakazo/adapters";
import type { Bot, SidebarBotState } from "@rakazo/contracts";
import { listRoutinesDto } from "@rakazo/db";
import { ensurePlatformServices, upgradeRecruitingWorkspace } from "@rakazo/domain/roles";
import { CannotDeleteDefaultSpaceError, CannotDeleteLastSpaceError, CannotDeleteSpaceAsNonOwnerError, CannotRenameSpaceAsNonOwnerError, claimEmptySpaceDeletionForMember, createSpaceForMember, deleteEmptySpaceForMember, InvalidSpaceNameError, releaseSpaceDeletionClaim, renameSpaceForMember, renewSpaceDeletionClaim, SPACE_DELETION_CLAIM_TIMEOUT_MS, SpaceDeletionInProgressError, SpaceLimitError, SpaceNotEmptyError, SpaceNotFoundError } from "@rakazo/domain/conversations";
import { seesOperatorSpend } from "@rakazo/domain/billing";
import { getLogger } from "@rakazo/logging";
import { prewarmTeamComputer } from "../../prewarm.js";
import { projectRecruitingApprovalFiles } from "../../thread-message-pages.js";
import { resolveThreadTarget, threadSnapshot } from "../../thread-target.js";

export function accounts_spacesRoutes(host: any) {
  const { deps, authed, ownerOnly, repos, groupRepos, ownProfile, connectionContext, spaceTeardownTimeoutMs, sidebarGroupState, sidebarBotState, spaceNavigationDto, meDto , HEARTBEAT_MS, ROSTER_REREAD_MS, SESSION_RECHECK_MS } = host;
  return {
    spaces: {
      list: authed.spaces.list.handler(async ({ context, input }) =>
        spaceNavigationDto(deps, context.actor, repos, groupRepos, input?.offset ?? 0),
      ),
      subscribe: authed.spaces.subscribe.handler(async function* ({ context }) {
        // Signals are hints only: every wake re-reads the actor-scoped roster (bots and roles,
        // each with its latest run, unread and preview) and yields just the rows whose state
        // changed. The first wake replays every row, which is the durable catch-up a reconnecting
        // client needs. A recruiting data change (sent by the tables' own trigger) is passed on,
        // followed by the role rows it changed (their people shown and running search).
        // `since` is accepted for the client contract but not used to trim that replay; a roster
        // is tens of rows, and bot.updatedAt does not move on run or unread changes.
        const follow = deps.events.followSidebar(context.actor, context.signal);
        const known = new Map<string, string>();
        // A recruiting change names its role, so only that role's row is read again: a search
        // writes about once a second, and re-reading every role per write is most of a busy
        // account's database time.
        const changed = async (roleIds?: string[]): Promise<SidebarBotState[]> => {
          const frames: SidebarBotState[] = [];
          const updatedAt = new Date().toISOString();
          const [bots, groups] = await Promise.all([
            roleIds ? [] : repos.listBots(context.actor),
            groupRepos.listGroups(context.actor, roleIds ? { roleIds } : { limit: 200 }),
          ]);
          for (const frame of [
            ...bots.map((bot) => sidebarBotState(bot, updatedAt)),
            ...groups.map((group) => sidebarGroupState(group, updatedAt)),
          ]) {
            const key = frame.botId ?? `group:${frame.groupId}`;
            const fingerprint = JSON.stringify({ ...frame, updatedAt: undefined });
            if (known.get(key) === fingerprint) continue;
            known.set(key, fingerprint);
            frames.push(frame);
          }
          return frames;
        };
        let pending:
          | Promise<IteratorResult<Awaited<ReturnType<typeof follow.next>>["value"]>>
          | undefined;
        // Roster rows are re-read beside the hints, never in front of them: a change frame
        // (which may carry the saved person) goes out the moment it arrives, and the roles it
        // names are read together at most once a second, the way a debounced invalidation does.
        const dueRoles = new Set<string>();
        let dueAll = false;
        let roster: Promise<SidebarBotState[]> | undefined;
        let rosterAt = Number.NEGATIVE_INFINITY;
        const startRoster = () => {
          if (roster || (!dueAll && dueRoles.size === 0)) return;
          if (!dueAll && Date.now() - rosterAt < ROSTER_REREAD_MS) return;
          const roleIds = dueAll ? undefined : [...dueRoles];
          dueAll = false;
          dueRoles.clear();
          rosterAt = Date.now();
          roster = changed(roleIds);
        };
        let authorizedAt = Date.now();
        const assertStillAuthorized = async () => {
          if (!context.stillAuthorized || Date.now() - authorizedAt < SESSION_RECHECK_MS) return;
          if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
          authorizedAt = Date.now();
        };
        try {
          while (!context.signal?.aborted) {
            pending ??= follow.next();
            startRoster();
            const waiting = !roster && dueRoles.size > 0;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = await Promise.race([
              pending.then((result) => ({ hint: result })),
              ...(roster ? [roster.then((frames) => ({ frames }))] : []),
              new Promise<"silent" | "due">((resolve) => {
                timer = waiting
                  ? setTimeout(() => resolve("due"), rosterAt + ROSTER_REREAD_MS - Date.now())
                  : setTimeout(() => resolve("silent"), HEARTBEAT_MS);
              }),
            ]).finally(() => clearTimeout(timer));
            await assertStillAuthorized();
            if (next === "due") continue;
            if (next === "silent") {
              yield { updatedAt: new Date().toISOString() };
              continue;
            }
            if ("frames" in next) {
              roster = undefined;
              for (const frame of next.frames) yield frame;
              continue;
            }
            pending = undefined;
            if (next.hint.done) return;
            const hint = next.hint.value;
            if (hint && !hint.botId && hint.type === "recruiting.changed") {
              yield {
                recruiting: {
                  roleId: hint.roleId ?? null,
                  table: hint.table ?? null,
                  candidateKey: hint.candidateKey ?? null,
                  person: hint.person ?? null,
                },
                updatedAt: new Date().toISOString(),
              };
              if (hint.roleId) dueRoles.add(hint.roleId);
              continue;
            }
            dueAll = true;
          }
        } finally {
          void follow.return(undefined).catch(() => {});
        }
      }),
      create: ownerOnly.spaces.create.handler(async ({ context, input }) => {
        let space: { id: string; name: string };
        try {
          space = await (
            deps.createSpaceForMember ?? ((input) => createSpaceForMember(deps.prisma, input))
          )({
            currentSpaceId: context.actor.spaceId,
            userId: context.actor.userId,
            name: input.name,
          });
        } catch (error) {
          if (error instanceof SpaceLimitError || error instanceof InvalidSpaceNameError) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        }
        return {
          id: space.id,
          name: space.name,
          isDefault: false,
          hasContent: false,
          canRename: true,
          canDelete: true,
          bots: [],
          groups: [],
          externalConversations: [],
          botSections: [],
        };
      }),
      rename: ownerOnly.spaces.rename.handler(async ({ context, input }) => {
        try {
          return await renameSpaceForMember(deps.prisma, {
            currentSpaceId: context.actor.spaceId,
            userId: context.actor.userId,
            spaceId: input.spaceId,
            name: input.name,
          });
        } catch (error) {
          if (error instanceof SpaceNotFoundError) {
            throw new ORPCError("NOT_FOUND", { message: error.message });
          }
          if (error instanceof CannotRenameSpaceAsNonOwnerError) {
            throw new ORPCError("FORBIDDEN", { message: error.message });
          }
          if (error instanceof InvalidSpaceNameError) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          if (error instanceof SpaceDeletionInProgressError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        }
      }),
      remove: ownerOnly.spaces.remove.handler(async ({ context, input }) => {
        let claimId: string | null = null;
        let claimActive = false;
        let claimHealthy = true;
        let claimReleasable = false;
        let claimRenewal: ReturnType<typeof setInterval> | null = null;
        const deleteInput = {
          currentSpaceId: context.actor.spaceId,
          userId: context.actor.userId,
          spaceId: input.spaceId,
        };
        try {
          // Claim emptiness before external teardown. Bot and group creation
          // take the same lifecycle lock and reject the Space until deletion
          // finishes or this claim is released.
          const claim = await claimEmptySpaceDeletionForMember(deps.prisma, deleteInput);
          claimId = claim.claimId;
          claimActive = true;
          // A recovered worker can safely finish deletion, but cannot know
          // whether the previous worker still has provider teardown in flight.
          // Keep the Space claimed on failure so content cannot reuse it.
          claimReleasable = !claim.recovered;
          const claimedInput = { ...deleteInput, claimId };
          const assertClaim = async () => {
            if (!claimHealthy) throw new SpaceDeletionInProgressError();
            try {
              const renewed = await renewSpaceDeletionClaim(deps.prisma, claimedInput);
              if (!renewed) {
                claimHealthy = false;
                claimReleasable = false;
                throw new SpaceDeletionInProgressError();
              }
            } catch (error) {
              claimHealthy = false;
              claimReleasable = false;
              throw error;
            }
          };
          claimRenewal = setInterval(() => {
            void assertClaim().catch((renewalError) => {
              if (claimActive) {
                getLogger().error("space deletion claim renewal failed", renewalError);
              }
            });
          }, SPACE_DELETION_CLAIM_TIMEOUT_MS / 5);
          const adapterContext = connectionContext(context.actor, "spaces.remove", context.signal);
          for (const computer of claim.computers) {
            await assertClaim();
            // Provider errors are ambiguous: teardown may have reached the
            // remote service. From this point, only successful deletion may
            // unblock content creation; a stale recovery must finish it.
            claimReleasable = false;
            let teardownTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                deps.sandbox.destroy(toComputerRef(computer), {
                  ...adapterContext,
                  botId: computer.homeKey,
                }),
                new Promise<never>((_, reject) => {
                  teardownTimer = setTimeout(() => {
                    // Stop renewal so the claim goes stale and a later
                    // worker can recover; never release after teardown
                    // started, since the hung destroy may still complete.
                    claimHealthy = false;
                    claimReleasable = false;
                    reject(new Error("Space sandbox teardown timed out"));
                  }, spaceTeardownTimeoutMs());
                }),
              ]);
            } finally {
              if (teardownTimer !== undefined) clearTimeout(teardownTimer);
            }
            // Never clear a provider handle after this worker loses its claim.
            await assertClaim();
            await deps.prisma.computer.updateMany({
              where: {
                spaceId: input.spaceId,
                homeKey: computer.homeKey,
                providerRef: computer.providerRef,
                space: { deletionClaimId: claimId },
              },
              data: { state: "stopped", providerRef: null },
            });
          }
          await assertClaim();
          claimActive = false;
          if (claimRenewal) {
            clearInterval(claimRenewal);
            claimRenewal = null;
          }
          const fallback = await deleteEmptySpaceForMember(deps.prisma, claimedInput);
          return { ok: true as const, activeSpaceId: fallback.id };
        } catch (error) {
          if (context.signal?.aborted) claimReleasable = false;
          if (claimId && claimReleasable) {
            await releaseSpaceDeletionClaim(deps.prisma, { ...deleteInput, claimId }).catch(
              (releaseError) => {
                getLogger().error("space deletion claim release failed", releaseError);
              },
            );
          }
          if (error instanceof SpaceNotFoundError) {
            throw new ORPCError("NOT_FOUND", { message: error.message });
          }
          if (error instanceof CannotDeleteSpaceAsNonOwnerError) {
            throw new ORPCError("FORBIDDEN", { message: error.message });
          }
          if (error instanceof SpaceDeletionInProgressError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          if (
            error instanceof CannotDeleteDefaultSpaceError ||
            error instanceof CannotDeleteLastSpaceError ||
            error instanceof SpaceNotEmptyError
          ) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        } finally {
          claimActive = false;
          if (claimRenewal) clearInterval(claimRenewal);
        }
      }),
    },
    bootstrap: authed.bootstrap.handler(async ({ context, input }) => {
      const actor = context.actor;
      if (!input.offset)
        await upgradeRecruitingWorkspace(deps.prisma, actor, {
          sandboxKind: deps.env.sandboxProvider,
          firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
          jobs: deps.jobs,
        });
      const [me, navigation, archivedBots, archivedGroups, groupThread, active, isAdmin] =
        await Promise.all([
          meDto(deps, actor, ownProfile),
          spaceNavigationDto(
            deps,
            actor,
            repos,
            groupRepos,
            input.offset ?? 0,
            input.deferRoleProgress,
          ),
          input.activeOnly
            ? []
            : repos.listBots(actor, { archived: true, limit: 200, offset: input.offset ?? 0 }),
          input.activeOnly
            ? []
            : groupRepos.listGroups(actor, {
                archived: true,
                limit: 200,
                offset: input.offset ?? 0,
              }),
          // The open chat comes with the first page only; later navigation pages discard it.
          input.groupId && !input.offset
            ? resolveThreadTarget(deps.prisma, actor, { groupId: input.groupId }).then((target) =>
                threadSnapshot(deps, target),
              )
            : Promise.resolve(null),
          input.botId && !input.groupId
            ? deps.prisma.bot.findFirst({
                where: {
                  id: input.botId,
                  userId: actor.userId,
                  spaceId: actor.spaceId,
                  archivedAt: null,
                },
              })
            : Promise.resolve(null),
          // WeKruit staff open the admin view; later navigation pages discard it.
          input.offset ? false : seesOperatorSpend(deps.prisma, actor.userId).catch(() => false),
        ]);
      const { bots, groups, botSections } = navigation.current;
      const [thread, routines] = input.groupId
        ? [groupThread, []]
        : active
          ? await Promise.all([
              input.offset
                ? null
                : resolveThreadTarget(deps.prisma, actor, { botId: active.id }).then((target) =>
                    threadSnapshot(deps, target),
                  ),
              listRoutinesDto(deps.prisma, actor, { botId: active.id, offset: input.offset ?? 0 }),
            ])
          : [null, []];
      const result = {
        ...(input.deferRoleProgress && groups.length ? { roleProgressDeferred: true } : {}),
        me: isAdmin ? { ...me, isAdmin } : me,
        bots,
        groups,
        botSections,
        archivedBots,
        archivedGroups,
        thread: thread
          ? {
              ...thread,
              messages: await projectRecruitingApprovalFiles(
                deps.prisma,
                actor,
                thread.threadId,
                thread.messages,
              ),
            }
          : null,
        routines,
        spaces: navigation.spaces,
        nextOffset:
          navigation.nextOffset !== null ||
          archivedBots.length === 200 ||
          archivedGroups.length === 200 ||
          routines.length === 200
            ? (input.offset ?? 0) + 200
            : null,
      };
      // Additive setup for older crews runs in the background: it changes no field this returns,
      // takes about 30 sequential reads, and a failure must not block sign-in.
      if (!input.offset)
        void ensurePlatformServices(deps.prisma, actor, deps.jobs).catch((error: unknown) =>
          getLogger().error("platform service setup failed", error),
        );
      // Fire-and-forget: wake a paused Team Computer so the first run skips the ~5 s wake.
      if (!input.offset) void prewarmTeamComputer(deps, actor).catch(() => undefined);
      return result;
    }),
  };
}
