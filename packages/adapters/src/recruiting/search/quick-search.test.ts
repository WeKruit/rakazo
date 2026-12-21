import { describe, expect, it } from "vitest";
import type { CriterionVerdict } from "../judge/judge.js";
import { quickFindings, quickGrade, quickReason, quickSearchResult } from "./quick-search.js";

const url = "https://www.linkedin.com/in/ada";
const hard = [
  { id: "a", statement: "Kubernetes in production" },
  { id: "b", statement: "Austin, TX" },
  { id: "c", statement: "Fluent Mandarin", verificationMethod: "spoken_language" as const },
];
const verdict = (level: CriterionVerdict["level"], evidence?: string): CriterionVerdict => ({
  level,
  confidence: 0.9,
  against: level === "opposite" ? 0.9 : 0,
  ...(evidence ? { evidence } : {}),
});

describe("quickFindings", () => {
  it("confirms only a strong verdict that points at a passage, and leaves language to its check", () => {
    const findings = quickFindings(
      hard,
      new Map([
        ["a", verdict("strong", "Ran EKS clusters for 4 years")],
        ["b", verdict("strong")],
      ]),
      url,
    );
    expect(findings.map((f) => [f.id, f.status, f.judgeLevel])).toEqual([
      ["a", "confirmed", "strong"],
      ["b", "insufficient", "strong"],
      ["c", "insufficient", undefined],
    ]);
    expect(findings[2]).toMatchObject({ verificationMethod: "spoken_language", evidence: "" });
    // A profile requirement records how it was verified, or the count treats it as unverified.
    expect(findings[0]?.verificationMethod).toBe("profile");
    // Every finding cites the person's own profile, so the evidence counts as sourced.
    expect(findings.every((f) => f.sources?.[0]?.url === url && f.sourceUrls[0] === url)).toBe(true);
  });

  it("distinguishes a skipped question from an answered one with no supporting detail", () => {
    const findings = quickFindings(hard, new Map([["a", verdict("silent", "")]]), url);
    const [read, skipped] = findings;
    expect(read?.verificationIssue).toBeUndefined();
    expect(skipped?.verificationIssue).toBe("read_failed");
    expect(quickReason(findings)).toBe("Kubernetes in production: not shown on the profile; Austin, TX: check failed");
  });

  it("marks a requirement the profile shows unmet as contradicted", () => {
    const [first] = quickFindings(hard.slice(0, 1), new Map([["a", verdict("opposite", "Only on-prem VMs")]]), url);
    expect(first?.status).toBe("contradicted");
  });
});

describe("quickGrade", () => {
  const graded = (...levels: Array<CriterionVerdict["level"]>) =>
    quickGrade(
      quickFindings(
        levels.map((_, i) => ({ id: String(i), statement: `r${i}` })),
        new Map(levels.map((level, i) => [String(i), verdict(level, "passage")])),
        url,
      ),
    );

  it("grades from the profile requirements only", () => {
    expect(graded("strong", "strong")).toEqual({ tier: "Strong", score: 100 });
    // An inferred (partial) requirement counts as met unless the recruiter asked for confirmation.
    expect(graded("strong", "strong", "partial")).toEqual({ tier: "Strong", score: 100 });
    expect(graded("strong", "strong", "silent")).toEqual({ tier: "Promising", score: 67 });
    expect(
      quickGrade(quickFindings([{ id: "0", statement: "r0", confirmationRequired: true }], new Map([["0", verdict("partial", "passage")]]), url)),
    ).toEqual({ tier: "Promising", score: 0 });
    expect(graded("strong", "silent")).toEqual({ tier: "Promising", score: 50 });
    expect(graded("strong", "opposite")).toEqual({ tier: "Partial", score: 50 });
    // A pending language check neither lowers nor raises the grade.
    expect(quickGrade(quickFindings(hard, new Map([["a", verdict("strong", "x")], ["b", verdict("strong", "y")]]), url))).toEqual({ tier: "Strong", score: 100 });
  });
});

describe("quickSearchResult", () => {
  it("reads nothing from a result without a quick search binding", () => {
    expect(quickSearchResult({ content: [] })).toBeUndefined();
    expect(quickSearchResult({ recruitingQuickSearch: { binding: { roleId: "r" } } })).toBeUndefined();
  });
});
