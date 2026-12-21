import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../db/src/client.js";
import { createDb, Prisma } from "../../db/src/client.js";
import { readContactLookups } from "./recruiting-native-contact-receipts.js";
import { ensureStageCandidateProfiles } from "../roles/recruiting-stage-contacts.js";
import { listRecruitingCandidates, openRecruitingRoleInTransaction } from "../roles/recruiting.js";
import { readRecruitingActivity, readRecruitingRoleOutreach } from "../roles/recruiting-analytics.js";
import type { Actor } from "@rakazo/contracts";
import {
  buildRecruitingContactPeople,
  buildRecruitingContactPeopleInTransaction,
  listRecruitingContacts,
  recruitingContactFacets,
  updateRecruitingContactTags,
} from "./recruiting-contacts.js";

/** Contacts reads the account's read model; in production the job queue rebuilds it. */
async function listBuilt(
  prisma: PrismaClient,
  actor: Actor,
  input: Parameters<typeof listRecruitingContacts>[2],
) {
  await buildRecruitingContactPeople(prisma, actor);
  return listRecruitingContacts(prisma, actor, input);
}

/** A rebuild of only these people writes the same rows as a rebuild of the whole account. */
async function expectKeyedBuildMatchesWhole(prisma: PrismaClient, actor: Actor, keys: string[]) {
  const rows = () => prisma.$queryRaw<unknown[]>`
    SELECT p.*, (SELECT jsonb_agg(r ORDER BY r.role_id) FROM recruiting_contact_person_roles r
      WHERE r.user_id = p.user_id AND r.space_id = p.space_id AND r.person_key = p.person_key) AS role_rows
    FROM recruiting_contact_people p WHERE p.user_id = ${actor.userId} AND p.space_id = ${actor.spaceId}
    ORDER BY p.person_key`;
  const queue = (key: string) => prisma.$executeRaw`
    INSERT INTO recruiting_contact_people_pending (user_id, space_id, person_key)
    VALUES (${actor.userId}, ${actor.spaceId}, ${key}) ON CONFLICT DO NOTHING`;
  await queue("*");
  await buildRecruitingContactPeople(prisma, actor);
  const whole = await rows();
  const people = keys.filter((key) => !key.startsWith("role:"));
  const roles = keys.filter((key) => key.startsWith("role:")).map((key) => key.slice(5));
  if (people.length)
    await prisma.$executeRaw`DELETE FROM recruiting_contact_people
      WHERE user_id = ${actor.userId} AND space_id = ${actor.spaceId} AND person_key IN (${Prisma.join(people)})`;
  if (roles.length) {
    // A role's rows go stale rather than missing: the role's people are found from them too.
    await prisma.$executeRaw`UPDATE recruiting_contact_people
      SET last_contacted = NULL, last_replied = NULL, status = 'stale'
      WHERE user_id = ${actor.userId} AND space_id = ${actor.spaceId} AND role_ids && ${roles}::text[]`;
    await prisma.$executeRaw`DELETE FROM recruiting_contact_person_roles
      WHERE user_id = ${actor.userId} AND space_id = ${actor.spaceId} AND role_id IN (${Prisma.join(roles)})`;
  }
  for (const key of keys) await queue(key);
  await buildRecruitingContactPeople(prisma, actor);
  expect(await rows()).toEqual(whole);
}

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("all-roles contacts (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `contacts-user-${suffix}`;
  const otherUserId = `contacts-other-${suffix}`;
  const spaceId = `contacts-space-${suffix}`;
  const actor = { userId, spaceId, email: "contacts@example.test", isDeploymentOwner: false };
  const other = { ...actor, userId: otherUserId };
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  async function role(owner: string, id: string, title: string) {
    const thread = `${id}-thread`;
    await prisma.bot.create({
      data: { id: `${id}-bot`, userId: owner, spaceId, name: "Main", color: "blue" },
    });
    await prisma.thread.create({
      data: { id: thread, userId: owner, spaceId, botId: `${id}-bot` },
    });
    await prisma.$transaction(async (tx) => {
      await tx.recruitingRole.create({
        data: {
          id,
          spaceId,
          userId: owner,
          sourceThreadId: thread,
          title,
          revision: 1,
          currentRevisionId: `${id}-rev`,
        },
      });
      await tx.recruitingRoleRevision.create({
        data: {
          id: `${id}-rev`,
          roleId: id,
          revision: 1,
          criteria: [],
          sourceRefs: [],
          preferences: [],
          definitionQuestions: [],
        },
      });
    });
    await prisma.run.create({
      data: {
        id: `${id}-run`,
        spaceId,
        botId: `${id}-bot`,
        threadId: thread,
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
  }

  async function saved(
    roleId: string,
    page: string,
    observedAt: string,
    people: {
      key: string;
      name: string;
      title?: string;
      company?: string;
      location?: string;
      shortlisted?: boolean;
    }[],
  ) {
    await prisma.externalEffect.create({
      data: {
        id: page,
        spaceId,
        runId: `${roleId}-run`,
        kind: "recruiting_rows",
        idempotencyKey: page,
        status: "completed",
        request: {},
      },
    });
    await prisma.recruitingCandidatePage.create({
      data: {
        effectId: page,
        roleId,
        roleRevisionId: `${roleId}-rev`,
        artifactId: `${roleId}-artifact`,
        artifactHash: "a".repeat(64),
        observedAt: new Date(observedAt),
        rowCount: people.length,
      },
    });
    for (const [rowIndex, person] of people.entries()) {
      await prisma.recruitingCandidate.upsert({
        where: { roleId_candidateKey: { roleId, candidateKey: person.key } },
        create: { roleId, candidateKey: person.key, shortlisted: person.shortlisted ?? false },
        update: {},
      });
      await prisma.recruitingCandidateOccurrence.create({
        data: {
          pageId: page,
          rowIndex,
          roleId,
          candidateKey: person.key,
          name: person.name,
          title: person.title ?? null,
          company: person.company ?? null,
          location: person.location ?? null,
          issues: [],
        },
      });
    }
  }

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    for (const id of [userId, otherUserId])
      await prisma.user.create({ data: { id, name: "Contacts", email: `${id}@example.test` } });
    await prisma.organization.create({
      data: { id: spaceId, name: "Contacts", slug: spaceId, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId: spaceId, name: "General", isDefault: true },
    });
    await role(userId, `${suffix}-backend`, "Backend Engineer");
    await role(userId, `${suffix}-sales`, "Sales Lead");
    await role(otherUserId, `${suffix}-foreign`, "Someone else's role");
    await saved(`${suffix}-backend`, `${suffix}-p1`, "2026-10-01T00:00:00Z", [
      {
        key: "linkedin:/in/ada",
        name: "Ada Lovelace",
        title: "Staff Engineer",
        company: "Acme",
        location: "Los Angeles",
        shortlisted: true,
      },
      {
        key: "linkedin:/in/bob",
        name: "✨ Bob Stone",
        title: "Backend Engineer",
        company: "Globex",
        location: "New York",
      },
    ]);
    await saved(`${suffix}-sales`, `${suffix}-p2`, "2026-10-05T00:00:00Z", [
      {
        key: "linkedin:/in/ada",
        name: "Ada Lovelace",
        title: "Staff Engineer",
        company: "Acme",
        location: "Los Angeles",
      },
      {
        key: "linkedin:/in/cy",
        name: "Cy 100%_off",
        title: "Account Executive",
        company: "Initech",
      },
    ]);
    await saved(`${suffix}-foreign`, `${suffix}-p3`, "2026-10-05T00:00:00Z", [
      { key: "linkedin:/in/ada", name: "Ada Lovelace (foreign)", title: "Foreign" },
    ]);
    const server = await prisma.mcpServer.create({
      data: {
        userId,
        spaceId,
        name: "Recruiting CRM",
        slug: `crm-${suffix}`,
        transport: "streamable_http",
        endpoint: "https://crm.example.test/mcp",
      },
    });
    const crmRole = await prisma.recruitingCrmRole.create({
      data: {
        spaceId,
        userId,
        mcpServerId: server.id,
        organizationId: "org",
        crmRoleId: "crm-role",
        clientId: "c",
        clientLabel: "Client",
        roleLabel: "Data Lead",
        syncedAt: new Date(),
      },
    });
    const ada = await prisma.recruitingCrmContact.create({
      data: {
        spaceId,
        userId,
        mcpServerId: server.id,
        organizationId: "org",
        crmCandidateId: "11111111-1111-4111-8111-111111111111",
        name: "Ada L.",
        identityKey: "li:linkedin.com/in/ada",
        email: "ada@example.test",
        contactStatus: "contacted",
        outreachStatus: "replied",
        stage: "interviewing",
        clientLabel: "Client",
        roleLabel: "Data Lead",
        syncedAt: new Date(),
        lastReplyAt: new Date("2026-10-20T00:00:00Z"),
        profile: { history: [], summary: "", skills: ["Rust", "Kafka"], sources: [] },
      },
    });
    await prisma.recruitingCrmContact.create({
      data: {
        spaceId,
        userId,
        mcpServerId: server.id,
        organizationId: "org",
        crmCandidateId: "22222222-2222-4222-8222-222222222222",
        name: "2026-10-12 11:15",
        identityKey: "em:dee@example.test",
        email: "dee@example.test",
        contactStatus: "new",
        outreachStatus: "",
        clientLabel: "Client",
        roleLabel: "Data Lead",
        syncedAt: new Date(),
      },
    });
    await prisma.recruitingCrmRoleContact.create({
      data: { roleId: crmRole.id, contactId: ada.id, syncedAt: new Date() },
    });
    await prisma.recruitingCrmLead.create({
      data: {
        spaceId,
        userId,
        mcpServerId: server.id,
        organizationId: "org",
        crmLeadId: "lead-1",
        crmCandidateId: "11111111-1111-4111-8111-111111111111",
        lastContactAt: new Date("2026-10-10T00:00:00Z"),
        mirrorSyncedAt: new Date(),
        syncedAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.recruitingCandidatePage.deleteMany({ where: { role: { spaceId } } });
      await prisma.organization.deleteMany({ where: { id: spaceId } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    } finally {
      await close();
    }
  });

  it("says a never-built list is being prepared instead of showing it empty", async () => {
    await prisma.$executeRaw`DELETE FROM recruiting_contact_people_builds
      WHERE user_id = ${userId} AND space_id = ${spaceId}`;
    expect(await listRecruitingContacts(prisma, actor, {})).toEqual({
      items: [],
      total: 0,
      nextCursor: null,
      preparing: true,
    });
    const built = await listBuilt(prisma, actor, {});
    expect(built.preparing).toBeUndefined();
    expect(built.total).toBeGreaterThan(0);
  });

  it("keeps existing rows visible but does not report an empty match until its owner's refresh commits", async () => {
    const roleId = `${suffix}-foreign`;
    const candidateKey = "linkedin:/in/bob";
    const input = { filters: { roleIds: [roleId], personKeys: [candidateKey] } };
    const read = () => listRecruitingContacts(prisma, other, input);
    await buildRecruitingContactPeople(prisma, actor);
    await buildRecruitingContactPeople(prisma, other);
    expect((await read()).preparing).toBeUndefined();
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey } });
    try {
      expect(await read()).toMatchObject({ total: 0, preparing: true });
      const visible = await listRecruitingContacts(prisma, other, {});
      expect(visible.items).toHaveLength(1);
      expect(visible.preparing).toBeUndefined();
      expect(await listRecruitingContacts(prisma, actor, input)).toEqual({ items: [], total: 0, nextCursor: null });
      await prisma.$transaction(async (tx) => {
        await buildRecruitingContactPeopleInTransaction(tx, other);
        expect((await read()).preparing).toBe(true);
      });
      const refreshed = await read();
      expect(refreshed).toMatchObject({ total: 1, items: [{ personKey: candidateKey }] });
      expect(refreshed.preparing).toBeUndefined();
    } finally {
      await prisma.recruitingCandidate.delete({ where: { roleId_candidateKey: { roleId, candidateKey } } });
      await buildRecruitingContactPeople(prisma, other);
    }
  });

  it("consumes an empty role change without removing existing Contacts", async () => {
    const before = await listBuilt(prisma, other, {});
    const roleId = `${suffix}-empty`;
    await role(otherUserId, roleId, "Empty role");
    expect(await buildRecruitingContactPeople(prisma, other)).toEqual({ people: before.total });
    expect(await listRecruitingContacts(prisma, other, {})).toEqual(before);
    const empty = { filters: { roleIds: [roleId] } };
    expect(await listRecruitingContacts(prisma, other, empty)).toEqual({ items: [], total: 0, nextCursor: null });
    await prisma.$executeRaw`UPDATE recruiting_contact_people_builds SET built_at = now() - interval '25 hours'
      WHERE user_id = ${otherUserId} AND space_id = ${spaceId}`;
    expect((await listRecruitingContacts(prisma, other, empty)).preparing).toBe(true);
    expect((await listBuilt(prisma, other, empty)).preparing).toBeUndefined();
  });

  it("builds nothing for an account deleted after its build was queued", async () => {
    const gone = { ...actor, userId: `contacts-gone-${suffix}` };
    expect(await buildRecruitingContactPeople(prisma, gone)).toEqual({ people: 0 });
  });

  it("queues no Contacts rebuild for the rows an account delete removes", async () => {
    const id = `contacts-leaving-${suffix}`;
    await prisma.user.create({ data: { id, name: "Leaving", email: `${id}@example.test` } });
    await prisma.organization.create({
      data: { id, name: "Leaving", slug: id, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id, organizationId: id, name: "General", isDefault: true },
    });
    const server = await prisma.mcpServer.create({
      data: {
        userId: id,
        spaceId: id,
        name: "Recruiting CRM",
        slug: `crm-${id}`,
        transport: "streamable_http",
        endpoint: "https://crm.example.test/mcp",
      },
    });
    const crmRole = await prisma.recruitingCrmRole.create({
      data: {
        spaceId: id,
        userId: id,
        mcpServerId: server.id,
        organizationId: "org",
        crmRoleId: "crm-role",
        clientId: "c",
        clientLabel: "Client",
        roleLabel: "Data Lead",
        syncedAt: new Date(),
      },
    });
    const contact = await prisma.recruitingCrmContact.create({
      data: {
        spaceId: id,
        userId: id,
        mcpServerId: server.id,
        organizationId: "org",
        crmCandidateId: "33333333-3333-4333-8333-333333333333",
        name: "Bo",
        identityKey: "em:bo@example.test",
        email: "bo@example.test",
        contactStatus: "new",
        outreachStatus: "",
        clientLabel: "Client",
        roleLabel: "Data Lead",
        syncedAt: new Date(),
      },
    });
    await prisma.recruitingCrmRoleContact.create({
      data: { roleId: crmRole.id, contactId: contact.id, syncedAt: new Date() },
    });
    await prisma.$executeRaw`DELETE FROM recruiting_contact_people_pending WHERE space_id = ${id}`;

    await prisma.organization.delete({ where: { id } });
    await prisma.user.delete({ where: { id } });

    const queued = await prisma.$queryRaw<{ person_key: string }[]>`
      SELECT person_key FROM recruiting_contact_people_pending WHERE space_id = ${id} OR user_id = ${id}`;
    expect(queued).toEqual([]);
  });

  it("keeps two CRM records with a shared email separate in the account Contacts index", async () => {
    const base = await prisma.recruitingCrmContact.findFirstOrThrow({
      where: { spaceId, userId, email: "dee@example.test" },
    });
    const extra = await prisma.recruitingCrmContact.create({
      data: {
        spaceId,
        userId,
        organizationId: base.organizationId,
        mcpServerId: base.mcpServerId,
        crmCandidateId: "77777777-7777-4777-8777-777777777777",
        name: "Other Dee",
        email: base.email,
        identityKey: base.identityKey,
        contactStatus: "new",
        outreachStatus: "",
        clientLabel: base.clientLabel,
        roleLabel: base.roleLabel,
        syncedAt: new Date(),
      },
    });
    try {
      const page = await listBuilt(prisma, actor, {
        filters: { query: "dee@example.test" },
      });
      expect(page.items.map((row) => row.personKey).sort()).toEqual(
        [`crm:${base.id}`, `crm:${extra.id}`].sort(),
      );
      // Exactly the ticked or named people (export from chat, 12-15).
      const picked = await listBuilt(prisma, actor, { filters: { personKeys: [`crm:${extra.id}`] } });
      expect(picked.items.map((row) => row.personKey)).toEqual([`crm:${extra.id}`]);
      const account = await listBuilt(prisma, actor, { filters: {} });
      expect(
        account.items
          .filter((row) => row.email === base.email)
          .map((row) => row.personKey)
          .sort(),
      ).toEqual([`crm:${base.id}`, `crm:${extra.id}`].sort());
      await prisma.recruitingCrmContact.update({
        where: { id: extra.id },
        data: { archivedAt: new Date() },
      });
      const afterArchive = await listBuilt(prisma, actor, { filters: {} });
      expect(
        afterArchive.items.filter((row) => row.email === base.email).map((row) => row.personKey),
      ).toEqual([base.identityKey]);
    } finally {
      await prisma.recruitingCrmContact.delete({ where: { id: extra.id } });
    }
  });

  it("lists each person once across roles and the CRM, owner-scoped", async () => {
    const page = await listBuilt(prisma, actor, {});
    expect(page.total).toBe(4);
    expect(page.items.map((item) => item.name)).toEqual([
      "Ada Lovelace",
      "✨ Bob Stone",
      "Cy 100%_off",
      "2026-10-12 11:15",
    ]);
    const ada = page.items[0]!;
    expect(ada.roles.map((role) => role.title)).toEqual([
      "Backend Engineer",
      "Data Lead",
      "Sales Lead",
    ]);
    expect(ada.status).toBe("interviewing");
    expect(ada.email).toBe("ada@example.test");
    expect(ada.lastContactedAt).toBe("2026-10-10T00:00:00.000Z");
    expect(ada.lastRepliedAt).toBe("2026-10-20T00:00:00.000Z");
    expect(ada.addedAt).toBe("2026-10-01T00:00:00.000Z");
    expect(JSON.stringify(page)).not.toContain("foreign");
    const theirs = await listBuilt(prisma, other, {});
    expect(theirs.items.map((item) => item.name)).toEqual(["Ada Lovelace (foreign)"]);
  });

  it("rebuilds only the people a change touched, to the same rows a whole-account build writes", async () => {
    const pending = () => prisma.$queryRaw<{ person_key: string }[]>`
      SELECT DISTINCT person_key FROM recruiting_contact_people_pending
      WHERE user_id = ${userId} AND space_id = ${spaceId} ORDER BY person_key`;
    await buildRecruitingContactPeople(prisma, actor);
    // A sync pass re-confirming CRM rows changes nothing: no rebuild is recorded.
    await prisma.recruitingCrmContact.updateMany({
      where: { userId, spaceId },
      data: { syncedAt: new Date() },
    });
    expect(await pending()).toEqual([]);
    const candidate = await prisma.recruitingCandidate.findFirstOrThrow({
      where: { role: { userId, spaceId }, shortlisted: false },
    });
    await prisma.recruitingCandidate.update({
      where: { roleId_candidateKey: { roleId: candidate.roleId, candidateKey: candidate.candidateKey } },
      data: { shortlisted: true },
    });
    try {
      expect(await pending()).toEqual([{ person_key: candidate.candidateKey }]);
      await expectKeyedBuildMatchesWhole(prisma, actor, [candidate.candidateKey]);
      expect(await pending()).toEqual([]);
    } finally {
      await prisma.recruitingCandidate.update({
        where: { roleId_candidateKey: { roleId: candidate.roleId, candidateKey: candidate.candidateKey } },
        data: { shortlisted: false },
      });
      await buildRecruitingContactPeople(prisma, actor);
    }
  });

  it("rebuilds only the people of a CRM contact whose fields, stats, identity or presence changed", async () => {
    const pending = () => prisma.$queryRaw<{ person_key: string }[]>`
      SELECT DISTINCT person_key FROM recruiting_contact_people_pending
      WHERE user_id = ${userId} AND space_id = ${spaceId} ORDER BY person_key`;
    const rows = () => prisma.$queryRaw<{ person_key: string; status: string | null }[]>`
      SELECT * FROM recruiting_contact_people
      WHERE user_id = ${userId} AND space_id = ${spaceId} ORDER BY person_key`;
    const ada = await prisma.recruitingCrmContact.findFirstOrThrow({
      where: { userId, spaceId, crmCandidateId: "11111111-1111-4111-8111-111111111111" },
    });
    const lead = { userId, spaceId, crmLeadId: "lead-1" };
    await buildRecruitingContactPeople(prisma, actor);
    const before = await rows();
    try {
      await prisma.recruitingCrmContact.update({ where: { id: ada.id }, data: { stage: "offer" } });
      await prisma.recruitingCrmLead.updateMany({
        where: lead,
        data: { lastContactAt: new Date("2026-11-01T00:00:00Z") },
      });
      expect(await pending()).toEqual([{ person_key: `crmc:${ada.id}` }]);
      // Rows the build leaves stale were not rebuilt.
      await prisma.$executeRaw`UPDATE recruiting_contact_people SET status = 'stale'
        WHERE user_id = ${userId} AND space_id = ${spaceId}`;
      await buildRecruitingContactPeople(prisma, actor);
      const keyed = await rows();
      const rebuilt = keyed.filter((row) => row.status !== "stale");
      expect(rebuilt).toHaveLength(1);
      await prisma.$executeRaw`INSERT INTO recruiting_contact_people_pending (user_id, space_id, person_key)
        VALUES (${userId}, ${spaceId}, '*')`;
      await buildRecruitingContactPeople(prisma, actor);
      const whole = await rows();
      expect(whole.find((row) => row.person_key === rebuilt[0]!.person_key)).toEqual(rebuilt[0]);
      expect(before.find((row) => row.person_key === rebuilt[0]!.person_key)).not.toEqual(rebuilt[0]);
      // A contact added, archived or removed under an identity regroups only that identity's
      // people: the keyed build writes what a whole build writes, old rows gone.
      const people = () => prisma.$queryRaw<unknown[]>`
        SELECT p.*, (SELECT jsonb_agg(r ORDER BY r.role_id) FROM recruiting_contact_person_roles r
          WHERE r.user_id = p.user_id AND r.space_id = p.space_id AND r.person_key = p.person_key) AS role_rows
        FROM recruiting_contact_people p WHERE p.user_id = ${userId} AND p.space_id = ${spaceId}
        ORDER BY p.person_key`;
      const keyedMatchesWhole = async () => {
        expect((await pending()).map((row) => row.person_key)).not.toContain("*");
        await buildRecruitingContactPeople(prisma, actor);
        const keyedRows = await people();
        await prisma.$executeRaw`INSERT INTO recruiting_contact_people_pending (user_id, space_id, person_key)
          VALUES (${userId}, ${spaceId}, '*')`;
        await buildRecruitingContactPeople(prisma, actor);
        expect(keyedRows).toEqual(await people());
      };
      const twin = await prisma.recruitingCrmContact.create({
        data: {
          spaceId,
          userId,
          mcpServerId: ada.mcpServerId,
          organizationId: "org",
          crmCandidateId: "33333333-3333-4333-8333-333333333333",
          name: "Ada Twin",
          identityKey: ada.identityKey,
          contactStatus: "new",
          outreachStatus: "",
          clientLabel: "Client",
          roleLabel: "Data Lead",
          syncedAt: new Date(),
        },
      });
      await keyedMatchesWhole();
      await prisma.recruitingCrmContact.update({ where: { id: twin.id }, data: { archivedAt: new Date() } });
      await keyedMatchesWhole();
      await prisma.recruitingCrmContact.update({ where: { id: twin.id }, data: { archivedAt: null } });
      await keyedMatchesWhole();
      await prisma.recruitingCrmContact.delete({ where: { id: twin.id } });
      await keyedMatchesWhole();
      await prisma.recruitingCrmContact.update({
        where: { id: ada.id },
        data: { identityKey: "li:linkedin.com/in/ada-l" },
      });
      await keyedMatchesWhole();
    } finally {
      await prisma.recruitingCrmContact.update({
        where: { id: ada.id },
        data: { stage: ada.stage, identityKey: ada.identityKey },
      });
      await prisma.recruitingCrmLead.updateMany({
        where: lead,
        data: { lastContactAt: new Date("2026-10-10T00:00:00Z") },
      });
      await buildRecruitingContactPeople(prisma, actor);
    }
  });

  it("records a changed person without waiting for a build or writer that holds the same person", async () => {
    const record = (key: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
        await tx.$executeRaw`SELECT public.rakazo_queue_contact_people_build(${userId}, ${spaceId}, false, ${key})`;
      });
    await record("waiting-person");
    // A build that took the record and has not committed, and a writer that recorded the same
    // person and has not committed, both leave a new record free to commit at once.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let taken!: () => void;
    const tookRows = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const build = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`DELETE FROM recruiting_contact_people_pending
        WHERE user_id = ${userId} AND space_id = ${spaceId}`;
      await tx.$executeRaw`SELECT public.rakazo_queue_contact_people_build(${userId}, ${spaceId}, false, ${"waiting-person"})`;
      taken();
      await held;
    });
    await tookRows;
    try {
      await expect(record("waiting-person")).resolves.toBeUndefined();
    } finally {
      release();
      await build;
    }
    await buildRecruitingContactPeople(prisma, actor);
  });

  it("shows a CRM contact without a LinkedIn or email identity with its role and mail", async () => {
    const server = await prisma.mcpServer.findFirstOrThrow({ where: { userId, spaceId } });
    const role = await prisma.recruitingCrmRole.findFirstOrThrow({ where: { userId, spaceId } });
    const crmCandidateId = "33333333-3333-4333-8333-333333333333";
    const fay = await prisma.recruitingCrmContact.create({
      data: {
        spaceId,
        userId,
        mcpServerId: server.id,
        organizationId: "org",
        crmCandidateId,
        name: "Fay No-Identity",
        contactStatus: "new",
        outreachStatus: "",
        clientLabel: "Client",
        roleLabel: "Data Lead",
        syncedAt: new Date(),
      },
    });
    await prisma.recruitingCrmRoleContact.create({
      data: { roleId: role.id, contactId: fay.id, syncedAt: new Date() },
    });
    await prisma.recruitingCrmMessage.create({
      data: {
        spaceId,
        userId,
        mcpServerId: server.id,
        organizationId: "org",
        crmMessageId: "fay-mail",
        crmCandidateId,
        crmRoleId: "crm-role",
        direction: "received",
        recipients: [],
        sentAt: new Date("2026-10-21T00:00:00Z"),
        syncedAt: new Date(),
      },
    });
    try {
      const page = await listBuilt(prisma, actor, {
        filters: { query: "No-Identity" },
      });
      expect(page.items).toHaveLength(1);
      const person = page.items[0]!;
      expect(person.personKey).toBe(`crm:${fay.id}`);
      expect(person.roles.map((item) => item.title)).toEqual(["Data Lead"]);
      expect(person.lastRepliedAt).toBe("2026-10-21T00:00:00.000Z");
    } finally {
      await prisma.recruitingCrmMessage.deleteMany({ where: { crmMessageId: "fay-mail" } });
      await prisma.recruitingCrmContact.delete({ where: { id: fay.id } });
    }
  });

  it("shows no name for a CRM contact whose name is only its LinkedIn address", async () => {
    const server = await prisma.mcpServer.findFirstOrThrow({ where: { userId, spaceId } });
    const gus = await prisma.recruitingCrmContact.create({
      data: {
        spaceId,
        userId,
        mcpServerId: server.id,
        organizationId: "org",
        crmCandidateId: "44444444-4444-4444-8444-444444444444",
        name: "https://www.linkedin.com/in/Gus-Url-Name/",
        linkedinUrl: "https://www.linkedin.com/in/gus-url-name",
        identityKey: "li:linkedin.com/in/gus-url-name",
        title: "Url Name Probe",
        contactStatus: "new",
        outreachStatus: "",
        clientLabel: "Client",
        roleLabel: "Data Lead",
        syncedAt: new Date(),
      },
    });
    try {
      const page = await listBuilt(prisma, actor, { filters: { query: "Url Name Probe" } });
      expect(page.items.map((item) => [item.name, item.linkedinUrl])).toEqual([
        [null, "https://www.linkedin.com/in/gus-url-name"],
      ]);
    } finally {
      await prisma.recruitingCrmContact.delete({ where: { id: gus.id } });
    }
  });

  it("narrows text matches before aggregation without changing canonical identity or literal matching", async () => {
    const search = (query: string, owner = actor) =>
      listBuilt(prisma, owner, { filters: { query }, limit: 8 });
    expect((await search("Ada")).items.map((person) => person.name)).toEqual(["Ada Lovelace"]);
    // A secondary CRM spelling must not replace the canonical product name to manufacture a match.
    expect((await search("Ada L.")).items).toEqual([]);
    expect((await search("100%")).items.map((person) => person.name)).toEqual(["Cy 100%_off"]);
    expect((await search("100%", other)).items).toEqual([]);
  });

  it("filters, sorts and pages in the database", async () => {
    const first = await listBuilt(prisma, actor, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBe("2");
    const second = await listBuilt(prisma, actor, {
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.name)).toEqual(["Cy 100%_off", "2026-10-12 11:15"]);
    expect(second.nextCursor).toBeNull();
    const names = async (filters: Parameters<typeof listRecruitingContacts>[2]["filters"]) =>
      (await listBuilt(prisma, actor, { filters })).items.map((item) => item.name);
    expect(await names({ roleIds: [`${suffix}-sales`] })).toEqual(["Ada Lovelace", "Cy 100%_off"]);
    expect(await names({ company: "glob" })).toEqual(["✨ Bob Stone"]);
    expect(await names({ location: "los angeles" })).toEqual(["Ada Lovelace"]);
    expect(await names({ title: "engineer" })).toEqual(["Ada Lovelace", "✨ Bob Stone"]);
    expect(await names({ skills: "kafka" })).toEqual(["Ada Lovelace"]);
    expect(await names({ query: "100%" })).toEqual(["Cy 100%_off"]);
    expect(await names({ query: "%" })).toEqual(["Cy 100%_off"]);
    expect(await names({ contacted: true })).toEqual(["Ada Lovelace"]);
    expect(await names({ replied: false })).toEqual([
      "✨ Bob Stone",
      "Cy 100%_off",
      "2026-10-12 11:15",
    ]);
    expect(await names({ statuses: ["saved"] })).toEqual(["✨ Bob Stone", "Cy 100%_off"]);
    expect(await names({ shortlisted: true })).toEqual(["Ada Lovelace"]);
    expect(
      await names({ addedAfter: "2026-10-02T00:00:00Z", addedBefore: "2026-10-30T00:00:00Z" }),
    ).toEqual(["Cy 100%_off"]);
    const recent = await listBuilt(prisma, actor, { sort: "replied" });
    expect(recent.items[0]!.name).toBe("Ada Lovelace");
  });

  it("searches and displays newly saved profile email and media only for the exact owner", async () => {
    const personKey = "linkedin:/in/bob";
    const profile = {
      headline: "Backend Engineer",
      profileImageUrl: "https://img.example/bob.jpg",
      email: "source-bob@example.test",
      githubUrl: "https://github.com/synthetic-bob",
      websiteUrl: "https://bob.example/",
      stackOverflowUrl: null,
      experience: [
        {
          company_name: "Globex",
          title: "Backend Engineer",
          is_current: true,
          company_logo_url: "https://img.example/globex.png",
          company_url: null,
          company_linkedin_url: null,
          company_industry: null,
          company_size: null,
          location: null,
          start_date: null,
          end_date: null,
          description: null,
        },
      ],
      education: [
        {
          school_name: "Example School",
          school_logo_url: "https://img.example/school.png",
          school_url: null,
          degree: null,
          field_of_study: null,
          start_date: null,
          end_date: null,
        },
      ],
    };
    await prisma.recruitingSavedProfile.createMany({
      data: [
        {
          ownerUserId: userId,
          spaceId,
          personKey,
          provider: "supplied",
          sourceEffectId: `${suffix}-p1`,
          fetchedAt: new Date(),
          profile,
        },
        {
          ownerUserId: otherUserId,
          spaceId,
          personKey,
          provider: "supplied",
          sourceEffectId: `${suffix}-p3`,
          fetchedAt: new Date(),
          profile: { ...profile, email: "foreign-bob@example.test" },
        },
      ],
    });
    try {
      const page = await listBuilt(prisma, actor, {
        filters: { query: "source-bob@example.test" },
      });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({
        personKey,
        email: profile.email,
        profileImageUrl: profile.profileImageUrl,
        companyLogoUrl: profile.experience[0]!.company_logo_url,
        schoolLogoUrl: profile.education[0]!.school_logo_url,
        savedProfile: {
          email: profile.email,
          githubUrl: profile.githubUrl,
          websiteUrl: profile.websiteUrl,
        },
      });
      expect(
        (
          await listBuilt(prisma, actor, {
            filters: { query: "foreign-bob@example.test" },
          })
        ).items,
      ).toEqual([]);
    } finally {
      await prisma.recruitingSavedProfile.deleteMany({
        where: { spaceId, personKey, ownerUserId: { in: [userId, otherUserId] } },
      });
    }
  });

  it("tags people and filters by tag; another user's tags stay separate", async () => {
    await updateRecruitingContactTags(prisma, actor, {
      personKeys: ["linkedin:/in/bob", "linkedin:/in/cy"],
      add: ["Hot"],
      remove: [],
    });
    await updateRecruitingContactTags(prisma, actor, {
      personKeys: ["linkedin:/in/bob"],
      add: ["Hot"],
      remove: [],
    });
    await updateRecruitingContactTags(prisma, other, {
      personKeys: ["linkedin:/in/ada"],
      add: ["Theirs"],
      remove: [],
    });
    const tagged = await listBuilt(prisma, actor, { filters: { tags: ["Hot"] } });
    expect(tagged.items.map((item) => [item.name, item.tags])).toEqual([
      ["✨ Bob Stone", ["Hot"]],
      ["Cy 100%_off", ["Hot"]],
    ]);
    await updateRecruitingContactTags(prisma, actor, {
      personKeys: ["linkedin:/in/cy"],
      add: [],
      remove: ["Hot"],
    });
    const facets = await recruitingContactFacets(prisma, actor);
    expect(facets.tags).toEqual(["Hot"]);
    expect(facets.roles.map((role) => role.title)).toEqual([
      "Backend Engineer",
      "Data Lead",
      "Sales Lead",
    ]);
    expect(facets.statuses).toEqual(expect.arrayContaining(["interviewing", "new", "shortlisted"]));
  });

  it("leaves out roles whose chat was archived", async () => {
    const groupId = `${suffix}-archived-group`;
    await prisma.chatGroup.create({
      data: { id: groupId, spaceId, userId, name: "Sales chat", archivedAt: new Date() },
    });
    const thread = `${suffix}-sales-thread`;
    // A thread belongs to a bot or a group, never both.
    await prisma.thread.update({ where: { id: thread }, data: { groupId, botId: null } });
    try {
      const facets = await recruitingContactFacets(prisma, actor);
      expect(facets.roles.map((role) => role.title)).not.toContain("Sales Lead");
      const page = await listBuilt(prisma, actor, {});
      const titles = page.items.flatMap((item) => item.roles.map((role) => role.title));
      expect(titles).not.toContain("Sales Lead");
      expect(titles).toContain("Backend Engineer");
    } finally {
      await prisma.thread.update({
        where: { id: thread },
        data: { groupId: null, botId: `${suffix}-sales-bot` },
      });
      await prisma.chatGroup.delete({ where: { id: groupId } });
    }
  });
  it("announces inbox, shortlist and committed Contacts changes only to their owner", async () => {
    const candidateKey = `shortlist-signal-${suffix}`;
    const listener = new pg.Client({ connectionString: databaseUrl });
    await listener.connect();
    const notices: unknown[] = [];
    listener.on("notification", (note) => {
      const { topic, payload } = JSON.parse(note.payload ?? "{}");
      if (!topic?.startsWith(`space:${spaceId}:user:`)) return;
      const change = JSON.parse(payload);
      if (change.table === "recruiting_inbox_messages" || change.table === "recruiting_contact_people_builds" || change.candidateKey === candidateKey)
        notices.push({ topic, ...change });
    });
    try {
      await listener.query("LISTEN rakazo_events");
      for (const [owner, roleId, threadId] of [
        [userId, `${suffix}-backend`, null],
        [otherUserId, null, `${suffix}-foreign-thread`],
      ] as const) {
        const id = `mail-${owner}`;
        const change = {
          topic: `space:${spaceId}:user:${owner}`, type: "recruiting.changed",
          table: "recruiting_inbox_messages", roleId, candidateKey: null, person: null,
        };
        await prisma.recruitingInboxMessage.create({ data: {
          id, spaceId, userId: owner, roleId, threadId, originKey: id, dedupeKey: id,
          sourceId: id, sourceKind: "gmail", observedAt: new Date(), searchText: "private", email: {},
        } });
        await prisma.recruitingInboxMessage.update({ where: { id }, data: { searchText: "updated" } });
        await prisma.recruitingInboxMessage.delete({ where: { id } });
        await listener.query("SELECT 1");
        expect(notices.splice(0)).toEqual([change, change, change]);

        await prisma.$transaction(async (tx) => {
          await buildRecruitingContactPeopleInTransaction(tx, { ...actor, userId: owner });
          await listener.query("SELECT 1");
          expect(notices).toEqual([]);
        });
        await listener.query("SELECT 1");
        expect(notices.splice(0)).toEqual([
          { ...change, table: "recruiting_contact_people_builds", roleId: null },
        ]);

        const key = { roleId: roleId ?? `${suffix}-foreign`, candidateKey };
        const where = { roleId_candidateKey: key };
        const shortlisted = owner === otherUserId;
        await prisma.recruitingCandidate.create({ data: { ...key, shortlisted } });
        for (const value of [shortlisted, !shortlisted, shortlisted])
          await prisma.recruitingCandidate.update({ where, data: { grade: "Strong", shortlisted: value } });
        await listener.query("SELECT 1");
        const candidate = { ...change, table: "recruiting_candidates", ...key };
        expect(notices.splice(0)).toEqual([
          { ...candidate, person: shortlisted ? { grade: null, shortlisted } : { grade: null } },
          { ...candidate, person: { grade: "Strong" } },
          { ...candidate, person: { grade: "Strong", shortlisted: !shortlisted } },
          { ...candidate, person: { grade: "Strong", shortlisted } },
        ]);
      }
    } finally {
      await listener.end();
      await prisma.recruitingCandidate.deleteMany({ where: { candidateKey } });
    }
  });

  // Send-at-night play 12-12: each Sequence page read re-saved its campaign observation with a new
  // observedAt, the change re-read the page, and the page re-read every second until it closed.
  it("announces a campaign change, not a re-read that found the campaign unchanged", async () => {
    const roleId = `${suffix}-observed`;
    await role(userId, roleId, "Observed campaign");
    const mail = await prisma.mcpServer.create({
      data: { spaceId, userId, slug: `observed-${suffix}`, name: "Outreach", transport: "streamable_http", endpoint: "https://mcp.instantly.ai/mcp" },
    });
    const campaign = await prisma.recruitingRoleCampaign.create({
      data: { spaceId, userId, roleId, mcpServerId: mail.id, key: `${roleId}-c`, link: "own", campaignId: `${roleId}-c`, state: {} },
    });
    const listener = new pg.Client({ connectionString: databaseUrl });
    await listener.connect();
    const tables: string[] = [];
    listener.on("notification", (note) => {
      const payload = JSON.parse(JSON.parse(note.payload ?? "{}").payload ?? "{}");
      if (payload.roleId === roleId) tables.push(payload.table);
    });
    await listener.query("LISTEN rakazo_events");
    const observe = async (observedAt: string, status: number) => {
      const observation = { version: 1, sourceRevision: 1, observedAt, campaign: { id: campaign.campaignId, status } };
      // As the Sequence page's own cache write does: the observation only, updatedAt left alone.
      await prisma.$executeRaw`UPDATE recruiting_role_campaigns
        SET state=jsonb_set(state,'{__rakazoSequenceObservation}',${JSON.stringify(observation)}::jsonb)
        WHERE id=${campaign.id}`;
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    try {
      await observe("2026-12-12T07:00:00.000Z", 1);
      expect(tables).toEqual(["recruiting_role_campaigns"]);
      await observe("2026-12-12T07:00:01.000Z", 1);
      await observe("2026-12-12T07:00:02.000Z", 1);
      expect(tables).toHaveLength(1);
      await observe("2026-12-12T07:00:03.000Z", 2);
      expect(tables).toHaveLength(2);
    } finally {
      await listener.end();
    }
  });

  it("counts only confirmed outreach to one identity in the requested product role", async () => {
    const first = `${suffix}-mail-first`;
    const second = `${suffix}-mail-second`;
    for (const id of [first, second]) {
      await role(userId, id, "Mail activity");
      await saved(id, `${id}-page`, "2026-10-01T00:00:00Z", [
        { key: "a", name: "Candidate A" },
        { key: "b", name: "Candidate B" },
        { key: "c", name: "Candidate C" },
      ]);
      await prisma.recruitingCandidateOccurrence.updateMany({
        where: { roleId: id, candidateKey: "b" },
        data: { email: "b@example.test" },
      });
    }
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        slug: `gmail-${suffix}`,
        name: "Gmail",
        transport: "streamable_http",
        endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      },
    });
    const mail = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        slug: `mail-${suffix}`,
        name: "Outreach",
        transport: "streamable_http",
        endpoint: "https://mcp.instantly.ai/mcp",
      },
    });
    const at = "2026-10-12T10:00:00.000Z";
    const later = "2026-10-13T15:30:00.000Z";
    const campaignId = `${first}-campaign`;
    await prisma.recruitingRoleCampaign.create({
      data: {
        spaceId,
        userId,
        roleId: first,
        mcpServerId: mail.id,
        key: campaignId,
        link: "own",
        campaignId,
        state: { leads: { a: { email: "a@example.test" }, c: { email: "c@example.test" } } },
      },
    });
    const send = (email: string, sent: boolean) => ({
      structuredContent: {
        sent,
        to: email,
        messageId: sent ? "provider-message" : null,
        sentAt: later,
      },
    });
    await prisma.externalEffect.createMany({
      data: [
        {
          kind: "instantly__instantly__activate_campaign",
          status: "completed",
          result: {
            structuredContent: {
              source: "local_native_instantly_rest",
              result: {
                campaignId,
                emailed: ["a@example.test"],
                emailedAt: { "a@example.test": at },
                notEmailedYet: ["c@example.test"],
              },
            },
          },
        },
        {
          kind: `mcp__${server.slug}__send_message`,
          status: "completed",
          result: send("b@example.test", true),
        },
        {
          kind: `mcp__${server.slug}__send_message`,
          status: "uncertain",
          result: send("c@example.test", true),
        },
        {
          kind: `mcp__${server.slug}__send_message`,
          status: "completed",
          result: send("c@example.test", false),
        },
      ].map((effect, i) => ({
        ...effect,
        spaceId,
        runId: `${first}-run`,
        request: {},
        idempotencyKey: `${first}-effect-${i}`,
      })),
    });
    const contacts = (roleId: string, contacted: boolean, cursor?: string) =>
      listBuilt(prisma, actor, {
        filters: { roleIds: [roleId], contacted },
        sort: "contacted",
        limit: 1,
        cursor,
      });
    const effectKey = `${first}-effect-0`;
    const receipt = async () => {
      const [row] = await prisma.$queryRaw<{ projected: unknown }[]>`
        SELECT "campaignContactReceipt" AS projected FROM external_effects WHERE "idempotencyKey"=${effectKey}`;
      if (!row) throw new Error("Expected the original delivery receipt");
      return row.projected;
    };
    expect(await receipt()).toEqual({ campaign: campaignId, delivered: { "a@example.test": at } });
    await prisma.externalEffect.update({ where: { idempotencyKey: effectKey }, data: { status: "uncertain" } });
    expect(await receipt()).toBeNull();
    expect((await contacts(first, true)).total).toBe(1);
    await prisma.externalEffect.update({ where: { idempotencyKey: effectKey }, data: { status: "completed" } });
    expect(await receipt()).toEqual({ campaign: campaignId, delivered: { "a@example.test": at } });
    const one = await contacts(first, true);
    const activity = await readRecruitingActivity(prisma, actor, {
      roleId: first,
      since: "2026-10-11T00:00:00Z",
      until: "2026-10-14T00:00:00Z",
    });
    expect(activity.roles).toHaveLength(1);
    expect(activity.roles[0]).toMatchObject({
      roleId: first,
      emailedPeople: 2,
      repliedPeople: 0,
      mail: "stored",
    });
    for (const sort of ["contacted", "replied"] as const) {
      const full = await listBuilt(prisma, actor, { sort, limit: 100 });
      const expected = full.items.filter((row) => sort === "contacted" ? row.lastContactedAt : row.lastRepliedAt);
      const filters = { [sort]: true };
      const firstPage = await listBuilt(prisma, actor, { filters, sort, limit: 1 });
      expect(firstPage.total).toBe(expected.length);
      expect(firstPage.items).toEqual(expected.slice(0, 1));
      if (expected.length > 1) {
        expect(firstPage.nextCursor).toBe("1");
        const rest = await listBuilt(prisma, actor, {
          filters, sort, limit: 100, cursor: firstPage.nextCursor!,
        });
        expect(rest.items).toEqual(expected.slice(1));
      }
    }
    expect(one.total).toBe(2);
    expect(one.items.map((p) => [p.name, p.lastContactedAt])).toEqual([["Candidate B", later]]);
    expect(
      (await contacts(first, true, one.nextCursor!)).items.map((p) => [p.name, p.lastContactedAt]),
    ).toEqual([["Candidate A", at]]);
    expect((await contacts(first, false)).items.map((p) => p.name)).toEqual(["Candidate C"]);
    expect((await contacts(second, true)).total).toBe(0);
    expect(
      (
        await listBuilt(prisma, other, {
          filters: { roleIds: [first], contacted: true },
        })
      ).total,
    ).toBe(0);
    const incoming = {
      id: `${first}-incoming`,
      spaceId,
      userId,
      roleId: first,
      originKey: "fixture",
      dedupeKey: "b-reply",
      sourceId: server.id,
      sourceKind: "observed",
      observedAt: new Date(later),
      messageAt: new Date(later),
      direction: "received",
      searchText: "reply",
      email: { sender: "B@EXAMPLE.TEST", recipients: ["recruiter@example.test"] },
    };
    await prisma.recruitingInboxMessage.create({ data: incoming });
    const replies = () =>
      listBuilt(prisma, actor, { filters: { roleIds: [first], replied: true } });
    expect((await replies()).items.map((p) => [p.name, p.lastRepliedAt])).toEqual([
      ["Candidate B", later],
    ]);
    // Home counts the same stored mail as Contacts, and a role with none as zero.
    expect(await readRecruitingRoleOutreach(prisma, actor, [first, second])).toEqual(
      new Map([
        [first, { contacted: 2, replied: 1 }],
        [second, { contacted: 0, replied: 0 }],
      ]),
    );
    expect((await readRecruitingRoleOutreach(prisma, other, [first])).get(first)).toEqual({
      contacted: 0,
      replied: 0,
    });
    // Addresses also come from the recruiter's saved profile, and a sent message counts each recipient.
    await prisma.recruitingSavedProfile.create({
      data: {
        ownerUserId: userId,
        spaceId,
        personKey: "a",
        provider: "supplied",
        sourceEffectId: `${second}-profile`,
        fetchedAt: new Date(),
        profile: { email: " Saved-A@Example.TEST " },
      },
    });
    await prisma.recruitingInboxMessage.create({
      data: {
        ...incoming,
        id: `${second}-sent`,
        roleId: second,
        dedupeKey: "second-sent",
        direction: "sent",
        email: {
          sender: "recruiter@example.test",
          recipients: [" saved-a@example.test ", "B@example.test"],
        },
      },
    });
    expect((await readRecruitingRoleOutreach(prisma, actor, [second])).get(second)).toEqual({
      contacted: 2,
      replied: 0,
    });
    await prisma.recruitingInboxMessage.delete({ where: { id: `${second}-sent` } });
    await prisma.recruitingSavedProfile.deleteMany({ where: { spaceId, ownerUserId: userId, personKey: "a" } });
    expect(
      (
        await listBuilt(prisma, actor, {
          filters: { roleIds: [second], replied: true },
        })
      ).total,
    ).toBe(0);
    // A second candidate with the same address removes attribution to either one.
    await prisma.recruitingCandidateOccurrence.updateMany({
      where: { roleId: first, candidateKey: "c" },
      data: { email: "b@example.test" },
    });
    expect((await replies()).total).toBe(0);
    expect((await contacts(first, true)).total).toBe(1);
    await expectKeyedBuildMatchesWhole(prisma, actor, ["a", "b", "c"]);

    // A role's new mail and sends rebuild only that role's people.
    const pending = () => prisma.$queryRaw<{ person_key: string }[]>`
      SELECT DISTINCT person_key FROM recruiting_contact_people_pending
      WHERE user_id = ${userId} AND space_id = ${spaceId} ORDER BY person_key`;
    await prisma.thread.update({ where: { id: `${first}-thread` }, data: { activeRecruitingRoleId: first } });
    await buildRecruitingContactPeople(prisma, actor);
    await prisma.recruitingInboxMessage.create({
      data: { ...incoming, id: `${first}-again`, dedupeKey: "a-reply", messageAt: new Date(at),
        email: { sender: "a@example.test", recipients: ["recruiter@example.test"] } },
    });
    await prisma.externalEffect.create({
      data: { kind: `mcp__${server.slug}__send_message`, status: "completed", result: send("c@example.test", true),
        spaceId, runId: `${first}-run`, request: {}, idempotencyKey: `${first}-effect-again` },
    });
    expect(await pending()).toEqual([{ person_key: `role:${first}` }]);
    // Someone outside the role is left as the last build wrote them.
    const [outside] = await prisma.$queryRaw<{ person_key: string }[]>`
      UPDATE recruiting_contact_people SET status = 'untouched' WHERE (user_id, space_id, person_key) = (
        SELECT user_id, space_id, person_key FROM recruiting_contact_people
        WHERE user_id = ${userId} AND space_id = ${spaceId} AND NOT role_ids && ARRAY[${first}]::text[]
        ORDER BY person_key LIMIT 1) RETURNING person_key`;
    await buildRecruitingContactPeople(prisma, actor);
    const [kept] = await prisma.$queryRaw<{ status: string }[]>`
      SELECT status FROM recruiting_contact_people
      WHERE user_id = ${userId} AND space_id = ${spaceId} AND person_key = ${outside!.person_key}`;
    expect(kept?.status).toBe("untouched");
    await expectKeyedBuildMatchesWhole(prisma, actor, [`role:${first}`]);
  });
  it("registers three individual contacts in each new shared-stage role without any sourcing credit", async () => {
    const names = ["Adam.ylol", "Admin1", "Noah.Liu"];
    const open = async (key: string) => {
      const threadId = `${suffix}-direct-${key}`;
      const botId = `${threadId}-bot`;
      await prisma.bot.create({ data: { id: botId, name: key, color: "blue", userId, spaceId } });
      await prisma.thread.create({ data: { id: threadId, userId, spaceId, botId } });
      return (
        await prisma.$transaction((tx) =>
          openRecruitingRoleInTransaction(tx, actor, { threadId, title: key }),
        )
      ).role.id;
    };
    try {
      vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "true");
      await ensureStageCandidateProfiles(prisma, [actor]);
      const stage = [await open("stage-one"), await open("stage-two")];
      for (const roleId of stage) {
        const list = await listRecruitingCandidates(prisma, actor, { roleId });
        expect(list.items.map((p) => p.name).sort()).toEqual(names);
        for (const name of names) {
          const email = `${name}@wekruit.com`;
          const matches = await listRecruitingCandidates(prisma, actor, { roleId, query: email });
          expect(matches.items).toHaveLength(1);
          expect(matches.items[0]).toMatchObject({ name, email, discoveryCount: 0 });
          expect(matches.items[0]?.qualification?.state).not.toBe("verified");
          expect(matches.items[0]).toMatchObject({
            title: expect.any(String), location: expect.any(String), company: expect.stringContaining("QA Fixture"),
            savedProfile: {
              provider: "synthetic_stage_fixture", email, summary: expect.stringContaining("Synthetic"),
              experience: [expect.objectContaining({is_current: true}), expect.objectContaining({is_current: false})],
              education: [expect.objectContaining({school_name: expect.stringContaining("QA Fixture"), degree: expect.any(String)})],
              skills: expect.arrayContaining([expect.any(String)]),
            },
          });
        }
        expect(
          await prisma.recruitingCandidate.count({
            where: { roleId, creditedRequestId: { not: null } },
          }),
        ).toBe(0);
      }
      for (const name of names) {
        const contacts = await listBuilt(prisma, actor, {
          filters: { query: `${name}@wekruit.com` },
        });
        expect(contacts.items.map((c) => c.name)).toEqual([name]);
        expect(contacts.items[0]!.roles.map((r) => r.id).sort()).toEqual([...stage].sort());
      }
      expect(await ensureStageCandidateProfiles(prisma, [actor, other, other])).toBe(3);
      expect(await ensureStageCandidateProfiles(prisma, [actor, other])).toBe(0);
      const [adam] = (await listBuilt(prisma, actor, {filters:{skills:"PyTorch"}})).items;
      expect(adam).toMatchObject({name:"Adam.ylol", school:"QA Fixture School of Engineering", location:"Seattle, WA"});
      vi.stubEnv("RAKAZO_INTERNAL_DELIVERY_ONLY", "false");
      const productionProfileRole = await open("production");
      expect(
        await prisma.recruitingCandidate.count({ where: { roleId: productionProfileRole } }),
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("maintains the canonical name and first observation through concurrent receipts, retries and withdrawal", async () => {
    const roleId = `${suffix}-projection`;
    const candidateKey = "linkedin:/in/projection";
    const rows = [{ key: candidateKey, name: "First" }];
    const membership = { roleId_candidateKey: { roleId, candidateKey } };
    await role(userId, roleId, "Directory projection test");
    const first = `${roleId}-old`, latest = `${roleId}-new`;
    await prisma.recruitingCandidate.create({ data: { roleId, candidateKey, contactName: "Direct" } });
    await Promise.all([
      saved(roleId, first, "2026-01-01T00:00:00Z", rows),
      saved(roleId, latest, "2026-02-01T00:00:00Z", [{ key: candidateKey, name: "Latest" }]),
    ]);
    async function projection(name: string | null, date: string | null) {
      const [row] = await prisma.$queryRaw<{name: string|null; first: Date|null}[]>`
        SELECT "sourcingName" AS name, "sourcingFirstSeenAt" AS first
        FROM recruiting_candidates WHERE "roleId"=${roleId} AND "candidateKey"=${candidateKey}`;
      expect(row).toEqual({ name, first: date ? new Date(date) : null });
      const differences = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM recruiting_candidates c
        LEFT JOIN recruiting_candidate_directory_sources() d USING ("roleId","candidateKey")
        WHERE (c."sourcingName", c."sourcingFirstSeenAt") IS DISTINCT FROM (d.name,d.first_seen)`;
      expect(differences[0]?.n).toBe(0n);
    }
    await projection("Latest", "2026-01-01");
    const duplicate = await prisma.recruitingCandidateOccurrence.createMany({
      data: [{ pageId: latest, rowIndex: 0, roleId, candidateKey, name: "Retry", issues: [] }],
      skipDuplicates: true,
    });
    expect(duplicate.count).toBe(0);
    await projection("Latest", "2026-01-01");
    await prisma.recruitingCandidateOccurrence.update({
      where: { pageId_rowIndex: { pageId: latest, rowIndex: 0 } }, data: { name: null },
    });
    await projection("First", "2026-01-01");
    await prisma.recruitingCandidatePage.update({
      where: { effectId: latest }, data: { observedAt: new Date("2025-12-01") },
    });
    await projection("First", "2025-12-01");
    await prisma.recruitingCandidatePage.delete({ where: { effectId: latest } });
    await projection("First", "2026-01-01");
    await prisma.recruitingCandidatePage.delete({ where: { effectId: first } });
    await projection(null, null);
    expect((await prisma.recruitingCandidate.findUniqueOrThrow({ where: membership })).contactName)
      .toBe("Direct");
  });

  it("projects only trusted native email receipts and honors changes to their source or registration", async () => {
    const server = await prisma.mcpServer.create({ data: {
      spaceId, userId, slug: "find", name: "Find", transport: "streamable_http",
      endpoint: "https://mcp.fullenrich.com/mcp",
    } });
    const route = { connectorId: "mcp", resourceId: server.id, resourceRevision: 1, toolName: "native_find_emails" };
    const url = "https://www.linkedin.com/in/lookup-owner";
    const email = { address: "owner@example.test", type: "work", status: "DELIVERABLE" };
    const body = { people: [{ linkedin_url: { value: url }, emails: [email] }] };
    const input = { kind: "connector", spaceId, runId: `${suffix}-backend-run`, status: "completed",
      request: ["__rakazoCatalogTool", "direct", { route, args: {} }],
      result: { providerResult: { structuredContent: body } } };
    const create = (label: string) => prisma.externalEffect.create({data:{...input, idempotencyKey:`${suffix}-proof-${label}`}});
    const first = await create("first");
    const newer = await create("newer");
    const read = () => readContactLookups(prisma, actor);
    const key = "linkedin:/in/lookup-owner";
    expect((await read()).emails.get(key)).toEqual([email]);
    expect((await readContactLookups(prisma, other)).emails.size).toBe(0);
    // Scoped reads: by person and by address.
    expect((await readContactLookups(prisma, actor, { personKeys: [key] })).emails.get(key)).toEqual([email]);
    expect((await readContactLookups(prisma, actor, { personKeys: ["linkedin:/in/someone-else"] })).emails.size).toBe(0);
    expect((await readContactLookups(prisma, actor, { addresses: ["OWNER@example.test"] })).emails.get(key)).toEqual([email]);
    expect((await readContactLookups(prisma, actor, { addresses: ["no@example.test"] })).emails.size).toBe(0);
    // A percent-encoded profile is found by its decoded key; a newer answer without an address
    // wins over an older one that had it.
    const encoded = "https://www.linkedin.com/in/jos%C3%A9-x%28y%29";
    const josé = "linkedin:/in/josé-x(y)";
    const oldJose = { address: "jose@old.test", type: "work", status: "DELIVERABLE" };
    const newJose = { address: "jose@new.test", type: "work", status: "DELIVERABLE" };
    for (const [label, found, at] of [["jose-old", oldJose, 1], ["jose-new", newJose, 2]] as const) {
      await prisma.externalEffect.create({ data: { ...input, idempotencyKey: `${suffix}-${label}`,
        createdAt: new Date(Date.UTC(2030, 0, at)),
        result: { structuredContent: { people: [{ linkedin_url: encoded, emails: [found] }] } } } });
    }
    expect((await readContactLookups(prisma, actor, { personKeys: [josé] })).emails.get(josé)).toEqual([newJose]);
    expect((await readContactLookups(prisma, actor, { addresses: ["jose@old.test"] })).emails.size).toBe(0);
    expect((await readContactLookups(prisma, actor, { addresses: ["jose@new.test"] })).emails.get(josé)).toEqual([newJose]);
    await prisma.externalEffect.deleteMany({ where: { idempotencyKey: { in: [`${suffix}-jose-old`, `${suffix}-jose-new`] } } });
    const alternate = { ...email, status: "UNDELIVERABLE" };
    const updated = { people: [{ linkedin_url: url, emails: [alternate] }] };
    await prisma.externalEffect.update({where:{id:newer.id},data:{
      request:["__rakazoCatalogTool","connectors_execute_tool",{arguments:{}},route],
      result:{content:[{type:"text",text:JSON.stringify(updated)}]},
    }});
    expect((await read()).emails.get(key)).toEqual([alternate]);
    await prisma.externalEffect.update({where:{id:newer.id},data:{
      result:{structuredContent:body,content:[{type:"text",text:JSON.stringify(updated)}]},
    }});
    expect((await read()).emails.get(key)).toEqual([email]);
    await prisma.externalEffect.delete({where:{id:first.id}});
    expect((await read()).emails.size).toBe(0);
    await prisma.externalEffect.update({where:{id:newer.id},data:{result:input.result}});
    await prisma.mcpServer.update({where:{id:server.id},data:{revision:2}});
    expect((await read()).emails.size).toBe(0);
  });

});
