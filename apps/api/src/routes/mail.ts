// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { getGlobalRecruitingInbox, getGlobalRecruitingInboxSummary } from "@rakazo/adapters";
import { listRecruitingInbox, markRecruitingInbox } from "@rakazo/domain/mail";
import { getRecruitingCorrespondence, getRecruitingRoleCampaign } from "../recruiting.js";
import { resolveThreadTarget } from "../thread-target.js";

export function recruitingMailRoutes(host: any) {
  const { deps, authed, mcpOAuth, productIdentityStatus } = host;
  return {
      globalInboxSummary: authed.recruiting.globalInboxSummary.handler(
        async ({ context, input }) => {
          if (input.spaceId !== context.actor.spaceId) throw new ORPCError("NOT_FOUND");
          return getGlobalRecruitingInboxSummary(
            { prisma: deps.prisma, stillAuthorized: context.stillAuthorized },
            context.actor,
          );
        },
      ),
      globalInbox: authed.recruiting.globalInbox.handler(async ({ context, input }) => {
        if (input.spaceId !== context.actor.spaceId) throw new ORPCError("NOT_FOUND");
        return getGlobalRecruitingInbox(
          {
            prisma: deps.prisma,
            connectors: deps.connectors,
            jobs: deps.jobs,
            artifacts: deps.artifacts,
            signal: context.signal,
            stillAuthorized: context.stillAuthorized,
          },
          context.actor,
          input,
        );
      }),
      inboxReadState: authed.recruiting.inboxReadState.handler(async ({ context, input }) => {
        if (
          input.spaceId !== context.actor.spaceId ||
          (context.stillAuthorized && !(await context.stillAuthorized()))
        )
          throw new ORPCError("NOT_FOUND");
        const result = await listRecruitingInbox(deps.prisma, context.actor, input);
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        return result;
      }),
      markInboxThread: authed.recruiting.markInboxThread.handler(async ({ context, input }) => {
        if (
          input.spaceId !== context.actor.spaceId ||
          (context.stillAuthorized && !(await context.stillAuthorized()))
        )
          throw new ORPCError("NOT_FOUND");
        await markRecruitingInbox(deps.prisma, context.actor, input);
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        return { ok: true as const };
      }),
      correspondence: authed.recruiting.correspondence.handler(async ({ context, input }) =>
        getRecruitingCorrespondence(
          deps.prisma,
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          input.view,
          input.view === "inbox" && deps.env.firstPartyMcpUrl
            ? {
                endpoint: deps.env.firstPartyMcpUrl,
                connected: (await productIdentityStatus(context.actor)) === "connected",
              }
            : undefined,
          mcpOAuth,
          { limit: input.limit, cursor: input.cursor },
          {
            connectors: deps.connectors,
            jobs: deps.jobs,
            firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
            artifacts: deps.artifacts,
            signal: context.signal,
            stillAuthorized: context.stillAuthorized,
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
        ),
      ),
      roleCampaign: authed.recruiting.roleCampaign.handler(async ({ context, input }) =>
        getRecruitingRoleCampaign(
          {
            prisma: deps.prisma,
            deferSequenceObservation: deps.deferSequenceObservation,
            connectors: deps.connectors,
            signal: context.signal,
            stillAuthorized: context.stillAuthorized,
            firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          {
            campaignId: input.campaignId,
            campaignOffset: input.campaignOffset,
            leadCursor: input.leadCursor,
            serverId: input.serverId,
          },
        ),
      ),
  };
}
