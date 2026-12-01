import { expect, type Page, test } from "@playwright/test";
import { inboxThreadKey, RecruitingCrmDataOutputSchema } from "@rakazo/contracts";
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

async function loadMailbox(page: Page) {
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
  const snapshot = { ...bootstrap.thread, messages };
  await page.route("**/rpc/bootstrap", (r) =>
    r.fulfill({ json: { json: { ...bootstrap, thread: snapshot } } }),
  );
  await page.route("**/rpc/threads/get", (r) => r.fulfill({ json: { json: snapshot } }));
  await page.route("**/rpc/threads/messages", (r) =>
    r.fulfill({
      json: {
        json: {
          threadId: snapshot.threadId,
          messages: r.request().postDataJSON().json.mailReplyFor ? [] : messages,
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
      .map(({ original, email }) => ({
        roleId: appRoleId,
        key: original.inboxKey,
        email,
        latestIncomingAt: null,
        person: null,
      }))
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
          await page.getByRole("button", { name: person.name, exact: true }).first().click();
          const panel = page.getByTestId("recruiting-detail-panel");
          await panel.getByRole("button", { name: "Emails", exact: true }).click();
          await panel.getByRole("link", { name: "Sent email", exact: true }).click();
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
