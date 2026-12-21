import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { checkedAt, mockRecruitingApp, people, role } from "./fixtures/recruiting-app-data";
import { captureScreenshot } from "./helpers";

test.use({ colorScheme: "light" });

test("To-do shows the reply subject and can act on a search result at both widths", async ({
  page,
}, info) => {
  await mockRecruitingApp(page);
  let replies = Array.from({ length: 50 }, (_, index) => ({
    kind: "reply",
    roleId: role.id,
    roleTitle: role.title,
    threadKey: `reply-${index}`,
    providerMessageId: `incoming-${index}`,
    from: people[index]?.name ?? `applicant.${index}@example.test`,
    subject:
      index === 49
        ? "Friday availability"
        : [
            "Could we talk about the team?",
            "Re: Platform engineering position",
            "Interview follow-up and references",
          ][index % 3],
    at: new Date(Date.parse(checkedAt) + index * 60000).toISOString(),
  }));
  await page.route("**/rpc/recruiting/today/read", (route) =>
    route.fulfill({
      json: {
        json: { now: replies, later: [], unavailable: [], starredWithoutNextStep: [], checkedAt },
      },
    }),
  );
  await page.route("**/rpc/recruiting/today/markHandled", (route) => {
    const { threadKey } = route.request().postDataJSON().json;
    replies = replies.filter((reply) => reply.threadKey !== threadKey);
    return route.fulfill({ json: { json: { ok: true } } });
  });
  const today = page.getByRole("list", { name: "Today", exact: true });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/app?view=todo");
    await expect(today.getByRole("button", { name: /Avery Example.*Could we talk/ })).toBeVisible();
    expect(await today.evaluate((list) => list.scrollWidth - list.clientWidth)).toBe(0);
    await captureScreenshot(page, info, `todo-inbox-${width}`);
  }
  await today.getByRole("searchbox").fill("friday");
  await expect(today.getByText("Friday availability")).toBeVisible();
  await today.getByRole("button", { name: /No reply needed/ }).click();
  await expect(today.getByText("No results")).toBeVisible();
  await expect(page.getByRole("link", { name: "To-do", exact: true })).toContainText("49");
  await today.getByRole("searchbox").clear();
  await expect(today.getByText("Avery Example")).toBeVisible();
});

async function readableWeekTicks(page: Page) {
  const chart = page.getByRole("region", { name: "Shortlisted profiles", exact: true });
  const ticks = chart.getByTestId("weekly-shortlist-tick");
  await expect(ticks).toHaveCount(4);
  const chartBounds = (await chart.boundingBox())!;
  const bounds = await ticks.evaluateAll((labels) =>
    labels.map((label) => {
      const box = label.getBoundingClientRect();
      return { left: box.left, right: box.right };
    }),
  );
  for (const [index, box] of bounds.entries()) {
    expect(box.left).toBeGreaterThanOrEqual(chartBounds.x);
    expect(box.right).toBeLessThanOrEqual(chartBounds.x + chartBounds.width);
    if (index) expect(box.left - bounds[index - 1]!.right).toBeGreaterThanOrEqual(8);
  }
}

