import { expect, test } from "@playwright/test";
import { appGroupId, appRoleId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const width of [390, 1440]) {
  test(`Results and navigation show verified people awaiting delivery at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await mockRecruitingApp(page, {
      searchProgress: {
        requestId: "fixture-request",
        target: 1,
        counted: 0,
        remaining: 1,
        verifiedAwaitingPresentation: 1,
        searchDelivery: "blocked",
        stopped: false,
      },
    });
    await page.goto(`/app/g/${appGroupId}?view=results`);
    const progress = "1 / 1 verified · 0 shared · Delivery paused";
    await expect(page.locator("p").filter({ hasText: progress })).toBeVisible();
    if (width < 768)
      await page.getByRole("button", { name: "Open navigation", exact: true }).first().click();
    const role = page.getByRole("navigation", { name: "Role conversations" });
    await expect(role.getByTestId("role-activity")).toHaveText(progress);
    expect(fixture.unknown).toEqual([]);
  });
}

for (const source of ["native", "crm"]) {
  test(`search sequence deep link selects the exact ${source} campaign`, async ({ page }) => {
    const fixture = await mockRecruitingApp(page, { multipleCampaigns: true });
    const query = new URLSearchParams({ view: "sequence", campaign: "fixture-second-campaign" });
    if (source === "native") query.set("campaignServer", "fixture-campaign-source");
    await page.goto(`/app/g/${appGroupId}?${query}`);
    await expect(
      page.getByRole("heading", { name: "Platform follow-up", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Sequences", exact: true })).toBeVisible();
    expect(fixture.unknown).toEqual([]);
  });
}

test("a search needing more budget keeps the role Results open and shows the cost of the current request", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await mockRecruitingApp(page, {
    searchProgress: {
      requestId: "original-search",
      target: 4,
      counted: 2,
      remaining: 2,
      stopped: false,
      limit: "request_budget",
      searchBudget: {
        approvedTotalUsd: 3.5,
        defaultWaveMaxUsd: 2,
        settledUsd: 3.494,
        reservedUsd: 0,
        firstStartedAt: "2026-10-23T10:40:00Z",
      },
    },
  });
  await page.goto(`/app/g/${appGroupId}?view=results`);
  const pageContent = page.getByRole("main");
  await expect(pageContent.getByText(/Spent USD\s*3\.494 · Reserved USD\s*0\.00/)).toBeVisible();
  await expect(pageContent.getByText(/Approved for this request USD\s*3\.50/)).toBeVisible();
  await expect(pageContent.getByText(/You can raise the budget in chat/)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await pageContent.getByRole("button", { name: "Avery Example", exact: true }).first().click();
  await expect(
    page
      .getByTestId("recruiting-detail-panel")
      .getByRole("heading", { name: "Avery Example", exact: true }),
  ).toBeVisible();
  expect(fixture.unknown).toEqual([]);
});

test("collapsed recruiting navigation retains destinations, unread, search and account", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await mockRecruitingApp(page);
  await page.goto(`/app/g/${appGroupId}?view=contacts`);
  await expect(
    page.getByRole("button", { name: "Avery Example", exact: true }).first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Collapse navigation", exact: true }).click();
  const sidebar = page.getByTestId("bots-sidebar");
  await expect(sidebar).toHaveCSS("width", "64px");
  const nav = sidebar.getByRole("navigation", { name: "Recruiting workspace", exact: true });
  for (const name of ["Kruit", "Candidates", "Sequence", "Inbox", "Interview"])
    await expect(nav.getByRole("link", { name, exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Inbox", exact: true })).toHaveAttribute(
    "aria-description",
    /1 unread/,
  );
  await expect(sidebar.getByRole("button", { name: "Search", exact: true })).toBeVisible();
  await expect(sidebar.getByTestId("user-menu-trigger")).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "All roles", exact: true })).not.toBeVisible();
  await test.info().attach("navigation-collapsed-1440", {
    body: await page.screenshot({ path: info.outputPath("navigation-collapsed-1440.png") }),
    contentType: "image/png",
  });
  await nav.getByRole("link", { name: "Inbox", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/app\\?view=inbox&role=${appRoleId}$`));
  await sidebar.getByRole("button", { name: "Expand navigation", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "All roles", exact: true })).toBeVisible();
  expect(fixture.unknown).toEqual([]);
});

