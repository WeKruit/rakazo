import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import {
  appGroupId,
  appRoleId,
  candidates,
  mockLiveSearchResults,
  mockRecruitingApp,
  people,
} from "./fixtures/recruiting-app-data";

for (const [locale, width] of [
  ["en", 390],
  ["zh-CN", 1440],
] as const) {
  test(`the candidate drawer reopens the submitted Drive original and reflects lost access in ${locale}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const person = candidates[0]!;
    let sourceVisible = true;
    const fixture = await mockRecruitingApp(page, {
      locale,
      sourcedCandidates: () =>
        sourceVisible ? candidates : candidates.filter((row) => row.candidateKey !== person.candidateKey),
    });
    const candidateKey = "sourced:" + person.candidateKey;
    const crmKey = `crm:${people[0]!.candidateId}`;
    const reads: string[][] = [];
    const url = "https://drive.google.com/file/d/candidate-document/view";
    const content = Buffer.from([80, 75, 3, 4, 128, 255]);
    const artifactId = "original-from-drive";
    let allowed = true;
    let removed = false;
    let matchResolved = true;
    await page.route("**/rpc/recruiting/notes/materials", async (route) => {
      const { roleId, candidateKeys } = route.request().postDataJSON().json;
      reads.push(candidateKeys);
      const items =
        roleId === appRoleId &&
        candidateKeys.length > 0 &&
        candidateKeys.every((key: string) => key === candidateKey || key === crmKey)
          ? [
              {
                sourceId: "candidate-mailbox",
                providerMessageId: "candidate-letter",
                inboxId: "candidate-inbox-record",
                candidateKey,
                receivedAt: "2026-12-01T07:00:00Z",
                subject: "Updated materials",
                category: "resume",
                currentResume: !removed,
                source: removed
                  ? {
                      kind: "removed_attachment",
                      name: "Submitted CV.pdf",
                      mimeType: "application/pdf",
                      size: content.length,
                      sha256: createHash("sha256").update(content).digest("hex"),
                    }
                  : {
                      kind: "url",
                      url,
                      driveAccess: allowed
                        ? {
                            status: "download_permitted",
                            savedCopy: {
                              artifactId,
                              name: "CV.docx",
                              mimeType:
                                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                              size: content.length,
                              sha256: createHash("sha256").update(content).digest("hex"),
                              target: { groupId: appGroupId },
                              format: "original_file",
                            },
                          }
                        : { status: "access_denied" },
                    },
              },
            ]
          : [];
      const status = items.length
        ? removed
          ? "files_removed"
          : "available"
        : matchResolved
          ? "no_archived_materials"
          : "identity_unresolved";
      await route.fulfill({ json: { json: { items, status } } });
    });
    await page.route("**/rpc/artifacts/get", async (route) => {
      expect(route.request().postDataJSON().json).toMatchObject({
        groupId: appGroupId,
        artifactId,
      });
      await route.fulfill({ json: { json: { contentBase64: content.toString("base64") } } });
    });
    const open = async (name: string) =>
      // The name button's label is "View <name>" in each locale ("查看<name>" in zh-CN).
      page.getByRole("main").getByRole("button", { name: new RegExp(`^(View |查看)${name}$`) }).first().click();
    const panel = page.getByTestId("recruiting-detail-panel");
    const resumeTab = panel.getByRole("button", {
      name: locale === "en" ? "Résumé" : "简历",
      exact: true,
    });
    await page.goto(`/app/g/${appGroupId}?view=results`);
    await open(person.name!);
    await resumeTab.first().click();
    const material = page.getByRole("region", {
      name: locale === "en" ? "Candidate-submitted materials" : "候选人提交的材料",
    });
    await expect(material.getByRole("link", { name: url })).toHaveAttribute("href", url);
    const download = page.waitForEvent("download");
    await material
      .getByRole("button", { name: locale === "en" ? "Download CV.docx" : "下载 CV.docx", exact: true })
      .last()
      .click();
    const original = await download;
    expect(original.suggestedFilename()).toBe("CV.docx");
    expect(await readFile((await original.path())!)).toEqual(content);
    expect(reads).toContainEqual([candidateKey, crmKey]);
    allowed = false;
    sourceVisible = false;
    await page.reload();
    await expect(material).toContainText(
      locale === "en" ? "Connected Drive was denied access." : "关联的云端硬盘无权访问。",
    );
    await expect(material.getByRole("button", { name: /CV\.docx/ })).toHaveCount(0);
    // The reopened drawer keeps the person the recruiter opened (selection survives a reload), so
    // its read still names both of that person's keys; the CRM key is always among them.
    expect(reads.at(-1)).toContain(crmKey);
    removed = true;
    await page.reload();
    await expect(material).toContainText("Submitted CV.pdf");
    await expect(material).toContainText(locale === "en" ? "Removed from Files" : "已从文件中移除");
    await expect(material.getByRole("button")).toHaveCount(0);
    await expect(material.getByRole("link")).toHaveCount(0);
    await panel
      .getByRole("button", { name: locale === "en" ? "Close" : "关闭", exact: true })
      .click();
    // The closing drawer still covers the list until it is gone.
    await expect(panel).toBeHidden();
    await open(candidates[1]!.name!);
    await expect(
      panel.getByRole("heading", { name: candidates[1]!.name!, exact: true }),
    ).toBeVisible();
    await resumeTab.first().click();
    await expect.poll(() => reads.at(-1)).toContain(`sourced:${candidates[1]!.candidateKey}`);
    await expect(page.getByRole("link", { name: url })).toHaveCount(0);
    const emptyText =
      locale === "en"
        ? "No email materials are filed for this candidate in this role."
        : "这位候选人在本岗位尚无已归档的邮件材料。";
    await expect(panel.getByText(emptyText)).toBeVisible();
    matchResolved = false;
    await page.reload();
    await expect(
      panel.getByText(
        locale === "en"
          ? "We couldn’t match this profile to one candidate in this role."
          : "无法确认这份档案对应本岗位的哪位候选人。",
      ),
    ).toBeVisible();
    await expect(panel.getByText(emptyText)).toHaveCount(0);
    await expect(page.getByRole("link", { name: url })).toHaveCount(0);
    expect(fixture.unknown).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test(`Results and navigation reflect saved people while the chat update is paused at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await mockRecruitingApp(page, {
      searchProgress: {
        requestId: "fixture-request",
        target: 1,
        counted: 0,
        remaining: 0,
        shortlistedCount: 1,
        verifiedAwaitingPresentation: 1,
        searchDelivery: "blocked",
        stopped: false,
      },
    });
    await page.goto(`/app/g/${appGroupId}?view=results`);
    const progress = "1 shortlisted candidates · Chat update paused";
    await expect(page.locator("p").filter({ hasText: progress })).toBeVisible();
    if (width < 768)
      await page.getByRole("button", { name: "Open navigation", exact: true }).first().click();
    const role = page.getByRole("navigation", { name: "Role conversations" });
    await expect(role.getByTestId("role-activity")).toHaveText(progress);
    expect(fixture.unknown).toEqual([]);
  });
}

