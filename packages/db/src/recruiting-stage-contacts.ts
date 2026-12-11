import type { Actor, RecruitingSavedProfile } from "@rakazo/contracts";
import type { Prisma } from "./client.js";

// The mailbox is real. The résumé below belongs only to the synthetic stage contact.
const contacts = [
  {
    name: "Noah.Liu",
    title: "Backend Engineer",
    previousTitle: "Platform Engineer",
    location: "Austin, TX",
    company: "QA Fixture Systems",
    industry: "Software infrastructure",
    school: "QA Fixture Institute of Technology",
    degree: "B.S.",
    field: "Computer Science",
    skills: ["Go", "PostgreSQL", "Distributed systems", "Linux"],
    summary: "Built event-processing services and improved database reliability.",
  },
  {
    name: "Adam.ylol",
    title: "Machine Learning Engineer",
    previousTitle: "Data Engineer",
    location: "Seattle, WA",
    company: "QA Fixture Analytics",
    industry: "Data infrastructure",
    school: "QA Fixture School of Engineering",
    degree: "M.S.",
    field: "Applied Mathematics",
    skills: ["Python", "PyTorch", "Model evaluation", "SQL"],
    summary: "Designed evaluation datasets and shipped low-latency inference services.",
  },
  {
    name: "Admin1",
    title: "Recruiting Operations Manager",
    previousTitle: "Recruiting Coordinator",
    location: "Chicago, IL",
    company: "QA Fixture Operations",
    industry: "Recruiting operations",
    school: "QA Fixture College of Business",
    degree: "B.A.",
    field: "Organizational Psychology",
    skills: ["Interview scheduling", "Process design", "Recruiting analytics", "Reporting"],
    summary: "Coordinated interview panels and measured time to hire across roles.",
  },
].map((contact) => {
  const email = `${contact.name}@wekruit.com`;
  return { ...contact, email, personKey: "contact:" + email.toLowerCase() };
});

type Scope = Pick<Actor, "spaceId" | "userId">;
type Tx = Prisma.TransactionClient;
export const STAGE_FIXTURE_PROVIDER = "synthetic_stage_fixture";
const provider = STAGE_FIXTURE_PROVIDER;

function profileFor(
  c: (typeof contacts)[number],
): Omit<RecruitingSavedProfile, "personKey" | "provider" | "fetchedAt"> {
  const job = {
    company_url: null,
    company_linkedin_url: null,
    company_logo_url: null,
    company_industry: c.industry,
    company_size: null,
    location: c.location,
  };
  return {
    email: c.email,
    headline: c.title + " at " + c.company,
    summary: "Synthetic candidate profile for stage testing. " + c.summary,
    skills: c.skills,
    profileImageUrl: null,
    experience: [
      {
        ...job,
        title: c.title,
        company_name: c.company,
        start_date: "2022-07",
        end_date: null,
        is_current: true,
        description: c.summary,
      },
      {
        ...job,
        title: c.previousTitle,
        company_name: "QA Fixture Services",
        start_date: "2019-06",
        end_date: "2022-06",
        is_current: false,
        description: null,
      },
    ],
    education: [
      {
        school_name: c.school,
        degree: c.degree,
        field_of_study: c.field,
        start_date: "2015",
        end_date: "2019",
        school_url: null,
        school_logo_url: null,
      },
    ],
  };
}

/** System-owned workspace provisioning. Actor profile writes require an observed provider effect. */
export async function ensureStageCandidateProfiles(tx: Pick<Tx, "$executeRaw">, owners: readonly Scope[]) {
  if (!owners.length || process.env.RAKAZO_INTERNAL_DELIVERY_ONLY !== "true") return 0;
  const scopes = owners.map(({ spaceId, userId }) => ({ spaceId, userId }));
  const profiles = contacts.map((c) => ({
    personKey: c.personKey,
    source: "fixture:recruiting-stage-contacts:" + c.name,
    profile: profileFor(c),
  }));
  return tx.$executeRaw`INSERT INTO recruiting_saved_profiles
    (id,"spaceId","ownerUserId","personKey",provider,"sourceEffectId",profile,"fetchedAt","updatedAt")
    SELECT gen_random_uuid()::text,s."spaceId",s."userId",p."personKey",${provider},p.source,p.profile,now(),now()
    FROM (SELECT DISTINCT * FROM jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb)
      AS owner("spaceId" text,"userId" text)) s
    CROSS JOIN jsonb_to_recordset(${JSON.stringify(profiles)}::jsonb) AS p("personKey" text,source text,profile jsonb)
    ORDER BY s."spaceId",s."userId",p."personKey"
    ON CONFLICT ("spaceId","ownerUserId","personKey") DO UPDATE SET
      profile=EXCLUDED.profile,"fetchedAt"=now(),"updatedAt"=now()
    WHERE recruiting_saved_profiles.provider=EXCLUDED.provider
      AND recruiting_saved_profiles.profile IS DISTINCT FROM EXCLUDED.profile`;
}

export async function registerStageRoleContacts(tx: Tx, roleId: string) {
  if (process.env.RAKAZO_INTERNAL_DELIVERY_ONLY !== "true") return;
  await tx.recruitingCandidate.createMany({
    data: contacts.map((c) => ({
      roleId,
      candidateKey: c.personKey,
      contactName: c.name,
      contactEmail: c.email,
    })),
    skipDuplicates: true,
  });
}
