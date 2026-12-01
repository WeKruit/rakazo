import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createBackgroundJobHandlers } from "../../../packages/adapters/src/background-job-handlers.ts";
import { createJobReconciler } from "../../../packages/adapters/src/job-reconciler.ts";
import { typeSafeJudge } from "../../../packages/adapters/src/judge.ts";
import { GraphileJobWorkerHost } from "../../../packages/adapters/src/wakeup.ts";
import { recruitingLinkedinPersonKey } from "../../../packages/core/src/recruiting-playbook.ts";

const { Pool } = createRequire(new URL("../../../packages/adapters/package.json", import.meta.url))(
  "pg",
);
const { expect } = createRequire(
  new URL("../../../packages/testkit/package.json", import.meta.url),
)("@playwright/test");

export const languageRequirement = "Can speak Spanish at professional working proficiency";
const quote = "Spanish — full professional speaking proficiency.";
const similarities =
  "Designed the Barcelona region's production service and attended engineering meetings.";
const name = "Alex Synthetic";
const people = [
  {
    profile: `Field engineer. ${similarities} Languages: ${quote}`,
    suffix: "speaker",
    score: 89,
    fit: "Exa reported field engineering and Spanish proficiency.",
  },
  {
    profile: `Staff engineer. ${similarities}`,
    suffix: "namesake",
    score: 95,
    fit: "Exa reported regional engineering work from the profile.",
  },
].map((person) => ({
  ...person,
  url: `https://www.linkedin.com/in/synthetic-language-${person.suffix}`,
}));

export function languageTerminal(id) {
  return {
    id,
    status: "completed",
    costDollars: { total: 0 },
    output: {
      structured: {
        people: people.map((p) => ({
          name,
          linkedin_url: p.url,
          match_tier: "Strong",
          match_score: p.score,
          fit_reasons: p.fit,
          source_profile_text: p.profile,
          hard_criteria: [
            {
              id: "language",
              verification_method: "spoken_language",
              status: "confirmed",
              evidence: p.fit,
              source_urls: [p.url],
            },
          ],
        })),
      },
      grounding: people.flatMap((p, i) =>
        ["source_profile_text", "hard_criteria[0]"].map((field) => ({
          field: `structured.people[${i}].${field}`,
          citations: [{ url: p.url }],
        })),
      ),
    },
  };
}

