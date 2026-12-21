import type { JsonValue } from "@earendil-works/pi-agent-core";
import type { ArtifactStore, ConnectorTool, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  EMAIL_ATTACHMENTS_NOTE,
  emailsWithAttachments,
  saveEmailAttachments,
} from "@rakazo/adapters/modules/email-attachments";
import { armEmailLookupWait, lookupPending } from "@rakazo/adapters/modules/email-lookup-wait";
import { nextRoleContactBatch, type RoleContactBatch } from "@rakazo/adapters/modules/recruiting/roles/role-contact-batch";
import { lookedUpContacts } from "@rakazo/adapters/modules/recruiting/search/research";
import { deferRecruitingInboxReceipt } from "@rakazo/adapters/modules/recruiting-reads";
import {
  contactLookupCountdownNote,
  finishWorkEstimate,
  startWorkEstimate,
  withWorkNote,
  workStartNote,
} from "@rakazo/adapters/modules/work-estimate";
import type { ToolCall } from "../../tools/_kit/contract.js";

// The executor's recruiting steps around a connector call (applyToolNow), moved beside the
// connector catalog: the role's next people for an email lookup and its countdown before the
// call; a candidate email's attachments saved as files, the inbox receipt and the lookup's
// countdown after it. The people search's save is recruiting/research.ts. Facts only.

/** One mail page saves the files of at most this many received emails; a later read the rest. */
const MAX_ATTACHMENT_EMAILS = 5;

export interface ConnectorStepsDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  artifacts?: ArtifactStore;
}

const runOf = (call: ToolCall) => ({
  id: call.operationId,
  spaceId: call.scope.spaceId,
  threadId: call.scope.threadId,
});

// Keep role-only observations on this invocation, outside provider arguments and paid receipts.
const withoutLinkedin = new WeakMap<ToolCall, RoleContactBatch["withoutProfile"]>();

/**
 * Before a read: `next_from_role` on an email lookup names the role's next people, as the
 * executor filled them; a lookup with nobody left returns its summary without a call.
 */
export function connectorReadArgs(deps: ConnectorStepsDeps) {
  return async (
    call: ToolCall,
    tool: Pick<ConnectorTool, "name">,
    args: Record<string, unknown>,
  ): Promise<{ args: Record<string, unknown>; note?: string } | { result: JsonValue }> => {
    if (!tool.name.endsWith("__find_emails") || typeof args.next_from_role !== "number")
      return { args };
    const thread = await deps.prisma.thread.findFirst({
      where: { id: call.scope.threadId, spaceId: call.scope.spaceId, userId: call.scope.userId },
      select: { activeRecruitingRoleId: true },
    });
    const roleId = thread?.activeRecruitingRoleId;
    if (!roleId)
      throw new Error("next_from_role needs this conversation's saved role, and none is saved.");
    const actor = { spaceId: call.scope.spaceId, userId: call.scope.userId };
    const target = args.next_from_role;
    const batch = await nextRoleContactBatch(
      deps.prisma,
      actor,
      roleId,
      target,
      await lookedUpContacts(deps.prisma, actor),
    );
    let note: string | undefined;
    const ref = `emails:${call.operationId}`;
    if (batch.remaining) {
      const started = await startWorkEstimate(deps.prisma, runOf(call), {
        ref,
        kind: "emails",
        people: batch.remaining + batch.people.length,
      }).catch(() => null);
      if (started?.estimateMs) note = workStartNote("emails", started.estimateMs);
    } else await finishWorkEstimate(deps.prisma, call.scope.spaceId, ref).catch(() => undefined);
    if (!batch.people.length)
      return {
        result: {
          without_linkedin: batch.withoutProfile,
          summary: {
            looked_up: 0,
            already_looked_up: batch.alreadyLookedUp,
            without_linkedin: batch.withoutProfile.length,
          },
        },
      };
    if (batch.withoutProfile.length) withoutLinkedin.set(call, batch.withoutProfile);
    const { next_from_role: _next, people: _people, ...rest } = args;
    return {
      args: {
        ...rest,
        people: batch.people,
        next_from_role: target,
        remaining_after: batch.remaining,
      },
      ...(note ? { note } : {}),
    };
  };
}

/** After a read: the inbox receipt, a candidate email's files and the lookup's countdown. */
export function connectorReadDone(deps: ConnectorStepsDeps) {
  return async (
    call: ToolCall,
    tool: Pick<ConnectorTool, "name" | "route">,
    effectId: string,
    raw: unknown,
    returned: unknown,
  ): Promise<unknown> => {
    let result = returned;
    const route = tool.route;
    if (
      deps.artifacts &&
      route?.connectorId === "mcp" &&
      route.resourceId &&
      result &&
      typeof result === "object" &&
      !Array.isArray(result)
    ) {
      const thread = await deps.prisma.thread.findFirst({
        where: { id: call.scope.threadId, spaceId: call.scope.spaceId, userId: call.scope.userId },
        select: { groupId: true },
      });
      const attachments = [];
      for (const email of emailsWithAttachments(route.toolName, raw).slice(
        0,
        MAX_ATTACHMENT_EMAILS,
      )) {
        const saved = await saveEmailAttachments(
          { prisma: deps.prisma, artifacts: deps.artifacts },
          {
            spaceId: call.scope.spaceId,
            userId: call.scope.userId,
            botId: call.scope.botId,
            groupId: thread?.groupId ?? null,
            runId: call.operationId,
            sourceId: route.resourceId,
          },
          email,
          { download: true, signal: call.signal },
        ).catch(() => []);
        for (const { id, ...file } of saved)
          attachments.push({ artifactId: id, emailId: email.id, ...file });
      }
      if (attachments.length)
        result = {
          ...(result as Record<string, unknown>),
          savedAttachments: attachments,
          savedAttachmentsNote: EMAIL_ATTACHMENTS_NOTE,
        };
    }
    // The display worker reads file IDs from the completed attachment writes.
    deferRecruitingInboxReceipt(deps.jobs, tool.route, effectId);
    if (tool.name.endsWith("__find_emails")) {
      if (route?.toolName === "native_find_emails" && lookupPending(raw)) {
        const { spaceId, userId, threadId, botId, roleId } = call.scope;
        await armEmailLookupWait(deps, { spaceId, userId, threadId, botId, effectId, roleId: roleId ?? undefined });
      }
      const note = await contactLookupCountdownNote(deps.prisma, runOf(call)).catch(() => null);
      if (note) result = withWorkNote(result, note);
      const skipped = withoutLinkedin.get(call);
      if (skipped && result && typeof result === "object" && !Array.isArray(result))
        result = { ...result, without_linkedin: skipped };
    }
    return result;
  };
}
