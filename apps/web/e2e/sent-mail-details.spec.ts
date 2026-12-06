import { expect, type Page, test } from "@playwright/test";
import { inboxMessagePath, inboxThreadKey, RecruitingCrmDataOutputSchema } from "@rakazo/contracts";
import {
  appGroupId,
  appRoleId,
  checkedAt,
  crmTarget,
  mockRecruitingApp,
  people,
} from "./fixtures/recruiting-app-data";
import { accountRolesData } from "./fixtures/recruiting-account-data";
import receipts from "./fixtures/sent-reply-receipts.json" with { type: "json" };
import { captureScreenshot } from "./helpers";

// These two observed messages had the same subject. Only Alex's actual reply mentions a bonus.
const recipients = receipts.map((receipt, i) => ({
  ...receipt,
  person: {
    ...people[i]!,
    name: i === 0 ? "Ravi" : "Alex",
    email: receipt.email.recipients[0]!,
  },
}));
const source = {
  serverId: crmTarget.mcpServerId,
  serverRevision: 1,
  name: "CRM",
  organizationId: crmTarget.organizationId,
};

async function loadMailbox(page: Page, showConnect = false) {
  await mockRecruitingApp(page, { sourcedCandidates: () => [] });
  const boot = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/rpc/bootstrap",
  );
  await page.goto("/app");
  const bootstrap = (await (await boot).json()).json;
  const messages = recipients.map(({ original, email }, index) => ({
    id: `sent-card-${index}`,
    seq: index + 1,
    role: "bot",
    botId: bootstrap.bots[0].id,
    threadId: bootstrap.thread.threadId,
    createdAt: email.date,
    blocks: [
      {
        kind: "ask",
        text: "Confirm reply",
        status: "answered",
        answer: "allow",
        mailReply: {
          from: email.sender,
          to: email.recipients,
          cc: [],
          bcc: [],
          subject: email.subject,
          body: email.body,
          inReplyTo: { ...original, roleId: appRoleId },
          sentEmailId: email.providerMessageId,
          sentAt: email.date,
          status: "sent",
          canAnswer: false,
        },
      },
    ],
  }));
  const inboxOwner = bootstrap.thread.threadId as string;
  const originals = recipients.map(({ email, original, person }) => ({
    ...email,
    id: email.sourceId + ":" + original.emailId,
    providerMessageId: original.emailId,
    sender: person.email,
    recipients: [email.eaccount],
    direction: "received",
    body: original.receivedContent.text,
    subject: original.subject,
    date: new Date(Date.parse(email.date) - 1000).toISOString(),
  }));
  const report = {
    ...messages[0]!,
    id: "recruiter-mail-report",
    seq: messages.length + 1,
    blocks: [
      {
        kind: "text",
        text: [
          "| Person | Original |",
          "| --- | --- |",
          ...recipients.map(
            ({ original, person }) =>
              `| ${person.name} | [Open ${person.name}'s thread](${inboxMessagePath(inboxOwner, original.inboxKey, original.emailId)}) |`,
          ),
        ].join("\n"),
      },
    ],
  };
  const alex = recipients[1]!;
  const path = inboxMessagePath(inboxOwner, alex.original.inboxKey, alex.original.emailId);
  const published = [
    {
      sender: alex.email.sender,
      at: "2026-12-01 18:13:08",
      id: alex.email.providerMessageId,
    },
    {
      sender: alex.person.email,
      at: "2026-12-01 18:13:07",
      id: alex.original.emailId,
    },
  ].map(({ sender, at, id }, index) => ({
    ...report,
    id: `shown-original-${index}`,
    seq: report.seq + 1 + index,
    blocks: [
      {
        kind: "text",
        text: `[Open email from ${sender} · ${at} UTC](${inboxMessagePath(inboxOwner, alex.original.inboxKey, id)})`,
      },
    ],
  }));
  const recap = {
    ...report,
    id: "original-recap",
    seq: report.seq + 3,
    blocks: [{ kind: "text", text: "You can open it here: `" + path + "`" }],
  };
  const connect = {
    ...report,
    id: "connect-gmail",
    seq: recap.seq + 1,
    blocks: [
      {
        kind: "ask",
        text: "Connect Gmail",
        status: "pending",
        connection: {
          serverId: "gmail",
          name: "Gmail",
          reason: "Review the emails from this mailbox.",
          drafts: Array.from({ length: 10 }, (_, i) => ({
            to: [`candidate.in.the.review+${i}@example.test`],
            subject: `Role for person ${i}`,
            body: `Hi person ${i}, please let me know if you are interested.`,
          })),
        },
      },
    ],
  };
  const snapshot = {
    ...bootstrap.thread,
    messages: [
      ...messages,
      report,
      ...published,
      recap,
      ...(showConnect ? [connect] : []),
    ],
  };
  await page.route("**/rpc/bootstrap", (r) =>
    r.fulfill({ json: { json: { ...bootstrap, thread: snapshot } } }),
  );
  await page.route("**/rpc/threads/get", (r) => r.fulfill({ json: { json: snapshot } }));
  await page.route("**/rpc/threads/messages", (r) =>
    r.fulfill({
      json: {
        json: {
          threadId: snapshot.threadId,
          messages: r.request().postDataJSON().json.mailReplyFor ? [] : snapshot.messages,
          olderCursor: null,
        },
      },
    }),
  );
  await page.route("**/rpc/recruiting/crmData", (r) => {
    const input = r.request().postDataJSON().json;
    const base = {
      operation: input.operation,
      source,
      checkedAt,
      offset: 0,
      nextOffset: null,
    };
    if (input.operation === "candidates")
      return r.fulfill({
        json: {
          json: {
            ...base,
            scope: "organization",
            items: recipients.map((row) => row.person),
            total: recipients.length,
            selectedRole: {
              crmRoleId: crmTarget.crmRoleId,
              clientId: crmTarget.crmClientId,
              clientLabel: crmTarget.clientLabel,
              roleLabel: crmTarget.roleLabel,
              summary: null,
            },
          },
        },
      });
    if (input.operation === "mail") {
      const nativeCorrespondence = recipients
        .filter((row) => row.person.candidateId === input.candidateId)
        .map(({ email, person }) => ({
          id: email.id,
          roleId: appRoleId,
          bindingEffectId: "fixture-binding",
          crmRoleId: crmTarget.crmRoleId,
          candidateId: person.candidateId,
          checkedAt: email.date,
          status: "sent_recorded",
          email,
        }));
      return r.fulfill({
        json: {
          json: RecruitingCrmDataOutputSchema.parse({
            operation: input.operation,
            source,
            checkedAt,
            candidateId: input.candidateId,
            scope: "stored_candidate_correspondence",
            items: [],
            outbox: [],
            nativeCorrespondence,
            nextCursor: null,
          }),
        },
      });
    }
    return r.fallback();
  });
  await page.route("**/rpc/recruiting/globalInbox", (r) => {
    const { thread } = r.request().postDataJSON().json;
    const items = recipients
      .flatMap(({ original, email }, index) =>
        (thread?.roleId === inboxOwner ? [originals[index]!, email] : [email]).map((email) => ({
          roleId: thread?.roleId === inboxOwner ? inboxOwner : appRoleId,
          key: original.inboxKey,
          email,
          latestIncomingAt: null,
          person: null,
        })),
      )
      .filter(
        (row) =>
          !thread ||
          (thread.roleId === row.roleId &&
            thread.key === row.key &&
            (!thread.emailId || thread.emailId === row.email.providerMessageId)),
      );
    return r.fulfill({
      json: {
        json: {
          items,
          roles: accountRolesData(),
          conversations: [{ id: inboxOwner, title: "Kruit", groupId: appGroupId }],
          total: items.length,
          nextCursor: null,
          unread: { count: 0, unknownThreads: 0, scope: "indexed_stored_mail" },
          coverage: {
            checkedAt,
            importsComplete: true,
            crmComplete: true,
            native: "observed",
            providerComplete: false,
          },
        },
      },
    });
  });
}

