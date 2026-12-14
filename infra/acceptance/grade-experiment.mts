// Offline grade experiments (candidate-evaluation plan 2026-12-14, V0–V5): the same frozen people,
// requirements and read K, graded by the search exactly as a production re-check asks it
// (findingsSchema / gradeQuery / recheckSchema from research.ts), with one change per variant.
// Paid results are saved per batch and never requested twice. Each report lists who entered and
// left the recruiter's read and why, the net change in people worth contacting first, quotes not
// found in the person's saved text, and cost.
//
//   tsx infra/acceptance/grade-experiment.mts run <frozen people-X.json> <out dir> <variant> [--texts f] [--ids T01,T02] [--max-usd 30]
//   tsx infra/acceptance/grade-experiment.mts report <frozen people-X.json> <out dir> <variant> [--baseline V0|stored] [--k 12]
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findingsSchema, gradeQuery, recheckSchema } from "../../packages/adapters/src/recruiting/search/research.ts";
import { compareOrders, readingCoverage } from "./people-quality.mjs";

type Person = Record<string, any> & { id: string; candidateKey: string; label: string };
type Frozen = { role: Record<string, any>; people: Person[] };
type Variant = {
  /** Lines added to the role brief, as the role agent would save them (P4: from the JD and the recruiter's words). */
  rubric?: boolean;
  /** Evidence state per finding and the five-question assessment in the output. */
  states?: boolean;
  /** Re-grade, at a higher effort, only the people this variant's grades put in one of the trigger groups. */
  secondLookOf?: string;
  /** Exa effort for every batch; unset is the provider's default. */
  effort?: string;
};

/**
 * Who gets a second look, from structured grade facts only (P9): a high grade with a hard requirement
 * not confirmed (T121), a low grade with most requirements confirmed (T44), and everyone tied on
 * tier and score with the person at the read cut (S04–S08).
 */
export function secondLookTriggers(grades: { id: string; tier: string; score: number; confirmed: number; of: number }[], order: string[], k: number) {
  const high = new Set(["Strong", "Promising"]);
  const byId = new Map(grades.map((g) => [g.id, g]));
  const atCut = byId.get(order[k - 1]);
  const why = new Map<string, string>();
  for (const g of grades) {
    if (high.has(g.tier) && g.confirmed < g.of) why.set(g.id, "high grade, requirement not confirmed");
    else if (!high.has(g.tier) && g.of && g.confirmed * 2 >= g.of) why.set(g.id, "low grade, most requirements confirmed");
    if (atCut && g.id !== atCut.id && g.tier === atCut.tier && g.score === atCut.score) why.set(g.id, "tied at the read cut");
  }
  if (atCut && [...why.values()].includes("tied at the read cut")) why.set(atCut.id, "tied at the read cut");
  return why;
}

export const VARIANTS: Record<string, Variant> = {
  V0: {},
  V2: { rubric: true },
  V3: { rubric: true, states: true },
  // A second, deeper look only for the people the first grade (V2) left in doubt (P2-1).
  V4: { rubric: true, secondLookOf: "V2" },
  // The same at Exa's medium effort, to tell the grader's depth apart from the change itself.
  V0m: { effort: "medium" },
  V2m: { rubric: true, effort: "medium" },
  V3m: { rubric: true, states: true, effort: "medium" },
};

export const EVIDENCE_STATES = {
  explicit: "A quoted passage states it for this person.",
  inferred: "Not stated, but follows in one step from a quoted fact about this person's own work; give that fact as the evidence.",
  unknown: "The sources are silent or only show a related fact.",
  negative: "A quoted passage shows the person does not meet it.",
  conflict: "Two sources about this person disagree on it; quote both.",
} as const;

