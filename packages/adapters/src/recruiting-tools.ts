import { createHash, randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorProvider,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { recruitingCandidateProfilesJob } from "@rakazo/adapter-kit";
import { quickSearchResult } from "./recruiting/search/quick-search.js";
import type {
  Actor,
  MessageBlock,
  RecruitingClientCompany,
  RecruitingResearchToolInput,
  RecruitingRoleClientInput,
} from "@rakazo/contracts";
import {
  RecruitingCrmCandidatesReadSchema,
  RecruitingCrmPresenceReadSchema,
  RecruitingCrmRoleMailReadSchema,
  RecruitingRoleClientInputSchema,
  RecruitingRoleToolInputSchema,
} from "@rakazo/contracts";
import type { AutomaticReplyKind } from "@rakazo/core";
import { matchRoleCandidateIdentities, parseCsv } from "@rakazo/core";
import { mcpObject, stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "@rakazo/db"
import type { ExaAssessmentEvidence } from "@rakazo/domain/search"
import type { RecruitingRoleMutationContext, RecruitingRoleToolResult } from "@rakazo/domain/roles";
import { IsolationError, listRoleCampaigns, roleCampaignLeadAddresses, scoped, withTransactionRetry } from "@rakazo/db"
import { confirmedSendRecipients } from "@rakazo/domain/mail"
import { countRolePeople, executeRecruitingRoleMutation, getRecruitingWorkspace, listRecruitingCandidates, readRolePeople, recruitingCsvImportReceipt, recruitingPeopleSearchReceipt, saveRecruitingCandidateCsvImport, saveRecruitingCandidatePeopleSearch } from "@rakazo/domain/roles"
import { editRecruitingClientCompany, fileRecruitingRoleUnderClient, readRecruitingClientCompany, recruitingRoleClientSection } from "@rakazo/domain/crm"
import { isRoleCrmDecisionKey, listRunToolResults, readRoleCrmDecisionPeople, recruitingRoleContactScope, rememberRoleCrmDecisionPerson } from "@rakazo/domain/candidates"
import { roleRequestProgress, shownPeopleNeedingRecheck } from "@rakazo/domain/search";
import { getLogger } from "@rakazo/logging";
import { completeExternalEffect } from "./approval-effect.js";
import { readActorArtifact } from "./artifact-read.js";
import { productEmailSends, productSendsNote } from "./product-sends.js";
import { reviewedCandidateAddresses, roleContactAddressRows } from "./recruiting/candidates/candidate-contact-address.js";
import { primaryCandidateEmail } from "./recruiting/candidates/candidate-page.js";
import {
  isPeopleSearchEndpoint,
  linkedinPersonKey,
  peopleFromSearch,
  prepareRecruitingProfileRows,
} from "./recruiting/candidates/profiles.js";
import { ExaRunBinding, exaAssessments } from "./recruiting/search/exa-evidence.js";
import { PLATFORM_PEOPLE_SEARCH_ENDPOINT } from "@rakazo/providers/exa";
import { bestLookedUpEmail, lookedUpContactEmails } from "./recruiting/search/research.js";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const BRIEF_KEYS = ["fields", "searchFilters", "questions", "rules"] as const;
const ROLE_KEYS = [
  "title",
  "sourceRefs",
  "criteria",
  "preferences",
  "ideals",
  "definitionQuestions",
] as const;

const SOURCE_KINDS = [
  "provider_report",
  "original_material",
  "candidate_statement",
  "recruiter_verified",
];
const READ_STATES = ["read", "unread", "unavailable"];
const SHA256 = /^[a-f0-9]{64}$/;

/**
 * Rewrites one source reference into the shape the schema takes, or drops it when it names no
 * message or file. The server then fills the file fingerprint and checks ownership as before, so a
 * citation slip never costs the save.
 */
function repairSourceRef(
  value: unknown,
  now: string,
  index: number,
  turnRef?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const text = (item: unknown) =>
    typeof item === "string" && item.trim() ? item.trim() : undefined;
  if (!object(value)) return undefined;
  const anchor = object(value.anchor) ? value.anchor : {};
  const file = object(anchor.artifact) ? anchor.artifact : {};
  const artifactId = text(file.artifactId) ?? text(anchor.artifactId) ?? text(value.artifactId);
  const messageId = text(anchor.messageId) ?? text(value.messageId);
  const locator = text(anchor.locator) ?? text(value.locator);
  const sha256 = text(file.sha256) ?? text(anchor.sha256);
  const id = text(value.id) ?? `source-${index + 1}`;
  const cites = anchor.kind === "message" || (!!messageId && !artifactId);
  // The model is not shown message ids: a message citation records the message the run acts for.
  // Without that message yet (the schema pass before the executor), its shape is kept for it.
  // The model's kind is kept: it marks the recruiter's own words (recruiter_verified) apart from a
  // job post pasted in the same message (original_material), which decides what stays a must-have.
  if (cites && turnRef)
    return SOURCE_KINDS.includes(String(value.kind))
      ? { ...turnRef, id: text(value.id) ?? `message-${String(value.kind)}`, kind: value.kind }
      : { ...turnRef, id };
  const fixedAnchor = cites
    ? { kind: "message", messageId: messageId ?? "current", locator: locator ?? "blocks[0].text" }
    : artifactId
      ? {
          kind: "artifact",
          artifact: {
            artifactId,
            sha256: sha256 && SHA256.test(sha256) ? sha256 : "0".repeat(64),
          },
          locator: locator ?? "text",
        }
      : undefined;
  if (!fixedAnchor) return undefined;
  const readState = READ_STATES.includes(String(value.readState))
    ? String(value.readState)
    : "read";
  const time = text(value.readAt) ? Date.parse(String(value.readAt)) : Number.NaN;
  const quote = readState === "read" ? text(value.quote) : undefined;
  const url = text(value.url);
  return {
    id,
    kind: SOURCE_KINDS.includes(String(value.kind)) ? value.kind : "original_material",
    anchor: fixedAnchor,
    readState,
    readAt: readState === "unread" ? null : Number.isNaN(time) ? now : new Date(time).toISOString(),
    ...(url && /^https?:\/\//.test(url) ? { url } : {}),
    ...(quote ? { quote } : {}),
  };
}

/** The person's current message as a role citation, used when a criterion arrives uncited. */
function currentMessageSourceRef(
  message:
    | {
        id: string;
        role: string;
        botId: string | null;
        blocks: readonly MessageBlock[];
      }
    | null
    | undefined,
): Record<string, unknown> | undefined {
  if (message?.role !== "user" || message.botId !== null) return undefined;
  const blockIndex = message.blocks.findIndex(
    (block) => block.kind === "text" && block.text.trim().length > 0,
  );
  const block = message.blocks[blockIndex];
  if (block?.kind !== "text") return undefined;
  return {
    id: "current-message-source",
    kind: "original_material",
    anchor: {
      kind: "message",
      messageId: message.id,
      locator: `blocks[${blockIndex}].text`,
    },
    readState: "read",
    readAt: new Date().toISOString(),
    quote: block.text.trim(),
  };
}

/**
 * The citation the runtime records for a message citation: the run's own message (the newest
 * person's message it took in). The model is not shown message ids.
 */
export async function runMessageCitation(
  prisma: PrismaClient,
  sourceMessageId: string | null,
  turnMessage?: Parameters<typeof currentMessageSourceRef>[0],
): Promise<Record<string, unknown> | undefined> {
  const load = (id: string) =>
    prisma.message.findUnique({
      where: { id },
      select: { id: true, role: true, botId: true, blocks: true, runId: true },
    });
  let source = turnMessage && turnMessage.id === sourceMessageId
    ? turnMessage
    : sourceMessageId ? await load(sourceMessageId) : null;
  // Work handed over by Kruit: the recruiter's own message is the one the handing-over run took in.
  const handed = (source?.blocks as MessageBlock[] | undefined)?.find(
    (block) => block.kind === "bot_message_received",
  );
  if (handed?.kind === "bot_message_received" && handed.returnToMessageId) {
    const outbound = await load(handed.returnToMessageId);
    const run = outbound?.runId
      ? await prisma.run.findUnique({
          where: { id: outbound.runId },
          select: { sourceMessageId: true },
        })
      : null;
    source = run?.sourceMessageId ? await load(run.sourceMessageId) : null;
  }
  return currentMessageSourceRef(
    source ? { ...source, blocks: source.blocks as MessageBlock[] } : turnMessage,
  );
}

export function repairSourceRefs(
  value: unknown,
  now: string,
  turnRef?: Record<string, unknown>,
): Record<string, unknown>[] | undefined {
  if (value === undefined) return undefined;
  return (Array.isArray(value) ? value : [value]).flatMap((item, index) => {
    const repaired = repairSourceRef(item, now, index, turnRef);
    return repaired ? [repaired] : [];
  });
}

/**
 * Repairs harmless slips before the schema check, so they never cost a rejected call and a
 * regenerated brief: a read carries only its operation; a read human-message reference without
 * readAt gets the call time (message reads have no receipt time); brief lists written next to
 * the brief move into it, and role lists written inside it move out. A criterion left without a
 * citation cites the role's first source, or else the person's current message (turnRef). The model
 * is not shown message ids, so every message citation is the run's own message (turnRef).
 */
export function normalizeRecruitingRoleArgs(
  args: Record<string, unknown>,
  now: string,
  turnRef?: Record<string, unknown>,
): Record<string, unknown> {
  if (args.operation === "read") return { operation: "read" };
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const record = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, visit(item)]),
    );
    const anchor = record.anchor as { kind?: unknown } | undefined;
    return anchor?.kind === "message" && record.readState === "read" && record.readAt == null
      ? { ...record, readAt: now }
      : record;
  };
  let visited = visit(args) as Record<string, unknown>;
  if (!["update", "revise"].includes(String(visited.operation))) return visited;
  // Every citation is put into the schema's shape; a criterion keeps at least the role's first one.
  const roleRefs = repairSourceRefs(visited.sourceRefs, now, turnRef);
  if (roleRefs) visited = { ...visited, sourceRefs: roleRefs };
  // A criterion written as a JSON string is parsed; one with no definition questions has none.
  const asObject = (item: unknown): unknown => {
    if (typeof item !== "string") return item;
    try {
      const parsed: unknown = JSON.parse(item);
      return object(parsed) ? parsed : item;
    } catch {
      return item;
    }
  };
  // A requirement written as {id, priority, statement} becomes its one-atom expression.
  const expand = (criterion: Record<string, unknown>): Record<string, unknown> => {
    if (typeof criterion.statement !== "string") return criterion;
    const { statement, employmentRule, ...rest } = criterion;
    if (criterion.expression !== undefined) {
      const expression = criterion.expression;
      if (
        !object(expression) ||
        expression.kind !== "atom" ||
        expression.statement !== statement ||
        (employmentRule !== undefined &&
          (expression.employmentRule === undefined ||
            stableJsonValue(employmentRule) !== stableJsonValue(expression.employmentRule)))
      ) {
        throw new Error("The criterion's statement and expression differ. Supply the intended expression with its source references.");
      }
      return rest;
    }
    return {
      ...rest,
      expression: {
        kind: "atom",
        id: `${String(criterion.id)}-atom`,
        statement,
        ...(employmentRule === undefined ? {} : { employmentRule }),
      },
    };
  };
  const repairCriteria = (list: unknown) =>
    Array.isArray(list)
      ? list.map((item) => {
          const parsed = asObject(item);
          if (!object(parsed)) return parsed;
          const criterion = expand(parsed);
          const questions = {
            definitionQuestions: criterion.definitionQuestions ?? [],
          };
          const refs = repairSourceRefs(criterion.sourceRefs, now, turnRef) ?? [];
          const fallback = roleRefs?.length ? roleRefs.slice(0, 1) : turnRef ? [turnRef] : [];
          if (criterion.sourceRefs === undefined && !fallback.length)
            return { ...criterion, ...questions };
          return {
            ...criterion,
            ...questions,
            sourceRefs: refs.length ? refs : fallback,
          };
        })
      : list;
  if (Array.isArray(visited.criteria))
    visited = { ...visited, criteria: repairCriteria(visited.criteria) };
  else if (object(visited.criteria) && Array.isArray(visited.criteria.upsert))
    visited = {
      ...visited,
      criteria: {
        ...visited.criteria,
        upsert: repairCriteria(visited.criteria.upsert),
      },
    };
  // An update's criteria hold only upsert/remove; other keys written there belong to the call.
  if (visited.operation === "update" && object(visited.criteria)) {
    const { upsert, remove, ...stray } = visited.criteria;
    const criteria = {
      ...(upsert === undefined ? {} : { upsert }),
      ...(remove === undefined ? {} : { remove }),
    };
    const { criteria: _criteria, ...rest } = visited;
    visited = {
      ...stray,
      ...rest,
      ...(Object.keys(criteria).length ? { criteria } : {}),
    };
  }
  const outside = BRIEF_KEYS.filter((key) => Object.hasOwn(visited, key));
  if (!object(visited.brief) && !outside.length) return visited;
  const brief: Record<string, unknown> = object(visited.brief) ? { ...visited.brief } : {};
  const result: Record<string, unknown> = { ...visited };
  for (const key of outside) {
    if (!Object.hasOwn(brief, key)) brief[key] = result[key];
    delete result[key];
  }
  for (const key of ROLE_KEYS) {
    if (!Object.hasOwn(brief, key)) continue;
    if (!Object.hasOwn(result, key)) result[key] = brief[key];
    delete brief[key];
  }
  return { ...result, brief };
}

