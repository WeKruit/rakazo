// @ts-nocheck
import { announceInterviewOutcome } from "@rakazo/adapters";
import { readRecruitingInterviewOutcomes, recordRecruitingInterviewOutcome } from "@rakazo/domain/interviews";
import { getRecruitingSchedulingPlans, saveRecruitingSchedulingPlan } from "../recruiting-scheduling.js";

export function recruitingInterviewsRoutes(host: any) {
  const { deps, authed } = host;
  return {
      schedulingPlans: authed.recruiting.schedulingPlans.handler(async ({ context, input }) => {
        return getRecruitingSchedulingPlans(
          deps.prisma,
          context.actor,
          input,
          context.stillAuthorized,
        );
      }),
      saveSchedulingPlan: authed.recruiting.saveSchedulingPlan.handler(
        async ({ context, input }) => {
          return saveRecruitingSchedulingPlan(
            deps.prisma,
            context.actor,
            input,
            context.stillAuthorized,
          );
        },
      ),
      interviewOutcomes: {
        list: authed.recruiting.interviewOutcomes.list.handler(async ({ context, input }) => ({
          items: await readRecruitingInterviewOutcomes(deps.prisma, context.actor, input.roleIds),
        })),
        // The recruiter's own record (Interview page or the chat's outcome card); the role agent
        // writes the same row, and hears the recruiter's so it can take up the next step.
        record: authed.recruiting.interviewOutcomes.record.handler(async ({ context, input }) => {
          const [before] = (
            await readRecruitingInterviewOutcomes(deps.prisma, context.actor, [input.roleId])
          ).filter((item) => item.eventId === input.eventId);
          const record = await recordRecruitingInterviewOutcome(deps.prisma, context.actor, input, {
            recordedBy: "recruiter",
          });
          await announceInterviewOutcome(deps, context.actor, record, before ?? null);
          return record;
        }),
      },
  };
}
