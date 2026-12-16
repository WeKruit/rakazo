import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

test("a Kruit question can be drafted in either field without submitting", async ({
  page,
}, info) => {
  const feedback: unknown[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname !== "/rpc/threads/reportDraftFeedback") return;
    const event = request.postDataJSON()?.json;
    if (event?.messageId === "draft-question") feedback.push(event);
  });
  // Supply a held-open question on the initial read and on subsequent thread reads.
  // The real transcript, card, composer and local draft store handle the interaction.
  for (const endpoint of ["bootstrap", "threads/get"]) {
    await page.route(`**/rpc/${endpoint}`, async (route) => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const body = await response.json();
      const thread = endpoint === "bootstrap" ? body.json?.thread : body.json;
      if (thread?.groupId?.startsWith("recruiting-global-")) {
        thread.messages = [
          {
            id: "draft-question",
            threadId: thread.threadId,
            role: "bot",
            runId: "draft-run",
            createdAt: new Date().toISOString(),
            blocks: [
              {
                kind: "ask",
                text: "Which locations should I include?",
                status: "pending",
                heldOpen: true,
                suggestedReply: "Keep the Bay Area and add Vancouver for remote roles.",
                actions: [
                  { id: "choice-1", label: "Bay Area only" },
                  { id: "choice-2", label: "Include Vancouver" },
                ],
              },
            ],
          },
        ];
      }
      await route.fulfill({ response, json: body });
    });
  }
  await signup(page, `draft-${Date.now()}@example.test`, "password12", "Draft test");
  await completeOnboarding(page);
  await page
    .getByRole("navigation", { name: "Recruiting workspace" })
    .getByRole("link", { name: "Kruit", exact: true })
    .click();
  const predicted = "Keep the Bay Area and add Vancouver for remote roles.";
  const answer = page.getByRole("textbox", { name: "Answer", exact: true });
  const composer = page.locator('textarea[name="chat-message"]');
  await expect(answer).toHaveAttribute("placeholder", predicted);
  await expect(composer).toHaveAttribute("placeholder", predicted);
  await captureScreenshot(page, info, "kruit-draft-shortcuts");
  await expect
    .poll(() => feedback)
    .toEqual([
      {
        messageId: "draft-question",
        source: "question",
        action: "shown",
        field: expect.stringMatching(/^(card|composer)$/),
      },
    ]);
  await composer.press("Tab");
  await expect(composer).toHaveValue(predicted);
  await expect(answer).toHaveValue("");
  await expect
    .poll(() => feedback[1])
    .toEqual({
      messageId: "draft-question",
      source: "question",
      action: "accepted",
      field: "composer",
      method: "tab",
    });
  await answer.press("Space");
  await expect(answer).toHaveValue(predicted);
  await expect(page.getByRole("button", { name: "Bay Area only" })).toBeVisible();
  expect(feedback).toHaveLength(2);
});
