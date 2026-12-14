import { expect, test } from "@playwright/test";
import type { InternalUsageCosts, Me, UsageCosts } from "@rakazo/contracts";
import { createDb } from "../../../packages/db/src/client";
import { captureScreenshot, completeOnboarding, openUserSettings, rpc, signup } from "./helpers";

test("customer credits and verified operator model details reconcile to the same ledger", async ({
  page,
  browser,
}, testInfo) => {
  test.skip(
    !process.env.VERIFY_DATABASE || !process.env.DATABASE_URL,
    "Requires the disposable acceptance database",
  );
  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  const stamp = `${Date.now()}-${testInfo.workerIndex}`;
  const customerEmail = `usage-customer-${stamp}@example.test`;
  const operatorEmail = `usage-operator-${stamp}@wekruit.com`;
  const operatorContext = await browser.newContext();
  try {
    await signup(page, customerEmail, "password12", "Customer costs");
    await completeOnboarding(page);
    const customer = await rpc<Me>(page, "me", {});
    await prisma.usageRecord.createMany({
      data: [
        {
          spaceId: customer.spaceId,
          userId: customer.userId,
          provider: "fixture-model-vendor",
          model: "fixture-model",
          unit: "tokens",
          inputTokens: 600,
          outputTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          cacheWrite1hTokens: 0,
          reasoningTokens: 25,
          totalTokens: 900,
          costUsd: 0.25,
          costSource: "provider-reported",
          callId: `browser-model-${stamp}`,
        },
        {
          spaceId: customer.spaceId,
          userId: customer.userId,
          provider: "autumn",
          model: "research",
          unit: "credits",
          quantity: 10,
          callId: `browser-research-${stamp}`,
        },
      ],
    });
    const usage = await rpc<UsageCosts>(page, "usage/costs", {});
    expect(usage.total).toEqual({ credits: 67, pending: false });
    expect(usage.canViewInternalCosts).toBe(false);
    expect(JSON.stringify(usage)).not.toMatch(/costUsd|inputTokens|fixture-model|autumn/);
    for (const procedure of ["usage/list", "usage/summary", "usage/internalCosts"]) {
      const response = await page.request.post(`/rpc/${procedure}`, { data: { json: {} } });
      expect(response.status()).toBe(403);
    }
    const customerSettings = await openUserSettings(page, "usage");
    await expect(customerSettings.getByTestId("usage-settings")).toContainText("67");
    await expect(customerSettings.getByTestId("usage-settings")).not.toContainText(
      /tokens|cost|\$/i,
    );
    await expect(customerSettings.getByTestId("settings-nav-internal-costs")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "real-customer-credit-only");

    const operator = await operatorContext.newPage();
    await signup(operator, operatorEmail, "password12", "Operator costs");
    await completeOnboarding(operator);
    const staff = await rpc<Me>(operator, "me", {});
    const beforeVerification = await rpc<UsageCosts>(operator, "usage/costs", {});
    expect(beforeVerification.canViewInternalCosts).toBe(false);
    // Until verified it is an ordinary new account: its first screen lists the setup left to do.
    const setup = operator.getByTestId("setup-checklist");
    await expect(setup).toContainText("0 of 2 done");
    await expect(setup).toContainText("Sending address");
    await captureScreenshot(operator, testInfo, "first-run-setup");
    await setup.getByRole("button", { name: "Connect" }).click();
    await expect(operator.getByRole("dialog")).toContainText("Google Calendar");
    await operator.reload();
    // Until verified it is an ordinary new account on the free plan: each limit shows what is left.
    const freeSettings = await openUserSettings(operator, "usage");
    await expect(freeSettings.getByTestId("plan-meter")).toHaveCount(3);
    await expect(freeSettings.getByTestId("usage-plan")).toContainText("0 of 20 · 20 left");
    // Buying extra addresses is not open yet: the offer shows, its button disabled.
    await expect(freeSettings.getByRole("button", { name: "Coming soon" })).toBeDisabled();
    await captureScreenshot(operator, testInfo, "free-plan-usage");
    // The return from a purchase lands on Usage, through the redirect to the first conversation.
    await operator.goto("/app?settings=usage");
    await expect(operator.getByTestId("user-settings").getByTestId("usage-plan")).toBeVisible();
    await operator.goto("/app");
    expect(
      (await operator.request.post("/rpc/usage/internalCosts", { data: { json: {} } })).status(),
    ).toBe(403);
    await prisma.user.update({ where: { id: staff.userId }, data: { emailVerified: true } });
    const breakdown = await rpc<InternalUsageCosts>(operator, "usage/internalCosts", {});
    const account = breakdown.accounts.find((entry) => entry.userId === customer.userId);
    expect(account).toMatchObject({ credits: 67, costUsd: 0.335, priced: true, tokens: 900 });
    expect(
      account?.vendors.find((entry) => entry.vendor === "fixture-model-vendor")?.models[0],
    ).toMatchObject({
      model: "fixture-model",
      credits: 50,
      costUsd: 0.25,
      inputTokens: 600,
      outputTokens: 100,
      cacheReadTokens: 200,
      reasoningTokens: 25,
      tokens: 900,
    });
    const settings = await openUserSettings(operator);
    await expect(settings.getByTestId("settings-nav-internal-costs")).toBeVisible();
    await settings.getByTestId("settings-nav-internal-costs").click();
    const costs = settings.getByTestId("internal-costs-settings");
    await costs.getByRole("textbox", { name: "Search accounts" }).fill(customerEmail);
    const accountRow = costs.getByTestId("cost-account");
    await expect(accountRow).toHaveCount(1);
    await accountRow.locator(":scope > summary").click();
    const vendor = accountRow
      .getByTestId("cost-vendor")
      .filter({ hasText: "fixture-model-vendor" });
    await vendor.locator(":scope > summary").click();
    const model = vendor.getByTestId("cost-model");
    await model.locator(":scope > summary").click();
    await expect(model).toContainText("600");
    await expect(model).toContainText("$0.25");
    await expect(model).toContainText("Average / 1M tokens");
    await captureScreenshot(operator, testInfo, "real-operator-customer-model");
  } finally {
    await operatorContext.close();
    await prisma.$disconnect();
    await pool.end();
  }
});

