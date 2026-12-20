type PeerRequest = {
  replyAddress: string;
  sourceMessageId?: string;
  request?: string;
};

type NativeSend = { callId: string; outgoingHash?: string; receipt?: string };

export type PeerReturn = PeerRequest &
  Partial<NativeSend> & {
    runId: string;
    following?: PeerRequest;
    earlier?: NativeSend[];
  };

export function peerSends(current: PeerReturn): NativeSend[] {
  const { callId, outgoingHash, receipt } = current;
  return [...(current.earlier ?? []), ...(callId ? [{ callId, outgoingHash, receipt }] : [])];
}

export function currentReturnReceipt(current: PeerReturn) {
  return current.earlier?.some((send) => !send.receipt) ? undefined : current.receipt;
}

export function reservePeerReturn(current: PeerReturn, callId: string, outgoingHash: string) {
  const earlier = peerSends(current);
  const original = earlier.find((send) => send.callId === callId);
  if (original)
    return {
      reason: original.receipt
        ? "Kruit's delivery receipt is already recorded for this native tool call."
        : "This native tool call has no confirmed outcome; it may already have been delivered.",
    };
  const { receipt: _receipt, ...request } = current;
  return { ...request, ...(earlier.length ? { earlier } : {}), callId, outgoingHash };
}

export function acknowledgePeerReturn(
  current: PeerReturn,
  callId: string,
  receipt: string,
): PeerReturn {
  if (current.callId === callId) return { ...current, receipt };
  if (!current.earlier?.some((send) => send.callId === callId)) return current;
  return {
    ...current,
    earlier: current.earlier.map((send) => (send.callId === callId ? { ...send, receipt } : send)),
  };
}

/** Bind a verified incoming receipt to its sender for recovery. Concurrent sends
 * with identical bodies can only be distinguished by their SDK receipts. */
export function sourceCallForReceipt(current: PeerReturn, messageId: string, hash: string) {
  const sends = peerSends(current);
  const recorded = sends.find((send) => send.receipt === messageId);
  if (recorded) return recorded.callId;
  const pending = sends.filter((send) => !send.receipt && send.outgoingHash === hash);
  return pending.length === 1 ? pending[0]?.callId : undefined;
}
