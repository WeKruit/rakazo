import { expect, it, vi } from "vitest";
import { handleCalendarFixture } from "./calendar-fixture.js";

it("only grants guest-inbox access at internal test addresses and binds RSVP to the addressed inbox", async () => {
  const calendar = {
    events: vi.fn(() => []),
    invitations: vi.fn(() => []),
    respondToInvitation: vi.fn(() => ({ responseStatus: "tentative" })),
  };
  const consent = vi.fn();
  const request = (guest: string, method: string) =>
    handleCalendarFixture(
      new Request("http://localhost/__e2e/calendar?guest=" + encodeURIComponent(guest), {
        method,
        ...(method === "POST"
          ? { body: JSON.stringify({ invitationId: "inv", responseStatus: "tentative" }) }
          : {}),
      }),
      calendar as never,
      consent,
    );
  for (const method of ["GET", "POST"])
    expect((await request("person@external.com", method)).status).toBe(400);
  expect((await request("ada@branch-mail.example.test", "POST")).status).toBe(200);
  expect(calendar.respondToInvitation).toHaveBeenCalledExactlyOnceWith(
    "ada@branch-mail.example.test",
    "inv",
    "tentative",
  );
  expect(consent).not.toHaveBeenCalled();
});
