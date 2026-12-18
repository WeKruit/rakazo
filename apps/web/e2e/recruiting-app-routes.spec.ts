import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { appGroupId, checkedAt, mockRecruitingApp } from "./fixtures/recruiting-app-data";

async function openRoute(page: Page, view: string) {
  await page.goto(`/app/g/${appGroupId}?view=${view}`);
  await expect(page.locator('[data-rakazo-app-state="ready"]')).toBeVisible();
  const collapse = page.getByRole("button", { name: "Collapse role chat", exact: true });
  // Reading views keep their space: the role chat starts closed and opens on request.
  if (["contacts", "shortlist"].includes(view))
    await expect(page.getByRole("button", { name: "Open role chat", exact: true })).toBeVisible();
  if (view !== "home" && (await collapse.isVisible())) await collapse.click();
  await expect(page.locator('[data-rakazo-app-state="failed"]')).toHaveCount(0);
}

for (const width of [1440, 390]) {
  test(`Kruit shows a complete template after typing and reload at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const fixture = await mockRecruitingApp(page, { kruitHandoff: true });
    const groupId = "recruiting-global-fixture";
    const threadId = "fixture-kruit-thread";
    const request = "帮我写一封面试后跟进邮件的模板";
    const template = "主题：面试后跟进\n\n您好，[候选人姓名]：\n\n感谢您参加[岗位名称]的面试。我们会在[日期]前告知后续安排。如有问题，欢迎回复。\n\n祝好，\n[招聘顾问姓名]";
    let sent = false;
    let release!: () => void;
    const submitted = new Promise<void>((resolve) => { release = resolve; });
    const messages = [
      { id: "template-request", threadId, seq: 1, role: "user", createdAt: checkedAt, blocks: [{ kind: "text", text: request }] },
      { id: "template-ack", threadId, seq: 2, role: "bot", botId: "fixture-bot", runId: "template-run", createdAt: checkedAt, blocks: [{ kind: "text", text: "模板已写好，尚未发送。" }] },
      { id: "template-answer", threadId, seq: 3, role: "bot", botId: "fixture-bot", runId: "template-run", createdAt: checkedAt, blocks: [{ kind: "text", text: template }] },
    ];
    await page.route("**/rpc/threads/get", (route) => route.request().postDataJSON().json.groupId === groupId
      ? route.fulfill({ json: { json: { threadId, groupId, groupName: "Kruit", members: [], messages: sent ? messages : [], cursor: sent ? messages.length : 0, olderCursor: null, run: null, activeRuns: [] } } })
      : route.fallback());
    await page.route("**/rpc/threads/head", (route) => route.request().postDataJSON().json.groupId === groupId
      ? route.fulfill({ json: { json: { threadId, cursor: sent ? messages.length : 0 } } }) : route.fallback());
    await page.route("**/rpc/threads/send", async (route) => {
      expect(route.request().postDataJSON().json).toMatchObject({ groupId, text: request });
      sent = true;
      await route.fulfill({ json: { json: { runId: "template-run", messageId: "template-request" } } });
      release();
    });
    await page.route("**/rpc/threads/subscribe", async (route) => {
      const input = route.request().postDataJSON().json;
      if (input.groupId !== groupId || input.cursor >= messages.length) return route.fallback();
      await submitted;
      const events = messages.filter((message) => message.seq > (input.cursor ?? 0)).map((message) => ({
        id: `template-event-${message.seq}`, spaceId: "fixture-space", threadId, seq: message.seq, createdAt: checkedAt,
        type: "thread.message.created", ...(message.runId ? { runId: message.runId } : {}),
        payload: { role: message.role, messageId: message.id, blocks: message.blocks },
      }));
      const stream = events
        .map((event) => `event: message\ndata: ${JSON.stringify({ json: event })}\n\n`)
        .join("");
      await route
        .fulfill({
          contentType: "text/event-stream",
          body: `${stream}event: done\ndata: {}\n\n`,
        })
        .catch(() => {});
    });
    const openKruit = async () => {
      await page.getByRole("button", { name: "Kruit", exact: true }).last().click();
      return page.locator("[data-stacked-conversation-panel]");
    };
    await page.goto("/app?view=inbox&role=all");
    let drawer = await openKruit();
    await drawer.getByRole("textbox", { name: "Message", exact: true }).fill(request);
    await drawer.getByRole("button", { name: "Send", exact: true }).click();
    const verifyDraft = async () => {
      await expect(drawer).toContainText("模板已写好，尚未发送。");
      const answer = drawer.locator('[data-message-id="template-answer"]');
      await expect(answer).toHaveCount(1);
      await expect(answer).toContainText(template);
      await expect(drawer.getByText("感谢您参加[岗位名称]的面试。", { exact: false })).toHaveCount(1);
      await expect(drawer).not.toContainText("Outreach");
    };
    await verifyDraft();
    await page.reload();
    if (!(await page.locator("[data-stacked-conversation-panel]").isVisible())) drawer = await openKruit();
    await verifyDraft();
    await capture(page, info, `kruit-template-reload-${width}`);
    expect(fixture.calls.filter((call) => /send|campaign|approval/i.test(call.method))).toEqual([]);
  });
}

async function capture(page: Page, testInfo: TestInfo, label: string) {
  await page.screenshot({
    path: testInfo.outputPath(`${label}.png`),
    fullPage: true,
    animations: "disabled",
  });
  await testInfo.attach(label, {
    path: testInfo.outputPath(`${label}.png`),
    contentType: "image/png",
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBe(0);
}

async function visibleSelectedDay(page: Page) {
  const days = page.getByRole("group", { name: "Choose day", exact: true });
  await expect
    .poll(() =>
      days.evaluate((element) => {
        const selected = element.querySelector('button[aria-pressed="true"]');
        if (!selected) return false;
        const row = element.getBoundingClientRect();
        const button = selected.getBoundingClientRect();
        // DOM scroll ranges round to integers while button bounds retain subpixels.
        return button.left >= row.left - 1 && button.right <= row.right + 1;
      }),
    )
    .toBe(true);
  return days.locator('button[aria-pressed="true"]');
}

async function expectNavigationLabelVisible(button: Locator) {
  await expect(button).toBeVisible();
  await expect
    .poll(() =>
      button.evaluate((element) => {
        const viewport = element.parentElement!.parentElement!;
        const bounds = viewport.getBoundingClientRect();
        const label = element.getBoundingClientRect();
        return label.left >= bounds.left - 1 && label.right <= bounds.right + 1;
      }),
    )
    .toBe(true);
}

async function checkNarrowProfileNavigation(page: Page, panel: Locator) {
  const navigation = panel.getByRole("navigation", { name: "Profile navigation", exact: true });
  await navigation.scrollIntoViewIfNeeded();
  const rows = navigation.getByTestId("profile-navigation-row");
  await expect(rows).toHaveCount(2);
  const labels = [
    ["Profile", "Résumé", "Activity", "Emails", "Interview", "Tasks", "Notes"],
    ["Assessment", "Experience", "Education", "Skills", "Research findings"],
  ];
  for (const [index, names] of labels.entries()) {
    const row = rows.nth(index);
    const left = row.getByRole("button", { name: "Scroll navigation left", exact: true });
    const right = row.getByRole("button", { name: "Scroll navigation right", exact: true });
    await expect(left).toBeVisible();
    await expect(right).toBeVisible();
    await right.click();
    const last = row.getByRole("button", { name: names.at(-1)!, exact: true });
    await expectNavigationLabelVisible(last);
    const waitForScrollEnd = async () => {
      await row.evaluate(async (element) => {
        const viewport = element.querySelector<HTMLElement>(".overflow-x-auto")!;
        let previous = viewport.scrollLeft;
        let stableSince = performance.now();
        while (performance.now() - stableSince < 100) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const current = viewport.scrollLeft;
          if (Math.abs(current - previous) > 0.1) stableSince = performance.now();
          previous = current;
        }
      });
      await expect
        .poll(() =>
          left.evaluate((button) => {
            const viewport = button.parentElement!.querySelector<HTMLElement>(".overflow-x-auto")!;
            return (button as HTMLButtonElement).disabled === viewport.scrollLeft <= 1;
          }),
        )
        .toBe(true);
    };
    // Position must settle after right navigation too, before inspecting the left edge.
    await waitForScrollEnd();
    while (await left.isEnabled()) {
      await left.click();
      await waitForScrollEnd();
    }
    const first = row.getByRole("button", { name: names[0], exact: true });
    await first.focus();
    const ancestorScrolls = () =>
      row.evaluate((element) => {
        const positions = [];
        for (let parent = element.parentElement; parent; parent = parent.parentElement)
          positions.push([parent.scrollLeft, parent.scrollTop]);
        return positions;
      });
    const before = await ancestorScrolls();
    for (const name of names.slice(1)) {
      await page.keyboard.press("Tab");
      const label = row.getByRole("button", { name, exact: true });
      await expect(label).toBeFocused();
      await expectNavigationLabelVisible(label);
      expect(await ancestorScrolls()).toEqual(before);
    }
  }
}

for (const width of [1440, 390]) {
  test(`actual recruiting app pages and detail interactions at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
    const fixture = await mockRecruitingApp(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await openRoute(page, "contacts");
      const person = page.getByRole("button", { name: "View Avery Example", exact: true }).first();
      await expect(person).toBeVisible();
      if (width === 1440) {
        const table = page.getByRole("region", { name: "Candidate table", exact: true });
        await table.evaluate((element) => {
          element.scrollLeft = element.scrollWidth;
        });
        await expect.poll(() => table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
        const action = table
          .locator("tbody tr")
          .first()
          .locator("td")
          .last()
          .getByRole("button")
          .first();
        await expect(action).toBeInViewport();
        const tableBox = await table.boundingBox();
        const actionBox = await action.boundingBox();
        expect(actionBox!.x + actionBox!.width).toBeLessThanOrEqual(tableBox!.x + tableBox!.width);
      }
      await expect(page.locator(".hire-contacts-view")).toHaveCSS("scrollbar-width", "none");
      await expect(page.locator(".candidate-viewport")).toHaveCSS("scrollbar-width", "thin");
      await capture(page, testInfo, `app-contacts-${width}`);
      const layout = page.getByRole("group", { name: "Contact layout", exact: true });
      const cards = layout.getByRole("button", { name: "Cards", exact: true });
      await cards.click();
      await expect(cards).toHaveAttribute("aria-pressed", "true");
      await capture(page, testInfo, `app-contacts-cards-${width}`);
      await layout.getByRole("button", { name: "Table", exact: true }).click();
      await person.focus();
      await page.keyboard.press("Enter");
      const panel = page.getByTestId("recruiting-detail-panel");
      await expect(
        panel.getByRole("heading", { name: "Avery Example", exact: true }),
      ).toBeVisible();
      await capture(page, testInfo, `app-profile-${width}`);
      if (width === 390) {
        await checkNarrowProfileNavigation(page, panel);
        await capture(page, testInfo, `app-profile-navigation-${width}`);
      }
      const assessment = panel.getByRole("region", { name: "Agent assessment", exact: true });
      await assessment.getByRole("button", { name: "Show all 5 criteria", exact: true }).click();
      await expect(assessment.getByText("C++ production systems", { exact: true })).toBeVisible();
      await expect(assessment.getByText("R4", { exact: true })).toBeVisible();
      await expect(
        assessment.getByText("Criterion name unavailable", { exact: true }),
      ).toBeVisible();
      await expect(assessment.getByText("R5", { exact: true })).toBeVisible();
      await expect(assessment).toContainText("deployment scale is not stated");
      await assessment.scrollIntoViewIfNeeded();
      await capture(page, testInfo, `app-criterion-evidence-${width}`);
      await panel.getByRole("button", { name: "Skills", exact: true }).click();
      const rust = panel.getByRole("button", { name: "Rust", exact: true });
      await rust.focus();
      await page.keyboard.press("Enter");
      await expect(rust).toHaveAttribute("aria-pressed", "true");
      await expect(
        panel.getByText("No evidence of production Rust use.", { exact: true }).first(),
      ).toBeVisible();
      await capture(page, testInfo, `app-skill-evidence-${width}`);
      await panel.getByRole("button", { name: "Activity", exact: true }).click();
      const activity = panel.getByRole("region", { name: "Activity", exact: true });
      const currentView = activity.getByRole("listitem").filter({ hasText: "Profile viewed" });
      await expect(currentView).toHaveCount(1);
      await expect(currentView).toContainText("Example Recruiter");
      await expect(currentView).toContainText("Staff Platform Engineer");
      await expect(currentView.locator("time")).toHaveAttribute("datetime", checkedAt);
      expect(fixture.views).toHaveLength(1);
      expect(fixture.views[0]!.viewId).toMatch(
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i,
      );
      expect(
        fixture.calls.filter((call) => call.method === "recruiting/profileActivity/recordView"),
      ).toHaveLength(1);
      await currentView.scrollIntoViewIfNeeded();
      await capture(page, testInfo, `app-profile-activity-${width}`);
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(person).toBeFocused();

      if (width === 1440) {
        await page
          .getByRole("navigation", { name: "Recruiting workspace" })
          .getByRole("link", { name: "Emails", exact: true })
          .click();
        await expect(page).toHaveURL(/view=inbox/);
        await expect(page.getByTestId("account-recruiting-view")).toBeVisible();
      }
      await openRoute(page, "inbox");
      const inbox = page.getByTestId("account-recruiting-view");
      const conversation = inbox.getByTestId("email-conversation");
      if (width === 390)
        await inbox.getByRole("button", { name: /^avery@example\.test Interview availability/ }).click();
      await expect(
        conversation.getByText("Tuesday afternoon works", { exact: false }).first(),
      ).toBeVisible();
      await capture(page, testInfo, `app-inbox-${width}`);

      await openRoute(page, "interview");
      const calendar = page.getByTestId("interview-calendar");
      await expect(calendar).toBeVisible();
      await capture(page, testInfo, `app-interview-entry-${width}`);
      await calendar.scrollIntoViewIfNeeded();
      if (width === 390) {
        const selectedDay = await visibleSelectedDay(page);
        await expect(selectedDay).toHaveText("Fri, Oct 23");
        const parentScrolls = () =>
          calendar.evaluate((element) => {
            const result = [];
            for (let parent = element.parentElement; parent; parent = parent.parentElement)
              result.push(parent.scrollTop);
            return result;
          });
        const before = await parentScrolls();
        await selectedDay.focus();
        await page.keyboard.press("End");
        await expect(await visibleSelectedDay(page)).toHaveText("Tue, Oct 27");
        expect(await parentScrolls()).toEqual(before);
        await page.keyboard.press("Home");
        await expect(await visibleSelectedDay(page)).toHaveText("Fri, Oct 23");
        expect(await parentScrolls()).toEqual(before);
      }
      const event = calendar.getByRole("button", { name: /Avery.*Platform interview/ }).first();
      await expect(event).toBeVisible();
      await expect(
        calendar.getByRole("complementary", { name: "Saved calendar events", exact: true }),
      ).toBeVisible();
      await capture(page, testInfo, `app-interview-${width}`);
      await event.click();
      const eventDetails = calendar.getByRole("complementary", {
        name: "Event details",
        exact: true,
      });
      await expect(eventDetails.getByText("Video call", { exact: true })).toBeVisible();
      if (width === 390) {
        const eventLink = eventDetails.getByRole("link", {
          name: "Open calendar event",
          exact: true,
        });
        await eventLink.scrollIntoViewIfNeeded();
        await expect(eventLink).toBeInViewport();
        await eventLink.click({ trial: true });
      }
      await capture(page, testInfo, `app-interview-details-${width}`);
      await calendar
        .getByRole("combobox", { name: "Display timezone" })
        .selectOption("America/New_York");
      await expect(calendar.getByRole("combobox", { name: "Display timezone" })).toHaveValue(
        "America/New_York",
      );
      await calendar.scrollIntoViewIfNeeded();
      if (width === 390) await visibleSelectedDay(page);
      await capture(page, testInfo, `app-interview-timezone-${width}`);

      await openRoute(page, "home");
      await expect(page.getByText("Hello, Example", { exact: false }).first()).toBeVisible();
      await expect(page.getByRole("combobox", { name: "Project", exact: true })).toBeVisible();
      await capture(page, testInfo, `app-overview-${width}`);
      expect(fixture.unknown).toEqual([]);
      expect(errors).toEqual([]);
      expect(
        fixture.calls.some((call) => call.method === "recruiting/profileActivity/recordView"),
      ).toBe(true);
      expect(fixture.calls.some((call) => /send|createEvent|followUp/.test(call.method))).toBe(
        false,
      );
    } finally {
      await testInfo.attach("fixture-diagnostics", {
        body: JSON.stringify({ unknown: fixture.unknown, calls: fixture.calls, errors }),
        contentType: "application/json",
      });
    }
  });

  test(`actual app empty inbox and calendar at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
    const fixture = await mockRecruitingApp(page, { emptyCalendar: true, emptyMail: true });
    await openRoute(page, "inbox");
    const inbox = page.getByTestId("account-recruiting-view");
    await expect(inbox.getByText("No emails yet", { exact: true })).toBeVisible();
    await capture(page, testInfo, `app-inbox-empty-${width}`);
    await openRoute(page, "interview");
    const calendar = page.getByTestId("interview-calendar");
    await expect(calendar).toBeVisible();
    await calendar.scrollIntoViewIfNeeded();
    const guidance = calendar.getByTestId("calendar-empty-guidance");
    await expect(guidance).toBeVisible();
    await expect(guidance).toContainText("Empty space does not confirm availability.");
    const guidanceBox = await guidance.boundingBox();
    const hoursBox = await calendar.getByTestId("calendar-hours").boundingBox();
    expect(guidanceBox!.y + guidanceBox!.height).toBeLessThanOrEqual(hoursBox!.y);
    await capture(page, testInfo, `app-interview-empty-${width}`);
    expect(fixture.unknown).toEqual([]);
  });
}

test("Overview drilldowns preserve the exact role and evidence tab", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockRecruitingApp(page);
  for (const [label, destination] of [
    ["Shortlisted", "shortlist"],
    ["Contacted", "sequence"],
    ["Replied", "inbox"],
    ["Interested", "contacts"],
  ]) {
    await openRoute(page, "home");
    const funnel = page.getByRole("region", { name: "Outreach funnel", exact: true });
    await funnel.getByRole("button", { name: `Inspect ${label}`, exact: true }).click();
    await funnel
      .getByRole("list", { name: "Projects", exact: true })
      .getByRole("button")
      .first()
      .click();
    await expect(page).toHaveURL(`/app/g/${appGroupId}?view=${destination}`);
  }
});

for (const width of [1440, 390]) {
  test(`actual replies, campaign and booked Overview at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
    const fixture = await mockRecruitingApp(page, { calendarStatus: "booked" });
    await openRoute(page, "inbox");
    const inbox = page.getByTestId("account-recruiting-view");
    if (width === 390)
      await inbox.getByRole("button", { name: /^avery@example\.test Interview availability/ }).click();
    await expect(
      inbox
        .getByTestId("email-conversation")
        .getByText("Interview availability", { exact: true })
        .first(),
    ).toBeVisible();
    await expect(
      inbox.getByText("Tuesday afternoon works", { exact: false }).first(),
    ).toBeVisible();
    await capture(page, testInfo, `app-inbox-observed-${width}`);
    await openRoute(page, "home");
    const bookings = page.getByRole("list", { name: "Upcoming interviews", exact: true });
    await expect(bookings.getByRole("button")).toHaveCount(1);
    await expect(bookings).toContainText("Avery · Platform interview");
    await bookings.scrollIntoViewIfNeeded();
    await capture(page, testInfo, `app-overview-recorded-booking-${width}`);
    await bookings.getByRole("button").click();
    // The booking opens its own event on the role's Interview page.
    await expect(page).toHaveURL(`/app/g/${appGroupId}?view=interview&event=event-0`);
    expect(fixture.unknown).toEqual([]);
  });
}

