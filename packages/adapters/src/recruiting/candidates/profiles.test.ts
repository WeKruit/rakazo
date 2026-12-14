import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  listRecruitingRolePoolRuns: vi.fn(),
  listRecruitingSavedProfiles: vi.fn(),
  listRunToolResults: vi.fn(),
  saveRecruitingSavedProfile: vi.fn(),
}));
vi.mock("@rakazo/db", async (original) => ({
  ...db,
  mergeRecruitingProfileFacts: (await original<typeof import("@rakazo/db")>()).mergeRecruitingProfileFacts,
}));
// Posting people beyond the target is covered by quick-search.postgres.test.ts.
vi.mock("./post-beyond-target.js", () => ({ postPeopleBeyondTarget: vi.fn() }));

import {
  executeRecruitingProfilesTool,
  fillRecruitingRoleProfiles,
  keepSearchHistory,
  linkedinPersonKey,
  peopleFromSearch,
  prepareRecruitingProfileRows,
  profileFromLookup,
  RecruitingProfileError,
} from "./profiles.js";
import { AGENT_RUN_PEOPLE_SCHEMA } from "../search/research.js";

const ENDPOINT = "https://mcp.coresignal.com/mcp/v2";
const PLATFORM_SEARCH = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa";
const KEY = "linkedin:/in/ada-example";
const record = {
  linkedin_url: "https://uk.linkedin.com/in/Ada-Example/",
  picture_url: "https://media.example.com/ada.jpg",
  headline: "Warehouse operations lead",
  experience: [
    {
      position_title: "Operations Manager",
      company_name: "Acme Logistics",
      company_website: "acme-logistics.example",
      company_logo_url: "https://logos.example/acme.png",
      company_industry: "Logistics",
      company_size_range: "1,001-5,000 employees",
      date_from_year: 2021,
      date_from_month: 3,
      date_to: null,
      active_experience: 1,
    },
    {
      position_title: "Shift Supervisor",
      company_name: "Beta Freight",
      company_website: "javascript:alert(1)",
      date_from: "June 2017",
      date_to: "February 2021",
      active_experience: 0,
    },
  ],
  education: [
    {
      institution_name: "Example University",
      degree: "B.S. Supply Chain",
      institution_logo_url: "https://logos.example/eu.png",
      institution_website: "https://www.eu.example",
      date_from_year: 2013,
      date_to_year: 2017,
    },
  ],
};
const mcpResult = { content: [{ type: "text", text: JSON.stringify({ data: record }) }] };

describe("linkedinPersonKey", () => {
  it("matches the pool key across hosts, case and a missing scheme", () => {
    expect(linkedinPersonKey("https://uk.linkedin.com/in/Ada-Example/")).toBe(KEY);
    expect(linkedinPersonKey("linkedin.com/in/ada-example")).toBe(KEY);
    expect(linkedinPersonKey("https://example.com/in/ada-example")).toBeNull();
    expect(linkedinPersonKey("https://www.linkedin.com/company/acme")).toBeNull();
  });
});

describe("profileFromLookup", () => {
  it("retains each supplied course of study when the school or degree is unknown", () => {
    const result = { data: {
      linkedin_url: record.linkedin_url,
      education: [
        { institution_name: "Example University", degree: "MS", field_of_study: "Physics" },
        { field_of_study: "Applied mathematics" },
        {},
      ],
    } };
    expect(profileFromLookup(result, ENDPOINT, "linkedin:/in/wrong-person")).toBeNull();
    expect(profileFromLookup(result, ENDPOINT, KEY)?.facts.education).toMatchObject([
      { school_name: "Example University", degree: "MS", field_of_study: "Physics" },
      { school_name: null, degree: null, field_of_study: "Applied mathematics" },
    ]);
  });
  it.each(["picture_url", "profile_picture_url"])(
    "retains a photo-only %s record for the exact saved person",
    (field) => {
      const result = { data: { linkedin_url: record.linkedin_url, [field]: record.picture_url } };
      expect(profileFromLookup(result, ENDPOINT, KEY)?.facts).toMatchObject({
        profileImageUrl: record.picture_url,
        experience: [],
        education: [],
      });
      expect(profileFromLookup(result, ENDPOINT, "linkedin:/in/another-person")).toBeNull();
    },
  );
  it("maps the person's own record into dated history, logos and photo", () => {
    const found = profileFromLookup(mcpResult, ENDPOINT, KEY);
    expect(found?.provider).toBe("coresignal");
    expect(found?.facts.profileImageUrl).toBe("https://media.example.com/ada.jpg");
    expect(found?.facts.experience[0]).toMatchObject({
      title: "Operations Manager",
      company_name: "Acme Logistics",
      company_url: "https://acme-logistics.example/",
      company_logo_url: "https://logos.example/acme.png",
      company_industry: "Logistics",
      company_size: "1,001-5,000 employees",
      start_date: "2021-03",
      end_date: null,
      is_current: true,
    });
    expect(found?.facts.experience[1]).toMatchObject({
      company_url: null,
      start_date: "June 2017",
      end_date: "February 2021",
      is_current: false,
    });
    expect(found?.facts.education[0]).toMatchObject({
      school_name: "Example University",
      school_logo_url: "https://logos.example/eu.png",
      start_date: "2013",
      end_date: "2017",
    });
  });

  it("never saves another person's record or an unknown connector's result", () => {
    expect(profileFromLookup(mcpResult, ENDPOINT, "linkedin:/in/someone-else")).toBeNull();
    expect(profileFromLookup(mcpResult, "https://mcp.other.example/mcp", KEY)).toBeNull();
    expect(
      profileFromLookup({ content: [{ type: "text", text: "no data" }] }, ENDPOINT, KEY),
    ).toBeNull();
  });
});

