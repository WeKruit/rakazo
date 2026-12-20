import type { Actor } from "@rakazo/contracts";
import { recruitingRoleSearch } from "@rakazo/domain/roles";
import { expect, it, vi } from "vitest";
import { queryRecruitingSearchTargets } from "./search.js";

const actor: Actor = { userId: "owner", spaceId: "space" };
it("searches literal saved names within actor, active-role and current-source fences", async () => {
  const $queryRaw = vi.fn().mockResolvedValue([]);
  await queryRecruitingSearchTargets({ $queryRaw }, actor, "  50%_\\  ");
  const query = $queryRaw.mock.calls[0]![0];
  expect(query.values).toContain("%50\\%\\_\\\\%");
  expect(
    query.values.filter((value: unknown) => value === actor.userId).length,
  ).toBeGreaterThanOrEqual(4);
  expect(
    query.values.filter((value: unknown) => value === actor.spaceId).length,
  ).toBeGreaterThanOrEqual(4);
  expect(query.sql).toContain('t."activeRecruitingRoleId"=r.id');
  expect(query.sql).toContain('JOIN recruiting_role_campaigns c ON c."runId"=run.id');
  expect(query.sql.match(/LIMIT 8/g)).toHaveLength(2);
});
it("does not read the database for an empty search", async () => {
  const $queryRaw = vi.fn();
  expect(await queryRecruitingSearchTargets({ $queryRaw }, actor, " ")).toEqual([]);
  expect($queryRaw).not.toHaveBeenCalled();
});
it("finds a role by its job link without scheme, www, trailing slash or tracking parameters", () => {
  const plain = { kind: "link", patterns: ["%jobs.ashbyhq.com/openai/abc-123%"] };
  for (const link of [
    "https://jobs.ashbyhq.com/openai/abc-123",
    "http://www.jobs.ashbyhq.com/openai/abc-123/?utm_source=linkedin#apply",
    "jobs.ashbyhq.com/openai/abc-123",
  ])
    expect(recruitingRoleSearch(link)).toEqual(plain);
  expect(recruitingRoleSearch("https://acme.com/careers?gh_jid=42&utm_medium=x")).toEqual({
    kind: "link",
    patterns: ["%acme.com/careers%", "%gh\\_jid=42%"],
  });
  expect(recruitingRoleSearch(" Research  OpenAI ")).toEqual({
    kind: "terms",
    patterns: ["%Research%", "%OpenAI%"],
  });
  expect(recruitingRoleSearch("  ")).toBeUndefined();
});
