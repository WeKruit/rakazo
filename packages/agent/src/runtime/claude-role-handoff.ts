import type { RoleSource } from "@rakazo/adapters/modules/recruiting/roles/role-start";

type RequestSource = RoleSource & { words?: string };

interface Handoff {
  address: string;
  source: RequestSource;
  opening: boolean;
  callId?: string;
  receipt?: string;
}

/** A prepared role address and an accepted native delivery are separate facts. */
export class RoleHandoffs {
  private readonly requests: Handoff[] = [];

  prepare(address: string, source: RequestSource, opening = false) {
    // Multiple recruiter messages can reach one role in a turn. A retry selects the
    // same request again without losing its receipt or replacing another request.
    const index = this.requests.findIndex((item) =>
      item.address === address &&
      item.source.messageId === source.messageId &&
      item.source.originalRequestId === source.originalRequestId &&
      (source.materialRef || item.source.materialRef
        ? item.source.materialRef === source.materialRef
        : item.source.materialMessageId === source.materialMessageId),
    );
    const previous = index < 0 ? undefined : this.requests.splice(index, 1)[0];
    this.requests.push(previous ?? { address, source, opening });
  }

  private selected(address: string) {
    return this.requests.findLast((item) => item.address === address);
  }

  source(address: string) {
    const handoff = this.selected(address);
    return handoff?.receipt ? undefined : handoff?.source;
  }

  submitting(address: string, callId: string) {
    const handoff = this.selected(address);
    if (handoff && !handoff.receipt) handoff.callId = callId;
  }

  acknowledge(callId: string, receipt: string) {
    for (const entry of this.requests)
      if (entry.callId === callId) {
        entry.receipt = receipt;
        return entry.opening;
      }
    return false;
  }

  beforeStop() {
    const prepared = this.requests.filter((item) => !item.callId);
    const uncertain = this.requests.filter((item) => item.callId && !item.receipt);
    if (!prepared.length && !uncertain.length) return undefined;
    return [
      "Prepared role chats with no assignment sent yet:",
      ...prepared.map(({ address, source }) => JSON.stringify({
        address, recruiterMessageId: source.messageId, originalRequestId: source.originalRequestId,
      })),
      ...(uncertain.length ? ["A native send was submitted without a verified delivery receipt for these addresses: " + uncertain.map(({ address }) => address).join(", ") + "."] : []),
    ].join(" ");
  }
}