describe("executeRecruitingProfilesTool", () => {
  const actor = {
    spaceId: "s1",
    userId: "u1",
    email: "owner@example.com",
    isDeploymentOwner: false,
  };
  const prisma = {} as never;
  beforeEach(() => vi.resetAllMocks());

  it("saves the newest matching lookup of this run with its own time", async () => {
    const createdAt = new Date("2026-10-24T22:00:00Z");
    db.listRunToolResults.mockResolvedValue([
      { effectId: "e-other", toolName: "entity_fetch", endpoint: ENDPOINT, result: {}, createdAt },
      {
        effectId: "e1",
        toolName: "entity_fetch",
        endpoint: ENDPOINT,
        result: mcpResult,
        createdAt,
      },
    ]);
    db.saveRecruitingSavedProfile.mockImplementation(async (_p, _a, _r, input) => ({
      ...input.profile,
      personKey: input.personKey,
      provider: input.provider,
      fetchedAt: input.fetchedAt.toISOString(),
    }));
    const result = await executeRecruitingProfilesTool(prisma, actor, "run1", {
      operation: "save",
      candidateKey: KEY,
    });
    expect(db.saveRecruitingSavedProfile).toHaveBeenCalledWith(
      prisma,
      actor,
      "run1",
      expect.objectContaining({ personKey: KEY, sourceEffectId: "e1", fetchedAt: createdAt }),
    );
    expect(result).toMatchObject({
      saved: true,
      positions: 2,
      datedPositions: 2,
      degrees: 1,
      photo: true,
    });
  });

  it("reads the run's calls a page at a time and stops at the page with the lookup", async () => {
    const createdAt = new Date("2026-10-24T22:00:00Z");
    const empty = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        effectId: `e-${i}`,
        toolName: "entity_fetch",
        endpoint: ENDPOINT,
        result: {},
        createdAt,
      }));
    db.listRunToolResults.mockReset();
    db.listRunToolResults
      .mockResolvedValueOnce(empty(20))
      .mockResolvedValueOnce([
        {
          effectId: "e1",
          toolName: "entity_fetch",
          endpoint: ENDPOINT,
          result: mcpResult,
          createdAt,
        },
        ...empty(19),
      ])
      .mockResolvedValue(empty(20));
    db.saveRecruitingSavedProfile.mockImplementation(async (_p, _a, _r, input) => ({
      ...input.profile,
      personKey: input.personKey,
      provider: input.provider,
      fetchedAt: input.fetchedAt.toISOString(),
    }));
    await executeRecruitingProfilesTool(prisma, actor, "run1", {
      operation: "save",
      candidateKey: KEY,
    });
    expect(db.listRunToolResults.mock.calls.map((call) => call.slice(3))).toEqual([
      [20, 0],
      [20, 20],
    ]);
    expect(db.saveRecruitingSavedProfile).toHaveBeenCalledWith(
      prisma,
      actor,
      "run1",
      expect.objectContaining({ sourceEffectId: "e1" }),
    );
  });

  it("refuses to save without a lookup or a LinkedIn identity", async () => {
    db.listRunToolResults.mockResolvedValue([]);
    await expect(
      executeRecruitingProfilesTool(prisma, actor, "run1", {
        operation: "save",
        candidateKey: KEY,
      }),
    ).rejects.toBeInstanceOf(RecruitingProfileError);
    await expect(
      executeRecruitingProfilesTool(prisma, actor, "run1", {
        operation: "save",
        candidateKey: "name:ada",
      }),
    ).rejects.toBeInstanceOf(RecruitingProfileError);
    expect(db.saveRecruitingSavedProfile).not.toHaveBeenCalled();
  });

  it("lists who already has a saved profile", async () => {
    db.listRecruitingSavedProfiles.mockResolvedValue(
      new Map([
        [
          KEY,
          {
            personKey: KEY,
            provider: "coresignal",
            fetchedAt: "2026-10-24T22:00:00.000Z",
            headline: null,
            profileImageUrl: null,
            experience: [],
            education: [],
          },
        ],
      ]),
    );
    const result = await executeRecruitingProfilesTool(prisma, actor, "run1", {
      operation: "list",
      candidateKeys: [KEY, "linkedin:/in/new"],
    });
    expect(result).toEqual({
      items: [
        expect.objectContaining({ candidateKey: KEY, saved: true }),
        { candidateKey: "linkedin:/in/new", saved: false },
      ],
    });
  });

  // Simulated reference-profiles ref-17: asked for each saved person's positions and education,
  // Kruit could read only presence and counts and told the recruiter no education was saved.
  it("returns the saved work history, education and public links when details are asked for", async () => {
    const experience = [{ title: "Storage SRE", company_name: "Example", start_date: "2020-01-01" }];
    const education = [{ school: "Example University", degree: "BSc" }];
    db.listRecruitingSavedProfiles.mockResolvedValue(new Map([[KEY, {
      personKey: KEY, provider: "people_search", fetchedAt: "2026-12-06T06:21:39.614Z",
      headline: "Storage SRE", profileImageUrl: "https://example.test/p.jpg", email: "private@example.test",
      githubUrl: "https://github.com/example", websiteUrl: null, stackOverflowUrl: null,
      experience, education,
    }]]));
    const result = await executeRecruitingProfilesTool(prisma, actor, "run1", {
      operation: "list", candidateKeys: [KEY], details: true,
    });
    expect(result.items![0]).toMatchObject({ saved: true, headline: "Storage SRE", experience, education,
      githubUrl: "https://github.com/example" });
    expect(JSON.stringify(result)).not.toContain("private@example.test");
  });
});

