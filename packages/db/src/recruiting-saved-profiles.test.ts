import type { RecruitingProfileEducation, RecruitingSavedProfile } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { mergeRecruitingProfileFacts } from "./recruiting-saved-profiles.js";

const study = (fields: Partial<RecruitingProfileEducation>) => ({
  school_name: null, degree: null, field_of_study: null, school_url: null, school_logo_url: null,
  start_date: null, end_date: null, ...fields,
});
const prior = (education: RecruitingProfileEducation[]): RecruitingSavedProfile => ({
  personKey: "person", provider: "people_search", fetchedAt: "2026-12-02T00:00:00.000Z",
  headline: null, profileImageUrl: null, experience: [], education,
  educationSourceUrls: ["https://example.test/first"],
});

it("keeps new degrees and their evidence on recheck without creating extra rows on replay", () => {
  const old = study({ school_name: "College", degree: "BS" });
  const completed = { ...old, field_of_study: "Physics" };
  const later = study({ school_name: "College", degree: "MS", field_of_study: "Engineering" });
  const remote = study({ school_name: "Institute", degree: "MS" });
  const saved = prior([old]);
  const incoming = { ...saved, education: [completed, later, remote], educationSourceUrls: ["https://example.test/second"] };
  const merged = mergeRecruitingProfileFacts(saved, incoming);
  expect(merged.education).toEqual([completed, later, remote]);
  expect(merged.educationSourceUrls).toEqual(["https://example.test/first", "https://example.test/second"]);
  expect(mergeRecruitingProfileFacts({ ...saved, ...merged }, incoming)).toEqual(merged);
});

it("keeps complementary facts separate when neither source confirms their relationship", () => {
  const degree = study({ school_name: "College", degree: "MS" });
  const major = study({ school_name: "College", field_of_study: "Economics" });
  const saved = prior([degree]);
  expect(mergeRecruitingProfileFacts(saved, { ...saved, education: [major] }).education).toEqual([degree, major]);
});
