import { describe, expect, it } from "vitest";
import { outreachPersonFromLead } from "./outreach-people-sync.js";

const weekdays = {
  status: 1,
  campaign_schedule: {
    schedules: [
      {
        name: "Weekdays",
        timing: { from: "09:00", to: "17:00" },
        days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
        timezone: "America/Chicago",
      },
    ],
  },
};

describe("outreachPersonFromLead", () => {
  it("reads each person's state from the mail service's own lead fields", () => {
    const sent = "2026-12-11T15:00:00.000Z";
    expect(
      outreachPersonFromLead(
        { email: "a@x.test", timestamp_last_contact: sent, email_reply_count: 1 },
        weekdays,
      ),
    ).toMatchObject({ status: "replied", lastSentAt: new Date(sent) });
    expect(outreachPersonFromLead({ email: "b@x.test", status: -1 }, weekdays)?.status).toBe(
      "bounced",
    );
    expect(outreachPersonFromLead({ email: "c@x.test", status: -2 }, weekdays)?.status).toBe(
      "unsubscribed",
    );
    expect(
      outreachPersonFromLead(
        { email: "d@x.test", status: 1, timestamp_last_contact: sent },
        weekdays,
      )?.status,
    ).toBe("sent");
    expect(outreachPersonFromLead({ email: "e@x.test", status: 3 }, weekdays)?.status).toBe(
      "stopped",
    );
    expect(
      outreachPersonFromLead({ email: "f@x.test", status: 1 }, { ...weekdays, status: 2 })?.status,
    ).toBe("paused");
    expect(outreachPersonFromLead({ status: 1 }, weekdays)).toBeNull();
  });

  it("gives a waiting person the next time the sending hours open", () => {
    // Saturday noon in Chicago: the weekday window next opens Monday 09:00 Chicago (15:00 UTC).
    const person = outreachPersonFromLead(
      { email: "w@x.test", status: 1 },
      weekdays,
      new Date("2026-12-12T18:00:00.000Z"),
    );
    expect(person).toMatchObject({
      status: "waiting",
      nextAt: new Date("2026-12-14T15:00:00.000Z"),
    });
    // Inside the window it goes out now: no later time to show.
    expect(
      outreachPersonFromLead(
        { email: "w@x.test", status: 1 },
        weekdays,
        new Date("2026-12-14T16:00:00.000Z"),
      ),
    ).toMatchObject({ status: "waiting", nextAt: null });
  });
});
