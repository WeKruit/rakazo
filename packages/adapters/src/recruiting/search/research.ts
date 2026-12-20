import { isDeepStrictEqual } from "node:util";
import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import type {
  Actor,
  RecruitingCandidateSource,
  RecruitingResearchObservation,
} from "@rakazo/contracts";
import {
  MIN_SEARCH_RUN_USD,
  RecruitingResearchReadArtifactSchema,
  RecruitingRoundAcceptanceSchema,
  RecruitingSearchReadIssueSchema,
  RecruitingSearchTargetInputSchema,
} from "@rakazo/contracts";
import {
  boundDirectApprovalDetails,
  catalogApprovalDetails,
  projectRecruitingCandidateReport,
} from "@rakazo/core";
import { mcpObject } from "@rakazo/core/node/approval-effect-key";
import type { McpServer, PrismaClient } from "@rakazo/db";
import { IsolationError, Prisma, withTransactionRetry } from "@rakazo/db"
import { nativeMcpCreationReceipts } from "@rakazo/domain/candidates"
import { accountSpend } from "@rakazo/domain/billing"
import { compareFoundEmails, listRunToolResults, readContactLookups, type SavedContactLookups } from "@rakazo/domain/candidates"
import { lockRecruitingSearchBudget, readRecruitingSearchBudgets, RecruitingDiscoveryDeferred, reserveRecruitingDiscovery, reserveRecruitingRecheck, roleDiscoveryGate, roleRequestProgress, roleSearchRequirementsSnapshot } from "@rakazo/domain/search";
import { getLogger } from "@rakazo/logging";
import * as z from "zod";
import { readActorArtifact } from "../../artifact-read.js";
import type { FoundEmail } from "../candidates/contact-lookup.js";
import {
  isPeopleSearchEndpoint,
  linkedinPersonKey,
  peopleFromSearch,
} from "../candidates/profiles.js";
import { ExaRunBinding } from "./exa-evidence.js";
import { PeopleSearchReadDeferred } from "@rakazo/providers/exa";
import { roleExclusionSource } from "./source-exclusions.js";

export { isRecruitingCandidateReportField, projectRecruitingCandidateReport } from "@rakazo/core";
export { mcpObject } from "@rakazo/core/node/approval-effect-key";
export { foldContactLookups, readContactLookups, type SavedContactLookups } from "@rakazo/domain/candidates";

/** The grades a search gives a person it found, in the words Results already reads. */
export const PEOPLE_MATCH_TIERS = ["Strong", "Promising", "Uncertain", "Partial"] as const;

/**
 * The search agent finds and grades in the same run (the recruiter's rule: it is our search agent,
 * we only pass the request on), so every person comes back with a score, a tier and one reason.
 */
export const AGENT_RUN_PEOPLE_SCHEMA = {
  type: "object",
  required: ["people"],
  properties: {
    people: {
      type: "array",
      items: {
        type: "object",
        required: [
          "name",
          "linkedin_url",
          "evidence",
          "match_score",
          "match_tier",
          "fit_reasons",
          "hard_criteria",
        ],
        properties: {
          name: { type: "string" },
          linkedin_url: { type: ["string", "null"], format: "uri" },
          current_role: { type: ["string", "null"] },
          current_company: { type: ["string", "null"] },
          location: { type: ["string", "null"] },
          evidence: {
            type: "string",
            description:
              "What the public profile says, facts only: titles, companies, dates, years, skills, languages, current location.",
          },
          hard_criteria: {
            type: "array",
            description:
              "Give your judgment and explanation for each supplied hard requirement ID. Return [] for an empty set. Ground the whole person or the individual finding in your native citations.",
            items: {
              type: "object",
              required: ["id", "status", "evidence", "verification_method"],
              properties: {
                id: { type: "string" },
                verification_method: {
                  type: "string",
                  enum: ["profile", "spoken_language"],
                  description:
                    "Classify the requirement itself. Spoken language means proficiency using a human language as required by the recruiter.",
                },
                source_urls: {
                  type: "array",
                  items: { type: "string", format: "uri" },
                  description:
                    "Exact public URLs in your native grounding that substantiate this finding about this person. Use [] when there is no source for this finding.",
                },
                status: { type: "string", enum: ["confirmed", "insufficient", "contradicted"] },
                evidence: {
                  type: ["string", "null"],
                  description:
                    "Judge this exact requirement for this person from their profile and other public pages about them. Confirm it when a source states it or when it is a reasonable inference from concrete facts there (titles, employers, products built, responsibilities, results, education); quote those facts with their attributable source and say what you inferred. A requirement marked confirmationRequired is confirmed only by a passage that states it. Location does not establish willingness to work on site, and offered compensation does not establish the person's expectations. Always give your best inference: confirmed when the facts make it likely met, contradicted when they make it likely not met. Return insufficient only for a requirement marked confirmationRequired that no passage states.",
                },
              },
            },
          },
          match_score: {
            type: "integer",
            minimum: 0,
            maximum: 100,
            description: "How well the profile fits the request's requirements on the person.",
          },
          match_tier: {
            type: "string",
            enum: PEOPLE_MATCH_TIERS.filter((tier) => tier !== "Uncertain"),
            description:
              "Strong: every requirement is confirmed. Promising: none is contradicted but not every one is confirmed. Partial: a requirement is contradicted, or the person is someone the request says to leave out. Always give one of these grades from your best inference.",
          },
          fit_reasons: {
            type: "string",
            description: "One short sentence: why, and what is missing.",
          },
        },
      },
    },
  },
} as const;
type GradeCriterion = { id: string; statement: string; verificationMethod?: string; confirmationRequired?: true };