for (const width of [320, 1440]) {
  test(`five primary destinations retain scope and old actions at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await mockRecruitingApp(page);
    for (const path of ["mcp/servers/list", "mcp/assignments/all"])
      await page.route(`**/rpc/${path}`, (route) => route.fulfill({ json: { json: [] } }));
    await page.goto(`/app/g/${appGroupId}?view=contacts`);
    await expect(page.getByRole("heading", { name: "Candidates", exact: true })).toBeVisible();
    if (width < 768)
      await page.getByRole("button", { name: "Open navigation", exact: true }).first().click();
    const nav = page.getByRole("navigation", { name: "Recruiting workspace", exact: true });
    await expect(nav.getByRole("link")).toHaveText([
      "Kruit",
      "Candidates",
      "Sequence",
      "Inbox1+",
      "Interview",
    ]);
    await expect(nav.getByRole("link", { name: "Inbox", exact: true })).toHaveAttribute(
      "aria-description",
      /saved.*mail|stored.*mail/i,
    );
    await expect(page.getByRole("button", { name: "New role", exact: true }).first()).toBeVisible();
    await nav.getByRole("link", { name: "Inbox", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/app\\?view=inbox&role=${appRoleId}$`));
    if (width < 768)
      await page
        .getByRole("button", { name: /^(Show|Open) navigation$/ })
        .first()
        .click();
    await page.getByRole("button", { name: "All roles", exact: true }).click();
    await expect(page).toHaveURL(/\/app\?view=inbox&role=all$/);
    if (width < 768)
      await page
        .getByRole("button", { name: /^(Show|Open) navigation$/ })
        .first()
        .click();
    await test.info().attach(`navigation-${width}`, {
      body: await page.screenshot({ path: info.outputPath(`navigation-${width}.png`) }),
      contentType: "image/png",
    });
    await page.getByTestId("user-menu-trigger").click();
    await expect(page.getByRole("button", { name: "Integrations", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Integrations", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(fixture.unknown).toEqual([]);
  });
}

test("Work and Role details preserve the original actions on a compact screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await mockRecruitingApp(page);
  for (const path of ["mcp/servers/list", "mcp/assignments/all"])
    await page.route(`**/rpc/${path}`, (route) => route.fulfill({ json: { json: [] } }));
  await page.goto(`/app/g/${appGroupId}?view=conversation`);
  await page.getByRole("button", { name: "Work", exact: true }).click();
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(page).toHaveURL(/\/app\?view=tasks&role=all$/);
  await page.getByRole("link", { name: "Routines", exact: true }).click();
  await expect(page).toHaveURL(/view=routines/);
  await page.goto(`/app/g/${appGroupId}?view=contacts`);
  await page.getByRole("button", { name: "Open role chat", exact: true }).click();
  const close = page.getByRole("button", { name: "Collapse role chat", exact: true });
  await expect(close).toBeVisible();
  await close.click();
  await expect(close).not.toBeVisible();
  await page
    .getByRole("region", { name: "Recruiting", exact: true })
    .getByRole("button", { name: "Role details", exact: true })
    .click();
  await expect(page.getByRole("link", { name: "Job brief", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Client feedback", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Job brief", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/app/g/${appGroupId}\\?view=brief$`));
  expect(fixture.unknown).toEqual([]);
});

test("a role whose team is working shows it in the role list", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await mockRecruitingApp(page, { workingRole: true });
  await page.goto(`/app/g/${appGroupId}?view=contacts`);
  const roles = page.getByRole("navigation", { name: "Role conversations", exact: true });
  await expect(roles.getByTestId("role-working")).toHaveCount(1);
  await expect(roles.getByTestId("role-working")).toHaveAttribute("title", "Working…");
  await test.info().attach("role-working-1440", {
    body: await page.screenshot({ path: info.outputPath("role-working-1440.png") }),
    contentType: "image/png",
  });
  expect(fixture.unknown).toEqual([]);
});

test("work Kruit handed to a role links back to where it was asked", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await mockRecruitingApp(page, { kruitHandoff: true });
  await page.goto(`/app/g/${appGroupId}?view=conversation`);
  const handoff = page.getByRole("link", { name: "Message from Kruit", exact: true });
  await expect(handoff).toBeVisible();
  await expect(handoff).toHaveAttribute(
    "href",
    "/app/g/recruiting-global-fixture?m=fixture-kruit-echo",
  );
  // The brief itself and the team's member names stay out of the recruiter's view.
  await expect(page.getByText("Goal: find five more platform engineers.")).toHaveCount(0);
  await test.info().attach("kruit-handoff-1440", {
    body: await page.screenshot({ path: info.outputPath("kruit-handoff-1440.png") }),
    contentType: "image/png",
  });
  expect(fixture.unknown).toEqual([]);
});
