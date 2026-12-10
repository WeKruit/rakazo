import { expect, test } from "@playwright/test";
import { appGroupId, mockRecruitingApp } from "./fixtures/recruiting-app-data";

for (const width of [1440, 390]) {
  test(`all roles is a searchable complete directory with each role's record at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await mockRecruitingApp(page);
    const roles = Array.from({ length: 101 }, (_, index) => ({
      id: `directory-role-${index}`,
      title: `Role ${String(index).padStart(3, "0")}`,
      threadId: `directory-thread-${index}`,
      groupId: index === 0 ? appGroupId : `directory-group-${index}`,
    }));
    const status = (index: number) => ({
      savedPeople: 40 + index,
      grades: { Strong: 7, Promising: 13 },
      shortlisted: index % 4,
      lastActivityAt: new Date(Date.now() - (index + 1) * 3_600_000).toISOString(),
      waitingOnYou:
        index === 0 ? { kind: "question", text: "Approve the first outreach email?" } : null,
      ...(index === 1
        ? {
            progress: {
              requestId: "request-1",
              target: 20,
              counted: 8,
              remaining: 12,
              stopped: false,
            },
          }
        : {}),
    });
    await page.route("**/rpc/recruiting/accountView", (route) => {
      const input = route.request().postDataJSON().json as { roleIds?: string[] };
      const items = (input.roleIds ?? []).map((roleId) => ({
        roleId,
        status: status(Number(roleId.split("-").at(-1))),
      }));
      return route.fulfill({ json: { json: { roles, items, nextCursor: null } } });
    });
    await page.route("**/rpc/memory/list", (route) =>
      route.fulfill({
        json: {
          json: [
            {
              id: "role-memory-1",
              scope: "group",
              botId: null,
              path: "MEMORY.md",
              content:
                "- Visa sponsorship: yes, H-1B transfers only (recruiter confirmed).\n- Client prefers a short first email.",
              revision: 3,
              updatedAt: new Date().toISOString(),
            },
          ],
        },
      }),
    );
    await page.goto("/app?view=roles");
    await expect(page.getByRole("heading", { name: "All roles", exact: true })).toBeVisible();
    const search = page.getByRole("searchbox", { name: "Search roles", exact: true });
    await expect(page.getByRole("button", { name: "Role 000", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Role 100", exact: true })).toHaveCount(0);
    for (const column of [
      "Found",
      "Shortlisted",
      "Contacted",
      "Replied",
      "Interviews",
      "Next step",
    ])
      await expect(page.getByRole("columnheader", { name: column, exact: true })).toBeVisible();
    const first = page.getByRole("row").filter({ hasText: "Role 000" });
    await expect(first.getByText("Approve the first outreach email?")).toBeVisible();
    await search.fill("Role 100");
    await expect(page.getByRole("button", { name: "Role 100", exact: true })).toBeVisible();
    await search.fill("");
    await test.info().attach(`all-roles-${width}`, {
      body: await page.screenshot({ path: info.outputPath(`all-roles-${width}.png`) }),
      contentType: "image/png",
    });
    await page
      .getByRole("navigation", { name: "Role pages", exact: true })
      .getByRole("button", { name: "Next", exact: true })
      .click();
    await expect(page.getByRole("button", { name: "Role 025", exact: true })).toBeVisible();
    await search.fill("Role 000");
    await page.getByRole("button", { name: "Role 000", exact: true }).click();
    await expect(page).toHaveURL(/view=roles&detail=directory-role-0$/);
    const record = page.getByRole("article", { name: "Role 000", exact: true });
    await expect(record.getByText("Approve the first outreach email?")).toBeVisible();
    // Memory reads as a formatted document and is edited in place.
    const memory = record.getByRole("region", { name: "Role memory", exact: true });
    await expect(
      memory.getByRole("listitem").filter({ hasText: "Visa sponsorship" }),
    ).toBeVisible();
    await test.info().attach(`role-record-${width}`, {
      body: await record.screenshot({ path: info.outputPath(`role-record-${width}.png`) }),
      contentType: "image/png",
    });
    await memory.getByRole("button", { name: "Edit MEMORY.md", exact: true }).click();
    await expect(memory.getByRole("textbox", { name: "MEMORY.md" })).toHaveValue(
      /Visa sponsorship/,
    );
    await record.getByRole("link", { name: "Open role", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/app/g/${appGroupId}\\?view=conversation$`));
    expect(fixture.unknown).toEqual([]);
  });
}
