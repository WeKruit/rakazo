// @vitest-environment jsdom
import type { RecruitingCandidateReport } from "@rakazo/contracts";
import { projectRecruitingCandidateReport } from "@rakazo/core";
import type { ReactNode } from "react";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
}));

import { CandidateDirectory, directoryProfile, Fit } from "./CandidateDirectory";
import type { RoleCandidate } from "./useRoleCandidates";

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
});

async function mount(node: ReactNode) {
  const view = document.createElement("div");
  document.body.append(view);
  const root = createRoot(view);
  const render = async (next: ReactNode) => {
    await act(async () => root.render(next));
  };
  await render(node);
  cleanup = async () => {
    await act(async () => root.unmount());
    view.remove();
  };
  return { view, render };
}

const button = (view: HTMLElement, text: string) =>
  [...view.querySelectorAll("button")].find((item) => item.textContent === text)!;
const field = (label: string, value: string): RecruitingCandidateReport["fields"][number] => ({
  label,
  value,
  sourceUrls: [],
});
function row(key: string, fields: RecruitingCandidateReport["fields"] = []): RoleCandidate {
  return {
    key,
    name: `Candidate ${key}`,
    title: "Platform engineer",
    location: "Example City",
    email: null,
    linkedinUrl: "https://example.test/source-profile",
    sourced: {
      company: "Example Labs",
      shortlisted: false,
      latestSource: { report: { fields } },
    } as RoleCandidate["sourced"],
    crm: null,
  };
}

const assetFields = [
  field("Profile photo URL", "https://example.test/avatar.png"),
  field("Company", "Example Labs"),
  field("Company logo URL", "https://example.test/company.png"),
  field("Company website", "https://example.test/company"),
  field("School", "Example University"),
  field("School logo URL", "https://example.test/school.png"),
  field("School website", "https://example.test/school"),
  field("Education", "BSc Computer Science, Example University, 2015 – 2019"),
];