for (const width of [1440, 390]) {
  test(`sent card and CRM open the exact stored reply after reload at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await loadMailbox(page);
    for (const entry of ["card", "CRM"] as const) {
      for (const { email, person } of recipients) {
        if (entry === "card") {
          await page.goto(`/app/g/${appGroupId}?view=conversation`);
          const card = page.getByTestId("mail-reply-card").filter({ hasText: person.email });
          await card.getByRole("link", { name: /Sent email/ }).click();
        } else {
          await page.goto(`/app/g/${appGroupId}?view=contacts`);
          await page.getByRole("button", { name: `View ${person.name}`, exact: true }).first().click();
          const panel = page.getByTestId("recruiting-detail-panel");
          await panel.getByRole("button", { name: "Emails", exact: true }).click();
          await panel.getByRole("link", { name: /^Sent email · / }).first().click();
        }
        const key = inboxThreadKey({
          sourceId: email.sourceId,
          organizationId: null,
          mailbox: email.eaccount,
          threadId: email.providerThreadId,
        });
        const address = new URLSearchParams({
          view: "inbox",
          role: appRoleId,
          mailThread: key,
          mailMessage: email.providerMessageId,
        });
        await expect(page).toHaveURL((url) => url.search === `?${address}`);
        const article = page
          .getByTestId("email-conversation")
          .getByRole("article", { name: email.subject });
        for (const refresh of [false, true]) {
          if (refresh) await page.reload();
          await expect(
            page
              .getByTestId("email-conversation")
              .getByRole("heading", { name: person.email, exact: true }),
          ).toBeVisible();
          await expect(article.getByText(email.body, { exact: true })).toBeVisible();
          await expect(article.getByText(person.email, { exact: true })).toBeVisible();
          if (person.name === "Ravi") await expect(article).not.toContainText("signing bonus");
        }
        if (person.name === "Ravi") await captureScreenshot(page, info, `sent-${entry}-${width}`);
      }
    }
  });
}

test("opens a person's original from the account chat's report and keeps its sent reply after reload", async ({
  page,
}) => {
  await loadMailbox(page);
  await page.goto(`/app/g/${appGroupId}?view=conversation`);
  const { person, original, email } = recipients[0]!;
  const link = page.getByRole("link", { name: `Open ${person.name}'s thread` });
  const destination = await link.getAttribute("href");
  expect(destination).toBeTruthy();
  await link.click();
  await expect(page).toHaveURL((url) => url.pathname + url.search === destination);
  const thread = page.getByTestId("email-conversation");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(
      thread.getByRole("article").getByText(original.receivedContent.text, { exact: true }),
    ).toBeVisible();
    const sent = thread.locator("details summary").filter({ hasText: email.subject });
    await sent.click();
    await expect(thread.getByRole("article").getByText(email.body, { exact: true })).toBeVisible();
    await expect(thread).not.toContainText(recipients[1]!.person.email);
  }
});

