import type { PrismaClient } from "@rakazo/db";
import { editDistance } from "../../../edit-distance.js";

// How a candidate key the model wrote names a saved person on a role: a profile link, a key cut
// short, spelled from the person's name or mistyped still names the one saved person.

/** The saved form of a LinkedIn candidate key ("linkedin:/in/<profile>") from a key or link. */
export function savedCandidateKeyForm(key: string): string {
  let text = key.trim();
  try {
    text = decodeURIComponent(text);
  } catch {}
  const profile = text
    .replace(/^linkedin:/i, "")
    .replace(/^https?:\/\/([a-z]+\.)?linkedin\.com/i, "")
    .replace(/^\/?in\//i, "")
    .replace(/[/?#].*$/, "")
    .toLowerCase();
  return profile ? `linkedin:/in/${profile}` : key;
}

/** A key's last segment when it carries a digit: profile ids end in one ("1a2b3c4d", "2042"). */
function candidateKeyTail(key: string): string | undefined {
  const tail = key.split(/[-/]/).pop() ?? "";
  return tail.length >= 4 && /\d/.test(tail) ? tail : undefined;
}

/**
 * A key cut short ("linkedin:/in/jane-d" for "linkedin:/in/jane-d-12ab" or "linkedin:/in/jane-doe")
 * or rewritten from the name ("jonathan-doe-1a2b3c4d" for "jon-doe-1a2b3c4d") names the one saved
 * key that continues it, preferring a continuation after "-", or else ends in the same profile id.
 * An ambiguous, unknown or very short key stays as given.
 */
function continuedCandidateKey(key: string, savedKeys: readonly string[]): string {
  const one = (matches: readonly string[]) => (matches.length === 1 ? matches[0] : undefined);
  const tail = candidateKeyTail(key);
  return (
    one(savedKeys.filter((saved) => saved.startsWith(`${key}-`))) ??
    (key.replace(/^linkedin:\/in\//, "").length >= 6
      ? one(savedKeys.filter((saved) => saved.startsWith(key)))
      : undefined) ??
    (tail ? one(savedKeys.filter((saved) => saved !== key && saved.endsWith(tail))) : undefined) ??
    key
  );
}

/**
 * The saved keys a model's candidate keys name on a role: a profile link, a key cut short or
 * spelled from the person's name still names the one saved person; anything else stays as given.
 */
export async function savedRoleCandidateKeys(
  prisma: PrismaClient,
  roleId: string,
  given: readonly unknown[],
): Promise<unknown[]> {
  const keys = given.map((key) => (typeof key === "string" ? savedCandidateKeyForm(key) : key));
  const saved = new Set(
    (
      await prisma.recruitingCandidate.findMany({
        where: {
          roleId: roleId,
          candidateKey: {
            in: [...given, ...keys].filter((key): key is string => typeof key === "string"),
          },
        },
        select: { candidateKey: true },
      })
    ).map((row) => row.candidateKey),
  );
  // A key cut short or rewritten names the one saved person on this role it points to.
  const cut = keys.filter(
    (key, index): key is string =>
      typeof key === "string" && !saved.has(key) && !saved.has(String(given[index])),
  );
  const continued = cut.length
    ? await prisma.recruitingCandidate.findMany({
        where: {
          roleId: roleId,
          OR: cut.flatMap((key) => {
            const tail = candidateKeyTail(key);
            return [
              { candidateKey: { startsWith: key } },
              ...(tail ? [{ candidateKey: { endsWith: tail } }] : []),
            ];
          }),
        },
        select: { candidateKey: true },
      })
    : [];
  const continuedKeys = continued.map((row) => row.candidateKey);
  const mapped = given.map((key, index) =>
    typeof key !== "string" || saved.has(key)
      ? key
      : saved.has(String(keys[index]))
        ? keys[index]
        : continuedCandidateKey(String(keys[index]), continuedKeys),
  );
  // A key spelled from the person's name ("zimu-gong" for "zim-gong") names the one
  // saved person on this role with that name.
  const unmatched = mapped.filter(
    (key): key is string =>
      typeof key === "string" && !saved.has(key) && !continuedKeys.includes(key),
  );
  const named = unmatched.length
    ? await prisma.recruitingCandidateOccurrence.findMany({
        where: { roleId: roleId, name: { not: null } },
        select: { name: true, candidateKey: true },
        distinct: ["candidateKey"],
      })
    : [];
  return mapped.map((key) => {
    if (typeof key !== "string" || !unmatched.includes(key)) return key;
    const byName = namedCandidateKey(key, named);
    return byName !== key ? byName : nearCandidateKey(key, named);
  });
}
/** A name as a profile slug: "Zimu Gong" → "zimu-gong". */
function nameSlug(name: string) {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
}

/**
 * A key the model spelled from the person's name ("linkedin:/in/zimu-gong-2042") names the one
 * saved person on the role whose name gives that slug; an ambiguous or unknown key stays as given.
 */
function namedCandidateKey(
  key: string,
  rows: readonly { name: string | null; candidateKey: string }[],
): string {
  // A plain name ("Jane Doe") reads as its slug too.
  const slug = nameSlug((key.split("/").pop() ?? "").replace(/-[^-]*\d[^-]*$/, ""));
  if (!slug.includes("-")) return key;
  const named = (exact: boolean) =>
    new Set(
      rows
        .filter((row) => {
          const name = row.name ? nameSlug(row.name) : "";
          // A made-up suffix after the full name ("kevin-williams-placeholder") still names them.
          return name.includes("-") && (exact ? slug === name : slug.startsWith(`${name}-`));
        })
        .map((row) => row.candidateKey),
    );
  const matches = named(true).size ? named(true) : named(false);
  return matches.size === 1 ? ([...matches][0] as string) : key;
}

/** A key or name with only its letters and digits: "ang el o-Jones" reads as "angelojones". */
function compactName(text: string): string {
  return text
    .replace(/^linkedin:\/in\//i, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * A key mistyped with stray spaces, case or hyphens, or a letter or two off ("ang el o-jones",
 * "andrew-gastaldi" for Andrea J Gastaldi), names the one saved person whose key or name it
 * matches; when it could be more than one person, it stays as given and is refused.
 */
function nearCandidateKey(
  key: string,
  rows: readonly { name: string | null; candidateKey: string }[],
): string {
  const slug = key.replace(/^linkedin:\/in\//i, "");
  const given = new Set(
    [slug, slug.replace(/-[^-]*\d[^-]*$/, "")].map(compactName).filter((form) => form.length >= 6),
  );
  if (!given.size) return key;
  const forms = (row: { name: string | null; candidateKey: string }) => {
    const saved = row.candidateKey.replace(/^linkedin:\/in\//, "");
    return [saved, saved.replace(/-[^-]*\d[^-]*$/, ""), row.name ?? ""]
      .map(compactName)
      .filter(Boolean);
  };
  const within = (distance: number) =>
    new Set(
      rows
        .filter((row) =>
          forms(row).some((form) =>
            [...given].some((typed) =>
              distance
                ? typed.length >= 8 && editDistance(typed, form) <= distance
                : typed === form,
            ),
          ),
        )
        .map((row) => row.candidateKey),
    );
  const exact = within(0);
  const matches = exact.size ? exact : within(2);
  return matches.size === 1 ? ([...matches][0] as string) : key;
}
