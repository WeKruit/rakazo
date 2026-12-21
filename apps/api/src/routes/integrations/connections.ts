// @ts-nocheck
import { connectionLinkRoutes } from "./connections-link.js";
import { connectionManageRoutes } from "./connections-manage.js";

export function integrations_connectionsRoutes(host: any) {
  return { connections: { ...connectionLinkRoutes(host), ...connectionManageRoutes(host) } };
}