/**
 * One finding per supplied requirement, under its own ID: the provider cannot rename a requirement,
 * so every finding can be matched to the requirement it judges.
 */
export function findingsSchema(hardCriteria: readonly GradeCriterion[]) {
  const baseFindings = AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties.hard_criteria;
  return hardCriteria.length
    ? {
        ...baseFindings,
        minItems: hardCriteria.length,
        maxItems: hardCriteria.length,
        items: {
          ...baseFindings.items,
          properties: {
            ...baseFindings.items.properties,
            id: { type: "string", enum: hardCriteria.map((c) => c.id) },
          },
        },
      }
    : { ...baseFindings, maxItems: 0 };
}

/** The grading part of a people-search query: the saved hard requirements and the current brief. */
export function gradeQuery(query: unknown, hardCriteria: readonly GradeCriterion[], searchBrief?: string | null) {
  let text = `${query ?? ""}\nExplicit hard requirements for the individual judgments: ${JSON.stringify(hardCriteria)}`;
  if (searchBrief) text += `\nUse this current role brief when earlier search wording conflicts. Preferences guide discovery only.\n${searchBrief}`;
  return text;
}

/** What a targeted re-check returns: the named people only, graded under the current requirements. */
export function recheckSchema(hard_criteria: ReturnType<typeof findingsSchema>, people: number) {
  const properties = AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties;
  return {
    type: "object",
    required: ["people"],
    properties: {
      people: {
        type: "array",
        maxItems: people,
        items: {
          type: "object",
          // The search grades the people it re-checks under the current requirements; that
          // grade replaces their earlier one (maintainer's card 12-14).
          required: ["name", "linkedin_url", "hard_criteria", "match_score", "match_tier", "fit_reasons"],
          properties: {
            name: properties.name,
            linkedin_url: properties.linkedin_url,
            hard_criteria,
            match_score: properties.match_score,
            match_tier: properties.match_tier,
            fit_reasons: properties.fit_reasons,
          },
        },
      },
    },
  };
}
// Fixed Agent research fees (https://exa.ai/docs/admin/pricing).
const FIXED_EFFORT_PRICE: Record<string, number> = {
  minimal: MIN_SEARCH_RUN_USD,
  low: 0.025,
  medium: 0.1,
  high: 0.5,
  xhigh: 1,
};
/** The conversation and role a run works in. */
async function runRole(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId" | "runId">,
) {
  return actor.runId
    ? prisma.run.findFirst({
        where: { id: actor.runId, spaceId: actor.spaceId, userId: actor.userId },
        select: { threadId: true, thread: { select: { activeRecruitingRoleId: true } } },
      })
    : null;
}

/** Model-facing: a people search in a role chat whose role is not saved yet. */
export const PEOPLE_SEARCH_NEEDS_SAVED_ROLE =
  "Not searched: this conversation's role is not saved yet, so the people found would have nowhere to go.";

/**
 * People searches run only inside a saved role: its cap, autosave, per-requirement check and feedback
 * all read the conversation's role. Staging a986fe51, feedback-round: the main chat searched
 * itself, nothing was saved or checked, and a snippet's employer was stated as fact; 14d33ed1: a
 * role chat searched before its role was saved and save_search was refused.
 */
export async function requireRoleForPeopleSearch(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId" | "runId">,
  server: Pick<McpServer, "transport" | "endpoint">,
  toolName: string,
  args: Record<string, unknown>,
): Promise<void> {
  if (
    toolName !== "agent_run" ||
    args.runId !== undefined ||
    !actor.runId ||
    server.transport !== "streamable_http" ||
    !server.endpoint ||
    new URL(server.endpoint).host !== "mcp.exa.ai"
  )
    return;
  const run = await prisma.run.findFirst({
    where: { id: actor.runId, spaceId: actor.spaceId, userId: actor.userId },
    select: { thread: { select: { activeRecruitingRoleId: true, groupId: true } } },
  });
  if (!run) return;
  if (run.thread.activeRecruitingRoleId) {
    if (args.requestedPeople === undefined && args.recheckCandidateKeys === undefined)
      throw new IsolationError("Supply requestedPeople for this search batch using the latest recruiter request.");
    return;
  }
  if (run.thread.groupId?.startsWith("role-"))
    throw new IsolationError(PEOPLE_SEARCH_NEEDS_SAVED_ROLE);
}

/**
 * One person's profile lookup: the search asked for a LinkedIn profile link reads the people
 * index. Finding people is the agent run's job alone, so the agent is not offered that index
 * (searchSchemaForAgent) and the server picks it for a lookup.
 */
export function profileLookupArgs(
  server: Pick<McpServer, "transport" | "endpoint">,
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return toolName === "web_search_advanced_exa" &&
    isPeopleSearchServer(server) &&
    linkedinPersonKey(args.query)
    ? { ...args, category: "people" }
    : args;
}

/**
 * Model-facing: a finished search that returned no one. Plays 11-27: after "must be Senior" and
 * "the evidence must be clear" the agent asked eight searches in a row to return only fully
 * verified people, each returned nobody, and the recruiter waited up to twelve minutes for an
 * empty answer. The recruiter chose (2026-11-27) to see the closest people with their gaps.
 */
export const SEARCH_RETURNED_NOBODY = "This search returned no one, so nothing was saved.";

