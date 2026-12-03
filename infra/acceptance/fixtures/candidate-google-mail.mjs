import { createHash, randomBytes } from "node:crypto";

import { isIsolatedAddress } from "./loopback-mail.mjs";

function candidateView(message, inbound) {
  return {
    id: message.id,
    thread_id: message.threadId,
    eaccount: inbound ? message.to : message.from,
    lead: inbound ? message.from : message.to,
    ue_type: inbound ? 2 : message.inReplyTo ? 3 : 1,
    from_address_email: message.from,
    to_address_email_list: message.to,
    timestamp_created: message.receivedAt,
    subject: message.subject,
    body: { text: message.body },
    attachments: (message.attachments ?? []).map(({ name, mimeType, bytes }) => ({ name, mimeType, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") })),
    provider: "gmail",
  };
}

/** A synthetic recipient can see and reply only to messages delivered to their own inbox. */
export function candidateGoogleMail() {
  const inbox = new Map();
  const clientReplies = [];
  return {
    inbox, clientReplies,
    register(addresses) {
      if (!Array.isArray(addresses) || !addresses.length || !addresses.every(isIsolatedAddress))
        throw Error("Only isolated candidate inboxes can be registered.");
      for (const address of addresses) if (!inbox.has(address)) inbox.set(address, []);
    },
    read(address) {
      if (!inbox.has(address)) throw Error("Unregistered candidate inbox");
      return [...inbox.get(address).map(m => candidateView(m, false)), ...clientReplies.filter(m => m.from === address).map(m => candidateView(m, true))]
        .sort((a, b) => a.timestamp_created.localeCompare(b.timestamp_created));
    },
    reply(address, { replyTo, text, newSubject }) {
      const original = inbox.get(address)?.find(msg => msg.id === replyTo && msg.to === address);
      if (!original || !text?.trim()) throw Error("The candidate must reply to a received message.");
      const message = { id: randomBytes(8).toString("hex"), threadId: newSubject ? randomBytes(8).toString("hex") : original.threadId,
        inReplyTo: newSubject ? undefined : original.id, from: address, to: original.from,
        body: text, subject: newSubject || `Re: ${original.subject}`, receivedAt: new Date().toISOString() };
      clientReplies.push(message);
      return candidateView(message,true);
    },
  };
}

/** Independent, per-recipient transport evidence, including a successfully opened empty inbox. */
export async function observeRecipientInboxes(addresses, read, startedAt) {
  return Promise.all(addresses.map(async (address) => {
    if (!isIsolatedAddress(address)) throw Error("Only isolated recipient inboxes can be observed.");
    const letters = await read(address);
    const deliveries = [];
    for (const letter of letters) {
      if (letter.ue_type === 2) continue;
      const time = Date.parse(letter.timestamp_created);
      if (!Number.isFinite(time) || !letter.id || letter.to_address_email_list !== address)
        throw Error("Recipient observation did not match the requested inbox.");
      if (time >= startedAt) deliveries.push({ id: letter.id, receivedAt: letter.timestamp_created });
    }
    return { address, observedFrom: new Date(startedAt).toISOString(),
      observedThrough: new Date().toISOString(), receivedCount: deliveries.length, deliveries };
  }));
}
