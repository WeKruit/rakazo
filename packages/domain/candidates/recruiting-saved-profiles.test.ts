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

it("keeps distinct jobs on a later lookup and stays idempotent on replay", () => {
  const position = { title: "Engineer", company_name: "First Co", start_date: "2018", end_date: "2020",
    company_url: null, company_linkedin_url: null, company_logo_url: null, company_industry: null,
    company_size: null, location: null, is_current: false, description: null };
  const other = { ...position, title: "Lead", start_date: "2020", end_date: null, is_current: true };
  const before = { ...prior([]), experience: [position] };
  const incoming = { ...before, experience: [other] };
  const merged = mergeRecruitingProfileFacts(before, incoming);
  expect(merged.experience).toEqual([position, other]);
  expect(mergeRecruitingProfileFacts({ ...before, ...merged }, incoming)).toEqual(merged);
});

it("retains citations for each distinct sourced profile fact on later searches", () => {
  const before = { ...prior([]), profileEvidence: [{ section: "skills" as const, value: "Go", sourceUrls: ["https://one.test/bio"] }] };
  const incoming = { ...before, profileEvidence: [
    { section: "skills" as const, value: "go", sourceUrls: ["https://two.test/bio"] },
    { section: "projects" as const, value: "Go", sourceUrls: ["https://three.test/project"] },
  ] };
  const merged = mergeRecruitingProfileFacts(before, incoming);
  expect(merged.profileEvidence).toEqual([
    { section: "skills", value: "Go", sourceUrls: ["https://one.test/bio", "https://two.test/bio"] },
    incoming.profileEvidence[1],
  ]);
  expect(mergeRecruitingProfileFacts({ ...before, ...merged }, incoming)).toEqual(merged);
});
