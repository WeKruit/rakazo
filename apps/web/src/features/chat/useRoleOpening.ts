import type { ThreadSnapshot } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

/** Follow the delivery of the last request made in this browser's current conversation. */
export function useRoleOpening(
  visit: string | null,
  snapshot: ThreadSnapshot | null | undefined,
  open?: (groupId: string) => void,
) {
  const [request, setRequest] = useState<{
    visit: string;
    groupId: string;
    nonce: string;
  } | null>(null);
  const previousVisit = useRef(visit);
  const consumed = useRef<string | null>(null);
  const follow = useCallback((groupId: string, nonce: string, destinationVisit = visit) => {
    if (destinationVisit && groupId.startsWith("recruiting-global-")) {
      setRequest({ groupId, nonce, visit: destinationVisit });
    }
  }, [visit]);

  useEffect(() => {
    if (previousVisit.current !== visit) {
      previousVisit.current = visit;
      if (request && request.visit !== visit) setRequest(null);
    }
    if (!open || !request || request.visit !== visit || snapshot?.groupId !== request.groupId) return;
    for (const message of snapshot.messages) {
      if (message.role !== "bot") continue;
      for (const block of message.blocks) {
        if (block.kind === "role_link" && block.openingRequestMessageId && block.openedFromClientNonce === request.nonce) {
          if (consumed.current === request.nonce) return;
          consumed.current = request.nonce;
          setRequest(null);
          open(block.groupId);
          return;
        }
      }
    }
  }, [open, request, snapshot, visit]);
  return follow;
}
