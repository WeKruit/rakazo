import { describe, expect, it, vi } from "vitest";
import type { TextJudge } from "./judge.js";
import { JudgeSettings, typeSafeJudge } from "./judge.js";
import {
  checkPeopleCriteria,
  checkUnjudgedPeople,
  criteriaAssessment,
  recheckPeople,
} from "./recruiting-criteria-check.js";

const answer = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("typeSafeJudge", () => {
  it("asks one yes/no question and returns its probability", async () => {
    const fetchImpl = answer({ answers: { answer: { type: "noul", noul: 0.12 } } });
    await expect(typeSafeJudge("key", fetchImpl).yes("Refuses?", { reply: "Done." })).resolves.toBe(
      0.12,
    );
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      state: { reply: "Done." },
      questions: { answer: { type: "noul", instructions: "Refuses?" } },
    });
  });

  it("answers nothing when the service fails or returns no probability", async () => {
    await expect(typeSafeJudge("key", answer({}, 500)).yes("q", {})).resolves.toBeUndefined();
    await expect(
      typeSafeJudge("key", answer({ answers: {} })).yes("q", {}),
    ).resolves.toBeUndefined();
    const broken = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await expect(typeSafeJudge("key", broken).yes("q", {})).resolves.toBeUndefined();
  });

  it("judges one person on every requirement in one request", async () => {
    const fetchImpl = answer({
      answers: {
        q0: { choice: "strong", confidence: 0.9, probabilities: { opposite: 0.01 } },
        q1: { choice: "opposite", confidence: 0.93, probabilities: { opposite: 0.93 } },
      },
    });
    const verdicts = await typeSafeJudge("key", fetchImpl).criteria?.({ profile: "Spark" }, [
      { id: "spark", statement: "hands-on Spark" },
      { id: "city", statement: "lives in Shanghai" },
    ]);
    expect(vi.mocked(fetchImpl)).toHaveBeenCalledTimes(1);
    expect(verdicts?.get("spark")).toEqual({ level: "strong", confidence: 0.9, against: 0.01 });
  });
});

describe("profile evidence", () => {
  it("copies only a selected original passage for its requirement in the same full-profile call", async () => {
    const profile = `Alex Rivera\n${"Earlier role summary. ".repeat(400)}\nI led the final certification.`;
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      expect(request.state.profile).toBe(profile);
      const selected = Object.entries(request.state.passages).find(([, value]) =>
        String(value).includes("I led the final certification."),
      )?.[0];
      expect(selected).toBeDefined();
      expect(request.questions.e0.criteria).toHaveProperty(selected!);
      return Response.json({
        answers: {
          q0: { choice: "strong", confidence: 0.98 },
          e0: { choice: selected },
          q1: { choice: "silent", confidence: 0.95 },
          e1: { choice: "invented source" },
        },
      });
    }) as unknown as typeof fetch;
    const result = await typeSafeJudge("key", fetchImpl).criteria?.({ profile }, [
      { id: "cert", statement: "Led the certification" },
      { id: "spanish", statement: "Spoken Spanish" },
    ]);
    const quote = result?.get("cert")?.evidence;
    expect(quote).toContain("I led the final certification.");
    expect(profile).toContain(quote!);
    expect(result?.get("spanish")?.evidence).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("accepts language excerpts only from the current person's profile", async () => {
    const fetchImpl = answer({
      verdicts: {
        a: { verdict: "confirmed", evidence: "Español nativo." },
        b: { verdict: "possible", evidence: "Español nativo." },
      },
    });
    const results = await typeSafeJudge("key", fetchImpl, "https://check.example/").language?.(
      "Spanish",
      [
        { id: "a", name: "Alex Rivera", profile: "Abogada. Español nativo." },
        { id: "b", name: "Alex Rivera", profile: "Only English is listed." },
      ],
    );
    expect(results?.get("a")).toEqual({ signal: "confirmed", evidence: "Español nativo." });
    expect(results?.get("b")).toEqual({ signal: "possible" });
  });
});

