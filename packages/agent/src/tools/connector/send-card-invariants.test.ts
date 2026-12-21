import { describe, expect, it } from "vitest";
import { sendEmailDefinition } from "./send-email.js";

describe("send card invariants", () => {
  it("a cancelled card adds no one: prepare only previews with dry_run", async () => {
    const writes: Record<string, unknown>[] = [];
    const reads: Record<string, unknown>[] = [];
    const addPeople = {
      name: "add_shortlist_leads",
      inputSchema: {
        type: "object",
        properties: { candidates: { type: "array" }, role_id: { type: "string" } },
      },
    };
    const definition = sendEmailDefinition(
      { prisma: { recruitingCandidate: { findMany: async () => [] } } } as never,
      {
        name: "send_email",
        description: "",
        parameters: { type: "object", properties: { role_id: { type: "string" } } },
        prepareSend: async (args: Record<string, unknown>) => args,
        dispatch: async () => ({ ok: true }),
      } as never,
      {
        activate: {
          name: "activate",
          inputSchema: { type: "object", properties: { role_id: { type: "string" } } },
        },
        addPeople,
      } as never,
      async (_tool, args) => {
        writes.push(args);
        return { ok: true } as never;
      },
      async (_tool, args) => {
        reads.push(args);
        return { wouldAdd: [{ email: "ada@example.test", first_name: "Ada" }] };
      },
    );
    const prepared = await definition.prepareSend!(
      {
        role_id: "role-1",
        people: [{ candidate_key: "ada", email: "ada@example.test", first_name: "Ada" }],
      },
      { invocationId: "call-1", scope: { roleId: "role-1" } } as never,
    );
    expect(writes).toEqual([]);
    expect(reads).toEqual([
      expect.objectContaining({
        dry_run: true,
        candidates: [expect.objectContaining({ candidate_key: "ada" })],
      }),
    ]);
    expect(prepared).toMatchObject({
      adding: [{ email: "ada@example.test", first_name: "Ada" }],
    });
  });
});
