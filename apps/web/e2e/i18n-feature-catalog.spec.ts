import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const locale of ["en", "zh-CN"] as const) {
  test(`optional page loads its catalog before rendering (${locale})`, async ({ page }) => {
    const fixture = await mockRecruitingApp(page, { locale });
    await page.route("**/rpc/approvalRules/list", (route) => route.fulfill({ json: { json: [] } }));
    await page.route("**/rpc/standingChoices/list", (route) =>
      route.fulfill({ json: { json: { approvals: [], schedules: [], preferences: [], roles: [] } } }),
    );
    const amounts = { credits: 0, pending: false };
    await page.route("**/rpc/usage/costs", (route) =>
      route.fulfill({ json: { json: {
        canViewInternalCosts: false, total: amounts, month: amounts, days: [], roles: [],
      } } }),
    );
    const requested: string[] = [];
    page.on("request", (request) => requested.push(new URL(request.url()).pathname));
    await page.route("**/api/auth/account-security", (route) =>
      route.fulfill({
        json: {
          hasPassword: true,
          passwordChangeEnabled: true,
          freshOidcAuth: false,
          ssoLinked: false,
          emailDeletion: false,
          sso: null,
        },
      }),
    );
    await page.goto(`/app/g/${appGroupId}?view=contacts`);
    await expect(page.getByText("Avery Example", { exact: true }).first()).toBeVisible();
    await page.getByTestId("user-menu-trigger").click();
    await page
      .getByRole("button", { name: "Settings", exact: true })
      .click();
    const settings = page.getByTestId("user-settings");
    await expect(settings).toBeVisible();
    await expect(settings.getByTestId("ui-locale-select")).toHaveCount(0);
    await expect(
      settings.getByRole("button", {
        name: "Close user settings",
        exact: true,
      }),
    ).toBeVisible();
    expect(requested.filter((path) => /\/messages-[^/]+\.js$/.test(path))).toHaveLength(1);
    expect(fixture.unknown).toEqual([]);
  });
}
