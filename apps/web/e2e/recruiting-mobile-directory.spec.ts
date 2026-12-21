import { expect, test } from "@playwright/test";
import { appGroupId, candidates, mockRecruitingApp, people } from "./fixtures/recruiting-app-data";
import { captureScreenshot } from "./helpers";

test("the phone drawer opens the complete role directory", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockRecruitingApp(page, { nativeScheduling: true });
  const response = page.waitForResponse(
    (result) => new URL(result.url()).pathname === "/rpc/bootstrap",
  );
  await page.goto("/app?view=inbox&role=all");
  const bootstrap = (await (await response).json()).json;
  const groups = Array.from({ length: 6 }, (_, index) => ({
    ...bootstrap.groups[0],
    id: index ? `directory-group-${index + 1}` : bootstrap.groups[0].id,
    threadId: index ? `directory-thread-${index + 1}` : bootstrap.groups[0].threadId,
    name: `Directory role ${index + 1}`,
  }));
  const roles = groups.map((group, index) => ({
    id: `directory-role-${index + 1}`,
    title: group.name,
    groupId: group.id,
    threadId: group.threadId,
    stage: "searching",
  }));
  await page.route("**/rpc/bootstrap", (route) =>
    route.fulfill({
      json: {
        json: {
          ...bootstrap,
          groups,
          spaces: bootstrap.spaces.map((space: object) => ({ ...space, groups })),
        },
      },
    }),
  );
  await page.route("**/rpc/groups/page", (route) =>
    route.fulfill({
      json: {
        json: {
          items: route.request().postDataJSON().json.archived ? [] : groups,
          nextOffset: null,
        },
      },
    }),
  );
  await page.route("**/rpc/spaces/list", (route) =>
    route.fulfill({
      json: {
        json: {
          spaces: bootstrap.spaces.map((space: object) => ({ ...space, groups })),
          current: {
            id: bootstrap.me.spaceId,
            bots: bootstrap.bots,
            groups,
            botSections: [],
          },
        },
      },
    }),
  );
  await page.route("**/rpc/recruiting/accountView", (route) =>
    route.request().postDataJSON().json.view === "roles"
      ? route.fulfill({ json: { json: { roles, items: [], nextCursor: null, total: 6 } } })
      : route.fallback(),
  );
  await page.reload();
  await page.getByRole("button", { name: "Show navigation", exact: true }).first().click();
  const directory = page.getByRole("button", { name: "Role directory", exact: true });
  await expect(directory).toBeVisible();
  await captureScreenshot(page, info, "phone-role-drawer-390");
  await directory.click();
  await expect(page).toHaveURL(/view=roles/);
  await expect(page.getByRole("heading", { name: "All roles", exact: true })).toBeVisible();
  const list = page.getByRole("region", { name: "All roles" });
  await expect(list.getByRole("button", { name: "Directory role 6", exact: true })).toBeVisible();
  await expect(list.getByText("1–6 of 6", { exact: true })).toBeVisible();
  await captureScreenshot(page, info, "phone-role-directory-390");
});

