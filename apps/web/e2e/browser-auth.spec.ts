import { expect, test } from "@playwright/test";
import { mockRecruitingApp } from "./fixtures/recruiting-app-data";
import { captureScreenshot } from "./helpers";

test("a browser connection returns the provider callback to the signed-in app", async ({ page }) => {
  await mockRecruitingApp(page);
  const received: unknown[] = [];
  await page.route("**/rpc/mcp/oauth/complete", (route) => {
    received.push(route.request().postDataJSON().json);
    return route.fulfill({ json: { json: {} } });
  });
  await page.goto("/mcp/oauth/callback?code=example-code&state=example-state");
  await expect(page).toHaveURL(/\/app\?mcp_oauth=connected/);
  expect(received).toEqual([{ code: "example-code", sessionId: "example-state", state: "example-state" }]);
});

test("a cancelled browser connection offers a return to WeKruit", async ({ page }, testInfo) => {
  await mockRecruitingApp(page);
  await page.goto("/mcp/oauth/callback?error_description=cancelled");
  const back = page.getByRole("button", { name: "Return to WeKruit", exact: true });
  await expect(back).toBeVisible();
  await captureScreenshot(page, testInfo, "browser-auth-return");
  await back.click();
  await expect(page).toHaveURL(/\/app\b/);
});
