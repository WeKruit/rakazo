import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const [width, detailWidth] of [[1440, 720], [1024, 464], [390, 390]] as const) {
  test(`actual Contacts layout keeps chat and detail usable at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await mockRecruitingApp(page);
    await page.goto(`/app/g/${appGroupId}?view=contacts`);
    await expect(page.locator('[data-rakazo-app-state="ready"]')).toBeVisible();
    const collapse = page.getByRole("button", { name: "Collapse role chat", exact: true });
    await expect(page.getByRole("region", { name: "Role conversation", exact: true })).toBeHidden();
    await expect(
      page.getByRole("heading", { name: "Candidates", exact: true, level: 1 }),
    ).toHaveCount(1);
    const wrapper = page.locator(".hire-standard-view-native");
    await expect(wrapper).toBeVisible();
    await expect(wrapper.locator(":scope > .hire-section-header")).toHaveCount(0);
    const launcher = page.getByRole("button", { name: "Open role chat", exact: true });
    await expect(launcher).toBeVisible();
    if (width === 390) {
      expect(await launcher.evaluate((element) => getComputedStyle(element).position)).toBe(
        "static",
      );
      const content = await page
        .locator(".hire-role-chat-workspace > .recruiting-workspace-main")
        .boundingBox();
      const button = await launcher.boundingBox();
      expect(content!.y + content!.height).toBeLessThanOrEqual(button!.y);
    }
    await page.screenshot({ path: testInfo.outputPath(`contacts-${width}.png`), fullPage: true });
    await testInfo.attach(`contacts-${width}`, {
      path: testInfo.outputPath(`contacts-${width}.png`),
      contentType: "image/png",
    });
    await launcher.click();
    await expect(collapse).toBeVisible();
    if (width === 390) {
      const workspace = page.locator(".hire-role-chat-workspace");
      const chat = page.getByRole("region", { name: "Role conversation", exact: true });
      await expect(page.getByRole("heading", { name: "Candidates", exact: true })).toBeHidden();
      await expect.poll(async () => Math.round((await chat.boundingBox())!.height)).toBe(
        Math.round((await workspace.boundingBox())!.height),
      );
    } else {
      const directory = page.locator(".hire-role-chat-open > .recruiting-workspace-main");
      const chat = page.getByRole("region", { name: "Role conversation", exact: true });
      const tableBox = await directory.boundingBox();
      const chatBox = await chat.boundingBox();
      expect(tableBox!.x + tableBox!.width).toBeLessThanOrEqual(chatBox!.x + 1);
      await page.getByRole("button", { name: "Avery Example", exact: true }).first().click();
      const overlay = page.locator('[data-panel="recruiting-detail"]');
      await expect(overlay).toBeVisible();
      await expect.poll(() => overlay.evaluate((panel) => panel.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Escape");
      await expect(overlay).toBeHidden();
      await expect(collapse).toBeVisible();
    }
    await collapse.click();
    await page.getByRole("button", { name: "Avery Example", exact: true }).first().click();
    const detail = page.locator('[data-panel="recruiting-detail"]');
    await expect(detail).toBeVisible();
    await expect.poll(async () => Math.round((await detail.boundingBox())!.width)).toBe(
      detailWidth,
    );
    const detailBox = (await detail.boundingBox())!;
    expect(detailBox.x).toBeGreaterThanOrEqual(0);
    expect(detailBox.x + detailBox.width).toBeLessThanOrEqual(width + 1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBe(0);
    await page.screenshot({ path: testInfo.outputPath(`detail-${width}.png`), fullPage: true });
    await testInfo.attach(`detail-${width}`, {
      path: testInfo.outputPath(`detail-${width}.png`),
      contentType: "image/png",
    });
  });
}
