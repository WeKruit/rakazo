import assert from "node:assert/strict";
import test from "node:test";
import { feedbackSet, peopleQuality, peopleQualityMetrics, personForReview, readingCoverage, recruiterLabel, validLabels } from "./people-quality.mjs";

const person = (key, firstDiscoveredAt, decisionAt = null) => ({ candidateKey: key, name: key, firstDiscoveredAt, decisionAt });
const labelled = (entries) => new Map(entries.map(([key, label, extra = {}]) => [key, { key, label, ...extra }]));

test("measures contact rate, mismatches, discovery, first valuable time and people below the cut", () => {
  const people = [
    person("a", "2026-12-14T10:00:40Z"),
    person("b", "2026-12-14T10:00:20Z"),
    person("c", "2026-12-14T10:01:00Z"),
    person("d", "2026-12-14T10:02:00Z"),
  ];
  const labels = labelled([
    ["a", "explore"],
    ["b", "do_not_contact", { obviousMismatch: true }],
    ["c", "contact_now", { nonObvious: true }],
    ["d", "contact_now"],
  ]);
  const metrics = peopleQualityMetrics({ people, labels, target: 50, readK: 2, requestedAt: "2026-12-14T10:00:00Z" });
  assert.equal(metrics.reviewed, 4);
  assert.equal(metrics.wouldContactRate, 0.75);
  assert.equal(metrics.obviousMismatchRate, 0.25);
  assert.equal(metrics.discoveryValue, 0.33);
  // b arrived first but is not worth contacting; a is the first valuable one.
  assert.equal(metrics.firstValuableSeconds, 40);
  // Reading the first two in Best match order misses both people to contact first.
  assert.deepEqual(metrics.priorityBelowCut, ["c", "d"]);
  assert.equal(metrics.feedbackImprovement, null);
});

test("compares people found after the recruiter's first decision with those before it", () => {
  const people = [
    person("a", "2026-12-14T10:00:00Z", "2026-12-14T10:05:00Z"),
    person("b", "2026-12-14T10:01:00Z"),
    person("c", "2026-12-14T10:06:00Z"),
    person("d", "2026-12-14T10:07:00Z"),
  ];
  const labels = labelled([["a", "do_not_contact"], ["b", "explore"], ["c", "contact_now"], ["d", "contact_now"]]);
  const metrics = peopleQualityMetrics({ people, labels, target: 4, requestedAt: null });
  assert.equal(metrics.feedbackImprovement, 0.5);
  assert.equal(metrics.firstValuableSeconds, null);
});

test("asks again when the judge leaves a person out or invents a label", () => {
  const check = validLabels(["a", "b"]);
  assert.match(check({ people: [{ key: "a", label: "explore" }] }), /missing people: b/);
  assert.match(check({ people: [{ key: "a", label: "maybe" }, { key: "b", label: "explore" }] }), /unknown label/);
  assert.equal(check({ people: [{ key: "a", label: "explore" }, { key: "b", label: "contact_now" }] }), null);
});

test("reads the whole list: an A at place 61 with K=12 and a target of 100 is reported below the read cut", () => {
  const people = Array.from({ length: 61 }, (_, i) => person(`p${i + 1}`, null));
  const labels = labelled(people.map((p, i) => [p.candidateKey, i === 60 ? "contact_now" : "explore"]));
  const metrics = peopleQualityMetrics({ people, labels, target: 100, readK: 12 });
  assert.equal(metrics.totalSaved, 61);
  assert.equal(metrics.reviewed, 61);
  assert.equal(metrics.unreviewed, 0);
  assert.equal(metrics.searchTarget, 100);
  assert.equal(metrics.readK, 12);
  assert.deepEqual(metrics.priorityBelowCut, ["p61"]);
  assert.equal(metrics.belowCutComplete, true);
});

test("a tail the judge did not read makes the miss count unknown, never zero", () => {
  const people = Array.from({ length: 200 }, (_, i) => person(`p${i + 1}`, null));
  const aAt = new Set([1, 61, 100, 101, 200]);
  // Only the first 60 were judged.
  const labels = labelled(people.slice(0, 60).map((p, i) => [p.candidateKey, aAt.has(i + 1) ? "contact_now" : "explore"]));
  const metrics = peopleQualityMetrics({ people, labels, target: 200, readK: 12 });
  assert.equal(metrics.reviewed, 60);
  assert.equal(metrics.unreviewed, 140);
  assert.equal(metrics.belowCutComplete, false);
  assert.deepEqual(metrics.priorityBelowCut, []);
  assert.equal(metrics.reading.k12.contactNowSeen, 1);
});