/** The variant's schema: production's, plus evidence states and the five questions when asked. */
export function variantSchema(hardCriteria: { id: string; statement: string }[], people: number, variant: Variant) {
  const findings = findingsSchema(hardCriteria) as any;
  const schema = recheckSchema(findings, people) as any;
  if (!variant.states) return schema;
  const items = schema.properties.people.items;
  findings.items = {
    ...findings.items,
    required: [...findings.items.required, "evidence_state"],
    properties: {
      ...findings.items.properties,
      evidence_state: {
        type: "string",
        enum: Object.keys(EVIDENCE_STATES),
        description: Object.entries(EVIDENCE_STATES).map(([k, v]) => `${k}: ${v}`).join(" "),
      },
    },
  };
  items.properties.hard_criteria = findings;
  items.required = [...items.required, "assessment"];
  items.properties.assessment = {
    type: "object",
    required: ["core_relevance", "ownership", "impact", "transferability", "risk"],
    description: "One short sentence each, from the sources about this person; say unknown when they are silent.",
    properties: {
      core_relevance: { type: "string", description: "How close the work they actually did is to the client's core problem in the role brief." },
      ownership: { type: "string", description: "What they personally built or owned. A team's or company's result is not theirs unless the source says their part." },
      impact: { type: "string", description: "What problem their work solved and its measured effect." },
      transferability: { type: "string", description: "Whether the experience carries over even where the stack or title differs." },
      risk: { type: "string", description: "The one unconfirmed fact that could change whether a recruiter contacts them." },
    },
  };
  items.properties.match_score = {
    ...items.properties.match_score,
    description:
      "How strongly this person's own work answers the client's core problem in the role brief: core relevance, ownership and impact first, transferability next. Not the number of requirements shown.",
  };
  return schema;
}

const hardOf = (role: Record<string, any>) =>
  (role.requirements as any[])
    .filter((c) => c.priority === "hard")
    .map((c) => ({ id: c.id, statement: c.expression?.statement ?? JSON.stringify(c.expression) }));

/** The role brief as the search reads it, plus the rubric fields when the variant adds them. */
function briefOf(role: Record<string, any>, rubric: string[] | undefined) {
  const lines = (title: string, items: string[]) => (items.length ? `## ${title}\n${items.map((l) => `- ${l}`).join("\n")}` : "");
  const fields = (role.brief?.fields ?? []).filter((f: any) => f.consequential && f.state === "known" && f.value).map((f: any) => `${f.key}: ${f.value}`);
  return [
    lines("Requirements", hardOf(role).map((c) => c.statement)),
    lines("Preferences", (role.requirements as any[]).filter((c) => c.priority === "preferred").map((c) => c.expression?.statement ?? "")),
    lines("Search context", [...fields, ...(rubric ?? [])]),
  ].filter(Boolean).join("\n\n");
}

async function exa(method: string, args: Record<string, unknown>) {
  const response = await fetch(`https://mcp.exa.ai/mcp?tools=agent_run,agent_run_status&exaApiKey=${process.env.EXA_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: method, arguments: args } }),
  });
  const body = await response.text();
  const line = body.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? body;
  const result = JSON.parse(line).result;
  const text = result?.content?.find((c: any) => c.type === "text")?.text;
  return result?.structuredContent ?? (text ? JSON.parse(text) : result);
}

async function runBatch(query: string, outputSchema: unknown, people: Person[], effort?: string) {
  const started = await exa("agent_run", {
    query,
    ...(effort ? { effort } : {}),
    outputSchema,
    input: { data: people.map((p) => ({ linkedin_url: `https://www.linkedin.com${p.candidateKey.slice("linkedin:".length)}` })) },
  });
  let run = started;
  for (let wait = 0; run?.status !== "completed" && run?.status !== "failed" && wait < 120; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    run = await exa("agent_run_status", { runId: started.id });
  }
  return run;
}

function arg(name: string, fallback?: string) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
}

/** The person's saved text: the stored full text when there is one, else the structured profile. */
function savedText(person: Person, texts: Record<string, any>) {
  const full = texts[person.candidateKey]?.text;
  if (full) return full as string;
  return JSON.stringify((person.occurrences ?? []).map((o: any) => o.profileFacts ?? o.report));
}

