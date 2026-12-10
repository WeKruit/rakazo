import type { Actor } from "@rakazo/contracts";
import type { PrismaClient, SavedContactLookups } from "@rakazo/db";
import { beforeEach, expect, it, vi } from "vitest";
import { readRecruitingCandidatePage } from "./candidate-page.js";

const db = vi.hoisted(() => ({ list: vi.fn(), crm: vi.fn(), lookup: vi.fn() }));
vi.mock("@rakazo/db", async (load) => ({
  ...(await load<object>()),
  listRecruitingCandidates: db.list,
  readRolePeople: async () => new Map(),
  readRoleCrmDecisionPeople: db.crm,
}));
vi.mock("../search/research.js", async (load) => ({
  ...(await load<object>()),
  lookedUpContacts: db.lookup,
}));
const tx = {};
const prisma = { $transaction: (read: (tx: object) => unknown) => read(tx) } as PrismaClient;
const actor = { spaceId: "space", userId: "user" } as Actor;
const input = { roleId: "role" };
const target = {
  mcpServerId: "crm",
  serverRevision: 1,
  organizationId: "org",
  crmRoleId: "provider-role",
};
const person = { candidateKey: "linkedin:/in/test", name: "Test", email: "observed@example.test" };
beforeEach(() => {
  vi.clearAllMocks();
  db.list.mockImplementation(async () => ({ crmTarget: { target }, items: [{ ...person }] }));
  db.crm.mockResolvedValue([{ requestedKey: person.candidateKey, email: "crm@example.test" }]);
  db.lookup.mockResolvedValue({
    emails: new Map([
      [
        person.candidateKey,
        [{ address: "learned@example.test", type: "work", status: "DELIVERABLE" }],
      ],
    ]),
    searched: new Map(),
    jobs: new Map(),
  } satisfies SavedContactLookups);
});
it("returns the verified saved CRM address and retains different observed and learned addresses", async () => {
  const result = await readRecruitingCandidatePage(prisma, actor, input);
  expect(db.crm).toHaveBeenCalledWith(tx, actor, "role", [person.candidateKey], target);
  expect(result.items[0]).toMatchObject({
    name: "Test",
    email: "crm@example.test",
    emailSource: "saved_crm",
    observedEmail: "observed@example.test",
    contactLookup: { address: "learned@example.test" },
  });
});
it("keeps the observed address for an unmatched identity", async () => {
  db.crm.mockResolvedValueOnce([]);
  const result = await readRecruitingCandidatePage(prisma, actor, input);
  expect(result.items[0]).toMatchObject({
    email: "observed@example.test",
    emailSource: "candidate_record",
  });
});
it("does not load contact history or resolve sourced CRM aliases for a compact page", async () => {
  const result = await readRecruitingCandidatePage(prisma, actor, input, { contacts: "brief" });
  expect(result.items[0]?.name).toBe("Test");
  expect(db.crm).not.toHaveBeenCalled();
  expect(db.lookup).not.toHaveBeenCalled();
});
