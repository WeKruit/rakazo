import type { Actor, RecruitingCorrespondence } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb } from "./client.js";
import { provisionMessagingIdentity } from "./messaging.js";
import { createRecruitingRole } from "./recruiting.js";
import { readSavedInterviews, saveRoleInterviews } from "./recruiting-interviews.js";

const url = process.env.DATABASE_URL;
const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
const database = process.env.VERIFY_DATABASE === "1" && local ? describe.sequential : describe.skip;

database("saved Interview reads (local PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let threadId: string;
  let roleId: string;
  const read = (checkedAt: string, ...events: { id: string; start: string }[]) =>
    ({ status: "ready", checkedAt, events }) as unknown as RecruitingCorrespondence;

  beforeAll(async () => {
    const db = createDb(url!);
    prisma = db.prisma;
    close = async () => {
      try {
        await prisma.$disconnect();
      } finally {
        await db.pool.end();
      }
    };
    const identity = await provisionMessagingIdentity(
      prisma,
      {
        provider: "sendblue",
        address: `+1555${Math.floor(Math.random() * 9_000_000 + 1_000_000)}`,
      },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
    actor = {
      spaceId: identity.spaceId,
      userId: identity.userId,
      email: "owner@example.test",
      isDeploymentOwner: false,
    };
    threadId = identity.threadId;
    const message = await prisma.message.create({
      data: {
        threadId,
        seq: 0,
        role: "user",
        blocks: [{ kind: "text", text: "Hire an engineer" }],
      },
    });
    const role = await createRecruitingRole(prisma, actor, {
      sourceThreadId: threadId,
      expectedRevision: 0,
      title: "Synthetic role",
      sourceRefs: [
        {
          id: "jd",
          kind: "original_material",
          anchor: { kind: "message", messageId: message.id, locator: "text:0" },
          readState: "read",
          readAt: new Date().toISOString(),
        },
      ],
      criteria: [],
      preferences: [],
      definitionQuestions: [],
    });
    roleId = role.role.id;
  });
  afterAll(async () => close?.());

  it("saves one row per interview and reads every role back in start order", async () => {
    const saved = await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read(
        "2026-12-11T10:00:00.000Z",
        { id: "late", start: "2026-12-20T10:00:00.000Z" },
        { id: "early", start: "2026-12-15T10:00:00.000Z" },
      ),
      scheduling: { plans: [] },
    });
    expect(saved).toBe(true);
    const reads = await readSavedInterviews(prisma, actor, [roleId, "missing-role"]);
    expect([...reads.keys()]).toEqual([roleId]);
    const role = reads.get(roleId)!;
    expect(role.correspondence.events.map((event) => event.id)).toEqual(["early", "late"]);
    expect(role.scheduling).toEqual({ plans: [] });
    expect(
      await readSavedInterviews(prisma, { userId: "someone-else", spaceId: actor.spaceId }, [
        roleId,
      ]),
    ).toEqual(new Map());
  });

  it("writes nothing when only the check time changed, and replaces the interviews otherwise", async () => {
    const before = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read(
        "2026-12-11T11:00:00.000Z",
        { id: "late", start: "2026-12-20T10:00:00.000Z" },
        { id: "early", start: "2026-12-15T10:00:00.000Z" },
      ),
      scheduling: { plans: [] },
    });
    const unchanged = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    expect(unchanged.checkedAt).toEqual(before.checkedAt);

    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T12:00:00.000Z", {
        id: "moved",
        start: "2026-12-16T10:00:00.000Z",
      }),
      scheduling: { plans: [] },
    });
    const events = (await readSavedInterviews(prisma, actor, [roleId])).get(roleId)!.correspondence
      .events;
    expect(events.map((event) => event.id)).toEqual(["moved"]);
  });

  it("keeps the saved plans when a reader saves without them", async () => {
    const before = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T12:30:00.000Z", {
        id: "moved",
        start: "2026-12-16T10:00:00.000Z",
      }),
      scheduling: undefined,
    });
    const unchanged = await prisma.recruitingInterviewRead.findUniqueOrThrow({ where: { roleId } });
    expect(unchanged.digest).toBe(before.digest);
    await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T12:40:00.000Z", {
        id: "booked",
        start: "2026-12-17T10:00:00.000Z",
      }),
      scheduling: undefined,
    });
    const saved = (await readSavedInterviews(prisma, actor, [roleId])).get(roleId)!;
    expect(saved.correspondence.events.map((event) => event.id)).toEqual(["booked"]);
    expect(saved.scheduling).toEqual({ plans: [] });
  });

  it("refuses a save once the conversation no longer has the role", async () => {
    await prisma.thread.update({ where: { id: threadId }, data: { activeRecruitingRoleId: null } });
    const saved = await saveRoleInterviews(prisma, actor, {
      roleId,
      threadId,
      correspondence: read("2026-12-11T13:00:00.000Z"),
      scheduling: undefined,
    });
    expect(saved).toBe(false);
    const events = (await readSavedInterviews(prisma, actor, [roleId])).get(roleId)!.correspondence
      .events;
    expect(events.map((event) => event.id)).toEqual(["booked"]);
  });
});
