import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  recruitingRoundDelivery,
  recruitingRoundListText,
  roundOrder,
  roundPassage,
  roundVerdictLine,
} from "./turn-end-guard.js";

describe("recruitingRoundListText", () => {
  it("lists the ten with each search's own reason for the person", async () => {
    const keys = Array.from({ length: 10 }, (_, i) => `person-${i}`);
    const text = await recruitingRoundListText(
      {
        $queryRaw: vi.fn(async () => [{ candidateKey: "person-0", reason: "Built warehouse ops" }]),
        recruitingAssessment: { findMany: vi.fn(async () => []) },
        recruitingCandidateOccurrence: {
          // Newest saved row first: the older row's reason does not replace the newer one.
          findMany: vi.fn(async () => [
            ...keys.map((candidateKey, i) => ({
              candidateKey,
              name: `Person ${i}`,
              title: "Warehouse Manager",
              company: "Example Co",
              location: "Atlanta",
              reason: i === 0 ? "Built warehouse ops" : null,
            })),
            { candidateKey: "person-0", name: "Person 0", reason: "An older reason" },
          ]),
        },
      } as never,
      { threadId: "thread-1", spaceId: "space-1", roleId: "role-1", candidateKeys: keys },
    );
    expect(text).toContain(
      "1. **Person 0** · Warehouse Manager · Example Co · Atlanta\n   > Built warehouse ops",
    );
    expect(text).toContain("10. **Person 9** · Warehouse Manager · Example Co · Atlanta");
    expect(text).not.toContain("An older reason");
  });

  it("keeps the search's English reason sentence out of a Chinese list", async () => {
    // Round BP 12-12: "All four requirements are documented." under people in a Chinese chat.
    const text = await recruitingRoundListText(
      {
        $queryRaw: vi.fn(async () => [{ candidateKey: "p", reason: "All four requirements are documented." }]),
        recruitingAssessment: { findMany: vi.fn(async () => []) },
        recruitingCandidateOccurrence: {
          findMany: vi.fn(async () => [{ candidateKey: "p", name: "P", reason: "All four requirements are documented." }]),
        },
      } as never,
      { threadId: "thread-1", spaceId: "space-1", roleId: "role-1", candidateKeys: ["p"], chinese: true },
    );
    expect(text).not.toContain("documented");
  });

  it("describes a judged person by the verdicts, never by the profile's opening words", async () => {
    const prisma = {
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [
          { candidateKey: "linkedin:/in/zy", name: "ZY", reason: "Data engineer in Shanghai" },
        ]),
      },
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: {
        findMany: vi.fn(async () => [
          {
            candidateKey: "linkedin:/in/zy",
            requirementsRevision: 1,
            sourceUrls: ["https://source.example/checked"],
            summary: "",
            locationTag: null,
            criteria: [
              { statement: "5+ years of pipelines", level: "strong" },
              { statement: "Spark or Flink", level: "medium" },
              { statement: "Mandarin", level: "silent" },
              { statement: "too managerial", level: "silent", avoid: true },
            ],
          },
        ]),
      },
    } as never;
    const text = await recruitingRoundListText(prisma, {
      threadId: "thread-1",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["linkedin:/in/zy"],
    });
    expect(text).toContain("> partly: Spark or Flink; not stated: Mandarin");
    expect(text).not.toContain("Meets");
    expect(text).not.toContain("4 years and 11 months");
    // Sample conversation 12-11: a pending person's line in a Chinese chat was the server's English
    // diagnostic ("The search reported insufficient evidence for …"), not the verdicts.
    const chinese = await recruitingRoundListText(prisma, {
      threadId: "thread-1",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["linkedin:/in/zy"],
      chinese: true,
      qualifications: new Map([
        [
          "linkedin:/in/zy",
          {
            state: "pending",
            reason: "The search reported insufficient evidence for “Mandarin”.",
          },
        ],
      ]),
    });
    expect(chinese).toContain("> 部分符合：Spark or Flink；资料未写：Mandarin");
    expect(chinese).not.toContain("The search reported");
  });

  it("links each name to the LinkedIn profile its key names", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: { findMany: vi.fn(async () => []) },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [
          { candidateKey: "linkedin:/in/runqi-guo", name: "Runqi Guo", company: "Pattern" },
        ]),
      },
    } as never;
    expect(
      await recruitingRoundListText(prisma, {
        threadId: "thread-1",
        spaceId: "space-1",
        roleId: "role-1",
        candidateKeys: ["linkedin:/in/runqi-guo"],
      }),
    ).toContain("1. **[Runqi Guo](https://www.linkedin.com/in/runqi-guo)** · Pattern");
  });

  it("lists only the saved people of a list still being written", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: { findMany: vi.fn(async () => []) },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [{ candidateKey: "person-1", name: "Person 1" }]),
      },
    } as never;
    const input = { threadId: "thread-1", spaceId: "space-1", roleId: "role-1" };
    expect(
      await recruitingRoundListText(prisma, {
        ...input,
        candidateKeys: ["person-x", "person-1"],
        knownOnly: true,
      }),
    ).toContain("1. **Person 1**");
    expect(
      await recruitingRoundListText(prisma, {
        ...input,
        candidateKeys: ["person-x"],
        knownOnly: true,
      }),
    ).toBe("");
  });

  it("shows the last person of a list being written once the key is whole, counting who is shown", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: { findMany: vi.fn(async () => []) },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [
          { candidateKey: "linkedin:/in/ana", name: "Ana" },
          { candidateKey: "linkedin:/in/bo", name: "Bo" },
          { candidateKey: "linkedin:/in/bo-lee", name: "Bo Lee" },
        ]),
      },
    } as never;
    const input = { threadId: "thread-1", spaceId: "space-1", roleId: "role-1", knownOnly: true };
    const whole = await recruitingRoundListText(prisma, {
      ...input,
      candidateKeys: ["linkedin:/in/bo-lee", "linkedin:/in/ana"],
      lastMayBeCut: true,
    });
    expect(whole).toContain("2 people this round");
    expect(whole).toContain("2. **[Ana](https://www.linkedin.com/in/ana)**");
    // "bo" may still become "bo-lee": not shown yet.
    const cut = await recruitingRoundListText(prisma, {
      ...input,
      candidateKeys: ["linkedin:/in/ana", "linkedin:/in/bo"],
      lastMayBeCut: true,
    });
    expect(cut).toContain("1 person this round");
    expect(cut).not.toContain("Bo");
  });

  it("prints the agent's own group headings where they change, numbering straight through", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: { findMany: vi.fn(async () => []) },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () =>
          ["a", "b", "c"].map((key) => ({ candidateKey: key, name: key.toUpperCase() })),
        ),
      },
    } as never;
    const text = await recruitingRoundListText(prisma, {
      threadId: "thread-1",
      spaceId: "space-1",
      roleId: "role-1",
      // The group's people are not next to each other: its heading is still printed once.
      candidateKeys: ["a", "c", "b"],
      groupOf: { a: "Meet everything asked", b: "Meet everything asked", c: "Years not stated" },
    });
    expect(text).toBe(
      "3 people this round:\n\nMeet everything asked\n1. **A**\n2. **B**\n\nYears not stated\n3. **C**",
    );
  });

  it("lists people whose profile does not show a must-have last, under the server's own mark", async () => {
    const judged = (candidateKey: string, level: string) => ({
      candidateKey,
      requirementsRevision: 1,
      sourceUrls: ["https://source.example/checked"],
      summary: "",
      locationTag: null,
      criteria: [
        { id: "go", statement: "Go", level: "strong" },
        { id: "mandarin", statement: "Mandarin", level },
      ],
    });
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: {
        findMany: vi.fn(async () => [
          judged("a", "silent"),
          judged("b", "strong"),
          judged("c", "opposite"),
          judged("d", "partial"),
        ]),
      },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () =>
          ["a", "b", "c", "d"].map((key) => ({ candidateKey: key, name: key.toUpperCase() })),
        ),
      },
      recruitingCandidate: { findMany: vi.fn(async () => []) },
    } as never;
    const input = {
      threadId: "thread-1",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["d", "a", "b", "c"],
      groupOf: { a: "Strong on Go", b: "Strong on Go", c: "Strong on Go", d: "Strong on Go" },
    };
    // The record keeps the order the list prints, so "number 3" is the same person in both.
    expect(await roundOrder(prisma, input)).toEqual(["b", "d", "a", "c"]);
    expect(await recruitingRoundListText(prisma, input)).toBe(
      "4 people this round:\n\nStrong on Go\n1. **B**\n\nPartial evidence for a must-have\n2. **D**\n   > partly: Mandarin\n\n" +
        "Profile does not show a must-have\n3. **A**\n   > not stated: Mandarin\n4. **C**\n   > does not meet: Mandarin",
    );
    expect(await recruitingRoundListText(prisma, { ...input, chinese: true })).toContain(
      "资料未显示必备条件\n3. **A**",
    );
  });

  it("distinguishes a missing check from a profile with no evidence in both round languages", () => {
    const verdicts = [
      { statement: "Robot safety", level: "silent" },
      { statement: "Spanish", level: "not_checked" },
    ];
    expect(roundVerdictLine(verdicts, false)).toBe(
      "not stated: Robot safety; not checked: Spanish",
    );
    expect(roundVerdictLine(verdicts, true)).toBe("资料未写：Robot safety；尚未核查：Spanish");
  });

  it("marks people with an outstanding check under their own heading", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: {
        findMany: async () => [
          {
            candidateKey: "a",
            requirementsRevision: 1,
            sourceUrls: ["https://source.example/checked"],
            criteria: [
              { statement: "Spanish", level: "not_checked" },
              { statement: "Robot safety", level: "strong" },
            ],
          },
        ],
      },
      recruitingCandidateOccurrence: { findMany: async () => [{ candidateKey: "a", name: "A" }] },
    } as never;
    const text = await recruitingRoundListText(prisma, {
      threadId: "thread-1",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["a"],
      groupOf: { a: "Meets everything" },
    });
    expect(text).toContain(
      "Some requirements have not been checked\n1. **A**\n   > not checked: Spanish",
    );
    expect(text).not.toContain("Meets everything");
  });

  it("records a round in the search's grade order, people missing a must-have last", async () => {
    const prisma = {
      recruitingAssessment: {
        findMany: vi.fn(async () => [
          {
            candidateKey: "strong-but-missing",
            requirementsRevision: 1,
            sourceUrls: ["https://source.example/checked"],
            summary: "",
            locationTag: null,
            criteria: [{ id: "go", statement: "Go", level: "silent" }],
          },
        ]),
      },
      $queryRaw: vi.fn(async () => [
        { candidateKey: "partial", grade: "Partial" },
        { candidateKey: "strong", grade: "Strong" },
        { candidateKey: "uncertain", grade: "Uncertain" },
        { candidateKey: "strong-but-missing", grade: "Strong" },
        { candidateKey: "promising", grade: "Promising" },
      ]),
    } as never;
    // Lower grades stay in the round; only the order changes (P2: the grade is the search's).
    expect(
      await roundOrder(prisma, {
        roleId: "role-1",
        candidateKeys: [
          "partial",
          "ungraded",
          "uncertain",
          "strong-but-missing",
          "promising",
          "strong",
        ],
      }),
    ).toEqual(["strong", "promising", "partial", "uncertain", "ungraded", "strong-but-missing"]);
  });

  it("writes its own words in Chinese for a recruiter writing Chinese", async () => {
    // Staging eval 11-11: "10 people this round:" headed the list in a Chinese chat.
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: { findMany: vi.fn(async () => []) },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [{ candidateKey: "person-1", name: "Person 1" }]),
      },
    } as never;
    const text = await recruitingRoundListText(prisma, {
      threadId: "thread-1",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["person-1"],
      chinese: true,
    });
    expect(text).toBe("本轮 1 人：\n\n1. **Person 1**");
  });

  it("lists a role's people under a given heading with the same lines as a round", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: { findMany: vi.fn(async () => []) },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [
          { candidateKey: "linkedin:/in/person-1", name: "Person 1", title: "Lead", company: "Co" },
        ]),
      },
    } as never;
    const text = await recruitingRoundListText(prisma, {
      threadId: "role-thread",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["linkedin:/in/person-1"],
      heading: "Warehouse manager:",
    });
    expect(text).toBe(
      "Warehouse manager:\n\n1. **[Person 1](https://www.linkedin.com/in/person-1)** · Lead · Co",
    );
  });

  it("numbers a later page from its place in the whole list", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingAssessment: { findMany: vi.fn(async () => []) },
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [{ candidateKey: "person-11", name: "Person 11" }]),
      },
    } as never;
    const text = await recruitingRoundListText(prisma, {
      threadId: "role-thread",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["person-11"],
      heading: "Warehouse manager · 11–11 / 81:",
      firstNumber: 11,
    });
    expect(text).toContain("\n\n11. **Person 11**");
  });

  // 2026-10-26 02:18 live ending: a blocked turn promised work for "after recovery" and stopped.
  const promised: MessageBlock[] = [
    { kind: "text", text: "恢复后我会先提交完整简报供确认，再立即搜索并列出10位候选人。" },
  ];
});