for (const { width, height } of [
  { width: 1440, height: 900 },
  { width: 1363, height: 936 },
  { width: 390, height: 844 },
]) {
  test(`Home filters real records and keeps unavailable metrics honest at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.routeWebSocket("**/*", () => {});
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return route.continue();
      if (url.hostname === "fonts.googleapis.com")
        return route.fulfill({ body: "", contentType: "text/css" });
      errors.push(`Unexpected external request: ${url.hostname}`);
      return route.abort();
    });
    await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
    await page.setViewportSize({ width, height });
    await page.goto("/e2e/fixtures/home-dashboard.html");
    await expect(page.getByRole("heading", { name: "Hello, Jordan" })).toBeVisible();
    await expect(page.getByTestId("weekly-shortlist-total")).toHaveText("6");
    const funnel = page.getByRole("region", { name: "Outreach funnel" });
    await expect(funnel).toContainText("Contacted4");
    await expect(funnel).toContainText("Replied3");
    await expect(funnel).toContainText("Interested1");
    await expect(funnel).toContainText("Current totals · all dates");
    await readableWeekTicks(page);
    await expect(funnel.locator('[style*="height"]')).toHaveCount(0);
    await captureScreenshot(page, testInfo, `home-${width}`);
    const today = page.getByRole("list", { name: "Today", exact: true });
    await today.scrollIntoViewIfNeeded();
    const details = today.getByRole("button", { name: /Reply details for Design applicant 1/ });
    await expect(today.getByText("No reply needed")).toHaveCount(0);
    await details.click();
    await expect(today.getByRole("button", { name: "No reply needed" })).toBeVisible();
    expect(await today.evaluate((list) => list.scrollWidth - list.clientWidth)).toBe(0);
    await captureScreenshot(page, testInfo, `home-tasks-${width}`);
    await today.getByRole("button", { name: "Next page" }).click();
    await expect(today).toContainText("Design applicant 6");
    await page.reload();
    await expect(today).toContainText("Design applicant 6");
    await expect(today.getByText("No reply needed")).toHaveCount(0);
    await page.getByRole("combobox", { name: "Shortlist period" }).selectOption("8");
    await expect(page.getByTestId("weekly-shortlist-total")).toHaveText("9");
    await readableWeekTicks(page);
    await page.getByRole("heading", { name: "Hello, Jordan" }).scrollIntoViewIfNeeded();
    await captureScreenshot(page, testInfo, `home-eight-weeks-${width}`);
    await expect(funnel.locator("li").first()).toContainText("Shortlisted11");
    const project = page.getByRole("combobox", { name: "Project", exact: true });
    await project.selectOption("g1");
    await expect(project).toHaveValue("g1");
    await expect(page.getByTestId("weekly-shortlist-total")).toHaveText("5");
    await readableWeekTicks(page);
    await expect(funnel.locator("li").first()).toContainText("Shortlisted6");
    await funnel.getByRole("button", { name: "Inspect Shortlisted", exact: true }).click();
    await expect(funnel.getByRole("list", { name: "Projects", exact: true })).toContainText(
      "Staff Platform Engineer6",
    );
    await funnel.getByRole("list", { name: "Projects", exact: true }).getByRole("button").click();
    const chart = page.getByRole("region", { name: "Shortlisted profiles", exact: true });
    await chart.locator("ol button").last().click();
    await expect(chart.getByRole("list", { name: "Projects", exact: true })).toContainText(
      "Staff Platform Engineer2",
    );
    await chart.getByRole("list", { name: "Projects", exact: true }).getByRole("button").click();
    await expect(page.getByRole("list", { name: "Recents" }).getByRole("button")).toHaveCount(1);
    await page.getByRole("list", { name: "Recents" }).getByRole("button").click();
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { homeDashboardFixture: { opened: string } }).homeDashboardFixture
            .opened,
      ),
    ).toBe("g1");
    await expect(page.getByRole("list", { name: "Today", exact: true })).toContainText(
      "Review the platform shortlist",
    );
    await expect(page.getByRole("list", { name: "Later", exact: true })).toHaveCount(0);
    await expect(page.getByRole("list", { name: "Starred, no next step" })).toContainText(
      "Riley Example",
    );
    await page.getByRole("button", { name: "Mark Review the platform shortlist done" }).click();
    await expect(page.getByText("Nothing needs you right now.", { exact: true })).toBeVisible();
    await project.selectOption("g2");
    await expect(today).toContainText("Design applicant 1");
    await expect(page.getByText(/awaiting action/)).toHaveCount(0);
    await page.getByRole("combobox", { name: "Shortlist period" }).selectOption("12");
    await expect(page.getByTestId("weekly-shortlist-total")).toHaveText("5");
    await readableWeekTicks(page);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBe(0);
    await page.getByRole("heading", { name: "Hello, Jordan" }).scrollIntoViewIfNeeded();
    await captureScreenshot(page, testInfo, `home-filtered-${width}`);
    expect(errors).toEqual([]);
  });
}
