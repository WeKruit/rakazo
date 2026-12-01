import { expect, it } from "vitest";
import { linkedinIdentity, mergeRoleCandidates } from "./roleCandidates";

const entry = (
  key: string,
  extra: Partial<{ email: string; linkedinUrl: string; score: string }>,
) => ({
  key,
  name: key,
  title: null,
  location: null,
  email: extra.email ?? null,
  linkedinUrl: extra.linkedinUrl ?? null,
  value: { key, score: extra.score },
});
it("normalizes LinkedIn profiles across hosts, case, slashes and queries", () => {
  expect(linkedinIdentity("https://www.linkedin.com/in/Ada-L/?trk=x")).toBe(
    "linkedin.com/in/ada-l",
  );
  expect(linkedinIdentity("uk.linkedin.com/in/ada-l")).toBe("linkedin.com/in/ada-l");
  expect(linkedinIdentity("not a url")).toBeNull();
  expect(linkedinIdentity(null)).toBeNull();
});

it("joins a CRM contact to the same search result by LinkedIn, then by email", () => {
  const rows = mergeRoleCandidates({
    sourced: [
      entry("a", { linkedinUrl: "https://linkedin.com/in/ada" }),
      entry("b", { email: "Ben@Example.com" }),
    ],
    crm: [
      entry("crm-ada", { linkedinUrl: "https://www.linkedin.com/in/ADA/", email: "ada@x.test" }),
      entry("crm-ben", { email: "ben@example.com" }),
      entry("crm-cy", { email: "cy@example.com" }),
    ],
  });
  expect(rows.map((row) => [row.key, row.sourced?.key ?? null, row.crm?.key ?? null])).toEqual([
    ["a", "a", "crm-ada"],
    ["b", "b", "crm-ben"],
    ["crm-cy", null, "crm-cy"],
  ]);
  // The joined row fills what the search did not return from the CRM record.
  expect(rows[0]!.email).toBe("ada@x.test");
});

it("preserves server order and keeps unlinked CRM records visible", () => {
  const rows = mergeRoleCandidates({
    sourced: [entry("low", { score: "40" }), entry("none", {}), entry("high", { score: "92" })],
    crm: [
      entry("crm-1", { email: "same@example.com" }),
      entry("crm-2", { email: "same@example.com" }),
    ],
  });
  expect(rows.map((row) => row.key)).toEqual(["low", "none", "high", "crm-1", "crm-2"]);
});

it("keeps a card bound to its verified CRM person if an address appears on several profiles", () => {
  const email = "team@example.test";
  const rows = mergeRoleCandidates({
    sourced: [
      {
        ...entry("a", { email, linkedinUrl: "https://linkedin.com/in/a" }),
        crmCandidateId: "receipt-a",
      },
      entry("b", { email, linkedinUrl: "https://linkedin.com/in/b" }),
    ],
    crm: [
      { ...entry("a-after-a-contact-change", {}), crmCandidateId: "receipt-a" },
      {
        ...entry("distinct", { email, linkedinUrl: "https://linkedin.com/in/c" }),
        crmCandidateId: "different",
      },
      entry("ambiguous-email", { email }),
    ],
  });
  expect(rows.map((row) => [row.key, row.crm?.key])).toEqual([
    ["a", "a-after-a-contact-change"],
    ["b", undefined],
    ["distinct", "distinct"],
    ["ambiguous-email", "ambiguous-email"],
  ]);
});
