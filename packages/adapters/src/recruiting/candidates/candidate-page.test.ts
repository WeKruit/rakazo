import { RecruitingCandidateSchema } from "@rakazo/contracts";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import { foldContactLookups, type SavedContactLookups } from "@rakazo/domain/candidates";
import { beforeEach, expect, it, vi } from "vitest";
import { readRecruitingCandidatePage, readRoleState } from "./candidate-page.js";

const db = vi.hoisted(() => ({
  list: vi.fn(),
  crm: vi.fn(),
  lookup: vi.fn(),
  people: vi.fn(async () => new Map()),
  state: vi.fn(),
}));
vi.mock("@rakazo/domain/roles", async (load) => ({
  ...(await load<typeof import("@rakazo/domain/roles")>()),
  listRecruitingCandidates: db.list,
  readRolePeople: db.people,
}));
vi.mock("@rakazo/domain/search", async (load) => ({
  ...(await load<typeof import("@rakazo/domain/search")>()),
  roleRequestState: db.state,
}));
vi.mock("@rakazo/domain/candidates", async (load) => ({
  ...(await load<typeof import("@rakazo/domain/candidates")>()),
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
it("reopens a pending lookup even after an older miss, then shows the completed result", async () => {
  const linkedinUrl = "https://www.linkedin.com/in/test";
  const pending = { linkedinUrl, emails: [], lookups: [{ source: 1, outcome: "pending", job: "j" }] };
  const miss = { linkedinUrl, emails: [], lookups: [{ source: 1, outcome: "not_found" }] };
  db.list.mockImplementation(async () => ({ items: [{ candidateKey: "alias", linkedinUrl }] }));
  db.lookup
    .mockResolvedValueOnce(foldContactLookups([pending, miss]))
    .mockResolvedValueOnce(foldContactLookups([miss, pending]));
  const read = async () => {
    const page = await readRecruitingCandidatePage(prisma, actor, input);
    return RecruitingCandidateSchema.shape.contactLookup.parse(page.items[0]?.contactLookup);
  };
  expect(await read()).toBe("still_looking");
  expect(await read()).toBe("none_found");
});
it("does not load contact history or resolve sourced CRM aliases for a compact page", async () => {
  const result = await readRecruitingCandidatePage(prisma, actor, input, { contacts: "brief" });
  expect(result.items[0]?.name).toBe("Test");
  expect(db.crm).not.toHaveBeenCalled();
  expect(db.lookup).not.toHaveBeenCalled();
});

// Round AS backend: request_state said 4 pending (the request's people) while Results held 7, so
// asked to post the rest, the role posted 4 and could not name the other 3.
it("gives the role's state one pending count and list: every pending person Results holds", async () => {
  const row = (state: string, kind = "candidate") =>
    ({ kind, state, grade: "Uncertain", shownInList: null, counted: false, unconfirmed: ["Bay Area"], linkedinKey: null });
  db.people.mockResolvedValueOnce(new Map<string, unknown>([
    ["in-request", row("pending")],
    ["outside", row("pending")],
    ["out", { ...row("ineligible"), ineligibleBecause: "B2B SaaS product experience" }],
    ["contact", { ...row("pending", "contact"), state: null }],
  ]) as never);
  db.state.mockResolvedValueOnce({
    target: 50,
    notCounting: 1,
    notCountingPeople: [{ name: "Ann", candidateKey: "in-request", grade: "Uncertain", shownInList: null, unconfirmed: ["Bay Area"] }],
  });
  const names = { recruitingCandidateOccurrence: { findMany: vi.fn(async () => [{ candidateKey: "outside", name: "Bo" }, { candidateKey: "out", name: "Cy" }]) } };
  // The state and people reads run on one snapshot (12-16), so the names read uses that transaction.
  const client: object = { ...names, $transaction: (read: (tx: object) => unknown) => read(client) };
  const state = await readRoleState(client as never, actor, "role", "detailed");
  expect(state).toMatchObject({
    notCounting: 2,
    notCountingPeople: [
      { name: "Ann", candidateKey: "in-request" },
      { name: "Bo", candidateKey: "outside", grade: "Uncertain", unconfirmed: ["Bay Area"] },
    ],
    // Round BD PM: the role could not name or explain the ineligible people Results held.
    ineligible: [{ name: "Cy", candidateKey: "out", because: "B2B SaaS product experience" }],
  });
});
