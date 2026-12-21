// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { bindImportedCampaigns, blockNewConnections } from "@rakazo/adapters";
import { createOwnerVouchedAccount, OwnerAccountError } from "@rakazo/auth";
import { accountPlan } from "@rakazo/domain/accounts";
import { removeIdleTestAccounts } from "../../deployment-test-accounts.js";

export function accounts_deploymentRoutes(host: any) {
  const { deps, authed, deploymentDto } = host;
  return {
    deployment: {
      get: authed.deployment.get.handler(async ({ context }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        return deploymentDto(deps.deploymentOwnerPrisma ?? deps.prisma, deps.env.sandboxProvider);
      }),
      update: authed.deployment.update.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (input.computerHost === "this-mac" && deps.env.sandboxProvider !== "docker") {
          throw new ORPCError("BAD_REQUEST", {
            message:
              "This Mac mode is only available when SANDBOX_PROVIDER=docker on a personal local app.",
          });
        }
        await (deps.deploymentOwnerPrisma ?? deps.prisma).deploymentSettings.upsert({
          where: { id: "default" },
          select: { id: true },
          create: {
            id: "default",
            ownerUserId: context.actor.userId,
            senderSelfSetup: input.senderSelfSetup ?? false,
            supportEmail: input.supportEmail ?? null,
            signupsEnabled: input.signupsEnabled ?? true,
            signupAllowlist: (input.signupAllowlist ?? []).join(","),
            signupPolicyInitialized: true,
            computerHost: input.computerHost ?? undefined,
          },
          update: {
            ...(input.senderSelfSetup === undefined
              ? {}
              : { senderSelfSetup: input.senderSelfSetup }),
            ...(input.supportEmail === undefined ? {} : { supportEmail: input.supportEmail }),
            ...(input.signupsEnabled === undefined ? {} : { signupsEnabled: input.signupsEnabled }),
            ...(input.signupAllowlist ? { signupAllowlist: input.signupAllowlist.join(",") } : {}),
            ...(input.signupsEnabled === undefined && input.signupAllowlist === undefined
              ? {}
              : { signupPolicyInitialized: true }),
            ...(input.computerHost === undefined ? {} : { computerHost: input.computerHost }),
          },
        });
        return deploymentDto(deps.deploymentOwnerPrisma ?? deps.prisma, deps.env.sandboxProvider);
      }),
      createAccount: authed.deployment.createAccount.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        try {
          return await createOwnerVouchedAccount(
            deps.deploymentOwnerPrisma ?? deps.prisma,
            { signupsEnabled: deps.env.signupsEnabled, signupAllowlist: deps.env.signupAllowlist },
            input,
          );
        } catch (error) {
          if (!(error instanceof OwnerAccountError)) throw error;
          throw new ORPCError(error.reason === "exists" ? "CONFLICT" : "BAD_REQUEST", {
            message: error.message,
          });
        }
      }),
      removeIdleTestAccounts: authed.deployment.removeIdleTestAccounts.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          const db = deps.deploymentOwnerPrisma ?? deps.prisma;
          return removeIdleTestAccounts(db, deps.auth, context.actor.userId, input);
        },
      ),
      assignSendingMailbox: authed.deployment.assignSendingMailbox.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          const db = deps.deploymentOwnerPrisma ?? deps.prisma;
          const mailbox = input.mailbox.toLowerCase();
          const user = await db.user.findFirst({
            where: { email: { equals: input.accountEmail, mode: "insensitive" } },
            select: { id: true },
          });
          if (!user) throw new ORPCError("NOT_FOUND", { message: "No account uses that email." });
          // A mailbox already recorded as another account's sender stays with that account.
          const claim = await db.externalEffect.findUnique({
            where: { idempotencyKey: `instantly-sender-mailbox:${mailbox}` },
            select: { run: { select: { userId: true } } },
          });
          const assigned = await db.sendingMailboxAssignment.findUnique({
            where: { email: mailbox },
            select: { userId: true },
          });
          // A pool mailbox (no account yet) can be assigned to this account directly.
          if (
            (claim && claim.run.userId !== user.id) ||
            (assigned?.userId && assigned.userId !== user.id)
          )
            throw new ORPCError("CONFLICT", {
              message: "That mailbox belongs to another account.",
            });
          await db.sendingMailboxAssignment.upsert({
            where: { email: mailbox },
            create: {
              email: mailbox,
              userId: user.id,
              displayName: input.displayName,
              assignedByUserId: context.actor.userId,
            },
            update: { userId: user.id, displayName: input.displayName },
          });
          // Roles whose imported history used only this account's mailboxes get that campaign.
          const linkedRoles = await bindImportedCampaigns(db, user.id);
          return { userId: user.id, mailbox, linkedRoles };
        },
      ),
      upsertPlan: authed.deployment.upsertPlan.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        const { id, ...limits } = input;
        return (deps.deploymentOwnerPrisma ?? deps.prisma).accountPlan.upsert({
          where: { id },
          create: input,
          update: limits,
          select: {
            id: true,
            name: true,
            mailboxLimit: true,
            contactedPeopleLimit: true,
            shortlistLimit: true,
            emailLookupLimit: true,
          },
        });
      }),
      setAccountPlan: authed.deployment.setAccountPlan.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        const db = deps.deploymentOwnerPrisma ?? deps.prisma;
        const [user, plan] = await Promise.all([
          db.user.findFirst({
            where: { email: { equals: input.accountEmail, mode: "insensitive" } },
            select: { id: true },
          }),
          db.accountPlan.findUnique({ where: { id: input.planId }, select: { id: true } }),
        ]);
        if (!user) throw new ORPCError("NOT_FOUND", { message: "No account uses that email." });
        if (!plan) throw new ORPCError("NOT_FOUND", { message: "No plan has that id." });
        await db.accountPlanAssignment.upsert({
          where: { userId: user.id },
          create: { userId: user.id, planId: plan.id, assignedByUserId: context.actor.userId },
          update: { planId: plan.id, assignedByUserId: context.actor.userId },
        });
        return { userId: user.id, planId: plan.id };
      }),
      setMailboxOrders: authed.deployment.setMailboxOrders.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        const settings = await (
          deps.deploymentOwnerPrisma ?? deps.prisma
        ).deploymentSettings.update({
          where: { id: "default" },
          data: {
            ...(input.live === undefined ? {} : { mailboxOrdersLive: input.live }),
            ...(input.ownDomains === undefined ? {} : { ownSendingDomains: input.ownDomains }),
          },
          select: { mailboxOrdersLive: true, ownSendingDomains: true },
        });
        return { live: settings.mailboxOrdersLive, ownDomains: settings.ownSendingDomains };
      }),
      addPoolMailboxes: authed.deployment.addPoolMailboxes.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        const db = deps.deploymentOwnerPrisma ?? deps.prisma;
        const wanted = [...new Set(input.mailboxes.map((mailbox) => mailbox.toLowerCase()))];
        // A mailbox already assigned, or recorded as an account's sender, stays where it is.
        const [assigned, held] = await Promise.all([
          db.sendingMailboxAssignment.findMany({
            where: { email: { in: wanted } },
            select: { email: true },
          }),
          db.externalEffect.findMany({
            where: { idempotencyKey: { in: wanted.map((m) => `instantly-sender-mailbox:${m}`) } },
            select: { idempotencyKey: true },
          }),
        ]);
        const taken = new Set([
          ...assigned.map((row) => row.email),
          ...held.map((row) => row.idempotencyKey.slice("instantly-sender-mailbox:".length)),
        ]);
        const added = wanted.filter((mailbox) => !taken.has(mailbox));
        const now = new Date();
        await db.sendingMailboxAssignment.createMany({
          data: added.map((email) => ({
            email,
            userId: null,
            assignedByUserId: context.actor.userId,
            pooledAt: now,
          })),
          skipDuplicates: true,
        });
        const poolMailboxes = await db.sendingMailboxAssignment.count({ where: { userId: null } });
        return { added, skipped: wanted.filter((m) => taken.has(m)), poolMailboxes };
      }),
      unassignSendingMailbox: authed.deployment.unassignSendingMailbox.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          const db = deps.deploymentOwnerPrisma ?? deps.prisma;
          const mailbox = input.mailbox.toLowerCase();
          const user = await db.user.findFirst({
            where: { email: { equals: input.accountEmail, mode: "insensitive" } },
            select: { id: true },
          });
          if (!user) throw new ORPCError("NOT_FOUND", { message: "No account uses that email." });
          // Once the account sends from it, the mailbox is its sender and stays with it.
          if (
            await db.externalEffect.findUnique({
              where: { idempotencyKey: `instantly-sender-mailbox:${mailbox}` },
              select: { id: true },
            })
          )
            throw new ORPCError("CONFLICT", { message: "That mailbox is already in use." });
          const removed = await db.sendingMailboxAssignment.deleteMany({
            where: { email: mailbox, userId: user.id },
          });
          if (!removed.count)
            throw new ORPCError("NOT_FOUND", { message: "That mailbox is not assigned to it." });
          return { userId: user.id, mailbox };
        },
      ),
      networkBlip: authed.deployment.networkBlip.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner || deps.env.faultInjection !== true)
          throw new ORPCError("FORBIDDEN");
        const until = await blockNewConnections(input.seconds);
        return { until: until.toISOString() };
      }),
    },
  };
}