test("a person without a label keeps their place in the reading order", () => {
  const people = Array.from({ length: 13 }, (_, i) => person(`p${i + 1}`, null));
  const labels = labelled(people.filter((_, i) => i !== 6).map((p, i) => [p.candidateKey, p.candidateKey === "p13" ? "contact_now" : "explore"]));
  const metrics = peopleQualityMetrics({ people, labels, target: 13, readK: 12 });
  assert.deepEqual(metrics.priorityBelowCut, ["p13"]);
  assert.equal(metrics.unreviewed, 1);
  assert.equal(metrics.reading.k12.read, 12);
  assert.equal(metrics.reading.k12.judged, 11);
});

test("reading coverage reports seen, total, ceiling and density at each K", () => {
  const order = ["a", "b", "c", "d", "e"];
  const labels = new Map([["a", "contact_now"], ["b", "explore"], ["c", "contact_now"], ["d", "contact_now"], ["e", "do_not_contact"]]);
  assert.deepEqual(readingCoverage(order, labels, 2), {
    k: 2, read: 2, judged: 2, contactNowSeen: 1, contactNowTotal: 3, ceiling: 2, valuableSeen: 2, density: 0.5,
  });
});

test("a list that changed between pages is reported, not stitched together", async () => {
  const pages = [
    { items: [{ candidateKey: "a" }, { candidateKey: "b" }], nextCursor: "1" },
    { items: [{ candidateKey: "b" }, { candidateKey: "c" }], nextCursor: null },
  ];
  let call = 0;
  const rpc = async (method) => (method === "recruiting/listCandidates" ? pages[call++] : { items: [] });
  const ask = async (_system, prompt) => ({ people: JSON.parse(prompt.split("People to review:\n")[1]).map((p) => ({ key: p.key, label: "explore" })) });
  const result = await peopleQuality({ rpc, ask, role: { roleId: "r", name: "R" }, target: 3 });
  assert.deepEqual(result.snapshot, { stable: false, repeatedKeys: ["b"] });
  assert.equal(result.totalSaved, 3);
});

test("says when the judge saw a profile cut short", () => {
  const long = { candidateKey: "a", savedProfile: { summary: "x".repeat(9000) } };
  assert.equal(personForReview(long).truncated, true);
  assert.equal(personForReview({ candidateKey: "b", savedProfile: { summary: "short" } }).truncated, false);
});

test("turns the recruiter's own decisions into labels and never reads silence as a no", () => {
  const base = { shortlisted: false, decision: null, recruiterVerdict: null, decisionReason: null };
  assert.deepEqual(recruiterLabel({ ...base, recruiterVerdict: "good_example" }), { label: "contact_now", signal: "good_fit" });
  assert.deepEqual(recruiterLabel({ ...base, shortlisted: true }), { label: "contact_now", signal: "shortlist" });
  assert.deepEqual(recruiterLabel({ ...base, recruiterVerdict: "not_fit", decisionReason: "only SFT" }), { label: "do_not_contact", signal: "not_fit", reason: "only SFT" });
  assert.deepEqual(recruiterLabel({ ...base, decision: "pass" }), { label: "do_not_contact", signal: "pass" });
  assert.equal(recruiterLabel({ ...base, decision: "hold" }), null);
  assert.equal(recruiterLabel(base), null);
});

test("lists where the search's grade and the recruiter disagree, for the weekly error review", () => {
  const people = [
    { candidateKey: "a", name: "a", match: { tier: "Strong", score: 95 }, recruiterVerdict: "not_fit", decisionReason: "team result only", shortlisted: false, decision: null },
    { candidateKey: "b", name: "b", match: { tier: "Uncertain", score: 40 }, recruiterVerdict: "good_example", shortlisted: false, decision: null },
    { candidateKey: "c", name: "c", match: { tier: "Strong", score: 90 }, recruiterVerdict: null, shortlisted: false, decision: null },
  ];
  const set = feedbackSet({ role: "R", readK: 12, people });
  assert.deepEqual(set.order, ["a", "b", "c"]);
  assert.deepEqual(set.people.map((p) => p.key), ["a", "b"]);
  assert.deepEqual(set.disagreements.highGradeDeclined.map((p) => p.key), ["a"]);
  assert.deepEqual(set.disagreements.lowGradeApproved.map((p) => p.key), ["b"]);
});
