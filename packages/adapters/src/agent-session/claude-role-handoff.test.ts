import { describe, expect, it } from "vitest";
import { RoleHandoffs } from "./claude-role-handoff.js";

describe("native role handoff", () => {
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
