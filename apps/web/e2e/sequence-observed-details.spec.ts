import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const width of [1440, 390]) {
  test(`actual Sequence shows all observed campaign details at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await mockRecruitingApp(page);
    await page.route("**/rpc/recruiting/roleCampaign", (route) =>
      route.fulfill({
        json: {
          json: {
            status: "ready",
            serverId: "fixture-campaign-source",
            leads: [],
            campaign: {
              id: "fixture-campaign",
              name: "Platform outreach",
              eaccount: "recruiter@example.test",
              status: 1,
              stopOnReply: true,
              observedDetails: {
                schedules: [
                  {
                    name: "Morning window",
                    from: "09:00",
                    to: "11:00",
                    timezone: "America/Chicago",
                    days: { "1": true },
                  },
                  {
                    name: "Evening window",
                    from: "17:00",
                    to: "19:00",
                    timezone: "Europe/London",
                    days: null,
                  },
                ],
                sequences: [
                  {
                    steps: [
                      {
                        type: "email",
                        delay: 2,
                        delayUnit: "days",
                        variants: [
                          {
                            subject: "Explore the platform role",
                            body: "Synthetic initial email.",
                          },
                          {
                            subject: "Alternative introduction",
                            body: "Synthetic alternate variant.",
                          },
                        ],
                      },
                    ],
                  },
                  {
                    steps: [
                      {
                        type: "email",
                        delay: 4,
                        delayUnit: "days",
                        variants: [{ subject: "Following up", body: "Synthetic follow-up email." }],
                      },
                      null,
                    ],
                  },
                ],
              },
            },
          },
        },
      }),
    );
    await page.goto(`/app/g/${appGroupId}?view=sequence`);
    await expect(page.locator('[data-rakazo-app-state="ready"]')).toBeVisible();
    if (await page.getByRole("button", { name: "Collapse role chat", exact: true }).isVisible())
      await page.getByRole("button", { name: "Collapse role chat", exact: true }).click();
    await page.getByRole("button", { name: "Platform outreach", exact: true }).click();
    await page.locator("summary").filter({ hasText: "Sending schedule" }).click();
    for (const text of [
      "Morning window",
      "Evening window",
      "Explore the platform role",
      "Alternative introduction",
      "Following up",
      "Email step unavailable.",
    ])
      await expect(page.getByText(text, { exact: true })).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBe(0);
    await page
      .locator("summary").filter({ hasText: "Sending schedule" })
      .evaluate((element) => element.scrollIntoView({ block: "start" }));
    const path = info.outputPath(`sequence-observed-${width}.png`);
    await page.screenshot({ path, fullPage: true });
    await info.attach(`sequence-observed-${width}`, { path, contentType: "image/png" });
  });
}

test("a saved first email opens from Sequence without enrolling or sending to its recipient", async ({
  page,
}) => {
  await mockRecruitingApp(page);
  const primary = "2bf2193f-b96b-4723-a6ad-faa3e934aa12";
  const address = "ada@example.test";
  const body = "Hi Ada,\n\nWould you like to meet?\n\nNoah";
  const commands: string[] = [];
  await page.route("**/rpc/recruiting/roleCampaign", (route) =>
    route.fulfill({
      json: {
        json: {
          status: "ready",
          serverId: "fixture-campaign-source",
          stats: { sent: 1, opened: null, replied: null },
          campaign: {
            id: primary,
            name: "Platform outreach",
            eaccount: "recruiter@example.test",
            status: 1,
            stopOnReply: true,
          },
          leads: [
            {
              candidateKey: null,
              email: "ethan@example.test",
              status: 1,
              interestStatus: null,
              contactedAt: "2026-12-01T19:37:39.499Z",
            },
          ],
        },
      },
    }),
  );
  await page.route("**/rpc/recruiting/sequenceDraft", (route) => {
    const command = route.request().postDataJSON().json.command;
    commands.push(command.operation);
    return route.fulfill({
      json: {
        json: {
          roleId: command.roleId,
          roleTitle: "Platform",
          mailboxes: [],
          campaign: {
            id: primary,
            name: "Platform outreach",
            editable: false,
            status: 1,
            steps: [],
            eaccount: null,
            timezone: null,
            send_hours: null,
            recipientEmails: [{ email: address, subject: "A personal invitation", body }],
          },
        },
      },
    });
  });
  await page.goto(`/app/g/${appGroupId}?view=sequence`);
  await expect(page.getByRole("heading", { name: "Saved emails" })).toBeVisible();
  const saved = page
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: address }) });
  await expect(saved.locator("article")).not.toBeVisible();
  await saved.locator("summary").click();
  await expect(saved.getByRole("heading", { name: "A personal invitation" })).toBeVisible();
  expect(await saved.locator("p").textContent()).toBe(body);
  expect(commands.length).toBeGreaterThan(0);
  expect(commands.every((operation) => operation === "read")).toBe(true);
});
