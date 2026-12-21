import { expect, test } from "@playwright/test";
import { recruitingChatFixture } from "./fixtures/recruiting-chat";
import { captureScreenshot } from "./helpers";

const fixture = "/e2e/fixtures/live-work.html";
const viewports = [
  { name: "desktop-1440x900", width: 1440, height: 900 },
  { name: "mobile-390x844", width: 390, height: 844 },
];

test("a running turn reveals its steps on demand, then folds", async ({ page }, testInfo) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto(`${fixture}?phase=live`);
    const live = page.getByTestId("live-work");
    await expect(live.getByRole("status")).toContainText("Searching candidates…");
    await expect(live.getByText("Reviewing the role")).toBeHidden();
    await live.locator("summary").click();
    await expect(live.getByText("Reviewing the role")).toBeVisible();
    await expect(live.getByText("Reviewing candidates")).toBeVisible();
    await expect(live.getByTestId("tool-step-elapsed")).toHaveText(["1s", "17s", "9s"]);
    await expect(page.locator("body")).not.toContainText(/autumn|mcp|recruiting_/i);
    await captureScreenshot(page, testInfo, `live-work-running-${viewport.name}`);

    await page.goto(`${fixture}?phase=done`);
    const summary = page.getByTestId("work-summary");
    await expect(summary.locator("summary")).toHaveText("Worked for 1m 12s · Searched candidates");
    await expect(summary.getByText("Reviewing candidates")).toBeHidden();
    await captureScreenshot(page, testInfo, `live-work-done-${viewport.name}`);
    await summary.locator("summary").click();
    await expect(summary.getByText("Reviewing candidates")).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/autumn|mcp|recruiting_/i);
    await captureScreenshot(page, testInfo, `live-work-expanded-${viewport.name}`);
  }
});

test("work handed to a teammate shows as one entry named for its purpose", async ({
  page,
}, testInfo) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto(`${fixture}?phase=live&stage=1`);
    const live = page.getByTestId("live-work");
    const stage = live.getByTestId("work-stage");
    await expect(stage.locator("summary")).toContainText("Finding candidates");
    await expect(stage).toHaveAttribute("data-running", "true");
    await expect(stage).toContainText("Searching candidates");
    await expect(stage).toContainText("Reviewing candidates");
    await expect(live).toContainText("Reviewing the role");
    await expect(page.locator("body")).not.toContainText(/autumn|mcp|recruiting_|sourcer|bot-2/i);
    await captureScreenshot(page, testInfo, `work-stage-running-${viewport.name}`);

    await page.goto(`${fixture}?phase=done&stage=1`);
    const summary = page.getByTestId("work-summary");
    await summary.locator("summary").first().click();
    const done = summary.getByTestId("work-stage");
    await expect(done).not.toHaveAttribute("data-running");
    await expect(done.getByText("Reviewing candidates")).toBeHidden();
    await done.locator("summary").click();
    await expect(done.getByText("Reviewing candidates")).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/autumn|mcp|recruiting_|sourcer|bot-2/i);
    await captureScreenshot(page, testInfo, `work-stage-done-${viewport.name}`);
  }
});

test("specialist work stays compact and folds to a safe result", async ({ page }, testInfo) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto(`${fixture}?phase=live&specialist=1`);
    await expect(page.getByTestId("specialist-work")).toHaveText(/A specialist is working…/);
    await expect(page.getByTestId("specialist-work")).not.toHaveRole("button");
    await captureScreenshot(page, testInfo, `specialist-working-${viewport.name}`);
    await page.goto(`${fixture}?phase=done&specialist=1`);
    await expect(page.getByTestId("specialist-work")).toContainText("Specialist finished");
    await expect(page.locator("body")).not.toContainText(/autumn|mcp|recruiting_/i);
    await captureScreenshot(page, testInfo, `specialist-finished-${viewport.name}`);
  }
});

test("safe thinking and recovery states keep prior steps available", async ({ page }, testInfo) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    for (const [phase, label] of [
      ["thinking", "Reviewing the search"],
      ["retrying", "Trying again…"],
      ["compacting", "Reviewing context…"],
    ]) {
      await page.goto(`${fixture}?state=${phase}`);
      await expect(page.getByTestId("live-work").getByRole("status")).toContainText(label!);
      await page.getByTestId("live-work").locator("summary").click();
      await expect(page.getByTestId("tool-rows").getByText("Reviewing the role")).toBeVisible();
      await expect(page.locator("body")).not.toContainText(/autumn|mcp|recruiting_/i);
      await captureScreenshot(page, testInfo, `work-${phase}-${viewport.name}`);
    }
  }
});

test("recruiter role route shows one assistant with safe specialist and thinking state", async ({
  page,
}, testInfo) => {
  await recruitingChatFixture(page, { running: true, workState: "thinking" });
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto("/app/g/group-fixture");
    const transcript = page.getByTestId("transcript");
    await expect(transcript.getByTestId("specialist-work")).toContainText(
      "A specialist is working…",
    );
    await expect(transcript.getByTestId("live-work")).toContainText("Reviewing the search");
    await expect(transcript).not.toContainText(
      /Internal worker|private task|internal-specialist|Recruiting role/,
    );
    await expect(transcript.getByTestId("run-trace")).toHaveCount(0);
    await captureScreenshot(page, testInfo, `recruiter-work-route-${viewport.name}`);
  }
});

test("step outcomes show audited business counts and failures", async ({ page }, testInfo) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto(`${fixture}?outcomes=1`);
    const live = page.getByTestId("live-work");
    await expect(live.locator("summary")).toContainText("Step failed");
    await live.locator("summary").click();
    await expect(live.getByText("3 people with email", { exact: false })).toBeVisible();
    await expect(live.getByTestId("tool-rows").getByText("Step failed")).toBeVisible();
    await expect(page.getByTestId("tool-rows").locator(".text-warning").first()).toHaveText("!");
    await expect(page.locator("body")).not.toContainText(/autumn|mcp|recruiting_/i);
    await captureScreenshot(page, testInfo, `work-outcomes-${viewport.name}`);
  }
});

test("a search past a minute offers an email when it is done", async ({ page }, testInfo) => {
  const fixture = await recruitingChatFixture(page, { running: true, longSearch: true });
  await page.goto("/app/g/group-fixture");
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText("Still searching. Email you when it's done?");
  await captureScreenshot(page, testInfo, "long-search-offer");
  await transcript.getByRole("button", { name: "Always email me" }).click();
  await expect(transcript).toContainText("We'll email you when it's done.");
  expect(fixture.calls).toContainEqual(
    expect.objectContaining({
      procedure: "recruiting/chooseLongSearch",
      input: expect.objectContaining({ choice: "email", remember: true }),
    }),
  );
  await captureScreenshot(page, testInfo, "long-search-email-chosen");
});