export async function executeRecruitingRoleTool(
  prisma: PrismaClient,
  context: {
    actor: Actor;
    runId: string;
    sourceMessageId: string | null;
    mutation?: Omit<RecruitingRoleMutationContext, "runId" | "sourceMessageId">;
  },
  untrusted: unknown,
  /** Still passed by executor.ts, which this change does not touch; role saves read no files. */
  _material?: unknown,
): Promise<
  RecruitingRoleToolResult & {
    progress?: Awaited<ReturnType<typeof roleRequestProgress>>;
    needingRecheck?: string[];
    countedLacking?: Record<string, number>;
    /** The role's client company context (read), or the saved one (client). */
    client?: RecruitingClientCompany | null;
    clientNotSaved?: string;
  }
> {
  const { actor, runId, sourceMessageId } = context;
  if (object(untrusted) && untrusted.operation === "client")
    return saveRoleClientCompany(prisma, context, RecruitingRoleClientInputSchema.parse(untrusted));
  const input = RecruitingRoleToolInputSchema.parse(untrusted);
  if (input.operation !== "read") {
    if (!context.mutation) throw new IsolationError();
    const mutation = { ...context.mutation, runId, sourceMessageId };
    // Searches saving into a new role lock it as they save. A deadlock with one rolls the role
    // save back whole (staging branch play), so it runs again instead of failing the agent.
    const saved = await withTransactionRetry(() =>
      executeRecruitingRoleMutation(prisma, actor, mutation, input),
    );
    // The request's count under the saved requirements, so the reply reports it rather than
    // guessing (branch play 12-07: a requirement made a preference was reported as "nobody counts").
    const roleId = saved.workspace?.role.id;
    if (!roleId || !saved.changed) return saved;
    // The save is committed; a failed read leaves the result without the count.
    const progress = await roleRequestProgress(prisma, { ...actor, roleId }).catch(() => undefined);
    // Shown people whose findings predate a changed hard requirement (user decision 12-07).
    const recheck = await shownPeopleNeedingRecheck(prisma, roleId).catch(() => []);
    // How many counted people lack each current hard requirement, the number the recruiter is
    // owed when a requirement is added mid-search (user decision 12-10). Rounds BX and CG 12-12:
    // with it only in request_state, the role's reply to "add fintech" named shown people instead.
    const counts = progress?.requestId
      ? await readRolePeople(prisma, actor, roleId).then(countRolePeople).catch(() => undefined)
      : undefined;
    return {
      ...saved,
      ...(progress ? { progress } : {}),
      ...(recheck.length ? { needingRecheck: recheck } : {}),
      ...(counts?.countedLacking ? { countedLacking: counts.countedLacking } : {}),
    };
  }
  const run = scoped(
    actor,
    await prisma.run.findFirst({
      where: { id: runId, spaceId: actor.spaceId, userId: actor.userId },
      select: {
        spaceId: true,
        userId: true,
        threadId: true,
        bot: { select: { spaceId: true, userId: true } },
      },
    }),
  );
  scoped(actor, run.bot);
  const workspace = await getRecruitingWorkspace(prisma, actor, {
    threadId: run.threadId,
  });
  // The client company's context, so drafts and pitches use what the recruiter recorded.
  const section = workspace
    ? await recruitingRoleClientSection(prisma, actor, {
        threadId: run.threadId,
        roleId: workspace.role.id,
      }).catch(() => null)
    : null;
  const client = section
    ? await readRecruitingClientCompany(prisma, actor, section).catch(() => undefined)
    : undefined;
  return { status: "current", workspace, source: null, changed: false, ...(client ? { client } : {}) };
}

