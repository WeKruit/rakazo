import { randomUUID } from "node:crypto";
import type { Actor, RecruitingSavedProfile } from "@rakazo/contracts";
import { RecruitingSavedProfileSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import { IsolationError } from "./scope.js";

/** One completed connector call from this run, as retained on its effect. */
export type RunToolResult = {
  effectId: string;
  toolName: string;
  endpoint: string;
  /** This call executed against the platform Exa registration at its captured version. */
  recruitingExaSource?: true;
  result: Prisma.JsonValue;
  createdAt: Date;
};

const owned = (actor: Actor) => ({ spaceId: actor.spaceId, ownerUserId: actor.userId });

function catalogRoute(request: Prisma.JsonValue) {
  if (!Array.isArray(request) || request[0] !== "__rakazoCatalogTool") return null;
  const payload = request[2];
  const route =
    request.length === 3 && request[1] === "direct"
      ? (payload as { route?: unknown } | null)?.route
      : request[3];
  if (!route || typeof route !== "object" || Array.isArray(route)) return null;
  const { connectorId, resourceId, toolName } = route as Record<string, unknown>;
  return connectorId === "mcp" && typeof resourceId === "string" && typeof toolName === "string"
    ? { resourceId, toolName }
    : null;
}

/**
 * Completed connector calls of this actor's run, newest first, with their server endpoint.
 * The caller decides which provider shapes it understands; nothing here is dispatched.
 */
export async function listRunToolResults(
  prisma: PrismaClient,
  actor: Actor,
  runId: string,
  limit = 40,
  skip = 0,
  effectId?: string,
): Promise<RunToolResult[]> {
  const run = await prisma.run.findFirst({
    where: { id: runId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!run) throw new IsolationError();
  const effects = await prisma.externalEffect.findMany({
    where: {
      spaceId: actor.spaceId,
      runId: run.id,
      ...(effectId ? { id: effectId } : {}),
      status: "completed",
      request: { path: ["0"], equals: "__rakazoCatalogTool" },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip,
    take: limit,
  });
  const routes = effects.flatMap((effect) => {
    const route = catalogRoute(effect.request);
    return route ? [{ effect, route }] : [];
  });
  const servers = await prisma.mcpServer.findMany({
    where: {
      id: { in: [...new Set(routes.map(({ route }) => route.resourceId))] },
      spaceId: actor.spaceId,
      userId: actor.userId,
    },
    select: { id: true, endpoint: true },
  });
  const endpoints = new Map(servers.map((server) => [server.id, server.endpoint]));
  return routes.flatMap(({ effect, route }) => {
    const endpoint = endpoints.get(route.resourceId);
    return endpoint
      ? [
          {
            effectId: effect.id,
            toolName: route.toolName,
            endpoint,
            ...(effect.recruitingExaSource ? { recruitingExaSource: true as const } : {}),
            result: effect.result,
            createdAt: effect.createdAt,
          },
        ]
      : [];
  });
}

function view(row: {
  personKey: string;
  provider: string;
  fetchedAt: Date;
  profile: Prisma.JsonValue;
}): RecruitingSavedProfile | null {
  const parsed = RecruitingSavedProfileSchema.safeParse({
    ...(row.profile && typeof row.profile === "object" && !Array.isArray(row.profile)
      ? row.profile
      : {}),
    personKey: row.personKey,
    provider: row.provider,
    fetchedAt: row.fetchedAt.toISOString(),
  });
  return parsed.success ? parsed.data : null;
}

/** The saved profiles this actor already has for these people (the lookup cache). */
export async function listRecruitingSavedProfiles(
  prisma: Pick<PrismaClient, "recruitingSavedProfile">,
  actor: Actor,
  personKeys: readonly string[],
): Promise<Map<string, RecruitingSavedProfile>> {
  if (!personKeys.length) return new Map();
  const rows = await prisma.recruitingSavedProfile.findMany({
    where: { ...owned(actor), personKey: { in: [...new Set(personKeys)] } },
  });
  return new Map(
    rows.flatMap((row) => {
      const profile = view(row);
      return profile ? [[row.personKey, profile] as const] : [];
    }),
  );
}

type ProfileFacts = Omit<RecruitingSavedProfile, "personKey" | "provider" | "fetchedAt">;

const fieldName = (value: string | null) => value?.trim().replace(/\s+/g, " ").toLowerCase();

function uniqueUrl(values: (string | null)[]) {
  const urls = [...new Set(values.filter((value): value is string => Boolean(value)))];
  return urls.length === 1 ? urls[0]! : null;
}

function mergeEducation(previous: ProfileFacts["education"], incoming: ProfileFacts["education"]) {
  if (!incoming.length) return previous;
  if (!previous.length) return incoming;
  const studies = [...previous, ...incoming];
  // Discard a less detailed observation only if another record states all of its facts.
  // Complementary or conflicting evidence stays separate; never infer a school/degree pairing.
  const covered = (study: typeof studies[number], other: typeof study) =>
    !(study.school_url && other.school_url && study.school_url !== other.school_url) &&
    (["school_name", "degree", "field_of_study", "start_date", "end_date"] as const).every(
      (field) => !study[field] || fieldName(study[field]) === fieldName(other[field]),
    );
  return studies.filter((study, i) => !studies.some((other, j) =>
    i !== j && covered(study, other) && (!covered(other, study) || j < i),
  )).map((study) => {
    const sameSchool = studies.filter((entry) => study.school_name &&
      fieldName(entry.school_name) === fieldName(study.school_name) &&
      !(study.school_url && entry.school_url && study.school_url !== entry.school_url));
    return {
      ...study,
      school_url: study.school_url ?? uniqueUrl(sameSchool.map((entry) => entry.school_url)),
      school_logo_url: study.school_logo_url ?? uniqueUrl(sameSchool.map((entry) => entry.school_logo_url)),
    };
  });
}

function mergeEmployment(previous: ProfileFacts["experience"], incoming: ProfileFacts["experience"]) {
  const observations = [...previous, ...incoming];
  const keys = ["title", "company_name", "company_url", "company_linkedin_url", "company_industry",
    "company_size", "location", "start_date", "end_date", "description"] as const;
  const covered = (job: typeof observations[number], other: typeof job) =>
    (job.is_current === null || job.is_current === other.is_current) &&
    keys.every(key => !job[key] || (key === "company_url" || key === "company_linkedin_url"
      ? job[key] === other[key]
      : fieldName(job[key]) === fieldName(other[key])));
  return observations.filter((job, i) => !observations.some((other, j) =>
    i !== j && covered(job, other) && (covered(other, job) ? j < i :
      Boolean(job.company_name && (job.title || job.start_date))),
  )).map(job => {
    const employer = observations.filter(other =>
      job.company_name && fieldName(job.company_name) === fieldName(other.company_name) &&
      !(job.company_url && other.company_url && job.company_url !== other.company_url));
    return { ...job,
      company_logo_url: job.company_logo_url ?? uniqueUrl(employer.map(other => other.company_logo_url)),
      company_url: job.company_url ?? uniqueUrl(employer.map(other => other.company_url)),
      company_linkedin_url: job.company_linkedin_url ?? uniqueUrl(employer.map(other => other.company_linkedin_url)),
    };
  });
}

function mergeProfileEvidence(previous: ProfileFacts["profileEvidence"], incoming: ProfileFacts["profileEvidence"]) {
  const unique = new Map<string, NonNullable<ProfileFacts["profileEvidence"]>[number]>();
  for (const entry of [...(previous ?? []), ...(incoming ?? [])]) {
    const key = JSON.stringify([entry.section, fieldName(entry.value)]);
    const saved = unique.get(key);
    unique.set(key, { ...(saved ?? entry), sourceUrls: [...new Set([...(saved?.sourceUrls ?? []), ...entry.sourceUrls])] });
  }
  return [...unique.values()];
}

export function mergeRecruitingProfileFacts(
  previous: RecruitingSavedProfile | undefined,
  incoming: ProfileFacts,
): ProfileFacts {
  const merged = previous
    ? {
        ...incoming,
        headline: previous.headline ?? incoming.headline,
        ...(previous.summary || incoming.summary ? { summary: previous.summary ?? incoming.summary } : {}),
        ...(previous.skills?.length || incoming.skills?.length
          ? { skills: [...new Set([...(previous.skills ?? []), ...(incoming.skills ?? [])])] }
          : {}),
        profileImageUrl: previous.profileImageUrl ?? incoming.profileImageUrl,
        email: previous.email ?? incoming.email ?? null,
        githubUrl: previous.githubUrl ?? incoming.githubUrl ?? null,
        websiteUrl: previous.websiteUrl ?? incoming.websiteUrl ?? null,
        stackOverflowUrl: previous.stackOverflowUrl ?? incoming.stackOverflowUrl ?? null,
        experience: mergeEmployment(previous.experience, incoming.experience),
        ...(previous.profileEvidence?.length || incoming.profileEvidence?.length ? {
          profileEvidence: mergeProfileEvidence(previous.profileEvidence, incoming.profileEvidence),
        } : {}),
        ...(previous.educationSourceUrls?.length || incoming.educationSourceUrls?.length ? {
          educationSourceUrls: [...new Set([...(previous.educationSourceUrls ?? []), ...(incoming.educationSourceUrls ?? [])])],
        } : {}),
        ...(previous.statedSections?.length || incoming.statedSections?.length ? {
          statedSections: [...new Set([...(previous.statedSections ?? []), ...(incoming.statedSections ?? [])])],
        } : {}),
        education: mergeEducation(previous.education, incoming.education),
      }
    : incoming;
  return merged;
}

type SavedProfileObservation = {
  personKey: string;
  provider: string;
  sourceEffectId: string;
  fetchedAt: Date;
  profile: ProfileFacts;
};

/** A single profile lookup uses the same per-person lock and source validation as a search batch. */
export async function saveRecruitingSavedProfile(
  prisma: Pick<PrismaClient, "$transaction">,
  actor: Actor,
  runId: string,
  input: SavedProfileObservation,
): Promise<RecruitingSavedProfile> {
  return prisma.$transaction(async tx => {
    const profiles = await saveRecruitingSavedProfiles(tx, actor, runId, [input], "lookup");
    const saved = profiles.get(input.personKey);
    if (!saved) throw new IsolationError();
    return saved;
  });
}

export async function saveRecruitingSavedProfiles(
  prisma: Pick<
    PrismaClient,
    "externalEffect" | "recruitingSavedProfile" | "$queryRaw" | "$executeRaw"
  >,
  actor: Actor,
  runId: string,
  inputs: readonly SavedProfileObservation[],
  mode: "search" | "lookup" = "search",
) {
  if (!inputs.length) return new Map<string, RecruitingSavedProfile>();
  const sources = [...new Set(inputs.map((input) => input.sourceEffectId))];
  const completed = await prisma.externalEffect.findMany({
    where: {
      id: { in: sources },
      spaceId: actor.spaceId,
      runId,
      status: "completed",
      run: { userId: actor.userId, spaceId: actor.spaceId },
    },
    select: { id: true },
  });
  if (completed.length !== sources.length) throw new IsolationError();
  const keys = [...new Set(inputs.map((input) => input.personKey))].sort();
  // Per-person locks also cover first insertion; sorted acquisition keeps concurrent roles ordered.
  await prisma.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(item.key,0))::text FROM (SELECT value AS key FROM jsonb_array_elements_text(${JSON.stringify(keys.map((key) => JSON.stringify([actor.userId, actor.spaceId, key])))}::jsonb) ORDER BY value) item`;
  const current = await listRecruitingSavedProfiles(prisma, actor, keys);
  const rows = new Map<
    string,
    {
      id: string;
      personKey: string;
      provider: string;
      sourceEffectId: string;
      fetchedAt: string;
      profile: ProfileFacts;
    }
  >();
  for (const input of inputs) {
    const before = current.get(input.personKey);
    if (before && Date.parse(before.fetchedAt) > input.fetchedAt.getTime()) continue;
    const merged = mergeRecruitingProfileFacts(before, input.profile);
    if (mode === "lookup") {
      for (const key of ["headline", "summary", "profileImageUrl", "email", "githubUrl", "websiteUrl", "stackOverflowUrl"] as const) {
        const fresh = input.profile[key];
        if (fresh) merged[key] = fresh;
      }
    }
    const profile = RecruitingSavedProfileSchema.parse({
      ...merged,
      email: merged.email ?? null,
      githubUrl: merged.githubUrl ?? null,
      websiteUrl: merged.websiteUrl ?? null,
      stackOverflowUrl: merged.stackOverflowUrl ?? null,
      personKey: input.personKey,
      provider: input.provider,
      fetchedAt: input.fetchedAt.toISOString(),
    });
    current.set(input.personKey, profile);
    const { personKey, provider, fetchedAt, ...facts } = profile;
    rows.set(personKey, {
      id: randomUUID(),
      personKey,
      provider,
      sourceEffectId: input.sourceEffectId,
      fetchedAt,
      profile: facts,
    });
  }
  if (!rows.size) return current;
  await prisma.$executeRaw`INSERT INTO recruiting_saved_profiles (id,"spaceId","ownerUserId","personKey",provider,"sourceEffectId",profile,"fetchedAt","updatedAt")
    SELECT row.id,${actor.spaceId},${actor.userId},row."personKey",row.provider,row."sourceEffectId",row.profile,row."fetchedAt"::timestamp,now()
    FROM jsonb_to_recordset(${JSON.stringify([...rows.values()])}::jsonb) AS row(id text,"personKey" text,provider text,"sourceEffectId" text,profile jsonb,"fetchedAt" text)
    ON CONFLICT ("spaceId","ownerUserId","personKey") DO UPDATE SET provider=EXCLUDED.provider,"sourceEffectId"=EXCLUDED."sourceEffectId",profile=EXCLUDED.profile,"fetchedAt"=EXCLUDED."fetchedAt","updatedAt"=now() WHERE recruiting_saved_profiles."fetchedAt"<=EXCLUDED."fetchedAt"`;
  return current;
}

/** The people in this actor's role pool and the runs that saved them, oldest run first. */
export async function listRecruitingRolePoolRuns(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
): Promise<{ personKeys: string[]; runIds: string[] }> {
  const role = await prisma.recruitingRole.findFirst({
    where: { id: roleId, spaceId: actor.spaceId, userId: actor.userId },
    select: { id: true },
  });
  if (!role) throw new IsolationError();
  const [candidates, pages] = await Promise.all([
    prisma.recruitingCandidate.findMany({
      where: { roleId: role.id, candidateKey: { startsWith: "linkedin:" } },
      select: { candidateKey: true },
    }),
    prisma.recruitingCandidatePage.findMany({
      where: { roleId: role.id, effect: { spaceId: actor.spaceId, run: { userId: actor.userId } } },
      orderBy: { observedAt: "asc" },
      select: { effect: { select: { runId: true } } },
    }),
  ]);
  return {
    personKeys: candidates.map((candidate) => candidate.candidateKey),
    runIds: [...new Set(pages.map((page) => page.effect.runId))],
  };
}

/**
 * Jobs whose company the saved profile names without an industry or homepage get them from the
 * shared company table (matched by the search's company id or LinkedIn page): one read for a page.
 */
export async function withCompanyFacts(
  db: Pick<PrismaClient, "recruitingCompany">,
  profiles: Iterable<RecruitingSavedProfile>,
): Promise<void> {
  const jobs = [...profiles].flatMap((profile) =>
    profile.experience.filter((job) => !job.company_industry?.trim() || !job.company_url?.trim()),
  );
  const ids = [...new Set(jobs.flatMap((job) => (job.company_id ? [job.company_id] : [])))];
  const pages = [...new Set(jobs.flatMap((job) => (job.company_linkedin_url ? [job.company_linkedin_url] : [])))];
  if (!ids.length && !pages.length) return;
  const companies = await db.recruitingCompany.findMany({
    where: {
      OR: [{ industry: { not: null } }, { website: { not: null } }],
      AND: {
        OR: [
          ...(ids.length ? [{ sourceId: { in: ids } }] : []),
          ...(pages.length ? [{ linkedinUrl: { in: pages } }] : []),
        ],
      },
    },
    select: { sourceId: true, linkedinUrl: true, industry: true, website: true },
  });
  type Facts = (typeof companies)[number];
  const byId = new Map(companies.map((company) => [company.sourceId, company]));
  const byPage = new Map(
    companies.flatMap((company) => (company.linkedinUrl ? [[company.linkedinUrl, company] as const] : [])),
  );
  for (const job of jobs) {
    const company: Facts | undefined =
      (job.company_id ? byId.get(job.company_id) : undefined) ??
      (job.company_linkedin_url ? byPage.get(job.company_linkedin_url) : undefined);
    if (!company) continue;
    if (!job.company_industry?.trim() && company.industry) job.company_industry = company.industry;
    const site = company.website?.trim();
    if (!job.company_url?.trim() && site)
      job.company_url = /^https?:\/\//i.test(site) ? site : `https://${site}`;
  }
}
