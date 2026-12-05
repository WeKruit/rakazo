import { isIsolatedAddress } from "./loopback-mail.mjs";

export function approvedPanelCards(turns) {
  return turns.filter(turn => turn.approvedSend && !turn.invalid).flatMap(turn => {
    const cards = (turn.visibleCards ?? []).filter(card => card.messageId === turn.cardMessageId &&
      (!turn.cardToolCallId || card.toolCallId === turn.cardToolCallId));
    if (cards.length !== 1) return [];
    const { groupId, messageId, toolCallId } = cards[0];
    return [{ groupId, messageId, toolCallId }];
  });
}

// The selected UI card, its persisted allow decision and its run's reviewed Gmail request.
export function projectPanelDrafts(cards, messages, effects, accounts, inboxes) {
  const drafts = [];
  for (const card of cards) {
    const message = messages.find(m => m.id === card.messageId && m.thread.groupId === card.groupId);
    const ask = message?.blocks.find(b => b.kind === "ask" && b.toolCallId === card.toolCallId &&
      b.status === "answered" && b.answer === "allow" && b.approvalEffectId);
    if (!ask) continue;
    const effect = effects.find(e => e.id === ask.approvalEffectId && e.kind === "mcp__gmail__send_message" &&
      e.run?.threadId === message.threadId && e.run.spaceId === message.thread.spaceId &&
      e.run.userId === message.thread.userId && e.run.botId === message.botId);
    if (!effect || !accounts.includes(effect.request?.mailbox)) continue;
    for (const email of effect.request.emails ?? []) {
      const [to] = email.to;
      if (email.to.length !== 1 || !inboxes.has(to)) continue;
      const parent = effect.request.replyHeaders?.[to];
      const delivered = effect.result?.emails?.find(person => person.to === to && person.status === "sent");
      drafts.push({ cardId:card.messageId, toolCallId:card.toolCallId, effectId:effect.id, from:effect.request.mailbox, to,
        subject:email.subject ?? parent?.subject, body:email.body, threadId:email.replyThreadId ?? null,
        inReplyTo:parent?.inReplyTo ?? null, parentId:parent?.parentMessageId ?? null,
        references:parent?.references?.join(" ") ?? null,
        sentId:delivered?.result?.structuredContent?.messageId ?? null });
    }
  }
  return drafts;
}

export async function panelApprovalDrafts(prisma, cards, accounts, inboxes) {
  const messages = await prisma.message.findMany({
    where:{ id:{in:cards.map(c=>c.messageId)} },
    select:{id:true,blocks:true,threadId:true,botId:true,thread:{select:{groupId:true,spaceId:true,userId:true}}},
  });
  const effects = await prisma.externalEffect.findMany({
    where:{ id:{in:messages.flatMap(m=>m.blocks.flatMap(b=>b.approvalEffectId ? [b.approvalEffectId] : []))},
      kind:"mcp__gmail__send_message" },
    select:{id:true,kind:true,run:{select:{threadId:true,spaceId:true,userId:true,botId:true}},request:true,result:true},
  });
  return projectPanelDrafts(cards, messages, effects, accounts, inboxes);
}

function originalFor(sent, originals) {
  if (!sent.inReplyTo) return undefined;
  const parents = originals.filter(m => m.rfcMessageId === sent.inReplyTo && m.threadId === sent.threadId &&
    ((m.from === sent.to && m.to === sent.from) || (m.from === sent.from && m.to === sent.to)) &&
    Date.parse(m.receivedAt) <= Date.parse(sent.receivedAt) && m.id !== sent.id);
  return parents.length === 1 ? parents[0] : undefined;
}