export async function observeSpokenLanguage({
  prisma,
  jobs,
  events,
  artifacts,
  dbUrl,
  scope,
  source,
  providerId,
  pages,
  observations,
  directory,
  facts,
  collect,
  attempts,
  partial,
}) {
  const expectedCalls = partial ? 2 : 1;
  const evidence = {
    fixture: "Synthetic grounded Exa terminal and isolated HTTP language service",
    distinctProfiles: 2,
    firstResponseOmitsOnePerson: partial,
    retryErrors: [],
    expectedRequest: source.id,
    serviceCalls: [],
    deliveries: [],
    started: [],
    reconciled: [],
    drawers: [],
  };
  const assessments = () =>
    prisma.recruitingAssessment.findMany({
      where: { roleId: scope.roleId },
      select: { candidateKey: true, exaEvidence: true },
    });
  const before = await assessments();
  assert.equal(before.length, 2);
  for (const { exaEvidence } of before) {
    assert.equal(exaEvidence.requestId, source.id);
    assert.equal(exaEvidence.runId, providerId);
    const criterion = exaEvidence.hardCriteria[0];
    assert.equal(criterion.verificationMethod, "spoken_language");
    assert.equal(criterion.status, "confirmed");
    assert.equal(criterion.languageCheck, undefined);
  }
  const pre = await facts();
  assert.equal(pre.verifiedAwaitingPresentation, 0);
  assert.equal(pre.remaining, 2);
  evidence.before = pre;
  for (const [i, page] of pages.entries()) {
    const main = page.getByRole("main");
    await expect(main.getByRole("button", { name, exact: true })).toHaveCount(2);
    await expect(main.getByText("Pending verification", { exact: true })).toHaveCount(2);
    await expect(main.locator("p").filter({ hasText: "0 / 2 verified" })).toBeVisible();
    await page.screenshot({
      path: join(directory, `language-pending-${observations[i].width}.png`),
    });
    observations[i].pendingReads = observations[i].candidateReads;
    observations[i].pendingFrames = observations[i].roleChangeFrames;
  }

  // Only the provider boundary is synthetic. Graphile claims the production reconciler's job.
  const service = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/language");
      assert.equal(req.headers.authorization, "Bearer local-language-fixture");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { requirement, rows } = JSON.parse(Buffer.concat(chunks));
      assert.equal(requirement, languageRequirement);
      const retry = evidence.serviceCalls.length > 0;
      if (retry) {
        assert.ok(partial, "A complete batch must not trigger a second language call.");
        assert.deepEqual(
          rows.map((r) => r.id),
          [recruitingLinkedinPersonKey(people[1].url)],
        );
        assert.equal((await facts()).verifiedAwaitingPresentation, 1);
        const completed = (await assessments()).find(
          (a) => a.candidateKey === recruitingLinkedinPersonKey(people[0].url),
        );
        assert.deepEqual(completed.exaEvidence.hardCriteria[0].languageCheck, {
          verdict: "confirmed",
          evidence: quote,
        });
        evidence.recoveredConfirmedAtRetry = true;
      } else assert.equal(rows.length, 2);
      const verdicts = {};
      for (const row of rows) {
        const person = people.find((p) => recruitingLinkedinPersonKey(p.url) === row.id);
        assert.ok(person);
        assert.equal(row.profile, person.profile);
        assert.ok(Object.values(row.passages).some((part) => row.profile.includes(part)));
        if (partial && !retry && person === people[1]) continue;
        verdicts[row.id] = row.profile.includes(quote)
          ? { verdict: "confirmed", evidence: quote }
          : { verdict: "unknown" };
      }
      evidence.serviceCalls.push({ requirement, rows: rows.map((r) => r.id), verdicts });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ verdicts }));
    } catch (error) {
      evidence.serviceFailure = String(error);
      res.writeHead(422).end();
    }
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const url = `http://127.0.0.1:${service.address().port}/language`;
  const pool = new Pool({ connectionString: dbUrl.href });
  const worker = new GraphileJobWorkerHost(pool, {
    concurrency: 2,
    noHandleSignals: true,
    pollInterval: 100,
  });
  const job = "recruiting_profile.project";
  const reconciler = createJobReconciler({
    prisma,
    jobs: {
      enqueue: async (scheduled) => {
        if (scheduled.name === job) evidence.reconciled.push(scheduled.payload);
        await jobs.enqueue(scheduled);
      },
    },
  });
  const pageRecord = await prisma.recruitingCandidatePage.findFirstOrThrow({
    where: { roleId: scope.roleId },
  });
  const payload = { pageEffectId: pageRecord.effectId };
  const bothStarted = Promise.withResolvers();
  const handlers = createBackgroundJobHandlers({
    prisma,
    events,
    artifacts,
    judge: { resolve: async () => typeSafeJudge("local-language-fixture", fetch, url) },
  });
  try {
    await reconciler.reconcileOnce();
    assert.deepEqual(evidence.reconciled, [payload]);
    // Inject an at-least-once delivery of the identical real job. Both Graphile consumers
    // enter together so that a fast first worker cannot turn this into a serial replay.
    await jobs.enqueue({
      name: job,
      payload,
      replaceKey: `fixture-concurrent-projection-${pageRecord.effectId}`,
    });
    await worker.start({
      [job]: async (payload, signal) => {
        evidence.started.push(payload);
        if (evidence.started.length === 2) bothStarted.resolve();
        const timeout = AbortSignal.timeout(10000);
        await Promise.race([
          bothStarted.promise,
          new Promise((_, reject) =>
            timeout.addEventListener(
              "abort",
              () => reject(new Error("Second Graphile worker did not claim the duplicated job.")),
              { once: true },
            ),
          ),
        ]);
        try {
          await handlers[job](payload, signal);
        } catch (error) {
          evidence.retryErrors.push(String(error));
          throw error;
        }
        evidence.deliveries.push(payload);
      },
    });
    await expect
      .poll(async () => (await facts()).verifiedAwaitingPresentation, { timeout: 15000 })
      .toBe(1);
    await expect
      .poll(
        async () =>
          (await assessments()).filter((a) => a.exaEvidence.hardCriteria[0].languageCheck).length,
        { timeout: 15000 },
      )
      .toBe(2);
    const confirmed = people[0],
      pending = people[1];
    const after = await assessments();
    for (const p of people) {
      const finding = after.find(
        (a) => a.candidateKey === recruitingLinkedinPersonKey(p.url),
      )?.exaEvidence;
      assert.equal(finding.requestId, source.id);
      const check = finding.hardCriteria[0].languageCheck;
      assert.deepEqual(
        check,
        p === confirmed ? { verdict: "confirmed", evidence: quote } : { verdict: "unknown" },
      );
    }
    evidence.requestCredits = await prisma.recruitingCandidate.findMany({
      where: { roleId: scope.roleId },
      select: { candidateKey: true, creditedRequestId: true },
    });
    for (const person of people) {
      const row = evidence.requestCredits.find(
        (r) => r.candidateKey === recruitingLinkedinPersonKey(person.url),
      );
      assert.equal(row.creditedRequestId, person === confirmed ? source.id : null);
    }
    evidence.after = await facts();
    assert.equal(evidence.after.remaining, 1);
    assert.equal(evidence.after.counted, 0);
    assert.equal(evidence.serviceCalls.length, expectedCalls);
    await Promise.all(
      pages.map(async (page, i) => {
        const main = page.getByRole("main"),
          state = observations[i];
        await expect(main.locator("p").filter({ hasText: "1 / 2 verified" })).toBeVisible();
        await expect(main.getByText("Verified", { exact: true })).toBeVisible();
        await expect(main.getByText("Pending verification", { exact: true })).toBeVisible();
        await expect.poll(() => state.candidateReads).toBeGreaterThan(state.pendingReads);
        await expect.poll(() => state.roleChangeFrames).toBeGreaterThan(state.pendingFrames);
        assert.equal(
          await page.evaluate(() => performance.getEntriesByType("navigation").length),
          1,
        );
        await page.screenshot({ path: join(directory, `language-final-${state.width}.png`) });
      }),
    );
    // The names are deliberately identical. Check the actual personal URL and grade in each clicked drawer.
    const desktop = pages[0];
    const rows = desktop.getByRole("main").getByRole("button", { name, exact: true });
    for (let i = 0; i < 2; i++) {
      await rows.nth(i).click();
      const panel = desktop.getByTestId("recruiting-detail-panel");
      await expect(panel.getByRole("heading", { name, exact: true })).toBeVisible();
      const links = await panel.locator("a[href]").evaluateAll((els) => els.map((a) => a.href));
      const person = people.find((p) => links.some((href) => href.replace(/\/$/, "") === p.url));
      assert.ok(person, "Drawer must identify exactly which namesake is open");
      const state = person === pending ? "Pending verification" : "Verified";
      await expect(panel.getByText(state, { exact: true })).toBeVisible();
      await expect(panel.getByText(person.fit, { exact: true }).first()).toBeVisible();
      await expect(panel).toContainText(String(person.score));
      const criterion = panel.getByRole("button").filter({ hasText: languageRequirement });
      await expect(criterion).toHaveCount(1);
      if ((await criterion.getAttribute("aria-expanded")) !== "true") await criterion.click();
      const finding = criterion.locator("..");
      await expect(
        await finding.locator("a[href]").evaluateAll((links) => links.map((link) => link.href)),
      ).toContain(person.url);
      const reason = `The language requirement “${languageRequirement}” still needs confirmation from this person's profile.`;
      if (person === confirmed) {
        await expect(finding.getByRole("blockquote")).toHaveText(quote);
      } else {
        await expect(finding.getByText(reason, { exact: true })).toBeVisible();
        await expect(finding.locator("blockquote")).toHaveCount(0);
      }
      evidence.drawers.push({
        url: person.url,
        score: person.score,
        state,
        originalReason: person.fit,
        nativeFindingSource: person.url,
        displayedLanguageEvidence: person === confirmed ? quote : null,
        pendingReason: person === confirmed ? null : reason,
      });
      await desktop.screenshot({ path: join(directory, `drawer-${person.suffix}.png`) });
      await panel.getByRole("button", { name: /close/i }).first().click();
    }
    assert.equal(new Set(evidence.drawers.map((d) => d.url)).size, 2);
    await expect.poll(() => evidence.deliveries.length).toBe(2);
    assert.equal(evidence.started.length, partial ? 3 : 2);
    assert.ok(evidence.started.every((p) => p.pageEffectId === payload.pageEffectId));
    assert.equal(evidence.retryErrors.length, partial ? 1 : 0);
    if (partial) assert.ok(evidence.recoveredConfirmedAtRetry);
    assert.deepEqual(evidence.deliveries, [payload, payload]);
    await handlers[job](evidence.deliveries[0], new AbortController().signal);
    await collect();
    await reconciler.reconcileOnce();
    assert.equal(evidence.serviceCalls.length, expectedCalls);
    assert.equal(
      await prisma.recruitingCandidateOccurrence.count({ where: { roleId: scope.roleId } }),
      2,
    );
    assert.equal(
      await prisma.recruitingCandidatePage.count({ where: { roleId: scope.roleId } }),
      1,
    );
    assert.equal((await facts()).verifiedAwaitingPresentation, 1);
    assert.equal(attempts.filter((m) => m === "POST").length, 1);
    const savedPage = await prisma.recruitingCandidatePage.findUniqueOrThrow({
      where: { effectId: payload.pageEffectId },
    });
    assert.equal(savedPage.artifactHash, pageRecord.artifactHash);
    assert.equal(savedPage.artifactId, pageRecord.artifactId);
    evidence.replay = {
      artifactSha256: savedPage.artifactHash,
      pages: 1,
      people: 2,
      verified: 1,
      additionalProviderCreates: 0,
      additionalLanguageChecks: 0,
    };
    return evidence;
  } finally {
    await writeFile(
      join(directory, "language-worker-evidence.json"),
      JSON.stringify(evidence, null, 2),
      { mode: 0o600 },
    );
    await worker.stop();
    await reconciler.stop();
    await pool.end();
    await new Promise((resolve) => service.close(resolve));
  }
}
