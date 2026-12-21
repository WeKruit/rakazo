import type { Actor, CandidateEmailLookupOutput, RecruitingCandidate } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import type { SavedContactLookups } from "@rakazo/domain/candidates";
import { readSnapshot } from "@rakazo/db"
import { countRolePeople, listRecruitingCandidates, readRolePeople, selectRolePeople } from "@rakazo/domain/roles"
import { readRoleCrmDecisionPeople, savedEmailJudgement } from "@rakazo/domain/candidates"
import { countBySearch, roleRequestState } from "@rakazo/domain/search";
import { bestLookedUpEmail, lookedUpContacts } from "../search/research.js";
import { linkedinPersonKey } from "./profiles.js";

/** Use the authorized CRM observation when present. Retain a different observed role address. */
export function primaryCandidateEmail(
  candidate: Pick<RecruitingCandidate, "email" | "emailSource" | "observedEmail">,
  learned?: string | null,
  crm?: { address: string | null; source: "saved_crm" | "live_crm" },
): Pick<RecruitingCandidate, "email" | "emailSource" | "observedEmail"> {
  const observed =
    candidate.observedEmail ??
    (candidate.emailSource && candidate.emailSource !== "candidate_record"
      ? null
      : candidate.email);
  if (crm?.address)
    return {
      email: crm.address,
      emailSource: crm.source,
      ...(observed && observed !== crm.address ? { observedEmail: observed } : {}),
    };
  if (candidate.email)
    return {
      email: candidate.email,
      emailSource: candidate.emailSource ?? "candidate_record",
      ...(candidate.observedEmail ? { observedEmail: candidate.observedEmail } : {}),
    };
  if (learned) return { email: learned, emailSource: "contact_lookup" };
  return {};
}

/** Reuse the authorized page observation without inventing a type or delivery check. */
export function savedCandidateEmails(
  row: RecruitingCandidate,
): CandidateEmailLookupOutput["people"][number]["emails"] {
  const contact = row.contactLookup;
  if (!row.email) return [];
  if (contact && typeof contact === "object" && contact.address === row.email)
    return [{
      address: contact.address,
      type: contact.type === "personal" || contact.type === "work" ? contact.type : null,
      status: contact.status,
      ...(contact.origin ? { origin: contact.origin } : {}),
    }];
  return [{ address: row.email, type: null, status: null, origin: "saved" }];
}

export type RecruitingCandidatePageOptions = {
  exactKeys?: readonly string[];
  /** Directory reads join their own live CRM page; brief reads return no email fields. */
  contacts?: "brief" | "directory";
  lookups?: () => Promise<SavedContactLookups>;
  /** Return the role-wide people counts (the Results page and the agents' people reads). */
  people?: boolean;
};