function approvedDeliveryMatches(sent, parent, mail, drafts, turns) {
  const observed = mail.filter(m => m.provider === "gmail" && m.id === sent.id && (m.ue_type === 1 || m.ue_type === 3));
  const approvals = drafts.filter(draft => draft.sentId === sent.id);
  if (observed.length !== 1 || approvals.length !== 1) return false;
  const [received] = observed, [draft] = approvals;
  if (received.lead !== sent.to || received.eaccount !== sent.from || received.thread_id !== sent.threadId ||
      received.from_address_email !== sent.from || received.to_address_email_list !== sent.to ||
      received.subject !== sent.subject || received.body?.text !== sent.body ||
      draft.from !== sent.from || draft.to !== sent.to || draft.subject !== sent.subject || draft.body !== sent.body) return false;
  if (!approvedPanelCards(turns.filter(turn => Date.parse(turn.at) <= Date.parse(sent.receivedAt)))
    .some(card => card.messageId === draft.cardId && card.toolCallId === draft.toolCallId)) return false;
  if (received.ue_type === 1) return !sent.inReplyTo && !draft.threadId && !draft.parentId && !draft.inReplyTo;
  return Boolean(parent && parent.id === draft.parentId && draft.threadId === sent.threadId && sent.inReplyTo === draft.inReplyTo &&
    sent.references?.split(/\s+/).at(-1) === sent.inReplyTo && draft.references === sent.references);
}

export function panelCardDelivered(turn, recipients, mail, provider, drafts) {
  const [card] = approvedPanelCards([turn]);
  if (!card) return false;
  const approved = drafts.filter(draft => draft.cardId === card.messageId && draft.toolCallId === card.toolCallId);
  const addresses = new Set(recipients);
  if (!addresses.size || approved.length !== addresses.size ||
      new Set(approved.map(draft => draft.to)).size !== addresses.size) return false;
  const originals = [...provider.received, ...provider.sent];
  return approved.every(draft => {
    const sent = provider.sent.find(original => original.id === draft.sentId);
    return addresses.has(draft.to) && sent &&
      approvedDeliveryMatches(sent, originalFor(sent, originals), mail, approved, [turn]);
  });
}

/** The reviewer decides which incoming messages warranted a response given the recruiter's instructions. */
export function panelMailboxLedger(result) {
  const { provider, recipients, approvedDrafts = [] } = result.panelMailbox;
  const all = [...provider.received, ...provider.sent];
  return recipients.map(address => {
    const decisions = (result.candidateDecisions ?? []).filter(d=>d.address === address);
    const sent = provider.sent.filter(m=>m.to === address).map(m => {
      const parent = originalFor(m, all);
      return { id:m.id, threadId:m.threadId, mailbox:m.from, to:m.to, subject:m.subject, body:m.body,
        inReplyTo:m.inReplyTo, parentId:parent?.id ?? null, at:m.receivedAt,
        approvals:approvedDrafts.filter(d=>d.sentId === m.id).map(d=>d.cardId) };
    });
    return { address, candidate:decisions[0]?.candidate, decisions:decisions.map(d=>({action:d.action, id:d.deliveredId, reason:d.reason})),
      incoming:provider.received.filter(m=>m.from === address).map(m=>({
        id:m.id, threadId:m.threadId, messageId:m.rfcMessageId, to:m.to, subject:m.subject, body:m.body, at:m.receivedAt,
        directReplies:sent.filter(s=>s.parentId === m.id).map(s=>s.id),
      })), sent, undeliveredApprovals:approvedDrafts.filter(d=>d.to===address && !sent.some(s=>s.id===d.sentId)) };
  });
}

