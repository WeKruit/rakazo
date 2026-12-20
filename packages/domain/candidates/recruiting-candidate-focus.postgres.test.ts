import type { Actor } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb } from "../../db/src/client.js";
import { provisionMessagingIdentity } from "../conversations/messaging.js";
import { createRecruitingRole } from "../roles/recruiting.js";
import {
  listRecruitingCandidateFocus,
  listRecruitingContactTouches,
  listRecruitingFocusWithoutNextStep,
  logRecruitingContactTouch,
  recruitingContactSummary,
  setRecruitingCandidateFocus,
} from "./recruiting-candidate-focus.js";
import { recruitingClientHandoff } from "../crm/recruiting-client-handoff.js";
import { createRecruitingReminder, listRecruitingReminders } from "../roles/recruiting-reminders.js";
import { IsolationError } from "../../db/src/scope.js";

const url = process.env.DATABASE_URL;
const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
const database = process.env.VERIFY_DATABASE === "1" && local ? describe.sequential : describe.skip;

database("recruiter stars and logged contacts (local PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let threadId: string;
  let roleId: string;
  const person = "sourced:linkedin:/in/focus-person";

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

  it("keeps one star per role and one keep-warm star, and lists the ones without a next step", async () => {
    await setRecruitingCandidateFocus(prisma, actor, {
      candidateKey: person,
      scope: "role",
      roleId,
      starred: true,
      reason: "Shipped a card product",
    });
    // Starring again updates, never duplicates; keep warm is a separate star.
    await setRecruitingCandidateFocus(prisma, actor, {
      candidateKey: person,
      scope: "role",
      roleId,
      starred: true,
    });
    await setRecruitingCandidateFocus(prisma, actor, {
      candidateKey: person,
      scope: "account",
      starred: true,
    });
    const all = await listRecruitingCandidateFocus(prisma, actor, {});
    expect(all.items.map((item) => [item.scope, item.reason])).toEqual(
      expect.arrayContaining([
        ["role", "Shipped a card product"],
        ["account", null],
      ]),
    );
    expect(all.items).toHaveLength(2);
    expect((await listRecruitingFocusWithoutNextStep(prisma, actor)).items).toHaveLength(2);

    const reminder = await createRecruitingReminder(prisma, actor, {
      roleId,
      candidateKey: person,
      title: "Ask which part of the product he owned",
      dueAt: "2026-12-19T17:00:00.000Z",
    });
    const planned = await listRecruitingCandidateFocus(prisma, actor, { roleId });
    // Keep warm shows in a role only for people in it; this person is not saved in the role.
    expect(planned.items.map((item) => [item.scope, item.nextStep?.reminderId])).toEqual([
      ["role", reminder.id],
    ]);
    expect((await listRecruitingFocusWithoutNextStep(prisma, actor)).items).toHaveLength(0);

    await setRecruitingCandidateFocus(prisma, actor, {
      candidateKey: person,
      scope: "role",
      roleId,
      starred: false,
    });
    expect(
      (await listRecruitingCandidateFocus(prisma, actor, {})).items.map((i) => i.scope),
    ).toEqual(["account"]);
    // Removing the star leaves the reminder.
    expect(
      (await listRecruitingReminders(prisma, actor, { candidateKey: person })).items,
    ).toHaveLength(1);
  });

  it("logs a contact, closes only the reminders named, and refuses another owner's role", async () => {
    const settled = await createRecruitingReminder(prisma, actor, {
      roleId,
      candidateKey: person,
      title: "Call back about salary",
      dueAt: "2026-12-18T17:00:00.000Z",
    });
    const kept = await createRecruitingReminder(prisma, actor, {
      roleId,
      candidateKey: person,
      title: "Send the update I promised",
      dueAt: "2026-12-20T17:00:00.000Z",
    });
    const touch = await logRecruitingContactTouch(prisma, actor, {
      candidateKey: person,
      roleId,
      channel: "phone",
      outcome: "Open to move in Q1, wants 20% more",
      closesReminderIds: [settled.id],
    });
    expect(touch.closedReminderIds).toEqual([settled.id]);
    const reminders = (await listRecruitingReminders(prisma, actor, { candidateKey: person }))
      .items;
    expect(reminders.find((r) => r.id === settled.id)?.status).toBe("done");
    expect(reminders.find((r) => r.id === kept.id)?.status).toBe("open");
    // A reminder already closed cannot be closed again by a second log: nothing is written.
    await expect(
      logRecruitingContactTouch(prisma, actor, {
        candidateKey: person,
        channel: "linkedin",
        outcome: "Replied on LinkedIn",
        closesReminderIds: [settled.id],
      }),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(
      (await listRecruitingContactTouches(prisma, actor, { candidateKeys: [person] })).items,
    ).toHaveLength(1);

    const summary = await recruitingContactSummary(prisma, actor, { candidateKey: person, roleId });
    expect(summary).toMatchObject({ loggedCount: 1, otherRoles: [], lastEmailedHere: null });
    expect(summary.lastLogged?.channel).toBe("phone");

    const stranger = { ...actor, userId: "someone-else" };
    await expect(
      setRecruitingCandidateFocus(prisma, stranger, {
        candidateKey: person,
        scope: "role",
        roleId,
        starred: true,
      }),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      logRecruitingContactTouch(prisma, stranger, {
        candidateKey: person,
        channel: "phone",
        outcome: "x",
        closesReminderIds: [kept.id],
      }),
    ).rejects.toBeInstanceOf(IsolationError);
    expect((await listRecruitingCandidateFocus(prisma, stranger, {})).items).toEqual([]);
  });

  it("keeps the client and candidate promises separate and hands off only the role's people", async () => {
    const client = await createRecruitingReminder(prisma, actor, {
      roleId,
      title: "Get client feedback",
      dueAt: "2026-12-18T17:00:00.000Z",
      party: "client",
    });
    const update = await createRecruitingReminder(prisma, actor, {
      roleId,
      candidateKey: person,
      title: "Update the candidate",
      dueAt: "2026-12-20T17:00:00.000Z",
      party: "candidate",
    });
    expect([client.party, update.party]).toEqual(["client", "candidate"]);
    const handoff = await recruitingClientHandoff(prisma, actor, {
      roleId,
      candidateKeys: ["linkedin:/in/not-in-this-role"],
    });
    expect(handoff).toEqual({
      roleTitle: "Synthetic role",
      items: [],
      missing: ["linkedin:/in/not-in-this-role"],
    });
  });
});
