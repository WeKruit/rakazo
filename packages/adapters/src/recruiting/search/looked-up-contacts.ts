import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { compareFoundEmails, type FoundEmail, readContactLookups, type SavedContactLookups } from "@rakazo/domain/candidates";
import { linkedinPersonKey } from "../candidates/profiles.js";

// The account's saved contact addresses, read without the people-search module so the send
// paths' outreach checks can use them without an import cycle through research.ts.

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
