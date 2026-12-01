import { describe, expect, it } from "vitest";
import { exaQualification } from "./recruiting-request-progress.js";

const must = [{ id: "lang", statement: "Fluent in Japanese" }];
const citation = "https://example.test/profile";
const finding = {
  ...must[0],
  status: "confirmed",
  evidence: "Japanese — native",
  sourceUrls: [citation],
};
const evidence = {
  runId: "run",
  sourceEffectId: "effect",
  sourceUrls: [citation],
  hardCriteria: [finding],
};

describe("Exa qualification for the current hard requirements", () => {
  it("accepts only the complete set of sourced, confirmed Exa findings", () => {
    expect(exaQualification(evidence, must).state).toBe("verified");
    for (const item of [
      null,
      { criteria: [] },
      { ...evidence, hardCriteria: [] },
      { ...evidence, hardCriteria: [finding, finding] },
      { ...evidence, hardCriteria: [{ ...finding, id: "old" }] },
      { ...evidence, hardCriteria: [{ ...finding, statement: "Another requirement" }] },
      { ...evidence, hardCriteria: [{ ...finding, status: "insufficient" }] },
      { ...evidence, hardCriteria: [{ ...finding, evidence: " " }] },
      { ...evidence, hardCriteria: [{ ...finding, sourceUrls: [] }] },
    ]) {
      expect(exaQualification(item, must).state).toBe("pending");
    }
    expect(
      exaQualification(
        { ...evidence, hardCriteria: [{ ...finding, status: "contradicted" }] },
        must,
      ).state,
    ).toBe("ineligible");
  });

  it("attributes a missing assertion citation accurately, including historical receipts", () => {
    const held = { ...finding, status: "insufficient", sourceUrls: [] };
    expect(exaQualification({ ...evidence, hardCriteria: [held] }, must).reason).toBe(
      "No source is linked to the requirement “Fluent in Japanese”.",
    );
    expect(
      exaQualification(
        {
          ...evidence,
          hardCriteria: [
            { ...held, providerStatus: "confirmed", verificationIssue: "unattributed_source" },
          ],
        },
        must,
      ).reason,
    ).toBe("Exa reported a match for “Fluent in Japanese”. No source is linked to that finding.");
  });

  it("distinguishes an explicit empty requirement set from missing Exa evidence", () => {
    expect(exaQualification({ ...evidence, hardCriteria: [] }, []).state).toBe("verified");
    for (const item of [
      null,
      {},
      { ...evidence, sourceUrls: [] },
      { ...evidence, hardCriteria: undefined },
    ])
      expect(exaQualification(item, []).state).toBe("pending");
  });
});