/** recruiting_role client: the role agent's change to its own role's client company context. */
async function saveRoleClientCompany(
  prisma: PrismaClient,
  context: { actor: Actor; runId: string; mutation?: { threadId: string } },
  input: RecruitingRoleClientInput,
) {
  if (!context.mutation) throw new IsolationError();
  const { actor } = context;
  const target = { threadId: context.mutation.threadId, roleId: input.roleId };
  const section = input.company
    ? await fileRecruitingRoleUnderClient(prisma, actor, { ...target, name: input.company })
    : await recruitingRoleClientSection(prisma, actor, target);
  const workspace = await getRecruitingWorkspace(prisma, actor, {
    threadId: context.mutation.threadId,
  });
  if (!section)
    return {
      status: "current" as const,
      workspace,
      source: null,
      changed: false,
      client: null,
      clientNotSaved: "This role is not filed under a client company.",
    };
  const client = input.change
    ? await editRecruitingClientCompany(prisma, actor, { sectionId: section, change: input.change })
    : await readRecruitingClientCompany(prisma, actor, section);
  return { status: "saved" as const, workspace, source: null, changed: true, client };
}

type ResearchDeps = {
  prisma: PrismaClient;
  artifacts: ArtifactStore;
  /** Starts the saved page's profile projection (profile fields, language check) at once. */
  jobs?: Pick<JobPublisher, "enqueue">;
};
type ResearchActor = {
  actor: Actor;
  runId: string;
  sourceMessageId: string | null;
};

export class RecruitingCsvImportError extends Error {}

const CSV_IMPORT_FIELDS = {
  name: "name",
  linkedinUrl: "linkedin_url",
  company: "current_company",
  title: "current_title",
  location: "location",
  resumeUrl: "resume_url",
  email: "email",
} as const;

const CSV_EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/** Save a recruiter-supplied text/csv artifact as one unassessed candidate page on the role. */
export async function importRecruitingCandidateCsv(
  deps: ResearchDeps,
  trusted: ResearchActor & {
    effectId: string;
    effectRequest: unknown;
  },
  input: Extract<RecruitingResearchToolInput, { operation: "import_csv" }>,
  context: AdapterContext,
) {
  if (
    context.runId !== trusted.runId ||
    context.spaceId !== trusted.actor.spaceId ||
    context.userId !== trusted.actor.userId
  )
    throw new IsolationError();
  // Same owner isolation and hash verification as artifact_read.
  let saved: Awaited<ReturnType<typeof readActorArtifact>>;
  try {
    saved = await readActorArtifact(deps, trusted.actor, { artifactId: input.artifactId });
  } catch (error) {
    if (error instanceof IsolationError) throw error;
    throw new RecruitingCsvImportError("Saved artifact could not be read or verified.");
  }
  if (saved.row.mimeType.split(";", 1)[0]?.trim().toLowerCase() !== "text/csv")
    throw new RecruitingCsvImportError("import_csv requires a text/csv artifact.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(saved.bytes);
  } catch {
    throw new RecruitingCsvImportError("This artifact is not valid UTF-8 text.");
  }
  const csv = parseCsv(text);
  const columns: Array<[string, number]> = [];
  for (const [field, column] of Object.entries(input.mapping)) {
    if (column === undefined) continue;
    const index = csv.header.indexOf(column);
    if (index < 0)
      throw new RecruitingCsvImportError(
        `Column "${column}" is not in the CSV header: ${JSON.stringify(csv.header)}.`,
      );
    columns.push([CSV_IMPORT_FIELDS[field as keyof typeof CSV_IMPORT_FIELDS], index]);
  }
  // Every other supplied column stays on the person's record under its own header. A header that
  // spells a mapped field or metadata enters only through the mapping, so it never stands in for one.
  const mapped = new Set(columns.map(([, index]) => index));
  const reserved = new Set<string>(Object.values(CSV_IMPORT_FIELDS));
  const supplied = csv.header.flatMap((header, index) =>
    mapped.has(index) || reserved.has(header) || header.startsWith("_") || !header.trim()
      ? []
      : [[header, index] as [string, number]],
  );
  const rows: Array<{
    rowIndex: number;
    csvRowIndex: number;
    row: Record<string, string>;
  }> = [];
  const skipped: Array<{ csvRowIndex: number; reason: string }> = [];
  for (const [csvRowIndex, cells] of csv.rows.entries()) {
    const row: Record<string, string> = {};
    for (const [key, index] of columns) {
      const value = cells[index]?.trim();
      // An address that is not one is left out, never guessed into one.
      if (value && (key !== "email" || CSV_EMAIL.test(value)))
        row[key] = key === "email" ? value.toLowerCase() : value;
    }
    for (const [header, index] of supplied) {
      const value = cells[index]?.trim();
      if (value) row[header] = value;
    }
    if (!row.name && !row.linkedin_url)
      skipped.push({ csvRowIndex, reason: "missing_name_and_linkedin_url" });
    else rows.push({ rowIndex: rows.length, csvRowIndex, row });
  }
  const captured = {
    artifactSha256: saved.row.hash,
    header: csv.header,
    rows,
    skipped,
    truncated: csv.truncated,
  };
  const bytes = Buffer.from(stableJsonValue(recruitingCsvImportReceipt(input, captured)), "utf8");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const name = `recruiting-csv-import-${hash}.json`;
  const stored = await deps.artifacts.put({ name, mimeType: "application/json", bytes }, context);
  return saveRecruitingCandidateCsvImport(deps.prisma, trusted.actor, trusted, input, {
    ...captured,
    outputArtifact: {
      name,
      mimeType: "application/json",
      size: bytes.byteLength,
      hash,
      storageKey: stored.id,
      clientNonce: `recruiting-csv-import:${trusted.effectId}`,
    },
  });
}

