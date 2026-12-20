import { describe, expect, it } from "vitest";
import { countRolePeople, selectRolePeople } from "./recruiting-role-people.js";

const people = new Map([
  ["a", { kind: "candidate", state: "verified", grade: "Strong", shownInList: 1, counted: true, unconfirmed: [], beingChecked: [], linkedinKey: "a" }],
  ["b", { kind: "candidate", state: "verified", grade: "Promising", shownInList: null, counted: true, unconfirmed: ["Fintech"], beingChecked: [], linkedinKey: "b" }],
  ["c", { kind: "candidate", state: "verified", grade: null, shownInList: 2, counted: false, unconfirmed: [], beingChecked: [], linkedinKey: "c" }],
  ["d", { kind: "candidate", state: "pending", grade: "Partial", shownInList: 2, counted: false, unconfirmed: ["Fintech"], beingChecked: [], linkedinKey: "b" }],
  ["e", { kind: "candidate", state: "ineligible", ineligibleBecause: "Bay Area", grade: "Strong", shownInList: null, counted: false, unconfirmed: [], beingChecked: [], linkedinKey: null }],
  ["f", { kind: "contact", state: null, grade: null, shownInList: null, counted: false, unconfirmed: [], beingChecked: [], linkedinKey: null }],
] as const);

describe("role people", () => {
  it("counts every saved row by kind, state, grade, chat and request from one per-person state", () => {
    // Round Q 12-10: the role counted 28 Strong names as 27, Kruit could not say how many distinct
    // people the chat had shown, and nobody could name the contacts in the Results total.
    expect(countRolePeople(people)).toEqual({
      total: 6,
      candidates: 5,
      contacts: 1,
      qualifying: 3,
      notCounting: 1,
      ineligible: 1,
      // Prod walk 12-13: "the count is 34: 20 Strong and 20 Promising" summed a role-wide split;
      // the grade split now covers exactly the counted people.
      countedByGrade: { Strong: 1, Promising: 1 },
      shownInChat: 3,
      qualifyingNotShownInChat: 1,
      countedForRequest: 2,
      // Prod 12-13: Kruit's parts summed to 60 against 67 Results rows; this is the missing part.
      qualifyingOutsideRequest: 1,
      // User decision 12-10 16:01: the count keeps people with a must-have unconfirmed and says how many.
      countedUnconfirmed: 1,
      // Prod 12-14 (fieldbook PM13): with only countedUnconfirmed 14 of 51, the role reported
      // "37 aren't confirmed"; the confirmed part is its own number, not a subtraction.
      countedConfirmed: 1,
      // Rounds BA–BB 12-11: a question about one requirement is answered from this, not a recount.
      countedUnconfirmedByMissing: [{ missing: ["Fintech"], people: 1 }],
      // Round BR 12-12: with only a total, Kruit said people with a requirement unconfirmed "do not meet" it.
      notCountingByGrade: { Partial: 1 },
      notCountingByMissing: [{ missing: ["Fintech"], people: 1 }],
      countedLacking: { Fintech: 1 },
      notCountingLacking: { Fintech: 1 },
      // User 12-15: a card asking which requirement to relax names how many each one holds back.
      ineligibleBecause: { "Bay Area": 1 },
      distinctLinkedIn: 3,
    });
    const counts = countRolePeople(people);
    expect(
      counts.countedForRequest + counts.qualifyingOutsideRequest + counts.notCounting + counts.ineligible + counts.contacts,
    ).toBe(counts.total);
    expect(counts.countedConfirmed + counts.countedUnconfirmed).toBe(counts.countedForRequest);
  });

  it("groups counted unconfirmed people so the groups sum to distinct people", () => {
    // Round BJ mandarin: a per-requirement map read 22+8+4+1 and the role reported 35 unconfirmed
    // where 31 people lacked something; one person missing two requirements sat in two entries.
    const person = (unconfirmed: string[]) =>
      ({ kind: "candidate", state: "verified", grade: "Promising", shownInList: 1, counted: true, unconfirmed, beingChecked: [], linkedinKey: null }) as const;
    const counts = countRolePeople(
      new Map([["x", person(["Mandarin", "Bay Area"])], ["y", person(["Mandarin"])], ["z", person(["Bay Area", "Mandarin"])]]),
    );
    expect(counts.countedUnconfirmedByMissing).toEqual([
      { missing: ["Bay Area", "Mandarin"], people: 2 },
      { missing: ["Mandarin"], people: 1 },
    ]);
    expect(counts.countedUnconfirmedByMissing!.reduce((sum, group) => sum + group.people, 0)).toBe(counts.countedUnconfirmed);
    // Rounds BO–BT 12-12: "how many lack Mandarin" was derived from the groups and came out wrong.
    expect(counts.countedLacking).toEqual({ "Bay Area": 2, Mandarin: 3 });
  });

  it("keeps requirements whose language check is running out of the unconfirmed figures", () => {
    // Round DE 12-13: the role said "24 lack 中英流利" from a read taken while those checks ran;
    // eight seconds later 14 had confirmed it.
    const counts = countRolePeople(
      new Map([
        ["x", { kind: "candidate", state: "verified", grade: "Strong", shownInList: 1, counted: true, unconfirmed: [], beingChecked: ["Mandarin"], linkedinKey: null }],
        ["y", { kind: "candidate", state: "verified", grade: "Strong", shownInList: 1, counted: true, unconfirmed: ["Bay Area"], beingChecked: ["Mandarin"], linkedinKey: null }],
      ] as const),
    );
    expect(counts.countedUnconfirmed).toBe(1);
    expect(counts.countedLacking).toEqual({ "Bay Area": 1 });
    expect(counts.countedBeingChecked).toEqual({ Mandarin: 2 });
  });

  it("selects the keys matching every filter given, and all keys with none", () => {
    expect(selectRolePeople(people, {})).toBeNull();
    expect(selectRolePeople(people, { state: "verified", shownInChat: false })).toEqual(["b"]);
    expect(selectRolePeople(people, { kind: "contact" })).toEqual(["f"]);
    expect(selectRolePeople(people, { counted: true, shownInChat: true })).toEqual(["a"]);
  });
});
