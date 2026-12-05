import { RecruitingNotesToolInputSchema } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";

describe("candidate material classification", () => {
  const mail = {
    operation: "archive_material",
    sourceId: "service",
    providerMessageId: "original",
    ownerEmail: "owner@example.test",
  };
  it("accepts separate purposes and only permits an explicit current designation for a résumé", () => {
    const source = { kind: "url", url: "https://assets.example.test/8" };
    expect(
      RecruitingNotesToolInputSchema.safeParse({
        ...mail,
        category: "resume",
        currentResume: true,
        source,
      }).success,
    ).toBe(true);
    expect(
      RecruitingNotesToolInputSchema.safeParse({
        ...mail,
        category: "portfolio",
        currentResume: true,
        source,
      }).success,
    ).toBe(false);
    expect(
      RecruitingNotesToolInputSchema.safeParse({
        ...mail,
        category: "contact",
        source: { kind: "text", text: "@supplied" },
      }).success,
    ).toBe(true);
  });
});
