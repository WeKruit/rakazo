// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { createRoutine, deletePushToken, isScratchpadStatus, listScratchpadItems, mapScratchpadItem, PushSessionEndedError, RoutineUpdateError, removeRoutine, resolveBotWorkspacePath, runRoutineNow, savePushToken, updateRoutine } from "@rakazo/adapters";
import { waitlistApprovedEmail } from "@rakazo/auth";
import type { ExportManifest, Me } from "@rakazo/contracts";
import { approveSignupWaitlist, IsolationError, listAdminOrganizations, listAdminPoolPeople, listRoutinesDto, listSignupWaitlist, mapRoutine, parseComputerMode } from "@rakazo/db";
import { adminLabelOverview, adminLabelSet, freezeAdminLabelSet, saveAdminLabel } from "@rakazo/domain/roles";
import { claimConversationNotification, hasConversationNotificationReservation, recordDesktopActivity } from "@rakazo/domain/conversations";
import { seesOperatorSpend } from "@rakazo/domain/billing";
import { getLogger } from "@rakazo/logging";
import type { createPoolQuery } from "../admin-pool-query.js";
import { groupMemoryDocumentWhere, memoryDocumentScope, memoryDocumentWhere, memoryHistory, requireMemoryBot, requireMemoryGroup, updateMemoryDocument, wakeRoleOnMemoryEdit } from "../memory-revisions.js";
import { listRoutineRuns } from "../routine-runs.js";
import { applyServerUpdate, checkServerUpdate, readServerUpdateStatus } from "../server-update.js";
import { createSharedRoutines } from "../shared-routines.js";
import { loadAllMessages } from "../thread-message-pages.js";

