interface RequestSource {
  messageId: string;
  materialMessageId?: string;
  originalRequestId?: string | null;
  words?: string;
}

interface Handoff {
  source: RequestSource;
  opening: boolean;
  callId?: string;
  receipt?: string;
}

/** A prepared role address and an accepted native delivery are separate facts. */
export class RoleHandoffs {
  private readonly addresses = new Map<string, Handoff>();

  prepare(address: string, source: RequestSource, opening = false) {
    const previous = this.addresses.get(address);
    if (previous?.source.messageId !== source.messageId ||
        previous.source.originalRequestId !== source.originalRequestId ||
        previous.source.materialMessageId !== source.materialMessageId)
      this.addresses.set(address, { source, opening });
  }

  source(address: string) {
    const handoff = this.addresses.get(address);
    return handoff?.receipt ? undefined : handoff?.source;
  }

  submitting(address: string, callId: string) {
    const handoff = this.addresses.get(address);
    if (handoff && !handoff.receipt) handoff.callId = callId;
  }

  acknowledge(callId: string, receipt: string) {
    for (const entry of this.addresses.values())
      if (entry.callId === callId) {
        entry.receipt = receipt;
        return entry.opening;
      }
    return false;
  }

  beforeStop() {
    const prepared = [...this.addresses].filter(([, item]) => !item.callId);
    const uncertain = [...this.addresses].filter(([, item]) => item.callId && !item.receipt);
    if (!prepared.length && !uncertain.length) return undefined;
    return [
      "Prepared role chats with an assignment still to review:",
      ...prepared.map(([address, { source }]) => JSON.stringify({
        address, recruiterMessageId: source.messageId, originalRequestId: source.originalRequestId,
      })),
      ...(uncertain.length ? ["A native send was submitted without a verified delivery receipt for these addresses: " + uncertain.map(([address]) => address).join(", ") + ". Check its original receipt or destination before reporting delivery or retrying."] : []),
      "Check what the recruiter actually authorized. For any work still requested, use native SendMessage to pass the original assignment to its role now, and read the delivery result. If opening the role alone satisfied the request, finish without assigning more work. Report progress only from a receipt.",
    ].join(" ");
  }
}