export class RecruitingPeopleSearchError extends Error {}

/** Bound ad hoc imports. A role-bound search retains its full native result. */
const PEOPLE_SEARCH_PAGE_LIMIT = 500;

/** Idempotency prefix of the save the server makes the moment one people search returns. */
export const PEOPLE_SEARCH_AUTOSAVE_KEY = "people-search-autosave:";

/**
 * Who a search save holds, in order: each person's row on its page (`pageId` for a person an
 * earlier save returned, else the save's own page) and whether they were new to the role. The
 * save's effect keeps only these; the people themselves are their saved rows.
 */
type SavedSearchRow = {
  rowIndex: number;
  candidateKey: string;
  alreadyInPool: boolean;
  pageId?: string;
};

export function savedRows(result: unknown): SavedSearchRow[] {
  const rows =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as { candidateRows?: unknown }).candidateRows
      : undefined;
  return Array.isArray(rows)
    ? rows.filter(
        (row): row is SavedSearchRow =>
          Boolean(row) && typeof (row as { candidateKey?: unknown }).candidateKey === "string",
      )
    : [];
}

/**
 * A search save's people, each rebuilt from their saved row (its columns and what the save showed
 * beside them), in the save's order. The same read serves a fresh save and a replayed one.
 */
export async function savedSearchPeople(
  prisma: Pick<PrismaClient, "recruitingCandidateOccurrence">,
  saved: unknown,
): Promise<Array<Record<string, unknown>>> {
  const refs = savedRows(saved);
  const ownPage =
    saved && typeof saved === "object" && !Array.isArray(saved)
      ? (saved as { sourceEffectId?: unknown }).sourceEffectId
      : undefined;
  const pageOf = (row: SavedSearchRow) =>
    row.pageId ?? (typeof ownPage === "string" ? ownPage : undefined);
  const pageIds = [...new Set(refs.flatMap((row) => pageOf(row) ?? []))];
  const people = new Map(
    (pageIds.length
      ? await prisma.recruitingCandidateOccurrence.findMany({
          where: { pageId: { in: pageIds } },
          select: {
            pageId: true,
            rowIndex: true,
            name: true,
            title: true,
            company: true,
            location: true,
            reason: true,
            email: true,
            shown: true,
          },
        })
      : []
    ).map(({ pageId, rowIndex, shown, ...row }) => [
      `${pageId}:${rowIndex}`,
      { ...row, ...(shown && typeof shown === "object" ? shown : {}) },
    ]),
  );
  // An older save's effect still holds whole rows: only its references are read.
  return refs.map((row) => ({
    rowIndex: row.rowIndex,
    candidateKey: row.candidateKey,
    alreadyInPool: row.alreadyInPool,
    ...people.get(`${pageOf(row)}:${row.rowIndex}`),
  }));
}

/**
 * Save the people this run's profile-data searches returned as one unassessed candidate page.
 * With `onlyEffectId` it saves just that one search, which is how each search reaches Results
 * the moment it returns. A later save_search then returns those already-saved rows too.
 */