describe("prepareRecruitingProfileRows", () => {
  // Staging 11-14: save_search failed twice with "invalid input syntax for type json". An emoji
  // cut in half (a lone surrogate) cannot be stored in a JSON column.
  it("keeps every saved string storable, even an emoji cut in half", () => {
    const [row] = prepareRecruitingProfileRows([
      {
        name: "Ada Example",
        linkedin_url: "https://www.linkedin.com/in/ada-example",
        current_title: `${"a".repeat(299)}😀`.slice(0, 300),
        snippet: `Kafka in production ${String.fromCharCode(0xd83d)}`,
      },
    ]);
    const strings: string[] = [];
    JSON.stringify(row, (_key, value) => {
      if (typeof value === "string") strings.push(value);
      return value;
    });
    expect(strings.length).toBeGreaterThan(2);
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(strings.filter((value) => lone.test(value))).toEqual([]);
    expect(row).toMatchObject({ snippet: "Kafka in production " });
  });
});

describe("peopleFromSearch", () => {
  it("preserves grounded profile sections through the people run and the saved row", () => {
    const person = {
      name: "Ada Example", linkedin_url: record.linkedin_url,
      profile_evidence: [
        { section: "skills", value: "Go" }, { section: "projects", value: "Payments Migration" },
        { section: "certifications", value: "Documented certificate" },
        { section: "languages", value: "Professional French" },
        { section: "skills", value: "Unsubstantiated skill", source_urls: ["https://example.test/location"] },
      ],
    };
    const source = "https://example.test/professional-bio";
    const result = { structuredContent: { id: "agent_run_profile", status: "completed",
      output: { structured: { people: [person] }, grounding: person.profile_evidence.map((_, i) => ({
        field: `structured.people[0].profile_evidence[${i}].value`,
        citations: [{ url: i === 4 ? "https://linkedin.com/in/another-person" : source }],
      })).concat([{ field: "structured.people[0].location", citations: [{ url: "https://example.test/location" }] }]) },
    } };
    const [saved] = prepareRecruitingProfileRows(peopleFromSearch(result, PLATFORM_SEARCH));
    expect(saved).toMatchObject({ _profile: {
      profileEvidence: person.profile_evidence.slice(0, 4).map(item => ({ ...item, sourceUrls: [source] })),
    } });
  });
  it("retains an existing profile’s skills and summary when preparing an archived search row", () => {
    const facts = { headline: null, profileImageUrl: null, education: [], experience: [],
      skills: ["Go"], summary: "Builds routing engines." };
    const result = prepareRecruitingProfileRows([{ name: "Ada Example", linkedin_url: record.linkedin_url, _profile: facts }]);
    expect(result[0]).toMatchObject({ _profile: facts });
  });
  it("projects partial and multiple structured education records from a completed run", () => {
    const education = [
      { school_name: null, degree: null, field_of_study: "Mathematics", start_date: null, end_date: null },
      { school_name: "Example University", degree: "MS", field_of_study: null, start_date: null, end_date: "2022" },
    ];
    const result = { structuredContent: {
      id: "agent_run_education", status: "completed",
      output: {
        structured: { people: [{ name: "Ada Example", linkedin_url: record.linkedin_url, education }] },
        grounding: [
          { field: "structured.people[0].education", citations: [
            { url: "https://example.test/academic-bio" }, { url: "https://linkedin.com/in/wrong-person" },
            { url: "javascript:alert(1)" }, { url: "https://user:pw@example.test/" },
          ] },
          { field: "structured.people[0].education[1].degree", citations: [{ url: "https://example.test/academic-bio" }] },
          { field: "structured.people[1].education", citations: [{ url: "https://example.test/another-bio" }] },
        ],
      },
    } };
    const rows = peopleFromSearch(result, PLATFORM_SEARCH);
    expect(prepareRecruitingProfileRows(rows)).toMatchObject([
      { linkedin_url: "https://www.linkedin.com/in/ada-example", _profile: { education, educationSourceUrls: ["https://example.test/academic-bio"] } },
    ]);
  });
  it("reads the people a finished agent run returned, with their education", () => {
    const body = {
      success: true,
      id: "agent_run_1",
      status: "completed",
      output: {
        text: "Found two.",
        structured: {
          people: [
            {
              name: "Ada Example",
              linkedin_url: "https://linkedin.com/in/ada-example?trk=x",
              current_role: "Payments Engineer",
              current_company: "Acme",
              location: "New York, NY",
              experience: "Engineer | Previous Co | | 2017 – 2020 | Boston",
              education: ["State University | BS, Computer Science | 2012 – 2016"],
              evidence: "Built the ledger service in Go.",
              match_score: 91,
              match_tier: "Strong",
              fit_reasons: "Six years on payment ledgers in Go.",
            },
            { name: "No Link", linkedin_url: null, evidence: "n/a" },
          ],
        },
      },
    };
    const result = { content: [{ type: "text", text: JSON.stringify(body) }] };
    expect(peopleFromSearch(result, PLATFORM_SEARCH)).toMatchObject([
      {
        name: "Ada Example",
        linkedin_url: "https://www.linkedin.com/in/ada-example",
        current_title: "Payments Engineer",
        current_company: "Acme",
        location: "New York, NY",
        experience: "Engineer | Previous Co | | 2017 – 2020 | Boston",
        snippet: "Built the ledger service in Go.",
        education: "State University | BS, Computer Science | 2012 – 2016",
        // The run graded her as it found her: the grade and its reason stay on the row.
        match_score: 91,
        match_tier: "Strong",
        why_recommended: "Six years on payment ledgers in Go.",
      },
    ]);
    const running = { id: "agent_run_1", status: "running", outputReady: false };
    expect(
      peopleFromSearch(
        { content: [{ type: "text", text: JSON.stringify(running) }] },
        PLATFORM_SEARCH,
      ),
    ).toEqual([]);
  });

  it("gives every field the people run is asked for a place on the saved row", () => {
    // A field the run returns but the saved row drops is invisible on Results, in chat lists and
    // to the agent (round V 12-10: reasons and schools were lost between source and screens).
    const fields = AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties;
    const person = Object.fromEntries(
      Object.keys(fields).map((field) => [
        field,
        field === "linkedin_url"
          ? "https://www.linkedin.com/in/field-check"
          : field === "match_score"
            ? 77
            : field === "match_tier"
              ? "Promising"
              : field === "hard_criteria"
                ? [{ id: "req", status: "confirmed", evidence: "marker-hard_criteria", verification_method: "profile" }]
                : `marker-${field}`,
      ]),
    );
    const body = { id: "agent_run_fields", status: "completed", output: { structured: { people: [person] } } };
    const [row] = peopleFromSearch({ content: [{ type: "text", text: JSON.stringify(body) }] }, PLATFORM_SEARCH);
    const saved = JSON.stringify(row);
    // Fields with their own home, named so none is dropped silently.
    const storedElsewhere: Record<string, string> = {
      hard_criteria: "the person's assessment (core recruiting-exa-evidence.ts)",
    };
    const missing = Object.keys(fields).filter(
      (field) =>
        !storedElsewhere[field] &&
        !saved.includes(
          field === "linkedin_url" ? "field-check" : field === "match_score" ? "77" : field === "match_tier" ? "Promising" : `marker-${field}`,
        ),
    );
    expect(missing).toEqual([]);
  });

  it("reads people from JSON previews, nested records and markdown tables", () => {
    const json = {
      structuredContent: {
        total: 412,
        preview: [
          {
            full_name: "Ada Example",
            active_experience_title: "Sort Center Manager",
            active_experience_company_name: "Acme Parcel",
            location_full: "Edison, New Jersey, United States",
            professional_network_url: "https://uk.linkedin.com/in/Ada-Example/?trk=x",
            experience: [{ title: "Shift Lead", company_name: "Beta", url: "https://x.example" }],
          },
          { full_name: "No Link", active_experience_title: "Manager" },
          { name: "Acme Parcel", linkedin_url: "https://www.linkedin.com/company/acme" },
        ],
      },
    };
    const table = {
      content: [
        {
          type: "text",
          text: "Found 2 people\n\n| Full name | Job title | Company name | Location | LinkedIn URL |\n|---|---|---|---|---|\n| Ben Sample | Warehouse Ops Supervisor | Gamma Fulfillment | Newark, NJ | linkedin.com/in/ben-sample |\n| Ada Example | Sort Center Manager | Acme Parcel | Edison, NJ | https://www.linkedin.com/in/ada-example |",
        },
      ],
    };
    expect(peopleFromSearch(json, ENDPOINT)).toMatchObject([
      {
        name: "Ada Example",
        linkedin_url: "https://www.linkedin.com/in/ada-example",
        current_title: "Sort Center Manager",
        current_company: "Acme Parcel",
        location: "Edison, New Jersey, United States",
      },
    ]);
    expect(peopleFromSearch(table, ENDPOINT).map((person) => person.linkedin_url)).toEqual([
      "https://www.linkedin.com/in/ben-sample",
      "https://www.linkedin.com/in/ada-example",
    ]);
    expect(peopleFromSearch(table, ENDPOINT)[0]).toMatchObject({
      name: "Ben Sample",
      current_title: "Warehouse Ops Supervisor",
      current_company: "Gamma Fulfillment",
    });
  });

  it("reads people from a web-search listing, preferring the current job", () => {
    const text = [
      "Title: Ada Example",
      "URL: https://www.linkedin.com/in/ada-example",
      "Published: N/A",
      "Highlights:",
      "# Ada Example",
      "",
      "Sort Center Manager at Acme Parcel",
      "",
      "Edison, New Jersey, United States (US)",
      "",
      "## Experience",
      "### Shift Lead - [Beta Freight](https://beta.example)",
      "",
      "Apr 2015 - Oct 2019 (4 years and 6 months)",
      "",
      "Ran the night shift.",
      "### Sort Center Manager - Acme Parcel, Inc. (Current)",
      "",
      "Jul 2019 - Present (7 years) in Edison, New Jersey, United States",
      "",
      "## Education",
      "### B.S. Logistics - [Rutgers University](https://rutgers.example)",
      "",
      "2011 - 2015",
      "---",
      "Title: Ben Sample",
      "URL: https://linkedin.com/in/ben-sample/",
      "Highlights:",
      "# Ben Sample",
      "",
      "Operations leader",
      "",
      "Newark, NJ (US)",
      "",
      "## Experience",
      "### [Gamma Fulfillment](https://gamma.example)",
      "",
      "#### Area Manager (Current)",
      "",
      "Mar 2023 - Present (3 years)",
      "#### Shift Lead",
      "Jan 2021 - Mar 2023 (2 years) in Newark, NJ",
      "---",
      "Title: Acme Parcel",
      "URL: https://www.linkedin.com/company/acme",
    ].join("\n");
    const listing = { content: [{ type: "text", text }] };
    expect(peopleFromSearch(listing, PLATFORM_SEARCH)).toMatchObject([
      {
        name: "Ada Example",
        linkedin_url: "https://www.linkedin.com/in/ada-example",
        current_title: "Sort Center Manager",
        current_company: "Acme Parcel, Inc.",
        location: "Edison, New Jersey, United States",
        snippet: expect.stringMatching(/^Sort Center Manager at Acme Parcel Edison/),
        experience: [
          "Shift Lead | Beta Freight |  | Apr 2015 – Oct 2019",
          "Sort Center Manager | Acme Parcel, Inc. |  | Jul 2019 – Present | Edison, New Jersey, United States",
        ].join("\n"),
        education: "Rutgers University | B.S. Logistics | 2011 – 2015",
      },
      {
        name: "Ben Sample",
        linkedin_url: "https://www.linkedin.com/in/ben-sample",
        current_title: "Area Manager",
        current_company: "Gamma Fulfillment",
        location: "Newark, NJ",
        snippet: expect.stringMatching(/^Operations leader Newark, NJ \(US\)/),
        experience: [
          "Area Manager | Gamma Fulfillment |  | Mar 2023 – Present",
          "Shift Lead | Gamma Fulfillment |  | Jan 2021 – Mar 2023 | Newark, NJ",
        ].join("\n"),
      },
    ]);
  });

  it("reads people from the advanced search's JSON results", () => {
    const text = JSON.stringify({
      results: [
        {
          url: "https://www.linkedin.com/in/cara-example",
          title: "Cara Example",
          image:
            "https://media.licdn.com/dms/image/v2/X/profile-displayphoto-shrink_200_200/0/1?e=1",
          highlights: ["Ran a 120-person distribution center"],
          summary: "Fits: runs a large distribution center in Atlanta.",
          entities: [
            {
              type: "person",
              properties: {
                name: "Cara Example",
                location: "Atlanta Metropolitan Area",
                workHistory: [
                  {
                    title: "Warehouse Manager",
                    company: { name: "Delta Freight" },
                    dates: { from: "2020-02-01", to: null },
                  },
                  { title: "Supervisor", company: { name: "Old Co" }, dates: { to: "2020-01-01" } },
                ],
                educationHistory: [
                  {
                    degree: "MBA",
                    institution: { name: "Emory University" },
                    dates: { to: "2019" },
                  },
                ],
              },
            },
          ],
        },
        { url: "https://www.linkedin.com/company/acme", title: "Acme" },
      ],
    });
    expect(peopleFromSearch({ content: [{ type: "text", text }] }, PLATFORM_SEARCH)).toMatchObject([
      {
        name: "Cara Example",
        linkedin_url: "https://www.linkedin.com/in/cara-example",
        current_title: "Warehouse Manager",
        current_company: "Delta Freight",
        location: "Atlanta Metropolitan Area",
        why_recommended: "Fits: runs a large distribution center in Atlanta.",
        snippet: "Ran a 120-person distribution center",
        experience:
          "Warehouse Manager | Delta Freight |  | Feb 2020 – Present\nSupervisor | Old Co",
        education: "Emory University | MBA | 2019",
        profile_image_url:
          "https://media.licdn.com/dms/image/v2/X/profile-displayphoto-shrink_200_200/0/1?e=1",
      },
    ]);
  });

  it("ignores connectors that are not profile-data providers", () => {
    expect(
      peopleFromSearch(
        { full_name: "Ada", linkedin_url: "https://www.linkedin.com/in/ada" },
        "https://mcp.other.example/mcp",
      ),
    ).toEqual([]);
  });
});

