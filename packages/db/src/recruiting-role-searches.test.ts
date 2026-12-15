import { describe, expect, it } from "vitest";
import { selectRoleSearch } from "./recruiting-role-searches.js";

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