export function settingsRoutes(host: any) {
  const { deps, authed, repos, ownProfile, favicons, companySites, assertRoutineModel, agentSkills, taughtSkills, EXPORT_MESSAGE_PAGE_SIZE, updaterConfig, mapUpdaterError, meDto, exportFile } = host;
  return {
    preferences: {
      update: authed.preferences.update.handler(async ({ context, input }): Promise<Me> => {
        await ownProfile.setAvatar(context.actor, input.avatarStyle);
        return meDto(deps, context.actor, ownProfile);
      }),
    },
    updater: {
      status: authed.updater.status.handler(async ({ context }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        return readServerUpdateStatus(updaterConfig(deps));
      }),
      check: authed.updater.check.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        try {
          return await checkServerUpdate(updaterConfig(deps), input);
        } catch (error) {
          return mapUpdaterError(error);
        }
      }),
      apply: authed.updater.apply.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        try {
          return await applyServerUpdate(updaterConfig(deps), input);
        } catch (error) {
          return mapUpdaterError(error);
        }
      }),
    },
    memory: {
      list: authed.memory.list.handler(async ({ context, input }) => {
        await requireMemoryBot(deps.prisma, context.actor, input.botId);
        await requireMemoryGroup(deps.prisma, context.actor, input.groupId);
        const docs = await deps.prisma.memoryDocument.findMany({
          orderBy: { id: "asc" },
          take: 200,
          skip: input?.offset ?? 0,
          where: input.groupId
            ? // A deleted file keeps its history as an empty revision, so it lists as gone.
              { ...groupMemoryDocumentWhere(context.actor, input.groupId), content: { not: "" } }
            : {
                ...memoryDocumentWhere(context.actor),
                ...(input.botId ? { botId: input.botId } : {}),
                ...(input.scope ? { scope: input.scope } : {}),
              },
        });
        return docs.map((doc) => ({
          id: doc.id,
          scope: memoryDocumentScope(doc.scope).scope,
          botId: doc.botId,
          path: doc.path,
          content: doc.content,
          revision: doc.revision,
          updatedAt: doc.updatedAt.toISOString(),
        }));
      }),
      update: authed.memory.update.handler(({ context, input }) =>
        updateMemoryDocument(deps, context.actor, input, (edit) =>
          wakeRoleOnMemoryEdit(deps, context.actor, edit),
        ),
      ),
      history: authed.memory.history.handler(({ context, input }) =>
        memoryHistory(deps.prisma, context.actor, input.documentId, input.offset ?? 0),
      ),
      exportMarkdown: authed.memory.exportMarkdown.handler(async ({ context, input }) => {
        await requireMemoryBot(deps.prisma, context.actor, input.botId);
        const docs = await deps.prisma.memoryDocument.findMany({
          where: {
            ...memoryDocumentWhere(context.actor),
            ...(input.botId ? { botId: input.botId } : {}),
          },
        });
        return docs.map((d) => `# ${d.path}\n\n${d.content}`).join("\n\n");
      }),
    },
    routines: {
      history: authed.routines.history.handler(async ({ context, input }) =>
        listRoutineRuns(deps.prisma, context.actor, input.routineId, input.before),
      ),
      list: authed.routines.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        if (input.allConversations && input.threadId) throw new ORPCError("BAD_REQUEST");
        return listRoutinesDto(deps.prisma, context.actor, {
          botId: input.botId,
          offset: input.offset ?? 0,
          threadId: input.threadId,
          allConversations: input.allConversations,
        });
      }),
      create: authed.routines.create.handler(async ({ context, input }) => {
        try {
          return mapRoutine(
            await createRoutine(deps, context.actor, input, {
              assertModel: (model) => assertRoutineModel(context.actor, model),
            }),
          );
        } catch (error) {
          if (error instanceof RoutineUpdateError)
            throw new ORPCError(error.code, { message: error.message || undefined });
          throw error;
        }
      }),
      update: authed.routines.update.handler(async ({ context, input }) => {
        try {
          return mapRoutine(
            await updateRoutine(deps, context.actor, input, {
              assertModel: (model) => assertRoutineModel(context.actor, model),
            }),
          );
        } catch (error) {
          if (error instanceof RoutineUpdateError)
            throw new ORPCError(error.code, { message: error.message || undefined });
          throw error;
        }
      }),
      shared: authed.routines.shared.handler(async ({ context }) =>
        createSharedRoutines(deps).list(context.actor),
      ),
      addShared: authed.routines.addShared.handler(async ({ context, input }) =>
        mapRoutine(await createSharedRoutines(deps).add(context.actor, input)),
      ),
      remove: authed.routines.remove.handler(async ({ context, input }) => {
        try {
          await removeRoutine(deps, context.actor, input.routineId);
        } catch (error) {
          if (error instanceof RoutineUpdateError) throw new IsolationError();
          throw error;
        }
        return { ok: true as const };
      }),
      testRun: authed.routines.testRun.handler(async ({ context, input }) => {
        try {
          await runRoutineNow(deps, context.actor, input);
        } catch (error) {
          if (error instanceof RoutineUpdateError) throw new ORPCError(error.code);
          throw error;
        }
        return { ok: true as const };
      }),
    },
    scratchpad: {
      list: authed.scratchpad.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return listScratchpadItems(
          { prisma: deps.prisma },
          {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            status: input.status,
            includeDone: input.includeDone ?? false,
            offset: input.offset ?? 0,
          },
        );
      }),
      create: authed.scratchpad.create.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const row = await deps.prisma.scratchpadItem.create({
          data: {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            userId: context.actor.userId,
            title: input.title.trim(),
            status: input.status,
            notes: input.notes.trim(),
          },
        });
        return mapScratchpadItem(row);
      }),
      update: authed.scratchpad.update.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        if (input.status !== undefined && !isScratchpadStatus(input.status)) {
          throw new ORPCError("BAD_REQUEST", { message: "Invalid scratchpad status." });
        }
        const row = await deps.prisma.scratchpadItem.update({
          where: { id: existing.id },
          data: {
            ...(input.title !== undefined ? { title: input.title.trim() } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.notes !== undefined ? { notes: input.notes.trim() } : {}),
          },
        });
        return mapScratchpadItem(row);
      }),
      remove: authed.scratchpad.remove.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        await deps.prisma.scratchpadItem.delete({ where: { id: existing.id } });
        return { ok: true as const };
      }),
    },
    skills: {
      list: authed.skills.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return taughtSkills.list(context.actor, input.botId, input.offset ?? 0);
      }),
      get: authed.skills.get.handler(async ({ context, input }) =>
        taughtSkills.get(context.actor, input.skillId),
      ),
      start: authed.skills.start.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return taughtSkills.start(context.actor, input.botId, input.goal);
      }),
      appendEvent: authed.skills.appendEvent.handler(async ({ context, input }) =>
        taughtSkills.appendEvent(context.actor, input.skillId, input.event),
      ),
      snapshot: authed.skills.snapshot.handler(async ({ context, input }) =>
        taughtSkills.snapshot(context.actor, input.skillId),
      ),
      stop: authed.skills.stop.handler(async ({ context, input }) =>
        taughtSkills.stop(context.actor, input.skillId),
      ),
      updateDraft: authed.skills.updateDraft.handler(async ({ context, input }) =>
        taughtSkills.updateDraft(context.actor, input.skillId, {
          name: input.name,
          playbook: input.playbook,
        }),
      ),
      save: authed.skills.save.handler(async ({ context, input }) =>
        taughtSkills.save(context.actor, input.skillId, input.name),
      ),
      testRun: authed.skills.testRun.handler(async ({ context, input }) =>
        taughtSkills.testRun(context.actor, input.skillId, input.prompt),
      ),
      remove: authed.skills.remove.handler(async ({ context, input }) =>
        taughtSkills.remove(context.actor, input.skillId),
      ),
    },
    agentSkills: {
      list: authed.agentSkills.list.handler(async ({ context, input }) =>
        agentSkills.list(context.actor, input?.offset ?? 0, input?.threadId),
      ),
      get: authed.agentSkills.get.handler(async ({ context, input }) =>
        agentSkills.get(context.actor, input),
      ),
      create: authed.agentSkills.create.handler(async ({ context, input }) =>
        agentSkills.create(context.actor, input),
      ),
      update: authed.agentSkills.update.handler(async ({ context, input }) =>
        agentSkills.update(context.actor, input),
      ),
      remove: authed.agentSkills.remove.handler(async ({ context, input }) =>
        agentSkills.remove(context.actor, input.skillId, input.expectedRevision),
      ),
    },
    admin: {
      createPoolQuery: authed.admin.createPoolQuery.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        if (!deps.poolQuery) throw new ORPCError("SERVICE_UNAVAILABLE");
        return deps.poolQuery(input, context.signal);
      }),
      poolPeople: authed.admin.poolPeople.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        return listAdminPoolPeople(deps.deploymentOwnerPrisma ?? deps.prisma, input);
      }),
      organizations: authed.admin.organizations.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        return listAdminOrganizations(deps.deploymentOwnerPrisma ?? deps.prisma, input);
      }),
      waitlist: authed.admin.waitlist.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        return listSignupWaitlist(deps.deploymentOwnerPrisma ?? deps.prisma, input);
      }),
      approveWaitlist: authed.admin.approveWaitlist.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        const { entry, approved } = await approveSignupWaitlist(
          deps.deploymentOwnerPrisma ?? deps.prisma,
          input.email,
          context.actor.userId,
        );
        let notified = false;
        if (approved && deps.transactionalEmail) {
          const signUp = new URL("/sign-up", deps.env.webOrigin).href;
          notified = await deps.transactionalEmail
            .send(waitlistApprovedEmail(entry.email, signUp))
            .then(() => true)
            .catch((error: unknown) => {
              getLogger().error("waitlist approval email failed", error);
              return false;
            });
        }
        return { entry, notified };
      }),
      labelOverview: authed.admin.labelOverview.handler(async ({ context }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        return adminLabelOverview(deps.deploymentOwnerPrisma ?? deps.prisma, context.actor.userId);
      }),
      freezeLabelSet: authed.admin.freezeLabelSet.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        const db = deps.deploymentOwnerPrisma ?? deps.prisma;
        const set = await freezeAdminLabelSet(db, context.actor.userId, input.roleId);
        if (!set) throw new ORPCError("NOT_FOUND");
        return set;
      }),
      labelSet: authed.admin.labelSet.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        const db = deps.deploymentOwnerPrisma ?? deps.prisma;
        const set = await adminLabelSet(db, context.actor.userId, input.setId);
        if (!set) throw new ORPCError("NOT_FOUND");
        return set;
      }),
      saveLabel: authed.admin.saveLabel.handler(async ({ context, input }) => {
        if (!(await seesOperatorSpend(deps.prisma, context.actor.userId)))
          throw new ORPCError("FORBIDDEN");
        const db = deps.deploymentOwnerPrisma ?? deps.prisma;
        const saved = await saveAdminLabel(db, context.actor.userId, input);
        if (!saved) throw new ORPCError("NOT_FOUND");
        return saved;
      }),
    },
    export: {
      bot: authed.export.bot.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.thread || !bot.computer) throw new IsolationError();
        const homeKey = bot.computer.homeKey;
        const computerMode = parseComputerMode(bot.computer.scope);
        const exportContext = {
          operationId: "export",
          traceId: "export",
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          signal: new AbortController().signal,
        };
        const [memory, routines, files, history] = await Promise.all([
          deps.prisma.memoryDocument.findMany({
            where: { botId: input.botId, spaceId: context.actor.spaceId },
          }),
          deps.prisma.routine.findMany({
            where: { botId: input.botId, spaceId: context.actor.spaceId },
          }),
          (async () => {
            const exported: ExportManifest["files"] = [];
            const directory = resolveBotWorkspacePath(computerMode, bot.id, "");
            // Root dotfiles contain computer state rather than portable bot files.
            for await (const file of deps.home.exportHome(homeKey, exportContext, {
              directory,
              skipHidden: true,
            })) {
              exported.push(exportFile(file.path, file.content));
            }
            return exported;
          })(),
          loadAllMessages(deps.prisma, bot.thread.id, EXPORT_MESSAGE_PAGE_SIZE),
        ]);
        return {
          version: 1 as const,
          exportedAt: new Date().toISOString(),
          bot: {
            name: bot.name,
            title: bot.title,
            description: bot.description,
            instructions: bot.instructions,
          },
          memory: memory.map((m) => ({ path: m.path, content: m.content })),
          routines: routines.map((r) => ({
            name: r.name,
            prompt: r.prompt,
            crons: r.crons,
            timezone: r.timezone,
          })),
          files,
          history,
        };
      }),
    },
    notifications: {
      desktopActivity: authed.notifications.desktopActivity.handler(async ({ context }) => {
        await recordDesktopActivity(deps.prisma, context.actor);
        return { ok: true as const };
      }),
      claimBrowser: authed.notifications.claimBrowser.handler(async ({ context, input }) => {
        const scope = {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        };
        const claim = await claimConversationNotification(deps.prisma, {
          ...scope,
          channel: "browser",
        });
        return {
          allowed: Boolean(claim),
          reserved:
            Boolean(claim) || (await hasConversationNotificationReservation(deps.prisma, scope)),
        };
      }),
      registerPush: authed.notifications.registerPush.handler(async ({ context, input }) => {
        const sessionId = context.sessionId;
        if (!sessionId) throw new ORPCError("UNAUTHORIZED");
        try {
          await savePushToken(deps.prisma, context.actor.userId, input.token, sessionId);
        } catch (error) {
          if (error instanceof PushSessionEndedError) throw new ORPCError("UNAUTHORIZED");
          throw error;
        }
        return { ok: true as const };
      }),
      unregisterPush: authed.notifications.unregisterPush.handler(async ({ context }) => {
        await deletePushToken(deps.prisma, context.actor.userId);
        return { ok: true as const };
      }),
    },
    links: {
      favicon: authed.links.favicon.handler(async ({ input }) => favicons.favicon(input.origin)),
      companySite: authed.links.companySite.handler(async ({ input }) =>
        companySites.companySite(input.name),
      ),
      companySites: authed.links.companySites.handler(async ({ input }) => ({
        sites: await companySites.companySites(input.names),
      })),
    },
  };
}
