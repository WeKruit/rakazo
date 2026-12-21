import { describe, expect, it } from "vitest";
import {
  RecruitingSearchProviderRefusal,
  currentCandidateQualification,
  exaQualification,
  unconfirmedRequirements,
} from "./recruiting-request-progress.js";

const must = [
  {
    id: "cert",
    statement: "Holds the required certification",
    verificationMethod: "profile" as const,
  },
];
const citation = "https://example.test/profile";
const finding = {
  ...must[0],
  status: "confirmed",
  evidence: "Current certification on the public register",
  sourceUrls: [citation],
};
const evidence = {
  runId: "run",
  sourceEffectId: "effect",
  sourceUrls: [citation],
  hardCriteria: [finding],
};

describe("Exa qualification for the current hard requirements", () => {
  it("reuses historical evidence once the role identifies the check and keeps an unclassified claim pending", () => {
    const [criterion] = must;
    const { verificationMethod: _type, ...untyped } = criterion!;
    const { verificationMethod: _recorded, ...oldFinding } = finding;
    const oldEvidence = { ...evidence, hardCriteria: [oldFinding] };
    expect(exaQualification(oldEvidence, [untyped]).state).toBe("pending");
    expect(exaQualification(oldEvidence, must).state).toBe("verified");
    expect(
      exaQualification(
        { ...evidence, hardCriteria: [{ ...oldFinding, verificationMethod: "profile" }] },
        [untyped],
      ).state,
    ).toBe("verified");
    expect(
      exaQualification(
        { ...evidence, hardCriteria: [{ ...oldFinding, verificationMethod: "spoken_language" }] },
        [untyped],
      ).state,
    ).toBe("pending");
  });
  it("requires the specialist's confirmed or strong verdict for a spoken-language requirement while retaining Exa's judgment", () => {
    const language = [
      {
        id: "lang",
        statement: "Fluent in Japanese",
        verificationMethod: "spoken_language" as const,
      },
    ];
    const native = { ...finding, ...language[0], evidence: "Japanese — native" };
    expect(exaQualification({ ...evidence, hardCriteria: [native] }, language).state).toBe(
      "pending",
    );
    const withCheck = (verdict: string, excerpt?: string) => ({
      ...evidence,
      hardCriteria: [{ ...native, languageCheck: { verdict, evidence: excerpt } }],
    });
    // Recruiter's decision 2026-12-08: strong indirect evidence meets a language requirement.
    expect(exaQualification(withCheck("strong"), language).state).toBe("verified");
    expect(exaQualification(withCheck("possible", "Japanese — native"), language).state).toBe(
      "pending",
    );
    expect(exaQualification(withCheck("confirmed"), language).state).toBe("pending");
    expect(exaQualification(withCheck("confirmed", "Japanese — native"), language).state).toBe(
      "verified",
    );
    // The language check decides a language requirement the search left unconfirmed
    // (stage big-ask play 12-08: 64 people judged strong for Mandarin stayed pending).
    const unconfirmed = (verdict: string) => ({
      ...evidence,
      hardCriteria: [{ ...native, status: "insufficient", evidence: "", languageCheck: { verdict } }],
    });
    expect(exaQualification(unconfirmed("strong"), language).state).toBe("verified");
    expect(unconfirmedRequirements(unconfirmed("strong"), language)).toEqual([]);
    expect(exaQualification(unconfirmed("unknown"), language).state).toBe("pending");
  });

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
      "No source is linked to the requirement “Holds the required certification”.",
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
    ).toBe(
      "The search reported a match for “Holds the required certification”. No source is linked to that finding.",
    );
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

  it("counts every graded person unless a must-have is contradicted or the recruiter ruled them out", () => {
    // Maintainer 2026-12-19: every person found counts, whatever the grade; only the recruiter's words hold one back.
    const actor = { spaceId: "space", userId: "user" };
    const unconfirmed = { ...evidence, hardCriteria: [{ ...finding, status: "insufficient" }] };
    const contradicted = { ...evidence, hardCriteria: [{ ...finding, status: "contradicted" }] };
    const state = (raw: unknown, grade: string | null, verdict?: string) =>
      currentCandidateQualification(null, actor, verdict, raw, must, grade).state;
    expect(state(unconfirmed, "Promising")).toBe("verified");
    expect(state(unconfirmed, "Strong")).toBe("verified");
    expect(state(unconfirmed, "Uncertain")).toBe("verified");
    expect(state(unconfirmed, "Partial")).toBe("verified");
    expect(state(unconfirmed, null)).toBe("pending");
    expect(state(contradicted, "Strong")).toBe("ineligible");
    expect(state(unconfirmed, "Strong", "not_fit")).toBe("ineligible");
    // PM fieldbook 12-14 (T121): counted by the grade is not confirmed; the open requirements are
    // counted, and a person with every requirement confirmed carries none.
    expect(currentCandidateQualification(null, actor, undefined, unconfirmed, must, "Strong")).toEqual(
      {
        state: "verified",
        reason: "The search graded this person Strong.",
        unconfirmed: 1,
        requirements: [{ id: must[0]!.id, statement: must[0]!.statement, status: "open" }],
      },
    );
    // Results shows each requirement's outcome from the same findings the count reads.
    expect(
      currentCandidateQualification(null, actor, undefined, evidence, must, "Strong").requirements,
    ).toEqual([{ id: must[0]!.id, statement: must[0]!.statement, status: "met" }]);
    expect(
      currentCandidateQualification(null, actor, undefined, contradicted, must, "Strong").requirements,
    ).toEqual([{ id: must[0]!.id, statement: must[0]!.statement, status: "not_met" }]);
    expect(
      currentCandidateQualification(null, actor, undefined, evidence, must, "Strong"),
    ).not.toHaveProperty("unconfirmed");
    // User card 12-11 12:52: when the recruiter said unconfirmed people don't count, the grade no
    // longer covers that requirement; only its confirmation does.
    const strict = must.map((criterion) => ({ ...criterion, confirmationRequired: true as const }));
    const strictState = (raw: unknown) =>
      currentCandidateQualification(null, actor, undefined, raw, strict, "Strong").state;
    expect(strictState(unconfirmed)).toBe("pending");
    expect(strictState(evidence)).toBe("verified");
  });
});

