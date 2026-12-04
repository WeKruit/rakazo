import { expect, it } from "vitest";
import { sendingElsewhere, sentCount } from "./campaign-send-record.js";

it("counts everyone the provider contacted as sent while its totals lag", () => {
  // 11-14 staging: two people contacted at 01:38 and 01:39 while the total still read 0.
  expect(sentCount(0, 2)).toBe(2);
  expect(sentCount(5, 2)).toBe(5);
  expect(sentCount(null, 0)).toBeNull();
  expect(sentCount(null, 1)).toBe(1);
});

it("refuses to treat a campaign it cannot read as not sending", async () => {
  // Plan R4 (campaign-send-record.ts read failure): an unreadable campaign was skipped, so a
  // person it already emails could get a second first email with nothing recorded.
  const prisma = {
    recruitingRoleCampaign: {
      findMany: async () => [
        {
          campaignId: "other",
          campaignName: null,
          eaccount: null,
          state: { leads: { a: { email: "Abe@x.test" } } },
        },
      ],
    },
  } as unknown as Parameters<typeof sendingElsewhere>[0];
  await expect(
    sendingElsewhere(
      prisma,
      async () => {
        throw new Error("503");
      },
      { spaceId: "w1", serverId: "s1", campaignId: "mine", emails: ["abe@x.test"] },
    ),
  ).rejects.toThrow(
    "Nothing was sent: whether abe@x.test already gets a first email from another of this account's campaigns could not be read.",
  );
});