export async function saveRecruitingPeopleSearch(
  deps: ResearchDeps & {
    /** Explicit agent saves reuse the same page as a concurrent native terminal observation. */
    observedPage?: (effectId: string, binding: ExaRunBinding) => Promise<unknown>;
  },
  trusted: ResearchActor & {
    effectId: string;
    effectRequest: unknown;
    observedTerminal?: {
      requestId: string | null;
      creationKey: string;
      recheck: boolean;
      excludedCandidateKeys?: ReadonlySet<string>;
    };
  },
  input: Extract<RecruitingResearchToolInput, { operation: "save_search" }>,
  context: AdapterContext,
  onlyEffectId?: string,
  /** Preserve the source profile text alongside the provider's original structured row. */
  enrichRows?: (rows: Array<{ row: Record<string, unknown> }>) => Promise<void>,
) {
  if (
    context.runId !== trusted.runId ||
    context.spaceId !== trusted.actor.spaceId ||
    context.userId !== trusted.actor.userId
  )
    throw new IsolationError();
  const sources: Array<{ effectId: string; toolName: string; host: string }> = [];
  const rows: Array<{
    rowIndex: number;
    sourceEffectId: string;
    binding?: { roleId: string; revision: number; requestId: string | null; creationKey: string };
    assessment?: ExaAssessmentEvidence;
    row: Record<string, unknown>;
  }> = [];
  const seen = new Set<string>();
  let truncated = false;
  const saves = onlyEffectId
    ? []
    : await deps.prisma.externalEffect.findMany({
        where: {
          id: { not: trusted.effectId },
          runId: trusted.runId,
          spaceId: trusted.actor.spaceId,
          kind: "recruiting_research",
          status: "completed",
          request: { path: ["operation"], equals: "save_search" },
        },
        orderBy: { createdAt: "asc" },
        select: { id: true, createdAt: true, idempotencyKey: true, result: true },
      });
  // A run that searches in waves saves each wave once: calls an earlier save already took are
  // skipped, and searches the server saved as they returned are reused instead of saved again.
  const previous = saves
    .filter((save) => !save.idempotencyKey.startsWith(PEOPLE_SEARCH_AUTOSAVE_KEY))
    .at(-1);
  const autoSaved = saves.filter(
    (save) =>
      save.idempotencyKey.startsWith(PEOPLE_SEARCH_AUTOSAVE_KEY) &&
      (!previous || save.createdAt > previous.createdAt),
  );
  const autoSavedCalls = new Set(
    autoSaved
      .filter((save) => savedRows(save.result).length)
      .map((save) => save.idempotencyKey.slice(PEOPLE_SEARCH_AUTOSAVE_KEY.length).split(":")[0]),
  );
  // A reused person is named by their row on the page that saved them (`savedSearchPeople`).
  const reused = new Map<string, SavedSearchRow>();
  const reusePage = (pageId: string, result: unknown) => {
    for (const row of savedRows(result))
      if (!reused.has(row.candidateKey))
        reused.set(row.candidateKey, {
          rowIndex: row.rowIndex,
          candidateKey: row.candidateKey,
          alreadyInPool: row.alreadyInPool,
          pageId: row.pageId ?? pageId,
        });
  };
  for (const save of autoSaved) reusePage(save.id, save.result);
  // Oldest call first, so the page keeps the order the searches returned people in.
  const calls = (
    await listRunToolResults(
      deps.prisma,
      trusted.actor,
      trusted.runId,
      undefined,
      undefined,
      onlyEffectId,
    )
  ).reverse();
  for (const call of calls) {
    if (onlyEffectId ? call.effectId !== onlyEffectId : autoSavedCalls.has(call.effectId)) continue;
    const endpoint = call.recruitingExaSource ? PLATFORM_PEOPLE_SEARCH_ENDPOINT : call.endpoint;
    if (!isPeopleSearchEndpoint(endpoint)) continue;
    if (previous && call.createdAt <= previous.createdAt) continue;
    const result =
      object(call.result) && call.result.providerResult ? call.result.providerResult : call.result;
    const native =
      call.toolName === "agent_run" && call.recruitingExaSource && object(result)
        ? ExaRunBinding.safeParse(result.recruitingSearchBinding).data
        : undefined;
    // The quick search beside a deep search carries its own binding, findings and grades.
    const quick = !native && call.recruitingExaSource ? quickSearchResult(result) : undefined;
    const binding = native ?? quick?.binding;
    if (
      !onlyEffectId &&
      binding &&
      deps.observedPage &&
      mcpObject(result)?.status === "completed"
    ) {
      const page = await deps.observedPage(call.effectId, binding);
      if (object(page) && typeof page.sourceEffectId === "string")
        reusePage(page.sourceEffectId, page);
      continue;
    }
    const assessments = quick
      ? quick.assessments
      : native
        ? exaAssessments(mcpObject(result), native, call.effectId)
        : null;
    const people = peopleFromSearch(result, endpoint, call.toolName);
    if (!people.length) continue;
    sources.push({
      effectId: call.effectId,
      toolName: call.toolName,
      host: new URL(endpoint).hostname,
    });
    for (const person of people) {
      const key = linkedinPersonKey(person.linkedin_url);
      if (binding?.candidateKeys.length && (!key || !binding.candidateKeys.includes(key))) continue;
      if (key && trusted.observedTerminal?.excludedCandidateKeys?.has(key)) continue;
      if (seen.has(person.linkedin_url)) continue;
      const assessment = key && assessments ? assessments.get(key) : undefined;
      if (!binding && rows.length >= PEOPLE_SEARCH_PAGE_LIMIT) {
        truncated = true;
        break;
      }
      seen.add(person.linkedin_url);
      rows.push({
        rowIndex: rows.length,
        sourceEffectId: call.effectId,
        ...(binding
          ? {
              binding: {
                ...(binding.candidateKeys.length ? { recheck: true } : {}),
                roleId: binding.roleId,
                revision: binding.requirementsRevision,
                requestId: binding.requestId,
                creationKey: binding.creationKey,
              },
            }
          : {}),
        ...(assessment ? { assessment } : {}),
        row: {
          ...person,
          ...(key && quick?.grades.has(key)
            ? { match_tier: quick.grades.get(key)!.tier, match_score: quick.grades.get(key)!.score }
            : {}),
        },
      });
    }
  }
  if (!rows.length && reused.size) {
    const candidateRows = [...reused.values()];
    const result = {
      status: "saved",
      newPeople: candidateRows.filter((row) => !row.alreadyInPool).length,
      candidateRows,
    };
    if (
      !(await completeExternalEffect(deps.prisma, trusted.effectId, "executing", result as never))
    )
      throw new IsolationError();
    return result;
  }
  if (!rows.length)
    throw new RecruitingPeopleSearchError(
      "No people with a name and LinkedIn profile came back from a profile-data search in this run. Run the people search with the connected profile-data connector first, then save.",
    );
  const normalized = prepareRecruitingProfileRows(rows.map((entry) => entry.row));
  for (const [index, row] of normalized.entries())
    rows[index]!.row = row as Record<string, unknown>;
  await enrichRows?.(rows);
  const captured = { sources, rows, truncated };
  const bytes = Buffer.from(
    stableJsonValue(recruitingPeopleSearchReceipt(input, captured)),
    "utf8",
  );
  const hash = createHash("sha256").update(bytes).digest("hex");
  const name = `recruiting-people-search-${hash}.json`;
  const stored = await deps.artifacts.put({ name, mimeType: "application/json", bytes }, context);
  const saved = await saveRecruitingCandidatePeopleSearch(
    deps.prisma,
    trusted.actor,
    trusted,
    input,
    {
      ...captured,
      outputArtifact: {
        name,
        mimeType: "application/json",
        size: bytes.byteLength,
        hash,
        storageKey: stored.id,
        clientNonce: `recruiting-people-search:${trusted.effectId}`,
      },
    },
  ).finally(async () => {
    if (!trusted.observedTerminal) return;
    // A stopped request or concurrent save may have kept a different upload. A failed
    // commit acknowledgement is ambiguous, so delete only a file confirmed unreferenced.
    const retained = await deps.prisma.artifact
      .count({
        where: { spaceId: trusted.actor.spaceId, storageKey: stored.id },
      })
      .catch(() => null);
    if (retained === 0)
      await deps.artifacts.remove(stored.id, context).catch((error) =>
        getLogger().warn("Unused people-search upload could not be removed", {
          error: String(error),
        }),
      );
  });
  // Transactional outbox: the committed save is the durable intent and the reconciler's sweep
  // recovers a lost enqueue; enqueueing here starts the projection without waiting for that sweep.
  const page = (saved as { sourceEffectId?: unknown; profileFactsVersion?: unknown } | null) ?? {};
  if (deps.jobs && typeof page.sourceEffectId === "string" && page.profileFactsVersion === 1)
    await deps.jobs
      .enqueue(recruitingCandidateProfilesJob(page.sourceEffectId))
      .catch((error) =>
        getLogger().warn("profile projection not enqueued; the sweep retries", {
          error: String(error),
        }),
      );
  if (!reused.size) return saved;
  const fresh = savedRows(saved).filter((row) => !reused.has(row.candidateKey));
  const candidateRows = [...reused.values(), ...fresh];
  return {
    ...(saved as Record<string, unknown>),
    newPeople: candidateRows.filter((row) => !row.alreadyInPool).length,
    candidateRows,
  };
}

const fold = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Case/diacritics-insensitive partial match: every query word appears in the stored name. */
export function personNameMatches(name: string | null | undefined, query: string) {
  const words = fold(query).split(" ").filter(Boolean);
  const stored = fold(name ?? "");
  return words.length > 0 && words.every((word) => stored.includes(word));
}

export type ResolvedRecruitingContact = {
  name: string | null;
  email: string | null;
  linkedinUrl: string | null;
  confirmedContactAddresses?: { address: string; shared: boolean }[];
  sources: ("crm_contact" | "saved_pool" | "confirmed_campaign_recipient")[];
  crmCandidateId: string | null;
  candidateKey: string | null;
  stage: string | null;
  outreachStatus: string | null;
};
type CrmRow = ReturnType<typeof RecruitingCrmCandidatesReadSchema.parse>["rows"][number];
type PoolRow = {
  candidateKey: string;
  name: string | null;
  linkedinUrl: string | null;
  email?: string | null;
  campaignEmail?: string | null;
  lookupEmail?: string;
  confirmedAddress?: string;
  crmCandidateIds?: string[];
};

