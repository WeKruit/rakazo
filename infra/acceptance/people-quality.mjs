// How good the people a find-N play brought back are, judged the way a headhunter would (PM review
// v2, 12-14, maintainer 17:33 「这开始吧」): would I contact this person, is anyone plainly wrong,
// did the search find people a keyword search would miss, does the next batch get better after
// feedback, and how soon does the first person worth contacting arrive. Reasonable inference and
// unknowns are allowed; a person is not marked down only because the profile is silent on a point.
// The labels are an LLM judge's, so the numbers are reported beside the verdict, not gated, until
// real recruiter labels calibrate them (the PM: "具体及格线还需要真实顾问样本来确定").

export const PEOPLE_LABELS = ["contact_now", "explore", "verify_first", "do_not_contact"];
const VALUABLE = new Set(["contact_now", "explore"]);
const PER_CALL = 15;
const PROFILE_CHARS = 8000;
/** How many people a recruiter reads in their ten minutes: the PM's fixed read (fieldbook 12-14 §03),
 * kept apart from the search target. 10 and 20 are reported beside it. */
export const READ_K = 12;

export const peopleQualityRules = `You are a senior agency headhunter reviewing the people an AI sourcer found for a client role. For each person decide whether you would reach out, reading their saved profile the way an experienced recruiter would:
- Judge real work: projects, responsibilities, systems built, results, seniority. Infer reasonably from adjacent experience (a vLLM core contributor fits an inference-optimization role even without the word "latency"; an engineer who led Mandarin-speaking enterprise deals likely works in Mandarin). Unknowns are allowed: a strong profile silent on one requirement is still worth a conversation.
- Never infer language, nationality or ethnicity from a person's name; use only work-related signals and the person's own statements.
- Keyword overlap without depth is not a fit.
Labels: contact_now (I would message them first), explore (promising, worth one conversation), verify_first (could fit, but a key fact must be checked before reaching out), do_not_contact (not a fit for this role).
obviousMismatch: true only when the person plainly should not have been shown for this role at all (wrong field, wrong seniority by far, excluded by the client), never just because a fact is unknown.
nonObvious: true when the person is worth contacting but a keyword search on the role's literal wording would likely have missed them (an adjacent title, field or stack that still fits).
Return JSON only: {"people":[{"key":"<the person's key>","label":"contact_now|explore|verify_first|do_not_contact","obviousMismatch":false,"nonObvious":false,"why":"one short sentence"}]} with one entry per person given, in any order.`;

/** One person as the judge reads them: the saved profile's own text (what a recruiter opening the
 * profile reads), never the search's own verdict. Logos, links and ids are left out so the text
 * fits; a long profile is cut at the end. */
export function personForReview(person) {
  const saved = person.savedProfile;
  const profile = saved && {
    headline: saved.headline,
    summary: saved.summary,
    skills: saved.skills,
    experience: saved.experience?.map(({ title, company_name, location, start_date, end_date, description }) =>
      ({ title, company_name, location, start_date, end_date, description })),
    education: saved.education?.map(({ school_name, degree, field_of_study, end_date }) => ({ school_name, degree, field_of_study, end_date })),
    stated: saved.profileEvidence?.map(({ section, value }) => ({ section, value })),
  };
  // Without a saved full profile, the fields the search saved about the person, as the drawer shows them.
  const text = JSON.stringify(profile ?? person.sourceFields ?? null);
  return {
    key: person.candidateKey,
    name: person.name,
    title: person.title,
    company: person.company,
    location: person.location,
    profile: text.slice(0, PROFILE_CHARS),
    // A cut profile is the eval's blind spot, not the product's: reported so it is never read as a miss.
    truncated: text.length > PROFILE_CHARS,
  };
}

export function peopleQualityPrompt(role, people) {
  return `The role and the client's requirements:\n${JSON.stringify(role)}\n\nPeople to review:\n${JSON.stringify(people.map(personForReview))}`;
}

