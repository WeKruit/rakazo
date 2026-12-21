import { describe, expect, it } from "vitest";
import { RoleHandoffs } from "./claude-role-handoff.js";

describe("native role handoff", () => {
  it("keeps the same opening receipt when a retry adds background to the bound brief", () => {
    const handoffs = new RoleHandoffs();
    const source = { messageId: "request", materialRef: "artifact" };
    handoffs.prepare("role-a", source, true);
    expect(handoffs.source("role-a")).toEqual(source);
    handoffs.submitting("role-a", "call");
    handoffs.acknowledge("call", "receipt");
    handoffs.prepare("role-a", { ...source, materialMessageId: "background" }, true);
    expect(handoffs.beforeStop()).toBeUndefined();
  });

  it("keeps two independent requests to the same role until each gets its own receipt", () => {
    const handoffs = new RoleHandoffs();
    handoffs.prepare("role-a", { messageId: "first" }, true);
    handoffs.submitting("role-a", "open-call");
    handoffs.prepare("role-a", { messageId: "second" });
    handoffs.prepare("role-b", { messageId: "second" });
    handoffs.submitting("role-a", "change-call");
    handoffs.acknowledge("change-call", "change-accepted");
    expect(handoffs.beforeStop()).toContain("role-a");
    expect(handoffs.beforeStop()).toContain("role-b");
    expect(handoffs.acknowledge("open-call", "open-accepted")).toBe(true);
    expect(handoffs.beforeStop()).not.toContain("role-a");
    handoffs.submitting("role-b", "other-call");
    handoffs.acknowledge("other-call", "other-accepted");
    expect(handoffs.beforeStop()).toBeUndefined();
  });

  it("closes a new opening only on its own native delivery receipt", () => {
    const handoffs = new RoleHandoffs();
    handoffs.prepare("new-role", { messageId: "opening" }, true);
    handoffs.prepare("old-role", { messageId: "another task" });
    handoffs.submitting("new-role", "open-call");
    handoffs.submitting("old-role", "other-call");
    expect(handoffs.acknowledge("unknown-call", "msg-1")).toBe(false);
    expect(handoffs.acknowledge("other-call", "msg-2")).toBe(false);
    expect(handoffs.acknowledge("open-call", "msg-3")).toBe(true);
  });
  it("keeps opening separate from submitting and isolates each original request", () => {
    const handoffs = new RoleHandoffs();
    handoffs.prepare("role-a", { messageId: "first" });
    handoffs.prepare("role-b", { messageId: "second" });
    expect(handoffs.beforeStop()).toContain("first");
    handoffs.submitting("role-a", "native-1");
    expect(handoffs.beforeStop()).not.toContain("first");
    expect(handoffs.beforeStop()).toContain("second");
    handoffs.prepare("role-a", { messageId: "revised" });
    handoffs.acknowledge("native-1", "original-receipt");
    expect(handoffs.beforeStop()).toContain("revised");
  });
});