/** The role's own records for one person: CRM contacts first, then the saved pool. */
export function matchRecruitingContacts(nameOrEmail: string, crmRows: CrmRow[], pool: PoolRow[]) {
  const email = nameOrEmail.includes("@") ? fold(nameOrEmail) : null;
  const matches: ResolvedRecruitingContact[] = [];
  const sourceMatches = (row: PoolRow) =>
    row.candidateKey === nameOrEmail || `sourced:${row.candidateKey}` === nameOrEmail || (email
      ? [row.email, row.lookupEmail, row.campaignEmail, row.confirmedAddress].some(
          (address) => fold(address ?? "") === email,
        )
      : personNameMatches(row.name, nameOrEmail));
  const candidateKeys = matchRoleCandidateIdentities(
    pool.map((row) => ({ ...row, key: row.candidateKey })),
    crmRows.map((row) => ({
      key: row.candidate_id,
      crmCandidateId: row.candidate_id,
      linkedinUrl: row.linkedin_url,
      email: row.email,
    })),
  );
  const byKey = new Map(pool.map((row) => [row.candidateKey, row]));
  const joined = new Set(candidateKeys.values());
  for (const row of crmRows) {
    const source = byKey.get(candidateKeys.get(row.candidate_id) ?? "");
    const direct = email
      ? fold(row.email ?? "") === email
      : personNameMatches(row.full_name, nameOrEmail);
    if (
      !direct &&
      row.candidate_id !== nameOrEmail.replace(/^crm:/, "") &&
      !(source && sourceMatches(source))
    )
      continue;
    matches.push({
      name: row.full_name,
      email:
        source?.confirmedAddress ?? row.email ?? source?.campaignEmail ?? source?.email ?? null,
      linkedinUrl: row.linkedin_url ?? source?.linkedinUrl ?? null,
      sources: source ? ["crm_contact", "saved_pool"] : ["crm_contact"],
      crmCandidateId: row.candidate_id,
      candidateKey: source?.candidateKey ?? null,
      stage: row.stage,
      outreachStatus: row.outreach_status,
    });
  }
  for (const row of pool) {
    if (joined.has(row.candidateKey) || !sourceMatches(row)) continue;
    matches.push({
      name: row.name,
      email: row.confirmedAddress ?? row.campaignEmail ?? row.email ?? null,
      linkedinUrl: row.linkedinUrl,
      sources: ["saved_pool"],
      crmCandidateId: null,
      candidateKey: row.candidateKey,
      stage: null,
      outreachStatus: null,
    });
  }
  return {
    status: !matches.length
      ? ("not_found" as const)
      : matches.length === 1
        ? ("resolved" as const)
        : ("ambiguous" as const),
    matches,
  };
}

// ponytail: per-process, per-run memory of resolved stored emails; a restarted run re-resolves.
const resolvedEmails = new Map<string, Map<string, string | null>>();
export function rememberResolvedContactEmails(runId: string, matches: ResolvedRecruitingContact[]) {
  const emails = resolvedEmails.get(runId) ?? new Map<string, string | null>();
  for (const match of matches) if (match.email) emails.set(fold(match.email), match.name);
  resolvedEmails.delete(runId);
  resolvedEmails.set(runId, emails);
  if (resolvedEmails.size > 500) resolvedEmails.delete(resolvedEmails.keys().next().value!);
}

/** Correspondence lookups use only an address stored for that person in this run's resolution. */
export function unresolvedContactEmailError(runId: string, email: string, name?: string) {
  const stored = resolvedEmails.get(runId)?.get(fold(email));
  return stored === undefined || (name && !personNameMatches(stored, name))
    ? `No stored email for ${name ?? email} in this run.`
    : null;
}

/** Verify cold external UUIDs on the authorized role directory before a native candidate decision. */
export async function verifyRoleCrmDecisionKeys(
  deps: { prisma: PrismaClient; connector?: Pick<ConnectorProvider, "execute"> },
  actor: Actor,
  roleId: string,
  keys: readonly string[],
  context: AdapterContext,
) {
  const rawKeys = [
    ...new Set(
      keys.filter(
        (key) => isRoleCrmDecisionKey(key) && /^[0-9a-f]{8}-/i.test(key.replace(/^crm:/, "")),
      ),
    ),
  ];
  if (!rawKeys.length || !deps.connector) return;
  const stored = await deps.prisma.$transaction((tx) =>
    readRoleCrmDecisionPeople(tx, actor, roleId, rawKeys),
  );
  const known = new Set(stored.map((person) => person.crmCandidateId));
  const missing = new Set(
    rawKeys.map((key) => key.replace(/^crm:/, "")).filter((id) => !known.has(id)),
  );
  if (!missing.size) return;
  const { target } = await recruitingRoleContactScope(deps.prisma, actor, roleId);
  if (!target) return;
  const readStartedAt = new Date();
  const people = await readCrmRoleContacts(deps.connector, target, context);
  for (const person of people)
    if (missing.has(person.candidate_id)) {
      await rememberRoleCrmDecisionPerson(
        deps.prisma,
        actor,
        roleId,
        target,
        person,
        readStartedAt,
      );
    }
}