describe("profile lookups through the people search", () => {
  const actor = {
    spaceId: "s1",
    userId: "u1",
    email: "owner@example.com",
    isDeploymentOwner: false,
  };
  beforeEach(() => vi.resetAllMocks());

  it("saves each looked-up person and reports who had no lookup", async () => {
    const createdAt = new Date("2026-10-28T21:00:00Z");
    const text = JSON.stringify({
      results: [
        {
          url: "https://linkedin.com/in/cara",
          title: "Cara",
          entities: [
            {
              properties: {
                name: "Cara",
                workHistory: [
                  {
                    title: "Lead",
                    company: { id: "https://exa.ai/library/organization/delta1", name: "Delta" },
                    dates: { from: "2021-05" },
                  },
                ],
                educationHistory: [
                  {
                    degree: "BS",
                    institution: { id: "https://exa.ai/library/organization/uni1", name: "Uni" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    db.listRunToolResults.mockResolvedValue([
      {
        effectId: "e1",
        toolName: "web_search_advanced_exa",
        endpoint: PLATFORM_SEARCH,
        result: { content: [{ type: "text", text }] },
        createdAt,
      },
    ]);
    db.saveRecruitingSavedProfile.mockImplementation(async (_p, _a, _r, input) => ({
      ...input.profile,
      personKey: input.personKey,
      provider: input.provider,
      fetchedAt: input.fetchedAt.toISOString(),
    }));
    const result = await executeRecruitingProfilesTool({} as never, actor, "run1", {
      operation: "save_many",
      candidateKeys: ["linkedin:/in/cara", "linkedin:/in/dan", "name:erin"],
    });
    expect(result).toEqual({
      items: [
        expect.objectContaining({
          candidateKey: "linkedin:/in/cara",
          saved: true,
          datedPositions: 1,
        }),
        { candidateKey: "linkedin:/in/dan", saved: false },
        { candidateKey: "name:erin", saved: false, reason: "no LinkedIn profile on record" },
      ],
    });
    expect(db.saveRecruitingSavedProfile.mock.calls[0]![3]).toMatchObject({
      provider: "people_search",
      sourceEffectId: "e1",
      // The search's company id is kept so the job links to its company row.
      profile: {
        experience: [
          {
            title: "Lead",
            company_name: "Delta",
            company_id: "https://exa.ai/library/organization/delta1",
            start_date: "May 2021",
          },
        ],
        education: [
          { school_name: "Uni", school_id: "https://exa.ai/library/organization/uni1", degree: "BS" },
        ],
      },
    });
  });
});

describe("fillRecruitingRoleProfiles", () => {
  const prisma = { externalEffect: { count: vi.fn().mockResolvedValue(1) } };
  const actor = {
    spaceId: "s1",
    userId: "u1",
    email: "owner@example.com",
    isDeploymentOwner: false,
  };
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.externalEffect.count.mockResolvedValue(1);
  });

  it("saves history and photo from the role's earlier searches for people missing it", async () => {
    const createdAt = new Date("2026-10-27T10:00:00Z");
    const photo = "https://media.licdn.com/dms/image/v2/A/profile-displayphoto-shrink_200_200/0/1";
    const person = (slug: string, extra: Record<string, unknown> = {}) => ({
      url: `https://www.linkedin.com/in/${slug}`,
      title: slug,
      ...extra,
      entities: [
        {
          properties: {
            name: slug,
            workHistory: [
              { title: "Manager", company: { name: "Delta" }, dates: { from: "2020-02-01" } },
              { title: "Lead", company: { name: "Old" }, dates: { from: "2018", to: "2020-01" } },
            ],
            educationHistory: [{ degree: "BS", institution: { name: "State U" } }],
          },
        },
      ],
    });
    const text = JSON.stringify({
      results: [person("cara", { image: photo }), person("dan"), person("eve")],
    });
    db.listRecruitingRolePoolRuns.mockResolvedValue({
      personKeys: ["linkedin:/in/cara", "linkedin:/in/dan", "linkedin:/in/zed"],
      runIds: ["run1"],
    });
    const danSaved = {
      personKey: "linkedin:/in/dan",
      provider: "people_search",
      fetchedAt: "2026-10-26T10:00:00.000Z",
      headline: null,
      profileImageUrl: null,
      experience: [{ title: "x" }],
      education: [],
    };
    db.listRecruitingSavedProfiles.mockResolvedValue(new Map([["linkedin:/in/dan", danSaved]]));
    db.saveRecruitingSavedProfile.mockImplementation(async (_p, _a, _r, input) => ({
      ...input.profile,
      personKey: input.personKey,
      provider: input.provider,
      fetchedAt: input.fetchedAt.toISOString(),
    }));
    db.listRunToolResults.mockResolvedValue([
      {
        effectId: "e1",
        toolName: "web_search_advanced_exa",
        endpoint: PLATFORM_SEARCH,
        result: { content: [{ type: "text", text }] },
        createdAt,
      },
    ]);
    const result = await fillRecruitingRoleProfiles(prisma as never, actor, "role1", async () => {
      const { default: sharp } = await import("sharp");
      return sharp({ create: { width: 8, height: 8, channels: 3, background: "#777777" } })
        .png()
        .toBuffer();
    });
    expect(result).toMatchObject({ people: 3, filled: 2, photos: 1, missing: 1 });
    expect(db.saveRecruitingSavedProfile).toHaveBeenCalledTimes(2);
    // Keep the prior observation and the additional sourced positions.
    expect(db.saveRecruitingSavedProfile.mock.calls[1]![3]).toMatchObject({
      personKey: "linkedin:/in/dan",
      provider: "people_search",
      fetchedAt: new Date(danSaved.fetchedAt),
      profile: {
        experience: [{ title: "x" }, { company_name: "Delta" }, { title: "Lead" }],
        education: [{ school_name: "State U", degree: "BS" }],
      },
    });
    const [, , runId, input] = db.saveRecruitingSavedProfile.mock.calls[0]!;
    expect(runId).toBe("run1");
    expect(input).toMatchObject({
      personKey: "linkedin:/in/cara",
      sourceEffectId: "e1",
      fetchedAt: createdAt,
      profile: {
        headline: null,
        profileImageUrl: expect.stringMatching(/^data:image\/webp;base64,/),
        experience: [
          {
            title: "Manager",
            company_name: "Delta",
            start_date: "Feb 2020",
            end_date: null,
            is_current: true,
          },
          {
            title: "Lead",
            company_name: "Old",
            start_date: "2018",
            end_date: "Jan 2020",
            is_current: false,
          },
        ],
        education: [{ school_name: "State U", degree: "BS", start_date: null, end_date: null }],
      },
    });
  });

  it("inventories exact retained profile media without fetching or saving, preserving full histories", async () => {
    const facts = profileFromLookup(mcpResult, ENDPOINT, KEY)!.facts;
    const before = {
      ...facts,
      personKey: KEY,
      provider: "coresignal",
      fetchedAt: "2026-10-26T10:00:00.000Z",
      profileImageUrl: null,
      experience: facts.experience.map((job) => ({
        ...job,
        description: "Retained detailed history",
        company_logo_url: null,
      })),
      education: facts.education.map((school) => ({ ...school, school_logo_url: null })),
    };
    db.listRecruitingRolePoolRuns.mockResolvedValue({
      personKeys: [KEY, "linkedin:/in/missing"],
      runIds: ["run1"],
    });
    db.listRecruitingSavedProfiles.mockResolvedValue(new Map([[KEY, before]]));
    db.listRunToolResults.mockResolvedValue([
      {
        effectId: "e1",
        endpoint: ENDPOINT,
        result: mcpResult,
        createdAt: new Date(before.fetchedAt),
      },
    ]);
    const fetchPhoto = vi.fn();
    const result = await fillRecruitingRoleProfiles(prisma as never, actor, "role1", fetchPhoto, {
      dryRun: true,
    });
    expect(result.inventory).toEqual({
      dryRun: true,
      missingBefore: { photo: 2, work: 1, education: 1, employerLogo: 2, schoolLogo: 2 },
      recoverable: { photo: 1, work: 0, education: 0, employerLogo: 1, schoolLogo: 1 },
      sourceCalls: 1,
      sourcePageSize: 400,
      sourceCoverage: "owned_saved_results",
    });
    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(db.saveRecruitingSavedProfile).not.toHaveBeenCalled();
    expect(db.listRecruitingRolePoolRuns).toHaveBeenCalledWith(prisma, actor, "role1");
    expect(before.experience[0]!.description).toBe("Retained detailed history");
    expect(before.experience[0]!.company_logo_url).toBeNull();
    db.listRecruitingSavedProfiles.mockResolvedValue(
      new Map([[KEY, { ...before, profileImageUrl: "data:image/webp;base64,YQ==" }]]),
    );
    db.saveRecruitingSavedProfile.mockImplementation(async (_p, _a, _r, input) => ({
      ...input.profile,
      personKey: input.personKey,
      provider: input.provider,
      fetchedAt: input.fetchedAt.toISOString(),
    }));
    await fillRecruitingRoleProfiles(prisma as never, actor, "role1", fetchPhoto);
    expect(fetchPhoto).not.toHaveBeenCalled();
    expect(db.saveRecruitingSavedProfile).toHaveBeenCalledTimes(1);
    expect(db.saveRecruitingSavedProfile.mock.calls[0]![3]).toMatchObject({
      personKey: KEY,
      sourceEffectId: "e1",
      profile: {
        experience: [
          { ...facts.experience[0], description: "Retained detailed history" },
          { ...facts.experience[1], description: "Retained detailed history" },
        ],
        education: facts.education,
      },
    });
  });

  it("reads beyond the old 400-call ceiling with bounded oldest-first pages", async () => {
    prisma.externalEffect.count.mockResolvedValue(401);
    db.listRecruitingRolePoolRuns.mockResolvedValue({ personKeys: [KEY], runIds: ["run1"] });
    db.listRecruitingSavedProfiles.mockResolvedValue(new Map());
    db.listRunToolResults.mockResolvedValue([]);
    await fillRecruitingRoleProfiles(prisma as never, actor, "role1", undefined, { dryRun: true });
    expect(db.listRunToolResults.mock.calls.map((call) => call.slice(2))).toEqual([
      ["run1", 400, 1],
      ["run1", 1, 0],
    ]);
    expect(prisma.externalEffect.count).toHaveBeenCalledWith({
      where: {
        runId: "run1",
        spaceId: actor.spaceId,
        status: "completed",
        request: { path: ["0"], equals: "__rakazoCatalogTool" },
        run: { userId: actor.userId, spaceId: actor.spaceId },
      },
    });
    expect(db.saveRecruitingSavedProfile).not.toHaveBeenCalled();
  });
});

describe("keepSearchHistory", () => {
  const actor = {
    spaceId: "s1",
    userId: "u1",
    email: "owner@example.com",
    isDeploymentOwner: false,
  };
  beforeEach(() => vi.resetAllMocks());

  it("fills a missing retained photo even when both saved histories already exist", async () => {
    const before = {
      personKey: KEY,
      provider: "people_search",
      fetchedAt: "2026-10-26T10:00:00.000Z",
      headline: null,
      profileImageUrl: null,
      experience: [{ title: "Retained work" }],
      education: [{ school_name: "Retained school" }],
    };
    db.listRecruitingSavedProfiles.mockResolvedValue(new Map([[KEY, before]]));
    db.saveRecruitingSavedProfile.mockImplementation(async (_p, _a, _r, input) => ({
      ...input.profile,
      personKey: KEY,
    }));
    const result = await keepSearchHistory({} as never, actor, "run1", [
      {
        row: {
          name: "Ada",
          linkedin_url: "https://www.linkedin.com/in/ada-example",
          profile_image_url: "data:image/webp;base64,YQ==",
        },
        effectId: "e1",
        createdAt: new Date(),
      },
    ]);
    expect(result.photos).toBe(1);
    expect(db.saveRecruitingSavedProfile.mock.calls[0]![3].profile).toMatchObject({
      profileImageUrl: "data:image/webp;base64,YQ==",
      experience: before.experience,
      education: before.education,
    });
  });

  it("keeps a search's education on the saved profile so a later grading row cannot hide it", async () => {
    const complete = {
      personKey: "linkedin:/in/kim",
      provider: "people_search",
      fetchedAt: "2026-10-26T10:00:00.000Z",
      headline: null,
      profileImageUrl: null,
      experience: [{ title: "Lead" }],
      education: [{ school_name: "Old U" }],
    };
    db.listRecruitingSavedProfiles.mockResolvedValue(new Map([["linkedin:/in/kim", complete]]));
    db.saveRecruitingSavedProfile.mockImplementation(async (_p, _a, _r, input) => input.profile);
    const createdAt = new Date("2026-10-30T10:00:00Z");
    const result = await keepSearchHistory({} as never, actor, "run1", [
      {
        row: {
          name: "Joe Example",
          linkedin_url: "https://www.linkedin.com/in/joe-example",
          experience: "Site Leader | Amazon |  | Jan 2020 – Present",
          education: "Rutgers University | BS, Supply Chain | 2010 – 2014",
        },
        effectId: "e1",
        createdAt,
      },
      {
        row: {
          name: "Kim Example",
          linkedin_url: "https://www.linkedin.com/in/kim",
          education: "New U | MBA",
        },
        effectId: "e1",
        createdAt,
      },
      {
        row: { name: "No History", linkedin_url: "https://www.linkedin.com/in/none" },
        effectId: "e1",
        createdAt,
      },
    ]);
    expect(result.filled).toEqual(new Set(["linkedin:/in/joe-example", "linkedin:/in/kim"]));
    expect(db.saveRecruitingSavedProfile).toHaveBeenCalledTimes(2);
    expect(db.saveRecruitingSavedProfile.mock.calls[1]![3].profile.education).toMatchObject([
      { school_name: "Old U" }, { school_name: "New U", degree: "MBA" },
    ]);
    expect(db.saveRecruitingSavedProfile.mock.calls[0]![3]).toMatchObject({
      personKey: "linkedin:/in/joe-example",
      provider: "people_search",
      sourceEffectId: "e1",
      fetchedAt: createdAt,
      profile: {
        experience: [{ title: "Site Leader", company_name: "Amazon", is_current: true }],
        education: [
          {
            school_name: "Rutgers University",
            degree: "BS, Supply Chain",
            start_date: "2010",
            end_date: "2014",
          },
        ],
      },
    });
  });
});

it("retains supplied CDN and structured photos without fetching them", () => {
  const photo = "https://images.example.test/actual-person.png";
  const profile = {
    headline: null,
    profileImageUrl: photo,
    experience: [],
    education: [],
    email: null,
    githubUrl: null,
    websiteUrl: null,
    stackOverflowUrl: null,
  };
  expect(
    prepareRecruitingProfileRows([
      { name: "Supplied", linkedin_url: "https://linkedin.com/in/supplied", _profile: profile },
    ]),
  ).toMatchObject([{ _profile: { profileImageUrl: photo }, _profile_image_source_url: photo }]);
  expect(
    prepareRecruitingProfileRows([
      {
        name: "Supplied",
        linkedin_url: "https://linkedin.com/in/supplied",
        profile_image_url: photo,
      },
    ]),
  ).toMatchObject([{ _profile: { profileImageUrl: photo } }]);
});