test("opens the product-shown original in the same tab when the model puts its path in code", async ({
  page,
}) => {
  await loadMailbox(page);
  await page.goto(`/app/g/${appGroupId}?view=conversation`);
  const source = recipients[1]!;
  const sent = page.getByRole("link", {
    name: `Open email from ${source.email.sender} · 2026-12-01 18:13:08 UTC`,
    exact: true,
  });
  const button = page.getByRole("link", {
    name: `Open email from ${source.person.email} · 2026-12-01 18:13:07 UTC`,
    exact: true,
  });
  await expect(sent).toHaveCount(1);
  await expect(button).toHaveCount(1);
  const destination = await button.getAttribute("href");
  expect(new URL(destination!, page.url()).searchParams.get("mailMessage")).toBe(
    source.original.emailId,
  );
  await button.click();
  await expect(page).toHaveURL((url) => url.pathname + url.search === destination);
  const thread = page.getByTestId("email-conversation");
  await expect(
    thread.getByRole("article").getByText(source.original.receivedContent.text, { exact: true }),
  ).toBeVisible();
  await thread.locator("details summary").filter({ hasText: source.email.subject }).click();
  await expect(
    thread.getByRole("article").getByText(source.email.body, { exact: true }),
  ).toBeVisible();
});

test("shows all ten separately addressed drafts before connecting Gmail", async ({
  page,
}) => {
  await loadMailbox(page, true);
  await page.goto(`/app/g/${appGroupId}?view=conversation`);
  const card = page.getByTestId("connection-ask-card");
  await expect(card.getByRole("article")).toHaveCount(10);
  for (let i = 0; i < 10; i++) {
    const row = card.getByRole("article").nth(i);
    await expect(row).toHaveText(
      `candidate.in.the.review+${i}@example.testRole for person ${i}Hi person ${i}, please let me know if you are interested.`,
    );
  }
  await expect(
    card.getByRole("button", { name: "Connect", exact: true }),
  ).toBeVisible();
  await expect(card.getByRole("button", { name: /send/i })).toHaveCount(0);
});