/** A completed people search with nobody in it, as the agent reads it; null for any other. */
export function searchThatFoundNobody(
  returned: unknown,
  endpoint: string,
  excludedCandidateKeys?: ReadonlySet<string>,
): Record<string, unknown> | null {
  const body = mcpObject(returned);
  const people = record(record(body?.output)?.structured)?.people;
  if (body?.status !== "completed" || !Array.isArray(people)) return null;
  if (people.length) {
    const found = peopleFromSearch(returned, endpoint, "agent_run");
    // Only people with a name and LinkedIn profile can be saved; a search that returned none
    // found nobody (stage 12-14: one profileless person made the save fail on every retry).
    if (!found.length) return { ...record(returned), people: [], note: SEARCH_RETURNED_NOBODY };
    if (
      !excludedCandidateKeys?.size ||
      found.some((p) => !excludedCandidateKeys.has(linkedinPersonKey(p.linkedin_url)!))
    )
      return null;
    return {
      id: body.id,
      status: body.status,
      people: [],
      note: "This search returned only profiles excluded from this request. No people were saved.",
    };
  }
  if (peopleFromSearch(returned, endpoint).length) return null;
  return { ...record(returned), people: [], note: SEARCH_RETURNED_NOBODY };
}

/** Most earlier turns of the conversation read for the profile text their searches returned. */
const PROFILE_TEXT_RUNS = 12;

/**
 * The full profile text the conversation's people searches returned, by person: this run's first,
 * then its earlier turns'.
 */
async function profileTexts(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId" | "runId">,
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  try {
    const run = await runRole(prisma, actor);
    const earlier = run
      ? await prisma.run.findMany({
          where: {
            threadId: run.threadId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            id: { not: actor.runId! },
          },
          orderBy: { createdAt: "desc" },
          take: PROFILE_TEXT_RUNS,
          select: { id: true },
        })
      : [];
    for (const runId of [actor.runId!, ...earlier.map(({ id }) => id)])
      for (const call of await listRunToolResults(prisma, { ...actor } as Actor, runId))
        if (isPeopleSearchEndpoint(call.endpoint))
          for (const person of peopleFromSearch(call.result, call.endpoint, call.toolName)) {
            const key = linkedinPersonKey(person.linkedin_url);
            if (key && person._profile_text && !texts.has(key))
              texts.set(key, person._profile_text);
          }
  } catch {
    // Without the text the people are graded and checked on what their row holds.
  }
  return texts;
}

/**
 * Rows a grading run returns hold only the grade, so each keeps the profile text the search
 * returned for that person: the requirement check then reads the same text the grade came from.
 */
export async function keepProfileText(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId" | "runId">,
  entries: Array<{ row: Record<string, unknown> }>,
): Promise<void> {
  if (entries.every(({ row }) => row._profile_text)) return;
  const texts = await profileTexts(prisma, actor);
  for (const { row } of entries) {
    const key = linkedinPersonKey(row.linkedin_url);
    const text = key ? texts.get(key) : undefined;
    if (text && !row._profile_text) row._profile_text = text;
  }
}

/**
 * The people search's tools as the agent sees them. agent_run comes without the options
 * prepareAgentRun sets or leaves out itself (its own return format, its own system prompt for the
 * search, people to grade in input.data). The web search comes without its
 * people index: staging 9be9b522 found the first ten with agent_run, then ten more through that
 * index, and those ten reached Results with no grade.
 * What the server would override is not offered, as Anthropic's tool guide advises ("poka-yoke
 * your tools"); plays 11-27 saw four of seven runs carry the agent's own format.
 */
export function searchSchemaForAgent(
  server: Pick<McpServer, "transport" | "endpoint">,
  toolName: string,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const properties = record(schema.properties);
  if (!properties || !isPeopleSearchServer(server)) return schema;
  if (toolName === "web_search_advanced_exa") {
    const category = record(properties.category);
    if (!category || !Array.isArray(category.enum)) return schema;
    const kinds = category.enum.filter((value) => value !== "people");
    return { ...schema, properties: { ...properties, category: { ...category, enum: kinds } } };
  }
  if (toolName !== "agent_run") return schema;
  const { outputSchema: _format, systemPrompt: _steer, ...offered } = properties;
  const input = record(offered.input);
  const inputProperties = record(input?.properties);
  if (input && inputProperties) {
    const { data: _data, ...rest } = inputProperties;
    offered.input = { ...input, properties: rest, ...withoutRequired(input.required, "data") };
  }
  return {
    ...schema,
    properties: {
      ...offered,
      requestedPeople: { type: "integer", minimum: 1 },
      // The request's bookkeeping travels with the dispatch (user decision 2026-12-06: one call,
      // not three); connector-steps saves it through the same services before the search starts.
      searchTarget: nestedSchema(RecruitingSearchTargetInputSchema),
      roundAccepted: nestedSchema(RecruitingRoundAcceptanceSchema),
    },
    ...withoutRequired(schema.required, "outputSchema"),
    allOf: [
      ...(Array.isArray(schema.allOf) ? schema.allOf : []),
      { anyOf: [{ required: ["runId"] }, { required: ["requestedPeople"] }] },
    ],
  };
}

/** A contract schema as one property of a tool's input schema. */
function nestedSchema(schema: z.ZodType) {
  const { $schema: _dialect, ...property } = z.toJSONSchema(schema, { io: "input" });
  return property;
}

function isPeopleSearchServer(server: Pick<McpServer, "transport" | "endpoint">) {
  return (
    server.transport === "streamable_http" &&
    !!server.endpoint &&
    new URL(server.endpoint).host === "mcp.exa.ai"
  );
}

