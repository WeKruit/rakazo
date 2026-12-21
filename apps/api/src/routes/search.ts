// @ts-nocheck
import { chooseLongSearch } from "@rakazo/adapters";
import { readRecruitingSearchQuality } from "@rakazo/domain/search";
import { listRecruitingResearch } from "../recruiting.js";
import { resolveThreadTarget } from "../thread-target.js";

export function recruitingSearchRoutes(host: any) {
  const { deps, authed } = host;
  return {
      chooseLongSearch: authed.recruiting.chooseLongSearch.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        return chooseLongSearch(deps.prisma, context.actor, target.threadId, input);
      }),
      searchQuality: authed.recruiting.searchQuality.handler(({ context, input }) =>
        readRecruitingSearchQuality(deps.prisma, context.actor, input),
      ),
      listResearch: authed.recruiting.listResearch.handler(({ context, input }) =>
        listRecruitingResearch(deps.prisma, context.actor, { ...input, offset: input.offset ?? 0 }),
      ),
  };
}
