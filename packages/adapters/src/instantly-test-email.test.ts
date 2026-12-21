import { expect, it } from "vitest";
import { GmailSendInput } from "./gmail-send.js";
import { campaignFieldRefusal } from "./campaign-send-card.js";
import { EMPTY_ACTIVATION_DISPLAY, Step } from "./instantly-native-writes.js";
import {
  composeTestEmails,
  confirmedTestRequest,
  testEmailDisplay,
  testEmailRequest,
} from "./instantly-test-email.js";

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
