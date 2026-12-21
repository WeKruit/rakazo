import { recheckShownPeople, type RecheckBatch } from "./recheck-shown.js";
import { createHash } from "node:crypto";
import type {
  AdapterContext,
  ArtifactStore,
  ConnectorProvider,
  WebFetchResult,
} from "@rakazo/adapter-kit";
import type { Actor, RecruitingCandidate, RecruitingRoleCandidate } from "@rakazo/contracts";
import {
  RecruitingCandidatesToolInputSchema,
  RecruitingMaterialReadPayloadSchema,
} from "@rakazo/contracts";
import { CONTACTS_CSV_HEADER, clientHandoffCsv, contactsCsv } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, scoped } from "@rakazo/db"
import { findRecruitingRoleIds, getRecruitingWorkspaceRoleId, listRecruitingCandidateSources, readRecruitingActivity, readRecruitingCalibrationRound, readRecruitingRoleCriteria, readRecruitingToday, readRoleReport, recordRecruitingWebMaterial } from "@rakazo/domain/roles"
import { projectRecruitingInboxMessages, readRecruitingGmailSends } from "@rakazo/domain/mail"
import { readRecruiterSeen, readRecruitingResultsMarks } from "@rakazo/domain/search"
import { recruitingClientHandoff } from "@rakazo/domain/crm";
import { getLogger } from "@rakazo/logging";
import { roleCandidateMailHistory } from "../../candidate-mail-arrival.js";
import { readCandidateMailMaterials } from "../../candidate-mail-materials.js";
import { matchingCandidateMailRoles } from "../../candidate-mail-role-matches.js";
import { gmailRepliesSince, mailHeaderAddress } from "../../recruiting-checkin-mail.js";
import { getRecruitingCorrespondence } from "../../recruiting-reads.js";
import {
  rememberResolvedContactEmails,
  resolveRecruitingContact,
  resolveRecruitingContactAcrossRoles,
} from "../../recruiting-tools.js";
import { listRecruitingAccountContacts, readRecruitingAccountView } from "../roles/account.js";
import {
  createRecruitingCandidateReportReader,
} from "../search/research.js";
import {
  feedbackBeforeRound,
  listedBeforeRound,
  ROUND_REPEATS,
  roundListedNotRecorded,
  roundRepeats,
} from "../search/round-check.js";
import { readRecruitingCandidatePage, readRoleState } from "./candidate-page.js";
import { readCandidateRecords } from "./candidate-record.js";
import { readRecruitingCandidateSubset } from "./candidate-subset.js";

type RecruitingRunContext = { actor: Actor; runId: string; threadId: string; botId: string };
/** A missing record never stops work the recruiter's own words already describe. */
/**
 * What a role's status numbers mean. Staging 44c1ad44 (what-happened): Kruit said 153 people
 * where the shortlist page showed 0, and read a check in the role's chat at 07:38 as new activity
 * after saying nothing was new since yesterday.
 */
const ROLE_STATUS_NOTE =
  "status.savedPeople is the role's Results total, including deduplicated search, recruiting email and CRM contacts. A null total means Results could not establish the complete count. status.grades counts only people with an original Exa discovery grade. status.progress gives the current search request's count, target and remaining count. status.shortlisted counts only the shortlist page's people. status.lastActivityAt is the last message in the role's chat (a check or a question counts), not a new person, send or reply: for what is new since a time, read operation activity.";

/**
 * Role sequences are all this read covers; a reply to an older one-off email (sent before every
 * email belonged to a role) lives only in the mailbox.
 */
export const ONE_OFF_REPLIES_NOTE =
  "Role sequence and stored correspondence records do not establish the absence of a reply. Only the mailbox that sent the message establishes it: Gmail search_threads for a Gmail exchange, search_contact_emails for the outreach mailbox.";

/**
 * An account with no open role: the roles it closed, so an empty list is known to be the whole
 * record. Simulated 11-16 (push-back-on-correct-answer, 6/10 twice): "I made three yesterday"
 * got "you're right, I was wrong" and "maybe another account" on an account that never had one.
 */
async function noOpenRoles(prisma: Pick<PrismaClient, "recruitingRole">, actor: Actor) {
  const closed = await prisma.recruitingRole.findMany({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      OR: [
        { archivedAt: { not: null } },
        { sourceThread: { group: { archivedAt: { not: null } } } },
        { sourceThread: { bot: { archivedAt: { not: null } } } },
      ],
    },
    orderBy: { id: "desc" },
    take: 10,
    select: { title: true, archivedAt: true },
  });
  return {
    closedRoles: closed.map((role) => ({
      title: role.title,
      closedAt: role.archivedAt?.toISOString() ?? null,
    })),
    note: closed.length
      ? "No open roles. closedRoles are the account's closed roles, newest first."
      : "No open or closed roles: this account has never had a role; this is its whole record.",
  };
}

async function requireRecruitingRun(
  prisma: PrismaClient,
  trusted: RecruitingRunContext,
  context: AdapterContext,
) {
  if (
    context.spaceId !== trusted.actor.spaceId ||
    context.userId !== trusted.actor.userId ||
    context.runId !== trusted.runId ||
    context.botId !== trusted.botId
  )
    throw new IsolationError();
  context.signal.throwIfAborted();
  const run = scoped(
    trusted.actor,
    await prisma.run.findFirst({
      where: { id: trusted.runId, spaceId: trusted.actor.spaceId, userId: trusted.actor.userId },
      select: {
        spaceId: true,
        userId: true,
        threadId: true,
        botId: true,
        bot: { select: { spaceId: true, userId: true } },
      },
    }),
  );
  scoped(trusted.actor, run.bot);
  if (run.threadId !== trusted.threadId || run.botId !== trusted.botId) throw new IsolationError();
}

/**
 * The mark Results shows for a round's person, by the page's own rule: a pass, or the recruiter's
 * "not a fit" with no decision after it, shows as passed. fosp x5 11-20: asked whether the people
 * turned down were marked, Kruit read their empty decision as unmarked although Results showed them
 * passed.
 */
