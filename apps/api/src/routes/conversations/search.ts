// @ts-nocheck
import { ORPCError } from "@orpc/server";
import { queryRecruitingSearchTargets, querySpaceSearch } from "../../search.js";

export function conversations_searchRoutes(host: any) {
  const { deps, authed } = host;
  return {
    search: {
      recruitingTargets: authed.search.recruitingTargets.handler(async ({ context, input }) => {
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        const items = await queryRecruitingSearchTargets(deps.prisma, context.actor, input.q);
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("NOT_FOUND");
        return { items };
      }),
      query: authed.search.query.handler(async ({ context, input }) => ({
        hits: await querySpaceSearch(deps.prisma, context.actor, input.q),
      })),
    },
  };
}