test("phone role results show only original search grades in both layouts, profile and filter", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const reason = "The original search cited the delivered platform project.";
  const graded = {
    ...candidates[0]!,
    ranking: {
      source: "exa" as const,
      state: "current" as const,
      roleRevisionId: "saved-revision",
      sourceEffectId: "result-page",
      providerEffectId: "original-result",
      grade: "Strong",
      score: 90.1256,
      reason,
      group: "strong_match" as const,
    },
  };
  const historical = {
    ...candidates[1]!,
    ranking: {
      source: "none" as const,
      state: "unreviewed" as const,
      roleRevisionId: null,
      sourceEffectId: null,
      grade: null,
      score: null,
      group: "unscored" as const,
    },
    latestSource: {
      ...candidates[1]!.latestSource!,
      report: {
        fields: [{ label: "Grade", value: "Retired review tier", sourceUrls: [] }],
        sourceUrls: [],
      },
    },
  };
  await mockRecruitingApp(page, { sourcedCandidates: () => [graded, historical] });
  // The bound role has three CRM records. The merged server read includes the ungraded
  // saved person and the CRM-only person, and omits the graded person's CRM identity.
  await page.route("**/rpc/recruiting/roleCandidates", async (route) => {
    if (route.request().postDataJSON().json.rankingGroup !== "unscored") return route.fallback();
    return route.fulfill({
      json: {
        json: {
          items: people.slice(1).map((person, index) => ({
            ...person,
            key: index ? `crm:${person.candidateId}` : `sourced:${historical.candidateKey}`,
            sourced: index
              ? null
              : {
                  candidateKey: historical.candidateKey,
                  ranking: historical.ranking,
                  score: null,
                  rank: null,
                  tier: null,
                  matchSummary: null,
                  criteria: [],
                },
            crm: person,
            shortlisted: false,
            shortlistedAt: null,
          })),
          nextCursor: null,
          total: 2,
          counts: { shortlisted: 0, replied: 0 },
          crmStatus: "ok",
        },
      },
    });
  });
  await page.goto(`/app/g/${appGroupId}?view=contacts`);
  const filters = page.getByRole("button", { name: /^Filter\b/ });
  const filter = page.getByRole("combobox", { name: "Role match grade", exact: true });
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  await expect(filter).toBeHidden();
  await filters.click();
  await expect(filter).toBeVisible();
  await expect(filter.locator("option")).toHaveText([
    "All role match grades",
    "Strong",
    "Promising",
    "Partial",
    "Uncertain",
    "No search grade recorded",
  ]);
  await filters.click();
  const layout = page.getByRole("group", { name: "Contact layout" });
  const count = page.getByText(/^\d+ people listed$/);
  const display = page.getByRole("button", { name: "Display columns", exact: true });
  await expect(count).toBeVisible();
  const countBox = await count.boundingBox();
  const displayBox = await display.boundingBox();
  expect(displayBox!.y).toBeGreaterThanOrEqual(countBox!.y + countBox!.height);
  for (const mode of ["Table", "Cards"]) {
    await layout.getByRole("button", { name: mode, exact: true }).click();
    const items = page.locator(
      mode === "Table" ? "tbody tr" : "ul[aria-label='Candidate cards'] > li",
    );
    const original = items.filter({
      has: page.getByRole("button", { name: `View ${graded.name!}`, exact: true }),
    });
    const missing = items.filter({
      has: page.getByRole("button", { name: `View ${historical.name!}`, exact: true }),
    });
    await expect(original.getByTitle("Role match grade", { exact: true })).toHaveText("Strong");
    await expect(original.getByTitle("Match score", { exact: true })).toHaveText("90.1256");
    await expect(original).toContainText(reason);
    await expect(missing).toContainText("No search grade recorded");
    await expect(missing).not.toContainText("Retired review tier");
    await expect(page.locator("body")).not.toContainText(/\bExa\b/);
    const badge = original.getByTitle("Role match grade", { exact: true });
    await badge.evaluate((element) => {
      element.scrollIntoView({ block: "center", inline: "nearest" });
      const table = element.closest("table");
      if (!table) return;
      const cell = element.closest("td")!;
      const name = cell.parentElement!.querySelector("th[scope=row]")!;
      table.parentElement!.scrollLeft +=
        cell.getBoundingClientRect().left - name.getBoundingClientRect().right;
    });
    await expect
      .poll(() =>
        badge.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
          );
        }),
      )
      .toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBe(0);
    if (mode === "Table") {
      const labelFits = await missing.getByTitle("Role match grade").evaluate((label) =>
        label.getBoundingClientRect().right <= label.closest("td")!.getBoundingClientRect().right,
      );
      expect(labelFits).toBe(true);
    }
    await captureScreenshot(page, info, `phone-role-grade-${mode.toLowerCase()}`);
  }
  for (const [person, summary] of [
    [graded, "Role match grade · Strong · 90.1256"],
    [historical, "No search grade recorded"],
  ] as const) {
    await page.getByRole("button", { name: `View ${person.name!}`, exact: true }).click();
    const panel = page.getByTestId("recruiting-detail-panel");
    const assessment = panel.getByRole("region", { name: "Agent assessment" });
    await expect(assessment).toContainText(summary);
    if (person === graded) await expect(assessment).toContainText(reason);
    await assessment.scrollIntoViewIfNeeded();
    await captureScreenshot(
      page,
      info,
      `phone-role-grade-profile-${person === graded ? "graded" : "missing"}`,
    );
    await panel.getByRole("button", { name: "Close", exact: true }).click();
  }
  for (const [group, present, absent] of [
    ["strong_match", graded, historical],
    ["unscored", historical, graded],
  ] as const) {
    await filters.click();
    await filter.selectOption(group);
    await filters.click();
    await expect(filters).toContainText("1");
    await expect(page.getByRole("button", { name: `View ${present.name!}`, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `View ${absent.name!}`, exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: `View ${people[2]!.name}`, exact: true })).toHaveCount(
      group === "unscored" ? 1 : 0,
    );
  }
  await layout.getByRole("button", { name: "Cards", exact: true }).click();
  const crmOnly = page.locator("ul[aria-label='Candidate cards'] > li").filter({
    has: page.getByRole("button", { name: `View ${people[2]!.name}`, exact: true }),
  });
  await expect(crmOnly).toContainText("No search grade recorded");
  await crmOnly.getByRole("button", { name: `View ${people[2]!.name}`, exact: true }).click();
  await expect(page.getByRole("region", { name: "Agent assessment" })).toContainText(
    "No search grade recorded",
  );
});