function isAgentRunTool(server: Pick<McpServer, "transport" | "endpoint">, toolName: string) {
  return toolName === "agent_run" && isPeopleSearchServer(server);
}

function withoutRequired(required: unknown, name: string): { required?: unknown } {
  return Array.isArray(required) ? { required: required.filter((key) => key !== name) } : {};
}

/**
 * The people-search key is shared funding, not a shared run history: an agent run is resumed or
 * continued only from a run this person started. A new run returns people by default and skips
 * the people already in the conversation's role, so a wave never pays for someone twice.
 */
export async function prepareAgentRun(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId" | "runId">,
  server: Pick<McpServer, "id" | "revision" | "transport" | "endpoint">,
  toolName: string,
  args: Record<string, unknown>,
  receipt?: {
    creationKey: string;
    dispatch?: { token: string; createdAt: string };
    bind(binding: Omit<ExaRunBinding, "runId">): void;
  },
): Promise<Record<string, unknown>> {
  if (!isAgentRunTool(server, toolName)) return args;
  const named = (["runId", "previousRunId"] as const).filter((field) => args[field] !== undefined);
  const run = await runRole(prisma, actor);
  const roleId = run?.thread.activeRecruitingRoleId;
  if (named.length) {
    const owned = new Set<string>();
    for await (const creation of nativeMcpCreationReceipts(prisma, actor, server, "agent_run", {
      threadId: run?.threadId,
    })) {
      if (creation.args.runId !== undefined) continue;
      const id = mcpObject(creation.result)?.id;
      const bound = ExaRunBinding.safeParse(record(creation.result)?.recruitingSearchBinding);
      if (bound.success && (bound.data.roleId !== roleId || bound.data.runId !== id)) continue;
      if (bound.success && id === args.runId) {
        const saved = record(creation.result);
        const issue = RecruitingSearchReadIssueSchema.safeParse(
          record(saved?.recruitingSearchRead)?.issue,
        ).data;
        if (!saved?.recruitingTerminalEffectId && issue && Date.parse(issue.retryAt) > Date.now())
          throw new PeopleSearchReadDeferred(
            `Status checks for the original search are delayed (${issue.reason}). Its next automatic check is scheduled for ${issue.retryAt}.`,
          );
        receipt?.bind(bound.data);
      }
      if (typeof id === "string") owned.add(id);
      if (named.every((field) => owned.has(String(args[field])))) break;
    }
    for (const field of named)
      if (!owned.has(String(args[field])))
        throw new IsolationError(
          owned.size
            ? `No agent run with that ${field}. Your latest runs, newest first: ${[...owned].slice(0, 3).join(", ")}.`
            : "This agent run is not available in your workspace.",
        );
  }
  if (args.runId !== undefined) return { runId: args.runId };
  if (receipt?.dispatch && (!roleId || !actor.runId))
    throw new IsolationError(PEOPLE_SEARCH_NEEDS_SAVED_ROLE);
  // The first people of a role come from Exa's low effort tier: measured 12-08 it found and graded
  // ten people in 18–24 s against 53–117 s on the automatic tier, in the same format. The recruiter
  // chose (2026-12-08) to see the first people fast while deeper searches fill the rest.
  const firstPeople =
    args.effort === undefined &&
    args.recheckCandidateKeys === undefined &&
    !!roleId &&
    !(await prisma.recruitingCalibrationRound.findFirst({
      where: { roleId, role: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { id: true },
    }));
  const effort = firstPeople ? "low" : args.effort;
  const metered = effort === undefined || effort === "auto" || effort === "ultra";
  const minimum = metered ? 1 : FIXED_EFFORT_PRICE[String(effort)];
  const asked = record(args.budget)?.maxCostDollars;
  if (minimum === undefined) throw new Error("The selected search effort is unavailable.");
  if (
    asked !== undefined &&
    (typeof asked !== "number" || !Number.isFinite(asked) || asked < minimum)
  )
    throw new RecruitingDiscoveryDeferred("The supplied search budget does not cover this search effort.");
  const spend = await accountSpend(prisma, actor.userId);
  const budgetRecord = roleId
    ? (await readRecruitingSearchBudgets(prisma, actor, [roleId])).get(roleId)
    : undefined;
  const remaining =
    budgetRecord?.approvedTotalUsd != null
      ? budgetRecord.approvedTotalUsd - budgetRecord.settledUsd - budgetRecord.reservedUsd
      : Number.POSITIVE_INFINITY;
  if (remaining + 1e-8 < minimum) {
    if (roleId && args.recheckCandidateKeys === undefined)
      await roleDiscoveryGate(prisma, { ...actor, roleId });
    throw new RecruitingDiscoveryDeferred(
      "The remaining authorized USD total for this request does not cover this search effort.",
    );
  }
  const available = spend ? spend.capUsd - spend.spentUsd : Number.POSITIVE_INFINITY;
  if (available + 1e-8 < minimum)
    throw new RecruitingDiscoveryDeferred("The remaining account budget does not cover this search effort.");
  // Exa accepts at most USD 100 on a metered run. Reserve within all applicable authorizations.
  const maximum = metered
    ? Math.min(asked ?? Number.POSITIVE_INFINITY, 100, remaining, available)
    : minimum;
  const budget = { minimum, maximum };
  // The agent's own system prompt for the search is left out: the one staging run that carried one
  // (2026-11-27) returned all ten people without a score, and what the recruiter wants is the query.
  const {
    budget: _budget,
    systemPrompt: _steer,
    metadata: _metadata,
    recheckCandidateKeys,
    requestedPeople,
    searchTarget: _target,
    roundAccepted: _accepted,
    ...rest
  } = args;
  // One people search (decided 2026-11-27): a run finds and grades people in one go, so people
  // already saved are never sent back to be graded a second way (searchSchemaForAgent).
  const { data: _toGrade, ...input } = record(args.input) ?? {};
  const prepared: Record<string, unknown> = {
    ...rest,
    ...(args.input !== undefined ? { input } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(metered
      ? {
          budget: {
            maxCostDollars: maximum,
          },
        }
      : {}),
    // Always the people format. Plays 11-27: four of seven runs carried the agent's own format,
    // their people came back without the search's grade, and Results listed them as not rated.
    outputSchema: AGENT_RUN_PEOPLE_SCHEMA,
  };
  if (!roleId) {
    if (recheckCandidateKeys !== undefined)
      throw new IsolationError("Recheck requires a saved role.");
    return prepared;
  }
  const scope = { roleId, spaceId: actor.spaceId, userId: actor.userId };
  const targeted = recheckCandidateKeys !== undefined;
  if (
    targeted &&
    (!Array.isArray(recheckCandidateKeys) ||
      !recheckCandidateKeys.length ||
      recheckCandidateKeys.length > 20 ||
      !recheckCandidateKeys.every((k) => typeof k === "string" && k.startsWith("linkedin:/in/")))
  )
    throw new IsolationError("Recheck requires up to twenty saved LinkedIn identities.");
  if (requestedPeople !== undefined && (typeof requestedPeople !== "number" || !Number.isSafeInteger(requestedPeople) || requestedPeople < 1 || targeted))
    throw new IsolationError("For a new discovery batch, supply a positive whole number of people.");
  const keys = targeted ? [...new Set(recheckCandidateKeys as string[])] : [];

  const saved = await prisma.recruitingCandidate.findMany({
    where: {
      roleId,
      ...(targeted ? { candidateKey: { in: keys } } : {}),
      role: { id: roleId, spaceId: actor.spaceId, userId: actor.userId },
    },
    select: { candidateKey: true },
  });
  const history = targeted ? undefined : await roleExclusionSource(prisma, actor, roleId);
  const exclusionKeys = new Set([...saved.map(row => row.candidateKey), ...(history?.keys ?? [])]);
  const exclusion = [...exclusionKeys].flatMap((candidateKey) =>
    candidateKey.startsWith("linkedin:")
      ? [{ linkedin_url: `https://www.linkedin.com${candidateKey.slice("linkedin:".length)}` }]
      : [],
  );
  const admission = targeted
    ? { ...(await roleRequestProgress(prisma, scope)), maxPeople: keys.length }
    : receipt && actor.runId
      ? await reserveRecruitingDiscovery(
          prisma,
          scope,
          actor.runId,
          receipt.creationKey,
          receipt.dispatch && { ...receipt.dispatch, budget, sourceExclusionEffectId: history?.id },
          requestedPeople,
        )
      : await roleDiscoveryGate(prisma, scope);
  const { requestId } = admission;
  const maxPeople = Math.min(requestedPeople ?? admission.maxPeople, admission.maxPeople);
  const { hardCriteria, revision, searchBrief } =
    "hardCriteria" in admission ? admission : await roleSearchRequirementsSnapshot(prisma, scope);
  const hard_criteria = findingsSchema(hardCriteria);
  prepared.query = gradeQuery(args.query, hardCriteria, searchBrief);
  const roundDirections = "roundDirections" in admission ? admission.roundDirections : [];
  if (roundDirections.length) {
    prepared.query += `\nRecruiter direction for this discovery only, in chronological order. Later corrections supersede earlier wording on the same point. Keep the saved hard requirements for grading.\n${JSON.stringify(roundDirections.map(({ quote, summary }) => ({ recruiterWords: quote, direction: summary })))}`;
  }
  if (targeted)
    prepared.query +=
      "\nVerify only the people in input.data. Preserve their identities. Return no new people.";
  if (targeted && saved.length !== keys.length)
    throw new IsolationError("A named person is not saved in this role.");
  if (receipt) {
    const binding = {
      roleId,
      requestId,
      requirementsRevision: revision,
      hardCriteria,
      candidateKeys: keys,
      ...(history ? { sourceExclusionEffectId: history.id } : {}),
      ...(roundDirections.length ? { roundDirections } : {}),
      ...(!targeted ? { maxPeople } : {}),
      creationKey: receipt.creationKey,
      createdAt: receipt.dispatch?.createdAt ?? new Date().toISOString(),
    };
    if (receipt.dispatch) {
      const reservedUsd =
        targeted && actor.runId
          ? await reserveRecruitingRecheck(
              prisma,
              scope,
              actor.runId,
              receipt.dispatch.token,
              binding,
              budget,
            )
          : "reservedUsd" in admission
            ? admission.reservedUsd
            : undefined;
      if (metered && reservedUsd !== undefined) prepared.budget = { maxCostDollars: reservedUsd };
      prepared.metadata = { recruitingDispatch: receipt.dispatch.token };
    }
    receipt.bind(binding);
  }
  if (targeted) return { ...prepared, input: { data: exclusion }, outputSchema: recheckSchema(hard_criteria, keys.length) };
  prepared.query += `\nRequested list size for this search: ${maxPeople} distinct people. Return the people supported by the evidence within the authorized budget.`;
  prepared.outputSchema = {
    ...AGENT_RUN_PEOPLE_SCHEMA,
    properties: {
      people: {
        ...AGENT_RUN_PEOPLE_SCHEMA.properties.people,
        maxItems: maxPeople,
        items: {
          ...AGENT_RUN_PEOPLE_SCHEMA.properties.people.items,
          properties: {
            ...AGENT_RUN_PEOPLE_SCHEMA.properties.people.items.properties,
            hard_criteria,
          },
        },
      },
    },
  };
  const given = Array.isArray(input.exclusion) ? input.exclusion : [];
  const ready = exclusion.length
    ? { ...prepared, input: { ...input, exclusion: [...given, ...exclusion] } }
    : prepared;
  return ready;
}

/**
 * A finished people-search agent run reports what it cost in dollars; it goes in the usage ledger
 * once per run (as that service's credits, one per dollar), however often the run is read.
 * An error settling a bound run leaves its reservation intact for recovery from the original receipt.
 */
export async function recordAgentRunCost(
  prisma: Pick<PrismaClient, "usageRecord" | "$transaction">,
  actor: Pick<AdapterContext, "userId" | "spaceId" | "botId" | "runId">,
  server: Pick<McpServer, "slug" | "transport" | "endpoint">,
  toolName: string,
  result: unknown,
): Promise<void> {
  if (
    toolName !== "agent_run" ||
    server.transport !== "streamable_http" ||
    !server.endpoint ||
    new URL(server.endpoint).host !== "mcp.exa.ai"
  )
    return;
  const body = mcpObject(result);
  const rawCost = record(body?.costDollars)?.total;
  const dollars =
    typeof rawCost === "number" || (typeof rawCost === "string" && rawCost.trim())
      ? Number(rawCost)
      : NaN;
  if (
    !["completed", "failed", "cancelled"].includes(String(body?.status)) ||
    !body ||
    typeof body.id !== "string" ||
    !Number.isFinite(dollars) ||
    dollars < 0
  )
    return;
  const binding = ExaRunBinding.safeParse(record(result)?.recruitingSearchBinding).data;
  const recordUsage = (db: Pick<PrismaClient, "usageRecord">) =>
    db.usageRecord.createMany({
      data: [
        {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: actor.botId ?? null,
          runId: actor.runId ?? null,
          parentRunId: actor.runId ?? null,
          provider: server.slug,
          model: toolName,
          unit: "credits",
          quantity: dollars,
          costUsd: dollars,
          costSource: "provider-reported",
          usageSource: "provider_receipt",
          callId: `credits:${server.slug}:${body.id}`,
          operationKind: "retrieval",
        },
      ],
      skipDuplicates: true,
    });
  if (binding && binding.runId === body.id) {
    await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await lockRecruitingSearchBudget(tx, actor.userId);
        await recordUsage(tx);
        await tx.$executeRaw`UPDATE external_effects e SET "recruitingReservedUsd"=NULL FROM runs r
          WHERE r.id=e."runId" AND r."userId"=${actor.userId} AND e."spaceId"=${actor.spaceId}
            AND e."idempotencyKey"=${binding.creationKey} AND e."recruitingReservedUsd" IS NOT NULL
            AND ((e.result #>> '{recruitingSearchBinding,runId}'=${binding.runId}
              AND e.result #>> '{recruitingSearchBinding,roleId}'=${binding.roleId})
              OR (e.status IN ('executing','uncertain')
                AND e.result #>> '{pendingRecruitingSearch,binding,creationKey}'=${binding.creationKey}
                AND e.result #>> '{pendingRecruitingSearch,binding,roleId}'=${binding.roleId}))`;
      }),
    );
    return;
  }
  await recordUsage(prisma).catch((error: unknown) =>
    getLogger().warn("agent run cost not recorded", { error: String(error) }),
  );
}