function liveRoleNavigation(page: Page, width: number) {
  const open = async () => {
    if (width < 768)
      await page
        .getByRole("button", { name: /^(Open|Show) navigation$/ })
        .first()
        .click();
  };
  return {
    open,
    async read(check: () => Promise<void>) {
      await open();
      await check();
      if (width < 768) await page.getByRole("button", { name: "Close navigation" }).click();
    },
  };
}

for (const width of [390, 1440]) {
  test(`an open Results page receives saved people through the account stream at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const nav = liveRoleNavigation(page, width);
    const fixture = await mockLiveSearchResults(page);
    const roles = page.getByRole("navigation", { name: "Role conversations" });
    const firstRole = roles.getByRole("button", { name: /^Staff Platform Engineer/ });
    const otherRole = roles.getByRole("button", { name: /^Design Engineer/ });
    const main = page.getByRole("main");
    const resultProgress = main.locator("p").filter({ hasText: /\d+ shortlisted candidates/ });
    const candidate = main.getByRole("button", { name: "View Avery Example", exact: true });
    const pageUrl = `/app/g/${appGroupId}?view=results`;
    const zero = { requestId: "live-search", target: 1, counted: 0, remaining: 1, shortlistedCount: 0, stopped: false };
    const person = candidates[0]!;
    const verifiedPerson = {
      ...person,
      qualification: {
        state: "verified" as const,
        reason: "Exa confirmed the saved hard requirement.",
      },
    };
    const screenshot = async (name: string) => {
      const path = info.outputPath(`${name}.png`);
      await page.screenshot({ path });
      await info.attach(name, { path, contentType: "image/png" });
    };
    const reads = () =>
      fixture.calls.filter(
        ({ method, input }) =>
          method === "recruiting/readView" &&
          input.kind === "candidates" &&
          input.roleId === appRoleId,
      ).length;

    await page.goto(pageUrl);
    await expect(resultProgress).toHaveText("0 shortlisted candidates");
    await nav.read(() =>
      expect(firstRole.getByTestId("role-activity")).toHaveText("0 shortlisted candidates"),
    );
    await expect.poll(() => fixture.subscriberCount()).toBe(1);
    await expect.poll(reads).toBeGreaterThan(0);
    await expect(candidate).toHaveCount(0);
    fixture.writeResults([], { ...zero, sourceProgress: { started: true, sources: 3 } });
    fixture.announce();
    const sourcesOnly = "0 shortlisted candidates · Searching, 3 profiles read";
    await expect(resultProgress).toHaveText(sourcesOnly);
    await nav.read(() =>
      expect(firstRole.getByTestId("role-activity")).toHaveText(`Searching… · ${sourcesOnly}`),
    );
    await expect(candidate).toHaveCount(0);
    await screenshot("source-progress-without-a-person");

    fixture.writeResults(
      [
        {
          ...person,
          qualification: { state: "pending", reason: "C++ experience still needs a source." },
        },
      ],
      zero,
    );
    fixture.announce();
    await expect(candidate).toBeVisible();
    // Rows show the search's own grade; there is no separate verification label.
    await expect(resultProgress).toHaveText("0 shortlisted candidates");
    await nav.read(() =>
      expect(firstRole.getByTestId("role-activity")).toHaveText("0 shortlisted candidates"),
    );

    fixture.writeResults([verifiedPerson], {
      ...zero,
      remaining: 0,
      shortlistedCount: 1,
      verifiedAwaitingPresentation: 1,
      searchDelivery: "blocked",
    });
    fixture.announce();
    const verified = "1 shortlisted candidates · Chat update paused";
    await expect(resultProgress).toHaveText(verified);
    await nav.read(() => expect(firstRole.getByTestId("role-activity")).toHaveText(verified));
    await expect(candidate).toHaveCount(1);
    await screenshot("saved-result-before-chat-publication");

    const beforeReplay = reads();
    fixture.announce();
    await expect.poll(reads).toBeGreaterThan(beforeReplay);
    await expect(candidate).toHaveCount(1);
    await expect(resultProgress).toHaveText(verified);
    const beforeReload = reads();
    await page.reload();
    await expect.poll(reads).toBeGreaterThan(beforeReload);
    await expect(resultProgress).toHaveText(verified);
    await expect(candidate).toHaveCount(1);

    await nav.open();
    await otherRole.click();
    await expect(page).toHaveURL(new RegExp(`/app/g/${fixture.otherGroup.id}\\?view=results`));
    await expect(resultProgress).toHaveText("0 shortlisted candidates");
    const otherReads = () =>
      fixture.calls.filter(
        ({ method, input }) =>
          method === "recruiting/readView" &&
          input.kind === "candidates" &&
          input.threadId === fixture.otherGroup.threadId,
      ).length;
    await expect.poll(otherReads).toBeGreaterThan(0);
    await expect.poll(() => fixture.subscriberCount()).toBe(1);
    fixture.writeResults([verifiedPerson], { ...zero, counted: 1, remaining: 0, shortlistedCount: 1 });
    fixture.announce();
    await nav.read(async () => {
      await expect(firstRole.getByTestId("role-activity")).toHaveText("1 shortlisted candidates");
      await expect(otherRole.getByTestId("role-activity")).toHaveText("0 shortlisted candidates");
    });
    await expect(candidate).toHaveCount(0);
    await expect(resultProgress).toHaveText("0 shortlisted candidates");
    await screenshot("other-role-after-account-update");
    await nav.open();
    await firstRole.click();
    await expect(page).toHaveURL(new RegExp(`/app/g/${appGroupId}\\?view=results`));
    await expect(resultProgress).toHaveText("1 shortlisted candidates");
    await expect(candidate).toHaveCount(1);
    expect(fixture.unknown).toEqual([]);
  });

  test(`an offline Results page reads the saved people on account reconnect at ${width}px`, async ({
    page,
    context,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await mockLiveSearchResults(page);
    const nav = liveRoleNavigation(page, width);
    const main = page.getByRole("main");
    const progress = main.locator("p").filter({ hasText: /\d+ shortlisted candidates/ });
    await page.goto(`/app/g/${appGroupId}?view=results`);
    await expect(progress).toHaveText("0 shortlisted candidates");
    await expect(main.getByText("No candidates yet", { exact: true })).toBeVisible();
    await expect.poll(fixture.subscriberCount).toBe(1);
    const failedStream = page.waitForEvent("requestfailed", (req) =>
      req.url().includes("/rpc/spaces/subscribe"),
    );
    await context.setOffline(true);
    fixture.disconnect();
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await expect.poll(fixture.subscriberCount).toBe(0);
    await failedStream;
    fixture.writeResults(
      [
        {
          ...candidates[0]!,
          qualification: { state: "verified", reason: "The provider verified the saved criteria." },
        },
      ],
      {
        requestId: "live-search",
        target: 1,
        counted: 0,
        remaining: 0,
        shortlistedCount: 1,
        verifiedAwaitingPresentation: 1,
        searchDelivery: "blocked",
        stopped: false,
      },
    );
    await expect(progress).toHaveText("0 shortlisted candidates");
    const before = fixture.calls.length;
    await context.setOffline(false);
    await expect.poll(fixture.subscriberCount).toBe(1);
    const restored = "1 shortlisted candidates · Chat update paused";
    await nav.read(() =>
      expect(
        page.getByRole("button", { name: /^Staff Platform Engineer/ }).getByTestId("role-activity"),
      ).toHaveText(restored),
    );
    await expect(progress).toHaveText(restored);
    await expect(main.getByRole("button", { name: "View Avery Example", exact: true })).toHaveCount(1, {
      timeout: 8_000,
    });
    expect(
      fixture.calls
        .slice(before)
        .some(
          ({ method, input }) =>
            method === "recruiting/readView" &&
            input.kind === "candidates" &&
            input.roleId === appRoleId,
        ),
    ).toBe(true);
    await page.screenshot({ path: info.outputPath("results-after-offline.png") });
    expect(fixture.unknown).toEqual([]);
  });
}

test("a search needing more budget keeps the role Results open without showing money", async ({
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
        settledUsd: 3.494,
        reservedUsd: 0,
        firstStartedAt: "2026-10-23T10:40:00Z",
      },
    },
  });
  await page.goto(`/app/g/${appGroupId}?view=results`);
  const pageContent = page.getByRole("main");
  // Recruiters see the credit decision, never dollar amounts.
  // At phone width the role chat's copy of the notice is off screen; the page shows its own.
  await expect(
    pageContent.getByText(/You can raise the budget in chat/).filter({ visible: true }),
  ).toBeVisible();
  await expect(pageContent.getByText(/USD|\$\s*\d/)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await pageContent.getByRole("button", { name: "View Avery Example", exact: true }).first().click();
  await expect(
    page
      .getByTestId("recruiting-detail-panel")
      .getByRole("heading", { name: "Avery Example", exact: true }),
  ).toBeVisible();
  expect(fixture.unknown).toEqual([]);
});

test("Home and the sidebar offer only linked roles after reopening the account", async ({
  page,
}, info) => {
  await mockRecruitingApp(page, { unboundChat: true });
  await page.goto(`/app/g/${appGroupId}?view=home`);
  const picker = page.getByRole("combobox", { name: "Project", exact: true });
  for (const visit of ["first", "reopen"]) {
    if (visit === "reopen") await page.reload();
    await expect(picker.locator("option")).toHaveText(["All projects", "Staff Platform Engineer"]);
    await expect(page.getByRole("list", { name: "Recents" }).getByRole("button")).toHaveCount(1);
    const roles = page.getByRole("navigation", { name: "Role conversations" });
    await expect(
      roles.getByRole("button", { name: "Staff Platform Engineer", exact: true }),
    ).toBeVisible();
    await expect(roles.locator(".hire-role-button").filter({ hasText: "New role" })).toHaveCount(0);
  }
  await info.attach("home-role-directory", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
});

test("collapsed recruiting navigation retains destinations, unread, search and account", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await mockRecruitingApp(page);
  await page.goto(`/app/g/${appGroupId}?view=contacts`);
  await expect(
    page.getByRole("button", { name: "View Avery Example", exact: true }).first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Collapse navigation", exact: true }).click();
  const sidebar = page.getByTestId("bots-sidebar");
  await expect(sidebar).toHaveCSS("width", "64px");
  const nav = sidebar.getByRole("navigation", { name: "Recruiting workspace", exact: true });
  for (const name of ["Kruit", "Candidates", "Emails", "Interview"])
    await expect(nav.getByRole("link", { name, exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Emails", exact: true })).toHaveAttribute(
    "aria-description",
    /1 unread/,
  );
  await expect(sidebar.getByRole("button", { name: "Search", exact: true })).toBeVisible();
  await expect(sidebar.getByTestId("user-menu-trigger")).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "Across all roles", exact: true })).not.toBeVisible();
  await test.info().attach("navigation-collapsed-1440", {
    body: await page.screenshot({ path: info.outputPath("navigation-collapsed-1440.png") }),
    contentType: "image/png",
  });
  await nav.getByRole("link", { name: "Emails", exact: true }).click();
  await expect(page).toHaveURL(/\/app\?view=inbox&role=all$/);
  await sidebar.getByRole("button", { name: "Expand navigation", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "Across all roles", exact: true })).toBeVisible();
  const search = sidebar.getByRole("button", { name: "Search", exact: true });
  expect(await search.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return Array.from(button.children).every((child) => {
      const rect = child.getBoundingClientRect();
      return rect.top >= box.top && rect.bottom <= box.bottom;
    });
  })).toBe(true);
  await expect(sidebar.getByRole("button", { name: "Role directory" })).toBeVisible();
  expect(fixture.unknown).toEqual([]);
});

for (const width of [320, 1440]) {
  test(`four primary destinations retain scope and old actions at ${width}px`, async ({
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
      "Emails1+",
      "Interview",
    ]);
    await expect(nav.getByRole("link", { name: "Emails", exact: true })).toHaveAttribute(
      "aria-description",
      /saved.*mail|stored.*mail/i,
    );
    await expect(page.getByRole("button", { name: "New role", exact: true }).first()).toBeVisible();
    await nav.getByRole("link", { name: "Emails", exact: true }).click();
    await expect(page).toHaveURL(/\/app\?view=inbox&role=all$/);
    if (width < 768)
      await page
        .getByRole("button", { name: /^(Show|Open) navigation$/ })
        .first()
        .click();
    await page.getByRole("button", { name: "Across all roles", exact: true }).click();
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

test("the role chat stays beside a role along the recruiter's real clicks and reloads", async ({
  page,
}, info) => {
  // Prod 12-16: the chat was fixed for a reload after opening it, but a fresh browser, opening a role
  // from the sidebar and moving between its pages still left only the Kruit button.
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await mockRecruitingApp(page);
  const chat = page.getByRole("region", { name: "Role conversation", exact: true });
  await page.goto("/app");
  await page
    .getByRole("navigation", { name: "Role conversations", exact: true })
    .getByRole("button", { name: "Staff Platform Engineer", exact: true })
    .click();
  await expect(chat).toBeVisible();
  for (const view of ["contacts", "inbox", "interview", "results"]) {
    await page.goto(`/app/g/${appGroupId}?view=${view}`);
    await expect(chat).toBeVisible();
  }
  await page.reload();
  await expect(chat).toBeVisible();
  await page.getByRole("button", { name: "Collapse role chat", exact: true }).click();
  await expect(chat).toBeHidden();
  await page.reload();
  await expect(chat).toBeHidden();
  await expect(page.getByRole("button", { name: "Open role chat", exact: true })).toBeVisible();
  await info.attach("role-chat-default-1440", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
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
