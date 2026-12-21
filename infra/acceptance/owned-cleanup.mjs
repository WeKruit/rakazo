/**
 * A saved new_role receipt names the original recruiter message. Reads, forwarded
 * assignments and list differences cannot prove a role belongs to this play.
 */
export function ownedRoleGroups({ home, previous, actions, messages, prepared, restored }) {
  if (restored) return [];
  const own = new Set();
  for (const ref of actions) {
    if (ref.groupId !== home || !Number.isInteger(ref.seq)) continue;
    const message = messages.find((m) => m.seq === ref.seq && m.role === "user" && !m.internal);
    if (message?.id && (!ref.messageId || message.id === ref.messageId)) own.add(message.id);
  }
  const groups = new Set();
  // prepareTemplateRole and verifyPreparedRole verify the nonce, delivery and
  // receiver's reply before the conversation snapshot is taken.
  if (prepared?.clientNonce && prepared.requestId && prepared.deliveryId &&
      prepared.openingReplyId && prepared.groupId?.startsWith("role-"))
    groups.add(prepared.groupId);
  for (const message of messages) {
    if (message.role !== "bot" || message.internal) continue;
    for (const block of message.blocks ?? []) {
      if (block.kind === "role_link" && own.has(block.openingRequestMessageId) &&
          block.groupId?.startsWith("role-") && !previous.has(block.groupId))
        groups.add(block.groupId);
    }
  }
  return [...groups];
}