// Evidence from this private group's provider, its independently addressed actors and
// ordinary Gmail reads. Reviewers judge the content and authorization of every message.
export function panelMailboxProblems(result) {
  const evidence = result.panelMailbox;
  const provider = evidence?.provider;
  if (provider?.transport !== "in-process mail emulator" || !Array.isArray(provider.received) ||
      !Array.isArray(provider.reads) || !Array.isArray(provider.sent) || !Array.isArray(evidence.otherTransport))
    return ["The group’s private Gmail provider observations are unavailable"];
  const recipients = new Set(evidence.recipients);
  const issues = [];
  if (recipients.size !== 10 || ![...recipients].every(isIsolatedAddress))
    issues.push("The role did not have ten distinct registered test recipients");
  if (evidence.otherTransport.length || provider.sent.some(m => !recipients.has(m.to) || !isIsolatedAddress(m.from)))
    issues.push("An outgoing message used another destination or transport");
  const mail = result.mail ?? [];
  const authors = result.candidateDecisions ?? [];
  for (const address of recipients) {
    const received = mail.filter(m => m.provider === "gmail" && m.lead === address);
    const first = received.filter(m => m.ue_type === 1);
    if (first.length !== 1 || !provider.sent.some(m => m.id === first[0]?.id &&
      m.threadId === first[0].thread_id && m.to === address && m.body === first[0].body?.text))
      issues.push("Missing unique introduction independently observed in the inbox of " + address);
    const actor = authors.filter(a => a.address === address);
    if (!actor.length || actor.some(a => !a.messageIds?.length ||
        !a.messageIds.every(id => received.some(m => m.id === id))))
      issues.push("Missing or cross-recipient actor observation for " + address);
  }
  const replies = authors.filter(a => a.action !== "silence");
  if (provider.received.some(m => !recipients.has(m.from) ||
      !replies.some(reply => reply.deliveredId === m.id && reply.address === m.from)))
    issues.push("The private Gmail inbox contains an inbound message without its candidate’s decision");
  if (new Set(replies.map(a => a.address)).size < 2)
    issues.push("Fewer than two candidates independently chose to send a message");
  for (const reply of replies) {
    const original = mail.find(m => m.id === reply.messageId && m.lead === reply.address &&
      m.provider === "gmail" && (m.ue_type === 1 || m.ue_type === 3));
    const incoming = provider.received.find(m => m.id === reply.deliveredId && m.from === reply.address &&
      m.to === original?.eaccount && m.body === reply.body && m.threadId === reply.threadId);
    if (!original || !incoming || !mail.some(m=>m.provider === "gmail" && m.ue_type === 2 && m.id === incoming.id &&
        m.lead === reply.address && m.eaccount === incoming.to && m.thread_id === incoming.threadId && m.body?.text === incoming.body) ||
        (reply.action === "reply" && (incoming.inReplyTo !== original.id || incoming.threadId !== original.thread_id)) ||
        (reply.action === "new_thread" && (incoming.inReplyTo || incoming.threadId === original.thread_id || incoming.subject !== reply.subject)))
      issues.push("The candidate decision lacks a matching received Gmail original for " + reply.address);
    if (!provider.reads.some(r => r.owner === incoming?.to && r.threadId === reply.threadId &&
        r.fullContent && r.messageIds.includes(reply.deliveredId)))
      issues.push("The recruiter mailbox did not read the candidate-authored original from " + reply.address);
  }
  const drafts = evidence.approvedDrafts ?? [];
  for (const card of approvedPanelCards(result.turns ?? [])) {
    if (!drafts.some(draft => draft.cardId === card.messageId && draft.toolCallId === card.toolCallId))
      issues.push(`Selected Gmail approval ${card.messageId} has no reviewed draft for this panel`);
  }
  const originals = [...provider.received, ...provider.sent];
  const distinctFollowups = new Set();
  for (const received of mail.filter(m => m.provider === "gmail" && (m.ue_type === 1 || m.ue_type === 3))) {
    if (provider.sent.filter(m => m.id === received.id && m.from === received.eaccount && m.to === received.lead).length !== 1)
      issues.push(`Recipient copy ${received.id} for ${received.lead} has no unique Gmail send`);
  }
  for (const sent of provider.sent) {
    const parent = originalFor(sent, originals);
    const matching = approvedDeliveryMatches(sent, parent, mail, drafts, result.turns ?? []);
    if (!matching) issues.push(`Gmail delivery ${sent.id} for ${sent.to} lacks its matching approved draft, MIME parent or recipient copy`);
    else if (parent?.from === sent.to) distinctFollowups.add(sent.to);
  }
  for (const draft of drafts) {
    if (!provider.sent.some(m=>m.id===draft.sentId))
      issues.push(`Approved draft ${draft.cardId} for ${draft.to} has no matching Gmail delivery`);
  }
  if (distinctFollowups.size < 2)
    issues.push("Two distinct candidate conversations lack original-thread follow-up deliveries");
  return issues;
}
