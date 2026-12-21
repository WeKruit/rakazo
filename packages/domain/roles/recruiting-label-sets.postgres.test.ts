import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb } from "../../db/src/client.js";
import {
  adminLabelOverview,
  adminLabelSet,
  freezeAdminLabelSet,
  saveAdminLabel,
} from "./recruiting-label-sets.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("blind label sets (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const staff = `label-staff-${suffix}`;
  const customer = `label-customer-${suffix}`;
  const spaceId = `label-space-${suffix}`;
  const staffRole = `label-role-staff-${suffix}`;
  const customerRole = `label-role-customer-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  async function role(owner: string, id: string) {
    await prisma.bot.create({
      data: { id: `${id}-bot`, userId: owner, spaceId, name: "Main", color: "blue" },
    });
    await prisma.thread.create({
      data: { id: `${id}-thread`, userId: owner, spaceId, botId: `${id}-bot` },
    });
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRole.create({
        data: {
          id,
          spaceId,
          userId: owner,
          sourceThreadId: `${id}-thread`,
          title: `Inference engineer ${id}`,
          revision: 1,
          currentRevisionId: `${id}-rev`,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: `${id}-rev`,
          roleId: id,
          revision: 1,
          criteria: [
            {
              id: "serving",
              priority: "hard",
              expression: { id: "serving-atom", kind: "atom", statement: "Production LLM serving" },
              sourceRefs: [],
              definitionQuestions: [],
            },
          ],
          sourceRefs: [],
          preferences: ["Bay Area"],
          definitionQuestions: [],
        },
      });
    });
    await prisma.run.create({
      data: {
        id: `${id}-run`,
        spaceId,
        botId: `${id}-bot`,
        threadId: `${id}-thread`,
        userId: owner,
        status: "completed",
        trigger: "user",
      },
    });
    await prisma.artifact.create({
      data: {
        id: `${id}-artifact`,
        spaceId,
        userId: owner,
        name: "rows",
        mimeType: "application/json",
        size: 1,
        hash: "a".repeat(64),
        storageKey: `${id}-artifact`,
      },
    });
    await prisma.externalEffect.create({
      data: {
        id: `${id}-page`,
        spaceId,
        runId: `${id}-run`,
        kind: "recruiting_rows",
        idempotencyKey: `${id}-page`,
        status: "completed",
        request: {},
      },
    });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId: `${id}-page`,
        roleId: id,
        roleRevisionId: `${id}-rev`,
        artifactId: `${id}-artifact`,
        artifactHash: "a".repeat(64),
        observedAt: new Date(),
        rowCount: 0,
      },
    });
  }

  async function person(roleId: string, key: string, rowIndex: number) {
    await prisma.recruitingCandidate.create({
      data: { roleId, candidateKey: key, grade: "Strong" },
    });
    await prisma.recruitingCandidateOccurrence.create({
      data: {
        pageId: `${roleId}-page`,
        rowIndex,
        roleId,
        candidateKey: key,
        name: `Name ${rowIndex}`,
        title: "Engineer",
        company: "Acme",
        location: "SF",
        issues: [],
        reason: "graded reason",
      },
    });
  }

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.create({
      data: { id: staff, name: "Staff", email: `${staff}@wekruit.com`, emailVerified: true },
    });
    await prisma.user.create({
      data: {
        id: customer,
        name: "Customer",
        email: `${customer}@example.test`,
        emailVerified: true,
      },
    });
    await prisma.organization.create({
      data: { id: spaceId, name: "Labels", slug: spaceId, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId: spaceId, name: "General", isDefault: true },
    });
    await role(staff, staffRole);
    await role(customer, customerRole);
    for (let n = 0; n < 3; n++) await person(staffRole, `linkedin:/in/p${n}-${suffix}`, n);
    await person(customerRole, `linkedin:/in/c0-${suffix}`, 0);
    // A role contact without a search row is not in Results.
    await prisma.recruitingCandidate.create({
      data: { roleId: staffRole, candidateKey: `contact:${suffix}`, contactName: "Test contact" },
    });
    await prisma.recruitingSavedProfile.create({
      data: {
        spaceId,
        ownerUserId: staff,
        personKey: `linkedin:/in/p0-${suffix}`,
        provider: "test",
        sourceEffectId: `${staffRole}-page`,
        fetchedAt: new Date(),
        profile: {
          headline: "Inference engineer",
          experience: [
            {
              title: "Engineer",
              company_name: "Acme",
              start_date: "2022",
              is_current: true,
              description: "Cut p99 latency",
            },
          ],
          education: [{ school_name: "State", degree: "BS", field_of_study: "CS" }],
          skills: ["CUDA"],
        },
      },
    });
  });

  afterAll(async () => {
    await prisma.recruitingRole.deleteMany({ where: { id: { in: [staffRole, customerRole] } } });
    await prisma.user.deleteMany({ where: { id: { in: [staff, customer] } } });
    await close();
  });

  it("offers and freezes only staff test roles, with their Results people only", async () => {
    const before = await adminLabelOverview(prisma, staff);
    expect(before.roles.map((r) => r.roleId)).toContain(staffRole);
    expect(before.roles.map((r) => r.roleId)).not.toContain(customerRole);
    expect(before.roles.find((r) => r.roleId === staffRole)?.people).toBe(3);

    expect(await freezeAdminLabelSet(prisma, staff, customerRole)).toBeNull();
    const set = await freezeAdminLabelSet(prisma, staff, staffRole);
    expect(set).toMatchObject({ roleId: staffRole, people: 3, labelled: 0 });

    // Later Results changes never move a frozen set.
    await person(staffRole, `linkedin:/in/late-${suffix}`, 9);
    expect(await freezeAdminLabelSet(prisma, staff, staffRole)).toMatchObject({
      id: set!.id,
      people: 3,
    });
    expect((await adminLabelOverview(prisma, staff)).roles.map((r) => r.roleId)).not.toContain(
      staffRole,
    );
  });

  it("shows profiles without the search's grade or reasons, in a per-labeller order, and keeps labels per labeller", async () => {
    const { sets } = await adminLabelOverview(prisma, staff);
    const setId = sets.find((s) => s.roleId === staffRole)!.id;
    const shown = (await adminLabelSet(prisma, staff, setId))!;
    expect(shown.requirements).toEqual([{ text: "Production LLM serving", hard: true }]);
    expect(shown.preferences).toEqual(["Bay Area"]);
    expect(JSON.stringify(shown)).not.toMatch(/Strong|graded reason/);
    const first = shown.people.find((p) => p.candidateKey === `linkedin:/in/p0-${suffix}`)!;
    expect(first).toMatchObject({
      headline: "Inference engineer",
      skills: ["CUDA"],
      experience: [
        { title: "Engineer", company: "Acme", dates: "2022 – now", description: "Cut p99 latency" },
      ],
      education: [{ school: "State", degree: "BS, CS" }],
      label: null,
    });
    expect((await adminLabelSet(prisma, staff, setId))!.people.map((p) => p.candidateKey)).toEqual(
      shown.people.map((p) => p.candidateKey),
    );

    const input = {
      setId,
      candidateKey: first.candidateKey,
      grade: "B" as const,
      reason: "Latency work, unclear scale",
    };
    expect(await saveAdminLabel(prisma, staff, input)).toEqual({ labelled: 1 });
    expect(
      await saveAdminLabel(prisma, staff, { ...input, grade: "A", changeMind: "If it was a demo" }),
    ).toEqual({ labelled: 1 });
    expect(
      await saveAdminLabel(prisma, staff, {
        ...input,
        candidateKey: `linkedin:/in/late-${suffix}`,
      }),
    ).toBeNull();
    const again = (await adminLabelSet(prisma, staff, setId))!;
    expect(again.people.find((p) => p.candidateKey === first.candidateKey)?.label).toEqual({
      grade: "A",
      reason: "Latency work, unclear scale",
      changeMind: "If it was a demo",
    });
    const otherView = (await adminLabelSet(prisma, customer, setId))!;
    expect(otherView.people.every((p) => p.label === null)).toBe(true);
    // The role's own records are untouched by labels.
    const candidate = await prisma.recruitingCandidate.findUnique({
      where: { roleId_candidateKey: { roleId: staffRole, candidateKey: first.candidateKey } },
    });
    expect(candidate).toMatchObject({ verdict: null, grade: "Strong" });
  });
});
