import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("opens Files from the account menu on one folder per role", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `artifacts-tab-${stamp}@rakazo.test`, "password12", "Artifacts Tab");
  await completeOnboarding(page);
  await page.goto("/app");
  const bots = await rpc<Array<{ id: string }>>(page, "bots/list", {});
  const chiefId = bots[0]!.id;

  await page.getByTestId("user-menu-trigger").click();
  const filesItem = page.getByRole("button", { name: /^(Files|Artifacts)$/ });
  await expect(filesItem).toBeVisible();
  await captureScreenshot(page, testInfo, "account-menu-files");
  await filesItem.click();
  await expect(page).toHaveURL(/\/app\/artifacts$/);
  await expect(page.getByText("No files yet.")).toBeVisible();

  const role = await rpc<{ id: string }>(page, "groups/create", {
    name: "Payments Backend Engineer",
    botIds: bots.slice(0, 2).map((bot) => bot.id),
  });
  await rpc(page, "artifacts/create", {
    groupId: role.id,
    name: "payments-backend-jd.md",
    mimeType: "text/markdown",
    contentBase64: Buffer.from("# Payments Backend Engineer").toString("base64"),
  });
  await rpc(page, "artifacts/create", {
    botId: chiefId,
    name: "notes/artifacts-tab.md",
    mimeType: "text/markdown",
    contentBase64: Buffer.from("# Artifacts tab").toString("base64"),
  });
  await page.reload();

  // One folder per role first, then the files outside any role.
  const folders = page.getByRole("link", { name: /Payments Backend Engineer|Other files/ });
  await expect(folders).toHaveText([/Payments Backend Engineer.*1 file/, /Other files.*1 file/]);
  await captureScreenshot(page, testInfo, "files-folders");

  await page.getByRole("link", { name: /Payments Backend Engineer/ }).click();
  await expect(page).toHaveURL(/\/app\/artifacts\?folder=/);
  await expect(page.getByRole("heading", { name: "Payments Backend Engineer" })).toBeVisible();
  await expect(page.getByText("payments-backend-jd.md")).toBeVisible();
  await expect(page.getByText("notes/artifacts-tab.md")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "files-role-folder");

  await page.getByRole("link", { name: /payments-backend-jd\.md/ }).click();
  await expect(page).toHaveURL(/\/app\/artifacts\/[^/?]+\?folder=/);
  await expect(
    page.getByRole("heading", { name: "Payments Backend Engineer", level: 1 }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "files-preview");

  await page.getByRole("link", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/\/app\/artifacts$/);
  await page.getByRole("link", { name: /Other files/ }).click();
  await expect(page.getByText("notes/artifacts-tab.md")).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/artifacts");
  await expect(page.getByRole("link", { name: /Payments Backend Engineer/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "files-folders-mobile");
});
