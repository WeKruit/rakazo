// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { fillRecruitingRoleProfiles, readRecruitingAccountView, recruitingRoundCsv, requirementsEdit, roleInterviews, wakeRoleOnPageEdit, workEstimateForRecruiter } from "@rakazo/adapters";
import type { CrmMembershipReads, CrmRoleListReads } from "@rakazo/adapters/recruiting-reads";
import { streamRecruitingOverview } from "@rakazo/core";
import { clearRecruitingFailedSend, editRecruitingRoleFacts, openNewRecruitingRole, readRecruitingAnalytics, readRecruitingAnalyticsPeople, readRecruitingRoleIdealProfiles, readRecruitingRoleOutreach, readRecruitingToday, recruitingOverviewRoster } from "@rakazo/domain/roles";
import { markRecruitingThreadHandled } from "@rakazo/domain/mail";
import { readSavedInterviews } from "@rakazo/domain/interviews";
import { readSavedRoleInterest } from "@rakazo/domain/outreach";
import { accountCorrespondenceReads, approveRecruitingCalibrationRound, archiveRecruitingRole, bindRecruitingRole, createRecruitingReminder, createRecruitingRole, deleteRecruitingReminder, editRecruitingCriteria, editRecruitingRequirements, editRecruitingRoleIdeals, getRecruitingCorrespondence, getRecruitingRoleCampaign, getRecruitingWorkspace, listRecruitingFeedback, listRecruitingReminders, notifyRecruitingChange, readRecruitingCalibrationRound, authenticated as recruitingAuthenticated, restorePreviousRecruitingCriteria, reviseRecruitingRole, updateRecruitingReminder } from "../recruiting.js";
import { readRecruitingView } from "../recruiting-read-view.js";
import { resolveGroupTargets, resolveThreadTarget } from "../thread-target.js";

