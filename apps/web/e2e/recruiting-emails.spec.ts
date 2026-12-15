import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const width of [1440, 390])
  test(`Emails keeps sent mail and replies on one page at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await mockRecruitingApp(page);
    await page.goto("/app?view=inbox&role=all");
    const main = page.getByTestId("account-recruiting-view");
    await expect(main.getByRole("heading", { name: "Emails", exact: true })).toBeVisible();
    const tabs = main.getByRole("region", { name: "Email conversations" });
    const threads = tabs.getByRole("list", { name: "Email threads" });
    await expect(threads.getByRole("listitem").first()).toBeVisible();
    await tabs.getByRole("button", { name: "Needs your reply", exact: true }).click();
    await expect(
      tabs.getByRole("button", { name: "Needs your reply", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(() =>
        fixture.calls.some(
          (call) => call.method === "recruiting/globalInbox" && call.input.state === "needs_reply",
        ),
      )
      .toBe(true);
    // Every tab is a filter of the same thread list: Interested opens the person's thread too.
    await tabs.getByRole("button", { name: "Interested", exact: true }).click();
    await expect(threads.getByRole("listitem")).toHaveCount(1);
    await threads.getByRole("listitem").first().getByRole("button").last().click();
    const detail = page.getByRole("heading", { name: "Selected conversation" }).locator("..");
    await expect(detail.getByRole("textbox", { name: "Reply" })).toBeVisible();
    // The thread shows once: the reply box is its own sibling, never a second copy of the thread.
    await expect(page.getByTestId("email-conversation")).toHaveCount(1);
    // A reply typed in the thread goes to the thread's role with the email it answers.
    await detail.getByRole("textbox", { name: "Reply" }).fill("Thanks, Tuesday works.");
    await detail.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(detail.getByText("Confirm the email below to send it.")).toBeVisible();
    const sent = fixture.calls.find((call) => call.method === "threads/send");
    expect(sent?.input.groupId).toBe(appGroupId);
    expect(String(sent?.input.text)).toContain("Thanks, Tuesday works.");
    // People whose first email has not gone out yet have no thread; Scheduled says when it goes.
    if (width < 1000) await page.getByRole("button", { name: "Back to emails" }).click();
    await tabs.getByRole("button", { name: "Scheduled", exact: true }).click();
    await expect(threads).toBeHidden();
    await tabs.getByRole("list", { name: "Not sent yet" }).getByRole("button").click();
    await expect(page.getByText("First email not sent yet.", { exact: false })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`emails-${width}.png`), fullPage: true });
    // The old Sent emails address opens the same page.
    await page.goto("/app?view=sequence&role=all");
    await expect(
      page
        .getByTestId("account-recruiting-view")
        .getByRole("heading", { name: "Emails", exact: true }),
    ).toBeVisible();
    expect(fixture.unknown).toEqual([]);
  });

test("an empty Emails tab says what is missing", async ({ page }) => {
  const fixture = await mockRecruitingApp(page, { emptyMail: true });
  await page.goto("/app?view=inbox&role=all");
  const main = page.getByTestId("account-recruiting-view");
  await expect(main.getByText("No emails yet", { exact: true })).toBeVisible();
  await main.getByRole("button", { name: "Needs your reply", exact: true }).click();
  await expect(main.getByText("Nothing needs your reply", { exact: true })).toBeVisible();
  expect(fixture.unknown).toEqual([]);
});

test("a role's Emails page shows only that role, inside the role", async ({ page }) => {
  const fixture = await mockRecruitingApp(page);
  await page.goto(`/app/g/${appGroupId}?view=inbox`);
  const main = page.getByTestId("account-recruiting-view");
  await expect(main.getByRole("heading", { name: "Emails", exact: true })).toBeVisible();
  await expect(main.getByRole("navigation", { name: "Role context" })).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/app/g/${appGroupId}\\?view=inbox$`));
  await expect
    .poll(() =>
      fixture.calls.some(
        (call) => call.method === "recruiting/globalInbox" && typeof call.input.roleId === "string",
      ),
    )
    .toBe(true);
  // Every mail read is scoped to this role, the list and each opened thread alike.
  expect(
    fixture.calls.filter(
      (call) =>
        call.method === "recruiting/globalInbox" &&
        !call.input.roleId &&
        !(call.input.thread as { roleId?: string } | undefined)?.roleId,
    ),
  ).toHaveLength(0);
  expect(fixture.unknown).toEqual([]);
});