describe("language check", () => {
  it("posts the rows in batches with the judge key and returns each verdict", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { rows } = JSON.parse(String(init?.body)) as { rows: Array<{ id: string }> };
      return new Response(
        JSON.stringify({
          verdicts: Object.fromEntries(
            rows.map((row) => [
              row.id,
              {
                verdict:
                  { r1: "maybe", r2: "possible", r3: "shown", r4: "confirmed" }[row.id] ??
                  "no sign",
              },
            ]),
          ),
        }),
      );
    }) as unknown as typeof fetch;
    const judge = typeSafeJudge("key", fetchImpl, "https://check.example/");
    const rows = Array.from({ length: 13 }, (_, index) => ({
      id: `r${index}`,
      name: "Pat",
      profile: "Engineer",
    }));
    const verdicts = await judge.language?.("Mandarin", rows);
    expect(
      vi.mocked(fetchImpl).mock.calls.map(([, init]) => JSON.parse(String(init?.body)).rows.length),
    ).toEqual([6, 6, 1]);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(url).toBe("https://check.example/");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer key");
    const body = JSON.parse(String(init?.body));
    expect(body.requirement).toBe("Mandarin");
    expect(body.rows[0]).toEqual({
      id: "r0",
      name: "Pat",
      profile: "Engineer",
      passages: { p1: "Engineer" },
    });
    // An unknown verdict is no verdict.
    expect(verdicts?.size).toBe(12);
    expect(verdicts?.get("r1")).toBeUndefined();
    // The check's own levels pass through; the earlier names still work.
    expect([2, 3, 4, 5].map((index) => verdicts?.get(`r${index}`)?.signal)).toEqual([
      "possible",
      "strong",
      "confirmed",
      "no sign",
    ]);
    expect(typeSafeJudge("key", fetchImpl).language).toBeUndefined();
    const failed = await typeSafeJudge("key", answer({}, 502), "https://check.example/").language?.(
      "Mandarin",
      rows,
    );
    expect(failed?.size).toBe(0);
  });
});

describe("JudgeSettings", () => {
  const secrets = {
    load: vi.fn(async (ciphertext: string) => ciphertext.replace("sealed:", "")),
    put: vi.fn(async (plaintext: string) => ({ ciphertext: `sealed:${plaintext}` })),
  };
  it("is absent until the owner saves a key that answers, then resolves it", async () => {
    let row: { id: string; ciphertext: string } | null = null;
    const prisma = {
      integrationProviderConfig: {
        findUnique: vi.fn(async () => row),
        upsert: vi.fn(async ({ create }: { create: { id: string; ciphertext: string } }) => {
          row = create;
          return create;
        }),
      },
    };
    const yes = vi.fn(async () => 0.9 as number | undefined);
    const settings = new JudgeSettings(prisma as never, secrets as never, () => ({ yes }));
    await expect(settings.resolve()).resolves.toBeUndefined();
    yes.mockResolvedValueOnce(undefined);
    await expect(
      settings.save({ provider: "typesafe", apiKey: "bad" }, {} as never),
    ).rejects.toThrow();
    expect(row).toBeNull();
    await settings.save({ provider: "typesafe", apiKey: "good" }, {} as never);
    expect(row).toMatchObject({ id: "judge:typesafe" });
    await expect(settings.resolve()).resolves.toMatchObject({ yes });
  });

  it("keeps the saved key when only the language check changes, and refuses a check that does not answer", async () => {
    let row: { id: string; ciphertext: string } | null = null;
    const prisma = {
      integrationProviderConfig: {
        findUnique: vi.fn(async () => row),
        upsert: vi.fn(async ({ create }: { create: { id: string; ciphertext: string } }) => {
          row = create;
          return create;
        }),
      },
    };
    const language = vi.fn(async () => new Map([["probe", { signal: "confirmed" as const }]]));
    const settings = new JudgeSettings(prisma as never, secrets as never, (config) => ({
      yes: async () => 0.9,
      ...(config.languageUrl ? { language } : {}),
    }));
    await expect(settings.save({ provider: "typesafe" }, {} as never)).rejects.toThrow();
    await settings.save({ provider: "typesafe", apiKey: "good" }, {} as never);
    language.mockResolvedValueOnce(new Map());
    await expect(
      settings.save({ provider: "typesafe", languageUrl: "https://check.example/" }, {} as never),
    ).rejects.toThrow();
    expect(JSON.parse(row!.ciphertext.replace("sealed:", ""))).toEqual({
      provider: "typesafe",
      apiKey: "good",
    });
    await settings.save(
      { provider: "typesafe", languageUrl: "https://check.example/" },
      {} as never,
    );
    expect(JSON.parse(row!.ciphertext.replace("sealed:", ""))).toEqual({
      provider: "typesafe",
      apiKey: "good",
      languageUrl: "https://check.example/",
    });
  });

  it("writes the verdicts as the assessment lines Results reads", () => {
    expect(
      criteriaAssessment([
        { statement: "Location: Shanghai", level: "strong" },
        { statement: "years: 5+; Spark", level: "silent" },
        { statement: "too managerial", level: "strong", avoid: true },
        { statement: "no Kafka", level: "opposite", avoid: true },
      ]),
    ).toBe("Met - Location: Shanghai\nUnknown - years: 5+; Spark\nGap - no Kafka");
  });
});

