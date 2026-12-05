import { describe, expect, it } from "vitest";
import { matchRoleCandidateIdentities } from "./index.js";

const profile = (name: string) => "https://www.linkedin.com/in/" + name;

describe("role candidate identities", () => {
  it("uses the role's verified CRM id before profile or email and refuses conflicting id claims", () => {
    const sourced = [
      { key: "a", crmCandidateId: "one", linkedinUrl: profile("old") },
      { key: "b", linkedinUrl: profile("new") },
      { key: "c", crmCandidateId: "shared" },
      { key: "d", crmCandidateId: "shared" },
    ];
    const crm = [
      { key: "1", crmCandidateId: "one", linkedinUrl: profile("new") },
      { key: "2", crmCandidateId: "two", linkedinUrl: profile("old") },
      { key: "3", crmCandidateId: "shared" },
    ];
    for (const ordered of [crm, [...crm].reverse()]) {
      expect([...matchRoleCandidateIdentities(sourced, ordered)]).toEqual([["1", "a"]]);
    }
  });

  it("joins unique profiles or emails only when identity coverage is complete on both sides", () => {
    const sourced = [
      { key: "a", email: "a@test.example" },
      { key: "b", linkedinUrl: profile("B"), email: "shared@test.example" },
      { key: "c", linkedinUrl: profile("c"), email: "shared@test.example" },
      { key: "d", linkedinUrl: profile("different"), email: "d@test.example" },
      { key: "e", email: "two-crm@test.example" },
      { key: "f", linkedinUrl: "https://other.example/in/f" },
    ];
    const crm = [
      { key: "1", email: "A@test.example" },
      {
        key: "2",
        linkedinUrl: "https://nl.linkedin.com/in/b/?trk=feed",
        email: "shared@test.example",
      },
      { key: "3", email: "shared@test.example" },
      { key: "4", linkedinUrl: profile("d"), email: "d@test.example" },
      { key: "5", email: "two-crm@test.example" },
      { key: "6", email: "two-crm@test.example" },
      { key: "7", linkedinUrl: "https://other.example/in/f" },
    ];
    expect([...matchRoleCandidateIdentities(sourced, crm)].sort()).toEqual([
      ["1", "a"],
      ["2", "b"],
    ]);
    expect(matchRoleCandidateIdentities(sourced, crm, { complete: false }).size).toBe(0);
  });

  it("keeps records separate when their profile and unique mailbox identify different people", () => {
    const sourced = [
      { key: "a", linkedinUrl: profile("a") },
      { key: "b", email: "b@test.example" },
    ];
    const crm = [{ key: "c", linkedinUrl: profile("a"), email: "b@test.example" }];
    expect(matchRoleCandidateIdentities(sourced, crm).size).toBe(0);
  });

  it("quarantines both contacts when one sourced person has two different completed imports", () => {
    const source = {
      key: "saved",
      crmCandidateIds: ["old", "new"],
      linkedinUrl: profile("profile"),
      email: "source@example.test",
    };
    const crm = [
      { key: "old", crmCandidateId: "old", email: source.email },
      { key: "new", crmCandidateId: "new", linkedinUrl: source.linkedinUrl },
      { key: "alias", crmCandidateId: "unclaimed", email: source.email },
    ];
    expect(matchRoleCandidateIdentities([source], crm).size).toBe(0);
    expect(matchRoleCandidateIdentities([source], crm.reverse(), { complete: false }).size).toBe(0);
  });
});