/** Reads already running, so parallel candidate lists in one turn share one read. */
const lookupsInFlight = new Map<string, Promise<SavedContactLookups>>();

/**
 * What this account's contact lookups did, across its lookup connections and every role.
 * `personKeys` (LinkedIn keys or saved person keys) reads only those people.
 */
export function lookedUpContacts(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId">,
  personKeys?: Iterable<string>,
): Promise<SavedContactLookups> {
  const keys = personKeys ? [...new Set(personKeys)].sort() : undefined;
  const key = `${actor.spaceId}\u0000${actor.userId}\u0000${keys?.join("\u0000") ?? "*"}`;
  let read = lookupsInFlight.get(key);
  if (!read) {
    read = readLookedUpContacts(prisma, actor, keys).finally(() => lookupsInFlight.delete(key));
    lookupsInFlight.set(key, read);
  }
  // Callers add to what they get, so each one gets its own copy.
  return read.then(({ emails, searched, jobs }) => ({
    emails: new Map(emails),
    searched: new Map([...searched].map(([person, sources]) => [person, new Set(sources)])),
    jobs: new Map(jobs),
  }));
}

async function readLookedUpContacts(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId">,
  personKeys?: readonly string[],
) {
  const saved = await readContactLookups(prisma, actor, personKeys ? { personKeys } : {});
  await importedContactEmails(prisma, actor, saved.emails, personKeys);
  return saved;
}