describe("checkPeopleCriteria", () => {
  const hard = (id: string, statement: string) => ({
    id,
    priority: "hard",
    expression: { kind: "atom", statement },
  });
  const prismaWith = (criteria: unknown[]) =>
    ({
      recruitingRole: {
        findUnique: vi.fn(async () => ({
          revision: 3,
          currentRevision: { criteria },
        })),
      },
    }) as never;
  const role = { roleId: "role-1", spaceId: "space-1", revision: 3 };
  const judgeOf = (judge: Partial<TextJudge>) => ({
    resolve: async () => ({ yes: async () => undefined, ...judge }) as TextJudge,
  });

  it("judges the whole profile, sends the language check on its own, and marks who was not judged", async () => {
    const long = `Spark at Ant Group in Shanghai. ${"x".repeat(9_000)} studied in Beijing`;
    const criteria = vi.fn(
      async () => new Map([["spark", { level: "partial", confidence: 0.8, against: 0 }]]),
    );
    const language = vi.fn(async () => new Map([["0", { signal: "confirmed" as const }]]));
    const entries: Parameters<typeof checkPeopleCriteria>[3] = [
      {
        row: {
          name: "Ann",
          _profile_text: long,
          match_tier: "Strong",
          match_score: 81,
        },
      },
      { row: { name: "Bo", linkedin_url: "https://www.linkedin.com/in/bo" } },
    ];
    await checkPeopleCriteria(
      judgeOf({
        criteria: criteria as TextJudge["criteria"],
        language,
        yesAll: async (questions) =>
          new Map(
            Object.keys(questions).map((id) => [
              id,
              id === "language:mandarin" ? 0.9 : id.includes(":") ? 0.1 : 0.9,
            ]),
          ),
      }),
      prismaWith([hard("spark", "hands-on Spark"), hard("mandarin", "speaks Mandarin")]),
      role,
      entries,
      async () => {
        throw new Error("unreadable");
      },
    );
    expect(criteria).toHaveBeenCalledTimes(1);
    expect((criteria.mock.calls[0] as unknown[])[0]).toMatchObject({
      profile: long,
    });
    expect(language).toHaveBeenCalledWith(
      "speaks Mandarin",
      [expect.objectContaining({ profile: long })],
      expect.anything(),
    );
    expect(entries[0]!.check).toMatchObject({
      match_tier: "Strong",
      match_score: 81,
    });
    expect(entries[0]!.row.requirements_assessment).toBe(
      "Partial - hands-on Spark\nMet - speaks Mandarin",
    );
    expect(entries[1]!.check).toBeUndefined();
    expect(entries[1]!.row.requirements_assessment).toBe("Not checked - profile not read");
  });

  it.each(["unavailable", "unanswered"])(
    "keeps an unchecked language requirement visible when its dedicated check is %s",
    async (state) => {
      const criteria = vi.fn<NonNullable<TextJudge["criteria"]>>(
        async () => new Map([["spark", { level: "strong", confidence: 1, against: 0 }]]),
      );
      const entries: Parameters<typeof checkPeopleCriteria>[3] = [
        { row: { name: "Ann", _profile_text: "Led Spark deployments" } },
      ];
      const judge = judgeOf({
        criteria,
        ...(state === "unanswered" ? { language: async () => new Map() } : {}),
        yesAll: async (questions) =>
          new Map(
            Object.keys(questions).map((id) => [
              id,
              +(!id.includes(":") || id === "language:mandarin"),
            ]),
          ),
      });
      const prisma = {
        recruitingRole: (
          prismaWith([hard("spark", "hands-on Spark"), hard("mandarin", "speaks Mandarin")]) as {
            recruitingRole: unknown;
          }
        ).recruitingRole,
        recruitingCandidateOccurrence: {
          findMany: async () => [
            {
              candidateKey: "ann",
              name: "Ann",
              location: "",
              linkedinUrl: "https://www.linkedin.com/in/ann",
            },
          ],
        },
        $queryRaw: async () => [{ candidateKey: "ann" }],
      } as never;
      await checkPeopleCriteria(judge, prisma, role, entries);
      expect(criteria.mock.calls[0]?.[1].map((q) => q.id)).toEqual(["spark"]);
      expect(entries[0]?.row.requirements_assessment).toBe(
        "Met - hands-on Spark\nNot checked - speaks Mandarin",
      );
      const result = await recheckPeople(judge, prisma, role, ["ann"], async (url) => ({
        url,
        title: "Ann",
        text: "Led Spark deployments",
      }));
      expect(result).toMatchObject({
        checked: [],
        notChecked: [],
        partiallyChecked: [
          { candidateKey: "ann", name: "Ann", uncheckedRequirements: ["speaks Mandarin"] },
        ],
      });
    },
  );

  it("marks everyone not checked when there is no judge, and nobody when the role has no requirements", async () => {
    const entries = [
      {
        row: { name: "Ann", _profile_text: "Spark" } as Record<string, unknown>,
      },
    ];
    await checkPeopleCriteria(undefined, prismaWith([hard("spark", "Spark")]), role, entries);
    expect(entries[0]!.row.requirements_assessment).toBe("Not checked - no check available");
    const before = [
      {
        row: { name: "Ann", _profile_text: "Spark" } as Record<string, unknown>,
      },
    ];
    await checkPeopleCriteria(undefined, prismaWith([]), role, before);
    expect(before[0]!.row.requirements_assessment).toBeUndefined();
  });

  it("judges only the people this pass took, and saves their verdicts as their assessment", async () => {
    const saved = vi.fn(async (_query: unknown) => [{ candidateKey: "linkedin:ann" }]);
    const row = (candidateKey: string, name: string) => ({
      candidateKey,
      name,
      location: null,
      linkedinUrl: `https://www.linkedin.com/in/${name.toLowerCase()}`,
    });
    const criteria = vi.fn(
      async () => new Map([["spark", { level: "strong" as const, confidence: 0.9, against: 0 }]]),
    );
    await checkUnjudgedPeople(
      judgeOf({ criteria }),
      {
        recruitingRole: (
          prismaWith([hard("spark", "hands-on Spark")]) as { recruitingRole: unknown }
        ).recruitingRole,
        recruitingCandidateOccurrence: {
          findMany: vi.fn(async () => [row("linkedin:ann", "Ann"), row("linkedin:bo", "Bo")]),
        },
        // Bo was judged already; Ann has only a "not checked" mark.
        recruitingAssessment: {
          findMany: vi.fn(async () => [
            { candidateKey: "linkedin:bo", requirementsRevision: 2, criteria: [{}], summary: "" },
            { candidateKey: "linkedin:ann", requirementsRevision: 2, criteria: null, summary: "" },
          ]),
        },
        $queryRaw: saved,
      } as never,
      { roleId: "role-1", spaceId: "space-1" },
      async (url) => ({ url, title: "Ann", text: "Spark lead" }),
    );
    const [claim, save] = saved.mock.calls.map(([query]) => query as { values: unknown[] });
    // Only Ann is offered to take; only who the pass took is judged.
    expect(claim!.values).toEqual(["role-1", "linkedin:ann", 3, expect.any(String), 300]);
    expect(criteria).toHaveBeenCalledTimes(1);
    expect(save!.values).toEqual(
      expect.arrayContaining(["role-1", "linkedin:ann", 3, "Met - hands-on Spark", false]),
    );
  });

  it("re-checks named people on the latest requirements, one request each, and says who was not", async () => {
    const judgedBefore = {
      requirementsRevision: 1,
      criteria: [{ id: "old", statement: "old requirement", level: "strong", confidence: 1 }],
    };
    const findMany = vi.fn(async () => [
      {
        pageId: "page-2",
        rowIndex: 0,
        candidateKey: "linkedin:ann",
        name: "Ann",
        location: null,
        linkedinUrl: "https://www.linkedin.com/in/ann",
        matchFields: judgedBefore,
        report: null,
      },
      {
        pageId: "page-1",
        rowIndex: 3,
        candidateKey: "linkedin:ann",
        name: "Ann",
        location: null,
        linkedinUrl: "https://www.linkedin.com/in/ann",
        matchFields: null,
        report: null,
      },
      {
        pageId: "page-2",
        rowIndex: 1,
        candidateKey: "linkedin:bo",
        name: "Bo",
        location: null,
        linkedinUrl: "https://www.linkedin.com/in/bo",
        matchFields: judgedBefore,
        report: null,
      },
    ]);
    const saved = vi.fn(async () => [{ candidateKey: "linkedin:ann" }]);
    const criteria = vi.fn(
      async () => new Map([["spark", { level: "partial" as const, confidence: 0.7, against: 0 }]]),
    );
    const result = await recheckPeople(
      judgeOf({ criteria }),
      {
        recruitingRole: (
          prismaWith([hard("spark", "hands-on Spark")]) as { recruitingRole: unknown }
        ).recruitingRole,
        recruitingCandidateOccurrence: { findMany },
        $queryRaw: saved,
      } as never,
      { roleId: "role-1", spaceId: "space-1" },
      ["linkedin:ann", "linkedin:bo", "linkedin:cy"],
      async (url) => ({ url, title: "", text: url.endsWith("/ann") ? "Spark lead" : "" }),
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          roleId: "role-1",
          candidateKey: { in: ["linkedin:ann", "linkedin:bo", "linkedin:cy"] },
        },
      }),
    );
    // Ann was judged before: the re-check reads her whole profile again and replaces the old
    // verdicts with the new ones on the latest requirements.
    expect(criteria).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalledTimes(1);
    const save = (saved.mock.calls[0] as unknown as [{ values: unknown[] }])[0];
    expect(save.values).toEqual(expect.arrayContaining(["role-1", "linkedin:ann", 3, true]));
    expect(JSON.parse(save.values[3] as string)).toEqual([
      expect.objectContaining({ id: "spark", level: "partial" }),
    ]);
    expect(result).toEqual({
      requirementsRevision: 3,
      checked: [{ candidateKey: "linkedin:ann", name: "Ann" }],
      partiallyChecked: [],
      notChecked: expect.arrayContaining([
        { candidateKey: "linkedin:cy", name: null, why: "not in this role's results" },
        { candidateKey: "linkedin:bo", name: "Bo", why: "Not checked - profile not read" },
      ]),
    });
    expect(result.notChecked).toHaveLength(2);
  });
});
