import { describe, expect, it } from "vitest";
import { preferenceCheckNotice } from "./rejudge-saved.js";

describe("preferenceCheckNotice", () => {
  it("counts only the profiles the judge read and names why each other person was not read", () => {
    const finding = {
      id: "p",
      statement: "Retail packaging",
      status: "confirmed" as const,
      evidence: "quote",
      sourceUrls: [],
    };
    const text = preferenceCheckNotice(
      ["read", "judge-silent", "no-text"],
      new Map([
        ["read", "full profile"],
        ["judge-silent", "full profile"],
      ]),
      [{ candidateKey: "read", findings: [finding] }],
    );
    expect(text).toContain("the judge read the saved full profile of 1 of these 3 people");
    expect(text).not.toContain("for each");
    const people = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
    expect(people).toEqual([
      {
        candidateKey: "read",
        niceToHaves: [{ requirement: "Retail packaging", status: "confirmed", evidence: "quote" }],
      },
      {
        candidateKey: "judge-silent",
        niceToHaves: "not read: the judge returned no answer for the saved full profile",
      },
      { candidateKey: "no-text", niceToHaves: "not read: no saved full profile text" },
    ]);
  });
});