describe("roundPassage", () => {
  it("drops search scaffolding and cuts at a word", () => {
    expect(
      roundPassage(
        "Design Engineer at Peterbilt Motors Company Dallas-Fort Worth Metroplex (US) ... Mar 2024 - Present Level: Mid",
      ),
    ).toBe(
      "Design Engineer at Peterbilt Motors Company Dallas-Fort Worth Metroplex Mar 2024 - Present",
    );
    expect(
      roundPassage("Department: Engineering and Technical • Level: Specialist"),
    ).toBeUndefined();
    const long = `${"word ".repeat(60)}responsibilities continue`;
    const cut = roundPassage(long)!;
    expect(cut.endsWith("word…")).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(221);
  });
});

describe("recruitingRoundDelivery", () => {
  it("quotes only a passage the judge chose from the profile, and attributes the search's own wording", async () => {
    // liveAP 12-21: the deep search's sentence "The profile states …" was published in quotes,
    // read as the person's own words.
    const criterion = (evidence: string, judged: boolean) => ({
      statement: "Not currently working at Mellow",
      level: "strong",
      status: "confirmed",
      evidence,
      sourceUrls: [],
      ...(judged ? { judgeLevel: "strong" } : {}),
    });
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      recruitingCandidateOccurrence: {
        findMany: vi.fn(async () => [
          { candidateKey: "linkedin:/in/a", name: "A" },
          { candidateKey: "linkedin:/in/b", name: "B" },
        ]),
      },
      recruitingAssessment: {
        findMany: vi.fn(async () => [
          {
            candidateKey: "linkedin:/in/a",
            requirementsRevision: 1,
            sourceUrls: ["https://source.example/a"],
            criteria: [criterion("The profile states her current employer is Lotus Bakeries, not Mellow.", false)],
          },
          {
            candidateKey: "linkedin:/in/b",
            requirementsRevision: 1,
            sourceUrls: ["https://source.example/b"],
            criteria: [criterion("Senior Packaging Designer, Skincare at fresh", true)],
          },
        ]),
      },
    } as never;
    const input = {
      threadId: "thread-1",
      spaceId: "space-1",
      roleId: "role-1",
      candidateKeys: ["linkedin:/in/a", "linkedin:/in/b"],
      roleTitle: "Brand designer",
      round: 1,
    };
    const { text } = await recruitingRoundDelivery(prisma, input);
    expect(text).toContain(
      "> Not currently working at Mellow (the search's reading): The profile states her current employer is Lotus Bakeries, not Mellow.",
    );
    expect(text).toContain("> Not currently working at Mellow: “Senior Packaging Designer, Skincare at fresh”");
    const chinese = (await recruitingRoundDelivery(prisma, { ...input, chinese: true })).text;
    expect(chinese).toContain(
      "> Not currently working at Mellow（搜索的判断）：The profile states her current employer is Lotus Bakeries, not Mellow.",
    );
    expect(chinese).toContain("> Not currently working at Mellow: “Senior Packaging Designer, Skincare at fresh”");
  });
});