/** Resolve a named person through the role's CRM-bound contacts and saved candidate pool. */
export async function resolveRecruitingContact(
  deps: {
    prisma: PrismaClient;
    connector?: Pick<ConnectorProvider, "execute">;
  },
  actor: Actor,
  input: { roleId: string; nameOrEmail: string },
  context: AdapterContext,
) {
  const pool: PoolRow[] = [];
  let crmTarget: Awaited<ReturnType<typeof listRecruitingCandidates>>["crmTarget"] = null;
  for (let cursor: string | undefined; ;) {
    const result = await listRecruitingCandidates(deps.prisma, actor, {
      roleId: input.roleId,
      limit: 200,
      sort: "name",
      ...(cursor ? { cursor } : {}),
    });
    crmTarget = result.crmTarget;
    const bound = crmTarget?.target;
    for (const row of result.items) {
      const from = row.crm?.target;
      const sameRole =
        bound &&
        from &&
        from.mcpServerId === bound.mcpServerId &&
        from.serverRevision === bound.serverRevision &&
        from.organizationId === bound.organizationId &&
        from.crmRoleId === bound.crmRoleId;
      pool.push({
        ...row,
        crmCandidateIds: sameRole
          ? (row.crmCandidateIds ?? (row.crm?.receipt ? [row.crm.receipt.candidate_id] : []))
          : [],
      });
    }
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  const crmRows: CrmRow[] = [];
  const crmReadStartedAt = new Date();
  let crm: "read" | "not_bound" | "unavailable" = crmTarget ? "read" : "not_bound";
  const target = crmTarget?.target;
  if (target && !deps.connector) crm = "unavailable";
  else if (target)
    try {
      crmRows.push(...(await readCrmRoleContacts(deps.connector!, target, context)));
    } catch (error) {
      context.signal.throwIfAborted();
      getLogger().warn("recruiting.contact.resolve.crm_unavailable", {
        error: String(error),
      });
      crm = "unavailable";
    }
  const campaigns = await listRoleCampaigns(deps.prisma, {
    spaceId: actor.spaceId,
    userId: actor.userId,
    roleId: input.roleId,
  });
  const leadEmails = new Map(roleCampaignLeadAddresses(campaigns));
  const email = input.nameOrEmail.includes("@") ? input.nameOrEmail.trim().toLowerCase() : null;
  const confirmed = email
    ? await reviewedCandidateAddresses(deps.prisma, actor, input.roleId, [email])
    : [];
  const viaAddress = new Set(confirmed.map((row) => row.candidateKey));
  const found = pool.length ? await lookedUpContactEmails(deps.prisma, actor) : new Map();
  const result = matchRecruitingContacts(
    input.nameOrEmail,
    crmRows,
    pool.map((row) => {
      const lookupEmail = bestLookedUpEmail(found, row.linkedinUrl, row.candidateKey)?.address;
      return {
        ...row,
        ...primaryCandidateEmail(row, lookupEmail),
        lookupEmail,
        campaignEmail: leadEmails.get(row.candidateKey),
        ...(email && viaAddress.has(row.candidateKey) ? { confirmedAddress: email } : {}),
      };
    }),
  );
  if (confirmed.some((row) => row.ambiguous) && result.matches.length) result.status = "ambiguous";
  const resolved = result.status === "resolved" ? result.matches[0] : undefined;
  if (target && resolved?.crmCandidateId && !resolved.candidateKey) {
    const person = crmRows.find((row) => row.candidate_id === resolved.crmCandidateId)!;
    resolved.candidateKey = await rememberRoleCrmDecisionPerson(
      deps.prisma,
      actor,
      input.roleId,
      target,
      person,
      crmReadStartedAt,
    );
  }
  if (email && !result.matches.length) {
    const recipients = await confirmedSendRecipients(
      deps.prisma,
      actor,
      campaigns.map(({ row }) => row.campaignId),
      [email],
    );
    if (recipients.has(email)) {
      // A completed first-send receipt identifies the address even without a CRM or pool profile.
      result.status = "resolved";
      result.matches.push({
        email,
        name: null,
        linkedinUrl: null,
        sources: ["confirmed_campaign_recipient"],
        crmCandidateId: null,
        candidateKey: null,
        stage: null,
        outreachStatus: null,
      });
    }
  }
  const roleAddresses = await roleContactAddressRows(
    deps.prisma,
    actor,
    input.roleId,
    result.matches.flatMap((m) => (m.candidateKey ? [m.candidateKey] : [])),
  );
  for (const match of result.matches) {
    const addresses = new Map(
      roleAddresses
        .filter((a) => a.candidateKey === match.candidateKey)
        .map((a) => [a.address, { address: a.address, shared: a.shared }]),
    );
    if (!addresses.size) continue;
    match.confirmedContactAddresses = [...addresses.values()];
    if (!email) {
      const unique = match.confirmedContactAddresses.filter((a) => !a.shared);
      match.email = unique.length === 1 ? unique[0]!.address : null;
    }
  }
  if (context.runId && result.status === "resolved")
    rememberResolvedContactEmails(context.runId, result.matches);
  const contacts = result.matches.filter((match) => match.crmCandidateId);
  if (!target || crm !== "read" || !contacts.length) return { ...result, crm };
  // The Inbox's source: the role's stored correspondence is the primary "latest mail" answer.
  let messages: ReturnType<typeof RecruitingCrmRoleMailReadSchema.parse>["messages"] = [];
  let correspondence: "read" | "unavailable" = "read";
  try {
    for (const candidateId of new Set(contacts.map((contact) => contact.crmCandidateId!))) {
      // Pages are newest first: once the latest incoming message is present, both requested answers are known.
      const read = await readCrmRoleCorrespondence(deps.connector!, target, context, candidateId, {
        stopAtReceived: true,
      });
      messages.push(...read.messages);
    }
  } catch (error) {
    context.signal.throwIfAborted();
    getLogger().warn("recruiting.contact.resolve.correspondence_unavailable", {
      error: String(error),
    });
    correspondence = "unavailable";
    messages = [];
  }
  return {
    ...result,
    crm,
    matches: result.matches.map((match) => {
      if (!match.crmCandidateId) return match;
      const mine = messages
        .filter((m) => m.candidate_id === match.crmCandidateId)
        .toSorted((a, b) =>
          String(b.timestamp_email ?? "").localeCompare(String(a.timestamp_email ?? "")),
        );
      return {
        ...match,
        correspondence: {
          source: "crm_role_correspondence" as const,
          status: correspondence,
          latest: mailSummary(mine[0]),
          latestReceived: mailSummary(mine.find((m) => m.direction === "received")),
        },
      };
    }),
  };
}

async function crmData(
  connector: Pick<ConnectorProvider, "execute">,
  target: { mcpServerId: string; serverRevision: number },
  context: AdapterContext,
  tool: string,
  args: Record<string, unknown>,
) {
  let data: unknown;
  for await (const event of connector.execute(
    {
      tool,
      route: {
        connectorId: "mcp",
        resourceId: target.mcpServerId,
        resourceRevision: target.serverRevision,
        toolName: tool,
      },
      args,
      executionId: randomUUID(),
    },
    context,
  )) {
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "result")
      data = (event.data as { structuredContent?: { data?: unknown } } | null)?.structuredContent
        ?.data;
  }
  return data;
}

type CrmRoleMail = ReturnType<typeof RecruitingCrmRoleMailReadSchema.parse>["messages"][number];
export type CrmReadTarget = {
  mcpServerId: string;
  serverRevision: number;
  organizationId: string;
  crmRoleId: string;
  clientLabel: string;
  roleLabel: string;
};

function mailSummary(message: CrmRoleMail | undefined, previewLength = 500) {
  return message
    ? {
        direction: message.direction,
        at: message.timestamp_email,
        from: message.from_address,
        to: message.to_address,
        subject: message.subject,
        preview: message.body_text?.slice(0, previewLength) ?? null,
      }
    : null;
}

/** The role's CRM contacts, matched on the exact client and role labels. */
async function readCrmRoleContacts(
  connector: Pick<ConnectorProvider, "execute">,
  target: CrmReadTarget,
  context: AdapterContext,
) {
  const rows: CrmRow[] = [];
  for (let offset = 0; ;) {
    // list_crm_candidates filters by client/role LABELS, not role_spec_id; unreviewed-only is its default.
    const page = RecruitingCrmCandidatesReadSchema.parse(
      await crmData(connector, target, context, "list_crm_candidates", {
        p_org: target.organizationId,
        p_client: target.clientLabel,
        p_role: target.roleLabel,
        p_not_reviewed: false,
        p_limit: 50,
        p_offset: offset,
      }),
    );
    if (
      page.rows.some(
        (row) =>
          row.client_label.trim() !== target.clientLabel.trim() ||
          row.role_label.trim() !== target.roleLabel.trim(),
      )
    )
      throw new IsolationError("The CRM returned contacts outside the selected role.");
    if (page.rows.length) {
      const ids = page.rows.map((row) => row.candidate_id);
      const proof = RecruitingCrmPresenceReadSchema.parse(
        await crmData(connector, target, context, "list_crm_candidates", {
          p_view: "presence",
          p_org: target.organizationId,
          p_role: target.crmRoleId,
          p_candidate_ids: ids,
        }),
      );
      const members = new Set(proof.role_candidate_ids);
      if (
        members.size !== ids.length ||
        ids.some((id) => !members.has(id) || !proof.candidate_ids.includes(id))
      )
        throw new IsolationError("The CRM did not verify membership in the selected role.");
    }
    rows.push(...page.rows);
    offset += page.rows.length;
    if (
      new Set(rows.map((row) => row.candidate_id)).size !== rows.length ||
      page.total === null ||
      offset > page.total ||
      (!page.rows.length && offset !== page.total)
    )
      throw new Error("The CRM contact list changed during paging. Read the role again.");
    if (offset === page.total) break;
  }
  return rows;
}