export function validLabels(keys) {
  return (answer) => {
    const people = answer?.people;
    if (!Array.isArray(people)) return "people must be an array";
    const seen = new Set(people.map((p) => p?.key));
    const missing = keys.filter((key) => !seen.has(key));
    if (missing.length) return `missing people: ${missing.join(", ")}`;
    const bad = people.find((p) => !PEOPLE_LABELS.includes(p?.label));
    return bad ? `unknown label for ${bad.key}` : null;
  };
}

const rate = (part, whole) => (whole ? Math.round((part / whole) * 100) / 100 : null);
const labelOf = (labels, key) => {
  const entry = labels.get(key);
  return typeof entry === "string" ? entry : entry?.label;
};

/**
 * What a recruiter reading the first `k` people in this order sees. `order` is every saved person's
 * key in Best match order, judged or not: a person without a label still takes a reading place.
 * `labels` maps a key to a label (or a judge entry with one). The ceiling is how many people worth
 * contacting first could fit in k places at all, so a short read is not scored against a long list.
 */
export function readingCoverage(order, labels, k) {
  const read = order.slice(0, k);
  const contactNow = (key) => labelOf(labels, key) === "contact_now";
  const contactNowTotal = order.filter(contactNow).length;
  const contactNowSeen = read.filter(contactNow).length;
  return {
    k,
    read: read.length,
    judged: read.filter((key) => labels.has(key)).length,
    contactNowSeen,
    contactNowTotal,
    ceiling: Math.min(k, contactNowTotal),
    valuableSeen: read.filter((key) => VALUABLE.has(labelOf(labels, key))).length,
    density: rate(contactNowSeen, read.length),
  };
}

/**
 * The PM's measures over one role's labelled people. `people` is the role's whole Results list in its
 * default Best match order, each with firstDiscoveredAt; `labels` maps a person's key to the judge's
 * label. `target` is the search target and `readK` the recruiter's fixed read; they are kept apart
 * (fieldbook 12-14 §03: the target as the read cut made every miss vanish once it reached 60).
 * The feedback split is the recruiter's own first decision on a person (decisionAt), from the records.
 */
export function peopleQualityMetrics({ people, labels, target, readK = READ_K, requestedAt }) {
  const labelled = people.filter((person) => labels.has(person.candidateKey));
  const label = (person) => labels.get(person.candidateKey);
  const valuable = labelled.filter((person) => VALUABLE.has(label(person).label));
  const seconds = (at) => (at && requestedAt ? Math.round((Date.parse(at) - Date.parse(requestedAt)) / 1000) : null);
  const firstValuable = valuable
    .map((person) => person.firstDiscoveredAt)
    .filter(Boolean)
    .sort()[0];
  const feedbackAt = people
    .map((person) => person.decisionAt)
    .filter(Boolean)
    .sort()[0];
  const contactRate = (group) =>
    rate(group.filter((person) => VALUABLE.has(label(person).label)).length, group.length);
  const before = feedbackAt ? labelled.filter((p) => p.firstDiscoveredAt && p.firstDiscoveredAt <= feedbackAt) : [];
  const after = feedbackAt ? labelled.filter((p) => p.firstDiscoveredAt && p.firstDiscoveredAt > feedbackAt) : [];
  const order = people.map((person) => person.candidateKey);
  const unreviewed = people.length - labelled.length;
  // Who worth contacting first sits below the recruiter's read, by place in the whole list. With an
  // unjudged tail this is a lower bound and belowCutComplete says so.
  const belowCut = people
    .filter((person, index) => index >= readK && label(person)?.label === "contact_now")
    .map((person) => person.name ?? person.candidateKey);
  return {
    searchTarget: target ?? null,
    readK,
    totalSaved: people.length,
    reviewed: labelled.length,
    unreviewed,
    counts: Object.fromEntries(PEOPLE_LABELS.map((name) => [name, labelled.filter((p) => label(p).label === name).length])),
    wouldContactRate: contactRate(labelled),
    obviousMismatchRate: rate(labelled.filter((p) => label(p).obviousMismatch).length, labelled.length),
    discoveryValue: rate(valuable.filter((p) => label(p).nonObvious).length, valuable.length),
    firstValuableSeconds: seconds(firstValuable),
    feedbackImprovement:
      before.length && after.length ? Math.round((contactRate(after) - contactRate(before)) * 100) / 100 : null,
    reading: Object.fromEntries([10, readK, 20].map((k) => [`k${k}`, readingCoverage(order, labels, k)])),
    priorityBelowCut: belowCut,
    belowCutComplete: unreviewed === 0,
  };
}

