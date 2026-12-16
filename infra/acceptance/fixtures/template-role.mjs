import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { groupsOf } from "../real-user-session.mjs";

/** Submit the ordinary New role form and bind setup to its receiver-side delivery receipt. */
export async function prepareTemplateRole(rpc, { title, brief }, wait = sleep) {
  await rpc("onboarding/ensureRecruiting", {});
  const homes = (await groupsOf(rpc)).filter((group) => group.id.startsWith("recruiting-global-"));
  if (homes.length !== 1) throw new Error("The authenticated recruiter has no unique Kruit conversation.");
  const home = homes[0].id;
  const before = Date.now();
  const clientNonce = randomUUID();
  await rpc("threads/followUp", {
    groupId: home, newRole: true, clientNonce,
    text: `Open a role named "${title}". ${brief} Save this role only. I will give you the recruiting task in its conversation. No sourcing or sending.`,
  });
  do {
    const { messages } = await rpc("threads/messages", { groupId: home });
    const link = messages.flatMap((m) => m.role === "bot" ? m.blocks : [])
      .find((b) => b.kind === "role_link" && b.openedFromClientNonce === clientNonce);
    if (link?.assignmentDeliveryId && messages.some((m) => m.role === "user" && m.id === link.openingRequestMessageId)) {
      const { threadId } = await rpc("threads/get", { groupId: link.groupId });
      const { role } = await rpc("recruiting/getWorkspace", { threadId });
      if (!role?.id || role.title !== title || role.sourceThreadId !== threadId)
        throw new Error("The delivered conversation does not own the requested role.");
      return {
        groupId: link.groupId, threadId, roleId: role.id, title, before, clientNonce,
        requestId: link.openingRequestMessageId, deliveryId: link.assignmentDeliveryId,
      };
    }
    await wait(1000);
  } while (Date.now() - before < 150000);
  throw new Error("The role for this play did not receive its opening request.");
}

/** A delivered opening can still be running in the receiving conversation. */
export async function verifyPreparedRole(rpc, role, wait = sleep) {
  const until = Date.now() + 60_000;
  do {
    const group = (await groupsOf(rpc)).find((group) => group.id === role.groupId);
    if (group && !group.working && !group.needsInput) {
      const { messages } = await rpc("threads/messages", { groupId: role.groupId, includeReplySources: true });
      // The role answers its own copy of the forwarded opening, or the original itself.
      const opening = new Set([role.requestId, ...messages
        .filter((m) => m.role === "user" && m.forwardedFromKruit).slice(0, 1).map((m) => m.id)]);
      const reply = messages.findLast((m) => m.role === "bot" && !m.internal &&
        m.requestMessageIds?.some((id) => opening.has(id)));
      if (reply) return { ...role, openingReplyId: reply.id };
    }
    await wait(1000);
  } while (Date.now() < until);
  throw new Error("The receiving role did not finish its opening request before template setup ended.");
}

/** Check both active and archived recruiting workspaces, including roles with an empty chat. */
export async function newRoleGroups(rpc, previousGroupIds) {
  const ids = [];
  for (const archived of [false, true]) {
    let offset = 0;
    do {
      const page = await rpc("groups/page", { archived, rolesOnly: true, offset });
      ids.push(...page.items.map((g) => g.id).filter((id) => !previousGroupIds.has(id)));
      offset = page.nextOffset;
    } while (offset != null);
  }
  return ids;
}