/**
 * The role's stored correspondence (the Inbox source), newest first, for one candidate or the
 * whole role. Every page must echo the exact organization, role and candidate scope.
 */
async function readCrmRoleCorrespondence(
  connector: Pick<ConnectorProvider, "execute">,
  target: CrmReadTarget,
  context: AdapterContext,
  candidateId: string | null,
  options: {
    stopAtReceived?: boolean;
    maxPages?: number;
    stopBefore?: string;
  } = {},
) {
  const messages: CrmRoleMail[] = [];
  const seen = new Set<string>();
  let offset: number | null = 0;
  for (let page = 0; offset !== null && page < (options.maxPages ?? 1000); page++) {
    const read = RecruitingCrmRoleMailReadSchema.parse(
      await crmData(connector, target, context, "list_crm_role_correspondence", {
        p_org: target.organizationId,
        p_role: target.crmRoleId,
        ...(candidateId ? { p_candidate: candidateId } : {}),
        p_limit: 50,
        p_offset: offset,
      }),
    );
    if (
      read.organization_id !== target.organizationId ||
      read.role_id !== target.crmRoleId ||
      (candidateId ? read.candidate_id !== candidateId : read.candidate_id != null) ||
      read.messages.length > 50 ||
      read.messages.some(
        (message) =>
          message.organization_id !== target.organizationId ||
          (candidateId !== null && message.candidate_id !== candidateId) ||
          seen.has(message.id),
      ) ||
      new Set(read.messages.map((message) => message.id)).size !== read.messages.length ||
      (read.next_offset !== null &&
        (!read.messages.length || read.next_offset !== offset + read.messages.length))
    )
      throw new IsolationError("CRM correspondence scope or pagination changed");
    for (const message of read.messages) {
      seen.add(message.id);
      messages.push(message);
    }
    if (options.stopAtReceived && read.messages.some((message) => message.direction === "received"))
      return { messages, complete: true };
    // Newest first, so a page reaching past the window has read everything inside it.
    if (
      options.stopBefore &&
      read.messages.some(
        (message) => Date.parse(message.timestamp_email ?? "") < Date.parse(options.stopBefore!),
      )
    )
      return { messages, complete: true };
    offset = read.next_offset;
  }
  return { messages, complete: offset === null };
}

/**
 * Everyone on the role who has replied, from the role's stored correspondence (the Inbox
 * source). Unbound or unreadable correspondence is reported as such, never as "nobody replied".
 */
/** A received email on a role, with the sender's CRM name when the role's contacts list it. */
export type RecruitingRoleReply = {
  id: string;
  crmCandidateId: string;
  name: string | null;
  email: string | null;
  at: string;
  from: string | null;
  subject: string | null;
  body: string | null;
  /** What the mail's structured signals say a program wrote, when its read carries them. */
  automatic?: AutomaticReplyKind | null;
};

/**
 * Received emails on a role from `since` on, newest first, read from the role's stored
 * correspondence (the Inbox source) without a model, page by page to the end of the window;
 * `complete` says whether the whole window was read. Names are read only when there is a reply
 * to name.
 */
export async function readRecruitingRoleRepliesSince(
  connector: Pick<ConnectorProvider, "execute">,
  target: CrmReadTarget,
  context: AdapterContext,
  since: string,
): Promise<{ replies: RecruitingRoleReply[]; complete: boolean }> {
  const read = await readCrmRoleCorrespondence(connector, target, context, null, {
    stopBefore: since,
  });
  const received = read.messages.filter(
    (message) =>
      message.direction === "received" &&
      Date.parse(message.timestamp_email ?? "") >= Date.parse(since),
  );
  if (!received.length) return { replies: [], complete: read.complete };
  const contacts = await readCrmRoleContacts(connector, target, context);
  const byId = new Map(contacts.map((row) => [row.candidate_id, row]));
  return {
    complete: read.complete,
    replies: received.map((message) => ({
      id: message.id,
      crmCandidateId: message.candidate_id,
      name: byId.get(message.candidate_id)?.full_name ?? null,
      email: byId.get(message.candidate_id)?.email ?? null,
      at: message.timestamp_email!,
      from: message.from_address,
      subject: message.subject,
      body: message.body_text,
    })),
  };
}

/** A chat without a role: resolve across this user's active roles, each read with its own role checks. */
export async function resolveRecruitingContactAcrossRoles(
  deps: Parameters<typeof resolveRecruitingContact>[0],
  actor: Actor,
  nameOrEmail: string,
  context: AdapterContext,
  roleIds?: readonly string[],
) {
  // ponytail: 50 active roles (cuid order ~ newest); add a cross-role name index if users keep more.
  const roles = await deps.prisma.recruitingRole.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      archivedAt: null,
      ...(roleIds ? { id: { in: [...roleIds] } } : {}),
    },
    select: { id: true, title: true },
    orderBy: { id: "desc" },
    take: 50,
  });
  const matches: (ResolvedRecruitingContact & {
    roleId: string;
    roleTitle: string;
  })[] = [];
  const crm: { roleId: string; crm: "read" | "not_bound" | "unavailable" }[] = [];
  for (const role of roles) {
    // One role whose conversation or agent was removed must not fail the lookup in every other
    // role (simulated 2026-11-16, team-has-no-email).
    const result = await resolveRecruitingContact(
      deps,
      actor,
      { roleId: role.id, nameOrEmail },
      context,
    ).catch((error: unknown) => {
      if (!(error instanceof IsolationError)) throw error;
      getLogger().warn("recruiting.role_read.skipped", {
        "recruiting.role_id": role.id,
      });
      return undefined;
    });
    if (!result) continue;
    crm.push({ roleId: role.id, crm: result.crm });
    matches.push(
      ...result.matches.map((match) => ({
        ...match,
        roleId: role.id,
        roleTitle: role.title,
      })),
    );
  }
  const status = !matches.length
    ? ("not_found" as const)
    : matches.length === 1
      ? ("resolved" as const)
      : ("ambiguous" as const);
  if (status !== "not_found")
    return {
      scope: "all_user_roles" as const,
      status,
      matches,
      crm,
    };
  const sends = await productEmailSends(deps.prisma, actor);
  return {
    scope: "all_user_roles" as const,
    status,
    matches,
    crm,
    sends,
    note: productSendsNote(sends),
  };
}

/**
 * The arguments for the server's one repeat of a refused role save: every citation becomes a plain
 * locator (no quote, so no read receipt is asked of it). The repeat passes the same ownership checks; undefined when it
 * would change nothing.
 */
export function repairedRoleSave(
  args: Record<string, unknown>,
  error: unknown,
): Record<string, unknown> | undefined {
  if (args.operation === "read" || !(error instanceof Error)) return undefined;
  if (
    !(error instanceof IsolationError) &&
    error.name !== "RecruitingPlaybookValidationError" &&
    error.name !== "ZodError"
  )
    return undefined;
  let changed = false;
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== "object") return value;
    const record = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, strip(item)]),
    );
    if (!("anchor" in record) || !("quote" in record)) return record;
    changed = true;
    const { quote: _quote, ...rest } = record;
    return rest;
  };
  const { intent, ...rest } = args;
  const repaired = strip(rest) as Record<string, unknown>;
  if (!changed) return undefined;
  return { ...repaired, ...(intent === undefined ? {} : { intent }) };
}
