import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const locale of ["en", "zh-CN"] as const) {
  test(`extracted recruiting controls retain translated accessible names in ${locale}`, async ({
    page,
  }) => {
    const fixture = await mockRecruitingApp(page, { locale });
    await page.goto(`/app/g/${appGroupId}?view=contacts`);
    await expect(page.locator('[data-rakazo-app-state="ready"]')).toBeVisible();
    const chinese = locale === "zh-CN";
    const chat = page.getByRole("region", {
      name: chinese ? "岗位对话" : "Role conversation",
      exact: true,
    });
    const openChat = page.getByRole("button", {
      name: chinese ? "打开岗位对话" : "Open role chat",
      exact: true,
    });
    await expect(chat).toBeHidden();
    await openChat.click();
    await expect(chat).toBeVisible();
    await expect(
      chat.getByRole("button", { name: chinese ? "导出对话" : "Export conversation", exact: true }),
    ).toBeVisible();
    await page.route("**/rpc/threads/messages", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          json: {
            defined: false,
            code: "INTERNAL_SERVER_ERROR",
            status: 500,
            message: "rpc threads/messages failed",
          },
        }),
      }),
    );
    await chat
      .getByRole("button", { name: chinese ? "导出对话" : "Export conversation", exact: true })
      .click();
    await expect(
      page.getByText(chinese ? "无法导出对话" : "Could not export conversation", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: chinese ? "收起岗位对话" : "Collapse role chat", exact: true })
      .click();
    await expect(chat).toBeHidden();
    await expect(
      page.getByRole("textbox", {
        name: chinese ? "搜索候选人" : "Search candidates",
        exact: true,
      }),
    ).toBeVisible();
    expect(fixture.unknown).toEqual([]);
  });
}

for (const [locale, searching, updates] of [
  ["en", "Search in progress", "Searching, 3 profiles read"],
  ["zh-CN", "搜索进行中", "搜索中，已查看 3 份资料"],
] as const) {
  for (const [sources, label] of [
    [0, searching],
    [3, updates],
  ] as const) {
    test(`source search progress in ${locale} with ${sources} updates`, async ({ page }, info) => {
      const fixture = await mockRecruitingApp(page, {
        locale,
        searchProgress: {
          requestId: "fixture-search",
          target: 5,
          counted: 0,
          remaining: 5,
          stopped: false,
          sourceProgress: { started: true, sources },
        },
      });
      await page.goto(`/app/g/${appGroupId}?view=results`);
      const result = page.getByRole("main").locator("p").filter({ hasText: label }).first();
      const sidebar = page.getByTestId("role-activity").filter({ hasText: label }).first();
      await expect(result).toBeVisible();
      await expect(sidebar).toBeVisible();
      await expect(page.locator("body")).not.toContainText(/y9jESq|2zGGWT/);
      await info.attach("localized-progress", {
        contentType: "application/json",
        body: JSON.stringify({
          locale,
          entryScript: await page.locator('script[type="module"][src]').first().getAttribute("src"),
          result: await result.innerText(),
          sidebar: await sidebar.innerText(),
        }),
      });
      expect(fixture.unknown).toEqual([]);
    });
  }
}
