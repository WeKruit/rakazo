import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { ThreadMessage } from "@rakazo/contracts";
import { appGroupId, checkedAt, mockRecruitingApp } from "./fixtures/recruiting-app-data";
import { captureScreenshot } from "./helpers";

type AskBlock = Extract<ThreadMessage["blocks"][number], { kind: "ask" }>;

/** A role chat whose newest message is one waiting card, answered through the mocked API. */
async function roleChatWithCard(
  page: Page,
  lead: string | ThreadMessage["blocks"],
  card: AskBlock,
) {
  await page.clock.setFixedTime(new Date(checkedAt));
  await mockRecruitingApp(page, { nativeScheduling: true });
  const boot = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/rpc/bootstrap",
  );
  await page.goto(`/app/g/${appGroupId}?view=conversation`);
  const bootstrap = (await (await boot).json()).json;
  const botId = bootstrap.bots[0].id;
  const threadId = bootstrap.thread.threadId;
  const message = (id: string, seq: number, blocks: ThreadMessage["blocks"]): ThreadMessage => ({
    id,
    threadId,
    seq,
    runId: "card-run",
    botId,
    role: "bot",
    createdAt: checkedAt,
    blocks,
  });
  const messages = [
    message("card-lead", 1, typeof lead === "string" ? [{ kind: "text", text: lead }] : lead),
    message("card-question", 2, [card]),
  ];
  const waiting = () => card.status !== "answered";
  const run = () => ({
    id: "card-run",
    botId,
    threadId,
    status: waiting() ? "waiting_input" : "completed",
    trigger: "user",
    routineId: null,
    modelProvider: null,
    modelId: null,
    error: null,
    startedAt: checkedAt,
    completedAt: null,
    createdAt: checkedAt,
    updatedAt: checkedAt,
  });
  const snapshot = () => ({
    ...bootstrap.thread,
    messages,
    cursor: messages.length,
    run: run(),
    activeRuns: waiting() ? [run()] : [],
  });
  await page.route("**/rpc/bootstrap", (route) =>
    route.fulfill({ json: { json: { ...bootstrap, thread: snapshot() } } }),
  );
  await page.route("**/rpc/threads/get", (route) => route.fulfill({ json: { json: snapshot() } }));
  await page.route("**/rpc/threads/messages", (route) =>
    route.fulfill({ json: { json: { threadId, messages, olderCursor: null } } }),
  );
  await page.route("**/rpc/threads/head", (route) =>
    route.fulfill({ json: { json: { threadId, cursor: messages.length } } }),
  );
  const answers: string[] = [];
  await page.route("**/rpc/threads/answer", async (route) => {
    const input = route.request().postDataJSON().json;
    answers.push(input.answer);
    card.status = "answered";
    card.answer = input.answer;
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.reload();
  return answers;
}

for (const width of [1440, 390]) {
  test(`a choice card lists lettered options and keeps a half-typed answer through a reload at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const answers = await roleChatWithCard(
      page,
      'Avery Example replied at 9:54 AM: "Will anytime between 10am and 12 noon work?" Nothing has gone back yet, and your calendar is free from 10:00 to 11:30 AM. I won\'t email Avery unless you say so.',
      {
        kind: "ask",
        text: "Which time today should we confirm with Avery?",
        status: "pending",
        actions: [
          { id: "ten", label: "10:00 AM" },
          { id: "ten-thirty", label: "10:30 AM" },
          { id: "eleven", label: "11:00 AM" },
          { id: "none", label: "Don't confirm" },
        ],
      },
    );
    await expect(page.getByText("Which time today should we confirm with Avery?")).toBeVisible();
    const own = page.getByRole("textbox", { name: "Answer", exact: true });
    await expect(own).toHaveAttribute("placeholder", "Something else");
    await expect(page.getByRole("button", { name: "Send answer", exact: true })).toHaveCount(0);
    await captureScreenshot(page, info, `choice-card-${width}`);

    await own.fill("Friday after 2pm instead");
    await expect(page.getByRole("button", { name: "Send answer", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Answer", exact: true })).toHaveValue(
      "Friday after 2pm instead",
    );
    await captureScreenshot(page, info, `choice-card-after-reload-${width}`);

    const answered = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/rpc/threads/answer",
    );
    await page.getByRole("button", { name: "10:30 AM", exact: true }).click();
    await answered;
    expect(answers).toEqual(["ten-thirty"]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test(`a send card quotes the email as written and says it is not sent yet at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const body =
      "Hi Blake,\n\nThanks for sharing your resume. Could you add a short note on any experience selling LLM tokens or model APIs? I'd like to understand that part of your background for the role.\n\nBest,\nNoah";
    await roleChatWithCard(
      page,
      "Here is the reply asking Blake about LLM token sales experience.",
      {
        kind: "ask",
        text: "Send this email from your Gmail",
        status: "pending",
        approvalEffectId: "card-email-approval",
        reviewedEmails: [{ to: ["blake@example.test"], subject: "Re: Your resume", body }],
        detail: `From: recruiter@example.test\nTo: Blake Sample <blake@example.test>\nSubject: Re: Your resume\n\n${body}`,
        actions: [
          { id: "allow", label: "Confirm and send" },
          { id: "deny", label: "Cancel" },
        ],
      },
    );
    await expect(page.getByText("Send this email from your Gmail")).toBeVisible();
    await expect(page.getByTestId("email-preview").getByText(/LLM tokens/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm and send", exact: true })).toBeVisible();
    await captureScreenshot(page, info, `send-card-${width}`);
  });

  test(`a mixed send names excluded people before confirmation at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const note = "1 recipient. 1 excluded for missing email addresses (Taylor).";
    await roleChatWithCard(page, "Here is the draft.", {
      kind: "ask",
      text: "Send this email?",
      status: "pending",
      approvalEffectId: "mixed",
      emailExclusionNote: note,
      reviewedEmails: [{ to: ["alex@example.test"], subject: "Your next role", body: "Hi Alex, are you available next week?" }],
      actions: [{ id: "allow", label: "Confirm and send" }, { id: "deny", label: "Cancel" }],
    });
    await expect(page.getByText(note)).toBeVisible();
    await expect(page.getByTestId("email-preview").getByText(/alex@example.test/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm and send", exact: true })).toBeVisible();
    await captureScreenshot(page, info, `mixed-send-${width}`);
  });

  test(`a test email card previews each email under one envelope at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const test = { to: ["recruiter@example.test"], from: "outreach@example.test" };
    await roleChatWithCard(page, "Here is the test of the role's emails.", {
      kind: "ask",
      text: "Send this test email?",
      status: "pending",
      approvalEffectId: "card-test-email",
      reviewedEmails: [
        {
          ...test,
          step: 1,
          subject: "[Test] Growth Marketing Lead",
          body: "Hi Maya,\n\nI'm recruiting a Growth Marketing Lead. Would you be open to a quick chat?\n\nBest,\nNoah",
        },
        {
          ...test,
          step: 2,
          subject: "[Test] Re: Growth Marketing Lead",
          body: "Following up on my note. Is this something you'd like to explore?\n\nBest,\nNoah",
        },
      ],
      detail: "To: recruiter@example.test\nFrom: outreach@example.test",
      actions: [
        { id: "allow", label: "Confirm and send" },
        { id: "deny", label: "Cancel" },
      ],
    });
    const preview = page.getByTestId("email-preview");
    await expect(preview.getByText("outreach@example.test")).toHaveCount(1);
    await expect(preview.getByText(/Would you be open to a quick chat/)).toBeVisible();
    await preview.getByRole("button", { name: /Follow-up 1/ }).click();
    await expect(preview.getByText(/like to explore\?\s*Best/)).toBeVisible();
    await expect(page.getByText("View details")).toHaveCount(0);
    await captureScreenshot(page, info, `test-email-card-${width}`);
  });

  test(`a role's saved emails show in its chat as a mail preview at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await roleChatWithCard(
      page,
      [
        {
          kind: "role_emails",
          from: "outreach@example.test",
          emails: [
            {
              subject: "Growth Marketing Lead, remote US",
              body: "Hi {{firstName}},\n\nI'm recruiting a Growth Marketing Lead. Would you be open to a quick chat?\n\nBest,\nNoah",
            },
            { subject: "", body: "Just following up on my note.\n\nBest,\nNoah", daysAfter: 3 },
          ],
        },
        { kind: "text", text: "I saved the first email and a follow-up." },
      ],
      {
        kind: "ask",
        text: "Send yourself a test?",
        status: "pending",
        actions: [
          { id: "yes", label: "Send me a test" },
          { id: "no", label: "Not now" },
        ],
      },
    );
    const preview = page.getByTestId("email-preview");
    await expect(preview.getByText("outreach@example.test")).toHaveCount(1);
    await expect(preview.getByText("First email", { exact: true })).toBeVisible();
    await expect(preview.getByText(/Would you be open to a quick chat/)).toBeVisible();
    await preview.getByRole("button", { name: /Follow-up 1 · 3 days later/ }).click();
    await expect(preview.getByText("Reply in the first email's thread")).toBeVisible();
    await expect(preview.getByText(/Just following up on my note/)).toHaveCount(1);
    await captureScreenshot(page, info, `role-saved-emails-${width}`);
  });
}