it("reports request credit even when some counted people await presentation", () => {
  const refusal = new RecruitingSearchProviderRefusal("Limit reached", {
    requestId: "request",
    target: 10,
    counted: 6,
    verifiedAwaitingPresentation: 2,
    remaining: 2,
    stopped: false,
  });
  expect(refusal.message).toContain("8 / 10 counted toward the target. 2 still needed.");
  expect(refusal.message).not.toContain("verified");
});

it("distinguishes a grade with three open requirements from three sourced confirmations", () => {
  const criteria = ["A", "B", "C"].map((id) => ({
    ...must[0]!,
    id,
    statement: `Holds certification ${id}`,
  }));
  const qualify = (status: string, grade: string | null) =>
    currentCandidateQualification(
      null,
      { spaceId: "space", userId: "user" },
      undefined,
      { ...evidence, hardCriteria: criteria.map((item) => ({ ...finding, ...item, status })) },
      criteria,
      grade,
    );
  const graded = qualify("insufficient", "Partial");
  expect(graded).toMatchObject({ state: "verified", unconfirmed: 3 });
  expect(graded.requirements?.map((item) => item.status)).toEqual(["open", "open", "open"]);
  const confirmed = qualify("confirmed", null);
  expect(confirmed.state).toBe("verified");
  expect(confirmed).not.toHaveProperty("unconfirmed");
  expect(confirmed.requirements?.map((item) => item.status)).toEqual(["met", "met", "met"]);
});
