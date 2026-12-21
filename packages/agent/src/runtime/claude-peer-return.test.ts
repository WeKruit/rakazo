import { describe, expect, it } from "vitest";
import {
  acknowledgePeerReturn,
  currentReturnReceipt,
  type PeerReturn,
  reservePeerReturn,
  sourceCallForReceipt,
} from "./claude-peer-return.js";

describe("native role updates to Kruit", () => {
  const request: PeerReturn = { runId: "role-run", replyAddress: "kruit" };
  const reserve = (current: PeerReturn, call: string, hash = "same body") => {
    const result = reservePeerReturn(current, call, hash);
    if ("reason" in result) throw Error(result.reason);
    return result;
  };

  it("admits two original sends on one input even if their bodies match", () => {
    const first = acknowledgePeerReturn(reserve(request, "a"), "a", "message-a");
    const second = acknowledgePeerReturn(reserve(first, "b"), "b", "message-b");
    expect(currentReturnReceipt(second)).toBe("message-b");
    for (const call of ["a", "b"]) {
      expect(reservePeerReturn(second, call, "changed text")).toHaveProperty("reason");
    }
  });

  it("accepts concurrent distinct sends and settles after both original receipts arrive", () => {
    const first = reserve(request, "a");
    expect(reservePeerReturn(first, "a", "same body")).toHaveProperty("reason");
    const second = reserve(first, "b");
    expect(sourceCallForReceipt(second, "unseen", "same body")).toBeUndefined();
    const later = acknowledgePeerReturn(second, "b", "message-b");
    expect(currentReturnReceipt(later)).toBeUndefined();
    expect(sourceCallForReceipt(later, "message-b", "same body")).toBe("b");
    expect(sourceCallForReceipt(later, "message-a", "same body")).toBe("a");
    expect(currentReturnReceipt(acknowledgePeerReturn(later, "a", "message-a"))).toBe("message-b");
  });

  it("keeps a previously recorded single native return settled", () => {
    const saved = { ...request, callId: "original", receipt: "original-message" };
    expect(currentReturnReceipt(saved)).toBe("original-message");
    expect(reservePeerReturn(saved, "original", "hash")).toHaveProperty("reason");
  });
});
