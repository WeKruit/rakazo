import { describe, expect, it } from "vitest";
import { RoleHandoffs, roleResults } from "./claude-role-handoff.js";

describe("native role handoff", () => {
  it("keeps the same opening receipt when a retry adds background to the bound brief", () => {
    const handoffs = new RoleHandoffs();
    const source = { messageId: "request", materialRef: "artifact" };
    handoffs.prepare("role-a", source, true);
    expect(handoffs.source("role-a")).toEqual(source);
    handoffs.submitting("role-a", "call");
    handoffs.acknowledge("call", "receipt");
    handoffs.prepare("role-a", { ...source, materialMessageIds: ["background"] }, true);
    expect(handoffs.beforeStop()).toBeUndefined();
  });

  it("reuses the receipt for the same verified draft and corrections", () => {
    const handoffs = new RoleHandoffs();
    const source = () => ({ messageId: "request", materialMessageIds: ["draft", "edit"] });
    handoffs.prepare("role-a", source());
    handoffs.submitting("role-a", "call");
    handoffs.acknowledge("call", "receipt");
    handoffs.prepare("role-a", source());
    expect(handoffs.source("role-a")).toBeUndefined();
    handoffs.prepare("role-a", { messageId: "request", materialMessageIds: ["another"] });
    expect(handoffs.source("role-a")?.materialMessageIds).toEqual(["another"]);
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

describe("role return evidence", () => {
  const note = {
    id: "note", roleId: "one", candidateKey: "sourced:a", body: "private", attachments: [],
    createdBy: "agent", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z",
    notesPage: "https://example.test/notes",
  };

  it("keeps the exact forwarded source and call without copying private contents", () => {
    const results = roleResults("role-one");
    const create = { operation: "create", candidateKey: note.candidateKey };
    results.record("recruiting_notes", "c", note, "a", create);
    results.record("recruiting_notes", "c", note, "a", create);
    results.record("recruiting_notes", "foreign", { ...note, roleId: "two" }, "a", create);
    results.record("recruiting_notes", "unknown", note, undefined, create);
    results.record("recruiting_notes", "read", note, "a", { operation: "list" });
    expect(results.report("ok", ["b"])).toBe("ok");
    expect(JSON.parse(results.report("ok", ["a", "b"]).split("\n").at(-1)!)).toEqual([{
      sourceMessageId: "a", toolCallId: "c", operation: "create", roleId: "one",
      candidateKey: note.candidateKey, id: note.id, updatedAt: note.updatedAt, notesPage: note.notesPage,
    }]);
  });

  it("removes only the deleted note even if an earlier update finishes late", () => {
    const results = roleResults("role-one");
    const update = { operation: "update", id: note.id };
    results.record("recruiting_notes", "u", note, "a", update);
    results.record("recruiting_notes", "v", { ...note, id: "other", notesPage: undefined }, "a", { ...update, id: "other" });
    results.record("recruiting_notes", "d", { ok: true }, "b", { operation: "delete", id: note.id });
    results.record("recruiting_notes", "late", note, "a", update);
    const receipts = JSON.parse(results.report("ok", ["a"]).split("\n").at(-1)!);
    expect(receipts).toMatchObject([{ operation: "update", id: "other", toolCallId: "v" }]);
    expect(receipts[0]).not.toHaveProperty("notesPage");
  });

  it("keeps validated subsets in completion order for this role only", () => {
    const results = roleResults("role-one");
    const subset = { operation: "subset", roleId: "one", roleRevisionId: "rev", round: 1, criterion: "sales",
      populationCount: 0, members: [], otherReviewed: [], count: 0, unresolvedKeys: [], complete: true };
    results.record("recruiting_candidates", "b", subset);
    results.record("recruiting_candidates", "a", { ...subset, criterion: "support" });
    results.record("recruiting_candidates", "forward", subset, "prior");
    results.record("recruiting_candidates", "other", { ...subset, roleId: "two" });
    results.record("recruiting_candidates", "bad", { ...subset, count: 1 });
    expect(JSON.parse(results.report("ok", ["later"]).split("\n").at(-1)!)).toEqual([subset, { ...subset, criterion: "support" }]);
  });
});