/**
 * Addresses the recruiter's own imported lists gave, by LinkedIn key or else the saved person's
 * key. A list with emails is a known contact: its people are never looked up (and paid for)
 * again, nor asked for. Lookup results come first; a list fills in only who they lack.
 */
async function importedContactEmails(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId">,
  into: Map<string, FoundEmail[]>,
  personKeys?: readonly string[],
) {
  if (personKeys && !personKeys.length) return;
  const wanted = personKeys ? new Set(personKeys) : undefined;
  // A saved LinkedIn person's key is its LinkedIn key; other rows match by their own key.
  const people = personKeys
    ? {
        OR: [
          { candidateKey: { in: [...personKeys] } },
          // As typed or percent-encoded in the list; the key read below confirms the person.
          ...personKeys.flatMap((person) => {
            const handle = person.startsWith("linkedin:/in/") ? person.slice("linkedin:/in/".length) : "";
            return [...new Set([handle, encodeURIComponent(handle)])].flatMap((spelled) =>
              spelled ? [{ linkedinUrl: { contains: `/in/${spelled}`, mode: "insensitive" as const } }] : [],
            );
          }),
        ],
      }
    : {};
  // Each imported row keeps the address the list gave, on the list's own saved page.
  const rows = await prisma.recruitingCandidateOccurrence.findMany({
    where: {
      email: { not: null },
      ...people,
      page: {
        effect: {
          spaceId: actor.spaceId,
          run: { userId: actor.userId },
          kind: "recruiting_research",
          status: "completed",
          request: { path: ["operation"], equals: "import_csv" },
        },
      },
    },
    select: { candidateKey: true, linkedinUrl: true, email: true },
    orderBy: { page: { observedAt: "desc" } },
    take: 5000,
  });
  for (const row of rows) {
    const key = linkedinPersonKey(row.linkedinUrl) ?? row.candidateKey;
    if (!row.email || into.has(key) || (wanted && !wanted.has(key))) continue;
    into.set(key, [{ address: row.email, type: "personal", status: null }]);
  }
}