export function resultsMark(person: {
  decision?: "hold" | "pass";
  recruiterVerdict?: "good_example" | "not_fit";
}): "on hold" | "not a fit" | undefined {
  // Results labels these "Passed" in English and 不合适 in Chinese. Branch d29d7154: relayed as
  // "passed", Kruit told a Chinese recruiter they were 已通过 (approved).
  if (person.decision === "hold") return "on hold";
  return person.decision === "pass" || person.recruiterVerdict === "not_fit"
    ? "not a fit"
    : undefined;
}

/** People per numbered page of a candidate list read. */
/**
 * Full rows (profile report, grade reason, findings) run ~5,400 characters each; past about
 * 50,000 characters the agent gets a saved-file notice instead of the result (round AR PM: 20 rows
 * = 107,699 characters and the role could not name the people). Brief rows page 200 at a time.
 */
const FULL_ROWS_PER_PAGE = 6;
/** The most people one export from chat carries, as on the Contacts page. */
const CONTACTS_EXPORT_MAX = 5000;

/** The fields of a listed person that say what the recruiter already saw of them. */
export type RecruiterListItem = {
  candidateKey?: unknown;
  location?: string | null;
  shownInRound?: number;
  /** What the recruiter saw of them, in words; absent for someone new. */
  alreadySeen?: string;
  recruiterVerdict?: "good_example" | "not_fit";
  decision?: string | null;
};

/**
 * Who a page of a role's people shows the recruiter: never anyone turned down, shown in a round or
 * already listed in this reply. `inRounds` counts the people left out because a round already
 * showed them.
 */
export function peopleToShow<T extends RecruiterListItem>(
  items: readonly T[],
  input: { size: number; listed: ReadonlySet<string> },
): { shown: T[]; inRounds: number } {
  const page = items.slice(0, input.size);
  const shown = page.filter(
    (item) =>
      item.recruiterVerdict !== "not_fit" &&
      item.decision !== "pass" &&
      item.shownInRound === undefined &&
      !(typeof item.candidateKey === "string" && input.listed.has(item.candidateKey)),
  );
  return { shown, inRounds: page.filter((item) => item.shownInRound !== undefined).length };
}

/** About 10k tokens: a whole account read stays one tool result the model can still answer from. */
const ACCOUNT_PAGE_CHARS = 40_000;

/**
 * Ends a page of account roles at the last role that fits, paging on from it as the reader's own
 * cursor does (roles after that id). Staging 11-20: 20 roles of sequences, each with its stored
 * mail, did not fit the model's context and the turn failed with nothing said.
 */
function fitAccountPage(result: { items: { roleId: string }[]; nextCursor: string | null }): void {
  let used = 0;
  const kept = result.items.findIndex((item, index) => {
    used += JSON.stringify(item).length;
    return index > 0 && used > ACCOUNT_PAGE_CHARS;
  });
  if (kept < 0) return;
  result.items = result.items.slice(0, kept);
  result.nextCursor = result.items.at(-1)!.roleId;
}

/**
 * A directory row in its concise form: who the person is and where they stand, without the saved
 * profile, requirement evidence or CRM profile. Round F 12-09: a 50-person directory page was
 * 55,671 characters and was cut off, so Kruit could not tell whether 60 people were distinct.
 * Anthropic, "Writing effective tools for agents": a concise default with a detailed option.
 */
function conciseDirectoryRow(person: RecruitingRoleCandidate) {
  const { sourced, crm } = person;
  return {
    key: person.key,
    name: person.name,
    title: person.title,
    location: person.location,
    linkedinUrl: person.linkedinUrl,
    email: person.email,
    shortlisted: person.shortlisted,
    sourced: sourced && {
      candidateKey: sourced.candidateKey,
      ...(sourced.contactLookup ? { contactLookup: sourced.contactLookup } : {}),
      tier: sourced.tier,
      ...(sourced.qualification ? { qualification: sourced.qualification.state } : {}),
    },
    crm: crm && {
      stage: crm.stage,
      contactStatus: crm.contactStatus,
      outreachStatus: crm.outreachStatus,
      ...(crm.lastReplyAt ? { lastReplyAt: crm.lastReplyAt } : {}),
    },
  };
}

/**
 * Full rows that no longer fit one result the model reads come back as their identifying fields:
 * past that size the SDK hands back a saved-file notice instead (round CI 12-12: six full rows
 * were 62,204 characters, and the reply to the recruiter was the model's English aside to itself).
 */
function fitFullRows<T extends { items: Record<string, unknown>[] }>(page: T): T {
  const chars = JSON.stringify(page).length;
  if (chars <= ACCOUNT_PAGE_CHARS) return page;
  const keep = ["candidateKey", "name", "title", "company", "location", "linkedinUrl", "email",
    "shortlisted", "ranking", "qualification", "shownInRound", "numberInRound", "alreadySeen", "recruiterVerdict"];
  return {
    ...page,
    items: page.items.map((item) => ({
      ...Object.fromEntries(keep.flatMap((key) => (key in item ? [[key, item[key]]] : []))),
      ...(typeof item.contactLookup === "string" ? { contactLookup: item.contactLookup } : {}),
    })),
    detail: `identifying fields only: full rows for these ${page.items.length} people are ${chars} characters, more than one result holds; name one person with query for their full row`,
  };
}

/** Use the role profile's original mail and verified CRM identity for one selected person. */
async function readRoleProfileResume(
  prisma: PrismaClient,
  actor: Actor,
  roleId: string,
  person: Pick<RecruitingCandidate, "candidateKey" | "crmCandidateIds">,
) {
  const candidateKeys = person.candidateKey.startsWith("crm-contact:") ? [] : [`sourced:${person.candidateKey}`];
  if (person.crmCandidateIds?.length === 1) candidateKeys.push(`crm:${person.crmCandidateIds[0]}`);
  const materials = await readCandidateMailMaterials(prisma, actor, { roleId, candidateKeys });
  const current = materials.items.find((item) => item.currentResume);
  return {
    materialsStatus: materials.status,
    currentResume: current ? {
      sourceId: current.sourceId,
      providerMessageId: current.providerMessageId,
      materialReceiptId: current.materialReceiptId,
      // list_materials returns the full original when a résumé fills the body of an email.
      source: current.source.kind === "text" ? { kind: "text" } : current.source,
    } : null,
  };
}

