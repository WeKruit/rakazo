import { describe, expect, it } from "vitest";
import {
  admitRoleReturn,
  forwardRoleCardNonce,
  originRoleFindings,
} from "./role-return.js";

describe("role results returned to the originating conversation", () => {
  const result = {
    originSessionId: "kruit-session",
    originRunId: "kruit-run",
    receiptId: "receipt-1",
    findings: "Ada matches the role. The send receipt is recorded.",
  };

  it("emits a verified return once and drops the same return after a restart", () => {
    const first = admitRoleReturn(new Set(), result);
    expect(first.admit).toBe(true);
    const restarted = admitRoleReturn(new Set([first.key]), result);
    expect(restarted).toEqual({ admit: false, key: first.key });
    expect(admitRoleReturn(new Set([first.key]), { ...result, receiptId: "receipt-2" }).admit).toBe(
      true,
    );
  });

  it("does not emit a return that has no receipt or no findings", () => {
    expect(admitRoleReturn(new Set(), { ...result, receiptId: " " }).admit).toBe(false);
    expect(admitRoleReturn(new Set(), { ...result, findings: "" }).admit).toBe(false);
  });

  it("carries the findings and receipts, and does not leave the asker in the role chat", () => {
    const text = originRoleFindings(result.findings, ["receipt-1", "receipt-1"]);
    expect(text).toContain(result.findings);
    expect(text).toContain("Verified receipts: receipt-1.");
    expect(text.toLowerCase()).not.toContain("own chat");
    expect(forwardRoleCardNonce("group-1")).toBe("forward-role:group-1");
    expect(forwardRoleCardNonce("group-1")).toBe(forwardRoleCardNonce("group-1"));
  });
});
