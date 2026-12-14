import assert from "node:assert/strict";
import test from "node:test";
import { peopleQualityMetrics, validLabels } from "./people-quality.mjs";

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
  const metrics = peopleQualityMetrics({ people, labels, target: 2, requestedAt: "2026-12-14T10:00:00Z" });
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
