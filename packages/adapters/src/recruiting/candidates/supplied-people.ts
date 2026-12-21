import type { ArtifactStore, BackgroundJobPayloads, JobPublisher } from "@rakazo/adapter-kit";
import type { ExaRunBinding, RunTrigger } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import type { ThreadEvents } from "@rakazo/domain/conversations";
import { readOriginalExaGrades, roleSearchRequirementsSnapshot } from "@rakazo/domain/search"
import { submitConversationWakeOnce } from "@rakazo/domain/conversations";
import { getLogger } from "@rakazo/logging";
import type { TextJudge } from "../judge/judge.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";
import type { JudgedPerson } from "../search/quick-search.js";
import {
  QUICK_SEARCH_TOOL,
  quickFindings,
  quickGrade,
  recordSearchCost,
  saveJudgedPeople,
} from "../search/quick-search.js";
import { readProfileRows } from "./profile-contents.js";
import { linkedinPersonKey } from "./profiles.js";

/*
 * People the recruiter supplies by LinkedIn link (one in chat with save_contact, or a CSV with a
 * LinkedIn column) are saved at once as the recruiter gave them. This reads each one's public
 * profile from the people-search provider's contents index (https://exa.ai/docs/reference/get-contents),
 * has the judge read it against the role's hard requirements and saves both through the same save
 * and grade as the people a search returns (P2, P3), so the person shows in Results with their
 * name, work, education and grade like everyone else. Someone already graded in the role keeps that
 * grade (P2); a profile the provider cannot return stays as supplied and is logged (P11).
 */

const WAKE_PREFIX = "recruiting-supplied-people:";
/** People named in the notice to the role; the rest are counted. */
const NAMED_IN_NOTICE = 20;

type Row = Record<string, unknown>;
const record = (v: unknown): Row | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : undefined;

type Deps = {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  jobs?: Pick<JobPublisher, "enqueue">;
  events: Pick<ThreadEvents, "wakeSessions">;
  judge?: { resolve(): Promise<Pick<TextJudge, "criteria"> | undefined> };
  fetch?: typeof fetch;
  apiKey?: string;
};

/** The LinkedIn people a completed save of recruiter-supplied people saved, and its role. */
function suppliedPeople(request: unknown, result: unknown) {
  const operation = record(request)?.operation;
  const saved = record(result);
  const roleId = typeof saved?.roleId === "string" ? saved.roleId : undefined;
  const keys =
    operation === "save_contact"
      ? [linkedinPersonKey(saved?.linkedinUrl)]
      : operation === "import_csv" && Array.isArray(saved?.candidateRows)
        ? saved.candidateRows.map((row) => record(row)?.candidateKey)
        : [];
  return {
    roleId,
    keys: [
      ...new Set(
        keys.filter((key): key is string => typeof key === "string" && key.startsWith("linkedin:/in/")),
      ),
    ],
  };
}

