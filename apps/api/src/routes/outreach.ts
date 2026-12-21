// @ts-nocheck
import { armStaleRoleCampaigns, executeRecruitingSequence } from "@rakazo/adapters";
import { readSentPeople } from "@rakazo/domain/outreach";
import { listRecruitingContactTouches, logRecruitingContactTouch, recruitingContactSummary } from "../recruiting.js";
import { resolveThreadTarget } from "../thread-target.js";

export function recruitingOutreachRoutes(host: any) {
  const { deps, authed } = host;
  return {
      sequenceDraft: authed.recruiting.sequenceDraft.handler(async ({ context, input }) =>
        executeRecruitingSequence(
          {
            prisma: deps.prisma,
            connectors: deps.connectors,
            signal: context.signal,
            stillAuthorized: async () => !context.stillAuthorized || context.stillAuthorized(),
            deferSequenceObservation: deps.deferSequenceObservation,
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          input.command,
        ),
      ),
      sentPeople: authed.recruiting.sentPeople.handler(async ({ context, input }) => {
        const page = await readSentPeople(deps.prisma, context.actor, input);
        if (!input.offset) await armStaleRoleCampaigns(deps, context.actor);
        return page;
      }),
      touches: {
        list: authed.recruiting.touches.list.handler(({ context, input }) =>
          listRecruitingContactTouches(deps.prisma, context.actor, input),
        ),
        log: authed.recruiting.touches.log.handler(({ context, input }) =>
          logRecruitingContactTouch(deps.prisma, context.actor, input),
        ),
        summary: authed.recruiting.touches.summary.handler(({ context, input }) =>
          recruitingContactSummary(deps.prisma, context.actor, input),
        ),
      },
  };
}
