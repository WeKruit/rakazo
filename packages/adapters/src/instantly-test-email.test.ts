import { expect, it, vi } from "vitest";
import { IsolationError } from "@rakazo/db";
import { requireActiveSendingMailbox } from "./instantly-senders.js";
import { GmailSendInput } from "./gmail-send.js";
import { campaignFieldRefusal } from "./campaign-send-card.js";
import { EMPTY_ACTIVATION_DISPLAY, InstantlyRestError, Step } from "./instantly-native-writes.js";
import {
  composeTestEmails,
  confirmedTestRequest,
  sendTestEmails,
  testEmailDisplay,
  testEmailRequest,
} from "./instantly-test-email.js";

it("checks the exact confirmed sender before the first test step", async () => {
  const from = "sender@example.test";
  const input = testEmailRequest({ to: ["reader@example.test"] }, from, [
    { step: 1, subject: "[Test] Hello", html: "<p>Hello</p>" },
  ]);
  const active = { email: from, status: 1, setup_pending: false };
  const rest = vi.fn();
  for (const state of [{ ...active, setup_pending: true }, new InstantlyRestError(404), { ...active, status: 2 }]) {
    if (state instanceof Error) rest.mockRejectedValueOnce(state);
    else rest.mockResolvedValueOnce(state);
    await expect(sendTestEmails(rest, input, requireActiveSendingMailbox)).rejects.toMatchObject({ code: "sender_not_ready", email: from });
  }
  rest.mockResolvedValueOnce({ ...active, email: "other@example.test" });
  await expect(sendTestEmails(rest, input, requireActiveSendingMailbox)).rejects.toBeInstanceOf(IsolationError);
  expect(rest.mock.calls.map(([method]) => method)).toEqual(["GET", "GET", "GET", "GET"]);
  rest.mockResolvedValueOnce(active);
  await expect(sendTestEmails(rest, input, requireActiveSendingMailbox)).resolves.toMatchObject({ sent: [{ step: 1 }], from });
  expect(rest).toHaveBeenCalledTimes(6);
  expect(rest).toHaveBeenLastCalledWith("POST", "/emails/test", expect.objectContaining({ eaccount: from }));
});

it.each([400, 402, 503])("preserves the acknowledged prefix when a later test step fails (%i)", async (status) => {
  const from = "sender@example.test";
  const to = ["reader@example.test"];
  const emails = [1, 2, 3].map(step => ({ step, subject: `[Test] ${step}`, html: "<p>Body</p>" }));
  const rest = vi.fn().mockResolvedValueOnce({ email: from, status: 1, setup_pending: false })
    .mockResolvedValueOnce({ status: "success" }).mockRejectedValueOnce(new InstantlyRestError(status));
  const [first, second, last] = emails.map(({ step, subject }) => ({ step, subject, body: "Body" }));
  await expect(sendTestEmails(rest, testEmailRequest({ to }, from, emails), requireActiveSendingMailbox)).rejects.toMatchObject({
    receipt: { from, to, sent: [first], unknown: status === 503 ? [second] : [],
      notSent: status === 503 ? [last] : [second, last] },
  });
  expect(rest.mock.calls.map(([method]) => method)).toEqual(["GET", "POST", "POST"]);
});

it("rejects editor markers in templates, literal mail and the final test card", () => {
  const to = ["reader@example.test"];
  const draft = { subject: "[Remote]", body: "Hi [First name]," };
  expect(Step.safeParse(draft).success).toBe(false);
  expect(GmailSendInput.safeParse({ ...draft, to }).success).toBe(false);
  const from = "sender@example.test";
  const emails = [{ step: 1, subject: "[Test] [Company]", html: "<p>Hi there</p>" }];
  expect(() => testEmailRequest({ to }, from, emails)).toThrow(/field/);
  expect(() => confirmedTestRequest({ to, test: { from, emails } })).toThrow();
});

it("keeps test paragraphs and rejects unknown variables before filling a draft", () => {
  const person = { email: "reader@example.test", first_name: "Ada" };
  const draft = { subject: "[Remote]", body: "Hi {{firstName}},\n\nA role\nThanks" };
  const compose = (body: string) => composeTestEmails({
    campaign: undefined, binding: null, person, drafts: [{ ...draft, body }],
  });
  expect(() => compose("Hi {{personalization}}")).toThrow(/field/);
  const request = testEmailRequest({ to: [person.email] }, "sender@example.test", compose(draft.body));
  expect(testEmailDisplay(request).emails[0]).toMatchObject({
    subject: "[Test] [Remote]", body: "Hi Ada,\n\nA role\nThanks",
  });
});

it("checks the final follow-up for each person, even with a clean first email", () => {
  const display = {
    ...EMPTY_ACTIVATION_DISPLAY,
    firstEmail: { subject: "[Remote]", body: "Hello" },
    recipients: [{
      name: null, email: "reader@example.test",
      followUps: [{ after: "3 days", subject: "", body: "Hello [Last name]" }],
    }],
  };
  expect(campaignFieldRefusal(display)).toMatch(/field/);
  display.recipients[0]!.followUps[0]!.body = "Hello {{firstName}}";
  expect(campaignFieldRefusal(display)).toMatch(/field/);
  display.recipients[0]!.followUps[0]!.body = "Hello again [1]";
  expect(campaignFieldRefusal(display)).toBeUndefined();
});