/** Emails this account's contact lookups saved, by LinkedIn key, across its lookup connections. */
export async function lookedUpContactEmails(
  prisma: PrismaClient,
  actor: Pick<AdapterContext, "userId" | "spaceId">,
) {
  return (await lookedUpContacts(prisma, actor)).emails;
}

/** The best saved email for a person: one without a notice first, then personal before work. */
export function bestLookedUpEmail(
  found: Map<string, FoundEmail[]>,
  ...profiles: (string | null | undefined)[]
) {
  // A saved person without a LinkedIn profile is known by their saved key.
  const emails = profiles
    .flatMap((value) => [linkedinPersonKey(value), value])
    .filter((key): key is string => Boolean(key))
    .flatMap((key) => found.get(key) ?? []);
  return emails.toSorted(compareFoundEmails)[0];
}

export type { RecruitingResearchObservation } from "@rakazo/contracts";

const lifecycle = new Map([
  ["submitted", false],
  ["working", false],
  ["input-required", true],
  ["completed", true],
  ["canceled", true],
  ["failed", true],
]);
// These codes explicitly refuse a request in the provider's public ErrorResponse contract.
const refusalCodes = new Set([
  "invalid_request",
  "unauthorized",
  "auth_unavailable",
  "out_of_credits",
  "task_not_found",
  "task_executing",
  "task_in_cron_mode",
  "task_exists",
]);

/**
 * Re-reads a stored page of result rows the way it was classified when it was saved, so an older
 * role's saved people can be checked against their retained receipt.
 */
