import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { userConnectionAt } from "@rakazo/core";

/**
 * Customers are recruiters (maintainer, 11-29): building bots, spaces, servers, secrets and
 * computers is for the deployment owner only, on every surface, so the API refuses it as well as
 * the web hiding it (appendix 20 §0.2: mobile and direct calls reached all of them).
 */
export function requireDeploymentOwner(actor: Actor) {
  if (!actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
}

/** A recruiter adds a server only to connect their own Gmail or Google Calendar (P18). */
export function assertUserConnection(
  actor: Actor,
  input: { transport: string; endpoint?: string },
) {
  if (actor.isDeploymentOwner) return;
  if (input.transport !== "streamable_http" || !userConnectionAt(input.endpoint))
    throw new ORPCError("FORBIDDEN");
}

/** Fields of bots.update a recruiter may set: where a bot sits in their own list. */
const RECRUITER_BOT_FIELDS = new Set(["botId", "pinned", "sectionId"]);

/** A recruiter may pin or move a bot in their list, never change what it is or does. */
export function assertRecruiterBotUpdate(actor: Actor, input: Record<string, unknown>) {
  if (actor.isDeploymentOwner) return;
  if (
    Object.entries(input).some(
      ([field, value]) => value !== undefined && !RECRUITER_BOT_FIELDS.has(field),
    )
  )
    throw new ORPCError("FORBIDDEN");
}