test("candidate detail takes the chat pane and keeps the unsent draft", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date("2026-10-23T12:00:00Z"));
  const fixture = await mockRecruitingApp(page);
  await page.goto(`/app/g/${appGroupId}?view=contacts`);
  await expect(page.locator('[data-rakazo-app-state="ready"]')).toBeVisible();
  const chat = page.getByRole("region", { name: "Role conversation", exact: true });
  const composer = chat.locator('textarea[name="chat-message"]');
  const draft = "Keep this unsent note.";
  await expect(chat).toBeHidden();
  await page.getByRole("button", { name: "Open role chat", exact: true }).click();
  await expect(composer).toBeFocused();
  await composer.fill(draft);
  await expect(page.getByRole("region", { name: "Contacts" })).toBeVisible();
  await capture(page, testInfo, "three-pane-chat");

  const panel = page.getByTestId("recruiting-detail-panel");
  const person = page.getByRole("button", { name: "View Avery Example", exact: true }).first();
  await person.click();
  await expect(panel.getByRole("heading", { name: "Avery Example", exact: true })).toBeVisible();
  await expect(chat).toBeHidden();
  await expect(page.getByRole("region", { name: "Contacts" })).toBeVisible();
  await capture(page, testInfo, "three-pane-detail");

  await panel.getByRole("button", { name: "Back", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(chat).toBeVisible();
  await expect(composer).toHaveValue(draft);

  await person.click();
  await expect(panel).toBeVisible();
  await page.getByRole("button", { name: "Open role chat", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(chat).toBeVisible();
  await expect(composer).toHaveValue(draft);

  // A reload shows the same role chat with its draft, and a chat closed before it stays closed.
  await page.reload();
  await expect(page.locator('[data-rakazo-app-state="ready"]')).toBeVisible();
  await expect(chat).toBeVisible();
  await expect(composer).toHaveValue(draft);
  await chat.getByRole("button", { name: "Collapse role chat", exact: true }).click();
  await page.reload();
  await expect(page.locator('[data-rakazo-app-state="ready"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "Open role chat", exact: true })).toBeVisible();
  await expect(chat).toBeHidden();
  expect(fixture.unknown).toEqual([]);
});

for (const inRole of [false, true]) {
  test(`attaches and reopens a local PDF in the mobile ${inRole ? "role" : "Kruit"} chat drawer`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockRecruitingApp(page, { kruitHandoff: true, roleNeedsInput: inRole });
    const { readFile } = await import("node:fs/promises");
    const { fileURLToPath } = await import("node:url");
    const file = fileURLToPath(new URL("../../../infra/acceptance/fixtures/cases/handoff-resume.pdf", import.meta.url));
    const content = await readFile(file);
    const groupId = inRole ? appGroupId : "recruiting-global-fixture";
    const uploads: Record<string, unknown>[] = [];
    const sends: Record<string, unknown>[] = [];
    await page.route("**/rpc/artifacts/create", (route) => {
      uploads.push(route.request().postDataJSON().json);
      return route.fulfill({ json: { json: { id: "mobile-attachment" } } });
    });
    await page.route("**/rpc/threads/send", (route) => {
      sends.push(route.request().postDataJSON().json);
      return route.fulfill({ json: { json: { runId: "mobile-run" } } });
    });
    await page.goto("/app?view=inbox&role=all");
    const openDrawer = async () => {
      if (inRole) {
        await page.getByRole("button", { name: "Needs your attention", exact: true }).click();
      } else await page.getByRole("button", { name: "Kruit", exact: true }).last().click();
    };
    await openDrawer();
    const drawer = page.locator("[data-stacked-conversation-panel]");
    const draft = drawer.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Read the attached résumé");
    const chooser = page.waitForEvent("filechooser");
    await drawer.getByRole("button", { name: "Attach file" }).click();
    await (await chooser).setFiles(file);
    await expect(drawer.getByText("handoff-resume.pdf", { exact: true })).toBeVisible();
    await expect(draft).toHaveValue("Read the attached résumé");
    expect(uploads).toHaveLength(0);
    await drawer.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => sends.length).toBe(1);
    expect(uploads).toEqual([expect.objectContaining({
      groupId, name: "handoff-resume.pdf", mimeType: "application/pdf", contentBase64: content.toString("base64"),
    })]);
    expect(sends[0]).toMatchObject({ groupId, text: "Read the attached résumé", artifactIds: ["mobile-attachment"] });
    await expect(drawer.getByRole("button", { name: "Remove handoff-resume.pdf" })).toHaveCount(0);
    await drawer.getByRole("button", { name: "Back", exact: true }).click();
    await page.route("**/rpc/threads/get", (route) => {
      if (route.request().postDataJSON().json.groupId !== groupId) return route.fallback();
      return route.fulfill({ json: { json: {
        groupId, threadId: "mobile-thread", cursor: 1, members: [], olderCursor: null, run: null,
        messages: [{ id: "mobile-message", seq: 1, threadId: "mobile-thread", role: "user", createdAt: checkedAt,
          blocks: [{ kind: "text", text: sends[0]!.text }, { kind: "file", artifactId: "mobile-attachment",
            name: uploads[0]!.name, mimeType: uploads[0]!.mimeType, size: content.length }] }],
      } } });
    });
    await page.route("**/rpc/artifacts/get", (route) => {
      expect(route.request().postDataJSON().json).toMatchObject({ groupId, artifactId: "mobile-attachment" });
      return route.fulfill({ json: { json: { contentBase64: uploads[0]!.contentBase64 } } });
    });
    await openDrawer();
    await drawer.getByRole("button", { name: "Preview handoff-resume.pdf" }).click();
    const viewer = page.getByRole("dialog").locator('iframe[title="handoff-resume.pdf"]');
    await expect(viewer).toBeVisible();
    const bytes = await viewer.evaluate(async (iframe: HTMLIFrameElement) =>
      Array.from(new Uint8Array(await (await fetch(iframe.src)).arrayBuffer())));
    expect(Buffer.from(bytes).equals(content)).toBe(true);
    await expect(page).toHaveURL(/view=inbox/);
  });
}

for (const entry of ["drawer", "sidebar", "new-role form", "leave"] as const) {
  test(`opens only this phone's new role in its full conversation (${entry})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const deliveredRole: { current?: { id: string; name: string } } = {};
    await mockRecruitingApp(page, { kruitHandoff: true, roleNeedsInput: true, deliveredRole });
    const home = "recruiting-global-fixture";
    const threadId = "fixture-kruit-thread";
    const title = "Synthetic Engineering Lead";
    const newGroupId = "newly-created-role";
    const card = (groupId: string, nonce: string) => ({
      kind: "role_link", title, groupId, openingRequestMessageId: "opening-" + nonce, openedFromClientNonce: nonce,
    });
    const history = { id: "old-card", role: "bot", threadId, seq: 1, createdAt: checkedAt,
      blocks: [card("old-delivery", "earlier-request")] };
    await page.route("**/rpc/threads/get", route => {
      if (route.request().postDataJSON().json.groupId !== home) return route.fallback();
      return route.fulfill({ json: { json: { groupId: home, threadId, cursor: 1, members: [],
        messages: [history], olderCursor: null, run: null, activeRuns: [] } } });
    });
    let release!: () => void;
    const deliver = new Promise<void>(resolve => { release = resolve; });
    let sent: { groupId: string; clientNonce: string } | undefined;
    await page.route(entry === "new-role form" ? "**/rpc/threads/followUp" : "**/rpc/threads/send", route => {
      sent = route.request().postDataJSON().json;
      return route.fulfill({ json: { json: entry === "new-role form" ? { ok: true } : { seq: 2, runId: null } } });
    });
    await page.route("**/rpc/threads/subscribe", async route => {
      const query = route.request().postDataJSON().json;
      if (query.groupId !== home || query.cursor >= 5) return route.fallback();
      await deliver;
      const events = [
        { messageId: "another-card", type: "thread.message.created", block: card("another-browser-role", "another-browser") },
        { messageId: "new-card", type: "thread.message.created", block: { kind: "role_link", groupId: newGroupId, title } },
        { messageId: "new-card", type: "thread.message.updated", block: card(newGroupId, sent!.clientNonce) },
      ];
      const data = events.map(({ messageId, type, block }, i) => {
          const event = { id: `receipt-${i}`, spaceId: "fixture", threadId, seq: i + 3,
            role: "bot", type, createdAt: checkedAt,
            payload: { messageId, role: "bot", blocks: [block] } };
          return `event: message\ndata: ${JSON.stringify({ json: event })}\n\n`;
        }).join("");
      await route.fulfill({ contentType: "text/event-stream", body: data + "event: done\ndata: {}\n\n" }).catch(() => {});
    });
    await page.goto(`/app/g/${appGroupId}?view=contacts`);
    let chat: Locator;
    if (entry === "sidebar" || entry === "new-role form") {
      await page.getByRole("button", { name: "Open navigation", exact: true }).first().click();
      const kruitLink = page.getByRole("link", { name: "Kruit", exact: true });
      await expect(kruitLink).toHaveAttribute("href", `/app/g/${home}?view=conversation`);
      if (entry === "new-role form") {
        await page.getByRole("button", { name: "New role", exact: true }).first().click();
        await page.getByRole("textbox", { name: "Job description" }).fill("Open a new synthetic role.");
        await page.getByRole("button", { name: "Continue", exact: true }).click();
      } else await kruitLink.click();
      chat = page.locator("main");
    } else {
      await page.getByRole("button", { name: "Kruit", exact: true }).last().click();
      chat = page.locator("[data-stacked-conversation-panel]");
    }
    await expect(chat.getByText(title, { exact: true }).first()).toBeVisible();
    if (entry !== "new-role form") {
      const input = entry === "sidebar"
        ? chat.getByRole("combobox", { name: "Message Kruit", exact: true })
        : chat.getByRole("textbox", { name: "Message", exact: true });
      await input.fill("Open a new synthetic role.");
      await chat.getByRole("button", { name: "Send", exact: true }).click();
    }
    await expect.poll(() => sent?.groupId).toBe(home);
    if (entry === "leave") {
      await chat.getByRole("button", { name: "Back", exact: true }).click();
      await expect(chat).toHaveCount(0);
    }
    deliveredRole.current = { id: newGroupId, name: title };
    release();
    if (entry === "leave") {
      await page.getByRole("button", { name: "Kruit", exact: true }).last().click();
      const cardLink = page.locator(`[data-stacked-conversation-panel] a[href="/app/g/${newGroupId}?view=conversation"]`);
      await expect(cardLink).toBeVisible();
      await expect(page).toHaveURL(/view=contacts$/);
      await cardLink.click();
    }
    await expect(page).toHaveURL(new RegExp(`/app/g/${newGroupId}\\?view=conversation$`));
    await expect(page.locator("[data-stacked-conversation-panel]")).toHaveCount(0);
    const fullConversation = page.getByRole("region", { name: "Role conversation" });
    await expect(fullConversation.getByRole("combobox", { name: "Message " + title })).toBeVisible();
    await expect(page.getByRole("button", { name: "Collapse role chat" })).toHaveCount(0);
  });
}

for (const surface of ["role", "drawer", "new-role form"] as const) {
  test(`keeps the mobile conversation visible throughout a delayed PDF send (${surface})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockRecruitingApp(page, { kruitHandoff: true, deliveredRole: {} });
    const groupId = surface === "role" ? appGroupId : "recruiting-global-fixture";
    const threadId = surface === "role" ? "fixture-thread" : "fixture-kruit-thread";
    const gates = Array.from({ length: 6 }, () => {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { release, wait };
    });
    let nonce = "";
    const name = "handoff-resume.pdf";
    const file = {
      kind: "file",
      name,
      artifactId: "persisted-pdf",
      size: 694,
      mimeType: "application/pdf",
    };
    const original = {
      id: "saved-user",
      threadId,
      seq: 1,
      role: "user",
      blocks: [file],
      createdAt: checkedAt,
    };
    let cursor = 10;
    const snap = () => ({
      threadId,
      groupId,
      cursor,
      members: [],
      messages: cursor > 10 ? [original] : [],
      queuedMessageIds: cursor === 11 ? ["saved-user"] : [],
      olderCursor: null,
      run: null,
      activeRuns: [],
    });
    await page.route("**/rpc/threads/get", (route) =>
      route.request().postDataJSON().json.groupId === groupId
        ? route.fulfill({ json: { json: snap() } })
        : route.fallback(),
    );
    await page.route("**/rpc/threads/head", (route) =>
      route.request().postDataJSON().json.groupId === groupId
        ? route.fulfill({ json: { json: { threadId, cursor } } })
        : route.fallback(),
    );
    await page.route("**/rpc/artifacts/create", async (route) => {
      await gates[0]!.wait;
      await route.fulfill({ json: { json: { id: "persisted-pdf" } } });
    });
    await page.route(
      surface === "new-role form" ? "**/rpc/threads/followUp" : "**/rpc/threads/send",
      async (route) => {
        nonce = route.request().postDataJSON().json.clientNonce;
        await gates[1]!.wait;
        await route.fulfill({
          json: { json: surface === "new-role form" ? { ok: true } : { seq: 1, runId: null } },
        });
      },
    );
    await page.route("**/rpc/threads/subscribe", async (route) => {
      const query = route.request().postDataJSON().json;
      if (query.groupId !== groupId || query.cursor >= 14) return route.fallback();
      const i = Math.max(0, query.cursor - 10);
      await gates[i + 2]!.wait;
      const events = [
        {
          type: "thread.message.created",
          payload: {
            role: "user",
            messageId: "saved-user",
            blocks: [file],
            queued: true,
            clientNonce: nonce,
          },
        },
        {
          type: "run.started",
          runId: "pdf-run",
          payload: { trigger: "user", sourceMessageId: "saved-user" },
        },
        {
          type: "thread.message.created",
          runId: "pdf-run",
          payload: {
            role: "bot",
            messageId: "reply",
            blocks: [{ kind: "text", text: "I read your PDF." }],
          },
        },
        { type: "run.completed", runId: "pdf-run", payload: {} },
      ];
      cursor = Math.max(cursor, i + 11);
      const event = {
        id: "pdf-event-" + i,
        spaceId: "fixture-space",
        threadId,
        seq: i + 11,
        createdAt: checkedAt,
        ...events[i],
      };
      await route
        .fulfill({
          contentType: "text/event-stream",
          body: `event: message\ndata: ${JSON.stringify({ json: event })}\n\nevent: done\ndata: {}\n\n`,
        })
        .catch(() => {});
    });
    const { fileURLToPath } = await import("node:url");
    const filePath = fileURLToPath(
      new URL("../../../infra/acceptance/fixtures/cases/handoff-resume.pdf", import.meta.url),
    );
    await page.goto(`/app/g/${appGroupId}?view=conversation`);
    let chat = page.locator("main");
    if (surface === "drawer") {
      await page.getByRole("button", { name: "Kruit", exact: true }).last().click();
      chat = page.locator("[data-stacked-conversation-panel]");
    }
    if (surface === "new-role form") {
      await page.getByRole("button", { name: "Open navigation", exact: true }).first().click();
      await page.getByRole("button", { name: "New role", exact: true }).first().click();
      await page.getByRole("textbox", { name: "Job description" }).fill("Open the attached role.");
    }
    const form = surface === "new-role form" ? page : chat;
    const chooser = page.waitForEvent("filechooser");
    await form
      .getByRole("button", {
        name: surface === "new-role form" ? "Attach file or screenshot" : "Attach file",
        exact: true,
      })
      .last()
      .click();
    await (await chooser).setFiles(filePath);
    await form
      .getByRole("button", { name: surface === "new-role form" ? "Continue" : "Send", exact: true })
      .last()
      .click();
    const status = chat.getByText(/^(Thinking…|Queued)$/).last();
    await expect(status).toBeVisible();
    if (surface !== "new-role form")
      await expect(chat.locator('[data-message-id^="pending:"]').getByText(name)).toBeVisible();
    gates[0]!.release();
    await expect.poll(() => Boolean(nonce)).toBe(true);
    await expect(status).toBeVisible();
    // A committed input is already in threads.get even when realtime notification is delayed.
    if (surface === "new-role form") cursor = 11;
    gates[1]!.release();
    await expect(status).toBeVisible();
    gates[2]!.release();
    await expect(chat.getByRole("button", { name: "Preview " + name, exact: true })).toBeVisible();
    await expect(status).toBeVisible();
    gates[3]!.release();
    await expect(chat.getByText("Thinking…", { exact: true }).last()).toBeVisible();
    gates[4]!.release();
    await expect(chat.getByText("I read your PDF.", { exact: true })).toBeVisible();
    gates[5]!.release();
    await expect(status).toHaveCount(0);
  });
}

for (const width of [390, 1440]) {
  test(`account Contacts opens once in the verified workspace at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await mockRecruitingApp(page);
    let releaseBootstrap!: () => void;
    let releaseFacets!: () => void;
    const bootstrap = new Promise<void>((resolve) => { releaseBootstrap = resolve; });
    const facets = new Promise<void>((resolve) => { releaseFacets = resolve; });
    const listSpaces: (string | undefined)[] = [];
    const facetSpaces: (string | undefined)[] = [];
    const inputs: { filters: { query?: string }; cursor?: string }[] = [];
    await page.route("**/rpc/bootstrap", async (route) => {
      await bootstrap;
      await route.fallback();
    });
    await page.route("**/rpc/recruiting/contacts/facets", async (route) => {
      facetSpaces.push(route.request().headers()["x-rakazo-space-id"]);
      await facets;
      await route.fulfill({ json: { json: { roles: [], statuses: [], tags: [] } } });
    });
    await page.route("**/rpc/recruiting/contacts/list", async (route) => {
      listSpaces.push(route.request().headers()["x-rakazo-space-id"]);
      inputs.push(route.request().postDataJSON().json);
      const person = {
        personKey: "test-person", noteKey: "test-person", name: "Fixture Contact", title: null,
        company: null, location: null, school: null, savedProfile: null, profileImageUrl: null,
        companyLogoUrl: null, companyWebsiteUrl: null, schoolLogoUrl: null, schoolWebsiteUrl: null,
        linkedinUrl: null, email: null, status: "saved", roles: [], tags: [], addedAt: null,
        lastContactedAt: null, lastRepliedAt: null,
      };
      await route.fulfill({ json: { json: { items: [person], total: 51, nextCursor: inputs.at(-1)?.cursor ? null : "50" } } });
    });
    try {
      await page.goto("/app?view=contacts&role=all");
      const contacts = page.getByRole("region", { name: "All contacts" });
      await expect(contacts.getByRole("status", { name: "Loading…" })).toBeVisible();
      expect(listSpaces).toEqual([]);
      expect(facetSpaces).toEqual([]);
      releaseBootstrap();
      await expect(contacts.getByText("Fixture Contact", { exact: true })).toBeVisible();
      await expect(contacts.getByRole("status", { name: "Loading…" })).toHaveCount(0);
      expect(listSpaces).toEqual(["fixture-space"]);
      // Filter choices load when the filter menu first opens.
      expect(facetSpaces).toEqual([]);
      await contacts.getByRole("button", { name: "Filter" }).click();
      await expect.poll(() => facetSpaces).toEqual(["fixture-space"]);
      releaseFacets();
      await page.keyboard.press("Escape");
      expect(listSpaces).toHaveLength(1);
      await contacts.getByRole("button", { name: "Next page" }).click();
      await expect.poll(() => inputs.at(-1)?.cursor).toBe("50");
      await contacts.getByRole("textbox", { name: "Search contacts" }).fill("Fixture");
      await expect.poll(() => inputs.at(-1)?.filters.query).toBe("Fixture");
      expect(inputs.map(({ filters, cursor }) => [filters.query, cursor])).toEqual([
        [undefined, undefined], [undefined, "50"], ["Fixture", undefined],
      ]);
      expect(facetSpaces).toHaveLength(1);
    } finally {
      releaseBootstrap();
      releaseFacets();
    }
  });
}

for (const width of [1440, 390]) {
  test(`Kruit drawer fills a suggestion without sending at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const fixture = await mockRecruitingApp(page, { kruitHandoff: true });
    const groupId = "recruiting-global-fixture";
    const threadId = "fixture-kruit-thread";
    const draft = "Which roles have interviews this week?";
    const suggestion = { messageId: "overview", runId: "run", text: draft };
    const answer = {
      id: suggestion.messageId, threadId, seq: 1, role: "bot", botId: "fixture-bot",
      runId: suggestion.runId, createdAt: checkedAt, blocks: [{ kind: "text", text: "Two roles are open." }],
    };
    const head = { threadId, cursor: 2 };
    const snapshot = {
      ...head, groupId, groupName: "Kruit", members: [], messages: [answer],
      suggestion, olderCursor: null, run: null, activeRuns: [],
    };
    for (const [method, json] of Object.entries({ get: snapshot, head })) {
      await page.route(`**/rpc/threads/${method}`, (route) =>
        route.request().postDataJSON().json.groupId === groupId
          ? route.fulfill({ json: { json } })
          : route.fallback(),
      );
    }
    const accepted: string[] = [];
    await page.route("**/rpc/threads/reportDraftFeedback", (route) => {
      const event = route.request().postDataJSON().json;
      if (event.action === "accepted" && event.messageId === suggestion.messageId)
        accepted.push(event.method);
      return route.fulfill({ json: { json: { ok: true } } });
    });
    await page.goto("/app?view=inbox&role=all");
    await page.getByRole("button", { name: "Kruit", exact: true }).last().click();
    const pane = page.locator("[data-stacked-conversation-panel]");
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    await expect(pane.getByText("Two roles are open.", { exact: true })).toBeVisible();
    await expect(input).toHaveAttribute("placeholder", draft);
    await expect(input).toHaveValue("");
    await capture(page, info, `kruit-drawer-suggestion-${width}`);
    if (width === 390) await pane.getByRole("button", { name: "Fill draft" }).click();
    else await input.press("Tab");
    await expect(input).toHaveValue(draft);
    await expect(input).toBeFocused();
    await expect.poll(() => accepted).toEqual([width === 390 ? "button" : "tab"]);
    await input.press("End");
    await input.press("!");
    await expect(input).toHaveValue(`${draft}!`);
    expect(fixture.calls.filter((call) => call.method === "threads/send")).toEqual([]);
  });
}