export function recruitingRolesRoutes(host: any) {
  const { deps, authed, groupRepos, mcpOAuth, productIdentityStatus } = host;
  return {
      analyticsPeople: authed.recruiting.analyticsPeople.handler(async ({ context, input }) => {
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        const result = await readRecruitingAnalyticsPeople(deps.prisma, context.actor, input);
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        return result;
      }),
      analytics: authed.recruiting.analytics.handler(async ({ context, input }) => {
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        const result = await readRecruitingAnalytics(deps.prisma, context.actor, input);
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        return result;
      }),
      accountView: authed.recruiting.accountView.handler(async ({ context, input }) =>
        readRecruitingAccountView(
          {
            prisma: deps.prisma,
            artifacts: deps.artifacts,
            connectors: deps.connectors,
            jobs: deps.jobs,
            firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
            signal: context.signal,
            stillAuthorized: context.stillAuthorized,
            oauth: mcpOAuth,
            productIdentity: deps.env.firstPartyMcpUrl
              ? {
                  endpoint: deps.env.firstPartyMcpUrl,
                  connected: (await productIdentityStatus(context.actor)) === "connected",
                }
              : undefined,
          },
          context.actor,
          input,
        ),
      ),
      readView: authed.recruiting.readView.handler(({ context, input }) =>
        readRecruitingView(deps, context.actor, input, context.stillAuthorized),
      ),
      workEstimate: authed.recruiting.workEstimate.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        return workEstimateForRecruiter(deps.prisma, context.actor, target.threadId);
      }),
      overview: authed.recruiting.overview.handler(async function* ({ context }) {
        const actor = context.actor;
        const groups = await recruitingOverviewRoster(deps.prisma, actor);
        const outreach = await readRecruitingRoleOutreach(
          deps.prisma,
          actor,
          groups.map((group) => group.roleId),
        );
        const byGroup = new Map(groups.map((group) => [group.id, group.roleId]));
        const interest = await readSavedRoleInterest(
          deps.prisma,
          actor,
          groups.map((group) => group.roleId),
        );
        // Every role's saved Interview read in one statement.
        // A failed read leaves every role to its live read.
        const savedInterviews = readSavedInterviews(
          deps.prisma,
          actor,
          groups.map((group) => group.roleId),
        ).catch(() => new Map<string, never>());
        const byRole = new Map(
          groups.map((group) => [
            group.roleId,
            {
              shortlist: group.shortlist,
              ...outreach.get(group.roleId)!,
              interest: interest.get(group.roleId) ?? null,
            },
          ]),
        );
        // Every role's conversation check in one read; a group it left out is checked on its own.
        const checked = resolveGroupTargets(
          deps.prisma,
          actor,
          groups.map((group) => group.id),
        ).catch(() => new Map<string, never>());
        const targets = new Map<string, ReturnType<typeof resolveThreadTarget>>();
        const targetOf = (group: { id: string }) => {
          let target = targets.get(group.id);
          if (!target) {
            target = checked.then(
              (known) =>
                known.get(group.id) ??
                resolveThreadTarget(deps.prisma, actor, { groupId: group.id }),
            );
            targets.set(group.id, target);
          }
          return target;
        };
        const crmMemberships: CrmMembershipReads = new Map();
        const crmRoleLists: CrmRoleListReads = new Map();
        const shared = accountCorrespondenceReads();
        const readDeps = async (group: { id: string }, signal: AbortSignal) => ({
          prisma: deps.prisma,
          crmMemberships,
          crmRoleLists,
          artifacts: deps.artifacts,
          connectors: deps.connectors,
          firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
          signal,
          stillAuthorized: context.stillAuthorized,
          reauthorize: () => resolveThreadTarget(deps.prisma, actor, { groupId: group.id }),
          target: await targetOf(group),
        });
        const events = streamRecruitingOverview(
          groups,
          {
            roleId: async (group) => byGroup.get(group.id) ?? null,
            saved: async (roleId) => byRole.get(roleId)!,
            campaign: async (group, signal) => {
              const { target, artifacts: _, ...read } = await readDeps(group, signal);
              // Saves what it reads, so the next Home answers from the saved number.
              return getRecruitingRoleCampaign(
                { ...read, deferSequenceObservation: deps.deferSequenceObservation },
                actor,
                target,
                {},
              );
            },
            // The role's saved Interview read (the Interview page's table) when there is one,
            // read again in the background when old. A role never saved answers from the narrower
            // events-only read and is saved by a full read in the background. Home reads no
            // plans, so its saves keep the saved ones.
            calendar: async (group, signal) => {
              const { target, prisma, artifacts: _, ...read } = await readDeps(group, signal);
              const roleId = byGroup.get(group.id)!;
              const interviews = await roleInterviews(
                prisma,
                actor,
                { roleId, threadId: target.threadId },
                (await savedInterviews).get(roleId),
                async () => ({
                  correspondence: await getRecruitingCorrespondence(
                    prisma,
                    actor,
                    target,
                    "interview",
                    undefined,
                    mcpOAuth,
                    { shared, eventsOnly: true },
                    read,
                  ),
                  scheduling: undefined,
                }),
                async () => ({
                  // The Interview page's full read and page size, so this save matches its own.
                  correspondence: await getRecruitingCorrespondence(
                    prisma,
                    actor,
                    target,
                    "interview",
                    undefined,
                    mcpOAuth,
                    { limit: 200 },
                    { ...read, signal: undefined },
                  ),
                  scheduling: undefined,
                }),
                false,
              );
              return interviews.correspondence;
            },
          },
          context.signal ?? new AbortController().signal,
        );
        yield* events;
      }),
      fillRoleProfiles: authed.recruiting.fillRoleProfiles.handler(({ context, input }) =>
        fillRecruitingRoleProfiles(deps.prisma, context.actor, input.roleId, undefined, {
          dryRun: input.dryRun,
        }),
      ),
      editCriteria: authed.recruiting.editCriteria.handler(async ({ context, input }) => {
        const target = { threadId: input.threadId };
        const before = await getRecruitingWorkspace(deps.prisma, context.actor, target);
        const saved = await editRecruitingCriteria(deps.prisma, context.actor, input);
        await notifyRecruitingChange(deps, context.actor, input.threadId);
        const edit = await requirementsEdit(deps.prisma, before, saved);
        await wakeRoleOnPageEdit(deps, context.actor, input.threadId, edit);
        return saved;
      }),
      editRequirements: authed.recruiting.editRequirements.handler(async ({ context, input }) => {
        const target = { threadId: input.threadId };
        const before = await getRecruitingWorkspace(deps.prisma, context.actor, target);
        const saved = await editRecruitingRequirements(deps.prisma, context.actor, input);
        await notifyRecruitingChange(deps, context.actor, input.threadId);
        const edit = await requirementsEdit(deps.prisma, before, saved);
        await wakeRoleOnPageEdit(deps, context.actor, input.threadId, edit);
        return saved;
      }),
      editIdeals: authed.recruiting.editIdeals.handler(async ({ context, input }) => {
        const target = { threadId: input.threadId };
        const before = await getRecruitingWorkspace(deps.prisma, context.actor, target);
        const saved = await editRecruitingRoleIdeals(deps.prisma, context.actor, input);
        await notifyRecruitingChange(deps, context.actor, input.threadId);
        const edit = await requirementsEdit(deps.prisma, before, saved);
        await wakeRoleOnPageEdit(deps, context.actor, input.threadId, edit);
        return saved;
      }),
      editRoleFacts: authed.recruiting.editRoleFacts.handler(async ({ context, input }) => {
        const target = { threadId: input.threadId };
        const before = await getRecruitingWorkspace(deps.prisma, context.actor, target);
        const saved = await recruitingAuthenticated(() =>
          editRecruitingRoleFacts(deps.prisma, context.actor, input),
        );
        await notifyRecruitingChange(deps, context.actor, input.threadId);
        const edit = await requirementsEdit(deps.prisma, before, saved);
        await wakeRoleOnPageEdit(deps, context.actor, input.threadId, edit);
        return saved;
      }),
      idealProfiles: authed.recruiting.idealProfiles.handler(({ context, input }) =>
        recruitingAuthenticated(() =>
          readRecruitingRoleIdealProfiles(deps.prisma, context.actor, input),
        ),
      ),
      newRole: authed.recruiting.newRole.handler(({ context, input }) =>
        recruitingAuthenticated(async () => {
          const opened = await openNewRecruitingRole(deps.prisma, context.actor, input);
          return groupRepos.mapGroup(
            context.actor,
            await groupRepos.getGroup(context.actor, opened.groupId),
          );
        }),
      ),
      restorePreviousCriteria: authed.recruiting.restorePreviousCriteria.handler(
        async ({ context, input }) => {
          const target = { threadId: input.threadId };
          const before = await getRecruitingWorkspace(deps.prisma, context.actor, target);
          const saved = await restorePreviousRecruitingCriteria(deps.prisma, context.actor, input);
          await notifyRecruitingChange(deps, context.actor, input.threadId);
          const edit = await requirementsEdit(deps.prisma, before, saved);
          await wakeRoleOnPageEdit(deps, context.actor, input.threadId, edit);
          return saved;
        },
      ),
      createRole: authed.recruiting.createRole.handler(async ({ context, input }) => {
        const saved = await createRecruitingRole(deps.prisma, context.actor, input);
        await notifyRecruitingChange(deps, context.actor, input.sourceThreadId);
        return saved;
      }),
      bindRole: authed.recruiting.bindRole.handler(async ({ context, input }) => {
        const saved = await bindRecruitingRole(deps.prisma, context.actor, input);
        await notifyRecruitingChange(deps, context.actor, input.threadId);
        return saved;
      }),
      getWorkspace: authed.recruiting.getWorkspace.handler(async ({ context, input }) => {
        return getRecruitingWorkspace(deps.prisma, context.actor, input);
      }),
      reviseRole: authed.recruiting.reviseRole.handler(async ({ context, input }) => {
        const saved = await reviseRecruitingRole(deps.prisma, context.actor, input);
        await notifyRecruitingChange(deps, context.actor, saved.role.sourceThreadId);
        return saved;
      }),
      archiveRole: authed.recruiting.archiveRole.handler(async ({ context, input }) => {
        const { archived, ...rest } = input;
        const saved = await archiveRecruitingRole(deps.prisma, context.actor, {
          ...rest,
          operation: archived ? "archive" : "unarchive",
        });
        await notifyRecruitingChange(deps, context.actor, saved.role.sourceThreadId);
        return saved;
      }),
      today: {
        read: authed.recruiting.today.read.handler(({ context, input }) =>
          readRecruitingToday(deps.prisma, context.actor, input),
        ),
        markHandled: authed.recruiting.today.markHandled.handler(async ({ context, input }) => {
          await markRecruitingThreadHandled(deps.prisma, context.actor, input);
          return { ok: true as const };
        }),
        clearFailedSend: authed.recruiting.today.clearFailedSend.handler(
          async ({ context, input }) => {
            await clearRecruitingFailedSend(deps.prisma, context.actor, input.effectId);
            return { ok: true as const };
          },
        ),
      },
      reminders: {
        list: authed.recruiting.reminders.list.handler(({ context, input }) =>
          listRecruitingReminders(deps.prisma, context.actor, input),
        ),
        create: authed.recruiting.reminders.create.handler(({ context, input }) =>
          createRecruitingReminder(deps.prisma, context.actor, input),
        ),
        update: authed.recruiting.reminders.update.handler(({ context, input }) =>
          updateRecruitingReminder(deps.prisma, context.actor, input),
        ),
        delete: authed.recruiting.reminders.delete.handler(({ context, input }) =>
          deleteRecruitingReminder(deps.prisma, context.actor, input),
        ),
      },
      calibrationRound: authed.recruiting.calibrationRound.handler(async ({ context, input }) =>
        readRecruitingCalibrationRound(deps.prisma, context.actor, {
          roundId: input.roundId,
          threadId: (await resolveThreadTarget(deps.prisma, context.actor, input)).threadId,
        }),
      ),
      roundCsv: authed.recruiting.roundCsv.handler(async ({ context, input }) =>
        recruitingRoundCsv(deps.prisma, context.actor, {
          roundId: input.roundId,
          threadId: (await resolveThreadTarget(deps.prisma, context.actor, input)).threadId,
        }),
      ),
      approveCalibrationRound: authed.recruiting.approveCalibrationRound.handler(
        async ({ context, input }) =>
          approveRecruitingCalibrationRound(deps.prisma, context.actor, {
            threadId: (await resolveThreadTarget(deps.prisma, context.actor, input)).threadId,
            round: input.round,
          }),
      ),
      listFeedback: authed.recruiting.listFeedback.handler(({ context, input }) =>
        listRecruitingFeedback(deps.prisma, context.actor, input),
      ),
  };
}
