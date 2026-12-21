import { describe, expect, it } from "vitest";
import { exaAssessments } from "./exa-evidence.js";
import { AGENT_RUN_PEOPLE_SCHEMA } from "./research.js";

const binding = {
  roleId: "role",
  requestId: "request",
  requirementsRevision: 2,
  creationKey: "create",
  createdAt: "2026-11-30T01:00:00.000Z",
  runId: "agent_run_test",
  hardCriteria: [{ id: "a", statement: "Has a CPA" }],
  candidateKeys: [],
};
const person = {
  name: "Ann",
  linkedin_url: "https://www.linkedin.com/in/ann",
  hard_criteria: [{ id: "a", status: "confirmed", evidence: "California CPA" }],
};
const cite = (field: string) => ({ field, citations: [{ url: "https://board.example/cpa/ann" }] });
const receipt = (grounding: unknown[], people: unknown[] = [person]) => ({
  id: binding.runId,
  status: "completed",
  output: { structured: { people }, grounding },
});
const byKey = (body: unknown, bound = binding) =>
  exaAssessments(body, bound, "read").get("linkedin:/in/ann");

describe("Exa hard requirement evidence", () => {
  it("retains the original IDs, provider verdict and the citations on this person's finding", () => {
    const check = byKey(receipt([cite("structured.people[0].hard_criteria[0].evidence")]));
    expect(check?.hardCriteria[0]).toMatchObject({
      id: "a",
      status: "confirmed",
      evidence: "California CPA",
      sourceUrls: ["https://board.example/cpa/ann"],
      sources: [{ url: "https://board.example/cpa/ann", scope: "finding" }],
    });
    expect(check?.sourceEffectId).toBe("read");
  });
  it("matches a provider citation on the candidate's criteria array to the finding that named it", () => {
    const url = "https://board.example/cpa/ann";
    const places = [cite("structured.people[0].hard_criteria")];
    const other = { id: "b", status: "confirmed", evidence: "Second credential", source_urls: ["https://other.example/board"] };
    const p = { ...person, hard_criteria: [{ ...person.hard_criteria[0], source_urls: [url] }, other] };
    const bound = { ...binding, hardCriteria: [...binding.hardCriteria, { id: "b", statement: "Second credential" }] };
    const results = byKey(receipt(places, [p]), bound)?.hardCriteria;
    expect(results?.map(f => [f.id, f.status, f.sourceUrls])).toEqual([
      ["a", "confirmed", [url]], ["b", "insufficient", []],
    ]);
    expect(byKey(receipt([cite("structured.people[1].hard_criteria")], [p]), bound)?.hardCriteria[0]?.status)
      .toBe("insufficient");
  });
  it("holds unsupported or duplicate judgments, including citations attached to a different person", () => {
    expect(
      byKey(receipt([cite("structured.people[1].hard_criteria[0].evidence")]))?.hardCriteria[0]
        ?.status,
    ).toBe("insufficient");
    expect(
      byKey(
        receipt(
          [cite("structured.people[0].hard_criteria[0].evidence")],
          [{ ...person, hard_criteria: [...person.hard_criteria, ...person.hard_criteria] }],
        ),
      )?.hardCriteria[0]?.status,
    ).toBe("insufficient");
  });
  it("accepts person-row grounding without requiring the provider to duplicate URLs in every finding", () => {
    const schema = AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties.hard_criteria.items;
    expect(schema.required).not.toContain("source_urls");
  });

  it("uses only explicitly attributed sources corroborated by the same native person row", () => {
    const profile = person.linkedin_url;
    const directory = "https://board.example/cpa/ann";
    const sources = (field: string, ...urls: string[]) => ({
      field,
      citations: urls.map((url) => ({ url })),
    });
    const findings = [
      { id: "a", status: "confirmed", evidence: "California CPA", source_urls: [directory] },
      {
        id: "b",
        status: "confirmed",
        evidence: "Maintained production EKS clusters.",
        source_urls: [profile],
      },
    ];
    const assess = (ground: unknown[], assertions: unknown[] = findings) =>
      byKey(receipt(ground, [{ ...person, hard_criteria: assertions }]), {
        ...binding,
        hardCriteria: [...binding.hardCriteria, { id: "b", statement: "Production Kubernetes" }],
      })?.hardCriteria;
    expect(assess([sources("structured.people[0]", profile, directory)])).toMatchObject([
      { status: "confirmed", sourceUrls: [directory] },
      { status: "confirmed", sourceUrls: [profile] },
    ]);
    expect(
      assess([
        sources("structured.people[1]", profile, directory),
        sources("structured.people[0].linkedin_url", profile),
      ]),
    ).toMatchObject([
      { status: "insufficient", sourceUrls: [] },
      { status: "insufficient", sourceUrls: [] },
    ]);
    expect(assess([sources("structured.people[0]", profile)])).toMatchObject([
      { status: "insufficient", sourceUrls: [] },
      { status: "confirmed", sourceUrls: [profile] },
    ]);
    const foreign = "https://www.linkedin.com/in/someone-else";
    // Some runs cite the entire list. Only the finding that identifies its own cited profile
    // can use it. A shared site or another person's URL cannot be assigned to this person.
    const collection = [sources("structured.people", foreign, directory, profile)];
    expect(assess(collection)).toMatchObject([
      { status: "insufficient", sourceUrls: [] },
      { status: "confirmed", sources: [{ url: profile, scope: "person" }] },
    ]);
    expect(assess(collection, [
      { ...findings[0], source_urls: [foreign] },
      { ...findings[1], source_urls: [] },
    ])?.map((x) => x.status)).toEqual(["insufficient", "insufficient"]);
    expect(assess([sources("structured.people", foreign)])?.[1]?.status).toBe("insufficient");
    expect(
      assess(
        [sources("structured.people[0]", foreign)],
        [{ ...findings[0], source_urls: [foreign] }],
      )?.[0]?.status,
    ).toBe("insufficient");
    expect(
      assess(
        [sources("structured.people[0]", profile, directory)],
        [{ ...findings[0], source_urls: [directory, "https://uncited.example/"] }],
      )?.[0]?.status,
    ).toBe("insufficient");
    expect(
      assess([sources("structured.people[0]", profile)], [{ ...findings[1], evidence: null }])?.[1]
        ?.status,
    ).toBe("insufficient");
    expect(
      assess(
        [sources("structured.people[0]", profile)],
        [{ ...findings[1], status: "insufficient" }],
      )?.[1]?.status,
    ).toBe("insufficient");
  });

  it("accepts the original R5 finding with the provider citation at the person level", () => {
    expect(
      byKey(
        receipt(
          [{ field: "structured.people[0]", citations: [{ url: person.linkedin_url }] }],
          [
            {
              ...person,
              hard_criteria: [
                {
                  id: "a",
                  status: "confirmed",
                  evidence: "Standardized infrastructure across 15+ Amazon EKS clusters.",
                },
              ],
            },
          ],
        ),
      )?.hardCriteria[0],
    ).toMatchObject({
      status: "confirmed",
      providerStatus: "confirmed",
      sourceUrls: [person.linkedin_url],
      sources: [{ url: person.linkedin_url, scope: "person" }],
    });
  });
  it("keeps each native verdict and the scope of its sources without moving another finding's citations", () => {
    const bound = {
      ...binding,
      hardCriteria: [
        ...binding.hardCriteria,
        { id: "b", statement: "Kubernetes" },
        { id: "c", statement: "Japanese" },
      ],
    };
    const individual = "https://board.example/cpa/ann";
    const rowSource = person.linkedin_url;
    const judgments = [
      { id: "a", status: "confirmed", evidence: "CPA" },
      {
        id: "b",
        status: "contradicted",
        evidence: "Provider explicitly reports lack of experience.",
        source_urls: [],
      },
      { id: "c", status: "insufficient", evidence: "Provider could not verify fluency." },
    ];
    const direct = cite("structured.people[0].hard_criteria[0].evidence");
    const row = { field: "structured.people[0]", citations: [{ url: rowSource }] };
    const check = (grounds: unknown[]) =>
      byKey(receipt(grounds, [{ ...person, hard_criteria: judgments }]), bound)?.hardCriteria;
    expect(check([direct, row])).toMatchObject([
      { status: "confirmed", sources: [{ url: individual, scope: "finding" }] },
      { status: "contradicted", sources: [{ url: rowSource, scope: "person" }] },
      {
        status: "insufficient",
        providerStatus: "insufficient",
        sources: [{ url: rowSource, scope: "person" }],
      },
    ]);
    expect(check([direct])?.[1]).toMatchObject({
      status: "insufficient",
      providerStatus: "contradicted",
      sourceUrls: [],
    });
    expect(
      check([cite("structured.people[0].name"), cite("structured.people[0].linkedin_url")])?.[0],
    ).toMatchObject({ status: "insufficient", sourceUrls: [] });
    expect(
      check([{ ...row, citations: [{ url: "https://www.linkedin.com/in/other" }] }])?.[0],
    ).toMatchObject({ status: "insufficient", sourceUrls: [] });
  });
  it("requires the same run and a known target, and handles a genuinely empty requirement set", () => {
    expect(byKey({ ...receipt([]), id: "other" })).toBeUndefined();
    expect(
      exaAssessments(receipt([]), { ...binding, candidateKeys: ["linkedin:/in/other"] }, "read")
        .size,
    ).toBe(0);
    const check = byKey(
      receipt([cite("structured.people[0].linkedin_url")], [{ ...person, hard_criteria: [] }]),
      { ...binding, hardCriteria: [] },
    );
    expect(check).toMatchObject({
      hardCriteria: [],
      sourceUrls: ["https://board.example/cpa/ann"],
    });
  });
});