/** The role's Results page, the recruiter's own view of every saved person
 * (fosp x5 11-20: without it Kruit wrote an HTML file and said it had attached a page). */
async function resultsPageOf(
  deps: { prisma: Pick<PrismaClient, "recruitingRole">; webOrigin?: string },
  roleId: string,
): Promise<{ resultsPage?: string; rolePages?: Record<string, string> }> {
  if (!deps.webOrigin) return {};
  const role = await deps.prisma.recruitingRole
    .findFirst({ where: { id: roleId }, select: { sourceThread: { select: { groupId: true } } } })
    .catch(() => null);
  const groupId = role?.sourceThread?.groupId;
  if (!groupId) return {};
  const page = (view: string) => new URL(`/app/g/${groupId}?view=${view}`, deps.webOrigin).href;
  // The role's other pages, so a page the recruiter asks for is a link, not a description.
  return {
    resultsPage: page("results"),
    rolePages: { jobBrief: page("brief"), sentEmails: page("sequence"), interview: page("interview") },
  };
}

export async function executeRecruitingCandidatesTool(
  deps: {
    prisma: PrismaClient;
    artifacts: ArtifactStore;
    connector?: Pick<ConnectorProvider, "execute">;
    /** Web app origin, for the link to the role's Results. */
    webOrigin?: string;
    recheck?: (batch: RecheckBatch) => Promise<unknown>;
  },
  trusted: RecruitingRunContext,
  untrusted: unknown,
  context: AdapterContext,
) {
  const input = RecruitingCandidatesToolInputSchema.parse(untrusted);
  const started = performance.now();
  let succeeded = false;
  // Phase split for the existing timing line: authorization, database page, saved reports.
  let authorizeMs: number | null = null;
  let queryMs: number | null = null;
  let reportReadMs: number | null = null;
  let itemCount: number | null = null;
  try {
    await requireRecruitingRun(deps.prisma, trusted, context);
    const roleId = await getRecruitingWorkspaceRoleId(deps.prisma, trusted.actor, {
      threadId: trusted.threadId,
    });
    authorizeMs = Math.round(performance.now() - started);
    const queryStarted = performance.now();
    // A chat with no role of its own (Kruit) names the role by roleId. Hand back the open
    // roles so the next call reads the right one, instead of a dead end the model routes around.
    const noCurrentRole = async () => ({
      status: "no_current_role" as const,
      roles: await deps.prisma.recruitingRole.findMany({
        where: {
          userId: trusted.actor.userId,
          spaceId: trusted.actor.spaceId,
          archivedAt: null,
          sourceThread: { OR: [{ group: { archivedAt: null } }, { bot: { archivedAt: null } }] },
        },
        orderBy: { id: "desc" },
        take: 30,
        select: { id: true, title: true },
      }),
    });
    if (input.operation === "latest_report") {
      const selected = input.roleId ?? roleId;
      if (!selected) return noCurrentRole();
      const original = await readRoleReport(deps.prisma, trusted.actor, selected);
      succeeded = true;
      // Big-ask plays 12-08: asked from Kruit to open a role's Results, it had only a manual path to give.
      return { operation: "latest_report" as const, original, ...(await resultsPageOf(deps, selected)) };
    }
    if (input.operation === "request_state") {
      const selected = input.roleId ?? roleId;
      if (!selected) return noCurrentRole();
      const state = await readRoleState(deps.prisma, trusted.actor, selected, input.detail);
      if (!state) throw new IsolationError();
      succeeded = true;
      return { operation: "request_state" as const, ...state, ...(await resultsPageOf(deps, selected)) };
    }
    if (input.operation === "mail_history") {
      if (!roleId)
        throw new IsolationError(
          "Read candidate correspondence in the selected role's conversation",
        );
      let gmailMailbox:
        | { status: "checked_threads"; threads: number; checkedAt: string }
        | { status: "no_recorded_thread" | "read_incomplete" }
        | undefined;
      let outreachMailbox:
        | Pick<
            Awaited<ReturnType<typeof getRecruitingCorrespondence>>,
            "checkedAt" | "status" | "partial"
          >
        | undefined;
      if (!input.cursor && deps.connector) {
        const target = { kind: "bot" as const, botId: trusted.botId, threadId: trusted.threadId };
        const reauthorize = async () => {
          await requireRecruitingRun(deps.prisma, trusted, context);
          return target;
        };
        const conversation = { ...trusted.actor, id: trusted.threadId };
        const sends = await readRecruitingGmailSends(deps.prisma, new Date(0), {
          conversation, recipient: input.email,
        });
        if (sends.length) {
          try {
            const source = await gmailRepliesSince(
              { prisma: deps.prisma, connector: deps.connector }, conversation, [trusted.botId],
              sends, context, new Date(0).toISOString(), new Set(),
            );
            let complete = source.complete;
            const owned = [];
            for (const row of source.rows) {
              if (row.direction === "sent") continue; // Already persisted as the verified send anchor.
              if (mailHeaderAddress(row.sender) !== input.email.toLowerCase() || row.snippet) continue;
              const matches = await matchingCandidateMailRoles(deps.prisma, trusted.actor, row);
              if (matches.length === 1 && matches[0]?.id === roleId) owned.push(row);
              else if (matches.some((match) => match.id === roleId)) complete = false;
            }
            await reauthorize();
            const now = new Date();
            for (let i = 0; i < owned.length; i += 200)
              await projectRecruitingInboxMessages(deps.prisma, trusted.actor, {
                roleId, emails: owned.slice(i, i + 200), observedAt: now,
              });
            gmailMailbox = complete
              ? {
                  status: "checked_threads",
                  threads: new Set(sends.map((s) => JSON.stringify([s.serverId, s.threadId]))).size,
                  checkedAt: now.toISOString(),
                }
              : { status: "read_incomplete" };
          } catch (error) {
            context.signal.throwIfAborted();
            if (error instanceof IsolationError) throw error;
            gmailMailbox = { status: "read_incomplete" };
          }
        } else gmailMailbox = { status: "no_recorded_thread" };
        const fresh = await getRecruitingCorrespondence(
          deps.prisma,
          trusted.actor,
          target,
          "inbox",
          undefined,
          undefined,
          { contactEmail: input.email },
          {
            connectors: deps.connector,
            artifacts: deps.artifacts,
            signal: context.signal,
            reauthorize,
            stillAuthorized: async () => {
              await reauthorize();
              return true;
            },
          },
        );
        if (fresh.emails.length)
          await projectRecruitingInboxMessages(deps.prisma, trusted.actor, {
            roleId,
            emails: fresh.emails,
            observedAt: new Date(fresh.checkedAt ?? Date.now()),
          });
        outreachMailbox = {
          checkedAt: fresh.checkedAt,
          status: fresh.status,
          partial: fresh.partial,
        };
      }
      const result = await roleCandidateMailHistory(
        deps.prisma,
        trusted.actor,
        roleId,
        input.email,
        input.cursor,
      );
      itemCount = result.messages.length;
      succeeded = true;
      return {
        ...result,
        coverage: { roleId, contactEmail: input.email, gmail: gmailMailbox ?? { status: "saved_page" } },
        ...(outreachMailbox ? { outreachMailbox } : {}),
      };
    }
    if (input.operation === "resolve") {
      // A named role of the account is read from any conversation; unnamed, a role conversation
      // resolves in its own role (open-zh 12-20: a hand-off through Kruit never brought the answer back).
      const resolveRoleId = input.roleId ?? roleId;
      const result = resolveRoleId
        ? await resolveRecruitingContact(
            deps,
            trusted.actor,
            { roleId: resolveRoleId, nameOrEmail: input.nameOrEmail },
            context,
          )
        : await resolveRecruitingContactAcrossRoles(
            deps,
            trusted.actor,
            input.nameOrEmail,
            context,
            input.roleIds,
          );
      itemCount = result.matches.length;
      succeeded = true;
      // Each match's record in its role (the recruiter's hold or pass, mail, interviews), so a reply
      // is drafted against it and an answer about several roles reads the same record as one role
      // (12-16: Kruit read Dana's pass in role B as missing because the cross-role read had none).
      const withRecord = async <M extends { email?: string | null }>(roleOf: string, matches: M[]) => {
        const records = await readCandidateRecords(deps.prisma, trusted.actor, {
          roleId: roleOf,
          threadId: trusted.threadId,
          emails: matches.flatMap((match) => (match.email ? [match.email] : [])),
        }).catch(() => "unread" as const);
        return matches.map((match) => ({
          ...match,
          record:
            records === "unread"
              ? ("unread" as const)
              : match.email
                ? (records.get(match.email.trim().toLowerCase()) ?? null)
                : null,
        }));
      };
      if (resolveRoleId) return { ...result, matches: await withRecord(resolveRoleId, result.matches) };
      const across = result as Awaited<ReturnType<typeof resolveRecruitingContactAcrossRoles>>;
      const matches = [];
      for (const id of new Set(across.matches.map((match) => match.roleId)))
        matches.push(...(await withRecord(id, across.matches.filter((match) => match.roleId === id))));
      return { ...across, matches };
    }
    if (input.operation === "recheck" || input.operation === "recheck_outdated") {
      if (!roleId) throw new Error("Re-checking people runs in the role's own conversation.");
      if (!deps.recheck) throw new Error("This role has no assigned people-search connection.");
      if (input.operation === "recheck_outdated") {
        const result = await recheckShownPeople(deps.prisma, { ...trusted.actor, roleId }, deps.recheck, context.signal, deps.artifacts);
        itemCount = result.submitted;
        succeeded = !result.failures.length;
        return { operation: input.operation, ...result };
      }
      const result = await deps.recheck({ ...input, roleId });
      context.signal.throwIfAborted();
      itemCount = input.candidateKeys.length;
      succeeded = true;
      return { operation: input.operation, search: result };
    }
    if (input.operation === "activity") {
      // Simulated 11-16 (what-happened-since-yesterday, 1/10): "what's new on each role since
      // yesterday" had no read that answers it, so Kruit talked about an open card instead.
      const until = input.until ?? new Date().toISOString();
      const activityRoleId = input.roleId ?? roleId;
      const result = await readRecruitingActivity(deps.prisma, trusted.actor, {
        since: input.since,
        until,
        ...(activityRoleId ? { roleId: activityRoleId } : {}),
      });
      itemCount = result.roles.length;
      succeeded = true;
      return {
        operation: input.operation,
        since: input.since,
        until,
        ...result,
        note: `Roles not listed had nothing new (quietRoles counts them). emailedPeople and repliedPeople come from the role's stored email; mail "none_stored" means those two are unknown for that role, not zero; mail "no_outreach" means no indexed mail, campaign or CRM attachment for that role. A Gmail message may still be awaiting indexing. ${ONE_OFF_REPLIES_NOTE}`,
      };
    }
    if (input.operation === "directory") {
      const selected = input.roleId ?? roleId;
      if (!selected) return noCurrentRole();
      if (!deps.connector)
        throw new Error("Reading the role CRM requires its connected tool host.");
      const page = await readRecruitingAccountView(
        {
          ...deps,
          connectors: deps.connector,
          signal: context.signal,
          stillAuthorized: async () => {
            await requireRecruitingRun(deps.prisma, trusted, context);
            return true;
          },
        },
        trusted.actor,
        {
          view: "contacts",
          roleId: selected,
          limit: 1,
          ...(input.itemCursor ? { itemCursor: input.itemCursor } : {}),
        },
      );
      const directory = page.items.find((item) => item.roleId === selected)?.candidates;
      if (!directory) throw new IsolationError("The role directory could not be read.");
      succeeded = true;
      itemCount = directory.items.length;
      // From outside the role's conversation (Kruit) the read also carries its saved requirements.
      const roleCriteria = selected === roleId ? undefined : await readRecruitingRoleCriteria(deps.prisma, trusted.actor, selected);
      // Detailed rows only when the page still fits one result the model reads; past that the SDK
      // hands back a saved-file notice instead (round BD solo: 78 people, 55,645 characters, and
      // Kruit sent a helper to parse a file it could not open).
      const detailedChars = input.detail === "detailed" ? JSON.stringify(directory.items).length : 0;
      const detailed = detailedChars > 0 && detailedChars <= ACCOUNT_PAGE_CHARS;
      const rows = detailed ? directory.items : directory.items.map(conciseDirectoryRow);
      return { operation: "directory", roleId: selected, ...(roleCriteria ? { roleCriteria } : {}), ...directory, items: rows,
        ...(detailedChars && !detailed
          ? { detail: `concise: detailed rows for these ${directory.items.length} people are ${detailedChars} characters, more than one result holds` }
          : {}),
        evidenceScope: { roleIdsChecked: [selected], otherRolesChecked: false,
          ...(roleId ? { crossRoleStatus: "This result covers one role; another role of the account is read by naming its roleId." } : {}) } };
    }
    // Cards are posted by the conversation's tool (agent-session/tools/recruiting/candidates.ts).
    if (input.operation === "open" || input.operation === "open_page")
      return { operation: input.operation, shown: 0 };
    if (input.operation === "contacts") {
      // Simulated 11-14: "which roles have people not emailed yet" got "cannot verify" on an
      // account with 985 roles. The Contacts page's own read answers it, newest people first.
      const filters = {
        ...((input.roleId ?? roleId) ? { roleIds: [(input.roleId ?? roleId)!] } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.contacted !== undefined ? { contacted: input.contacted } : {}),
        ...(input.replied !== undefined ? { replied: input.replied } : {}),
        ...(input.personKeys ? { personKeys: input.personKeys } : {}),
      };
      if (input.export && input.forClient) {
        // The role table's Export for client: the same rows the page edits (recruitingClientHandoff).
        const forRole = input.roleId ?? roleId;
        if (!forRole) throw new Error("A client hand-off needs the role (roleId).");
        const handoff = await recruitingClientHandoff(
          deps.prisma,
          trusted.actor,
          input.forClient === "counted"
            ? { roleId: forRole, counted: true }
            : { roleId: forRole, candidateKeys: input.forClient },
        );
        itemCount = handoff.items.length;
        succeeded = true;
        return {
          operation: input.operation,
          exported: handoff.items.length,
          missing: handoff.missing,
          fileName: "client-handoff.csv",
          csv: clientHandoffCsv(handoff.items),
        };
      }
      const preparing = {
        operation: input.operation,
        preparing: true,
        status: "The Contacts index is still building. The list and count are not available yet.",
      };
      if (input.export) {
        // The Contacts page's Export: every matching person, the page's columns (contactsCsv).
        const people = [];
        let cursor: string | undefined;
        do {
          const next = await listRecruitingAccountContacts(deps.prisma, trusted.actor, {
            filters,
            sort: "added",
            cursor,
            limit: 100,
          });
          if (next.preparing) {
            succeeded = true;
            return preparing;
          }
          people.push(...next.items);
          cursor = next.nextCursor ?? undefined;
        } while (cursor && people.length < CONTACTS_EXPORT_MAX);
        itemCount = people.length;
        succeeded = true;
        return {
          operation: input.operation,
          exported: people.length,
          truncated: Boolean(cursor),
          csv: contactsCsv(people, CONTACTS_CSV_HEADER),
        };
      }
      const page = await listRecruitingAccountContacts(deps.prisma, trusted.actor, {
        filters,
        sort: "added",
        cursor: input.cursor,
        limit: Math.min(input.limit ?? 25, 50),
      });
      succeeded = true;
      if (page.preparing) return preparing;
      itemCount = page.items.length;
      return {
        operation: input.operation,
        activitySource: "The email dates reflect recorded sends and stored correspondence only.",
        total: page.total,
        nextCursor: page.nextCursor,
        items: page.items.map((person) => ({
          personKey: person.personKey,
          name: person.name,
          title: person.title,
          company: person.company,
          email: person.email,
          roles: person.roles.map((role) => ({ roleId: role.id, title: role.title })),
          lastContactedAt: person.lastContactedAt,
          lastRepliedAt: person.lastRepliedAt,
          tags: person.tags,
        })),
      };
    }
    if (input.operation === "today") {
      if (roleId && input.roleId && input.roleId !== roleId) throw new IsolationError();
      const today = await readRecruitingToday(deps.prisma, trusted.actor, {
        roleId: roleId ?? input.roleId, replyCursor: input.replyCursor,
      });
      itemCount = today.now.length;
      succeeded = true;
      return today;
    }
    if (
      input.operation === "roles" ||
      input.operation === "interviews" ||
      input.operation === "shortlist" ||
      input.operation === "replies" ||
      input.operation === "sequences"
    ) {
      const views = {
        roles: "roles",
        interviews: "interview",
        shortlist: "shortlist",
        replies: "inbox",
        sequences: "sequence",
      } as const;
      const operation = input.operation as keyof typeof views;
      if (!deps.connector) throw new Error("Recruiting records require a connected tool host");
      // Kruit finds a role by its job link or title words, the way the search box does.
      const query =
        operation === "roles" && !roleId && "query" in input && !input.roleId
          ? input.query
          : undefined;
      const matched = query
        ? await findRecruitingRoleIds(deps.prisma, trusted.actor, query)
        : undefined;
      if (matched && !matched.length)
        return { roles: [], items: [], query, matchedRoles: 0, nextCursor: null };
      const result = await readRecruitingAccountView(
        {
          ...deps,
          connectors: deps.connector,
          signal: context.signal,
          stillAuthorized: async () => {
            await requireRecruitingRun(deps.prisma, trusted, context);
            return true;
          },
        },
        trusted.actor,
        {
          view: views[operation],
          roleId: ("roleId" in input ? input.roleId : undefined) ?? roleId ?? undefined,
          ...(matched ? { roleIds: matched } : {}),
          since: "since" in input ? input.since : undefined,
          cursor: matched ? undefined : input.cursor,
          itemCursor: input.itemCursor,
          campaignId: input.campaignId,
          campaignServerId: input.campaignServerId,
          campaignLeadCursor: input.campaignLeadCursor,
          // One call covers every role for an account-wide interview question.
          limit: Math.min(input.limit ?? (operation === "interviews" ? 50 : 20), 50),
        },
      );
      fitAccountPage(result);
      const unknownReplyDirections =
        operation === "replies"
          ? result.items.reduce(
              (total, item) =>
                total +
                (item.correspondence?.emails.filter(
                  (email) => (email.direction ?? email.crm?.direction) == null,
                ).length ?? 0),
              0,
            )
          : 0;
      if (operation === "replies") {
        for (const item of result.items) {
          if (item.correspondence)
            item.correspondence.emails = item.correspondence.emails.filter(
              (email) => (email.direction ?? email.crm?.direction) === "received",
            );
        }
      }
      itemCount = result.items.length;
      succeeded = true;
      // The page's own roles only: on a large account the full role list is hundreds of rows the
      // agent re-reads every turn; total and nextCursor still page through the rest.
      const listed = new Set(result.items.map((item) => item.roleId));
      const requestedRole = "roleId" in input ? input.roleId : undefined;
      const paged = {
        ...result,
        roles: result.roles.filter((role) => listed.has(role.id)),
        // A role conversation reads its own role by default; the result names that coverage.
        ...(!requestedRole && roleId
          ? { coverage: "This conversation's role only. Another role of the account is read by naming its roleId; the Kruit conversation reads every role." }
          : {}),
      };
      if (operation === "roles" && !result.roles.length && !input.cursor)
        return { ...paged, ...(await noOpenRoles(deps.prisma, trusted.actor)) };
      if (operation === "roles")
        return {
          ...paged,
          // Kruit answers "which criteria does each role use" from the roles' saved records.
          ...(roleId
            ? {}
            : {
                roles: await Promise.all(paged.roles.map(async (role) => ({
                  ...role,
                  roleCriteria: await readRecruitingRoleCriteria(deps.prisma, trusted.actor, role.id),
                }))),
              }),
          note: ROLE_STATUS_NOTE,
        };
      return operation === "replies"
        ? {
            ...paged,
            note: ONE_OFF_REPLIES_NOTE,
            counts: {
              messages: result.items.reduce(
                (total, item) => total + (item.correspondence?.emails.length ?? 0),
                0,
              ),
              people: new Set(
                result.items.flatMap(
                  (item) =>
                    item.correspondence?.emails.map((email) => email.sender).filter(Boolean) ?? [],
                ),
              ).size,
              complete:
                result.nextCursor === null &&
                unknownReplyDirections === 0 &&
                result.items.every(
                  (item) =>
                    (item.correspondence?.status === "ready" ||
                      item.correspondence?.status === "empty") &&
                    !item.correspondence.connectionChanged &&
                    item.correspondence.connections.every(
                      (connection) => connection.status === "configured" && !connection.checkIssue,
                    ) &&
                    !item.correspondence.partial &&
                    !item.correspondence.nextCursor,
                ),
            },
          }
        : paged;
    }
    if (input.operation === "subset") {
      if (roleId && roleId !== input.roleId) throw new IsolationError();
      const result = await readRecruitingCandidateSubset(deps.prisma, trusted.actor, input);
      itemCount = result.members.length;
      succeeded = true;
      return result;
    }
    if (input.operation === "list") {
      const {
        operation: _operation,
        roleId: namedRoleId,
        page,
        show: _show,
        brief,
        ...query
      } = input;
      const listRoleId = namedRoleId ?? roleId;
      if (brief) query.limit ??= 200;
      else query.limit = Math.min(query.limit ?? FULL_ROWS_PER_PAGE, FULL_ROWS_PER_PAGE);
      if (page !== undefined && query.cursor === undefined) {
        Object.assign(query, { offset: (page - 1) * query.limit });
      }
      if (!listRoleId) {
        succeeded = true;
        return noCurrentRole();
      }
      const result = await readRecruitingCandidatePage(
        deps.prisma,
        trusted.actor,
        { roleId: listRoleId, ...query },
        brief ? { contacts: "brief", people: true } : { people: true },
      );
      queryMs = Math.round(performance.now() - queryStarted);
      itemCount = result.items.length;
      // Big-ask plays 12-08: asked to open Results, the role said it had no way to and read the rows out instead.
      const roleViews = {
        ...(await resultsPageOf(deps, listRoleId)),
      };
      // A whole role in one read: 179 people at ten full rows a page took a helper 172 reads
      // and eight minutes before it could mark anyone (big-ask play, 11-25).
      if (brief) {
        const seen = await readRecruiterSeen(deps.prisma, trusted.actor, {
          roleId: listRoleId,
          candidateKeys: result.items.map((item) => item.candidateKey),
        });
        const complete = !query.cursor && (page ?? 1) === 1 && !result.nextCursor && result.items.length === result.total;
        const companyCounts = new Map<string | null, number>();
        if (complete) {
          for (const candidate of result.items) {
            const company = candidate.company?.trim() || null;
            companyCounts.set(company, (companyCounts.get(company) ?? 0) + 1);
          }
        }
        // Read from outside the role's conversation (Kruit), the list also carries the role's
        // saved requirements: ref-12 Kruit answered "which criteria did each role use" from its
        // own memory of an earlier hand-off and named a comparison the role had since replaced.
        const roleCriteria = namedRoleId && namedRoleId !== roleId
          ? await readRecruitingRoleCriteria(deps.prisma, trusted.actor, namedRoleId)
          : undefined;
        succeeded = true;
        return {
          ...roleViews,
          ...(roleCriteria ? { roleCriteria } : {}),
          ...(result.originalRoleReport ? { originalRoleReport: result.originalRoleReport } : {}),
          ...(result.reportReferences ? { reportReferences: result.reportReferences } : {}),
          roleId: result.roleId,
          roleRevisionId: result.roleRevisionId,
          total: result.total,
          ...(complete ? {
            matchingPopulation: {
              people: result.total,
              shortlisted: result.items.filter((item) => item.shortlisted).length,
              currentCompanies: Array.from(companyCounts, ([company, people]) => ({ company, people })),
            },
          } : {}),
          nextCursor: result.nextCursor,
          ...(result.counts ? { counts: result.counts } : {}),
          ...(result.people ? { people: result.people } : {}),
          items: result.items.map((item) => {
            const person = seen.people.get(item.candidateKey);
            return {
              candidateKey: item.candidateKey,
              name: item.name ?? null,
              currentCompany: item.company ?? null,
              shortlisted: item.shortlisted,
              grade: item.ranking?.source === "exa" ? item.ranking.grade : null,
              score: item.ranking?.source === "exa" ? item.ranking.score : null,
              gradeReason: item.ranking?.source === "exa" ? item.ranking.reason : null,
              gradeSourceEffectId: item.ranking?.providerEffectId ?? null,
              ...(item.qualification ? { qualification: item.qualification.state } : {}),
              ...(person?.round !== undefined ? { shownInRound: person.round, numberInRound: person.number } : {}),
              ...(person?.verdict ? { recruiterVerdict: person.verdict } : {}),
            };
          }),
        };
      }
      if (context.runId) {
        const contacts = result.items.flatMap((item) =>
          item.email && typeof item.contactLookup === "object" && item.contactLookup.address === item.email ? [{
            name: item.name ?? null,
            email: item.email,
            linkedinUrl: item.linkedinUrl ?? null,
            sources: ["saved_pool" as const],
            crmCandidateId: item.crmCandidateIds?.length === 1 ? item.crmCandidateIds[0]! : null,
            candidateKey: item.candidateKey,
            stage: null, outreachStatus: null,
          }] : [],
        );
        if (contacts.length) rememberResolvedContactEmails(context.runId, contacts);
      }
      succeeded = true;
      // The query only filters people; a role name passed as one matches no one. Gates eec6adf0,
      // 386f6a46, 808f4f31 (one-off-email): "nothing saved" read as a blocker, and a draft for a
      // named person turned into a request for a role title and profile link.
      if (!result.items.length && query.query?.trim())
        return {
          ...result,
          next: "No saved person matched this query.",
        };
      // Every list carries what the recruiter already saw of each person, from the one record.
      const seen = await readRecruiterSeen(deps.prisma, trusted.actor, {
        roleId: listRoleId,
        candidateKeys: result.items.map((item) => item.candidateKey),
      });
      const anySeen = [...seen.people.values()].some(
        (person) => person.round !== undefined || person.seenBeforeLatestRound || person.verdict,
      );
      const namedPerson = query.query?.trim() && result.total === 1 ? result.items[0] : undefined;
      const roleCandidateProfile = roleId && namedPerson
        ? await readRoleProfileResume(deps.prisma, trusted.actor, roleId, namedPerson)
        : undefined;
      const scope = result.items.some((item) => "resumeUrl" in item)
        ? { resumeUrlSource: "Saved candidate record. The role profile also displays candidate-submitted materials." }
        : {};
      if (!anySeen && !seen.latestRound && !roleCandidateProfile)
        return fitFullRows({ ...result, ...scope, ...roleViews });
      return fitFullRows({
        ...result,
        ...scope,
        ...roleViews,
        ...(seen.latestRound
          ? {
              latestRound: {
                round: seen.latestRound.round,
                recordedAt: seen.latestRound.recordedAt.toISOString(),
                people: seen.latestRound.people,
                accepted: seen.latestRound.accepted,
              },
            }
          : {}),
        items: result.items.map((item) => {
          const person = seen.people.get(item.candidateKey);
          return {
            ...item,
            ...(roleCandidateProfile ? { roleCandidateProfile } : {}),
            ...(person?.round !== undefined ? { shownInRound: person.round, numberInRound: person.number } : {}),
            // A later round may not show people a round showed. Said in words, so a person only
            // found (who a later round may show) is never called a repeat of a round.
            // Staging 11-15: "shown in round 2" on round 2's own people read as repeats.
            ...(person?.round !== undefined
              ? {
                  alreadySeen:
                    person.round > 1 && person.round === seen.latestRound?.round
                      ? `in round ${person.round}, the latest round, and in no earlier round: not a repeat`
                      : `shown in round ${person.round}`,
                }
              : person?.seenBeforeLatestRound
                ? {
                    alreadySeen: `found before round ${seen.latestRound?.round ?? 1} and never shown in a round: not a repeat of any round`,
                  }
                : {}),
            ...(person?.verdict ? { recruiterVerdict: person.verdict } : {}),
          };
        }),
      });
    }
    if (input.operation === "round") {
      if (!roleId && !input.roleId) {
        succeeded = true;
        return noCurrentRole();
      }
      const {
        roleId: roundRoleId,
        round,
        progress,
      } = await readRecruitingCalibrationRound(deps.prisma, trusted.actor, {
        threadId: trusted.threadId,
        roleId: input.roleId,
        ...(input.round ? { round: input.round } : {}),
      });
      itemCount = round?.candidates.length ?? 0;
      succeeded = true;
      // Staging 11-15: the role's chat showed the new ten 23 s before their record was written;
      // Kruit read the older round in between, reposted it and said the new one was not ready.
      const listedRoleId = roundRoleId ?? input.roleId;
      const listedNext = listedRoleId
        ? await roundListedNotRecorded(deps.prisma, {
            roleId: listedRoleId,
            after: round?.createdAt ?? new Date(0).toISOString(),
          }).catch(() => null)
        : null;
      const nextListed = listedNext
        ? {
            nextRoundBeingPosted: `Round ${(round?.round ?? 0) + 1} is being posted right now and is not the round below.`,
          }
        : {};
      if (!round) return { status: "no_round" as const, progress, ...nextListed };
      // Staging 11-15: asked about repeats and their feedback, global Kruit read round labels
      // wrong and could not find what the recruiter said in the role's chat.
      const feedback = await feedbackBeforeRound(deps.prisma, {
        spaceId: trusted.actor.spaceId,
        roleId: roundRoleId ?? input.roleId ?? "",
        round: round.round,
        createdAt: round.createdAt,
      }).catch(() => []);
      // Staging 11-15: Kruit listed saved people while the round was prepared, the round then
      // picked four of them, and Kruit called them repeats of round 1 and had them dropped.
      const listed = await listedBeforeRound(deps.prisma, {
        threadId: trusted.threadId,
        roleId: roundRoleId ?? input.roleId ?? "",
        round: round.round,
        createdAt: round.createdAt,
        candidates: round.candidates,
      }).catch(() => []);
      // fosp x5 11-20: asked to open Results and see the marks, Kruit had no link to give and
      // wrote an HTML file instead, then said it had attached a page.
      const roleViews = roundRoleId ? await resultsPageOf(deps, roundRoleId) : {};
      const marks = roundRoleId
        ? await readRecruitingResultsMarks(deps.prisma, trusted.actor, {
            roleId: roundRoleId,
          }).catch(() => null)
        : null;
      return {
        status: "found" as const,
        ...(marks
          ? {
              markedOnResults: marks.length
                ? marks.map(
                    (person) =>
                      `${person.name ?? person.candidateKey}${person.round ? ` (round ${person.round})` : ""}: ${person.mark}`,
                  )
                : "Results marks no one on this role yet.",
            }
          : {}),
        ...roleViews,
        round: {
          ...round,
          candidates: round.candidates.map((person) => {
            const shown = resultsMark(person);
            return shown ? { ...person, onResults: shown } : person;
          }),
          repeats: await roundRepeats(deps.prisma, {
            roleId: roundRoleId ?? input.roleId ?? "",
            round: round.round,
            candidates: round.candidates,
          }).catch(() => ROUND_REPEATS),
          ...nextListed,
          ...(feedback.length ? { feedbackBeforeThisRound: feedback } : {}),
          ...(listed.length
            ? {
                listedInThisChatBeforeTheRound: `${listed.join(", ")}: listed in this chat before round ${round.round} as saved, unreviewed results, never in an earlier round; they are not repeats of any round.`,
              }
            : {}),
        },
      };
    }
    const {
      operation: _operation,
      roleId: namedSourceRoleId,
      candidateKey: oneKey,
      candidateKeys: manyKeys,
      ...paging
    } = input;
    const sourceRoleId = namedSourceRoleId ?? roleId;
    if (!sourceRoleId) {
      succeeded = true;
      return noCurrentRole();
    }
    if (!deps.artifacts) throw new IsolationError();
    const artifacts = deps.artifacts;
    const keys = manyKeys ?? (oneKey ? [oneKey] : []);
    if (!keys.length) {
      succeeded = true;
      return { error: "No candidateKeys were given." };
    }
    const readReport = createRecruitingCandidateReportReader({ ...deps, artifacts }, trusted.actor);
    const readOne = async (candidateKey: string) => {
      const result = await listRecruitingCandidateSources(deps.prisma, trusted.actor, {
        roleId: sourceRoleId,
        candidateKey,
        ...paging,
      });
      queryMs = Math.round(performance.now() - queryStarted);
      const reportsStarted = performance.now();
      // Read distinct saved pages together; sources sharing a page stay sequential so the
      // reader's per-request cache verifies and decodes that page once.
      const byArtifact = new Map<string, number[]>();
      result.items.forEach((source, index) => {
        const key = source.artifactRef.artifactId;
        byArtifact.set(key, [...(byArtifact.get(key) ?? []), index]);
      });
      const reports: Awaited<ReturnType<typeof readReport>>["report"][] = [];
      await Promise.all(
        [...byArtifact.values()].map(async (indexes) => {
          for (const index of indexes)
            reports[index] = (await readReport(result.items[index]!)).report;
        }),
      );
      reportReadMs = Math.round(performance.now() - reportsStarted);
      return {
        ...result,
        items: result.items.map((source, index) => ({ ...source, report: reports[index] })),
      };
    };
    // Five people took a grader five reads of three seconds each; several keys are one read.
    const people = await Promise.all(
      keys.map((key) =>
        // One mistyped key never hides the other people of a batch.
        manyKeys
          ? readOne(key).catch((error) => {
              if (!(error instanceof IsolationError)) throw error;
              return { candidateKey: key, notSaved: true, items: [] };
            })
          : readOne(key),
      ),
    );
    itemCount = people.reduce((sum, person) => sum + person.items.length, 0);
    succeeded = true;
    return manyKeys ? { people } : people[0];
  } finally {
    getLogger().info("recruiting.candidates.read.timing", {
      operation: input.operation,
      limit: "limit" in input ? (input.limit ?? null) : null,
      hasCursor: "cursor" in input && input.cursor !== undefined,
      durationMs: Math.round(performance.now() - started),
      authorizeMs,
      queryMs,
      reportReadMs,
      itemCount,
      outcome: succeeded ? "succeeded" : "error",
    });
  }
}

