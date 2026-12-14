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
const MAX_PEOPLE = 60;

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
  return {
    key: person.candidateKey,
    name: person.name,
    title: person.title,
    company: person.company,
    location: person.location,
    // Without a saved full profile, the fields the search saved about the person, as the drawer shows them.
    profile: JSON.stringify(profile ?? person.sourceFields ?? null).slice(0, 8000),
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

/**
 * The PM's measures over one role's labelled people. `people` is the role's Results in its default
 * Best match order, each with firstDiscoveredAt; `labels` maps a person's key to the judge's label.
 * The feedback split is the recruiter's own first decision on a person (decisionAt), from the records.
 */
export function peopleQualityMetrics({ people, labels, target, requestedAt }) {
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
  // Best match order as the recruiter reads it: stopping after `target` people, who worth
  // contacting first is never seen (PM v2: 7 of 22 priority people below the cut).
  const cut = target ?? labelled.length;
  const belowCut = labelled
    .filter((person, index) => index >= cut && label(person).label === "contact_now")
    .map((person) => person.name ?? person.candidateKey);
  return {
    reviewed: labelled.length,
    counts: Object.fromEntries(PEOPLE_LABELS.map((name) => [name, labelled.filter((p) => label(p).label === name).length])),
    wouldContactRate: contactRate(labelled),
    obviousMismatchRate: rate(labelled.filter((p) => label(p).obviousMismatch).length, labelled.length),
    discoveryValue: rate(valuable.filter((p) => label(p).nonObvious).length, valuable.length),
    firstValuableSeconds: seconds(firstValuable),
    feedbackImprovement:
      before.length && after.length ? Math.round((contactRate(after) - contactRate(before)) * 100) / 100 : null,
    priorityBelowCut: belowCut,
  };
}

/**
 * Reads the role's Results in Best match order and has the judge label each person. `rpc` is the
 * play's signed-in client, `ask(system, prompt, validate)` the judge model.
 */
export async function peopleQuality({ rpc, ask, role, target, requestedAt }) {
  const people = [];
  let cursor;
  while (people.length < MAX_PEOPLE) {
    const page = await rpc("recruiting/listCandidates", {
      roleId: role.roleId,
      sort: "ranking",
      kind: "candidate",
      limit: Math.min(100, MAX_PEOPLE - people.length),
      ...(cursor ? { cursor } : {}),
    });
    people.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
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
    ...peopleQualityMetrics({ people, labels, target, requestedAt }),
    // Judged on name and title alone: their labels say little about the search.
    withoutProfileText: people.filter((person) => !person.savedProfile && !person.sourceFields).length,
    people: people.map((person) => ({
      name: person.name ?? person.candidateKey,
      ...labels.get(person.candidateKey),
    })),
  };
}
