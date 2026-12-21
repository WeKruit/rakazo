import { expect, it, vi } from "vitest";
import { reconcileLongSearchEmails } from "./long-search-notice.js";

it("claims a chosen email only after counting, so a failed count leaves it to the next sweep", async () => {
  const notice = { status: "intended" };
  const prisma = {
    $queryRaw: vi.fn(async () =>
      notice.status === "intended"
        ? [
            {
              id: "estimate",
              spaceId: "s",
              runId: "run",
              threadId: "t",
              userId: "u",
              noticeId: "notice",
              request: { roleId: "role", saved: 3 },
            },
          ]
        : [],
    ),
    externalEffect: {
      updateMany: vi.fn(async ({ data }: { data: { status: string } }) => {
        notice.status = data.status;
        return { count: 1 };
      }),
      update: vi.fn(async ({ data }: { data: { status: string } }) => {
        notice.status = data.status;
        return {};
      }),
    },
    recruitingCandidate: {
      count: vi.fn().mockRejectedValueOnce(new Error("connection reset")).mockResolvedValue(5),
    },
    user: { findUnique: vi.fn(async () => ({ email: "r@client.test", emailVerified: true })) },
    thread: {
      findUnique: vi.fn(async () => ({ group: { id: "g" }, activeRecruitingRole: { title: "Nurse" } })),
    },
  };
  const send = vi.fn(async () => undefined);
  const deps = { prisma: prisma as never, email: { send } as never, webOrigin: "https://app.test", batchSize: 10 };
  await reconcileLongSearchEmails({ ...deps, now: new Date() });
  expect(notice.status).toBe("intended");
  await reconcileLongSearchEmails({ ...deps, now: new Date() });
  await reconcileLongSearchEmails({ ...deps, now: new Date() });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ to: "r@client.test", text: expect.stringContaining("2 new people") }),
  );
  expect(notice.status).toBe("completed");
});