it("uses supplied assets and links in both layouts without changing row order or callback identity", async () => {
  const rows = [row("second", assetFields), row("first")];
  const onOpen = vi.fn();
  const { view } = await mount(
    <CandidateDirectory rows={rows} selectedKey={rows[0]!.key} onOpen={onOpen} />,
  );
  expect([...view.querySelectorAll("tbody th button")].map((item) => item.textContent)).toEqual([
    "Candidate second",
    "Candidate first",
  ]);
  expect([...view.querySelectorAll("img")].map((item) => item.src)).toEqual([
    "https://example.test/avatar.png",
    "https://example.test/company.png",
    "https://example.test/school.png",
  ]);
  expect(view.querySelector('a[href="https://example.test/company"]')?.textContent).toBe(
    "Example Labs",
  );
  expect(view.querySelector('a[href="https://example.test/school"]')?.textContent).toBe(
    "Example University",
  );
  expect(view.querySelectorAll("tbody tr[data-selected=true]")).toHaveLength(1);
  const name = button(view, "Candidate second");
  name.focus();
  expect(document.activeElement).toBe(name);
  expect(name.type).toBe("button");
  expect(name.getAttribute("aria-label")).toBe("View Candidate second");
  expect(name.getAttribute("aria-current")).toBe("true");
  await act(async () => name.click());
  expect(onOpen).toHaveBeenLastCalledWith(rows[0], 0, name);
  const cards = button(view, "Cards");
  cards.focus();
  await act(async () => cards.click());
  expect(cards.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(cards);
  expect(view.querySelector("table")).toBeNull();
  expect(view.querySelector('ul[aria-label="Candidate cards"]')).not.toBeNull();
  expect(view.querySelectorAll("img")).toHaveLength(3);
  const other = button(view, "Candidate first");
  await act(async () => other.click());
  expect(onOpen).toHaveBeenLastCalledWith(rows[1], 1, other);
  await act(async () => button(view, "Table").click());
  const scroll = view.querySelector('section[aria-label="Candidate table"]') as HTMLElement;
  scroll.focus();
  expect(document.activeElement).toBe(scroll);
  expect(scroll.className).toContain("overflow-auto");
});

it("shows a saved email lookup in progress until an address is known", async () => {
  const person = row("pending");
  person.sourced!.contactLookup = "still_looking";
  const renderRow = () => <CandidateDirectory rows={[person]} onOpen={vi.fn()} />;
  const { view, render } = await mount(renderRow());
  expect(view.querySelector("tbody")?.textContent).toContain("Still looking");
  person.email = "person@example.test";
  await render(renderRow());
  expect(view.querySelector("tbody")?.textContent).toContain(person.email);
  expect(view.querySelector("tbody")?.textContent).not.toContain("Still looking");
});

it("lets a recruiter open an email-only candidate from the table and the cards", async () => {
  const address = "candidate@fixture.example";
  const person = { ...row("directory-entry"), name: null, email: address };
  const onOpen = vi.fn();
  const { view } = await mount(<CandidateDirectory rows={[person]} onOpen={onOpen} />);
  for (const layout of ["Table", "Cards"]) {
    await act(async () => button(view, layout).click());
    const entry = button(view, address);
    expect(entry).toBeDefined();
    await act(async () => entry.click());
    expect(onOpen).toHaveBeenLastCalledWith(person, 0, entry);
  }
});

it("does not turn missing fields or unknown criteria into matches, partial matches, or invented activity", async () => {
  const empty = row("missing");
  Object.assign(empty, {
    name: null,
    title: null,
    location: null,
    linkedinUrl: null,
    sourced: null,
  });
  const unknown = row("unknown", [
    { ...field("Rust", "unclear"), providerStatus: "unclear" },
    field("Score", "72"),
  ]);
  const { view } = await mount(<CandidateDirectory rows={[empty, unknown]} onOpen={vi.fn()} />);
  expect(button(view, "Unnamed candidate")).toBeDefined();
  expect(view.textContent).toContain("Rust · Unknown");
  expect(view.textContent).not.toContain("72");
  expect(view.textContent).toContain("No search grade recorded");
  expect(view.textContent).not.toContain("Partial match");
  expect(view.textContent).not.toContain("Rust · Match");
  expect(view.textContent).not.toContain("No activity");
  expect(view.textContent).not.toContain("Education");
  expect(view.querySelectorAll("img")).toHaveLength(0);
  expect(view.querySelectorAll("tbody tr")[0]?.querySelector("a")).toBeNull();
});

it.each([["hold", "On hold"], ["pass", "Passed"]] as const)(
  "shows the local %s decision alongside the existing external CRM stage",
  async (decision, label) => {
    const candidate = row("stage-and-decision");
    candidate.crm = { stage: "Interview" } as RoleCandidate["crm"];
    candidate.sourced!.decision = decision;
    const { view } = await mount(<CandidateDirectory rows={[candidate]} onOpen={vi.fn()} />);
    const tableRow = view.querySelector("tbody tr")!;
    expect(tableRow.textContent).toContain("Interview");
    expect(tableRow.textContent).toContain(label);
  },
);

it("keeps actual supplied fit states and stored statuses separate", async () => {
  const candidate = row("states", [
    { ...field("Go", "match"), providerStatus: "match" },
    { ...field("Rust", "miss"), providerStatus: "miss" },
  ]);
  candidate.crm = { stage: "not_interested", outreachStatus: "replied" } as RoleCandidate["crm"];
  candidate.sourced!.shortlisted = true;
  const { view, render } = await mount(<CandidateDirectory rows={[candidate]} onOpen={vi.fn()} />);
  expect(view.textContent).toContain("Go · Match");
  expect(view.textContent).toContain("Rust · Gap");
  expect(view.textContent).toContain("Not interested");
  expect(view.textContent).toContain("Shortlisted");
  const headers = [...view.querySelectorAll("thead th")].map((cell) => cell.textContent);
  const cells = view.querySelector("tbody tr")!.children;
  expect(cells[headers.indexOf("Status")]!.textContent).not.toContain("Replied");
  expect(cells[headers.indexOf("Outreach")]!.textContent).toContain("Replied");
  await render(
    <CandidateDirectory
      rows={[
        row("partial", [
          field("Requirements assessment", "R1: Partial - C++ experience in a lab."),
        ]),
      ]}
      onOpen={vi.fn()}
    />,
  );
  expect(view.textContent).toContain("Criterion name unavailable · R1 · Partial match");
});

it("rejects unsafe source URLs and mismatched organization images and recovers on a new supplied image", async () => {
  const unsafe = row("unsafe", [
    field("Profile photo URL", "javascript:alert(1)"),
    field("Company", "Old Company"),
    field("Company logo URL", "https://example.test/old-company.png"),
    field("Company website", "https://example.test/old-company"),
    field("Education", "Example University"),
    field("School logo URL", "https://example.test/unpaired-school.png"),
  ]);
  unsafe.linkedinUrl = "javascript:alert(1)";
  const { view, render } = await mount(<CandidateDirectory rows={[unsafe]} onOpen={vi.fn()} />);
  expect(view.querySelectorAll("img,a")).toHaveLength(0);
  const supplied = row("unsafe", assetFields);
  await render(<CandidateDirectory rows={[supplied]} onOpen={vi.fn()} />);
  const photo = view.querySelector('img[src="https://example.test/avatar.png"]')!;
  await act(async () => photo.dispatchEvent(new Event("error")));
  expect(view.querySelector('img[src="https://example.test/avatar.png"]')).toBeNull();
  await render(
    <CandidateDirectory
      rows={[row("unsafe", [field("Profile photo URL", "https://example.test/new-avatar.png")])]}
      onOpen={vi.fn()}
    />,
  );
  expect(view.querySelector('img[src="https://example.test/new-avatar.png"]')).not.toBeNull();
});

it("keeps caller actions independent of opening and uses fresh callbacks after rows change", async () => {
  const onOpen = vi.fn();
  const onAction = vi.fn();
  const rows = [row("original")];
  const { view, render } = await mount(
    <CandidateDirectory
      rows={rows}
      onOpen={onOpen}
      renderActions={() => (
        <button type="button" onClick={onAction}>
          Shortlist
        </button>
      )}
    />,
  );
  await act(async () => button(view, "Shortlist").click());
  expect(onAction).toHaveBeenCalledTimes(1);
  expect(onOpen).not.toHaveBeenCalled();
  const updated = row("updated");
  updated.name = "Long candidate name ".repeat(20);
  const nextOpen = vi.fn();
  await render(<CandidateDirectory rows={[updated]} selectedKey="updated" onOpen={nextOpen} />);
  const name = button(view, updated.name);
  expect(name).toBeDefined();
  expect(name.title).toBe(updated.name);
  await act(async () => name.click());
  expect(nextOpen).toHaveBeenCalledWith(updated, 0, name);
  expect(onOpen).not.toHaveBeenCalled();
  expect(view.textContent).not.toContain("Candidate original");
  await render(<CandidateDirectory rows={[]} onOpen={nextOpen} />);
  expect(view.textContent).toBe("");
});

it("opens every saved check with this person's evidence and source from Results", async () => {
  const checks: Array<{
    label: string;
    level: string;
    evidence: string;
    pendingReason?: string;
    sourceUrls?: string[];
    sources?: Array<{ url: string; scope: string }>;
  }> = [
    { label: "Years in engineering", level: "strong", evidence: "Eight years in engineering." },
    { label: "Payments experience", level: "strong", evidence: "Built the checkout service." },
    {
      label: "Onsite work",
      level: "silent",
      evidence: "Lives in Singapore.",
      pendingReason: "Acceptance of onsite work is unverified.",
    },
    {
      label: "Client negotiation",
      level: "strong",
      evidence: "Ran the renewal negotiation.",
      sourceUrls: ["https://evidence.example.test/renewal"],
      sources: [{ url: "https://evidence.example.test/renewal", scope: "finding" }],
    },
  ];
  const candidate = row("checks", [
    {
      ...field("Requirements assessment", "Four saved checks"),
      structuredValue: { requirementChecks: checks },
    },
  ]);
  const other = row("second", [
    field("Requirements assessment", "Tenure: Unknown - No employment dates."),
  ]);
  const { view } = await mount(
    <CandidateDirectory rows={[candidate, other]} showQualification onOpen={vi.fn()} />,
  );
  const criteria = () =>
    [...view.querySelectorAll("details")].filter(
      (node) => node.querySelector("summary")?.textContent === "Criteria",
    );
  // The table keeps the evidence with the hard requirements, one click away (or all by Evidence).
  expect(criteria()).toHaveLength(0);
  expect(view.textContent).not.toContain("Built the checkout service.");
  await act(async () => button(view, "Evidence").click());
  const rows = [...view.querySelectorAll("tbody tr")];
  for (const check of checks) expect(rows[0]?.textContent).toContain(check.evidence);
  expect(rows[0]?.textContent).toContain("Acceptance of onsite work is unverified.");
  expect(rows[0]?.querySelector('a[href="https://evidence.example.test/renewal"]')).not.toBeNull();
  expect(rows[1]?.textContent).toContain("No employment dates.");
  expect(rows[1]?.textContent).not.toContain("Built the checkout service.");
  for (const layout of ["Cards"]) {
    await act(async () => button(view, layout).click());
    const disclosures = criteria();
    const evidence = disclosures[0]!;
    expect(disclosures).toHaveLength(2);
    expect(disclosures.every((entry) => entry.open)).toBe(true);
    expect(disclosures[1]?.textContent).toContain("No employment dates.");
    expect(disclosures[1]?.textContent).not.toContain("Built the checkout service.");
    for (const check of checks) expect(evidence.textContent).toContain(check.evidence);
    expect(evidence.textContent).toContain("Acceptance of onsite work is unverified.");
    expect(evidence.querySelector("a")?.href).toBe("https://evidence.example.test/renewal");
  }
});

it("uses source-revision-matched criterion definitions in table and cards, never a newer role definition", async () => {
  const candidate = row("definition", [
    field("Requirements assessment", "R4: Partial - Prototype only."),
  ]);
  candidate.sourced = {
    ...candidate.sourced!,
    latestSource: { ...candidate.sourced!.latestSource!, roleRevisionId: "revision-1" },
  };
  const criterionRevision = {
    id: "revision-1",
    criteria: [
      {
        id: "R4",
        priority: "hard" as const,
        sourceRefs: [],
        definitionQuestions: [],
        expression: { kind: "atom" as const, id: "cpp", statement: "C++ production systems" },
      },
    ],
  };
  const { view, render } = await mount(
    <CandidateDirectory
      rows={[candidate]}
      criterionRevision={criterionRevision}
      onOpen={vi.fn()}
    />,
  );
  expect(view.textContent).toContain("C++ production systems · R4 · Partial match");
  await act(async () => button(view, "Cards").click());
  expect(view.textContent).toContain("C++ production systems · R4 · Partial match");
  await render(
    <CandidateDirectory
      rows={[candidate]}
      criterionRevision={{ ...criterionRevision, id: "revision-2" }}
      onOpen={vi.fn()}
    />,
  );
  expect(view.textContent).not.toContain("C++ production systems");
  expect(view.textContent).toContain("Criterion name unavailable · R4 · Partial match");
});

it("shows a contacted recruiter's referral with its true source in a mixed search directory", async () => {
  const contact = row("referral");
  contact.sourced!.origin = "recruiter_outreach";
  const graded = row("graded", [field("Match score", "82")]);
  const { view } = await mount(<CandidateDirectory rows={[graded, contact]} onOpen={vi.fn()} />);
  const referral = button(view, contact.name!).closest("tr")!;
  expect(referral.textContent).toContain("Recruiter-provided · contacted");
  expect(referral.textContent).not.toMatch(/\bExa\b/);
  expect(referral.querySelector('[title="Role match grade"]')).toBeNull();
});

it("shows the missing search grade even when a whole page only contains historical or imported rows", async () => {
  const { view, render } = await mount(
    <CandidateDirectory rows={[row("a"), row("b")]} onOpen={vi.fn()} />,
  );
  const headers = () => [...view.querySelectorAll("thead th")].map((th) => th.textContent);
  expect(headers()).toContain("Role match grade");
  expect(view.querySelectorAll("tbody [title='Role match grade']")).toHaveLength(2);
  await render(
    <CandidateDirectory rows={[row("a"), row("b", [field("Grade", "A")])]} onOpen={vi.fn()} />,
  );
  const grades = [...view.querySelectorAll("tbody [title='Role match grade']")];
  expect(grades.map((cell) => cell.textContent)).toEqual([
    "No search grade recorded",
    "No search grade recorded",
  ]);
});

it("shows education from a graded row and from the saved profile when the newest row has none", async () => {
  const graded = projectRecruitingCandidateReport({
    name: "Candidate graded",
    linkedin_url: "https://www.linkedin.com/in/graded",
    current_title: "Site Leader",
    current_company: "Example Fulfillment",
    education: ["Example State University | BS, Supply Chain | 2010 – 2014"],
    match_score: 97,
    match_tier: "Strong",
  });
  const saved = row(
    "saved",
    graded.fields.filter((item) => item.label !== "Education"),
  );
  saved.sourced!.savedProfile = {
    personKey: "linkedin:/in/saved",
    provider: "people_search",
    fetchedAt: "2026-10-30T10:00:00.000Z",
    headline: null,
    profileImageUrl: null,
    experience: [],
    education: [
      {
        school_name: "Example Institute of Technology",
        degree: "MS",
        field_of_study: "Operations research",
        school_url: null,
        school_logo_url: null,
        start_date: "2015",
        end_date: "2017",
      },
    ],
  };
  const majorOnly = row("major-only", []);
  majorOnly.sourced!.savedProfile = {
    ...saved.sourced!.savedProfile,
    personKey: "linkedin:/in/major-only",
    education: [{
      ...saved.sourced!.savedProfile.education[0]!,
      school_name: null, degree: null, field_of_study: "Applied mathematics",
      start_date: null, end_date: null,
    }],
  };
  const { view } = await mount(
    <CandidateDirectory rows={[row("graded", graded.fields), saved, majorOnly]} onOpen={vi.fn()} />,
  );
  const cells = [...view.querySelectorAll("tbody tr")].map((item) => item.textContent ?? "");
  expect(cells[0]).toContain("Example State University");
  expect(cells[1]).toContain("Example Institute of Technology");
  expect(cells[1]).toContain("Operations research");
  expect(cells[2]).toContain("Applied mathematics");
});

it("keeps the same individual selection across cards, board and table", async () => {
  const rows = [row("one"), row("two")];
  function Directory() {
    const [keys, set] = useState(new Set(["one"]));
    return <CandidateDirectory rows={rows} selection={{ keys, set }} onOpen={vi.fn()} board />;
  }
  const { view } = await mount(<Directory />);
  const check = (name: string) =>
    view.querySelector<HTMLElement>(`[aria-label="Select Candidate ${name}"]`)!;
  await act(async () => button(view, "Cards").click());
  await act(async () => check("two").click());
  await act(async () => button(view, "Board").click());
  expect(check("one").getAttribute("aria-checked")).toBe("true");
  expect(check("two").getAttribute("aria-checked")).toBe("true");
  await act(async () => check("one").click());
  await act(async () => button(view, "Table").click());
  expect(check("one").getAttribute("aria-checked")).toBe("false");
  expect(check("two").getAttribute("aria-checked")).toBe("true");
});

it("shows the same people in a board grouped only by their recorded states", async () => {
  const one = row("one");
  const two = row("two");
  one.sourced!.shortlisted = true;
  two.sourced!.decision = "hold";
  // Fosp 11-20 (2a781497): people the recruiter turned down in chat showed unmarked.
  const three = row("three");
  three.sourced!.recruiterVerdict = "not_fit";
  const onOpen = vi.fn();
  const { view } = await mount(
    <CandidateDirectory rows={[one, two, three]} onOpen={onOpen} board />,
  );
  await act(async () => button(view, "Board").click());
  expect(view.querySelector('[aria-label="Shortlisted"]')?.textContent).toContain("Candidate one");
  expect(view.querySelector('[aria-label="On hold"]')?.textContent).toContain("Candidate two");
  expect(view.querySelector('[aria-label="Passed"]')?.textContent).toContain("Candidate three");
  expect(view.textContent).not.toContain("Hired");
  expect(view.querySelectorAll("[data-candidate-name]")).toHaveLength(3);
  await act(async () => view.querySelector<HTMLButtonElement>("[data-candidate-name]")!.click());
  expect(onOpen.mock.calls[0]?.[0]).toBe(one);
  await act(async () => button(view, "Table").click());
  expect(view.querySelectorAll("[data-candidate-name]")).toHaveLength(3);
  expect(view.textContent).toContain("Passed");
});

it("shows a grade made before the brief changed as it was given", async () => {
  // Big-ask 11-25: one loosened requirement showed all 123 people as 需要重新评估.
  const graded = row("graded");
  graded.sourced!.ranking = {
    source: "exa",
    state: "current",
    roleRevisionId: "earlier-brief",
    sourceEffectId: null,
    grade: "Strong",
    score: 80,
    group: "strong_match",
  };
  const { view } = await mount(<CandidateDirectory rows={[graded]} onOpen={vi.fn()} />);
  expect(view.querySelector("tbody tr [title='Role match grade']")?.textContent).toBe("Strong");
  expect(view.textContent).not.toContain("Needs a new review");
});

it("keeps a saved strong grade visible beside current qualification and its reason across layouts", async () => {
  const pending = row("pending");
  pending.sourced!.ranking = {
    source: "exa",
    state: "current",
    roleRevisionId: "saved-brief",
    sourceEffectId: "receipt",
    grade: "Strong",
    score: 91,
    group: "strong_match",
  };
  pending.sourced!.qualification = { state: "pending", reason: "Japanese fluency" };
  const declined = row("declined");
  declined.sourced!.qualification = { state: "ineligible", reason: "Ruled out by the recruiter." };
  const verified = row("verified");
  verified.sourced!.qualification = {
    state: "verified",
    reason: "The search verified the current hard requirements.",
  };
  const { view } = await mount(
    <CandidateDirectory rows={[pending, declined, verified]} showQualification onOpen={vi.fn()} />,
  );
  for (const mode of ["Table", "Cards"]) {
    await act(async () => button(view, mode).click());
    const people = [
      ...view.querySelectorAll(
        mode === "Table" ? "tbody tr" : "li[data-index], ul[aria-label='Candidate cards'] > li",
      ),
    ];
    expect(people[0]?.querySelector("[title='Role match grade']")?.textContent).toBe("Strong");
    expect(people[0]?.textContent).toContain("More evidence needed");
    expect(people[0]?.textContent).toContain("Japanese fluency");
    expect(people[1]?.textContent).toContain("Ruled out by the recruiter.");
    expect(people[2]?.textContent).toContain("Meets requirements");
    expect(view.textContent).toContain("Role match grade");
    expect(view.textContent).toContain("Current hard requirements");
  }
});

it("keeps the complete grade reason available while deferring card evidence", async () => {
  const reason = "Strong production experience. ".repeat(12);
  const ranking = {
    source: "exa",
    state: "current",
    roleRevisionId: "saved-brief",
    sourceEffectId: "receipt",
    grade: "Strong",
    score: 91,
    group: "strong_match",
    reason,
  } as const;
  const { view } = await mount(
    <Fit ranking={ranking} sections={directoryProfile(row("reason")).sections} />,
  );
  const disclosure = view.querySelector("details")!;
  expect(disclosure.open).toBe(false);
  await act(async () => disclosure.querySelector("summary")!.click());
  expect(disclosure.open).toBe(true);
  expect(disclosure.textContent).toContain(reason);
});

it.each([true, false])("leads with a saved criterion and keeps source passages folded (compact %s)", async (compact) => {
  const sections = directoryProfile(row("compact-evidence")).sections;
  const text = "### Original profile [link](https://example.test/)\nFunding round";
  const ranking = {
    source: "exa", state: "current", roleRevisionId: "saved-brief", sourceEffectId: "receipt",
    grade: "Strong", score: 91, group: "strong_match", reason: text,
  } as const;
  const requirements = [
    { key: "a", label: "Kubernetes", status: "unknown" as const, sourceUrls: [], text: "" },
    { key: "b", label: "PostgreSQL", status: "match" as const, sourceUrls: [], text },
  ];
  const { view } = await mount(
    <Fit ranking={ranking} sections={{ ...sections, requirements }} compact={compact} expandEvidence />,
  );
  const reason = view.querySelector<HTMLDetailsElement>("details")!;
  expect(reason.querySelector("summary")?.textContent).toContain("PostgreSQL");
  expect(reason.querySelector("summary")?.textContent).not.toContain("Funding");
  expect(reason.open).toBe(false);
  expect(reason.textContent).toContain(text);
  const source = view.querySelector<HTMLDetailsElement>("details[open] details")!;
  expect(source.open).toBe(false);
  await act(async () => source.querySelector("summary")!.click());
  expect(source.open).toBe(true);
  expect(source.textContent).toContain(text);
});
