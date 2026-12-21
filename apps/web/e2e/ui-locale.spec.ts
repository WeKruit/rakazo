import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

test.use({ locale: "ko-KR" });

test("English UI survives mixed-language input and reload with a saved Chinese locale", async ({ page }) => {
  await mockRecruitingApp(page, { locale: "zh-CN" });
  await page.goto(`/app/g/${appGroupId}?view=contacts`);
  const search = page.getByRole("textbox", { name: "Search candidates", exact: true });
  await search.fill("Avery 王 서울");
  await expect(search).toHaveValue("Avery 王 서울");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.reload();
  await expect(search).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
});
