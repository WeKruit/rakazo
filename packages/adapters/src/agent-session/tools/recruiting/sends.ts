import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { AdapterContext, ConnectorRoute, ConnectorTool } from "@rakazo/adapter-kit";
import { boundDirectApprovalDetails, boundDirectApprovalRequest } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { IsolationError } from "@rakazo/db";
import { approvalRoutesMatch } from "../../../approval-effect.js";
import type { SendOutcome, SendRequest, ToolCall } from "../contract.js";
import type { RecruitingToolDeps } from "./turn.js";

// What the three recruiting sends share: each resolves to one connector call, its card and effect
// are stored under that connector tool's name with the bound request the executor stored
// (`boundDirectApprovalRequest`), so cards already open keep their keys, and it is sent once
// through workstream C's one connector send.

/** The executor's marker for a bound approval request (executor.ts `CATALOG_APPROVAL_TOOL`). */
export const BOUND_REQUEST_MARKER = "__rakazoCatalogTool";

/** C's shared send (`createConnectorSend`, tools/connector/catalog.ts). */
export type ConnectorSend = (
  call: ToolCall,
  target: { tool: Pick<ConnectorTool, "name" | "route">; args: Record<string, unknown> },
  effectId: string,
  extra?: Partial<AdapterContext>,
  /** The effect is already `executing`: a domain service claimed it in its own transaction. */
  options?: { begun?: true },
) => Promise<SendOutcome>;

export interface ResolvedSend {
  tool: Pick<ConnectorTool, "name" | "route">;
  route: Required<Pick<ConnectorRoute, "connectorId" | "resourceId" | "toolName">> &
    Pick<ConnectorRoute, "resourceRevision">;
  args: Record<string, unknown>;
}

/** The authorized connector tool a recruiting send's route names, checked against that route. */
export async function resolveSend(
  deps: RecruitingToolDeps,
  context: AdapterContext,
  route: ResolvedSend["route"],
  args: Record<string, unknown>,
  options: { exactArgs?: boolean } = {},
): Promise<ResolvedSend> {
  if (!deps.connector?.resolveCall) throw new Error("Native send tools are unavailable");
  const resolved = await deps.connector.resolveCall(
    { tool: route.toolName, route, args, executionId: context.operationId },
    context,
  );
  const resolvedRoute = resolved?.call.route;
  if (
    !resolved ||
    !resolvedRoute?.resourceId ||
    !approvalRoutesMatch({ ...resolvedRoute, resourceId: resolvedRoute.resourceId }, route) ||
    (options.exactArgs && stableJsonValue(resolved.call.args) !== stableJsonValue(args))
  )
    throw new IsolationError();
  return {
    tool: { name: resolved.tool.name, route: resolvedRoute },
    route: {
      connectorId: resolvedRoute.connectorId ?? route.connectorId,
      resourceId: resolvedRoute.resourceId,
      resourceRevision: resolvedRoute.resourceRevision,
      toolName: resolvedRoute.toolName ?? route.toolName,
    },
    args: resolved.call.args,
  };
}

/** The request, stored kind and evidence of a resolved send, as the executor stored them. */
export function boundSend(
  send: ResolvedSend,
  card: SendRequest["card"],
  evidence?: (request: JsonValue) => JsonValue,
): SendRequest {
  const request = boundDirectApprovalRequest(
    send.route,
    send.args,
    BOUND_REQUEST_MARKER,
  ) as JsonValue;
  return {
    request,
    kind: send.tool.name,
    card,
    ...(evidence ? { evidence: evidence(request) } : {}),
  };
}

/** The connector route and arguments a stored bound request names. */
export function boundTarget(request: JsonValue, kind: string): ResolvedSend {
  const bound = boundDirectApprovalDetails(request, BOUND_REQUEST_MARKER);
  if (!bound) throw new Error("This card's request is not a bound send.");
  return {
    tool: { name: kind, route: bound.route },
    route: { ...bound.route, resourceId: bound.route.resourceId ?? "" },
    args: bound.args,
  };
}

/** A structured key in a stored effect's result. */
export function resultHas(result: JsonValue | null, key: string): boolean {
  return Boolean(result && typeof result === "object" && !Array.isArray(result) && key in result);
}

/** The stored kind and result of a card's effect, scoped to the call's space. */
export async function storedEffect(deps: RecruitingToolDeps, call: ToolCall, effectId: string) {
  const effect = await deps.prisma.externalEffect.findFirst({
    where: { id: effectId, spaceId: call.scope.spaceId },
    select: { kind: true, result: true },
  });
  if (!effect) throw new IsolationError();
  return effect;
}
