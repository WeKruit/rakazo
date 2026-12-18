import { afterEach, expect, it, vi } from "vitest";
import { flagUserMessage } from "./user-message-flag.js";

const team = ["adam@wekruit.com", "noah@wekruit.com"];
function fixture(
  answers: Record<string, number> | undefined,
  author = { email: "recruiter@agency.test", emailVerified: true },
) {
  const flagged = new Set<string>();
  const row = {
    id: "f1",
    kind: "user_message",
    labels: [],
    status: "open",
    text: "",
    roleId: null,
    answer: null,
    answeredAt: null,
    createdAt: new Date(),
  };
  const send = vi.fn(async () => undefined);
  const prisma = {
    message: {
      findUnique: vi.fn(async () => ({
        id: "m2",
        role: "user",
        seq: 2,
        blocks: [{ kind: "text", text: "This is the third time I asked." }],
        threadId: "t",
        thread: { spaceId: "s", userId: "u", bot: { name: "Data Engineer" }, group: null },
      })),
      findFirst: vi.fn(async () => ({ blocks: [{ kind: "text", text: "Here are ten people." }] })),
    },
    adminFlag: {
      findUnique: vi.fn(async ({ where }: { where: { dedupeKey: string } }) =>
        flagged.has(where.dedupeKey) ? row : null,
      ),
      create: vi.fn(async ({ data }: { data: { dedupeKey: string } }) => {
        flagged.add(data.dedupeKey);
        return row;
      }),
      update: vi.fn(async () => ({})),
    },
    user: { findUnique: vi.fn(async () => author) },
    $queryRaw: vi.fn(async () => team.map((email) => ({ email }))),
  };
  const yesAll = vi.fn(async () => (answers ? new Map(Object.entries(answers)) : undefined));
  return {
    deps: {
      prisma: prisma as never,
      judge: { resolve: async () => ({ yesAll }) },
      email: { send } as never,
    },
    send,
    yesAll,
    prisma,
  };
}

afterEach(() => vi.unstubAllEnvs());

it("flags a frustrated complaint once and emails every team account", async () => {
  const f = fixture({ frustrated: 0.9, complaint: 0.8 });
  expect(await flagUserMessage(f.deps, "m2")).toEqual({
    flags: ["frustrated", "complaint"],
    notified: team,
  });
  expect(f.yesAll).toHaveBeenCalledWith(expect.any(Object), {
    message: "This is the third time I asked.",
    assistant_reply_before_it: "Here are ten people.",
  });
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenCalledWith(
    expect.objectContaining({
      to: "adam@wekruit.com",
      text: expect.stringContaining("This is the third time I asked."),
    }),
  );
  // A retried job finds the flag already kept and mails nobody again.
  expect(await flagUserMessage(f.deps, "m2")).toEqual({
    flags: ["frustrated", "complaint"],
    notified: [],
  });
  expect(f.send).toHaveBeenCalledTimes(2);
});

it("keeps no flag below the judge's threshold, and none when the judge did not answer", async () => {
  const calm = fixture({ frustrated: 0.2, complaint: 0.1 });
  expect(await flagUserMessage(calm.deps, "m2")).toEqual({ flags: [], notified: [] });
  expect(calm.prisma.adminFlag.create).not.toHaveBeenCalled();
  const silent = fixture(undefined);
  expect(await flagUserMessage(silent.deps, "m2")).toBeUndefined();
  expect(silent.send).not.toHaveBeenCalled();
});

it("on the shared stage, mails the team only for a team account's flag", async () => {
  vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "true");
  const outside = fixture({ frustrated: 0.9, complaint: 0.2 });
  expect(await flagUserMessage(outside.deps, "m2")).toEqual({
    flags: ["frustrated"],
    notified: [],
  });
  expect(outside.send).not.toHaveBeenCalled();
  const staff = fixture(
    { frustrated: 0.9, complaint: 0.2 },
    { email: "Noah@wekruit.com", emailVerified: true },
  );
  expect((await flagUserMessage(staff.deps, "m2"))?.notified).toEqual(team);
});