test("only verified WeKruit staff open the admin view of the internal pools", async ({
  page,
  browser,
}, testInfo) => {
  test.skip(
    !process.env.VERIFY_DATABASE || !process.env.DATABASE_URL,
    "Requires the disposable acceptance database",
  );
  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  const stamp = `${Date.now()}-${testInfo.workerIndex}`;
  const operatorContext = await browser.newContext();
  const personKey = `linkedin:/in/admin-view-${stamp}`;
  const companyName = `Pool Robotics ${stamp}`;
  try {
    await signup(page, `admin-customer-${stamp}@example.test`, "password12", "Customer");
    await completeOnboarding(page);
    // The internal pools are staff-only: a customer has no admin view and every read is refused.
    for (const procedure of ["admin/poolPeople", "admin/organizations"]) {
      const response = await page.request.post(`/rpc/${procedure}`, {
        data: { json: { kind: "company" } },
      });
      expect(response.status()).toBe(403);
    }
    await page.getByTestId("user-menu-trigger").click();
    await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Admin view" })).toHaveCount(0);

    const operator = await operatorContext.newPage();
    await signup(operator, `admin-staff-${stamp}@wekruit.com`, "password12", "Staff");
    await completeOnboarding(operator);
    const staff = await rpc<Me>(operator, "me", {});
    await prisma.user.update({ where: { id: staff.userId }, data: { emailVerified: true } });
    const [company] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO recruiting_companies ("sourceId", name, industry)
      VALUES (${`org:admin-view-${stamp}`}, ${companyName}, 'Robotics')
      RETURNING id::text`;
    const [person] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO recruiting_pool_people ("personKey", profile)
      VALUES (${personKey}, ${JSON.stringify({
        headline: `Inference engineer ${stamp}`,
        experience: [{ title: "Staff engineer", company_name: companyName }],
        education: [{ school_name: "State University" }],
      })}::jsonb)
      RETURNING id::text`;
    await prisma.$executeRaw`
      INSERT INTO recruiting_pool_organizations ("personId", kind, position, "organizationId")
      VALUES (${person!.id}::uuid, 'job', 0, ${company!.id}::uuid)`;

    await operator.goto("/app");
    await operator.getByTestId("user-menu-trigger").click();
    await operator.getByRole("button", { name: "Admin view" }).click();
    const admin = operator.getByTestId("admin-page");
    await admin.getByRole("tab", { name: "Companies" }).click();
    await admin.getByRole("searchbox", { name: "Search" }).fill(companyName);
    await admin.getByRole("searchbox", { name: "Search" }).press("Enter");
    await admin.getByRole("button", { name: companyName }).click();
    await expect(admin).toContainText(`Inference engineer ${stamp}`);
    await expect(admin).toContainText("State University");
    await captureScreenshot(operator, testInfo, "admin-view-pool");
    await admin.getByRole("button", { name: "Customer view" }).click();
    await expect(operator.getByTestId("recruiting-navigation")).toBeVisible();
    await expect(admin).toHaveCount(0);
  } finally {
    await prisma.$executeRaw`DELETE FROM recruiting_pool_people WHERE "personKey" = ${personKey}`;
    await prisma.$executeRaw`DELETE FROM recruiting_companies WHERE name = ${companyName}`;
    await operatorContext.close();
    await prisma.$disconnect();
    await pool.end();
  }
});