export function classifyRecruitingResearchResult(
  raw: unknown,
  options: { providerTaskId?: string },
): RecruitingResearchObservation {
  const observation: RecruitingResearchObservation = {
    deliveryState: "unknown",
    providerTaskId: nonblank(options.providerTaskId) ? options.providerTaskId : null,
    observedProviderState: null,
    done: null,
    providerApplicationConfirmed: false,
    automaticRetry: false,
    usage: null,
  };
  const body = mcpObject(raw);
  if (!body) return observation;
  // A finished people-search agent run that graded people: its structured rows are the page.
  if (options.providerTaskId?.startsWith("agent_run_")) {
    const rows = record(record(body.output)?.structured)?.rows;
    if (body.id !== options.providerTaskId || body.status !== "completed" || !Array.isArray(rows))
      return observation;
    observation.observedProviderState = "completed";
    observation.done = true;
    observation.rows = rows;
    observation.nextCursor = null;
    observation.deliveryState = "accepted";
    return observation;
  }
  if (body.task_id != null && !nonblank(body.task_id)) return observation;
  const taskId = nonblank(body.task_id) ? body.task_id : null;
  if (options.providerTaskId && taskId && options.providerTaskId !== taskId) return observation;
  if (typeof body.error === "string") {
    observation.refusalCode = body.error;
    if (
      typeof body.retry_after === "number" &&
      Number.isFinite(body.retry_after) &&
      body.retry_after >= 0
    )
      observation.retryAfterSeconds = body.retry_after;
    if (body.task_created !== true && refusalCodes.has(body.error))
      observation.deliveryState = "rejected";
    return observation;
  }
  if (record(raw)?.isError === true || (body.error != null && body.state !== "failed"))
    return observation;
  if (!nonblank(options.providerTaskId)) return observation;
  const state = nonblank(body.state) ? body.state : null;
  const queued = body.status === "accepted" || body.activity === "queued";
  if (queued && body.done === true) return observation;
  if (
    state &&
    lifecycle.has(state) &&
    typeof body.done === "boolean" &&
    body.done !== lifecycle.get(state)
  )
    return observation;
  observation.observedProviderState = state ?? (queued ? "queued" : null);
  observation.done = typeof body.done === "boolean" ? body.done : queued ? false : null;
  if (!Array.isArray(body.rows)) return observation;
  if (
    body.next_cursor !== undefined &&
    body.next_cursor !== null &&
    typeof body.next_cursor !== "string"
  )
    return observation;
  const outputId = body.output_id ?? record(body.output)?.id;
  if (outputId != null && !nonblank(outputId)) return observation;
  if (
    body.output_id != null &&
    record(body.output)?.id != null &&
    body.output_id !== record(body.output)?.id
  )
    return observation;
  observation.rows = body.rows;
  if (body.next_cursor !== undefined) observation.nextCursor = body.next_cursor as string | null;
  if (outputId !== undefined) observation.outputId = outputId as string | null;
  observation.deliveryState = "accepted";
  if (
    typeof body.credits_used === "number" &&
    Number.isFinite(body.credits_used) &&
    body.credits_used >= 0
  )
    observation.usage = [{ scope: "task", unit: "credits", amount: body.credits_used }];
  return observation;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Both source views project the same actor-verified occurrence; no provider reads or writes. */
export function createRecruitingCandidateReportReader(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  actor: Actor,
  options: {
    artifacts?: Map<string, Awaited<ReturnType<typeof readActorArtifact>>>;
  } = {},
) {
  const artifacts =
    options.artifacts ?? new Map<string, Awaited<ReturnType<typeof readActorArtifact>>>();
  // ponytail: share verified page decoding only within this actor/role read, never across requests.
  const pages = new Map<
    string,
    {
      observation: Pick<RecruitingResearchObservation, "rows" | "outputId" | "deliveryState">;
      requestCursor: unknown;
    }
  >();
  return async (source: Omit<RecruitingCandidateSource, "crmImports">) => {
    try {
      const { artifactId, sha256 } = source.artifactRef;
      let saved = artifacts.get(artifactId);
      if (!saved) {
        saved = await readActorArtifact(deps, actor, { artifactId });
        artifacts.set(artifactId, saved);
      }
      if (saved.row.hash !== sha256) throw new IsolationError();
      const pageKey = JSON.stringify([
        artifactId,
        sha256,
        source.roleRevisionId,
        source.effectId,
        source.requestCursor,
        source.outputId,
      ]);
      let page = pages.get(pageKey);
      if (!page) {
        let observation: Pick<RecruitingResearchObservation, "rows" | "outputId" | "deliveryState">;
        let requestCursor: unknown;
        const snapshot = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(saved.bytes));
        if (
          snapshot?.version === 1 &&
          (snapshot.kind === "people_search" ||
            snapshot.kind === "csv_import" ||
            snapshot.kind === "reviewer_grades") &&
          Array.isArray(snapshot.rows)
        ) {
          // A people search, CSV import or stored grade page keeps its rows in its own
          // receipt; there is no research task behind it.
          observation = {
            deliveryState: "accepted",
            outputId: null,
            rows: snapshot.rows.map((item: { row?: unknown }) => item?.row),
          };
          requestCursor = null;
        } else if (snapshot?.version === 1 && snapshot.operation === "rows") {
          // A provider rows read saved before research tasks were retired keeps its request and
          // result in the artifact itself.
          if (!source.providerTaskId) throw new IsolationError();
          const read = RecruitingResearchReadArtifactSchema.parse(snapshot);
          if (
            read.effectId !== source.effectId ||
            read.request.task_id !== source.providerTaskId ||
            read.observation.providerTaskId !== source.providerTaskId
          )
            throw new IsolationError();
          observation = classifyRecruitingResearchResult(read.providerResult, {
            providerTaskId: source.providerTaskId,
          });
          if (!isDeepStrictEqual(read.observation, observation)) throw new IsolationError();
          requestCursor = read.request.cursor ?? null;
        } else {
          const direct = boundDirectApprovalDetails(snapshot?.request, "__rakazoCatalogTool");
          const catalog = catalogApprovalDetails(snapshot?.request, "__rakazoCatalogTool");
          const route = direct?.route ?? catalog?.route;
          // A grading agent run's page is read by the run id in its own result.
          const agentRun =
            route?.toolName === "agent_run" ? mcpObject(snapshot.providerResult) : null;
          const args =
            agentRun && typeof agentRun.id === "string"
              ? { task_id: agentRun.id }
              : (direct?.args ?? catalog?.args.arguments);
          if (
            route?.connectorId !== "mcp" ||
            (route.toolName !== "get_rows" && !agentRun) ||
            !args ||
            typeof args !== "object" ||
            Array.isArray(args) ||
            !("task_id" in args) ||
            typeof args.task_id !== "string" ||
            !args.task_id.trim() ||
            (catalog && !["connectors_execute_tool", "mcp_execute_tool"].includes(catalog.toolName))
          )
            throw new IsolationError();
          observation = classifyRecruitingResearchResult(snapshot.providerResult, {
            providerTaskId: args.task_id,
          });
          requestCursor = "cursor" in args ? args.cursor : null;
        }
        page = { observation, requestCursor };
        pages.set(pageKey, page);
      }
      const { observation, requestCursor } = page;
      if (
        requestCursor !== source.requestCursor ||
        (observation.outputId ?? null) !== source.outputId ||
        observation.deliveryState !== "accepted" ||
        !observation.rows ||
        !Number.isSafeInteger(source.rowIndex) ||
        source.rowIndex < 0 ||
        !Object.hasOwn(observation.rows, source.rowIndex)
      )
        throw new IsolationError();
      const row = observation.rows[source.rowIndex];
      return { row, report: projectRecruitingCandidateReport(row) };
    } catch {
      throw new IsolationError();
    }
  };
}
