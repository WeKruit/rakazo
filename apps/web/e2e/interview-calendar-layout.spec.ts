import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

test("direct role Interview opens the five-day calendar rather than legacy correspondence", async ({
  page,
}) => {
  const fixture = await mockRecruitingApp(page, { nativeScheduling: true });
  await page.goto(`/app/g/${appGroupId}?view=interview`);
  const calendar = page.getByTestId("interview-calendar");
  await expect(calendar).toBeVisible();
  await expect(calendar.locator('fieldset[aria-label="Choose day"] button')).toHaveCount(5);
  expect(fixture.unknown).toEqual([]);
});

test("an interview opens its candidate's briefing: who, why they match, brief and notes", async ({
  page,
}, info) => {
  await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
  const fixture = await mockRecruitingApp(page, { nativeScheduling: true });
  await page.goto(`/app/g/${appGroupId}?view=interview`);
  const calendar = page.getByTestId("interview-calendar");
  await calendar.locator('[data-event-id="fixture-event"]').click();
  await calendar
    .getByRole("complementary", { name: "Event details" })
    .getByRole("button", { name: "Open candidate" })
    .click();
  const panel = page.getByTestId("recruiting-detail-panel");
  await expect(panel).toBeVisible();
  await expect(page).toHaveURL(/detail=interview\./);
  await expect(panel.getByRole("heading", { name: "Why they match" })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Interview brief and notes" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Prepare interview brief" })).toBeVisible();
  await expect(panel).toContainText("Avery · Platform interview");
  await page.screenshot({ path: info.outputPath("interview-briefing.png") });
  await info.attach("interview-briefing", {
    path: info.outputPath("interview-briefing.png"),
    contentType: "image/png",
  });
  // The button acts: its request goes to the role as the recruiter's message.
  const sent = page.waitForRequest((request) => request.url().includes("/rpc/threads/send"));
  await panel.getByRole("button", { name: "Prepare interview brief" }).click();
  expect((await sent).postData()).toContain("Prepare the interview brief for");
  // This fixture serves no conversation, so the send itself is the only unanswered call.
  expect(fixture.unknown).toEqual(["threads/send"]);
});

test("an interview's time is changed or cancelled from the page through the role", async ({
  page,
}, info) => {
  await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
  const fixture = await mockRecruitingApp(page, { nativeScheduling: true });
  await page.goto(`/app/g/${appGroupId}?view=interview&event=fixture-event`);
  const details = page
    .getByTestId("interview-calendar")
    .getByRole("complementary", { name: "Event details" });
  await details.getByRole("button", { name: "Change time" }).click();
  await details.locator('input[type="datetime-local"]').fill("2026-10-26T10:00");
  await page.screenshot({ path: info.outputPath("interview-change-time.png") });
  await info.attach("interview-change-time", {
    path: info.outputPath("interview-change-time.png"),
    contentType: "image/png",
  });
  // The page writes nothing to the calendar: the request goes to the role as the recruiter's own.
  const moved = page.waitForRequest((request) => request.url().includes("/rpc/threads/send"));
  await details.getByRole("button", { name: "Ask to move" }).click();
  expect((await moved).postData()).toContain('Move the interview \\"Avery · Platform interview\\"');
  const list = page.getByRole("list", { name: "Upcoming interviews" });
  await list.getByRole("button", { name: "Cancel interview" }).click();
  const cancelled = page.waitForRequest((request) => request.url().includes("/rpc/threads/send"));
  await list.getByRole("button", { name: "Ask to cancel" }).click();
  expect((await cancelled).postData()).toContain("Delete the existing calendar event");
  expect(fixture.calls.some((call) => /create_event|update_event|delete_event/.test(call.method))).toBe(
    false,
  );
});

for (const width of [1440, 390]) {
  test(`actual global Interview keeps five-date calendar and source activity at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
    const fixture = await mockRecruitingApp(page);
    await page.goto("/app?view=interview&role=all");
    const calendar = page.getByTestId("interview-calendar");
    await expect(calendar).toBeVisible();
    // The interview list above the calendar names the interview, its role and the guests.
    const upcoming = page.getByRole("list", { name: "Upcoming interviews" });
    await expect(upcoming).toContainText("Avery platform interview");
    await expect(upcoming).toContainText("Staff Platform Engineer");
    await expect(calendar.getByRole("button", { name: "Today", exact: true })).toBeDisabled();
    await expect(calendar.locator('fieldset[aria-label="Choose day"] button')).toHaveCount(5);
    await calendar.getByLabel("Display timezone", { exact: true }).selectOption("America/New_York");
    const event = calendar.locator("[data-event-id]").first();
    await expect(event).toContainText("10:00–10:45");
    const activity = calendar.getByRole("complementary", { name: "Saved calendar events" });
    await expect(activity).toContainText("All activity");
    if (width === 1440) {
      const hours = await calendar.getByTestId("calendar-hours").boundingBox();
      const rail = await activity.boundingBox();
      expect(rail!.x).toBeGreaterThan(hours!.x + hours!.width);
      expect(Math.round(rail!.width)).toBe(300);
    }
    await page.screenshot({
      path: info.outputPath(`interview-calendar-${width}.png`),
      fullPage: true,
    });
    await info.attach(`interview-calendar-${width}`, {
      path: info.outputPath(`interview-calendar-${width}.png`),
      contentType: "image/png",
    });
    await event.click();
    await expect(calendar.getByRole("complementary", { name: "Event details" })).toContainText(
      "avery@example.test",
    );
    await calendar.getByRole("button", { name: "Close event details" }).click();
    await calendar.getByLabel("Calendar start date", { exact: true }).fill("2026-11-01");
    await expect(calendar.getByTestId("calendar-empty-guidance")).toContainText(
      "No timed events in this date range.",
    );
    await expect(activity).toContainText("No activity in this date range.");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBe(0);
    expect(fixture.calls.some((call) => /create_event|threads\/send/.test(call.method))).toBe(
      false,
    );
    expect(fixture.unknown).toEqual([]);
  });
}
