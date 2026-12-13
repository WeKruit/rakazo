import { expect, test } from "@playwright/test";
import { appGroupId, crmTarget, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const width of [1440, 390, 320])
  test(`Sent emails lists people, not email batches, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await mockRecruitingApp(page, { multipleCampaigns: true });
    await page.goto("/app?view=sequence&role=all");
    const main = page.getByTestId("account-sequences");
    await expect(main).toBeVisible();
    await expect(main.getByRole("heading", { name: "Sent emails", exact: true })).toBeVisible();
    await expect(main.getByRole("combobox", { name: "Date range" })).toHaveCount(0);
    const people = main.getByRole("region", { name: "People emailed" });
    // One count source: the tiles count the same people the table lists.
    await expect(people.locator("dt")).toHaveText(["Emailed", "Waiting to send", "Replied"]);
    await expect(people.locator("dd")).toHaveText(["1", "1", "1"]);
    await expect(people.getByRole("columnheader")).toHaveText([
      "Person",
      "Role",
      "Last email",
      "Next email",
      "Status",
    ]);
    await expect(people.getByRole("row", { name: /Ada Lovelace/ })).toContainText("Replied");
    await expect(people.getByRole("row", { name: /grace@example\.com/ })).toContainText(
      "Waiting to send",
    );
    // Recruiters send messages; the email batches behind them are not shown.
    await expect(main.getByRole("region", { name: "Emails by role" })).toHaveCount(0);
    await expect(main.getByRole("link", { name: "Platform outreach", exact: true })).toHaveCount(0);
    await expect(main.getByText(/email batch/i)).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath(`global-sequences-${width}.png`),
      fullPage: true,
    });
    await page.goto("/app?view=sequence&role=all");
    await expect(
      page.getByTestId("account-sequences").getByRole("button", { name: "New sequence" }),
    ).toHaveCount(0);
    expect(fixture.unknown).toEqual([]);
  });

test("a role keeps saved CRM sequences when live campaign access is unavailable", async ({
  page,
}) => {
  const fixture = await mockRecruitingApp(page, { multipleCampaigns: true });
  await page.route("**/rpc/recruiting/roleCampaign", (route) =>
    route.fulfill({
      json: { json: { status: "unavailable", serverId: null, campaign: null, leads: [] } },
    }),
  );
  await page.goto(`/app/g/${appGroupId}?view=sequence`);
  const sequence = page.getByRole("region", { name: "Emails", exact: true });
  await expect(sequence.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
  await expect(
    sequence.getByRole("button", { name: "Platform outreach", exact: true }),
  ).toBeVisible();
  await sequence.getByRole("button", { name: "Load more", exact: true }).click();
  await expect(
    sequence.getByRole("button", { name: "Platform follow-up", exact: true }),
  ).toBeVisible();
  await expect(
    sequence.getByText("Could not read these emails. Try refreshing.", { exact: true }),
  ).toHaveCount(0);
  await expect(sequence.getByRole("button", { name: "Draft emails", exact: true })).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("saved-sequence-without-live-access.png"),
    fullPage: true,
  });
  expect(fixture.unknown).toEqual([]);
});

for (const selected of ["fixture-campaign", "fixture-second-campaign"]) {
  test(`saved CRM deep link renders selected contacts and switches safely: ${selected}`, async ({
    page,
  }) => {
    await mockRecruitingApp(page, { multipleCampaigns: true });
    const ids = ["fixture-campaign", "fixture-second-campaign"];
    const names = ["Platform outreach", "Platform follow-up"];
    const requests: Record<string, unknown>[] = [];
    const at = "2026-10-25T00:00:00Z";
    await page.route("**/rpc/recruiting/accountView", (route) =>
      route.fulfill({
        json: {
          json: {
            roles: [
              {
                id: "fixture-role",
                title: "Staff Platform Engineer",
                threadId: "fixture-thread",
                groupId: appGroupId,
                stage: "outreach",
              },
            ],
            items: ids.map((id, index) => ({
              roleId: "fixture-role",
              campaigns: [
                {
                  status: "ready",
                  sourceKind: "crm",
                  serverId: crmTarget.mcpServerId,
                  campaign: {
                    id,
                    name: names[index],
                    status: 2,
                    eaccount: null,
                    stopOnReply: null,
                  },
                  leads: [],
                  leadsComplete: false,
                },
              ],
            })),
            total: 2,
            nextCursor: null,
          },
        },
      }),
    );
    let liveRequests = 0;
    await page.route("**/rpc/recruiting/roleCampaign", (route) => {
      liveRequests++;
      return route.fulfill({
        json: { json: { status: "unavailable", serverId: null, campaign: null, leads: [] } },
      });
    });
    await page.route("**/rpc/recruiting/crmData", async (route) => {
      const input = route.request().postDataJSON().json;
      if (!["roleCampaigns", "campaignLeads"].includes(input.operation)) return route.fallback();
      requests.push(input);
      expect(input).toMatchObject({
        serverId: crmTarget.mcpServerId,
        serverRevision: crmTarget.serverRevision,
        organizationId: crmTarget.organizationId,
      });
      const base = {
        operation: input.operation,
        source: {
          serverId: crmTarget.mcpServerId,
          serverRevision: crmTarget.serverRevision,
          organizationId: crmTarget.organizationId,
          name: "CRM",
        },
        checkedAt: at,
        offset: Number(input.offset ?? input.cursor ?? 0),
        nextOffset: null,
      };
      if (input.operation === "roleCampaigns") {
        const index = input.campaignId ? ids.indexOf(input.campaignId) : base.offset ? 1 : 0;
        return route.fulfill({
          json: {
            json: {
              ...base,
              scope: "stored_role_campaigns",
              crmRoleId: crmTarget.crmRoleId,
              nextOffset: input.campaignId || base.offset ? null : 25,
              items:
                index < 0 ? [] : [{ id: ids[index], name: names[index], status: 2, syncedAt: at }],
            },
          },
        });
      }
      const second = input.campaignId === ids[1];
      const next = base.offset > 0;
      return route.fulfill({
        json: {
          json: {
            ...base,
            campaignId: input.campaignId,
            nextOffset: !second && !next ? 25 : null,
            items: [
              {
                id: next ? "private-lead-2" : "private-lead-1",
                candidateId: null,
                person: {
                  name: second ? "Saved Zoe" : next ? "Saved Blake" : "Saved Avery",
                  email: second ? "zoe@example.test" : "avery@example.test",
                  profileImageUrl: null,
                },
                status: next ? -1 : 1,
                interestStatus: second ? null : 1,
                openCount: 2,
                replyCount: 1,
                lastContactAt: at,
                lastReplyAt: at,
                syncedAt: at,
              },
              ...(!second && !next
                ? [
                    {
                      id: "private-lead-unreported",
                      candidateId: null,
                      person: null,
                      status: 2,
                      interestStatus: null,
                      openCount: null,
                      replyCount: null,
                      lastContactAt: null,
                      lastReplyAt: null,
                      syncedAt: at,
                    },
                  ]
                : []),
            ],
          },
        },
      });
    });
    await page.goto(`/app/g/${appGroupId}?view=sequence&campaign=${selected}`);
    const sequence = page.getByRole("region", { name: "Emails", exact: true });
    await expect(
      sequence.getByRole("heading", { name: names[ids.indexOf(selected)], exact: true }),
    ).toBeVisible();
    const contacts = sequence.getByRole("region", { name: "Contacts", exact: true });
    await expect(
      contacts.getByText(selected === ids[1] ? "Saved Zoe" : "Saved Avery", { exact: true }),
    ).toBeVisible();
    await expect(
      sequence.getByText("Choose a batch of emails to see who got them.", { exact: true }),
    ).toHaveCount(0);
    await expect(
      sequence.getByRole("button", { name: "View emails", exact: true }),
    ).toBeDisabled();
    await expect(contacts).not.toContainText("private-lead");
    expect(liveRequests).toBe(0);
    if (selected === ids[0]) {
      await expect(contacts.getByText("Not reported", { exact: true })).toBeVisible();
      await contacts.getByRole("button", { name: "Load more", exact: true }).click();
      await expect(contacts.getByText("Saved Blake", { exact: true })).toBeVisible();
      await expect(
        sequence
          .getByRole("button", { name: "Bounced", exact: true })
          .locator("../..")
          .locator("dd"),
      ).toContainText("1");
    } else {
      await expect(
        sequence
          .getByRole("button", { name: "Interested", exact: true })
          .locator("../..")
          .locator("dd"),
      ).toContainText("Not reported");
      await sequence.getByRole("combobox", { name: "Email batch", exact: true }).selectOption(ids[0]);
      await expect(sequence.getByRole("heading", { name: names[0], exact: true })).toBeVisible();
      await expect(contacts.getByText("Saved Avery", { exact: true })).toBeVisible();
      await expect(contacts.getByText("Saved Zoe", { exact: true })).toHaveCount(0);
    }
    await page.screenshot({
      path: test.info().outputPath(`saved-sequence-detail-${selected}.png`),
      fullPage: true,
    });
    const drafts = page.locator("summary").filter({ hasText: "Outreach drafts" });
    await drafts.click();
    await expect.poll(() => liveRequests).toBe(1);
    await drafts.click();
    await expect(drafts.locator("..")).not.toHaveAttribute("open", "");
    const before = requests.filter((request) => request.operation === "campaignLeads").length;
    await page.goto(`/app/g/${appGroupId}?view=sequence&campaign=not-authorized`);
    await expect(
      page.getByText("These emails are not saved for this role.", { exact: true }),
    ).toBeVisible();
    expect(requests.filter((request) => request.operation === "campaignLeads").length).toBe(before);
    expect(liveRequests).toBe(1);
    await expect(page.getByText("Saved Zoe", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Saved Avery", { exact: true })).toHaveCount(0);
  });
}

test("closing Outreach drafts keeps the unsaved editor while another thread cannot see it", async ({
  page,
}) => {
  const fixture = await mockRecruitingApp(page, { sequenceDraft: true });
  await page.goto(`/app/g/${appGroupId}?view=sequence`);
  await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
  const summary = page.locator("summary").filter({ hasText: "Outreach drafts" });
  const panel = summary.locator("..");
  await expect(panel).not.toHaveAttribute("open", "");
  expect(fixture.calls.filter((call) => call.method === "artifacts/get")).toHaveLength(0);
  expect(fixture.calls.filter((call) => call.method === "recruiting/roleCampaign")).toHaveLength(1);
  await summary.click();
  const body = panel.locator('textarea[aria-label="Message"]');
  await expect(body).toHaveValue("Original saved draft");
  await body.fill("Unsaved text must survive collapsing this panel");
  const reads = fixture.calls.filter((call) => call.method === "artifacts/get").length;
  await summary.click();
  await expect(panel).not.toHaveAttribute("open", "");
  await expect(body).toHaveCount(1);
  await expect(body).not.toBeVisible();
  await summary.click();
  await expect(body).toHaveValue("Unsaved text must survive collapsing this panel");
  expect(fixture.calls.filter((call) => call.method === "artifacts/get")).toHaveLength(reads);
  expect(
    fixture.calls.some((call) =>
      /createArtifact|artifacts\/create|threads\/send/.test(call.method),
    ),
  ).toBe(false);
  await page.screenshot({
    path: test.info().outputPath("outreach-draft-collapse-preserves-unsaved.png"),
    fullPage: true,
  });
  await page.evaluate(() => {
    history.pushState({}, "", "/app/fixture-bot?view=conversation");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect
    .poll(() =>
      fixture.calls.some(
        (call) => call.method === "threads/get" && call.input.botId === "fixture-bot",
      ),
    )
    .toBe(true);
  await expect(body).toHaveCount(0);
  await expect(
    page.getByText("Unsaved text must survive collapsing this panel", { exact: true }),
  ).toHaveCount(0);
});
