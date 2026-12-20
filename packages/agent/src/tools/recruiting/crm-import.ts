import { RecruitingCrmImportInputSchema } from "@rakazo/contracts";
import { IsolationError } from "@rakazo/db"
import { admitRecruitingCrmImport, claimRecruitingCrmImport, resolveRecruitingCrmImport } from "@rakazo/domain/roles";
import { sanitizeConnectorError } from "@rakazo/adapters/modules/connector-safety";
import type { ActionToolDefinition, ToolOutput } from "../../../tools/_kit/contract.js";
import { recruitingToolText } from "./definition.js";
import { unknownOutcome } from "./effects.js";
import { recruitingToolError } from "../../../tools/errors.js";
import type { ConnectorSend } from "./sends.js";
import { boundSend, resolveSend } from "./sends.js";
import type { RecruitingToolDeps } from "./turn.js";
import { loadTurn } from "./turn.js";

// recruiting_crm_import: the executor's case (applyToolNow: `crmImportSelection`,
// `admitRecruitingCrmImport`, the import's own claim), moved. Saving a discovery to the role's CRM
// is internal record keeping, so no card (P17); the CRM connector call is made once through
// workstream C's connector send, under the effect the import service created and claimed.

export function crmImportTool(
  deps: RecruitingToolDeps,
  send?: ConnectorSend,
): ActionToolDefinition {
  const name = "recruiting_crm_import";
  return {
    name,
    ...recruitingToolText(name),
    family: "recruiting",
    effect: "internal",
    async run(args, call) {
      if (!send) throw new Error("Native CRM imports are unavailable");
      const turn = await loadTurn(deps, call);
      const trusted = { runId: call.operationId, threadId: turn.thread.id, botId: turn.run.botId };
      let input: ReturnType<typeof RecruitingCrmImportInputSchema.parse>;
      let target: Awaited<ReturnType<typeof resolveSend>>;
      let request: unknown;
      try {
        input = RecruitingCrmImportInputSchema.parse(args);
        const selection = await resolveRecruitingCrmImport(deps.prisma, turn.actor, trusted, input);
        if (!selection) throw new IsolationError();
        // An import already recorded keeps its own connector call; a new one resolves it now.
        target = selection.effect
          ? {
              tool: { name: selection.effect.kind, route: selection.route },
              route: selection.route,
              args: selection.args,
            }
          : await resolveSend(deps, turn.context, selection.route, selection.args);
        request =
          selection.effect?.request ??
          boundSend(target, { title: "", recipients: [], content: "" }).request;
      } catch (error) {
        throw new Error(sanitizeConnectorError(error));
      }
      try {
        const admission = await admitRecruitingCrmImport(deps.prisma, turn.actor, trusted, input, {
          effectKind: target.tool.name,
          effectRequest: request,
        });
        if (admission.status === "unknown") throw unknownOutcome(name);
        if (admission.status === "completed" || admission.status === "denied")
          return (admission.effect.result ?? {
            status: admission.status,
            effectId: admission.effect.id,
          }) as ToolOutput;
        if (admission.status !== "ready")
          return { status: admission.status, effectId: admission.effect.id, automaticRetry: false };
        const claimed = await claimRecruitingCrmImport(deps.prisma, turn.actor, trusted, input, {
          effectId: admission.effect.id,
          effectKind: admission.effect.kind,
          effectRequest: admission.effect.request,
          from: "intended",
        });
        if (!claimed) {
          // Another call took this import: its stored outcome is this call's.
          const current = await deps.prisma.externalEffect.findFirst({
            where: { id: admission.effect.id, spaceId: call.scope.spaceId },
            select: { status: true, result: true },
          });
          if (current?.status === "completed") return current.result as ToolOutput;
          throw unknownOutcome(name);
        }
        return (
          await send(
            call,
            { tool: target.tool, args: target.args },
            admission.effect.id,
            {},
            {
              begun: true,
            },
          )
        ).result;
      } catch (error) {
        throw recruitingToolError(name, call, "import", error);
      }
    },
  };
}
