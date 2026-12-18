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
    for (const procedure of [
      "admin/poolPeople",
      "admin/organizations",
      "admin/labelOverview",
      "admin/waitlist",
    ]) {
      const response = await page.request.post(`/rpc/${procedure}`, {
        data: { json: { kind: "company", status: "waiting" } },
      });
      expect(response.status()).toBe(403);
    }
    await page.getByTestId("user-menu-trigger").click();
    await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Admin view" })).toHaveCount(0);

    await page.goto("/app?view=admin");
    await expect(page.getByText("Only WeKruit staff can open this view")).toBeVisible();
    await expect(page.getByTestId("admin-page")).toHaveCount(0);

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
        profileImageUrl: null,
        experience: [
          {
            title: "Staff engineer",
            company_name: companyName,
            company_url: null,
            company_linkedin_url: null,
            company_logo_url: null,
            company_industry: "Robotics",
            company_size: null,
            location: null,
            start_date: "2023-01",
            end_date: null,
            is_current: true,
            description: null,
          },
        ],
        education: [
          {
            school_name: "State University",
            degree: null,
            field_of_study: null,
            school_url: null,
            school_logo_url: null,
            start_date: null,
            end_date: null,
          },
        ],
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
    expect(new URL(operator.url()).searchParams.get("org")).toBe(company!.id);
    await expect(operator.getByTestId("recruiting-navigation")).toHaveCount(0);
    await expect(admin.getByRole("checkbox")).toHaveCount(0);
    await captureScreenshot(operator, testInfo, "admin-view-pool");
    // The pool person opens in the same profile drawer as any candidate.
    await admin.getByRole("button", { name: `Inference engineer ${stamp}` }).click();
    await expect(operator.getByRole("heading", { name: "Experience" })).toBeVisible();
    expect(new URL(operator.url()).searchParams.has("detail")).toBe(false);
    await expect(operator.getByRole("tab", { name: "Activity" })).toHaveCount(0);
    await captureScreenshot(operator, testInfo, "admin-view-profile");
    await operator.getByRole("button", { name: "Close", exact: true }).click();

    // This runs with no model. Check isolation without contacting a real provider.
    const kruit = admin.getByRole("textbox", { name: "Ask Kruit" });
    await expect(kruit).toHaveValue("");
    await kruit.fill("Private directory draft");
    await expect(operator.locator("[data-stacked-conversation-panel]")).toHaveCount(0);

    // Blind labelling: a staff test role's Results people, profile only, never the search's grade.
    const thread = await prisma.thread.findFirstOrThrow({
      where: { userId: staff.userId, spaceId: staff.spaceId, botId: { not: null } },
    });
    const roleId = `label-role-${stamp}`;
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRole.create({
        data: {
          id: roleId,
          spaceId: staff.spaceId,
          userId: staff.userId,
          sourceThreadId: thread.id,
          title: `Label test role ${stamp}`,
          revision: 1,
          currentRevisionId: `${roleId}-rev`,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: `${roleId}-rev`,
          roleId,
          revision: 1,
          criteria: [
            {
              id: "serving",
              priority: "hard",
              expression: { id: "serving-atom", kind: "atom", statement: "Production LLM serving" },
              sourceRefs: [],
              definitionQuestions: [],
            },
          ],
          sourceRefs: [],
          preferences: [],
          definitionQuestions: [],
        },
      });
    });
    await prisma.run.create({
      data: {
        id: `${roleId}-run`,
        spaceId: staff.spaceId,
        botId: thread.botId!,
        threadId: thread.id,
        userId: staff.userId,
        status: "completed",
        trigger: "user",
      },
    });
    await prisma.artifact.create({
      data: {
        id: `${roleId}-artifact`,
        spaceId: staff.spaceId,
        userId: staff.userId,
        name: "rows",
        mimeType: "application/json",
        size: 1,
        hash: "a".repeat(64),
        storageKey: `${roleId}-artifact`,
      },
    });
    await prisma.externalEffect.create({
      data: {
        id: `${roleId}-page`,
        spaceId: staff.spaceId,
        runId: `${roleId}-run`,
        kind: "recruiting_rows",
        idempotencyKey: `${roleId}-page`,
        status: "completed",
        request: {},
      },
    });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId: `${roleId}-page`,
        roleId,
        roleRevisionId: `${roleId}-rev`,
        artifactId: `${roleId}-artifact`,
        artifactHash: "a".repeat(64),
        observedAt: new Date(),
        rowCount: 1,
      },
    });
    await prisma.recruitingCandidate.create({
      data: {
        roleId,
        candidateKey: personKey,
        grade: "Strong",
        sourcingName: `Label Person ${stamp}`,
      },
    });
    await prisma.recruitingCandidateOccurrence.create({
      data: {
        pageId: `${roleId}-page`,
        rowIndex: 0,
        roleId,
        candidateKey: personKey,
        name: `Label Person ${stamp}`,
        issues: [],
        reason: `Search reason ${stamp}`,
      },
    });
    await admin.getByRole("tab", { name: "Labels" }).click();
    await expect(kruit).toHaveCount(0);
    await admin
      .getByRole("listitem")
      .filter({ hasText: `Label test role ${stamp}` })
      .getByRole("button", { name: "Label" })
      .click();
    await expect(admin).toContainText("Production LLM serving");
    await expect(admin).toContainText(`Inference engineer ${stamp}`);
    await expect(admin).not.toContainText(`Search reason ${stamp}`);
    await expect(admin).not.toContainText("Strong");
    await admin.getByRole("radio", { name: /^A/ }).click();
    await admin.getByRole("textbox", { name: "Reason" }).fill("Owns serving latency work");
    await captureScreenshot(operator, testInfo, "admin-view-labels");
    await admin.getByRole("button", { name: "Save and next" }).click();
    await expect(admin).toContainText("1 labelled");
    const [label] = await prisma.$queryRaw<{ grade: string }[]>`
      SELECT l.grade FROM recruiting_labels l JOIN recruiting_label_sets s ON s.id = l."setId"
      WHERE s."roleId" = ${roleId}`;
    expect(label?.grade).toBe("A");

    // Waitlist: staff approve a person who asked for an account.
    const waiting = `waiting-${stamp}@example.test`;
    await prisma.$executeRaw`INSERT INTO signup_waitlist (email) VALUES (${waiting})`;
    await admin.getByRole("tab", { name: "Waitlist" }).click();
    await admin.getByRole("button", { name: `Approve ${waiting}` }).click();
    await expect(admin).toContainText(`Approved ${waiting}`);
    await captureScreenshot(operator, testInfo, "admin-view-waitlist");
    const [approved] = await prisma.$queryRaw<{ approved: boolean }[]>`
      SELECT "approvedAt" IS NOT NULL AS approved FROM signup_waitlist WHERE email = ${waiting}`;
    expect(approved?.approved).toBe(true);
    await admin.getByRole("button", { name: "Customer view" }).click();
    await expect(operator.getByTestId("recruiting-navigation")).toBeVisible();
    await expect(admin).toHaveCount(0);
    await expect(operator.getByText("Private directory draft")).toHaveCount(0);
  } finally {
    await prisma.$executeRaw`DELETE FROM recruiting_roles WHERE id = ${`label-role-${stamp}`}`;
    await prisma.$executeRaw`DELETE FROM recruiting_pool_people WHERE "personKey" = ${personKey}`;
    await prisma.$executeRaw`DELETE FROM recruiting_companies WHERE name = ${companyName}`;
    await prisma.$executeRaw`DELETE FROM signup_waitlist WHERE email = ${`waiting-${stamp}@example.test`}`;
    await operatorContext.close();
    await prisma.$disconnect();
    await pool.end();
  }
});
