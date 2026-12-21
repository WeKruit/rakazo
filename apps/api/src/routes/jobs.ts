// @ts-nocheck
import { readRunTrace } from "../run-trace.js";
import { listSpaceRuns } from "../runs.js";

export function jobsRoutes(host: any) {
  const { deps, authed } = host;
  return {
    runs: {
      trace: authed.runs.trace.handler(({ context, input }) =>
        readRunTrace(deps.prisma, context.actor, input),
      ),
      list: authed.runs.list.handler(async ({ context, input }) => ({
        runs: await listSpaceRuns(deps.prisma, context.actor, input.filter, input.offset ?? 0),
      })),
    },
  };
}
