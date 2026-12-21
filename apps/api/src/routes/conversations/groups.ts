// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { cancelComputerRunWork, screenLeaseIdForRun, stopRuns, toComputerRef } from "@rakazo/adapters";
import { IsolationError } from "@rakazo/db";
import { getRecruitingGroupLinks, recruitingCrmConversationId } from "@rakazo/domain/roles";
import { getLogger } from "@rakazo/logging";
import { loadMessagePage, projectRecruitingApprovalFiles } from "../../thread-message-pages.js";

export function conversations_groupsRoutes(host: any) {
  const { deps, authed, groupRepos, openCrmRoleWorkspace, THREAD_MESSAGE_PAGE_SIZE, computerContext, mapSpaceLifecycleError, duplicateBotName } = host;
  return {
    groups: {
      create: authed.groups.create.handler(async ({ context, input }) => {
        try {
          if (input.crmRoleReference) {
            const reference = input.crmRoleReference;
            const sameRole = (value: typeof reference | undefined) =>
              value &&
              value.sourceId === reference.sourceId &&
              value.organizationId === reference.organizationId &&
              value.crmRoleId === reference.crmRoleId;
            const groups = await groupRepos.listGroups(context.actor);
            const existing =
              groups.find((group) => sameRole(group.crmRoleReference)) ??
              groups.find(
                (group) => group.id === recruitingCrmConversationId(context.actor, reference),
              );
            const opened = await openCrmRoleWorkspace(
              context,
              reference,
              existing ? { groupId: existing.id } : { botId: input.botIds[0]! },
              input.botIds,
            );
            return groupRepos.mapGroup(
              context.actor,
              await groupRepos.getGroup(context.actor, opened.groupId),
            );
          }
          return await groupRepos.createGroup(context.actor, input);
        } catch (error) {
          throw mapSpaceLifecycleError(error);
        }
      }),
      page: authed.groups.page.handler(async ({ context, input }) => {
        const limit = input.limit ?? 200;
        if (input.rolesOnly) {
          const links = await getRecruitingGroupLinks(deps.prisma, context.actor, {
            archived: input.archived,
          });
          const next = input.offset + limit;
          const ids = [...links.keys()].slice(input.offset, next);
          const items = ids.length
            ? await groupRepos.listGroups(context.actor, { archived: input.archived, ids })
            : [];
          return { items, nextOffset: next < links.size ? next : null, total: links.size };
        }
        const [items, total] = await Promise.all([
          groupRepos.listGroups(context.actor, { ...input, limit }),
          deps.prisma.chatGroup.count({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              archivedAt: input.archived ? { not: null } : null,
            },
          }),
        ]);
        // Some persisted groups have fewer than two active members and are filtered out.
        // Advance by database rows, not returned rows, so a sparse page is not the last page.
        const next = input.offset + limit;
        return { items, nextOffset: next < total ? next : null, total };
      }),
      list: authed.groups.list.handler(async ({ context }) =>
        groupRepos.listGroups(context.actor, { limit: 200 }),
      ),
      listArchived: authed.groups.listArchived.handler(async ({ context }) =>
        groupRepos.listGroups(context.actor, { archived: true, limit: 200 }),
      ),
      get: authed.groups.get.handler(async ({ context, input }) => {
        const group = await groupRepos.getGroup(context.actor, input.groupId);
        const page = await loadMessagePage(
          deps.prisma,
          group.thread!.id,
          undefined,
          THREAD_MESSAGE_PAGE_SIZE,
        );
        return {
          ...(await groupRepos.mapGroup(context.actor, group)),
          messages: await projectRecruitingApprovalFiles(
            deps.prisma,
            context.actor,
            group.thread!.id,
            page.messages,
          ),
        };
      }),
      duplicate: authed.groups.duplicate.handler(async ({ context, input }) => {
        const source = await groupRepos.getGroup(context.actor, input.groupId);
        // Kruit is the one account-wide conversation; a copy would act as a new role's team and
        // open a role, and its intake and search, from the first message.
        if (source.id.startsWith("recruiting-global-"))
          throw new ORPCError("BAD_REQUEST", { message: "Kruit can't be duplicated" });
        // A copy of a role's conversation is a new role's, opened with its own role.
        const role = await deps.prisma.thread.findFirst({
          where: { groupId: source.id, activeRecruitingRoleId: { not: null } },
          select: { id: true },
        });
        try {
          return await groupRepos.createGroup(context.actor, {
            name: duplicateBotName(source.name),
            botIds: source.members.map((member) => member.bot.id),
            ...(role ? { role: true } : {}),
          });
        } catch (error) {
          throw mapSpaceLifecycleError(error);
        }
      }),
      update: authed.groups.update.handler(async ({ context, input }) => {
        if (input.sectionId) {
          const section = await deps.prisma.botSection.findFirst({
            where: {
              id: input.sectionId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            },
            select: { id: true },
          });
          if (!section) throw new IsolationError();
        }
        if (input.botIds) {
          // A bot taken out of the group is stopped there through its session, as Stop does.
          const kept = new Set(input.botIds);
          const members = await deps.prisma.chatGroupMember.findMany({
            where: { groupId: input.groupId },
            select: { botId: true },
          });
          const removed = members.map((member) => member.botId).filter((id) => !kept.has(id));
          if (removed.length)
            await stopRuns(
              deps,
              {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                thread: { groupId: input.groupId },
                botId: { in: removed },
              },
              context.actor,
              { untilEnded: true },
            );
        }
        const updated = await groupRepos.updateGroup(context.actor, input);
        return updated.group;
      }),
      archive: authed.groups.archive.handler(async ({ context, input }) => {
        // The group's runs stop through their sessions first, as Stop does.
        await stopRuns(
          deps,
          {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            thread: { groupId: input.groupId },
          },
          context.actor,
          { untilEnded: true },
        );
        const archived = await groupRepos.archiveGroup(context.actor, input.groupId);
        await Promise.all(
          archived.computers.map(async (computer) => {
            if (!computer.providerRef) return;
            const adapterContext = {
              operationId: "stop",
              traceId: "stop",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              botId: computer.botId,
              runId: computer.runId,
              screenLeaseId: screenLeaseIdForRun(
                { runId: computer.runId, fence: computer.fence },
                computer.runId,
              ),
              cancelRunWork: true,
              signal: new AbortController().signal,
            };
            const ref = toComputerRef(computer);
            await cancelComputerRunWork(
              deps.sandbox,
              ref,
              computer.id,
              computer.runId,
              adapterContext,
            );
            await deps.sandbox.releaseScreen?.(ref, adapterContext).catch(() => undefined);
          }),
        );
        // Expire the leases only after teardown: while they were live, no other run could claim
        // these screens.
        await groupRepos.releaseArchivedRunLeases(archived.cancelledRunIds);
        return { ok: true as const };
      }),
      restore: authed.groups.restore.handler(async ({ context, input }) => {
        await groupRepos.restoreGroup(context.actor, input.groupId);
        return { ok: true as const };
      }),
      remove: authed.groups.remove.handler(async ({ context, input }) => {
        const removed = await groupRepos.removeGroup(context.actor, input.groupId);
        const cleanup = await Promise.allSettled(
          removed.artifactStorageKeys.map((storageKey) =>
            deps.artifacts.remove(
              storageKey,
              computerContext(context.actor, removed.contextBotId, `group-remove:${input.groupId}`),
            ),
          ),
        );
        for (const result of cleanup) {
          if (result.status === "rejected")
            getLogger().error("group artifact cleanup", result.reason);
        }
        return { ok: true as const };
      }),
    },
  };
}
