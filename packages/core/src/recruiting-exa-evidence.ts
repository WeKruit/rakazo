import type { ExaAssessmentEvidence, ExaRunBinding } from "@rakazo/contracts";
import {
  ExaCompletedPeopleRun,
  ExaGroundedPerson,
  ExaGrounding,
  ExaRequirementFinding,
} from "@rakazo/contracts";
import { recruitingLinkedinPersonKey } from "./recruiting-playbook.js";

export function publicCitation(value: string) {
  const url = URL.parse(value);
  return url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
    ? url.href
    : undefined;
}

/** Preserve the scope Exa attached to the link. A person's identity field or another
 * requirement's individual citation cannot supply the missing link for this requirement. */
function findingSources(
  fields: Map<string, Set<string>>,
  personPath: string,
  findingPath: string,
  candidateKey: string,
  attributed?: string[],
): { url: string; scope: "finding" | "person" }[] {
  const forPerson = (url: string) => {
    const profile = recruitingLinkedinPersonKey(url);
    return !profile || profile === candidateKey;
  };
  const direct = new Set(
    [
      ...(fields.get(findingPath) ?? []),
      ...(fields.get(`${findingPath}.evidence`) ?? []),
      ...(fields.get(`${findingPath}.status`) ?? []),
    ].filter(forPerson),
  );
  const row = new Set([...(fields.get(personPath) ?? [])].filter(forPerson));
  if (!attributed?.length) {
    return direct.size
      ? [...direct].map((url) => ({ url, scope: "finding" }))
      : [...row].map((url) => ({ url, scope: "person" }));
  }
  // Exa may cite the whole criteria array. The specific finding must name the same
  // URL before that collection-level citation can support it.
  const criteriaSources = fields.get(`${personPath}.hard_criteria`);
  const sources = new Map<string, "finding" | "person">();
  for (const [i, value] of attributed.entries()) {
    const url = publicCitation(value);
    if (!url || !forPerson(url)) return [];
    if (
      direct.has(url) ||
      fields.get(`${findingPath}.source_urls`)?.has(url) ||
      fields.get(`${findingPath}.source_urls[${i}]`)?.has(url)
    )
      sources.set(url, "finding");
    else if (
      row.has(url) ||
      criteriaSources?.has(url) ||
      // A list citation can support only the named finding on its own exact profile.
      (fields.get("structured.people")?.has(url) && recruitingLinkedinPersonKey(url) === candidateKey)
    )
      sources.set(url, "person");
    else return [];
  }
  return [...sources].map(([url, scope]) => ({ url, scope }));
}

/** Read each original judgment, its explanation and the native grounding on the bound run. */
export function exaAssessments(raw: unknown, binding: ExaRunBinding, sourceEffectId: string) {
  const assessments = new Map<string, ExaAssessmentEvidence>();
  const body = ExaCompletedPeopleRun.safeParse(raw);
  if (!body.success || body.data.id !== binding.runId) return assessments;
  const fields = new Map<string, Set<string>>();
  for (const item of body.data.output.grounding ?? []) {
    const parsed = ExaGrounding.safeParse(item);
    if (!parsed.success) continue;
    const urls = fields.get(parsed.data.field) ?? new Set<string>();
    for (const citation of parsed.data.citations) {
      const url = publicCitation(citation.url);
      if (url) urls.add(url);
    }
    fields.set(parsed.data.field, urls);
  }
  const seen = new Set<string>();
  body.data.output.structured.people.forEach((item, index) => {
    const person = ExaGroundedPerson.safeParse(item);
    if (!person.success) return;
    const key = recruitingLinkedinPersonKey(person.data.linkedin_url);
    if (!key || (binding.candidateKeys.length && !binding.candidateKeys.includes(key))) return;
    if (seen.has(key)) {
      assessments.delete(key);
      return;
    }
    seen.add(key);
    if (!Array.isArray(person.data.hard_criteria)) return;
    const checks = person.data.hard_criteria.map((raw, i) => ({ raw, i }));
    const expectedIds = new Set(binding.hardCriteria.map((c) => c.id));
    const unexpected = checks.some(({ raw }) => !expectedIds.has(raw?.id));
    const prefix = `structured.people[${index}]`;
    const sourceUrls = new Set<string>(
      [
        ...(fields.get(prefix) ?? []),
        ...(fields.get(`${prefix}.name`) ?? []),
        ...(fields.get(`${prefix}.linkedin_url`) ?? []),
        ...(fields.get(`${prefix}.evidence`) ?? []),
      ].filter(
        (url) => !recruitingLinkedinPersonKey(url) || recruitingLinkedinPersonKey(url) === key,
      ),
    );
    const hardCriteria = binding.hardCriteria.map(({ id, statement, verificationMethod }) => {
      const matching = checks.filter(({ raw }) => raw?.id === id);
      const entry = matching.length === 1 ? matching[0] : undefined;
      const parsed = ExaRequirementFinding.safeParse(entry?.raw);
      const path = `${prefix}.hard_criteria[${entry?.i}]`;
      const sources = parsed.success
        ? findingSources(fields, prefix, path, key, parsed.data.source_urls)
        : [];
      const citations = sources.map((source) => source.url);
      for (const url of citations) sourceUrls.add(url);
      const evidence = parsed.data?.evidence?.trim() ?? "";
      const method =
        verificationMethod === "spoken_language" ||
        parsed.data?.verification_method === "spoken_language"
          ? "spoken_language"
          : (verificationMethod ?? parsed.data?.verification_method);
      const verificationIssue =
        unexpected || !parsed.success
          ? "unmatched_requirement"
          : !evidence
            ? "missing_evidence"
            : !citations.length
              ? "unattributed_source"
              : undefined;
      return {
        id,
        statement,
        evidence,
        sourceUrls: citations,
        sources,
        ...(method ? { verificationMethod: method } : {}),
        ...(parsed.success ? { providerStatus: parsed.data.status } : {}),
        ...(verificationIssue ? { verificationIssue } : {}),
        status: verificationIssue || !parsed.success ? "insufficient" : parsed.data.status,
      } satisfies ExaAssessmentEvidence["hardCriteria"][number];
    });
    // For a real empty requirement set the provider must also return an empty set.
    if (!binding.hardCriteria.length && checks.length) return;
    assessments.set(key, {
      runId: binding.runId,
      creationKey: binding.creationKey,
      createdAt: binding.createdAt,
      requestId: binding.requestId,
      sourceEffectId,
      sourceUrls: [...sourceUrls],
      hardCriteria,
    });
  });
  return assessments;
}