export async function readRecruitingCandidatePage(
  prisma: PrismaClient,
  actor: Actor,
  input: Parameters<typeof listRecruitingCandidates>[2],
  options: RecruitingCandidatePageOptions = {},
) {
  // Every saved person's one state: the filters narrow by it and every read carries its counts
  // over the whole role, so no reader counts names itself (plan 2026-12-10-one-people-query).
  const list = (keys: readonly string[] | undefined) =>
    options.contacts === "brief"
      ? listRecruitingCandidates(prisma, actor, input, keys, true)
      : keys
        ? listRecruitingCandidates(prisma, actor, input, keys)
        : listRecruitingCandidates(prisma, actor, input);
  const filters = selectRolePeople(new Map(), input) !== null;
  // Without a filter the page does not wait for the people state: both reads run at once. Account
  // views that page through roles (interviews, inbox, directory) read no counts (stage 12-10: a
  // people read per role per page made the interviews first view 9 s).
  const [rolePeople, unfiltered] = await Promise.all([
    filters || options.people ? readRolePeople(prisma, actor, input.roleId) : undefined,
    filters ? undefined : list(options.exactKeys),
  ]);
  const filtered = rolePeople ? selectRolePeople(rolePeople, input) : null;
  const listed = unfiltered ?? await list(
    filtered && options.exactKeys ? filtered.filter((key) => options.exactKeys!.includes(key)) : filtered ?? options.exactKeys,
  );
  const page = rolePeople ? { ...listed, people: countRolePeople(rolePeople) } : listed;
  if (page.searches) {
    // Each search tab carries how many of its people the request counts, from the same people
    // state as the header, so the tabs add up to it.
    const people = rolePeople ?? (await readRolePeople(prisma, actor, input.roleId));
    const counted = [...people].flatMap(([key, person]) => (person.counted ? [key] : []));
    const bySearch = await countBySearch(prisma, input.roleId, page.searches, counted);
    page.searches = page.searches.map((search) => ({
      ...search,
      counted: bySearch.get(search.id) ?? 0,
    }));
  }
  const storedTarget = options.contacts === undefined ? page.crmTarget?.target : undefined;
  const keys = page.items.map((person) => person.candidateKey);
  const crmKeys = storedTarget ? keys : keys.filter((key) => key.startsWith("crm-contact:"));
  const people = crmKeys.length
    ? await prisma.$transaction((tx) =>
        readRoleCrmDecisionPeople(tx, actor, input.roleId, crmKeys, storedTarget),
      )
    : [];
  const byKey = new Map(people.map((person) => [person.requestedKey, person]));
  page.items = page.items.filter(
    (person) => !person.candidateKey.startsWith("crm-contact:") || byKey.has(person.candidateKey),
  );
  if (!page.items.length) return page;
  // Only this page's people: their LinkedIn keys and saved keys, as bestLookedUpEmail reads them.
  const pageKeys = page.items.flatMap((candidate) => {
    const crm = byKey.get(candidate.candidateKey);
    const linkedinUrl = crm && candidate.candidateKey.startsWith("crm-contact:") ? crm.linkedinUrl : candidate.linkedinUrl;
    const linkedin = linkedinPersonKey(linkedinUrl);
    return linkedin ? [linkedin, candidate.candidateKey] : [candidate.candidateKey];
  });
  const lookups =
    options.contacts === "brief"
      ? null
      : await (options.lookups?.() ?? lookedUpContacts(prisma, actor, pageKeys));
  for (const candidate of page.items) {
    const crm = byKey.get(candidate.candidateKey);
    if (crm && candidate.candidateKey.startsWith("crm-contact:")) {
      candidate.name = crm.displayName;
      candidate.linkedinUrl = crm.linkedinUrl;
      candidate.crmCandidateIds = [crm.crmCandidateId];
    }
    if (!lookups) continue;
    const found = bestLookedUpEmail(lookups.emails, candidate.linkedinUrl, candidate.candidateKey);
    Object.assign(
      candidate,
      primaryCandidateEmail(
        candidate,
        found?.address,
        crm ? { address: crm.email, source: "saved_crm" } : undefined,
      ),
    );
    if (found) {
      candidate.contactLookup = {
        address: found.address,
        type: found.type,
        status: found.status,
        ...(found.origin === "profile" ? { origin: found.origin } : {}),
        ...savedEmailJudgement(found),
      };
    } else {
      const keys = [linkedinPersonKey(candidate.linkedinUrl), candidate.candidateKey];
      candidate.contactLookup = keys.some((key) => key && lookups.jobs.has(key))
        ? "still_looking"
        : keys.some((key) => key && lookups.searched.has(key))
          ? "none_found"
          : "not_looked_up";
    }
  }
  return page;
}

/**
 * The role's request state with its people counts: what request_state returns and what a notice
 * run starts with (user decision 12-10), read from the request facts and the one people query.
 */
export async function readRoleState(
  db: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  roleId: string,
  detail: "concise" | "detailed" = "concise",
) {
  // One snapshot for both reads, so the people counts and the request state agree.
  return readSnapshot(db, (tx) => roleStateIn(tx as PrismaClient, actor, roleId, detail));
}

async function roleStateIn(
  db: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  roleId: string,
  detail: "concise" | "detailed",
) {
  const state = await roleRequestState(db, actor, roleId, detail);
  const people = await readRolePeople(db, actor, roleId);
  if (!state) return null;
  // Pending is role-wide, as Results and the people facet count it: the request's own pending list
  // left out people saved by earlier requests (round AS backend: 4 named, Results held 7).
  const pendingKeys = [...people].flatMap(([key, p]) => (p.kind === "candidate" && p.state === "pending" ? [key] : []));
  const base = { ...state, people: countRolePeople(people), notCounting: pendingKeys.length };
  if (detail !== "detailed" || !state.notCountingPeople) return base;
  const known = new Map(state.notCountingPeople.map((entry) => [entry.candidateKey, entry]));
  const ineligibleKeys = [...people].flatMap(([key, p]) => (p.kind === "candidate" && p.state === "ineligible" ? [key] : []));
  const missing = [...pendingKeys.filter((key) => !known.has(key)), ...ineligibleKeys];
  const names = missing.length
    ? new Map(
        (
          await db.recruitingCandidateOccurrence.findMany({
            where: { roleId, candidateKey: { in: missing }, name: { not: null } },
            distinct: ["candidateKey"],
            select: { candidateKey: true, name: true },
          })
        ).map((row) => [row.candidateKey, row.name]),
      )
    : new Map<string, string | null>();
  const pending = pendingKeys.map((key) => {
    const p = people.get(key)!;
    return known.get(key) ?? {
      name: names.get(key) ?? null,
      candidateKey: key,
      grade: p.grade,
      shownInList: p.shownInList,
      unconfirmed: [...p.unconfirmed],
    };
  });
  const ineligible = ineligibleKeys.map((key) => ({
    name: names.get(key) ?? null,
    candidateKey: key,
    grade: people.get(key)!.grade,
    because: people.get(key)!.ineligibleBecause ?? null,
  }));
  return { ...base, notCountingPeople: pending, ...(ineligible.length ? { ineligible } : {}) };
}
