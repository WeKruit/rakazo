import { describe, expect, it, vi } from "vitest";
import { criteriaAssessment } from "../search/criteria-check.js";
import { JudgeSettings, typeSafeJudge } from "./judge.js";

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

  it("asks several pick-one questions in one request and keeps only offered options", async () => {
    const fetchImpl = answer({
      answers: { q0: { choice: "own", confidence: 0.9 }, q1: { choice: "invented" } },
    });
    const options = { own: "Their own", other: "Someone else's" };
    const chosen = await typeSafeJudge("key", fetchImpl).choose?.(
      {
        a: { instructions: "Whose is a@x.test?", options },
        b: { instructions: "Whose is b@x.test?", options },
      },
      { person: "Ada" },
    );
    expect(chosen).toEqual(new Map([["a", "own"]]));
    expect(JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]?.body))).toMatchObject({
      state: { person: "Ada" },
      questions: {
        q0: { type: "choice", instructions: "Whose is a@x.test?", criteria: options },
        q1: { type: "choice", instructions: "Whose is b@x.test?", criteria: options },
      },
    });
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