const tierValue: Record<string, number> = { Strong: 0, Promising: 1000, Partial: 2000 };
/** Production's Best match: tier, then score, recruiter-declined last, ties by key. */
export function bestMatch(people: { key: string; tier?: string | null; score?: number | null; declined?: boolean; tie?: number }[]) {
  const value = (p: (typeof people)[number]) =>
    (p.tier ? (tierValue[p.tier] ?? 3000) + (p.score == null ? 101 : 100 - Math.min(100, Math.max(0, p.score))) : 6000) + (p.declined ? 10_000 : 0);
  // `tie` (V5, offline only): a structured fact that orders people equal on tier and score, higher first.
  return [...people]
    .sort((a, b) => value(a) - value(b) || (b.tie ?? 0) - (a.tie ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((p) => p.key);
}

/** V5 tie orders, from the variant's own findings: requirements supported by a quote, or by a quote or an inference. */
const TIEBREAKS: Record<string, (grade: any) => number> = {
  confirmed: (g) => (g.hard_criteria ?? []).filter((f: any) => f.status === "confirmed").length,
  supported: (g) => (g.hard_criteria ?? []).filter((f: any) => f.status === "confirmed" || f.evidence_state === "explicit" || f.evidence_state === "inferred").length,
};

async function run(frozenPath: string, out: string, name: string) {
  const variant = VARIANTS[name];
  if (!variant) throw new Error(`unknown variant ${name}`);
  const frozen: Frozen = JSON.parse(readFileSync(frozenPath, "utf8"));
  let ids = arg("ids")?.split(",");
  if (variant.secondLookOf) {
    const first = graded(out, variant.secondLookOf, frozen);
    const list = [...first.grades].map(([id, x]) => ({
      id, tier: x.match_tier, score: x.match_score,
      confirmed: (x.hard_criteria ?? []).filter((f: any) => f.status === "confirmed").length,
      of: (x.hard_criteria ?? []).length,
    }));
    const order = bestMatch(frozen.people.map((p) => {
      const g = first.grades.get(p.id);
      return { key: p.id, tier: g?.match_tier ?? p.grade, score: g?.match_score ?? p.score };
    }));
    const why = secondLookTriggers(list, order, Number(arg("k", "12")));
    writeFileSync(join(out, `triggers-${name}.json`), JSON.stringify(Object.fromEntries(why), null, 1));
    ids = [...why.keys()];
    console.log(`second look for ${ids.length} people`);
  }
  const people = frozen.people.filter((p) => !ids || ids.includes(p.id));
  const rubric = variant.rubric ? (JSON.parse(readFileSync(arg("rubric")!, "utf8")) as string[]) : undefined;
  const hard = hardOf(frozen.role);
  const query =
    gradeQuery(`Grade these saved people for the role ${frozen.role.title}.`, hard, briefOf(frozen.role, rubric)) +
    "\nVerify only the people in input.data. Preserve their identities. Return no new people.";
  mkdirSync(out, { recursive: true });
  const maxUsd = Number(arg("max-usd", "30"));
  let spent = readdirSync(out).filter((f) => f.endsWith(".json")).reduce((sum, f) => sum + (JSON.parse(readFileSync(join(out, f), "utf8")).costDollars?.total ?? 0), 0);
  for (let at = 0; at < people.length; at += 20) {
    const batch = people.slice(at, at + 20);
    const file = join(out, `${name}-${batch[0].id}-${batch.at(-1)!.id}.json`);
    if (existsSync(file)) continue;
    if (spent >= maxUsd) {
      console.log(`stopped at the $${maxUsd} limit, $${spent.toFixed(2)} spent; ${people.length - at} people not graded`);
      break;
    }
    const result = await runBatch(query, variantSchema(hard, batch.length, variant), batch, variant.effort ?? (variant.secondLookOf ? "medium" : undefined));
    writeFileSync(file, JSON.stringify({ variant: name, ids: batch.map((p) => p.id), query, ...result }, null, 1));
    spent += result?.costDollars?.total ?? 0;
    console.log(`${file}: ${result?.status}, $${(result?.costDollars?.total ?? 0).toFixed(2)}`);
  }
}

function graded(out: string, name: string, frozen: Frozen) {
  const byUrl = new Map(frozen.people.map((p) => [p.candidateKey.slice("linkedin:".length).replace(/\/$/, ""), p]));
  const grades = new Map<string, any>();
  let cost = 0;
  let failedBatches = 0;
  for (const f of readdirSync(out).filter((f) => f.startsWith(`${name}-`))) {
    const run = JSON.parse(readFileSync(join(out, f), "utf8"));
    cost += run.costDollars?.total ?? 0;
    if (run.status !== "completed") failedBatches++;
    for (const p of run.output?.structured?.people ?? []) {
      const path = String(p.linkedin_url ?? "").replace(/^https?:\/\/(www\.)?linkedin\.com/, "").replace(/\/$/, "");
      const person = byUrl.get(path);
      if (person) grades.set(person.id, p);
    }
  }
  return { grades, cost, failedBatches };
}

function report(frozenPath: string, out: string, name: string, print = true) {
  const frozen: Frozen = JSON.parse(readFileSync(frozenPath, "utf8"));
  const texts = arg("texts") ? JSON.parse(readFileSync(arg("texts")!, "utf8")).texts : {};
  const k = Number(arg("k", "12"));
  const labels = new Map(frozen.people.map((p) => [p.id, p.label]));
  const declined = (p: Person) => p.verdict?.fit === "not_fit" || p.consideration?.operation === "pass";
  const baselineName = arg("baseline", "stored");
  const stored = frozen.people.map((p) => ({ key: p.id, tier: p.grade, score: p.score, declined: declined(p) }));
  const base = baselineName === "stored" ? null : graded(out, baselineName, frozen);
  const v = graded(out, name, frozen);
  const firstLook = VARIANTS[name]?.secondLookOf;
  if (firstLook) {
    const first = graded(out, firstLook, frozen);
    for (const [id, x] of first.grades) if (!v.grades.has(id)) v.grades.set(id, x);
    v.cost += first.cost;
  }
  // People the variant did not grade keep their place from the baseline: an ungraded person is
  // reported, never moved for lack of an answer.
  const order = (g: ReturnType<typeof graded> | null) =>
    bestMatch(stored.map((p) => {
      const x = g?.grades.get(p.key);
      const tiebreak = TIEBREAKS[arg("tiebreak", "") ?? ""];
      return x ? { ...p, tier: x.match_tier, score: x.match_score, ...(tiebreak ? { tie: tiebreak(x) } : {}) } : p;
    }));
  const baseline = order(base);
  const variant = order(v);
  const reasons = new Map([...v.grades].map(([id, x]) => [id, `${x.match_tier} ${x.match_score}: ${x.fit_reasons}`]));
  const quoteMisses = [...v.grades].flatMap(([id, x]) => {
    const person = frozen.people.find((p) => p.id === id)!;
    const text = savedText(person, texts).toLowerCase();
    return (x.hard_criteria ?? []).filter((f: any) => {
      const quoted = String(f.evidence ?? "").match(/[“"]([^”"]{25,})[”"]/)?.[1];
      return quoted && !text.includes(quoted.slice(0, 60).toLowerCase());
    }).map((f: any) => ({ id, requirement: f.id }));
  });
  const states = [...v.grades.values()].flatMap((x) => (x.hard_criteria ?? []).map((f: any) => f.evidence_state)).filter(Boolean);
  const comparison = compareOrders({ baseline, variant, labels, k, reasons });
  const result = {
    variant: name,
    baseline: baselineName,
    role: frozen.role.title,
    graded: v.grades.size,
    of: frozen.people.length,
    failedBatches: v.failedBatches,
    costUsd: Math.round(v.cost * 100) / 100,
    ...comparison,
    coverage: { baseline: readingCoverage(baseline, labels, k), variant: readingCoverage(variant, labels, k) },
    costPerFirstChoiceGained: comparison.netContactNow > 0 ? Math.round((v.cost / comparison.netContactNow) * 100) / 100 : null,
    quotesNotInSavedText: quoteMisses.length,
    evidenceStates: Object.fromEntries([...new Set(states)].map((s) => [s, states.filter((x) => x === s).length])),
  };
  writeFileSync(join(out, `report-${name}${arg("tiebreak") ? `-tie-${arg("tiebreak")}` : ""}-vs-${baselineName}-k${k}.json`), JSON.stringify(result, null, 1));
  if (print) console.log(JSON.stringify(result, null, 1));
  return result;
}

/** One variant against its baseline over every repeat folder: the mean, the spread and each repeat. */
function summary(frozenPath: string, outs: string[], name: string) {
  const runs = outs.map((out) => report(frozenPath, out, name, false));
  const mean = (xs: number[]) => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100;
  const seen = runs.map((r) => r.coverage.variant.contactNowSeen);
  console.log(JSON.stringify({
    variant: name,
    baseline: runs[0].baseline,
    role: runs[0].role,
    k: runs[0].k,
    repeats: runs.length,
    firstChoiceSeen: { baseline: runs.map((r) => r.coverage.baseline.contactNowSeen), variant: seen, mean: mean(seen), ceiling: runs[0].coverage.variant.ceiling },
    netContactNow: runs.map((r) => r.netContactNow),
    quotesNotInSavedText: runs.map((r) => r.quotesNotInSavedText),
    graded: runs.map((r) => `${r.graded}/${r.of}`),
    costUsd: mean(runs.map((r) => r.costUsd)),
    evidenceStates: runs.map((r) => r.evidenceStates),
  }));
}

const [command, frozenPath, out, name] = process.argv.slice(2);
if (command === "run") await run(frozenPath, out, name);
else if (command === "report") report(frozenPath, out, name);
else if (command === "summary") summary(frozenPath, out.split(","), name);
