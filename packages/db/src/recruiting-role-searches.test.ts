import { describe, expect, it } from "vitest";
import { countBySearch, selectRoleSearch } from "./recruiting-role-searches.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 15, 19, minute));

describe("selectRoleSearch", () => {
  it("opens the newest search that found someone, not a newer one that found no one", () => {
    // PM 12-15: a must-have added later re-searched and found nobody new; the list opened empty.
    const searches = [
      { id: "first", startedAt: at(10), people: 20 },
      { id: "requirement-change", startedAt: at(30), people: 0 },
    ];
    expect(selectRoleSearch(searches, "latest")).toEqual({
      id: "first",
      from: null,
      until: at(30),
    });
    // The empty search stays one click away.
    expect(selectRoleSearch(searches, "requirement-change")).toEqual({
      id: "requirement-change",
      from: at(30),
      until: null,
    });
  });

  it("opens the newest search once it has found someone", () => {
    const searches = [
      { id: "first", startedAt: at(10), people: 20 },
      { id: "second", startedAt: at(30), people: 3 },
    ];
    expect(selectRoleSearch(searches, "latest")?.id).toBe("second");
  });

  it("shows everyone for all searches, one search, or no search with people", () => {
    expect(selectRoleSearch([{ id: "a", startedAt: at(1), people: 4 }], "latest")).toBeNull();
    expect(
      selectRoleSearch(
        [
          { id: "a", startedAt: at(1), people: 4 },
          { id: "b", startedAt: at(2), people: 1 },
        ],
        "all",
      ),
    ).toBeNull();
  });
});

describe("countBySearch", () => {
  it("puts each counted person in the search that first found them, adding up to the header", async () => {
    // Prod 12-20: header "19 counted" above Search 1 (23 people) and Search 2 (7 people).
    const seen = [at(16), at(17), at(20), at(34), at(36)];
    const tx = { $queryRaw: async () => seen.map((value) => ({ seen: value })) };
    const counts = await countBySearch(
      tx as never,
      "role",
      [
        { id: "first", startedAt: at(16).toISOString(), people: 23 },
        { id: "second", startedAt: at(34).toISOString(), people: 7 },
      ],
      ["a", "b", "c", "d", "e"],
    );
    expect(Object.fromEntries(counts)).toEqual({ first: 3, second: 2 });
  });
});
