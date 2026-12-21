// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { editRecruitingClientCompany, readRecruitingClientCompany, readSyncedCrmRoles } from "@rakazo/domain/crm";
import { getRecruitingCrmData, authenticated as recruitingAuthenticated, recruitingClientHandoff } from "../recruiting.js";
import { syncRecruitingCrm } from "../recruiting-crm-sync.js";
import { resolveThreadTarget } from "../thread-target.js";

export function recruitingCrmRoutes(host: any) {
  const { deps, authed } = host;
  return {
      crmData: authed.recruiting.crmData.handler(async ({ context, input }) =>
        getRecruitingCrmData(
          {
            prisma: deps.prisma,
            connectors: deps.connectors,
            firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
            signal: context.signal,
            stillAuthorized: context.stillAuthorized,
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          input,
          // A page's role list comes from the CRM sync's copy; only access is checked live.
          input.operation === "roles" ? { source: "projection" } : undefined,
        ),
      ),
      crmSyncedRoles: authed.recruiting.crmSyncedRoles.handler(async ({ context, input }) => {
        if (
          input.spaceId !== context.actor.spaceId ||
          (context.stillAuthorized && !(await context.stillAuthorized()))
        )
          throw new ORPCError("NOT_FOUND");
        return readSyncedCrmRoles(deps.prisma, context.actor, deps.env.firstPartyMcpUrl);
      }),
      crmSync: authed.recruiting.crmSync.handler(async ({ context, input }) =>
        syncRecruitingCrm(
          {
            prisma: deps.prisma,
            connectors: deps.connectors,
            firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
            signal: context.signal,
            stillAuthorized: context.stillAuthorized,
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          input,
        ),
      ),
      clientCompany: authed.recruiting.clientCompany.handler(({ context, input }) =>
        recruitingAuthenticated(() =>
          readRecruitingClientCompany(deps.prisma, context.actor, input.sectionId),
        ),
      ),
      // The row trigger refreshes open pages; the role agent reads the context on its next read.
      editClientCompany: authed.recruiting.editClientCompany.handler(({ context, input }) =>
        recruitingAuthenticated(() =>
          editRecruitingClientCompany(deps.prisma, context.actor, input),
        ),
      ),
      clientHandoff: authed.recruiting.clientHandoff.handler(({ context, input }) =>
        recruitingClientHandoff(deps.prisma, context.actor, input),
      ),
  };
}