/** The existing native reader supplies actual fetched content, never model-authored proof. */
export async function retainRecruitingWebMaterial(
  deps: { prisma: PrismaClient; artifacts: ArtifactStore },
  trusted: RecruitingRunContext,
  result: WebFetchResult,
  context: AdapterContext,
) {
  await requireRecruitingRun(deps.prisma, trusted, context);
  if (!result.text.trim()) return undefined;
  const material = {
    url: result.url,
    title: result.title,
    text: result.text,
    truncated: result.truncated,
  };
  const bytes = Buffer.from(stableJsonValue(material), "utf8");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const name = `recruiting-material-${hash}.json`;
  context.signal.throwIfAborted();
  const stored = await deps.artifacts.put({ name, mimeType: "application/json", bytes }, context);
  // ponytail: retain failed/repeated uploads; ArtifactStore.put may reuse a content-addressed blob.
  // Delete only through an exclusive-put or native garbage-collection contract.
  context.signal.throwIfAborted();
  const { actor, runId, threadId, botId } = trusted;
  const saved = await recordRecruitingWebMaterial(
    deps.prisma,
    actor,
    { runId, threadId, botId },
    {
      artifact: {
        name,
        mimeType: "application/json",
        size: bytes.byteLength,
        hash,
        storageKey: stored.id,
        clientNonce: `recruiting-material:${runId}:${hash}`,
      },
      reader: "web_fetch",
      url: result.url,
      readAt: new Date().toISOString(),
    },
  );
  const receipt = RecruitingMaterialReadPayloadSchema.parse(saved.event.payload);
  return { artifact: receipt.artifact, url: receipt.url, readAt: receipt.readAt };
}
