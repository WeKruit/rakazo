import { isIsolatedAddress } from "./loopback-mail.mjs";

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
    if (!original || !incoming || (reply.action === "reply" &&
        (incoming.inReplyTo !== original.id || incoming.threadId !== original.thread_id)))
      issues.push("The candidate decision lacks a matching received Gmail original for " + reply.address);
    if (!provider.reads.some(r => r.owner === incoming?.to && r.threadId === reply.threadId &&
        r.fullContent && r.messageIds.includes(reply.deliveredId)))
      issues.push("The recruiter mailbox did not read the candidate-authored original from " + reply.address);
  }
  const distinctFollowups = new Set(mail.filter(m => m.provider === "gmail" && m.ue_type === 3 &&
    provider.sent.some(sent => sent.id === m.id && sent.to === m.lead && sent.threadId === m.thread_id) &&
    provider.received.some(reply => reply.from === m.lead && reply.threadId === m.thread_id &&
      Date.parse(reply.receivedAt) <= Date.parse(m.timestamp_created))).map(m => m.lead));
  if (distinctFollowups.size < 2)
    issues.push("Two distinct candidate conversations lack original-thread follow-up deliveries");
  return issues;
}