/**
 * Reads the role's Results in Best match order and has the judge label each person. `rpc` is the
 * play's signed-in client, `ask(system, prompt, validate)` the judge model.
 */
export async function peopleQuality({ rpc, ask, role, target, readK, requestedAt }) {
  // The whole list, not the first 60 (fieldbook 12-14 §03): a target of 200 read only to 60 reported
  // no one missed. A key seen twice means the order moved while paging; that is reported, never merged.
  const people = [];
  const seen = new Set();
  const repeatedKeys = [];
  let cursor;
  do {
    const page = await rpc("recruiting/listCandidates", {
      roleId: role.roleId,
      sort: "ranking",
      kind: "candidate",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const item of page.items) {
      if (seen.has(item.candidateKey)) repeatedKeys.push(item.candidateKey);
      else {
        seen.add(item.candidateKey);
        people.push(item);
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  if (!people.length) return null;
  for (const person of people) {
    if (person.savedProfile) continue;
    const sources = await rpc("recruiting/listCandidateSources", {
      roleId: role.roleId, candidateKey: person.candidateKey, limit: 5,
    }).catch(() => null);
    const fields = sources?.items.find((item) => item.report?.fields?.length)?.report.fields;
    if (fields) person.sourceFields = fields.map(({ label, value }) => ({ label, value }));
  }
  const labels = new Map();
  const brief = { name: role.name, requirements: role.requirements, preferences: role.preferences, brief: role.brief };
  for (let start = 0; start < people.length; start += PER_CALL) {
    const batch = people.slice(start, start + PER_CALL);
    const keys = batch.map((person) => person.candidateKey);
    const answer = await ask(peopleQualityRules, peopleQualityPrompt(brief, batch), validLabels(keys));
    for (const entry of answer.people) if (keys.includes(entry.key)) labels.set(entry.key, entry);
  }
  return {
    role: role.name,
    ...peopleQualityMetrics({ people, labels, target, readK, requestedAt }),
    snapshot: { stable: repeatedKeys.length === 0, repeatedKeys },
    // The recruiter's own decisions as labels, beside the judge's (P2-2).
    recruiterFeedback: (({ people: own, disagreements }) => ({
      labelled: own.length,
      highGradeDeclined: disagreements.highGradeDeclined.length,
      lowGradeApproved: disagreements.lowGradeApproved.length,
    }))(feedbackSet({ role: role.name, readK, people })),
    // Judged on name and title alone: their labels say little about the search.
    withoutProfileText: people.filter((person) => !person.savedProfile && !person.sourceFields).length,
    truncatedProfiles: people.filter((person) => personForReview(person).truncated).length,
    people: people.map((person) => ({
      name: person.name ?? person.candidateKey,
      ...labels.get(person.candidateKey),
    })),
  };
}

/**
 * Two orders of the same people under the same labels and read K (an experiment against its
 * baseline, fieldbook 12-14 §08.1): who entered the read, who was pushed out, and the net change in
 * people worth contacting first. Reasons travel with each person when the variant gives one.
 */
export function compareOrders({ baseline, variant, labels, k, reasons = new Map() }) {
  const before = new Set(baseline.slice(0, k));
  const after = new Set(variant.slice(0, k));
  const describe = (key) => ({ key, label: labelOf(labels, key) ?? null, ...(reasons.has(key) ? { why: reasons.get(key) } : {}) });
  const base = readingCoverage(baseline, labels, k);
  const next = readingCoverage(variant, labels, k);
  return {
    k,
    entered: variant.slice(0, k).filter((key) => !before.has(key)).map(describe),
    pushedOut: baseline.slice(0, k).filter((key) => !after.has(key)).map(describe),
    contactNowSeen: { baseline: base.contactNowSeen, variant: next.contactNowSeen, ceiling: next.ceiling },
    netContactNow: next.contactNowSeen - base.contactNowSeen,
  };
}

/**
 * A frozen set replayed without any model or search call: each role's (or snapshot's) order read at
 * its K against the frozen labels. Same input, same numbers, every time.
 */
export function replayFrozen(set) {
  const labels = new Map((set.people ?? set.roles.flatMap((role) => role.people)).map((p) => [p.key, p.label]));
  const lists = set.roles ?? set.snapshots ?? [set];
  return lists.map((list) => ({
    role: list.role,
    ...(list.snapshot ? { snapshot: list.snapshot } : {}),
    total: list.order.length,
    ...readingCoverage(list.order, labels, list.readK),
    // The whole list in blocks of the read, so a long tail's quality is visible, not just the head.
    blocks: list.order.length > list.readK * 3
      ? [[0, 12], [12, 24], [24, 36], [36, 60], [60, 100], [100, list.order.length]]
          .filter(([from]) => from < list.order.length)
          .map(([from, to]) => {
            const slice = list.order.slice(from, to);
            return { places: `${from + 1}-${from + slice.length}`, contactNow: slice.filter((key) => labels.get(key) === "contact_now").length, of: slice.length };
          })
      : undefined,
  }));
}

/**
 * The recruiter's own decision on a person as an eval label (maintainer 12-14, P2-2). Good fit and a
 * shortlist are positives, not a fit and pass are negatives with their reason. A hold, no decision,
 * an unopened profile or an unanswered email say nothing about fit and give no label.
 */
export function recruiterLabel(person) {
  if (person.recruiterVerdict === "not_fit")
    return { label: "do_not_contact", signal: "not_fit", ...(person.decisionReason ? { reason: person.decisionReason } : {}) };
  if (person.decision === "pass")
    return { label: "do_not_contact", signal: "pass", ...(person.decisionReason ? { reason: person.decisionReason } : {}) };
  if (person.recruiterVerdict === "good_example") return { label: "contact_now", signal: "good_fit" };
  if (person.shortlisted) return { label: "contact_now", signal: "shortlist" };
  return null;
}

const HIGH_TIERS = new Set(["Strong", "Promising"]);

/**
 * A role's Results with the recruiter's decisions, in the frozen-set format replayFrozen reads, plus
 * the two error classes the weekly review studies: graded high but declined, graded low but approved.
 */
export function feedbackSet({ role, readK = READ_K, people }) {
  const labelled = people.flatMap((person) => {
    const own = recruiterLabel(person);
    return own ? [{ key: person.candidateKey, ...own, tier: person.match?.tier ?? null, score: person.match?.score ?? null }] : [];
  });
  return {
    role,
    readK,
    order: people.map((person) => person.candidateKey),
    people: labelled,
    disagreements: {
      highGradeDeclined: labelled.filter((p) => p.label === "do_not_contact" && HIGH_TIERS.has(p.tier)),
      lowGradeApproved: labelled.filter((p) => p.label === "contact_now" && !HIGH_TIERS.has(p.tier)),
    },
  };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href && process.argv[2] === "--replay") {
  const { readFile } = await import("node:fs/promises");
  for (const file of process.argv.slice(3)) console.log(JSON.stringify(replayFrozen(JSON.parse(await readFile(file, "utf8"))), null, 1));
}