export async function gradeSuppliedPeople(
  deps: Deps,
  payload: BackgroundJobPayloads["recruiting_supplied_people.grade"],
): Promise<void> {
  const log = getLogger();
  const effect = await deps.prisma.externalEffect.findFirst({
    where: { id: payload.effectId, kind: "recruiting_research", status: "completed" },
    select: {
      id: true,
      spaceId: true,
      request: true,
      result: true,
      run: {
        select: {
          id: true,
          spaceId: true,
          userId: true,
          botId: true,
          threadId: true,
          sourceMessageId: true,
        },
      },
    },
  });
  const run = effect?.run;
  if (!effect || !run?.botId || run.spaceId !== effect.spaceId || run.threadId !== payload.threadId)
    return log.info("recruiting.supplied_people.skipped", { ...payload, reason: "no save" });
  if (record(effect.request)?.enrichProfiles === false) return;
  const { roleId, keys: supplied } = suppliedPeople(effect.request, effect.result);
  if (!roleId || !supplied.length)
    return log.info("recruiting.supplied_people.skipped", {
      ...payload,
      reason: "no profile link",
    });
  const scope = { roleId, spaceId: run.spaceId, userId: run.userId };
  const { hardCriteria, revision } = await roleSearchRequirementsSnapshot(deps.prisma, scope);
  const graded = await readOriginalExaGrades(deps.prisma, roleId, supplied);
  const keys = supplied.filter((key) => !graded.has(key));
  if (!keys.length)
    return log.info("recruiting.supplied_people.skipped", { ...payload, reason: "already graded" });
  // The profiles are filed under the account's people-search connection, as a search's are.
  const server = await deps.prisma.mcpServer.findFirst({
    where: { spaceId: run.spaceId, userId: run.userId, endpoint: PLATFORM_PEOPLE_SEARCH_ENDPOINT },
    orderBy: [{ createdAt: "asc" }],
    select: { id: true, slug: true },
  });
  const startedAt = Date.now();
  const urls = keys.map(
    (key) => `https://www.linkedin.com/in/${encodeURIComponent(key.slice("linkedin:/in/".length))}`,
  );
  const failures = new Map<string, string>();
  const byKey = new Map<string, JudgedPerson>();
  if (server) {
    const { results, costUsd } = await readProfileRows(urls, deps, (url, reason) => {
      const key = linkedinPersonKey(url);
      if (key) failures.set(key, reason);
    });
    await recordSearchCost(deps.prisma, run, `supplied:${effect.id}`, costUsd);
    for (const item of results) {
      const key = linkedinPersonKey(item?.url);
      if (key && keys.includes(key) && !failures.has(key) && typeof item.text === "string" && item.text.trim())
        byKey.set(key, { item, key, url: String(item.url) });
    }
  }
  const people = keys.flatMap((key) => byKey.get(key) ?? []);
  const unread = keys.flatMap((key, index) => {
    if (byKey.has(key)) return [];
    const reason = server
      ? failures.get(key) ?? "no usable profile text returned"
      : "service unavailable (no connection)";
    return [`- ${urls[index]}: ${reason}`];
  });
  if (unread.length)
    log.warn("recruiting.supplied_people.profile_unread", { ...payload, people: unread.length });

  const questions = hardCriteria
    .filter((criterion) => criterion.verificationMethod !== "spoken_language")
    .map(({ id, statement }) => ({ id, statement }));
  const judge = people.length && questions.length
    ? await deps.judge?.resolve().catch(() => undefined)
    : undefined;
  const binding: ExaRunBinding = {
    roleId,
    requestId: null,
    requirementsRevision: revision,
    hardCriteria,
    candidateKeys: [],
    creationKey: `supplied:${effect.id}`,
    createdAt: new Date().toISOString(),
    runId: `supplied:${effect.id}`,
  };
  const answers = new Map<
    string,
    Awaited<ReturnType<NonNullable<TextJudge["criteria"]>>> | undefined
  >();
  const saved = server && people.length
    ? await saveJudgedPeople(
        deps,
        {
          run: { ...run, botId: run.botId },
          roleId,
          kind: `${server.slug}__${QUICK_SEARCH_TOOL}`,
          resourceId: server.id,
          args: { urls: people.map((person) => person.url) },
          binding,
          idempotencyPrefix: `${WAKE_PREFIX}${effect.id}`,
        },
        people,
        async (person) => {
          const answer =
            judge?.criteria && questions.length
              ? await judge
                  .criteria({ profile: person.item.text }, questions)
                  .catch(() => undefined)
              : undefined;
          answers.set(person.key, answer);
          return answer;
        },
      )
    : { judged: 0 };
  if (!saved)
    return log.info("recruiting.supplied_people.skipped", { ...payload, reason: "already run" });
  log.info("recruiting.supplied_people.saved", {
    ...payload,
    people: people.length,
    judged: saved.judged,
    unread: unread.length,
    ms: Date.now() - startedAt,
  });

  // The role is told what was read, as facts, so it can tell the recruiter (P16).
  const lines = people.slice(0, NAMED_IN_NOTICE).map((person) => {
    const entity = record((person.item.entities as unknown[] | undefined)?.[0]);
    const properties = record(entity?.properties);
    const work = record((properties?.workHistory as unknown[] | undefined)?.[0]);
    const company = record(work?.company)?.name;
    const name = typeof properties?.name === "string" ? properties.name : person.url;
    const position = [work?.title, company].filter((v) => typeof v === "string" && v).join(", ");
    const answer = answers.get(person.key);
    const grade =
      questions.length && !answer
        ? "not graded: the requirement check did not answer"
        : `grade ${quickGrade(quickFindings(hardCriteria, answer, person.url)).tier}`;
    return `- ${name} (${person.url})${position ? `: ${position}` : ""}; ${grade}`;
  });
  const more = people.length - lines.length;
  const text = [
    ...(people.length
      ? [
          `Public profiles read and saved to this role from supplied LinkedIn links: ${people.length}.`,
          ...(questions.length ? [`Judged against current hard requirements: ${saved.judged}.`] : []),
        ]
      : []),
    ...lines,
    ...(more > 0 ? [`${more} more are in Results.`] : []),
    ...(unread.length
      ? [
          "LinkedIn links saved as supplied, not graded. These results describe the public profile index only, not whether the person or page exists.",
          ...unread,
          "Before asking the recruiter, check accessible account records (recruiting_candidates contacts or sources) and supplied files (artifact_read) for the same identity.",
          "If available and authorized, use web_search for independent sources and web_fetch on exact public links in the conversation or results. Cite the source of each fact. Do not infer identity or facts from a URL slug, repeat an index miss or start a paid lookup automatically.",
        ]
      : []),
  ].join("\n");
  const key = {
    spaceId: run.spaceId,
    userId: run.userId,
    threadId: run.threadId,
    botId: run.botId,
  };
  const submitted = await deps.prisma.$transaction((tx) =>
    submitConversationWakeOnce(tx, key, {
      kind: "followUp",
      trigger: "recruiting_research" satisfies RunTrigger,
      payload: { text, internal: true, wakeKey: `${WAKE_PREFIX}${effect.id}` },
    }),
  );
  if (submitted) await deps.events.wakeSessions([submitted.sessionId]);
}
